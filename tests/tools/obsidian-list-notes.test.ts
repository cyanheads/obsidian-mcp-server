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
import { obsidianSearchNotes } from '@/mcp-server/tools/definitions/obsidian-search-notes.tool.js';
import {
  type ObsidianFetch,
  ObsidianService,
  setObsidianService,
} from '@/services/obsidian/obsidian-service.js';
import {
  contractErrorOf,
  expectLinearCost,
  jsonLogicVault,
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

/**
 * Folder listings of a vault holding `paths`, as the Local REST API returns
 * them: unique child names, folders with a trailing `/`, in JavaScript's
 * default sort order. A folder holding no file has no listing.
 */
function listingsOf(paths: Iterable<string>): Record<string, string[]> {
  const children = new Map<string, Set<string>>();
  for (const path of paths) {
    const segments = path.split('/');
    for (let i = 0; i < segments.length; i++) {
      const dir = segments.slice(0, i).join('/');
      const name = `${segments[i]}${i < segments.length - 1 ? '/' : ''}`;
      children.set(dir, (children.get(dir) ?? new Set()).add(name));
    }
  }
  return Object.fromEntries([...children].map(([dir, names]) => [dir, [...names].sort()]));
}

describe('obsidian_list_notes / #180 paging, cursors, clamping, and call-budget early stop', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setObsidianService(undefined);
  });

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

  it('treats exact cursor: "" as unset (matching omitted cursor) while rejecting whitespace-only cursor with 0 upstream requests', async () => {
    const { listed } = installVault({ '': ['a.md', 'b.md'] });

    const omitted = await runToolContract(obsidianListNotes, { depth: 1, limit: 1 });
    const empty = await runToolContract(obsidianListNotes, { depth: 1, limit: 1, cursor: '' });
    expect(empty.isError).toBeFalsy();
    const omittedStruct = omitted.structuredContent as Record<string, unknown> & {
      nextCursor: string;
    };
    const emptyStruct = empty.structuredContent as Record<string, unknown> & {
      nextCursor: string;
    };
    expect({ ...emptyStruct, nextCursor: '<cursor>' }).toEqual({
      ...omittedStruct,
      nextCursor: '<cursor>',
    });
    const decodedOmitted = decodeCursor(omittedStruct.nextCursor, createMockContext()) as Record<
      string,
      unknown
    >;
    const decodedEmpty = decodeCursor(emptyStruct.nextCursor, createMockContext()) as Record<
      string,
      unknown
    >;
    expect({ ...decodedEmpty, walk: '<walk>' }).toEqual({ ...decodedOmitted, walk: '<walk>' });
    expect(decodedEmpty.walk).toEqual(expect.any(String));
    expect(decodedEmpty.walk).not.toBe(decodedOmitted.walk);
    const omittedText = (omitted.content[0] as { text: string }).text.replaceAll(
      omittedStruct.nextCursor,
      '<cursor>',
    );
    const emptyText = (empty.content[0] as { text: string }).text.replaceAll(
      emptyStruct.nextCursor,
      '<cursor>',
    );
    expect(emptyText).toBe(omittedText);
    const fetchedAfterEmpty = listed.length;

    const wsErr = await contractErrorOf(obsidianListNotes, { depth: 1, cursor: '   ' });
    expect(wsErr).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_cursor' },
    });
    expect(listed.length).toBe(fetchedAfterEmpty);
  });
});

