/**
 * @fileoverview Unit tests for the path-resolution helpers used by
 * obsidian_get_note / obsidian_open_in_ui.
 * @module tests/tools/suggest-paths.test
 */

import { conflict, forbidden, JsonRpcErrorCode, notFound } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { Headers } from 'undici';
import { describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '@/config/server-config.js';
import {
  didYouMean,
  findCaseVariants,
  findSimilarPaths,
  withCaseFallback,
  withCaseVariantNamed,
} from '@/mcp-server/tools/definitions/_shared/suggest-paths.js';
import { obsidianAppendToNote } from '@/mcp-server/tools/definitions/obsidian-append-to-note.tool.js';
import { obsidianGetNote } from '@/mcp-server/tools/definitions/obsidian-get-note.tool.js';
import { obsidianWriteNote } from '@/mcp-server/tools/definitions/obsidian-write-note.tool.js';
import {
  type ObsidianFetch,
  ObsidianService,
  setObsidianService,
} from '@/services/obsidian/obsidian-service.js';
import type { NoteTarget } from '@/services/obsidian/types.js';
import {
  expectLinearCost,
  makeTestConfig,
  mockResponse,
  noteJson,
  rejectionOf,
  setupHarness,
} from '../helpers.js';
import { installNoteVault } from '../note-vault.js';

const harness = setupHarness();

describe('findSimilarPaths', () => {
  it('returns case-insensitive basename matches', async () => {
    harness
      .current()
      .pool.intercept({ path: '/vault/Notes/', method: 'GET' })
      .reply(200, { files: ['mynote.md', 'other.md', 'sub/'] });

    const out = await findSimilarPaths(
      createMockContext(),
      harness.current().service,
      'Notes/MyNote.md',
    );
    expect(out).toEqual(['Notes/mynote.md']);
  });

  it('returns extension-insensitive matches', async () => {
    harness
      .current()
      .pool.intercept({ path: '/vault/', method: 'GET' })
      .reply(200, { files: ['mynote.md', 'README.md'] });

    const out = await findSimilarPaths(createMockContext(), harness.current().service, 'mynote');
    expect(out).toEqual(['mynote.md']);
  });

  it('returns empty when no candidates match', async () => {
    harness
      .current()
      .pool.intercept({ path: '/vault/', method: 'GET' })
      .reply(200, { files: ['totally-different.md'] });

    const out = await findSimilarPaths(createMockContext(), harness.current().service, 'mynote.md');
    expect(out).toEqual([]);
  });

  it('returns empty when the parent directory listing fails', async () => {
    harness
      .current()
      .pool.intercept({ path: '/vault/missing/', method: 'GET' })
      .reply(404, { message: 'no such directory' });

    const out = await findSimilarPaths(
      createMockContext(),
      harness.current().service,
      'missing/note.md',
    );
    expect(out).toEqual([]);
  });

  it('orders exact case-insensitive matches before extension-stripped matches', async () => {
    harness
      .current()
      .pool.intercept({ path: '/vault/', method: 'GET' })
      .reply(200, { files: ['Mynote', 'MYNOTE.md'] });

    const out = await findSimilarPaths(createMockContext(), harness.current().service, 'mynote.md');
    expect(out).toEqual(['MYNOTE.md', 'Mynote']);
  });

  it('skips directory entries', async () => {
    // `mynote.assets/` strips to `mynote` like a file would, so only the skip keeps it out.
    harness
      .current()
      .pool.intercept({ path: '/vault/', method: 'GET' })
      .reply(200, { files: ['mynote.assets/', 'mynote.md'] });

    const out = await findSimilarPaths(createMockContext(), harness.current().service, 'MyNote');
    expect(out).toEqual(['mynote.md']);
  });
});

describe('withCaseFallback', () => {
  const path = (p: string): NoteTarget => ({ type: 'path', path: p });

  it("passes a non-path target's NotFound through without a case fallback", async () => {
    const orig = notFound('No active file', { reason: 'no_active_file' });
    await expect(
      withCaseFallback(
        createMockContext(),
        harness.current().service,
        { type: 'active' },
        async () => {
          throw orig;
        },
      ),
    ).rejects.toBe(orig);
  });

  it('returns target.path when the exact path resolves on the first try', async () => {
    let calls = 0;
    const out = await withCaseFallback(
      createMockContext(),
      harness.current().service,
      path('N.md'),
      async () => {
        calls++;
        return 'body';
      },
    );
    expect(calls).toBe(1);
    expect(out).toEqual({ result: 'body', resolvedPath: 'N.md' });
  });

  it('re-throws non-NotFound errors verbatim, even when a case match exists', async () => {
    harness
      .current()
      .pool.intercept({ path: '/vault/', method: 'GET' })
      .reply(200, { files: ['n.md'] });

    const orig = forbidden('nope', { reason: 'x' });
    await expect(
      withCaseFallback(createMockContext(), harness.current().service, path('N.md'), async (t) => {
        if (t.type === 'path' && t.path === 'N.md') throw orig;
        return 'body';
      }),
    ).rejects.toBe(orig);
  });

  it('retries with the canonical path when a single case-insensitive match exists', async () => {
    harness
      .current()
      .pool.intercept({ path: '/vault/', method: 'GET' })
      .reply(200, { files: ['n.md'] });

    let calls = 0;
    const seen: string[] = [];
    const out = await withCaseFallback(
      createMockContext(),
      harness.current().service,
      path('N.md'),
      async (t) => {
        calls++;
        if (t.type !== 'path') throw new Error('expected path target');
        seen.push(t.path);
        if (t.path === 'N.md') throw notFound('Not found: N.md', { path: 'N.md' });
        return `body-${t.path}`;
      },
    );
    expect(calls).toBe(2);
    expect(seen).toEqual(['N.md', 'n.md']);
    expect(out).toEqual({ result: 'body-n.md', resolvedPath: 'n.md', requestedPath: 'N.md' });
  });

  it('reports requestedPath only when it substituted another path', async () => {
    const exact = await withCaseFallback(
      createMockContext(),
      harness.current().service,
      path('N.md'),
      async () => 'body',
    );
    const passThrough = await withCaseFallback(
      createMockContext(),
      harness.current().service,
      { type: 'active' },
      async () => 'ok',
    );
    expect(exact).not.toHaveProperty('requestedPath');
    expect(passThrough).toEqual({ result: 'ok', resolvedPath: undefined });
    expect(passThrough).not.toHaveProperty('requestedPath');
  });

  it('throws Conflict when more than one case-insensitive match exists', async () => {
    harness
      .current()
      .pool.intercept({ path: '/vault/', method: 'GET' })
      .reply(200, { files: ['note.md', 'NOTE.md', 'unrelated.md'] });

    await expect(
      withCaseFallback(
        createMockContext(),
        harness.current().service,
        path('Note.md'),
        async () => {
          throw notFound('Not found: Note.md', { path: 'Note.md' });
        },
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.Conflict,
      message: expect.stringContaining('Ambiguous case-insensitive matches'),
      data: {
        path: 'Note.md',
        reason: 'ambiguous_path',
        matches: ['note.md', 'NOTE.md'],
      },
    });
  });

  it('enriches NotFound with suggestions when only extension-stripped near-matches exist', async () => {
    harness
      .current()
      .pool.intercept({ path: '/vault/', method: 'GET' })
      .reply(200, { files: ['MyNote'] });

    await expect(
      withCaseFallback(
        createMockContext(),
        harness.current().service,
        path('MyNote.md'),
        async () => {
          throw notFound('Not found: MyNote.md', { path: 'MyNote.md' });
        },
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: expect.stringContaining('Did you mean: "MyNote"?'),
      data: { path: 'MyNote.md', suggestions: ['MyNote'] },
    });
  });

  it('re-throws the original NotFound when nothing close exists in the parent dir', async () => {
    harness
      .current()
      .pool.intercept({ path: '/vault/', method: 'GET' })
      .reply(200, { files: ['totally-different.md'] });

    const orig = notFound('Not found: missing.md', { path: 'missing.md' });
    await expect(
      withCaseFallback(
        createMockContext(),
        harness.current().service,
        path('missing.md'),
        async () => {
          throw orig;
        },
      ),
    ).rejects.toBe(orig);
  });

  it('re-throws the original NotFound when the parent listing itself fails', async () => {
    harness
      .current()
      .pool.intercept({ path: '/vault/', method: 'GET' })
      .reply(500, { message: 'upstream blew up' });

    const orig = notFound('Not found: N.md', { path: 'N.md' });
    await expect(
      withCaseFallback(createMockContext(), harness.current().service, path('N.md'), async () => {
        throw orig;
      }),
    ).rejects.toBe(orig);
  });
});

/**
 * A path an error names for the caller to send back renders as a code span in
 * the text surface, where escaping would put a backslash into the copy
 * (`\_inbox`); `structuredContent.error` carries it as before.
 */
describe('a path the caller copies back, on the text surface', () => {
  const textOf = (res: Awaited<ReturnType<typeof runToolContract>>) =>
    res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
  const errorOf = (res: Awaited<ReturnType<typeof runToolContract>>) =>
    (res.structuredContent as { error: { code: number; data: object; message: string } }).error;

  it('renders a "did you mean" suggestion as code', async () => {
    const { pool } = harness.current();
    pool
      .intercept({ path: '/vault/_inbox/Draft', method: 'GET' })
      .reply(404, { message: 'absent' });
    pool.intercept({ path: '/vault/_inbox/', method: 'GET' }).reply(200, { files: ['Draft.md'] });

    const res = await runToolContract(obsidianGetNote, {
      format: 'full',
      target: { type: 'path', path: '_inbox/Draft' },
    });

    expect(errorOf(res)).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: 'Not found: _inbox/Draft. Did you mean: "_inbox/Draft.md"?',
      data: { reason: 'note_missing', path: '_inbox/Draft', suggestions: ['_inbox/Draft.md'] },
    });
    expect(textOf(res)).toContain('Did you mean: "`_inbox/Draft.md`"?');
    expect(textOf(res)).not.toContain('\\_inbox/Draft.md');
  });

  it('renders the case matches of an ambiguous path as code', async () => {
    const { pool } = harness.current();
    pool
      .intercept({ path: '/vault/_inbox/draft.md', method: 'GET' })
      .reply(404, { message: 'absent' });
    pool
      .intercept({ path: '/vault/_inbox/', method: 'GET' })
      .reply(200, { files: ['Draft.md', 'DRAFT.md'] });

    const res = await runToolContract(obsidianGetNote, {
      format: 'full',
      target: { type: 'path', path: '_inbox/draft.md' },
    });

    expect(errorOf(res)).toMatchObject({
      code: JsonRpcErrorCode.Conflict,
      message: `Ambiguous case-insensitive matches for '_inbox/draft.md': "_inbox/Draft.md", "_inbox/DRAFT.md".`,
      data: { reason: 'ambiguous_path', matches: ['_inbox/Draft.md', '_inbox/DRAFT.md'] },
    });
    expect(textOf(res)).toContain('"`_inbox/Draft.md`", "`_inbox/DRAFT.md`"');
  });

  it.each([
    ['a whole-file write', obsidianWriteNote],
    ['a whole-file append', obsidianAppendToNote],
  ])('renders the existing note %s would land on as code', async (_label, tool) => {
    installNoteVault({ '_inbox/case.md': 'x' });
    const res = await runToolContract(tool, {
      target: { type: 'path', path: '_inbox/Case.md' },
      content: 'y',
    });

    expect(errorOf(res)).toMatchObject({
      code: JsonRpcErrorCode.Conflict,
      message: `Note '_inbox/case.md' already exists, and this vault treats '_inbox/Case.md' as the same file.`,
      data: { reason: 'case_variant_exists', existingPath: '_inbox/case.md' },
    });
    expect(textOf(res)).toContain("Note '`_inbox/case.md`' already exists");
  });
});

