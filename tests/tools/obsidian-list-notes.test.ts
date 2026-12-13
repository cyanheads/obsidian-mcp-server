/**
 * @fileoverview Handler tests for obsidian_list_notes — recursive walk,
 * filters across the tree, depth-limit truncation, entry-cap truncation, and
 * the read-scope filter on listings.
 * @module tests/tools/obsidian-list-notes.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { decodeCursor, encodeCursor } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '@/config/server-config.js';
import { limitClampedCounter } from '@/mcp-server/tools/definitions/_shared/limit.js';
import {
  buildListNotesTool,
  obsidianListNotes,
} from '@/mcp-server/tools/definitions/obsidian-list-notes.tool.js';
import {
  type ObsidianFetch,
  ObsidianService,
  setObsidianService,
} from '@/services/obsidian/obsidian-service.js';
import {
  contractErrorOf,
  expectLinearCost,
  makeTestConfig,
  mockResponse,
  setupHarness,
} from '../helpers.js';

const harness = setupHarness();

/** The recovery sentence the tool's own contract advertises for `reason`. */
function declaredRecovery(reason: string): string {
  const entry = obsidianListNotes.errors?.find((e) => e.reason === reason);
  if (!entry) throw new Error(`obsidian_list_notes declares no '${reason}' contract entry`);
  return entry.recovery;
}

describe('obsidian_list_notes / non-recursive (depth: 1)', () => {
  it('lists vault root as a flat single-level tree', async () => {
    harness
      .current()
      .pool.intercept({ path: '/vault/', method: 'GET' })
      .reply(
        200,
        { files: ['Note.md', 'Sub/', 'Other.md', 'archive/'] },
        { headers: { 'content-type': 'application/json' } },
      );

    const out = await obsidianListNotes.handler(
      obsidianListNotes.input.parse({ depth: 1 }),
      createMockContext({ errors: obsidianListNotes.errors }),
    );
    expect(out.path).toBe('');
    expect(out.appliedFilters.depth).toBe(1);
    expect(out.entries.map((e) => e.path)).toEqual(['Note.md', 'Sub', 'Other.md', 'archive']);
    expect(out.entries.filter((e) => e.type === 'directory').every((e) => e.truncated)).toBe(true);
    expect(out.totals).toEqual({ entries: 4, files: 2, directories: 2 });
  });

  it('targets the requested subdirectory with a normalized URL', async () => {
    harness
      .current()
      .pool.intercept({ path: '/vault/Projects/', method: 'GET' })
      .reply(200, { files: ['Plan.md'] }, { headers: { 'content-type': 'application/json' } });

    const out = await obsidianListNotes.handler(
      obsidianListNotes.input.parse({ path: '/Projects/', depth: 1 }),
      createMockContext({ errors: obsidianListNotes.errors }),
    );
    expect(out.path).toBe('/Projects/');
    expect(out.entries).toEqual([{ path: 'Projects/Plan.md', type: 'file' }]);
  });

  /**
   * `path` is caller-sized, and its leading and trailing slashes are trimmed
   * before any request: timed from 5k to 320k characters on a slash run that
   * does not end the path.
   */
  it('trims a path holding a long slash run in linear time', async () => {
    await expectLinearCost(
      (n) => `/a${'/'.repeat(n)}b/`,
      async (path) => {
        harness
          .current()
          .pool.intercept({ path: '/vault/a/b/', method: 'GET' })
          .reply(200, { files: ['Plan.md'] });
        const out = await obsidianListNotes.handler(
          obsidianListNotes.input.parse({ path, depth: 1 }),
          createMockContext({ errors: obsidianListNotes.errors }),
        );
        expect(out.entries).toEqual([{ path: `${path.slice(1, -1)}/Plan.md`, type: 'file' }]);
      },
    );
  });
});