describe('obsidian_list_notes / #187 compact cursors, walk cache, and backslash round-trip', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setObsidianService(undefined);
  });

  it('keeps page-1 nextCursor under 1 KB on a 20,000-entry flat folder and resumes on cache hit with 0 extra listFiles calls', async () => {
    const huge = Array.from(
      { length: 20_000 },
      (_, i) => `2026-12-15-project-meeting-notes-entry-${String(i).padStart(5, '0')}.md`,
    );
    const { listed } = installVault({ '': huge });

    const p1 = await runToolContract(obsidianListNotes, { depth: 1, limit: 200 });
    expect(p1.isError).toBeFalsy();
    const s1 = p1.structuredContent as {
      entries: Array<{ path: string }>;
      nextCursor?: string;
    };
    expect(s1.entries).toHaveLength(200);
    expect(s1.nextCursor).toEqual(expect.any(String));
    expect(s1.nextCursor!.length).toBeLessThan(1024);

    const decoded = decodeCursor(s1.nextCursor!, createMockContext());
    expect(decoded.walk).toEqual(expect.any(String));
    expect(decoded.frames).toEqual([{ d: '', dp: 1, i: 200, after: huge[199] }]);
    expect(listed).toEqual(['']);

    // Page 2 resumes from walk cache with 0 additional listFiles calls.
    const p2 = await runToolContract(obsidianListNotes, {
      depth: 1,
      limit: 200,
      cursor: s1.nextCursor,
    });
    expect(p2.isError).toBeFalsy();
    const s2 = p2.structuredContent as {
      entries: Array<{ path: string }>;
      nextCursor?: string;
    };
    expect(listed).toEqual(['']);
    expect(s2.entries.map((e) => e.path)).toEqual(huge.slice(200, 400));
    expect(s2.nextCursor!.length).toBeLessThan(1024);
  });

  it('evicts the walk cache entry upon walk completion and falls back cleanly on cache miss (TTL expiry, restart, unknown walk id, and mutations)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-12-15T00:00:00Z'));

    const vault: Record<string, string[]> = {
      '': ['a.md', 'b.md', 'c.md', 'd.md', 'e.md'],
    };
    const { listed } = installVault(vault);

    // Page 1 caches the walk; page 2 hits cache with 0 extra fetches; page 3 finishes and deletes the walk.
    const p1 = await runToolContract(obsidianListNotes, { depth: 1, limit: 2 });
    const c1 = (p1.structuredContent as { nextCursor: string }).nextCursor;
    expect(listed).toEqual(['']);

    const p2 = await runToolContract(obsidianListNotes, { depth: 1, limit: 2, cursor: c1 });
    const s2 = p2.structuredContent as { entries: Array<{ path: string }>; nextCursor?: string };
    expect(s2.entries.map((e) => e.path)).toEqual(['c.md', 'd.md']);
    expect(listed).toEqual(['']);

    const p3 = await runToolContract(obsidianListNotes, {
      depth: 1,
      limit: 2,
      cursor: s2.nextCursor,
    });
    const s3 = p3.structuredContent as { entries: Array<{ path: string }>; nextCursor?: string };
    expect(s3.entries.map((e) => e.path)).toEqual(['e.md']);
    expect(s3.nextCursor).toBeUndefined();
    expect(listed).toEqual(['']);

    // Replaying c1 after completion misses cache (walk was deleted) and re-lists cleanly.
    const replayAfterDone = await runToolContract(obsidianListNotes, {
      depth: 1,
      limit: 2,
      cursor: c1,
    });
    expect(replayAfterDone.isError).toBeFalsy();
    expect(
      (replayAfterDone.structuredContent as { entries: Array<{ path: string }> }).entries.map(
        (e) => e.path,
      ),
    ).toEqual(['c.md', 'd.md']);
    expect(listed).toEqual(['', '']);

    // TTL expiry: advance past 5 minutes -> cache miss re-lists cleanly.
    const cAfterReplay = (replayAfterDone.structuredContent as { nextCursor: string }).nextCursor;
    vi.advanceTimersByTime(5 * 60_000 + 1);
    const afterExpiry = await runToolContract(obsidianListNotes, {
      depth: 1,
      limit: 2,
      cursor: cAfterReplay,
    });
    expect(
      (afterExpiry.structuredContent as { entries: Array<{ path: string }> }).entries.map(
        (e) => e.path,
      ),
    ).toEqual(['e.md']);
    expect(listed).toEqual(['', '', '']);

    // Unknown walk id in cursor: misses cache, re-lists cleanly.
    const decodedC1 = decodeCursor(c1, createMockContext());
    const unknownWalkCursor = encodeCursor({ ...decodedC1, walk: 'unknown-walk-id' });
    const afterUnknown = await runToolContract(obsidianListNotes, {
      depth: 1,
      limit: 2,
      cursor: unknownWalkCursor,
    });
    expect(
      (afterUnknown.structuredContent as { entries: Array<{ path: string }> }).entries.map(
        (e) => e.path,
      ),
    ).toEqual(['c.md', 'd.md']);
    expect(listed).toHaveLength(4);

    // Process restart / multi-instance (fresh ObsidianService): re-lists cleanly.
    const fresh = installVault(vault);
    const onFreshSvc = await runToolContract(obsidianListNotes, {
      depth: 1,
      limit: 5,
      cursor: c1,
    });
    expect(
      (onFreshSvc.structuredContent as { entries: Array<{ path: string }> }).entries.map(
        (e) => e.path,
      ),
    ).toEqual(['c.md', 'd.md', 'e.md']);
    expect(fresh.listed).toEqual(['']);

    // Mutation on cache miss — entry inserted before `after` ('b.md'): locates 'b.md' and resumes at 'c.md'.
    const shifted = installVault({ '': ['0.md', 'a.md', 'b.md', 'c.md', 'd.md'] });
    const afterShift = await runToolContract(obsidianListNotes, {
      depth: 1,
      limit: 5,
      cursor: c1,
    });
    expect(
      (afterShift.structuredContent as { entries: Array<{ path: string }> }).entries.map(
        (e) => e.path,
      ),
    ).toEqual(['c.md', 'd.md']);
    expect(shifted.listed).toEqual(['']);

    // Mutation on cache miss — `after` ('b.md') deleted: resumes at the first name greater than it.
    const deleted = installVault({ '': ['a.md', 'c.md', 'd.md', 'e.md'] });
    const afterDelete = await runToolContract(obsidianListNotes, {
      depth: 1,
      limit: 5,
      cursor: c1,
    });
    expect(
      (afterDelete.structuredContent as { entries: Array<{ path: string }> }).entries.map(
        (e) => e.path,
      ),
    ).toEqual(['c.md', 'd.md', 'e.md']);
    expect(deleted.listed).toEqual(['']);
  });

  it('round-trips entries and subdirectories containing backslashes across pages', async () => {
    installVault({
      '': ['a.md', 'b\\c.md', 'd.md'],
    });

    const flatSeen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const res = await runToolContract(obsidianListNotes, {
        depth: 1,
        limit: 1,
        ...(cursor ? { cursor } : {}),
      });
      expect(res.isError, `flat page ${page}`).toBeFalsy();
      const s = res.structuredContent as {
        entries: Array<{ path: string }>;
        nextCursor?: string;
      };
      flatSeen.push(...s.entries.map((e) => e.path));
      cursor = s.nextCursor;
      if (!cursor) break;
    }
    expect(flatSeen).toEqual(['a.md', 'b\\c.md', 'd.md']);

    // Subdirectory containing a backslash at depth 2.
    installVault({
      '': ['sub\\dir/', 'z.md'],
      'sub/dir': ['inside.md'],
    });
    const nestedSeen: string[] = [];
    cursor = undefined;
    for (let page = 0; page < 5; page++) {
      const res = await runToolContract(obsidianListNotes, {
        depth: 2,
        limit: 1,
        ...(cursor ? { cursor } : {}),
      });
      expect(res.isError, `nested page ${page}`).toBeFalsy();
      const s = res.structuredContent as {
        entries: Array<{ path: string }>;
        nextCursor?: string;
      };
      nestedSeen.push(...s.entries.map((e) => e.path));
      cursor = s.nextCursor;
      if (!cursor) break;
    }
    expect(nestedSeen).toEqual(['sub\\dir', 'sub\\dir/inside.md', 'z.md']);
  });

  it('rejects tampered compact cursors (traversal, slashes, out-of-scope, malformed frame state, bad walk) with 0 upstream calls', async () => {
    const { listed } = installVault(
      {
        '': ['Work/', 'Private/'],
        Work: ['a.md', 'b.md'],
        Private: ['secret.md'],
      },
      { readPaths: ['work'], denyPaths: ['private'] },
    );

    const bad: Array<[string, Record<string, unknown>]> = [
      [
        'backslash traversal in frame dir',
        {
          depth: 2,
          cursor: encodeCursor({
            offset: 1,
            limit: 1,
            tool: 'list_notes',
            root: '',
            depth: 2,
            frames: [{ d: 'Work\\..\\Private', dp: 2 }],
          }),
        },
      ],
      [
        'leading slash in frame dir',
        {
          depth: 2,
          cursor: encodeCursor({
            offset: 1,
            limit: 1,
            tool: 'list_notes',
            root: '',
            depth: 2,
            frames: [{ d: '/Work', dp: 2 }],
          }),
        },
      ],
      [
        'trailing slash in frame dir',
        {
          depth: 2,
          cursor: encodeCursor({
            offset: 1,
            limit: 1,
            tool: 'list_notes',
            root: '',
            depth: 2,
            frames: [{ d: 'Work/', dp: 2 }],
          }),
        },
      ],
      [
        'slash inside after entry',
        {
          depth: 2,
          cursor: encodeCursor({
            offset: 1,
            limit: 1,
            tool: 'list_notes',
            root: '',
            depth: 2,
            frames: [{ d: 'Work', dp: 2, i: 1, after: '../Private/' }],
          }),
        },
      ],
      [
        'backslash traversal inside after entry',
        {
          depth: 2,
          cursor: encodeCursor({
            offset: 1,
            limit: 1,
            tool: 'list_notes',
            root: '',
            depth: 2,
            frames: [{ d: 'Work', dp: 2, i: 1, after: '..\\Private' }],
          }),
        },
      ],
      [
        'out-of-scope after entry',
        {
          depth: 2,
          cursor: encodeCursor({
            offset: 1,
            limit: 1,
            tool: 'list_notes',
            root: '',
            depth: 2,
            frames: [{ d: '', dp: 1, i: 1, after: 'Private/' }],
          }),
        },
      ],
      [
        'zero i in visited frame',
        {
          depth: 1,
          cursor: encodeCursor({
            offset: 1,
            limit: 1,
            tool: 'list_notes',
            root: '',
            depth: 1,
            frames: [{ d: '', dp: 1, i: 0, after: 'Work/' }],
          }),
        },
      ],
      [
        'missing after when i is set',
        {
          depth: 1,
          cursor: encodeCursor({
            offset: 1,
            limit: 1,
            tool: 'list_notes',
            root: '',
            depth: 1,
            frames: [{ d: '', dp: 1, i: 1 }],
          }),
        },
      ],
      [
        'missing i when after is set',
        {
          depth: 1,
          cursor: encodeCursor({
            offset: 1,
            limit: 1,
            tool: 'list_notes',
            root: '',
            depth: 1,
            frames: [{ d: '', dp: 1, after: 'Work/' }],
          }),
        },
      ],
      [
        'non-string walk id',
        {
          depth: 1,
          cursor: encodeCursor({
            offset: 1,
            limit: 1,
            tool: 'list_notes',
            root: '',
            depth: 1,
            walk: 123,
            frames: [{ d: '', dp: 1, i: 1, after: 'Work/' }],
          }),
        },
      ],
      [
        'empty string walk id',
        {
          depth: 1,
          cursor: encodeCursor({
            offset: 1,
            limit: 1,
            tool: 'list_notes',
            root: '',
            depth: 1,
            walk: '',
            frames: [{ d: '', dp: 1, i: 1, after: 'Work/' }],
          }),
        },
      ],
    ];

    for (const [label, input] of bad) {
      const err = await contractErrorOf(obsidianListNotes, input);
      expect(err, label).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_cursor' },
      });
    }
    expect(listed).toEqual([]);
  });
});