describe('didYouMean', () => {
  it.each([
    ['a bare message', 'Not found: a.md', 'Not found: a.md'],
    ['a closing period', 'Not found: a.md.', 'Not found: a.md'],
    ['a closing period and spaces', 'Not found: a.md.  ', 'Not found: a.md'],
    ['two closing marks, of which one goes', 'Not found: a.md!?', 'Not found: a.md!'],
    ['a period then a spaced period', 'x. . ', 'x. '],
    ['a space before the closing period', 'x . \t', 'x '],
    ['a trailing no-break space and line separator', 'x.\u{a0}\u{2028}', 'x'],
    ['an interior space run', 'Not found: a   b.md', 'Not found: a   b.md'],
    ['whitespace only', ' \n ', ''],
    ['an empty message', '', ''],
  ])('drops what `/[.!?]?\\s*$/` drops from %s', (_label, message, kept) => {
    expect(message.replace(/[.!?]?\s*$/, '')).toBe(kept);
    expect(didYouMean(message, ['b.md', 'c'])).toBe(`${kept}. Did you mean: "b.md", "c"?`);
  });
});

/** A name as a case-insensitive disk compares it: letter case and accent encoding ignored. */
const onDisk = (path: string) => path.normalize('NFD').toLowerCase().replaceAll('ς', 'σ');