describe('obsidian_list_notes / recursive walk', () => {
  it('uses default depth 2 when `depth` is omitted (top-level + immediate children)', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/', method: 'GET' }).reply(200, { files: ['A.md', 'Projects/'] });
    pool
      .intercept({ path: '/vault/Projects/', method: 'GET' })
      .reply(200, { files: ['Plan.md', 'notes/'] });
    // Note: no intercept for /vault/Projects/notes/ — depth 2 must NOT walk it.

    const out = await obsidianListNotes.handler(
      obsidianListNotes.input.parse({}),
      createMockContext({ errors: obsidianListNotes.errors }),
    );
    expect(out.appliedFilters.depth).toBe(2);
    expect(out.entries.map((e) => e.path)).toEqual([
      'A.md',
      'Projects',
      'Projects/Plan.md',
      'Projects/notes',
    ]);
    expect(out.entries.find((e) => e.path === 'Projects/notes')?.truncated).toBe(true);
  });

  it('walks deeper when `depth: 3` is requested', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/', method: 'GET' }).reply(200, { files: ['A.md', 'Projects/'] });
    pool
      .intercept({ path: '/vault/Projects/', method: 'GET' })
      .reply(200, { files: ['Plan.md', 'notes/'] });
    pool
      .intercept({ path: '/vault/Projects/notes/', method: 'GET' })
      .reply(200, { files: ['deep.md'] });

    const out = await obsidianListNotes.handler(
      obsidianListNotes.input.parse({ depth: 3 }),
      createMockContext({ errors: obsidianListNotes.errors }),
    );
    expect(out.appliedFilters.depth).toBe(3);
    expect(out.entries.map((e) => e.path)).toEqual([
      'A.md',
      'Projects',
      'Projects/Plan.md',
      'Projects/notes',
      'Projects/notes/deep.md',
    ]);
    expect(out.entries.find((e) => e.path === 'Projects')?.truncated).toBeUndefined();
    expect(out.entries.find((e) => e.path === 'Projects/notes')?.truncated).toBeUndefined();
    expect(out.totals).toEqual({ entries: 5, files: 3, directories: 2 });
  });

  it('flags directories at the depth limit with `truncated: true`', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/', method: 'GET' }).reply(200, { files: ['Sub/'] });
    pool
      .intercept({ path: '/vault/Sub/', method: 'GET' })
      .reply(200, { files: ['Inner/', 'leaf.md'] });

    const out = await obsidianListNotes.handler(
      obsidianListNotes.input.parse({ depth: 2 }),
      createMockContext({ errors: obsidianListNotes.errors }),
    );
    const inner = out.entries.find((e) => e.path === 'Sub/Inner');
    expect(inner).toEqual({ path: 'Sub/Inner', type: 'directory', truncated: true });
    expect(out.entries.find((e) => e.path === 'Sub')?.truncated).toBeUndefined();
  });

  it('swallows 404s on subdirectories during the walk', async () => {
    const pool = harness.current().pool;
    pool
      .intercept({ path: '/vault/', method: 'GET' })
      .reply(200, { files: ['Stable/', 'Vanishing/'] });
    pool.intercept({ path: '/vault/Stable/', method: 'GET' }).reply(200, { files: ['ok.md'] });
    pool
      .intercept({ path: '/vault/Vanishing/', method: 'GET' })
      .reply(404, { errorCode: 40400, message: 'Folder not found' });

    const out = await obsidianListNotes.handler(
      obsidianListNotes.input.parse({ depth: 2 }),
      createMockContext({ errors: obsidianListNotes.errors }),
    );
    expect(out.entries.map((e) => e.path)).toEqual(['Stable', 'Stable/ok.md', 'Vanishing']);
  });

  it('applies extension filter across the recursive walk', async () => {
    const pool = harness.current().pool;
    pool
      .intercept({ path: '/vault/', method: 'GET' })
      .reply(200, { files: ['note.md', 'image.png', 'Sub/'] });
    pool
      .intercept({ path: '/vault/Sub/', method: 'GET' })
      .reply(200, { files: ['deep.md', 'data.json'] });

    const out = await obsidianListNotes.handler(
      obsidianListNotes.input.parse({ extension: 'md', depth: 2 }),
      createMockContext({ errors: obsidianListNotes.errors }),
    );
    expect(out.appliedFilters.extension).toBe('.md');
    expect(out.entries.map((e) => e.path)).toEqual(['note.md', 'Sub', 'Sub/deep.md']);
  });

  it('applies nameRegex to skip walking into name-filtered-out directories', async () => {
    const pool = harness.current().pool;
    pool
      .intercept({ path: '/vault/', method: 'GET' })
      .reply(200, { files: ['Projects/', 'archive/', 'Notes.md'] });
    // Regex matches `Projects` (parent), `Plan.md` (child), `Notes.md` (sibling) —
    // but NOT `archive`. We deliberately don't register an intercept for `archive/`;
    // an unintended walk into it would throw "No mock intercept" and fail the test.
    pool
      .intercept({ path: '/vault/Projects/', method: 'GET' })
      .reply(200, { files: ['Plan.md', 'other.md'] });

    const out = await obsidianListNotes.handler(
      obsidianListNotes.input.parse({ nameRegex: '^(Projects|Plan|Notes)', depth: 2 }),
      createMockContext({ errors: obsidianListNotes.errors }),
    );
    expect(out.appliedFilters.nameRegex).toBe('^(Projects|Plan|Notes)');
    expect(out.entries.map((e) => e.path)).toEqual(['Projects', 'Projects/Plan.md', 'Notes.md']);
  });
});

describe('obsidian_list_notes / caps and errors', () => {
  it('caps entries at the default limit and reports `excluded.reason: entry_cap` with nextCursor', async () => {
    const many = Array.from({ length: 1100 }, (_, i) => `n${i}.md`);
    harness
      .current()
      .pool.intercept({ path: '/vault/', method: 'GET' })
      .reply(200, { files: many });

    const out = await obsidianListNotes.handler(
      obsidianListNotes.input.parse({ depth: 1 }),
      createMockContext({ errors: obsidianListNotes.errors }),
    );
    expect(out.entries).toHaveLength(200);
    expect(out.totals.entries).toBe(200);
    expect(out.appliedFilters.limit).toBe(200);
    expect(out.excluded?.reason).toBe('entry_cap');
    if (out.excluded?.reason === 'entry_cap') {
      expect(out.excluded.cap).toBe(200);
    }
    expect(out.nextCursor).toEqual(expect.any(String));
  });

  it('throws regex_invalid (ValidationError) when nameRegex is not valid', async () => {
    await expect(
      obsidianListNotes.handler(
        obsidianListNotes.input.parse({ nameRegex: '[' }),
        createMockContext({ errors: obsidianListNotes.errors }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'regex_invalid' },
    });
  });

  it('throws regex_unsafe (ValidationError) for a catastrophic-backtracking nameRegex before any vault access', async () => {
    // No pool intercept is registered: if the static guard didn't reject first,
    // the walk would issue a GET and throw "no mock intercept" instead.
    await expect(
      obsidianListNotes.handler(
        obsidianListNotes.input.parse({ nameRegex: '(a+)+$' }),
        createMockContext({ errors: obsidianListNotes.errors }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'regex_unsafe' },
    });
  });
});

/**
 * The two ways a `path` can be wrong for a listing. Both used to surface
 * untyped: a file path threw a raw JSON parse failure (or, for a vault `.json`
 * file, no failure at all), and a missing folder borrowed the note-read 404's
 * reason and its "locate the note" hint.
 */