describe('obsidian_list_notes / #198 extension normalization and validation', () => {
  afterEach(() => {
    setObsidianService(undefined);
  });

  it('preserves existing behavior for md, .md, .MD, tar.gz, .tar.gz, and empty string', async () => {
    installVault({ '': ['a.md', 'b.MD', 'c.tar.gz', 'd.txt', 'Sub/'] });

    for (const [extension, expectedExt, expectedPaths] of [
      ['md', '.md', ['a.md', 'b.MD', 'Sub']],
      ['.md', '.md', ['a.md', 'b.MD', 'Sub']],
      ['.MD', '.md', ['a.md', 'b.MD', 'Sub']],
      ['tar.gz', '.tar.gz', ['c.tar.gz', 'Sub']],
      ['.tar.gz', '.tar.gz', ['c.tar.gz', 'Sub']],
      ['', undefined, ['a.md', 'b.MD', 'c.tar.gz', 'd.txt', 'Sub']],
    ] as const) {
      const res = await runToolContract(obsidianListNotes, { depth: 1, extension });
      expect(res.isError, JSON.stringify(extension)).toBeFalsy();
      const s = res.structuredContent as {
        entries: Array<{ path: string }>;
        appliedFilters: { extension?: string };
      };
      expect(s.appliedFilters.extension, JSON.stringify(extension)).toBe(expectedExt);
      expect(
        s.entries.map((e) => e.path),
        JSON.stringify(extension),
      ).toEqual(expectedPaths);
    }
  });

  it('normalizes surrounding whitespace and leading dots across filtering, appliedFilters, content[], and cursor binding', async () => {
    installVault({ '': ['a.md', 'b.md', 'd.txt', 'Sub/'] });

    for (const raw of [' md', 'md ', ' .md ', '..md', '  ...MD  ']) {
      const res = await runToolContract(obsidianListNotes, { depth: 1, extension: raw });
      expect(res.isError, JSON.stringify(raw)).toBeFalsy();
      const s = res.structuredContent as {
        entries: Array<{ path: string }>;
        appliedFilters: { extension?: string };
      };
      expect(s.appliedFilters.extension, JSON.stringify(raw)).toBe('.md');
      expect(
        s.entries.map((e) => e.path),
        JSON.stringify(raw),
      ).toEqual(['a.md', 'b.md', 'Sub']);
      const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text, JSON.stringify(raw)).toContain('extension=`.md`');
    }

    // Cursor minted with " md" resumes cleanly with "md", ".md", and " .MD ", and rejects "".
    const p1 = await runToolContract(obsidianListNotes, {
      depth: 1,
      extension: ' md',
      limit: 1,
    });
    const c1 = (p1.structuredContent as { nextCursor: string }).nextCursor;
    for (const resumeExt of ['md', '.md', ' .MD ', '..md']) {
      const p2 = await runToolContract(obsidianListNotes, {
        depth: 1,
        extension: resumeExt,
        cursor: c1,
      });
      expect(p2.isError, resumeExt).toBeFalsy();
      expect(
        (p2.structuredContent as { entries: Array<{ path: string }> }).entries.map((e) => e.path),
      ).toEqual(['b.md']);
    }
    const mismatch = await contractErrorOf(obsidianListNotes, {
      depth: 1,
      extension: '',
      cursor: c1,
    });
    expect(mismatch).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_cursor' },
    });
  });

  it('rejects whitespace-only and dot-only extensions with declared invalid_extension on both wire surfaces and 0 upstream calls', async () => {
    const { listed } = installVault({ '': ['a.md', 'Sub/'] });

    for (const bad of ['   ', '.', '...', ' . ', '. .', '\t.\n.']) {
      const res = await runToolContract(obsidianListNotes, { depth: 1, extension: bad });
      expect(res.isError, JSON.stringify(bad)).toBe(true);
      const error = (
        res.structuredContent as {
          error: {
            code: number;
            data: { extension?: string; reason?: string; recovery?: { hint?: string } };
          };
        }
      ).error;
      expect(error.code, JSON.stringify(bad)).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason, JSON.stringify(bad)).toBe('invalid_extension');
      expect(error.data.extension, JSON.stringify(bad)).toBe(bad);
      expect(error.data.recovery?.hint, JSON.stringify(bad)).toBe(
        declaredRecovery('invalid_extension'),
      );
      const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text, JSON.stringify(bad)).toContain(declaredRecovery('invalid_extension'));
    }
    expect(listed).toEqual([]);
  });

  it('normalizes and validates caller-sized extension strings in linear CPU time', async () => {
    installVault({ '': ['a.md'] });
    const ctx = createMockContext({ errors: obsidianListNotes.errors });

    await expectLinearCost(
      (n) => ' .'.repeat(n),
      async (extension) => {
        await expect(
          obsidianListNotes.handler(obsidianListNotes.input.parse({ depth: 1, extension }), ctx),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'invalid_extension' },
        });
      },
    );

    await expectLinearCost(
      (n) => '  \r\n'.repeat(n),
      async (extension) => {
        await expect(
          obsidianListNotes.handler(obsidianListNotes.input.parse({ depth: 1, extension }), ctx),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'invalid_extension' },
        });
      },
    );

    await expectLinearCost(
      (n) => `${'...'.repeat(n)}\ny`,
      async (extension) => {
        const out = await obsidianListNotes.handler(
          obsidianListNotes.input.parse({ depth: 1, extension }),
          ctx,
        );
        expect(out.appliedFilters.extension).toBe('.\ny');
      },
    );
  }, 0);
});