/**
 * A stub vault holding `files`, answering as Local REST API does: note JSON,
 * document maps, and folder listings match the indexed path exactly, a raw read
 * goes to a disk that ignores letter case when `foldsCase` is set, and neither
 * the index nor a listing holds a dot-name or an empty folder. A folder in
 * `denied` answers its listing with 403. Installs a service over it with
 * `config` and records each request as `METHOD /route`, note JSON and
 * document-map reads marked `(json)` and `(map)`.
 */
function stubVault(
  files: readonly string[],
  opts: { config?: Partial<ServerConfig>; denied?: readonly string[]; foldsCase?: boolean } = {},
): { requests: string[]; service: ObsidianService } {
  const indexed = files.filter((file) => !file.split('/').some((name) => name.startsWith('.')));
  const requests: string[] = [];
  const attachment = { 'content-disposition': 'attachment' };
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    mockResponse(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });
  const absent = () => json(404, { message: 'Not Found', errorCode: 40400 });

  const list = (dir: string) => {
    if (opts.denied?.includes(dir)) return json(403, { message: 'Forbidden' });
    const names = indexed
      .filter((file) => file.startsWith(dir))
      .map((file) => /^[^/]*\/?/.exec(file.slice(dir.length))?.[0] ?? '');
    return names.length > 0 ? json(200, { files: [...new Set(names)].sort() }) : absent();
  };

  const fetchImpl: ObsidianFetch = async (url, init) => {
    init.signal?.throwIfAborted();
    const route = decodeURIComponent(new URL(url).pathname);
    const accept = new Headers(init.headers).get('accept') ?? '';
    const view = ['note+json', 'document-map'].find((type) => accept.includes(type));
    const mark = view === undefined ? '' : view === 'note+json' ? ' (json)' : ' (map)';
    requests.push(`${init.method ?? 'GET'} ${route}${mark}`);
    if (route === '/') {
      return json(200, { status: 'OK', service: 's', versions: { self: '4.2.0' } });
    }
    const path = route.slice('/vault/'.length);
    if (path === '' || path.endsWith('/')) return list(path);
    if (view !== undefined) {
      if (!indexed.includes(path)) return absent();
      return view === 'note+json'
        ? json(200, noteJson(path, `# Top\nbody of ${path}`), attachment)
        : json(200, { headings: ['Top'], blocks: [], frontmatterFields: [] }, attachment);
    }
    const found =
      files.find((file) => file === path) ??
      (opts.foldsCase ? files.find((file) => onDisk(file) === onDisk(path)) : undefined);
    if (found === undefined) return absent();
    return mockResponse(`body of ${found}`, {
      status: 200,
      headers: { 'content-type': 'text/markdown', ...attachment },
    });
  };
  const service = new ObsidianService(makeTestConfig(opts.config), fetchImpl);
  setObsidianService(service);
  return { requests, service };
}