describe('obsidian_list_notes / bad paths', () => {
  const fileHeaders = {
    'content-type': 'text/markdown; charset=utf-8',
    'content-disposition': 'attachment; filename="Note.md"',
  };

  it('throws path_is_file with the contract recovery when `path` names a file', async () => {
    harness
      .current()
      .pool.intercept({ path: '/vault/Note.md/', method: 'GET' })
      .reply(200, '# hello', { headers: fileHeaders });

    expect(await contractErrorOf(obsidianListNotes, { path: 'Note.md' })).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'path_is_file',
        path: 'Note.md',
        recovery: { hint: declaredRecovery('path_is_file') },
      },
    });
  });

  it('throws directory_missing with the contract recovery when the folder does not list', async () => {
    harness
      .current()
      .pool.intercept({ path: '/vault/Inbox/scratch-dir/', method: 'GET' })
      .reply(404, { message: 'Not Found', errorCode: 40400 });

    expect(
      await contractErrorOf(obsidianListNotes, { path: 'Inbox/scratch-dir', depth: 3 }),
    ).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: {
        reason: 'directory_missing',
        path: 'Inbox/scratch-dir',
        recovery: { hint: declaredRecovery('directory_missing') },
      },
    });
  });

  it('carries path_is_file to both wire surfaces', async () => {
    harness
      .current()
      .pool.intercept({ path: '/vault/Note.md/', method: 'GET' })
      .reply(200, '# hello', { headers: fileHeaders });

    const res = await runToolContract(obsidianListNotes, { path: 'Note.md' });

    expect(res.isError).toBe(true);
    const error = (res.structuredContent as { error: { code: number; data: { reason: string } } })
      .error;
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data.reason).toBe('path_is_file');
    const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('is a file, not a directory');
    expect(text).toContain(declaredRecovery('path_is_file'));
  });

  it('carries directory_missing to both wire surfaces', async () => {
    harness
      .current()
      .pool.intercept({ path: '/vault/Ghost/', method: 'GET' })
      .reply(404, { message: 'Not Found', errorCode: 40400 });

    const res = await runToolContract(obsidianListNotes, { path: 'Ghost' });

    expect(res.isError).toBe(true);
    const error = (res.structuredContent as { error: { code: number; data: { reason: string } } })
      .error;
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data.reason).toBe('directory_missing');
    const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('Directory not found');
    expect(text).toContain(declaredRecovery('directory_missing'));
  });
});