describe('obsidian_list_notes / #200 resuming after the last returned entry is gone', () => {
  afterEach(() => {
    setObsidianService(undefined);
  });

  interface Page {
    cursor: string | undefined;
    paths: string[];
  }

  async function page(input: Record<string, unknown>): Promise<Page> {
    const res = await runToolContract(obsidianListNotes, input);
    expect(res.isError, JSON.stringify(res.structuredContent)).toBeFalsy();
    const s = res.structuredContent as { entries: Array<{ path: string }>; nextCursor?: string };
    return { cursor: s.nextCursor, paths: s.entries.map((e) => e.path) };
  }

  /**
   * Page through `files` to the end, applying `change` once, after page 1. Each
   * page runs on a new service, which holds no stored walk, as after a restart
   * or an expired walk cache.
   */
  async function pageToEnd(
    files: readonly string[],
    input: Record<string, unknown>,
    change: (vault: Set<string>) => void,
    config: Partial<ServerConfig> = {},
  ): Promise<string[][]> {
    const vault = new Set(files);
    installVault(listingsOf(vault), config);
    const first = await page(input);
    const pages = [first.paths];
    change(vault);
    let { cursor } = first;
    while (cursor !== undefined) {
      expect(pages.length, 'the walk ends').toBeLessThan(50);
      installVault(listingsOf(vault), config);
      const next = await page({ ...input, cursor });
      pages.push(next.paths);
      ({ cursor } = next);
    }
    return pages;
  }

  /** Delete each path: a note, or a folder with everything in it. */
  const remove =
    (...paths: string[]) =>
    (vault: Set<string>) => {
      for (const file of [...vault]) {
        if (paths.some((p) => file === p || file.startsWith(`${p}/`))) vault.delete(file);
      }
    };

  /** `Inbox/n<from>.md` to `Inbox/n<to>.md`, zero-padded to two digits. */
  const notes = (from: number, to: number) =>
    Array.from(
      { length: to - from + 1 },
      (_, i) => `Inbox/n${String(from + i).padStart(2, '0')}.md`,
    );

  const INBOX = { path: 'Inbox', depth: 1, limit: 10 };

  it.each<[string, (vault: Set<string>) => void, string[][]]>([
    ['every returned note', remove(...notes(1, 10)), [notes(11, 20), notes(21, 30)]],
    ['only the last returned note', remove('Inbox/n10.md'), [notes(11, 20), notes(21, 30)]],
    [
      'the last returned note and the next one',
      remove('Inbox/n10.md', 'Inbox/n11.md'),
      [notes(12, 21), notes(22, 30)],
    ],
    ['every note but the last', remove(...notes(1, 29)), [notes(30, 30)]],
    ['every note from the last returned one on', remove(...notes(10, 30)), [[]]],
  ])('lists each remaining note once after deleting %s', async (_label, change, rest) => {
    expect(await pageToEnd(notes(1, 30), INBOX, change)).toEqual([notes(1, 10), ...rest]);
  });

  it('repeats nothing when entries are added before a deleted resume point', async () => {
    const pages = await pageToEnd(notes(1, 30), INBOX, (vault) => {
      remove('Inbox/n10.md')(vault);
      for (let i = 0; i < 15; i++) vault.add(`Inbox/a${i}.md`);
    });
    expect(pages).toEqual([notes(1, 10), notes(11, 20), notes(21, 30)]);
  });

  it('lists a renamed entry again only when its new name sorts after the resume point', async () => {
    const renameTo = (name: string) => (vault: Set<string>) => {
      vault.delete('b.md');
      vault.add(name);
    };
    const files = ['a.md', 'b.md', 'c.md'];
    expect(await pageToEnd(files, { depth: 1, limit: 2 }, renameTo('z.md'))).toEqual([
      ['a.md', 'b.md'],
      ['c.md', 'z.md'],
    ]);
    expect(await pageToEnd(files, { depth: 1, limit: 2 }, renameTo('A.md'))).toEqual([
      ['a.md', 'b.md'],
      ['c.md'],
    ]);
  });

  it('applies the same rule under nameRegex, extension, a read scope, and a deny list', async () => {
    const mixed = [...notes(1, 30), 'Inbox/n10.pdf', 'Inbox/n11.pdf', 'Inbox/x.md', 'Secret/s.md'];
    const expected = [notes(1, 10), notes(11, 20), notes(21, 30)];
    const filtered = { ...INBOX, nameRegex: '^n', extension: 'md' };
    const change = remove(...notes(1, 10));
    expect(await pageToEnd(mixed, filtered, change)).toEqual(expected);
    expect(await pageToEnd(mixed, filtered, change, { readPaths: ['inbox'] })).toEqual(expected);
    // A denied note that sorts right after the deleted one is passed over, not listed.
    expect(
      await pageToEnd(mixed, filtered, change, { denyPaths: ['inbox/n11.md', 'secret'] }),
    ).toEqual([notes(1, 10), notes(12, 21), notes(22, 30)]);
  });

  describe('in a folder tree', () => {
    const TREE = [
      'T/Alpha/One/a.md',
      'T/Alpha/One/b.md',
      'T/Alpha/One/c.md',
      'T/Alpha/Two/d.md',
      'T/Beta/e.md',
      'T/z.md',
    ];

    it('continues at the next sibling folder after deleting a returned one', async () => {
      // Page 1 ends on the last note in Alpha; the parent's own resume point is the deleted folder.
      const files = ['T/Alpha/a.md', 'T/Beta/b.md', 'T/Gamma/c.md', 'T/z.md'];
      expect(await pageToEnd(files, { path: 'T', depth: 2, limit: 2 }, remove('T/Alpha'))).toEqual([
        ['T/Alpha', 'T/Alpha/a.md'],
        ['T/Beta', 'T/Beta/b.md'],
        ['T/Gamma', 'T/Gamma/c.md'],
        ['T/z.md'],
      ]);
    });

    it.each<[string, string[], string[]]>([
      [
        'the open folder',
        ['T/Alpha/One'],
        ['T/Alpha/Two', 'T/Alpha/Two/d.md', 'T/Beta', 'T/Beta/e.md', 'T/z.md'],
      ],
      ['its parent folder', ['T/Alpha'], ['T/Beta', 'T/Beta/e.md', 'T/z.md']],
      [
        'the last returned note',
        ['T/Alpha/One/a.md'],
        [
          'T/Alpha/One/b.md',
          'T/Alpha/One/c.md',
          'T/Alpha/Two',
          'T/Alpha/Two/d.md',
          'T/Beta',
          'T/Beta/e.md',
          'T/z.md',
        ],
      ],
      ['the open folder and the next two', ['T/Alpha/One', 'T/Alpha/Two', 'T/Beta'], ['T/z.md']],
    ])('continues three levels down after deleting %s', async (_label, gone, rest) => {
      const pages = await pageToEnd(TREE, { path: 'T', depth: 3, limit: 3 }, remove(...gone));
      expect(pages[0]).toEqual(['T/Alpha', 'T/Alpha/One', 'T/Alpha/One/a.md']);
      expect(pages.slice(1).flat()).toEqual(rest);
    });

    it('continues past a folder deleted before it was opened', async () => {
      const pages = await pageToEnd(
        ['T/Alpha/a.md', 'T/Beta/b.md', 'T/z.md'],
        { path: 'T', depth: 2, limit: 1 },
        remove('T/Alpha'),
      );
      expect(pages).toEqual([['T/Alpha'], ['T/Beta'], ['T/Beta/b.md'], ['T/z.md']]);
    });
  });

  it('orders mixed-case, non-ASCII, and file-beside-folder names as the listing does', async () => {
    // Code-unit order: `x-1/` < `x.md` < `x/` < `x0.md`, and an emoji below U+FFEE.
    const ordered = [
      'A.md',
      'B.md',
      'Z',
      'a.md',
      'b.md',
      'x-1',
      'x.md',
      'x',
      'x0.md',
      'é.md',
      '日本.md',
      '😀.md',
      '\uffee.md',
    ];
    const files = ordered.map((name) => (name.endsWith('.md') ? name : `${name}/in.md`));
    for (let cut = 1; cut < ordered.length; cut++) {
      const last = ordered[cut - 1] as string;
      const pages = await pageToEnd(files, { depth: 1, limit: cut }, remove(last));
      expect(pages.flat(), `deleted ${last}`).toEqual(ordered);
    }
  });

  it('resumes a cursor issued by 3.10.1, wherever its stored position points', async () => {
    const issued = {
      offset: 2,
      limit: 2,
      tool: 'list_notes',
      root: '',
      depth: 1,
      walk: 'expired-walk',
    };
    for (const i of [1, 2, 999]) {
      installVault({ '': ['a.md', 'c.md', 'd.md', 'e.md'] });
      const cursor = encodeCursor({ ...issued, frames: [{ d: '', dp: 1, i, after: 'b.md' }] });
      expect((await page({ depth: 1, limit: 5, cursor })).paths, `i=${i}`).toEqual([
        'c.md',
        'd.md',
        'e.md',
      ]);
    }
  });

  it('makes no listing request while the walk is still stored', async () => {
    const vault = listingsOf(notes(1, 30));
    const { listed } = installVault(vault);
    const first = await page(INBOX);
    vault.Inbox = notes(11, 30).map((path) => path.slice('Inbox/'.length));
    const second = await page({ ...INBOX, cursor: first.cursor });
    expect(second.paths).toEqual(notes(11, 20));
    expect(listed).toEqual(['Inbox']);
  });
});