/** `obsidian_get_note` with `format: "content"` on `path`, as `structuredContent` carries it. */
async function readContent(path: string) {
  const res = await runToolContract(obsidianGetNote, {
    format: 'content',
    target: { type: 'path', path },
  });
  return res.structuredContent as {
    error?: { code: number; data: Record<string, unknown>; message: string };
    notice?: string;
    requestedPath?: string;
    result?: { content: string; path: string };
  };
}

describe('a path whose folders are spelled another way', () => {
  it('reads through every folder level in d + 2 listings', async () => {
    const { requests } = stubVault(['A/B/C/D/deep.md', 'A/B/other.md', 'Z.md']);
    expect(await readContent('a/b/c/d/deep.md')).toMatchObject({
      result: { path: 'A/B/C/D/deep.md', content: '# Top\nbody of A/B/C/D/deep.md' },
      requestedPath: 'a/b/c/d/deep.md',
    });
    expect(requests).toEqual([
      'GET /vault/a/b/c/d/deep.md (json)',
      'GET /vault/a/b/c/d/',
      'GET /vault/',
      'GET /vault/A/',
      'GET /vault/A/B/',
      'GET /vault/A/B/C/',
      'GET /vault/A/B/C/D/',
      'GET /vault/A/B/C/D/deep.md (json)',
    ]);
  });

  it('stops at the first folder with no match', async () => {
    const { requests } = stubVault(['A/B/C/D/deep.md']);
    const { error } = await readContent('a/zzz/c/d/deep.md');
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: 'Not found: a/zzz/c/d/deep.md',
      data: { reason: 'note_missing', path: 'a/zzz/c/d/deep.md' },
    });
    expect(error?.data).not.toHaveProperty('suggestions');
    expect(requests).toEqual([
      'GET /vault/a/zzz/c/d/deep.md (json)',
      'GET /vault/a/zzz/c/d/',
      'GET /vault/',
      'GET /vault/A/',
    ]);
  });

  it('reads an exact path with no listing', async () => {
    const { requests } = stubVault(['A/B/note.md', 'a/b/note.md']);
    expect(await readContent('A/B/note.md')).toEqual({
      result: { format: 'content', path: 'A/B/note.md', content: '# Top\nbody of A/B/note.md' },
    });
    expect(requests).toEqual(['GET /vault/A/B/note.md (json)']);
  });

  it.each([
    ['a decomposed file name', 'Projects/Zoe\u0308.md', 'Projects/Zo\u00eb.md'],
    ['a decomposed folder name', 'Zoe\u0308/note.md', 'Zo\u00eb/note.md'],
    ['decomposed Hangul', '\u1112\u1161\u11ab/\u1100\u1173\u11af.md', '\ud55c/\uae00.md'],
    ['upper case and a decomposed accent', 'PROJECTS/ZOE\u0308.MD', 'Projects/Zo\u00eb.md'],
    ['a capital sigma for a final one', 'ΟΔΟΣ/ΟΔΟΣ.md', 'οδος/οδος.md'],
    ['backslashes', 'projects\\sub\\Deep.md', 'Projects/Sub/Deep.md'],
    ['doubled and outer slashes', '/projects//sub/deep.md', 'Projects/Sub/Deep.md'],
  ])('resolves %s', async (_label, asked, held) => {
    stubVault([held, 'Unrelated/x.md']);
    expect(await readContent(asked)).toMatchObject({
      result: { path: held },
      requestedPath: asked,
    });
  });

  it.each([
    ['a dotless i', 'projects/ı.md', 'Projects/i.md'],
    ['a sharp s for ss', 'Straße/a.md', 'Strasse/a.md'],
    ['a missing accent', 'projects/Zoe.md', 'Projects/Zo\u00eb.md'],
    ['a folder that starts the same', 'project/a.md', 'Projects/a.md'],
  ])('takes %s for another name', async (_label, asked, held) => {
    stubVault([held]);
    const { error } = await readContent(asked);
    expect(error?.data).toMatchObject({ reason: 'note_missing', path: asked });
    expect(error?.data).not.toHaveProperty('suggestions');
  });

  it('keeps an exact folder over one that differs in case', async () => {
    stubVault(['Notes/Dup.md', 'notes/dup.md', 'notes/only.md']);
    expect((await readContent('Notes/dup.md')).result?.path).toBe('Notes/Dup.md');
    expect((await readContent('Notes/only.md')).error?.data.reason).toBe('note_missing');
  });

  it('keeps an exact file name over one that differs in case, once its folder is found', async () => {
    stubVault(['Notes/Dup.md', 'Notes/dup.md']);
    expect((await readContent('notes/dup.md')).result?.path).toBe('Notes/dup.md');
  });

  it('reads the one match below two folders that differ only in case', async () => {
    stubVault(['Notes/other.md', 'notes/only.md', 'Top/Sub/x.md', 'top/sub/deep/only.md']);
    expect((await readContent('NOTES/only.md')).result?.path).toBe('notes/only.md');
    expect((await readContent('TOP/Sub/deep/ONLY.md')).result?.path).toBe('top/sub/deep/only.md');
  });

  it('refuses a match in each of two folders that differ only in case, at any depth', async () => {
    stubVault(['Notes/a.md', 'notes/A.md', 'In/Notes/deep/b.md', 'In/notes/Deep/b.md']);
    expect((await readContent('NOTES/a.md')).error).toMatchObject({
      code: JsonRpcErrorCode.Conflict,
      data: { reason: 'ambiguous_path', matches: ['Notes/a.md', 'notes/A.md'] },
    });
    expect((await readContent('in/NOTES/deep/b.md')).error?.data).toMatchObject({
      reason: 'ambiguous_path',
      matches: ['In/Notes/deep/b.md', 'In/notes/Deep/b.md'],
    });
  });

  it('reads nothing when one of the matching folders cannot be listed', async () => {
    stubVault(['Notes/a.md', 'notes/a.md'], { denied: ['Notes/'] });
    const { error } = await readContent('NOTES/a.md');
    expect(error?.data).toMatchObject({ reason: 'note_missing', path: 'NOTES/a.md' });
    expect(error?.data).not.toHaveProperty('suggestions');
  });

  it("passes the caller's cancellation through from inside the walk", async () => {
    const abort = new AbortController();
    const { service } = stubVault(['A/B/note.md']);
    const listFiles = service.listFiles.bind(service);
    service.listFiles = async (ctx, dir, opts) => {
      if (dir === 'A') abort.abort(new DOMException('caller left', 'AbortError'));
      return listFiles(ctx, dir, opts);
    };
    const err = await rejectionOf<Error>(
      withCaseFallback(
        createMockContext({ signal: abort.signal }),
        service,
        { type: 'path', path: 'a/b/note.md' },
        async () => {
          throw notFound('Not found: a/b/note.md');
        },
      ),
    );
    expect(err.name).toBe('AbortError');
  });
});