describe('obsidian_list_notes / format()', () => {
  it('renders entries as a box-drawing tree with trailing slashes on directories', () => {
    // Projects is intermediate (not last) so its subtree uses pipe-carry indent;
    // README is last so we exercise both branch styles in one assertion set.
    const blocks = obsidianListNotes.format!({
      path: '',
      entries: [
        { path: 'Note.md', type: 'file' },
        { path: 'Projects', type: 'directory' },
        { path: 'Projects/Plan.md', type: 'file' },
        { path: 'Projects/notes', type: 'directory' },
        { path: 'Projects/notes/deep.md', type: 'file' },
        { path: 'README.md', type: 'file' },
      ],
      totals: { entries: 6, files: 4, directories: 2 },
      appliedFilters: { depth: 3, limit: 200 },
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('6 entries');
    expect(text).toContain('depth=3');
    expect(text).toContain('limit=200');
    expect(text).toContain('Entry `type`: a trailing `/` marks a `directory`');
    expect(text).toContain('├── Note.md');
    expect(text).toContain('├── Projects/');
    expect(text).toContain('│   ├── Plan.md');
    expect(text).toContain('│   └── notes/');
    expect(text).toContain('│       └── deep.md');
    expect(text).toContain('└── README.md');
  });

  it('annotates depth-limited directories with `[truncated — pass deeper depth …]`', () => {
    const blocks = obsidianListNotes.format!({
      path: '',
      entries: [{ path: 'Sub', type: 'directory', truncated: true }],
      totals: { entries: 1, files: 0, directories: 1 },
      appliedFilters: { depth: 1, limit: 200 },
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Sub/ [truncated');
  });

  it('shows the entry-cap message when results are capped', () => {
    const blocks = obsidianListNotes.format!({
      path: '',
      entries: [{ path: 'a.md', type: 'file' }],
      totals: { entries: 1, files: 1, directories: 0 },
      appliedFilters: { depth: 1, limit: 200 },
      excluded: { reason: 'entry_cap', cap: 1000, hint: 'Narrow filters or descend deeper.' },
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('entry_cap');
    expect(text).toContain('cap=1000');
    expect(text).toContain('Narrow filters or descend deeper.');
  });
});

/**
 * Under OBSIDIAN_READ_PATHS a listing holds readable entries and the folders
 * on the way to the scope, nothing else. The stub vault answers every folder,
 * so a walk that ignored the scope would surface `Private/`, `todo.md`,
 * `Proj/`, and `Projects/Other/`.
 */
describe('obsidian_list_notes / OBSIDIAN_READ_PATHS scope', () => {
  const VAULT: Record<string, string[]> = {
    '': ['todo.md', 'Private/', 'Projects/', 'Proj/'],
    Private: ['a.md'],
    Projects: ['Work/', 'Other/', 'readme.md'],
    'Projects/Work': ['w.md', 'Deep/'],
    'Projects/Work/Deep': ['d.md'],
    'Projects/Other': ['o.md'],
    Proj: ['p.md'],
  };

  let listed: string[] = [];

  afterEach(() => {
    setObsidianService(undefined);
    listed = [];
  });

  function scope(config: Partial<ServerConfig>, vault: Record<string, string[]> = VAULT) {
    const fetchImpl: ObsidianFetch = async (url) => {
      const dir = decodeURIComponent(new URL(url).pathname)
        .replace(/^\/vault\/?/, '')
        .replace(/\/$/, '');
      listed.push(dir);
      const files = vault[dir];
      if (!files) {
        return mockResponse(JSON.stringify({ message: 'Not Found', errorCode: 40400 }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      return mockResponse(JSON.stringify({ files }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    setObsidianService(new ObsidianService(makeTestConfig(config), fetchImpl));
  }

  const list = (input: Record<string, unknown>) =>
    obsidianListNotes.handler(
      obsidianListNotes.input.parse(input),
      createMockContext({ errors: obsidianListNotes.errors }),
    );

  const NESTED = { readPaths: ['projects/work'] };

  it('lists only the path to a nested scope from the root, at every depth', async () => {
    scope(NESTED);
    expect((await list({ depth: 1 })).entries).toEqual([
      { path: 'Projects', type: 'directory', truncated: true },
    ]);
    expect((await list({})).entries).toEqual([
      { path: 'Projects', type: 'directory' },
      { path: 'Projects/Work', type: 'directory', truncated: true },
    ]);
    expect((await list({ depth: 5 })).entries).toEqual([
      { path: 'Projects', type: 'directory' },
      { path: 'Projects/Work', type: 'directory' },
      { path: 'Projects/Work/w.md', type: 'file' },
      { path: 'Projects/Work/Deep', type: 'directory' },
      { path: 'Projects/Work/Deep/d.md', type: 'file' },
    ]);
    // No out-of-scope folder was ever listed upstream.
    expect(listed).not.toContain('Private');
    expect(listed).not.toContain('Projects/Other');
  });

  it('walks into the scope at depth 3, marking only the depth-stopped folder truncated', async () => {
    scope(NESTED);
    const out = await list({ depth: 3 });
    expect(out.entries).toEqual([
      { path: 'Projects', type: 'directory' },
      { path: 'Projects/Work', type: 'directory' },
      { path: 'Projects/Work/w.md', type: 'file' },
      { path: 'Projects/Work/Deep', type: 'directory', truncated: true },
    ]);
    expect(out.totals).toEqual({ entries: 4, files: 1, directories: 3 });
  });

  it('accepts an ancestor as `path` and returns only the scope beneath it', async () => {
    scope(NESTED);
    const out = await list({ path: 'Projects' });
    expect(out.entries).toEqual([
      { path: 'Projects/Work', type: 'directory' },
      { path: 'Projects/Work/w.md', type: 'file' },
      { path: 'Projects/Work/Deep', type: 'directory', truncated: true },
    ]);
  });

  it('renders the scoped root listing identically on both wire surfaces', async () => {
    scope(NESTED);
    const res = await runToolContract(obsidianListNotes, {});
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      path: '',
      entries: [
        { path: 'Projects', type: 'directory' },
        { path: 'Projects/Work', type: 'directory', truncated: true },
      ],
      totals: { entries: 2, files: 0, directories: 2 },
    });
    const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toBe(
      [
        '**(vault root)** — 2 entries · 0 files, 2 directories · depth=2 · limit=200',
        '',
        'Entry `type`: a trailing `/` marks a `directory`; every other line is a `file`.',
        '```',
        '└── Projects/',
        '    └── Work/ [truncated — pass deeper `depth` to expand]',
        '```',
      ].join('\n'),
    );
  });

  it('refuses a non-ancestor `path` with path_forbidden before any upstream call', async () => {
    scope(NESTED);
    for (const path of ['Private', 'Proj', 'Projects/Other']) {
      expect(await contractErrorOf(obsidianListNotes, { path })).toMatchObject({
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'path_forbidden', subreason: 'outside_read_paths', path },
      });
    }
    expect(listed).toEqual([]);
  });

  it('lists only a scoped file under its folder', async () => {
    scope(
      { readPaths: ['work/plan.md'] },
      { '': ['Work/', 'todo.md'], Work: ['plan.md', 'salary.md', 'Sub/'], 'Work/Sub': ['x.md'] },
    );
    expect((await list({})).entries).toEqual([
      { path: 'Work', type: 'directory' },
      { path: 'Work/plan.md', type: 'file' },
    ]);
    expect((await list({ path: 'Work' })).entries).toEqual([
      { path: 'Work/plan.md', type: 'file' },
    ]);
  });

  it('reaches a write-path scope from the root, until OBSIDIAN_READ_ONLY hides it', async () => {
    const config = { readPaths: ['private'], writePaths: ['projects/work'] };
    scope(config);
    expect((await list({ depth: 1 })).entries.map((e) => e.path)).toEqual(['Private', 'Projects']);
    expect((await list({ path: 'Projects', depth: 1 })).entries.map((e) => e.path)).toEqual([
      'Projects/Work',
    ]);

    scope({ ...config, readOnly: true });
    expect((await list({ depth: 1 })).entries.map((e) => e.path)).toEqual(['Private']);
  });

  it('reports an empty scoped listing with the empty notice', async () => {
    scope({ readPaths: ['nowhere/deep'] });
    const ctx = createMockContext({ errors: obsidianListNotes.errors });
    const out = await obsidianListNotes.handler(obsidianListNotes.input.parse({}), ctx);
    expect(out.entries).toEqual([]);
    expect(out.totals).toEqual({ entries: 0, files: 0, directories: 0 });
    expect(getEnrichment(ctx).notice).toBe(
      'The directory is empty or no entries matched the active filters.',
    );
  });

  it('counts totals and the entry cap over returned entries only', async () => {
    const crowded = Array.from({ length: 1100 }, (_, i) => `n${i}.md`);
    scope(NESTED, {
      ...VAULT,
      '': [...crowded, 'Projects/'],
    });
    const out = await list({ depth: 3 });
    expect(out.excluded).toBeUndefined();
    expect(out.totals).toEqual({ entries: 4, files: 1, directories: 3 });
  });

  it('drops a denied folder at every level of a deny-only walk, on both wire surfaces', async () => {
    scope({ denyPaths: ['private', 'projects/other'] });
    const res = await runToolContract(obsidianListNotes, { depth: 5 });
    expect(res.isError).toBeFalsy();
    expect((res.structuredContent as { entries: unknown[] }).entries).toEqual([
      { path: 'todo.md', type: 'file' },
      { path: 'Projects', type: 'directory' },
      { path: 'Projects/Work', type: 'directory' },
      { path: 'Projects/Work/w.md', type: 'file' },
      { path: 'Projects/Work/Deep', type: 'directory' },
      { path: 'Projects/Work/Deep/d.md', type: 'file' },
      { path: 'Projects/readme.md', type: 'file' },
      { path: 'Proj', type: 'directory' },
      { path: 'Proj/p.md', type: 'file' },
    ]);
    const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('Work/');
    expect(text).not.toMatch(/Private|Other/);
    // A denied folder is never listed upstream either.
    expect(listed).not.toContain('Private');
    expect(listed).not.toContain('Projects/Other');
  });

  it('lists nothing on the way to an allow prefix inside a denied folder', async () => {
    scope({ readPaths: ['projects/work/deep'], denyPaths: ['projects/work'] });
    expect((await list({ depth: 5 })).entries).toEqual([]);
    expect(listed).toEqual(['']);
    expect(await contractErrorOf(obsidianListNotes, { path: 'Projects' })).toMatchObject({
      data: { reason: 'path_forbidden', subreason: 'outside_read_paths', activeScope: [] },
    });
  });

  it('refuses a denied `path` with denied_path, naming no scope', async () => {
    scope({ denyPaths: ['private', 'projects/other'] });
    for (const path of ['Private', 'Projects/Other', 'projects//other']) {
      const error = await contractErrorOf(obsidianListNotes, { path });
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'path_forbidden', subreason: 'denied_path', path },
      });
      expect(error.data).not.toHaveProperty('activeScope');
    }
    expect(listed).toEqual([]);
  });

  it('leaves listings unchanged when OBSIDIAN_READ_PATHS is unset', async () => {
    scope({ writePaths: ['projects/work'], readOnly: false });
    expect((await list({ depth: 1 })).entries.map((e) => e.path)).toEqual([
      'todo.md',
      'Private',
      'Projects',
      'Proj',
    ]);
  });
});

describe('obsidian_list_notes / #180 paging, cursors, clamping, and call-budget early stop', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setObsidianService(undefined);
  });

  function installVault(
    vault: Record<string, string[]>,
    config: Partial<ServerConfig> = {},
    onFetch?: (dir: string, init: Parameters<ObsidianFetch>[1]) => Promise<void> | void,
  ) {
    const listed: string[] = [];
    const fetchImpl: ObsidianFetch = async (url, init) => {
      const dir = decodeURIComponent(new URL(url).pathname)
        .replace(/^\/vault\/?/, '')
        .replace(/\/$/, '');
      listed.push(dir);
      if (onFetch) await onFetch(dir, init);
      const files = vault[dir];
      if (!files) {
        return mockResponse(JSON.stringify({ message: 'Not Found', errorCode: 40400 }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      return mockResponse(JSON.stringify({ files }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const service = new ObsidianService(makeTestConfig(config), fetchImpl);
    setObsidianService(service);
    return { listed, service };
  }

  it('pages across multi-level nested directories without duplicates, skips, or speculative fetches, and renders continuation headers', async () => {
    const vault = {
      '': ['A.md', 'Projects/', 'Z.md'],
      Projects: ['Plan.md', 'notes/', 'Tail.md'],
      'Projects/notes': ['d1.md', 'd2.md', 'deep/'],
      'Projects/notes/deep': ['hidden.md'],
    };
    const { listed } = installVault(vault);

    // Page 1 (limit=2): A.md, Projects -> stops BEFORE fetching Projects/!
    const p1 = await runToolContract(obsidianListNotes, { depth: 3, limit: 2 });
    expect(p1.isError).toBeFalsy();
    const s1 = p1.structuredContent as {
      entries: Array<{ path: string; type: string; truncated?: boolean }>;
      nextCursor?: string;
      appliedFilters: { depth: number; limit: number };
      excluded?: { reason: string; cap?: number; hint: string };
    };
    expect(s1.entries.map((e) => e.path)).toEqual(['A.md', 'Projects']);
    expect(s1.appliedFilters).toEqual({ depth: 3, limit: 2 });
    expect(s1.excluded?.reason).toBe('entry_cap');
    expect(s1.excluded?.cap).toBe(2);
    expect(s1.nextCursor).toEqual(expect.any(String));
    // No speculative fetch of Projects/ when page 1 already filled.
    expect(listed).toEqual(['']);

    // Walk remaining pages with varying limits (inherited 2, override 3, override with default 200).
    const allEntries = [...s1.entries];
    const cursor = s1.nextCursor;
    const p2 = await runToolContract(obsidianListNotes, { depth: 3, cursor });
    const s2 = p2.structuredContent as typeof s1;
    expect(s2.appliedFilters.limit).toBe(2);
    expect(s2.entries.map((e) => e.path)).toEqual(['Projects/Plan.md', 'Projects/notes']);
    const t2 = p2.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(t2).toContain('Projects/ (continued)');
    expect(t2).toContain(`_Next page cursor: \`${s2.nextCursor}\`_`);
    allEntries.push(...s2.entries);

    const p3 = await runToolContract(obsidianListNotes, {
      depth: 3,
      cursor: s2.nextCursor,
      limit: 3,
    });
    const s3 = p3.structuredContent as typeof s1;
    expect(s3.appliedFilters.limit).toBe(3);
    expect(s3.entries).toEqual([
      { path: 'Projects/notes/d1.md', type: 'file' },
      { path: 'Projects/notes/d2.md', type: 'file' },
      { path: 'Projects/notes/deep', type: 'directory', truncated: true },
    ]);
    const t3 = p3.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(t3).toContain('Projects/notes/ (continued)');
    allEntries.push(...s3.entries);

    // Override with default limit=200 finishes remaining entries with 0 extra fetches (already in frames!).
    const fetchedBeforeFinal = listed.length;
    const p4 = await runToolContract(obsidianListNotes, {
      depth: 3,
      cursor: s3.nextCursor,
      limit: 200,
    });
    const s4 = p4.structuredContent as typeof s1;
    expect(listed.length).toBe(fetchedBeforeFinal);
    expect(s4.appliedFilters.limit).toBe(200);
    expect(s4.entries.map((e) => e.path)).toEqual(['Projects/Tail.md', 'Z.md']);
    expect(s4.nextCursor).toBeUndefined();
    expect(s4.excluded).toBeUndefined();
    const t4 = p4.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(t4).toContain('Projects/ (continued)');
    allEntries.push(...s4.entries);

    expect(allEntries).toEqual([
      { path: 'A.md', type: 'file' },
      { path: 'Projects', type: 'directory' },
      { path: 'Projects/Plan.md', type: 'file' },
      { path: 'Projects/notes', type: 'directory' },
      { path: 'Projects/notes/d1.md', type: 'file' },
      { path: 'Projects/notes/d2.md', type: 'file' },
      { path: 'Projects/notes/deep', type: 'directory', truncated: true },
      { path: 'Projects/Tail.md', type: 'file' },
      { path: 'Z.md', type: 'file' },
    ]);
    // Depth-3 cut-off directory was never fetched.
    expect(listed).not.toContain('Projects/notes/deep');
  });

  it('omits nextCursor and excluded when filtered entries land on an exact page boundary', async () => {
    installVault({
      '': ['a.md', 'b.md', 'pic.png', 'other.pdf'],
    });

    const res = await runToolContract(obsidianListNotes, {
      depth: 1,
      extension: 'md',
      limit: 2,
    });
    expect(res.isError).toBeFalsy();
    const s = res.structuredContent as {
      entries: Array<{ path: string }>;
      nextCursor?: string;
      excluded?: unknown;
    };
    expect(s.entries.map((e) => e.path)).toEqual(['a.md', 'b.md']);
    expect(s.nextCursor).toBeUndefined();
    expect(s.excluded).toBeUndefined();
  });

  it('handles a continuation page pointing at an unvisited subdirectory whose entries all filter out', async () => {
    installVault({
      '': ['Sub/'],
      Sub: ['image.png', 'video.mp4'],
    });

    const p1 = await runToolContract(obsidianListNotes, {
      depth: 2,
      extension: 'md',
      limit: 1,
    });
    const s1 = p1.structuredContent as { entries: Array<{ path: string }>; nextCursor?: string };
    expect(s1.entries.map((e) => e.path)).toEqual(['Sub']);
    expect(s1.nextCursor).toEqual(expect.any(String));

    const p2 = await runToolContract(obsidianListNotes, {
      depth: 2,
      extension: 'md',
      cursor: s1.nextCursor,
    });
    const s2 = p2.structuredContent as {
      entries: unknown[];
      nextCursor?: string;
      excluded?: unknown;
      notice?: string;
    };
    expect(s2.entries).toEqual([]);
    expect(s2.nextCursor).toBeUndefined();
    expect(s2.excluded).toBeUndefined();
    expect(s2.notice).toContain('No more entries');
  });

  it('omits continuation header for the listed subdirectory on page 1 and emits it for nested orphans on page 2', async () => {
    installVault({
      Projects: ['notes/', 'root.md'],
      'Projects/notes': ['n1.md', 'n2.md'],
    });

    const p1 = await runToolContract(obsidianListNotes, {
      path: 'Projects',
      depth: 2,
      limit: 2,
    });
    const t1 = p1.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(t1).not.toContain('(continued)');
    const s1 = p1.structuredContent as { nextCursor?: string };

    const p2 = await runToolContract(obsidianListNotes, {
      path: 'Projects',
      depth: 2,
      cursor: s1.nextCursor,
    });
    const t2 = p2.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(t2).toContain('Projects/notes/ (continued)');
  });

  it('stops early before exhausting the call budget (<= 5_000 ms remaining) and resumes cleanly on a fresh context', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-12-13T00:00:00Z'));

    const vault = {
      '': ['Dir1/', 'Dir2/', 'Dir3/'],
      Dir1: ['a.md'],
      Dir2: ['b.md'],
      Dir3: ['c.md'],
    };
    // Default callBudgetMs = 45_000 ms; each listing takes 21_000 ms.
    // After 2 listings ('' + 'Dir1'), 42_000 ms elapsed -> 3_000 ms remaining (<= 5_000 ms reserve).
    const { listed } = installVault(vault, { requestTimeoutMs: 30_000 }, () => {
      vi.advanceTimersByTime(21_000);
    });

    const p1 = await runToolContract(obsidianListNotes, { depth: 2, limit: 200 });
    expect(p1.isError).toBeFalsy();
    const s1 = p1.structuredContent as {
      entries: Array<{ path: string }>;
      nextCursor?: string;
      excluded?: { reason: string; budgetMs?: number; hint: string };
      notice?: string;
    };
    expect(listed).toEqual(['', 'Dir1']);
    expect(s1.entries.map((e) => e.path)).toEqual(['Dir1', 'Dir1/a.md', 'Dir2']);
    expect(s1.excluded).toMatchObject({
      reason: 'call_budget',
      budgetMs: 45_000,
      hint: expect.stringContaining('nextCursor'),
    });
    expect(s1.nextCursor).toEqual(expect.any(String));
    const t1 = p1.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(t1).toContain('call_budget');
    expect(t1).toContain('budgetMs=45000');
    expect(t1).toContain(s1.nextCursor!);

    // Resume on a fresh call context (fresh 45 s budget): picks up right at Dir2 and Dir3.
    const p2 = await runToolContract(obsidianListNotes, {
      depth: 2,
      cursor: s1.nextCursor,
    });
    expect(p2.isError).toBeFalsy();
    const s2 = p2.structuredContent as typeof s1;
    expect(listed).toEqual(['', 'Dir1', 'Dir2', 'Dir3']);
    expect(s2.entries.map((e) => e.path)).toEqual(['Dir2/b.md', 'Dir3', 'Dir3/c.md']);
    expect(s2.nextCursor).toBeUndefined();
    expect(s2.excluded).toBeUndefined();
  });

  it('pauses with call_budget when a later subdirectory listing throws obsidian_timeout, and rethrows when zero listings succeeded or caller aborted', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-12-13T00:00:00Z'));

    // Case 1: Listing 1 succeeds, listing 2 stalls until obsidian_timeout -> returns partial + nextCursor.
    let stallDir2 = true;
    const hangUntilAbort = (signal: AbortSignal | undefined) => {
      if (signal?.aborted) return Promise.reject(signal.reason);
      return new Promise<never>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    };

    const fetchImpl: ObsidianFetch = async (url, init) => {
      const dir = decodeURIComponent(new URL(url).pathname)
        .replace(/^\/vault\/?/, '')
        .replace(/\/$/, '');
      if (dir === '') {
        return mockResponse(JSON.stringify({ files: ['Slow/'] }), { status: 200 });
      }
      if (dir === 'Slow' && stallDir2) {
        return hangUntilAbort(init.signal);
      }
      return mockResponse(JSON.stringify({ files: ['done.md'] }), { status: 200 });
    };
    setObsidianService(new ObsidianService(makeTestConfig({ requestTimeoutMs: 1_000 }), fetchImpl));

    const pending = runToolContract(obsidianListNotes, { depth: 2 });
    // Advance past request timeout + retries + call budget so Slow/ fails obsidian_timeout.
    await vi.advanceTimersByTimeAsync(50_000);
    const partial = await pending;
    expect(partial.isError).toBeFalsy();
    const sp = partial.structuredContent as {
      entries: Array<{ path: string }>;
      nextCursor?: string;
      excluded?: { reason: string; budgetMs?: number };
    };
    expect(sp.entries.map((e) => e.path)).toEqual(['Slow']);
    expect(sp.excluded?.reason).toBe('call_budget');
    expect(sp.nextCursor).toEqual(expect.any(String));

    // Resuming once Slow/ answers returns its children.
    stallDir2 = false;
    const resumed = await runToolContract(obsidianListNotes, {
      depth: 2,
      cursor: sp.nextCursor,
    });
    expect(resumed.isError).toBeFalsy();
    expect(
      (resumed.structuredContent as { entries: Array<{ path: string }> }).entries.map(
        (e) => e.path,
      ),
    ).toEqual(['Slow/done.md']);

    // Case 2: Zero completed listings (root stalls) -> still throws obsidian_timeout.
    setObsidianService(
      new ObsidianService(makeTestConfig({ requestTimeoutMs: 1_000 }), async (_url, init) =>
        hangUntilAbort(init.signal),
      ),
    );
    const rootErrPromise = contractErrorOf(obsidianListNotes, { depth: 1 });
    await vi.advanceTimersByTimeAsync(50_000);
    const rootErr = await rootErrPromise;
    expect(rootErr).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'obsidian_timeout' },
    });

    // Case 3: Caller abort after 1 completed listing -> NEVER swallowed into call_budget.
    const controller = new AbortController();
    setObsidianService(
      new ObsidianService(makeTestConfig({ requestTimeoutMs: 30_000 }), async (url, init) => {
        const dir = decodeURIComponent(new URL(url).pathname)
          .replace(/^\/vault\/?/, '')
          .replace(/\/$/, '');
        if (dir === '') {
          return mockResponse(JSON.stringify({ files: ['Sub/'] }), { status: 200 });
        }
        controller.abort(new Error('caller cancelled'));
        return hangUntilAbort(init.signal);
      }),
    );
    await expect(
      obsidianListNotes.handler(
        obsidianListNotes.input.parse({ depth: 2 }),
        createMockContext({ signal: controller.signal, errors: obsidianListNotes.errors }),
      ),
    ).rejects.toThrow(/caller cancelled/);
  });

  it('keeps denied paths out of cursors and rejects tampered, out-of-scope, cross-tool, and filter-mismatched cursors with 0 upstream requests', async () => {
    const { listed } = installVault(
      {
        '': ['Work/', 'Private/', 'public.md', 'Work2/'],
        Work: ['a.md', 'b.md'],
        Work2: ['c.md'],
        Private: ['secret.md'],
      },
      { readPaths: ['work', 'work2'], denyPaths: ['private'] },
    );

    const p1 = await runToolContract(obsidianListNotes, { depth: 2, limit: 2 });
    const s1 = p1.structuredContent as { nextCursor?: string };
    expect(s1.nextCursor).toEqual(expect.any(String));

    // Decoded cursor contains zero denied or out-of-scope paths.
    const decoded = decodeCursor(s1.nextCursor!, createMockContext());
    expect(JSON.stringify(decoded)).not.toMatch(/Private|secret|public\.md/i);

    const fetchedBeforeRejections = listed.length;

    const badCursors: Array<[string, Record<string, unknown>]> = [
      ['malformed', { cursor: 'not-a-cursor' }],
      ['list_tags cursor', { cursor: encodeCursor({ offset: 1, limit: 2, tool: 'list_tags' }) }],
      ['search_notes cursor', { cursor: encodeCursor({ offset: 1, limit: 2 }) }],
      ['path mismatch', { path: 'Work', depth: 2, cursor: s1.nextCursor }],
      ['depth mismatch', { depth: 3, cursor: s1.nextCursor }],
      ['extension mismatch', { depth: 2, extension: 'md', cursor: s1.nextCursor }],
      ['nameRegex mismatch', { depth: 2, nameRegex: '^Work', cursor: s1.nextCursor }],
      [
        'tampered denied dir in frames',
        {
          depth: 2,
          cursor: encodeCursor({
            offset: 1,
            limit: 2,
            tool: 'list_notes',
            root: '',
            depth: 2,
            frames: [{ d: 'Private', dp: 2 }],
          }),
        },
      ],
      [
        'tampered denied entry in frame.a',
        {
          depth: 2,
          cursor: encodeCursor({
            offset: 1,
            limit: 2,
            tool: 'list_notes',
            root: '',
            depth: 2,
            frames: [{ d: '', dp: 1, a: ['Private/'], i: 0 }],
          }),
        },
      ],
      [
        'tampered traversal entry in frame.a',
        {
          depth: 2,
          cursor: encodeCursor({
            offset: 1,
            limit: 2,
            tool: 'list_notes',
            root: '',
            depth: 2,
            frames: [{ d: 'Work', dp: 2, a: ['../Private/'], i: 0 }],
          }),
        },
      ],
      [
        'tampered non-monotonic frame depths',
        {
          depth: 3,
          cursor: encodeCursor({
            offset: 1,
            limit: 2,
            tool: 'list_notes',
            root: '',
            depth: 3,
            frames: [
              { d: 'Work', dp: 2, a: ['a.md'], i: 0 },
              { d: '', dp: 1, a: ['Work/'], i: 0 },
            ],
          }),
        },
      ],
      [
        'tampered non-top unvisited frame',
        {
          depth: 3,
          cursor: encodeCursor({
            offset: 1,
            limit: 2,
            tool: 'list_notes',
            root: '',
            depth: 3,
            frames: [
              { d: '', dp: 1 },
              { d: 'Work', dp: 2, a: ['a.md'], i: 0 },
            ],
          }),
        },
      ],
      [
        'cursor offset near MAX_SAFE_INTEGER that would overflow nextCursor offset',
        {
          depth: 2,
          limit: 1,
          cursor: encodeCursor({
            offset: Number.MAX_SAFE_INTEGER,
            limit: 1,
            tool: 'list_notes',
            root: '',
            depth: 2,
            frames: [{ d: '', dp: 1, a: ['Work/', 'Work2/'], i: 0 }],
          }),
        },
      ],
    ];

    for (const [label, input] of badCursors) {
      const err = await contractErrorOf(obsidianListNotes, input);
      expect(err, label).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_cursor' },
      });
    }
    expect(listed.length).toBe(fetchedBeforeRejections);
  });

  it('clamps limit above 10_000 with composed notice and counter, omits raise-limit at cap, and rejects when clampLimits is false', async () => {
    const counterSpy = vi.spyOn(limitClampedCounter, 'add');
    const huge = Array.from({ length: 10_002 }, (_, i) => `n${i}.md`);
    installVault({ '': huge });

    const res = await runToolContract(obsidianListNotes, { depth: 1, limit: 15_000 });
    expect(res.isError).toBeFalsy();
    const s = res.structuredContent as {
      entries: unknown[];
      appliedFilters: { limit: number };
      nextCursor?: string;
      excluded?: { reason: string; cap?: number; hint: string };
      notice?: string;
    };
    expect(s.entries).toHaveLength(10_000);
    expect(s.appliedFilters.limit).toBe(10_000);
    expect(s.excluded?.reason).toBe('entry_cap');
    expect(s.excluded?.cap).toBe(10_000);
    expect(s.excluded?.hint).not.toMatch(/raise `limit`/i);
    expect(s.notice).toContain('15000');
    expect(s.notice).toContain('10000');
    expect(s.notice).toContain('nextCursor');
    expect(counterSpy).toHaveBeenCalledWith(1, { 'mcp.tool.name': 'obsidian_list_notes' });

    // Strict mode (OBSIDIAN_CLAMP_LIMITS=false) rejects limit=10_001 with 0 upstream requests.
    const strict = buildListNotesTool({ clampLimits: false });
    const { listed } = installVault({ '': ['a.md'] });
    const rejected = await runToolContract(strict, { depth: 1, limit: 10_001 });
    expect(rejected.isError).toBe(true);
    expect(listed).toEqual([]);
  });

  it('separates a continued orphan folder group from trailing root entries with a blank line in content[]', async () => {
    installVault({
      '': ['Projects/', 'Z.md'],
      Projects: ['First.md', 'Tail.md'],
    });

    const p1 = await runToolContract(obsidianListNotes, { depth: 2, limit: 2 });
    const p1Cursor = (p1.structuredContent as { nextCursor: string }).nextCursor;
    const p2 = await runToolContract(obsidianListNotes, { depth: 2, limit: 5, cursor: p1Cursor });
    const text = (p2.content[0] as { text: string }).text;

    expect(text).toContain('Projects/ (continued)\n└── Tail.md\n\n└── Z.md');
  });

  it('resumes its own nextCursor when path uses Windows backslashes or repeated slashes, while still rejecting traversal', async () => {
    installVault({
      'Projects/Sub': ['a.md', 'Child/', 'z.md'],
      'Projects/Sub/Child': ['c1.md', 'c2.md'],
    });

    for (const path of ['Projects\\Sub', 'Projects//Sub']) {
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const res = await runToolContract(obsidianListNotes, {
          path,
          depth: 2,
          limit: 2,
          ...(cursor ? { cursor } : {}),
        });
        expect(res.isError, `${path} page ${page}`).toBeFalsy();
        const s = res.structuredContent as {
          entries: Array<{ path: string }>;
          nextCursor?: string;
        };
        seen.push(...s.entries.map((e) => e.path));
        cursor = s.nextCursor;
        if (!cursor) break;
      }
      expect(seen, path).toEqual([
        `${path}/a.md`,
        `${path}/Child`,
        `${path}/Child/c1.md`,
        `${path}/Child/c2.md`,
        `${path}/z.md`,
      ]);
    }

    const traversalCursor = encodeCursor({
      offset: 1,
      limit: 2,
      tool: 'list_notes',
      root: 'Projects/../Sub',
      depth: 2,
      frames: [{ d: 'Projects/../Sub', dp: 1, a: ['a.md'], i: 0 }],
    });
    const traversalErr = await contractErrorOf(obsidianListNotes, {
      path: 'Projects/../Sub',
      depth: 2,
      cursor: traversalCursor,
    });
    expect(traversalErr).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_cursor' },
    });
  });
});