describe('obsidian_list_notes / #214 folders nameRegex skipped', () => {
  afterEach(() => {
    vi.useRealTimers();
    setObsidianService(undefined);
  });

  const EMPTY = 'The directory is empty or no entries matched the active filters.';
  const SEARCH_INSTEAD =
    ' To match notes by name at any depth across the whole vault, use `obsidian_search_notes` in `jsonlogic` mode: `{"regexp": ["(^|/)Meeting[^/]*\\\\.md$", {"var": "path"}]}` as `logic` finds notes whose names start with `Meeting`.';
  const skipped = (count: number) =>
    count === 1
      ? `\`nameRegex\` skipped 1 folder on this page whose own name doesn't match it, so notes inside it aren't listed.${SEARCH_INSTEAD}`
      : `\`nameRegex\` skipped ${count} folders on this page whose own names don't match it, so notes inside them aren't listed.${SEARCH_INSTEAD}`;

  const FILES = [
    'V/Meeting root.md',
    'V/Meetings/Meeting 3.md',
    'V/Meetings/Old/Meeting 4.md',
    'V/Meetings/Raw/x.md',
    'V/Secret/Meeting s.md',
    'V/Work/Deep/Meeting 2.md',
    'V/Work/Meeting 1.md',
  ];

  interface Listed {
    content: string;
    cursor: string | undefined;
    notice: string | undefined;
    paths: string[];
  }

  async function list(input: Record<string, unknown>): Promise<Listed> {
    const res = await runToolContract(obsidianListNotes, { path: 'V', ...input });
    expect(res.isError, JSON.stringify(res.structuredContent)).toBeFalsy();
    const s = res.structuredContent as {
      entries: Array<{ path: string }>;
      nextCursor?: string;
      notice?: string;
    };
    return {
      content: res.content.map((b) => (b as { text?: string }).text ?? '').join('\n'),
      cursor: s.nextCursor,
      notice: s.notice,
      paths: s.entries.map((e) => e.path),
    };
  }

  it('counts the skipped folders beside a match, on both wire surfaces', async () => {
    const { listed } = installVault(listingsOf(FILES));
    const out = await list({ nameRegex: '^Meeting.*\\.md$', depth: 5 });
    expect(out.paths).toEqual(['V/Meeting root.md']);
    expect(out.notice).toBe(skipped(3));
    expect(out.content).toContain(skipped(3));
    expect(listed).toEqual(['V']);
  });

  it('follows the empty-result text when nothing matched', async () => {
    installVault(listingsOf(FILES));
    const out = await list({ nameRegex: '^zzz', depth: 5 });
    expect(out.paths).toEqual([]);
    expect(out.notice).toBe(`${EMPTY} ${skipped(3)}`);
  });

  it('writes one skipped folder in the singular', async () => {
    installVault(listingsOf(['V/a.md', 'V/Work/b.md']));
    expect((await list({ nameRegex: '^a' })).notice).toBe(skipped(1));
  });

  it.each(['png', '.JSON', 'mdx'])(
    'offers no search, which finds notes only, for `extension: "%s"`',
    async (extension) => {
      installVault(listingsOf([...FILES, 'V/Work/Meeting.png']));
      const out = await list({ nameRegex: '^Meeting', depth: 5, extension });
      expect(out.notice).toMatch(
        /`nameRegex` skipped \d folders on this page whose own names don't match it, so files inside them aren't listed\. To reach them, list those folders by `path`, or use a `nameRegex` that matches their names too\.$/,
      );
    },
  );

  it.each(['md', '.MD'])('keeps the search for `extension: "%s"`', async (extension) => {
    installVault(listingsOf(FILES));
    expect((await list({ nameRegex: '^zzz', depth: 5, extension })).notice).toBe(
      `${EMPTY} ${skipped(3)}`,
    );
  });

  it('adds up every folder level the walk entered, below the depth limit only', async () => {
    installVault(listingsOf(FILES));
    // V skips Secret/ and Work/; V/Meetings skips Old/ and Raw/ only when the walk could enter them.
    const at = async (depth: number) => (await list({ nameRegex: '^Meeting', depth })).notice;
    expect(await at(1)).toBeUndefined();
    expect(await at(2)).toBe(skipped(2));
    expect(await at(3)).toBe(skipped(4));
  });

  it('says nothing when no folder was skipped', async () => {
    installVault(listingsOf(FILES));
    expect((await list({ depth: 5 })).notice).toBeUndefined();
    expect((await list({ depth: 5, extension: 'pdf' })).notice).toBeUndefined();
    expect((await list({ depth: 5, nameRegex: '' })).notice).toBeUndefined();
    // Files that fail the pattern aren't folders.
    expect((await list({ path: 'V/Work/Deep', depth: 5, nameRegex: '^zzz' })).notice).toBe(EMPTY);
  });

  it('counts a folder listing on the page that fetched it, and again once the stored walk is lost', async () => {
    const input = { nameRegex: '^Meeting', depth: 2, limit: 1 };
    const { listed } = installVault(listingsOf(FILES));
    const first = await list(input);
    expect(first.paths).toEqual(['V/Meeting root.md']);
    expect(first.notice).toMatch(/^Walk paused at `limit` \(1\) entries\./);
    expect(first.notice?.endsWith(` ${skipped(2)}`)).toBe(true);

    // Served from the stored listing: V isn't fetched, so it isn't counted.
    const second = await list({ ...input, cursor: first.cursor });
    expect(second.paths).toEqual(['V/Meetings']);
    expect(second.notice).toMatch(/^Walk paused at `limit` \(1\) entries\./);
    expect(second.notice).not.toContain('skipped');
    expect(listed).toEqual(['V']);

    installVault(listingsOf(FILES));
    const relisted = await list({ ...input, cursor: first.cursor });
    expect(relisted.paths).toEqual(second.paths);
    expect(relisted.notice).toBe(`${second.notice} ${skipped(2)}`);
  });

  it('counts only what a continuation page newly lists', async () => {
    const input = { nameRegex: '^Meeting', depth: 3, limit: 2 };
    installVault(listingsOf(FILES));
    const first = await list(input);
    expect(first.paths).toEqual(['V/Meeting root.md', 'V/Meetings']);
    expect(first.notice?.endsWith(` ${skipped(2)}`)).toBe(true);
    const second = await list({ ...input, cursor: first.cursor });
    expect(second.paths).toEqual(['V/Meetings/Meeting 3.md']);
    expect(second.notice).toBe(skipped(2));
  });

  it('comes after the clamp and limit notices when all three fire', async () => {
    const names = Array.from({ length: 10_001 }, (_, i) => `V/n${String(i).padStart(5, '0')}.md`);
    installVault(listingsOf([...names, 'V/Work/a.md']));
    const { notice } = await list({ nameRegex: '^n', limit: 10_001 });
    expect(notice).toBe(
      `Requested \`limit\` (10001) exceeds the 10000 maximum; clamped to 10000. Walk paused at the maximum \`limit\` (10000) entries. Pass \`nextCursor\` for the next page, narrow with \`path\` / \`extension\` / \`nameRegex\`, or lower \`depth\`. ${skipped(1)}`,
    );
  });

  it('comes after the call-budget notice', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-12-26T00:00:00Z'));
    // Two 21 s listings leave 3 s of the 45 s budget, under the 5 s reserve.
    installVault(
      listingsOf(['V/M1/a.md', 'V/M1/Sub/b.md', 'V/M2/c.md', 'V/Work/d.md']),
      { requestTimeoutMs: 30_000 },
      () => {
        vi.advanceTimersByTime(21_000);
      },
    );
    const { notice, paths } = await list({ nameRegex: '^(M|a)', depth: 3 });
    expect(paths).toEqual(['V/M1', 'V/M1/a.md', 'V/M2']);
    expect(notice).toMatch(/^Walk paused before the 45 s call budget ran out\./);
    expect(notice?.endsWith(` ${skipped(2)}`)).toBe(true);
  });

  it('gives the same notice whether or not a hidden folder exists', async () => {
    const withoutSecret = FILES.filter((path) => !path.startsWith('V/Secret/'));
    const input = { nameRegex: '^zzz', depth: 5 };
    for (const files of [FILES, withoutSecret]) {
      // Denied: Meetings/ and Work/ remain.
      installVault(listingsOf(files), { denyPaths: ['v/secret'] });
      const denied = await list(input);
      expect(denied.notice).toBe(`${EMPTY} ${skipped(2)}`);
      expect(denied.content).not.toContain('Secret');

      // Outside the read scope: only Work/, the folder on the way to it, is listed.
      installVault(listingsOf(files), { readPaths: ['v/work/deep'] });
      const scoped = await list(input);
      expect(scoped.notice).toBe(`${EMPTY} ${skipped(1)}`);
      expect(scoped.content).not.toMatch(/Secret|Meetings/);
    }
  });

  it('prints a search that runs as written and returns readable notes only', async () => {
    installVault(listingsOf(FILES));
    const { content } = await list({ nameRegex: '^Meeting.*\\.md$', depth: 5 });
    const printed = /`(\{"regexp": .*?\]\})`/.exec(content)?.[1];
    expect(printed).toBeDefined();
    const logic: unknown = JSON.parse(printed as string);

    const vault = [...FILES, 'V/Pre Meeting.md', 'Meeting top.md', 'V/Meeting dir/x.md'];
    const found = async (config: Partial<ServerConfig>) => {
      const { fetchImpl } = jsonLogicVault(vault.map((path) => ({ path })));
      setObsidianService(new ObsidianService(makeTestConfig(config), fetchImpl));
      const res = await runToolContract(obsidianSearchNotes, {
        mode: 'jsonlogic',
        logic: logic as Record<string, unknown>,
      });
      expect(res.isError, JSON.stringify(res.structuredContent)).toBeFalsy();
      const { result } = res.structuredContent as {
        result: { hits: Array<{ filename: string }> };
      };
      return result.hits.map((hit) => hit.filename).sort();
    };
    expect(await found({})).toEqual([
      'Meeting top.md',
      'V/Meeting root.md',
      'V/Meetings/Meeting 3.md',
      'V/Meetings/Old/Meeting 4.md',
      'V/Secret/Meeting s.md',
      'V/Work/Deep/Meeting 2.md',
      'V/Work/Meeting 1.md',
    ]);
    expect(await found({ denyPaths: ['v/secret', 'v/work/deep'] })).toEqual([
      'Meeting top.md',
      'V/Meeting root.md',
      'V/Meetings/Meeting 3.md',
      'V/Meetings/Old/Meeting 4.md',
      'V/Work/Meeting 1.md',
    ]);
    expect(await found({ readPaths: ['v/work'] })).toEqual([
      'V/Work/Deep/Meeting 2.md',
      'V/Work/Meeting 1.md',
    ]);
  });

  it('suggests a recovery pattern that enters the folders it names', async () => {
    for (const nameRegex of ['[', '(a+)+$']) {
      const { data } = await contractErrorOf(obsidianListNotes, { nameRegex });
      expect(data).toHaveProperty('recovery.hint', expect.stringContaining('(e.g. `^Project`)'));
      installVault(listingsOf(['V/Projects/Project plan.md', 'V/a.md']));
      expect((await list({ nameRegex: '^Project' })).paths).toEqual([
        'V/Projects',
        'V/Projects/Project plan.md',
      ]);
    }
  });
});