describe('a folder walk under a read scope', () => {
  const FILES = ['Projects/Sub/deep.md', 'Projects/Roadmap.md', 'Projects/Secret/x.md', 'Other.md'];

  it('resolves inside the scope through its parent folders', async () => {
    stubVault(FILES, { config: { readPaths: ['projects/sub'] } });
    expect(await readContent('projects/sub/deep.md')).toMatchObject({
      result: { path: 'Projects/Sub/deep.md' },
      requestedPath: 'projects/sub/deep.md',
    });
  });

  it.each([
    ['outside the allowlist', { readPaths: ['projects/sub'] }, 'projects/roadmap.md'],
    ['inside a denied folder', { denyPaths: ['projects/secret'] }, 'projects/secret/x.md'],
  ])('refuses a wrong-case path %s before any request', async (_label, config, path) => {
    const { requests } = stubVault(FILES, { config });
    expect((await readContent(path)).error?.data.reason).toBe('path_forbidden');
    expect(requests).toEqual([]);
  });

  it('names no withheld entry in suggestions or matches', async () => {
    const files = ['Projects/Plan.md', 'Projects/Plan.txt', 'projects/plan.md'];
    const { service } = stubVault(files, { config: { denyPaths: ['projects/plan.md'] } });
    const ctx = createMockContext();
    expect(await findSimilarPaths(ctx, service, 'PROJECTS/plan')).toEqual(['Projects/Plan.txt']);
    expect(await findCaseVariants(ctx, service, 'PROJECTS/plan.md')).toEqual({
      exact: false,
      variants: [],
    });
  });
});

describe('the folder walk after a raw read that succeeded', () => {
  it("reports the vault's spelling of a wrong-case folder", async () => {
    const { requests } = stubVault(['Projects/data.json'], { foldsCase: true });
    expect(await readContent('projects/data.json')).toMatchObject({
      result: { path: 'Projects/data.json', content: 'body of Projects/data.json' },
      requestedPath: 'projects/data.json',
    });
    expect(requests).toEqual([
      'GET /vault/projects/data.json',
      'GET /vault/projects/',
      'GET /vault/',
      'GET /vault/Projects/',
    ]);
  });

  it('gives all of its listings one 2 s limit and never retries', async () => {
    vi.useFakeTimers();
    try {
      const listed: string[] = [];
      /** Every listing takes 900 ms: `a/` is missing and the root holds `A/`. */
      const slow: ObsidianFetch = (url, init) =>
        new Promise((resolve, reject) => {
          const path = new URL(url).pathname;
          listed.push(path);
          const reply = mockResponse('{"files":["A/"]}', {
            status: path === '/vault/' ? 200 : 404,
            headers: { 'content-type': 'application/json' },
          });
          const id = setTimeout(() => resolve(reply), 900);
          init.signal?.addEventListener('abort', () => {
            clearTimeout(id);
            reject(init.signal?.reason);
          });
        });
      const service = new ObsidianService(makeTestConfig({ requestTimeoutMs: 30_000 }), slow);
      let settled = false;
      const done = findCaseVariants(createMockContext(), service, 'a/b.json', {
        bestEffort: true,
      }).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(1_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      expect(await done).toEqual({ exact: false, variants: [] });
      expect(listed).toEqual(['/vault/a/', '/vault/', '/vault/A/']);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a path with a dot-name', () => {
  it.each([
    '.claude/CLAUDE.md',
    'Projects/.hidden.md',
    '.claude\\settings.json',
    '/projects/.git/config',
  ])('is never looked up in a listing: %s', async (path) => {
    const { requests, service } = stubVault(['Projects/hidden.md', 'claude/CLAUDE.md']);
    const ctx = createMockContext();
    expect(await findSimilarPaths(ctx, service, path)).toEqual([]);
    expect(await findCaseVariants(ctx, service, path)).toEqual({ exact: false, variants: [] });
    expect(requests).toEqual([]);
  });
});

/**
 * Writes and deletes never act on the note a folder walk finds; they name it.
 * `refused` stands in for the service refusing a write on a disk that ignores
 * letter case.
 */
describe('a write or delete under a wrong-case folder', () => {
  const FILES = ['Projects/Roadmap.md', 'Projects/Zo\u00eb.md'];
  const refused = async () => {
    throw conflict('refused', { reason: 'case_variant_exists' });
  };

  it.each([
    ['projects/Roadmap.md', 'Projects/Roadmap.md'],
    ['PROJECTS/roadmap.md', 'Projects/Roadmap.md'],
    ['Projects/Zoe\u0308.md', 'Projects/Zo\u00eb.md'],
  ])('names the note a write to %s collided with', async (asked, held) => {
    const { service } = stubVault(FILES);
    const ctx = createMockContext();
    expect(await findCaseVariants(ctx, service, asked)).toEqual({ exact: false, variants: [held] });
    expect(await rejectionOf(withCaseVariantNamed(ctx, service, asked, refused))).toMatchObject({
      code: JsonRpcErrorCode.Conflict,
      message: `Note '${held}' already exists, and this vault treats '${asked}' as the same file.`,
      data: { reason: 'case_variant_exists', path: asked, existingPath: held },
    });
  });

  it('offers a delete the note as a suggestion', async () => {
    const { service } = stubVault(FILES);
    expect(await findSimilarPaths(createMockContext(), service, 'projects/Roadmap.md')).toEqual([
      'Projects/Roadmap.md',
    ]);
  });
});

describe('near matches by extension', () => {
  it.each([
    ['Release v1.2', ['Release v1.2.md', 'Release v1.3', 'Release v1.md'], ['Release v1.2.md']],
    ['Release v1.2.md', ['Release v1.2', 'Release v1.3.md'], ['Release v1.2']],
    [
      'Call with Dr. Smith',
      ['Call with Dr. Smith.md', 'Call with Dr.md'],
      ['Call with Dr. Smith.md'],
    ],
    ['2026.12.26', ['2026.12.25.md', '2026.12.26.md'], ['2026.12.26.md']],
    ['Budget $1.5M', ['Budget $1.5M.md', 'Budget $1.md'], ['Budget $1.5M.md']],
    ['Plan.🚀', ['Plan.md', 'Plan.🚀.md'], ['Plan.🚀.md']],
    ['Node.js', ['Node.js.md', 'Node.md', 'Other.js'], ['Node.js.md', 'Node.md']],
    ['U.S.A', ['U.K.md', 'U.S.A.md'], ['U.S.A.md']],
    ['draw.excalidraw', ['draw.excalidraw.md'], ['draw.excalidraw.md']],
    ['Roadmap.txt', ['Roadmap.md', 'Roadmaps.md'], ['Roadmap.md']],
    ['roadmap', ['Roadmap.md'], ['Roadmap.md']],
    ['Roadmap.md.', ['Roadmap.md'], ['Roadmap.md']],
    ['Roadmap.md ', ['Roadmap.md'], ['Roadmap.md']],
    ['Zoe\u0308', ['Zo\u00eb.md'], ['Zo\u00eb.md']],
    ['Acme Inc.', ['Acme Inc..md', 'Acme.md'], ['Acme Inc..md']],
    ['v1', ['v1.2.md', 'v1.3'], []],
  ])('suggests for %s', async (asked, files, suggested) => {
    const { service } = stubVault(files.map((file) => `Ideas/${file}`));
    const paths = suggested.map((file) => `Ideas/${file}`);
    const ctx = createMockContext();
    expect(await findSimilarPaths(ctx, service, `Ideas/${asked}`)).toEqual(paths);
    expect(await findSimilarPaths(ctx, service, `ideas/${asked}`)).toEqual(paths);
  });

  it('puts the requested name plus .md first, so the cap of five never drops it', async () => {
    const { service } = stubVault(
      ['canvas', 'csv', 'jpg', 'json', 'md', 'pdf', 'png'].map((ext) => `Roadmap.${ext}`),
    );
    expect(await findSimilarPaths(createMockContext(), service, 'Roadmap')).toEqual([
      'Roadmap.md',
      'Roadmap.canvas',
      'Roadmap.csv',
      'Roadmap.jpg',
      'Roadmap.json',
    ]);
  });
});

/**
 * The probes compare a caller-sized path and trim the error message that names
 * it, so each is timed from 5k to 320k characters (`expectLinearCost`).
 */
describe('path probes / cost', () => {
  it('lists the parent of a path holding a long slash run in linear time', async () => {
    await expectLinearCost(
      (n) => `x${'/'.repeat(n)}y.md`,
      async (target) => {
        harness
          .current()
          .pool.intercept({ path: '/vault/x/', method: 'GET' })
          .reply(200, { files: ['Y.md'] });
        const out = await findCaseVariants(createMockContext(), harness.current().service, target);
        expect(out).toEqual({ exact: false, variants: ['x/Y.md'] });
      },
    );
  });

  it('compares a long file name with a listing in linear time', async () => {
    await expectLinearCost(
      (n) => `a${'\u0301\u0327'.repeat(n / 2)}.md`,
      async (target) => {
        harness
          .current()
          .pool.intercept({ path: '/vault/', method: 'GET' })
          .reply(200, { files: ['a.md', 'b.md'] });
        const out = await findSimilarPaths(createMockContext(), harness.current().service, target);
        expect(out).toEqual([]);
      },
    );
  });

  it('suggests a near match for a path holding a long space run in linear time', async () => {
    await expectLinearCost(
      (n) => `a${' '.repeat(n)}b.md`,
      async (target) => {
        const near = target.slice(0, -3);
        harness
          .current()
          .pool.intercept({ path: '/vault/', method: 'GET' })
          .reply(200, { files: [near] });
        const err = await rejectionOf(
          withCaseFallback(
            createMockContext(),
            harness.current().service,
            { type: 'path', path: target },
            async () => {
              throw notFound(`Not found: ${target}`, { path: target });
            },
          ),
        );
        expect(err.message).toBe(`Not found: ${target}. Did you mean: "${near}"?`);
      },
    );
  });
});
