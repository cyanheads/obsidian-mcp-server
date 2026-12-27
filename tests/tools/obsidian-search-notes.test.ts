/**
 * @fileoverview Handler tests for obsidian_search_notes across all three modes,
 * including cursor pagination round-trips and the Omnisearch-conditional
 * branch built via `buildSearchNotesTool({ omnisearch: 'offered' })`.
 * @module tests/tools/obsidian-search-notes.test
 */

import { Worker } from 'node:worker_threads';
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { encodeCursor } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '@/config/server-config.js';
import { limitClampedCounter } from '@/mcp-server/tools/definitions/_shared/limit.js';
import {
  buildSearchNotesTool,
  obsidianSearchNotes,
  omnisearchAvailability,
} from '@/mcp-server/tools/definitions/obsidian-search-notes.tool.js';
import {
  getObsidianService,
  type ObsidianFetch,
  ObsidianService,
  setObsidianService,
} from '@/services/obsidian/obsidian-service.js';
import { SimpleSearch } from '@/services/obsidian/simple-search.js';
import {
  contractErrorOf,
  deepNoteFetch,
  expectLinearCost,
  jsonLogicVault,
  makeTestConfig,
  markdownText,
  mockResponse,
  type ReplyFn,
  rejectionOf,
  setupHarness,
  TEST_BASE_URL,
  type VaultNote,
} from '../helpers.js';

const harness = setupHarness();

const omnisearchTool = buildSearchNotesTool({ omnisearch: 'offered' });

/**
 * Run `fn` and hand back the error it threw, or `undefined` if it resolved.
 * Used where an assertion needs the error *object* — checking that a key is
 * absent from `data`, which `toMatchObject` cannot express.
 */
async function captureError(
  fn: () => unknown,
): Promise<{ code: number; data?: Record<string, unknown> } | undefined> {
  try {
    await fn();
    return undefined;
  } catch (e) {
    return e as { code: number; data?: Record<string, unknown> };
  }
}

/** The rendered line for each reason `truncated` can be true in omnisearch mode. */
const OMNISEARCH_LINES = {
  cap_reached:
    '_Truncated (cap_reached): Omnisearch returned its 50-hit cap, so more matches may exist. Narrow with `path:`, `ext:`, or more plain terms, which Omnisearch applies before the cap._',
  filtered_after_cap:
    '_Truncated (filtered_after_cap): Omnisearch keeps its top 50 matches before it applies quoted terms and `-exclusion` terms, so matches past the cap were never checked. Narrow with `path:`, `ext:`, or more plain terms, which apply before the cap, or rerun without the quoted and excluded terms to see whether the cap was reached._',
} as const;

/**
 * One omnisearch call through the production envelope, against an Omnisearch
 * that answers every query with a hit per path in `paths`, in that order.
 */
async function omnisearchCall(query: string, paths: string[], config: Partial<ServerConfig> = {}) {
  const queries: string[] = [];
  const fetchImpl: ObsidianFetch = async (url) => {
    const u = new URL(url);
    if (u.port !== '51361' || u.pathname !== '/search') throw new Error(`unexpected ${url}`);
    queries.push(u.searchParams.get('q') ?? '');
    const hits = paths.map((path) => ({
      basename: path.replace(/^.*\//, '').replace(/\.md$/, ''),
      excerpt: '',
      foundWords: ['x'],
      matches: [],
      path,
      score: 1,
    }));
    return mockResponse(JSON.stringify(hits), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  setObsidianService(new ObsidianService(makeTestConfig(config), fetchImpl));
  const res = await runToolContract(omnisearchTool, { mode: 'omnisearch', query });
  const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
  return { queries, res, structured: res.structuredContent as Record<string, unknown>, text };
}

describe('obsidian_search_notes / text', () => {
  it('returns text hits and applies pathPrefix client-side', async () => {
    harness
      .current()
      .pool.intercept({
        path: (p) => (p as string).startsWith('/search/simple/'),
        method: 'POST',
      })
      .reply(
        200,
        [
          {
            filename: 'Projects/A.md',
            score: 0.9,
            matches: [{ context: 'aa', match: { start: 0, end: 1 } }],
          },
          {
            filename: 'Other.md',
            score: 0.8,
            matches: [{ context: 'bb', match: { start: 2, end: 3 } }],
          },
        ],
        { headers: { 'content-type': 'application/json' } },
      );

    const out = await obsidianSearchNotes.handler(
      obsidianSearchNotes.input.parse({
        mode: 'text',
        query: 'a',
        pathPrefix: 'Projects/',
      }),
      createMockContext({ errors: obsidianSearchNotes.errors }),
    );
    if (out.result.mode !== 'text') throw new Error('expected text branch');
    expect(out.result.hits).toHaveLength(1);
    expect(out.result.hits[0]?.filename).toBe('Projects/A.md');
    expect(out.result.totalCount).toBe(1);
    expect(out.result.nextCursor).toBeUndefined();
  });

  it('populates effectiveQuery enrichment echo in text mode', async () => {
    harness
      .current()
      .pool.intercept({
        path: (p) => (p as string).startsWith('/search/simple/'),
        method: 'POST',
      })
      .reply(
        200,
        [{ filename: 'A.md', score: 1, matches: [{ context: 'aa', match: { start: 0, end: 1 } }] }],
        { headers: { 'content-type': 'application/json' } },
      );

    const ctx = createMockContext({ errors: obsidianSearchNotes.errors });
    await obsidianSearchNotes.handler(
      obsidianSearchNotes.input.parse({ mode: 'text', query: 'hello' }),
      ctx,
    );
    const enrichment = getEnrichment(ctx);
    expect(enrichment.effectiveQuery).toBe('hello');
    expect(enrichment.notice).toBeUndefined();
  });

  it('populates notice enrichment when text search returns no hits', async () => {
    harness
      .current()
      .pool.intercept({
        path: (p) => (p as string).startsWith('/search/simple/'),
        method: 'POST',
      })
      .reply(200, [], { headers: { 'content-type': 'application/json' } });

    const ctx = createMockContext({ errors: obsidianSearchNotes.errors });
    await obsidianSearchNotes.handler(
      obsidianSearchNotes.input.parse({ mode: 'text', query: 'nothingmatches' }),
      ctx,
    );
    const enrichment = getEnrichment(ctx);
    expect(enrichment.notice).toMatch(/nothingmatches/);
  });

  it('throws query_required (ValidationError) when query is missing in text mode', async () => {
    await expect(
      obsidianSearchNotes.handler(
        obsidianSearchNotes.input.parse({ mode: 'text', query: undefined }),
        createMockContext({ errors: obsidianSearchNotes.errors }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'query_required' },
    });
  });

  it('throws path_prefix_invalid_mode when pathPrefix is used outside text mode', async () => {
    await expect(
      obsidianSearchNotes.handler(
        obsidianSearchNotes.input.parse({
          mode: 'jsonlogic',
          logic: { var: 'path' },
          pathPrefix: 'Projects/',
        }),
        createMockContext({ errors: obsidianSearchNotes.errors }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining('pathPrefix'),
      data: { reason: 'path_prefix_invalid_mode' },
    });
  });

  it('clips matches per hit at the default cap (10) and flags `truncated` + `totalMatches`', async () => {
    const matches = Array.from({ length: 25 }, (_, i) => ({
      context: `c${i}`,
      match: { start: 0, end: 1 },
    }));
    harness
      .current()
      .pool.intercept({
        path: (p) => (p as string).startsWith('/search/simple/'),
        method: 'POST',
      })
      .reply(200, [{ filename: 'busy.md', matches }], {
        headers: { 'content-type': 'application/json' },
      });

    const out = await obsidianSearchNotes.handler(
      obsidianSearchNotes.input.parse({ mode: 'text', query: 'x' }),
      createMockContext({ errors: obsidianSearchNotes.errors }),
    );
    if (out.result.mode !== 'text') throw new Error('expected text branch');
    const hit = out.result.hits[0];
    expect(hit?.matches.map((m) => m.context)).toEqual(matches.slice(0, 10).map((m) => m.context));
    expect(hit?.truncated).toBe(true);
    expect(hit?.totalMatches).toBe(25);
  });

  it('honors a caller-supplied `maxMatchesPerHit` override', async () => {
    const matches = Array.from({ length: 8 }, (_, i) => ({
      context: `c${i}`,
      match: { start: 0, end: 1 },
    }));
    harness
      .current()
      .pool.intercept({
        path: (p) => (p as string).startsWith('/search/simple/'),
        method: 'POST',
      })
      .reply(200, [{ filename: 'note.md', matches }], {
        headers: { 'content-type': 'application/json' },
      });

    const out = await obsidianSearchNotes.handler(
      obsidianSearchNotes.input.parse({ mode: 'text', query: 'x', maxMatchesPerHit: 3 }),
      createMockContext({ errors: obsidianSearchNotes.errors }),
    );
    if (out.result.mode !== 'text') throw new Error('expected text branch');
    const hit = out.result.hits[0];
    expect(hit?.matches).toHaveLength(3);
    expect(hit?.truncated).toBe(true);
    expect(hit?.totalMatches).toBe(8);
  });

  it('omits `truncated` and `totalMatches` when matches fit under the cap', async () => {
    harness
      .current()
      .pool.intercept({
        path: (p) => (p as string).startsWith('/search/simple/'),
        method: 'POST',
      })
      .reply(
        200,
        [{ filename: 'small.md', matches: [{ context: 'c', match: { start: 0, end: 1 } }] }],
        { headers: { 'content-type': 'application/json' } },
      );

    const out = await obsidianSearchNotes.handler(
      obsidianSearchNotes.input.parse({ mode: 'text', query: 'x' }),
      createMockContext({ errors: obsidianSearchNotes.errors }),
    );
    if (out.result.mode !== 'text') throw new Error('expected text branch');
    expect(out.result.hits).toHaveLength(1);
    const [hit] = out.result.hits;
    expect(hit?.matches).toHaveLength(1);
    expect(hit).not.toHaveProperty('truncated');
    expect(hit).not.toHaveProperty('totalMatches');
  });
});

/** One call through the production envelope: the result, `structuredContent`, and the `content[]` text. */
async function searchCall(
  tool: ReturnType<typeof buildSearchNotesTool>,
  input: Record<string, unknown>,
) {
  const res = await runToolContract(tool, input as z.input<typeof tool.input>);
  const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
  return { res, structured: res.structuredContent as Record<string, unknown>, text };
}

/** The filenames on a successful page. */
const filesOf = (structured: Record<string, unknown>) =>
  (structured.result as { hits: Array<{ filename: string }> }).hits.map((h) => h.filename);

/** Install an unscoped vault whose every text search hits `names`; returns the queries it was sent. */
function serveTextHits(names: readonly string[], config: Partial<ServerConfig> = {}): string[] {
  const queries: string[] = [];
  setObsidianService(
    new ObsidianService(makeTestConfig(config), async (url) => {
      const u = new URL(url);
      if (u.pathname !== '/search/simple/') throw new Error(`unexpected ${url}`);
      queries.push(u.searchParams.get('query') ?? '');
      return mockResponse(
        JSON.stringify(
          names.map((filename) => ({
            filename,
            score: 0,
            matches: [{ context: 'x', match: { start: 0, end: 1 } }],
          })),
        ),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }),
  );
  return queries;
}

/**
 * A query with nothing to search for fails before any request. `text` mode
 * asks its own tokenizer, which splits on spaces alone, so a tab or a
 * no-break space is a token there; `omnisearch` mode has no use for either.
 */
describe('obsidian_search_notes / a query with nothing to search for', () => {
  afterEach(() => {
    setObsidianService(undefined);
  });

  const declaredHint = (tool: ReturnType<typeof buildSearchNotesTool>) =>
    tool.errors!.find((e) => e.reason === 'query_required')!.recovery;

  describe.each([
    ['unscoped', {}],
    ['under OBSIDIAN_READ_PATHS', { readPaths: ['work'] }],
  ] as Array<[string, Partial<ServerConfig>]>)('text mode %s', (_label, config) => {
    it.each([
      [undefined, undefined],
      ['', undefined],
      [' ', undefined],
      ['   ', undefined],
      ['   ', encodeCursor({ offset: 1, limit: 1 })],
    ])('refuses %j (cursor %j) with no request', async (query, cursor) => {
      const vault = serveVault([{ path: 'Work/a.md', content: 'a   b' }], config);
      expect(await contractErrorOf(obsidianSearchNotes, { mode: 'text', query, cursor })).toEqual({
        code: JsonRpcErrorCode.ValidationError,
        message:
          '`query` must hold at least one token to search for in text mode; it is missing, empty, or only spaces.',
        data: {
          mode: 'text',
          reason: 'query_required',
          recovery: { hint: declaredHint(obsidianSearchNotes) },
        },
      });
      expect(vault.requests).toEqual([]);
    });
  });

  it.each(['\t', '\n', '\u00a0', '\u200b', ' \t '])(
    'searches for %j in text mode, as a character a note can hold',
    async (query) => {
      const queries = serveTextHits(['a.md']);
      const { res, structured } = await searchCall(obsidianSearchNotes, { mode: 'text', query });
      expect(res.isError).toBeFalsy();
      expect(filesOf(structured)).toEqual(['a.md']);
      expect(queries).toEqual([query]);

      serveVault(
        [
          { path: 'Work/has.md', content: `a${query}b` },
          { path: 'Work/plain.md', content: 'a b' },
        ],
        { readPaths: ['work'] },
      );
      const scoped = await searchCall(obsidianSearchNotes, { mode: 'text', query });
      // A line feed matches every note: Obsidian searches the basename, two line feeds, then the body.
      expect(filesOf(scoped.structured).sort()).toEqual(
        query === '\n' ? ['Work/has.md', 'Work/plain.md'] : ['Work/has.md'],
      );
    },
  );

  it('ignores spaces around a query that has a token', async () => {
    serveVault(
      [
        { path: 'Work/a.md', content: 'the kickoff call' },
        { path: 'Work/b.md', content: 'the call' },
      ],
      { readPaths: ['work'] },
    );
    const bare = await searchCall(obsidianSearchNotes, { mode: 'text', query: 'kickoff' });
    const padded = await searchCall(obsidianSearchNotes, { mode: 'text', query: '  kickoff  ' });
    expect(filesOf(bare.structured)).toEqual(['Work/a.md']);
    expect(padded.structured.result).toEqual(bare.structured.result);
  });

  it.each([undefined, '', '   ', '\t', '\u00a0', ' \n\t'])(
    'refuses %j in omnisearch mode with no request',
    async (query) => {
      const { queries, structured, text } = await omnisearchCall(query as string, ['a.md']);
      expect(structured.error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message:
          '`query` must hold something to search for in omnisearch mode; it is missing or blank.',
        data: { reason: 'query_required', recovery: { hint: declaredHint(omnisearchTool) } },
      });
      expect(markdownText(text)).toContain('(reason query_required');
      expect(queries).toEqual([]);
    },
  );

  it('sends a padded omnisearch query as written', async () => {
    const { queries, res } = await omnisearchCall('  kickoff ', ['a.md']);
    expect(res.isError).toBeFalsy();
    expect(queries).toEqual(['  kickoff ']);
  });

  it('ignores `query` in jsonlogic mode, blank or not', async () => {
    serveVault([{ path: 'a.md' }], {});
    for (const query of ['   ', 'x']) {
      const { structured } = await searchCall(obsidianSearchNotes, {
        mode: 'jsonlogic',
        logic: { var: 'path' },
        query,
      });
      expect(filesOf(structured)).toEqual(['a.md']);
    }
  });
});

/** `pathPrefix` at the tool: the comparison itself is pinned at `pageText`. */
describe('obsidian_search_notes / pathPrefix', () => {
  afterEach(() => {
    setObsidianService(undefined);
  });

  const NAMES = ['Projects/Plan.md', 'Projects-old/Plan.md', 'Inbox/a.md'];
  const textCall = (input: Record<string, unknown>) =>
    searchCall(obsidianSearchNotes, { mode: 'text', query: 'kickoff', ...input });

  it.each(['/Projects/', 'projects\\'])('finds the folder written %j', async (pathPrefix) => {
    serveTextHits(NAMES);
    const { structured, text } = await textCall({ pathPrefix });
    expect(structured.result).toMatchObject({ totalCount: 1 });
    expect(filesOf(structured)).toEqual(['Projects/Plan.md']);
    expect(structured).not.toHaveProperty('notice');
    expect(text).toContain('### Projects/Plan.md');
  });

  it.each(['/', '\\', ''])('returns the whole search for %j', async (pathPrefix) => {
    serveTextHits(NAMES);
    const all = await textCall({});
    const rooted = await textCall({ pathPrefix });
    expect(filesOf(all.structured)).toEqual(NAMES);
    expect(rooted.structured).toEqual(all.structured);
  });

  it.each(['.', '..', './Projects/', 'Projects/..', 'a/./b', '..\\Projects'])(
    'fails %j with path_traversal and no request',
    async (pathPrefix) => {
      const declared = obsidianSearchNotes.errors!.find((e) => e.reason === 'path_traversal')!;
      for (const config of [{}, { readPaths: ['projects'] }]) {
        const vault = serveVault([{ path: 'Projects/Plan.md', content: 'kickoff' }], config);
        const { structured, text } = await textCall({ pathPrefix });
        expect(structured.error).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { pathPrefix, reason: 'path_traversal', recovery: { hint: declared.recovery } },
        });
        expect(markdownText(text)).toContain('(reason path_traversal');
        expect(vault.requests).toEqual([]);
      }
    },
  );

  it.each(['...', 'v1.', '.obsidian/'])(
    'searches under %j, which has no dot segment',
    async (p) => {
      const queries = serveTextHits(NAMES);
      expect((await textCall({ pathPrefix: p })).res.isError).toBeFalsy();
      expect(queries).toEqual(['kickoff']);
    },
  );

  it.each(['../x', 'Projects/'])('refuses %j outside text mode as a mode error', async (p) => {
    for (const [tool, input] of [
      [obsidianSearchNotes, { mode: 'jsonlogic', logic: { var: 'path' } }],
      [omnisearchTool, { mode: 'omnisearch', query: '   ' }],
    ] as const) {
      const { structured } = await searchCall(tool, { ...input, pathPrefix: p });
      expect(structured.error).toMatchObject({ data: { reason: 'path_prefix_invalid_mode' } });
    }
  });

  it.each([
    [
      3,
      'No matches for `kickoff` under prefix `Nope/`, but 3 notes elsewhere match. Drop `pathPrefix` to see them, or check the folder name with obsidian_list_notes.',
    ],
    [
      1,
      'No matches for `kickoff` under prefix `Nope/`, but 1 note elsewhere matches. Drop `pathPrefix` to see it, or check the folder name with obsidian_list_notes.',
    ],
    [
      0,
      'No matches for `kickoff` under prefix `Nope/`. Try broader terms, a different mode, or check that the path/filter is correct.',
    ],
  ])('says how many notes match outside an empty prefix: %i', async (count, notice) => {
    serveTextHits(NAMES.slice(0, count));
    const { structured, text } = await textCall({ pathPrefix: 'Nope/' });
    expect(structured).toEqual({
      result: { mode: 'text', hits: [], totalCount: 0, limit: 50 },
      effectiveQuery: 'kickoff',
      notice,
    });
    expect(text).toContain(notice);
  });

  it('joins the count to the clamp notice, and drops `cursor` too when one was sent', async () => {
    serveTextHits(NAMES);
    const { structured, text } = await textCall({
      pathPrefix: 'Nope/',
      limit: 750,
      cursor: encodeCursor({ offset: 5, limit: 5 }),
    });
    expect(structured.notice).toMatch(/750/);
    expect(structured.notice).toContain(
      'but 3 notes elsewhere match. Drop `pathPrefix` and `cursor` to see them,',
    );
    expect(text).toContain(structured.notice);
    serveTextHits(NAMES);
    const followed = await textCall({ limit: 750 });
    expect(filesOf(followed.structured)).toEqual(NAMES);
  });

  it.each([
    ['OBSIDIAN_READ_PATHS', { readPaths: ['work', 'inbox'] }],
    ['OBSIDIAN_DENY_PATHS', { denyPaths: ['private'] }],
  ] as Array<[string, Partial<ServerConfig>]>)(
    'answers alike for a denied folder and one that does not exist under %s',
    async (_label, config) => {
      serveVault(
        [
          { path: 'Work/a.md', content: 'kickoff' },
          { path: 'Inbox/b.md', content: 'kickoff' },
          { path: 'Private/c.md', content: 'kickoff' },
        ],
        config,
      );
      const denied = await textCall({ pathPrefix: 'Private/' });
      const absent = await textCall({ pathPrefix: 'Phantom/' });
      expect(denied.structured.notice).toContain('but 2 notes elsewhere match.');
      expect(JSON.stringify(denied.structured).replaceAll('Private/', 'Phantom/')).toBe(
        JSON.stringify(absent.structured),
      );
      expect(denied.text.replaceAll('Private/', 'Phantom/')).toBe(absent.text);
      // The count is the one the same search gives without the prefix.
      expect((await textCall({})).structured.result).toMatchObject({ totalCount: 2 });
    },
  );

  it.each([
    ['unscoped', {}],
    ['under a read scope', { readPaths: ['projects', 'inbox'] }],
  ] as Array<[string, Partial<ServerConfig>]>)(
    'pages on under another spelling of the prefix, %s',
    async (label, config) => {
      const files = Array.from({ length: 5 }, (_, i) => `Projects/n${i}.md`);
      const notes = [...files, 'Inbox/a.md'];
      if (label === 'unscoped') serveTextHits(notes);
      else
        serveVault(
          notes.map((path) => ({ path, content: 'kickoff' })),
          config,
        );
      const first = await textCall({ pathPrefix: 'Projects/', limit: 2 });
      const { nextCursor } = first.structured.result as { nextCursor: string };
      const rest = await textCall({ pathPrefix: '/PROJECTS\\\\', limit: 9, cursor: nextCursor });
      expect([...filesOf(first.structured), ...filesOf(rest.structured)]).toEqual(files);
      // A position with a walk this process never stored, as one issued before a restart holds.
      const stale = Buffer.from(
        '{"offset":2,"limit":2,"walk":"5f0c8b1e-6f0a-4e0e-9a51-0d5b6a3f7c11"}',
      ).toString('base64url');
      const resumed = await textCall({ pathPrefix: 'projects', cursor: stale });
      expect(filesOf(resumed.structured)).toEqual(files.slice(2, 4));
    },
  );

  it('describes the forms it accepts and the filter it is', () => {
    const description = obsidianSearchNotes.input.shape.pathPrefix.description ?? '';
    expect(description).toContain('does not narrow the search itself');
    expect(description).toMatch(/letter case/i);
    expect(description).toContain('`Projects/` leaves out `Projects-old/`');
  });
});

describe('obsidian_search_notes / cursor pagination', () => {
  it('returns nextCursor when more hits remain, and resumes from that cursor', async () => {
    const many = Array.from({ length: 125 }, (_, i) => ({
      filename: `n${i}.md`,
      matches: [{ context: 'x', match: { start: 0, end: 1 } }],
    }));
    // Two intercepts — same upstream payload returned for both pages,
    // since pagination is server-side on the full set.
    harness
      .current()
      .pool.intercept({
        path: (p) => (p as string).startsWith('/search/simple/'),
        method: 'POST',
      })
      .reply(200, many, { headers: { 'content-type': 'application/json' } });
    harness
      .current()
      .pool.intercept({
        path: (p) => (p as string).startsWith('/search/simple/'),
        method: 'POST',
      })
      .reply(200, many, { headers: { 'content-type': 'application/json' } });

    const first = await obsidianSearchNotes.handler(
      obsidianSearchNotes.input.parse({ mode: 'text', query: 'x' }),
      createMockContext({ errors: obsidianSearchNotes.errors }),
    );
    if (first.result.mode !== 'text') throw new Error('expected text branch');
    expect(first.result.hits).toHaveLength(50); // DEFAULT_PAGE_SIZE
    expect(first.result.totalCount).toBe(125);
    expect(first.result.nextCursor).toBeDefined();

    const second = await obsidianSearchNotes.handler(
      obsidianSearchNotes.input.parse({
        mode: 'text',
        query: 'x',
        cursor: first.result.nextCursor,
      }),
      createMockContext({ errors: obsidianSearchNotes.errors }),
    );
    if (second.result.mode !== 'text') throw new Error('expected text branch');
    expect(second.result.hits).toHaveLength(50);
    expect(second.result.hits[0]?.filename).toBe('n50.md');
    expect(second.result.totalCount).toBe(125);
    expect(second.result.nextCursor).toBeDefined();
  });

  it('throws InvalidParams when cursor is malformed (per MCP spec)', async () => {
    harness
      .current()
      .pool.intercept({
        path: (p) => (p as string).startsWith('/search/simple/'),
        method: 'POST',
      })
      .reply(
        200,
        [{ filename: 'a.md', matches: [{ context: 'c', match: { start: 0, end: 1 } }] }],
        {
          headers: { 'content-type': 'application/json' },
        },
      );

    await expect(
      obsidianSearchNotes.handler(
        obsidianSearchNotes.input.parse({ mode: 'text', query: 'x', cursor: 'not-a-cursor' }),
        createMockContext({ errors: obsidianSearchNotes.errors }),
      ),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.InvalidParams });
  });
});

describe('obsidian_search_notes / jsonlogic', () => {
  it('forwards the logic object as JSON', async () => {
    const logic = { '!!': [{ var: 'tags' }] };
    let sentBody = '';
    harness
      .current()
      .pool.intercept({ path: '/search/', method: 'POST' })
      .reply((opts) => {
        sentBody = opts.body ?? '';
        return {
          statusCode: 200,
          data: [{ filename: 'A.md', result: true }],
          responseOptions: { headers: { 'content-type': 'application/json' } },
        };
      });

    const out = await obsidianSearchNotes.handler(
      obsidianSearchNotes.input.parse({ mode: 'jsonlogic', logic }),
      createMockContext({ errors: obsidianSearchNotes.errors }),
    );
    expect(JSON.parse(sentBody)).toEqual(logic);
    if (out.result.mode !== 'jsonlogic') throw new Error('expected jsonlogic branch');
    expect(out.result.hits).toEqual([{ filename: 'A.md', result: true }]);
    expect(out.result.totalCount).toBe(1);
  });

  it('throws logic_required (ValidationError) when logic is omitted', async () => {
    await expect(
      obsidianSearchNotes.handler(
        obsidianSearchNotes.input.parse({ mode: 'jsonlogic' }),
        createMockContext({ errors: obsidianSearchNotes.errors }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'logic_required' },
    });
  });
});

describe('obsidian_search_notes / omnisearch (mode-conditional)', () => {
  it('omits the `omnisearch` mode from the input schema unless it is offered', () => {
    for (const omnisearch of ['unreachable', 'withheld'] as const) {
      const result = buildSearchNotesTool({ omnisearch }).input.safeParse({
        mode: 'omnisearch',
        query: 'x',
      });
      expect(result.success, omnisearch).toBe(false);
    }
    expect(obsidianSearchNotes.input.safeParse({ mode: 'omnisearch', query: 'x' }).success).toBe(
      false,
    );
  });

  it('accepts the `omnisearch` mode when built with it offered', () => {
    const result = omnisearchTool.input.safeParse({ mode: 'omnisearch', query: 'x' });
    expect(result.success).toBe(true);
  });

  it('normalizes upstream hits (HTML entities decoded, <br>→newline, path→filename, drops vault)', async () => {
    harness
      .current()
      .pool.intercept({
        path: (p) => (p as string).startsWith('/search?q='),
        method: 'GET',
      })
      .reply(
        200,
        [
          {
            basename: 'Note A',
            excerpt: 'Line 1<br>Line 2 — Bob&#039;s pick &amp; more',
            foundWords: ['bob'],
            matches: [{ match: 'bob', offset: 12 }],
            path: 'Projects/Note A.md',
            score: 7.42,
            vault: 'should-be-dropped',
          },
        ],
        { headers: { 'content-type': 'application/json' } },
      );

    const out = await omnisearchTool.handler(
      omnisearchTool.input.parse({ mode: 'omnisearch', query: 'bob' }),
      createMockContext({ errors: omnisearchTool.errors }),
    );
    if (out.result.mode !== 'omnisearch') throw new Error('expected omnisearch branch');
    // `toEqual` also fails on an extra key, so a leaked `vault` or `path` breaks it.
    expect(out.result.hits).toEqual([
      {
        filename: 'Projects/Note A.md',
        basename: 'Note A',
        score: 7.42,
        foundWords: ['bob'],
        matches: [{ match: 'bob', offset: 12 }],
        excerpt: "Line 1\nLine 2 — Bob's pick & more",
      },
    ]);
    expect(out.result.truncated).toBe(false);
    expect(out.result.totalCount).toBe(1);
  });

  it('sets truncated=true when upstream returns exactly 50 hits (the hardwired cap)', async () => {
    const fifty = Array.from({ length: 50 }, (_, i) => ({
      basename: `n${i}`,
      excerpt: '',
      foundWords: ['x'],
      matches: [],
      path: `n${i}.md`,
      score: 1,
    }));
    harness
      .current()
      .pool.intercept({
        path: (p) => (p as string).startsWith('/search?q='),
        method: 'GET',
      })
      .reply(200, fifty, { headers: { 'content-type': 'application/json' } });

    const out = await omnisearchTool.handler(
      omnisearchTool.input.parse({ mode: 'omnisearch', query: 'x' }),
      createMockContext({ errors: omnisearchTool.errors }),
    );
    if (out.result.mode !== 'omnisearch') throw new Error('expected omnisearch branch');
    expect(out.result.truncated).toBe(true);
    expect(out.result.hits).toHaveLength(50);
  });

  it('throws omnisearch_unreachable when the upstream returns 5xx', async () => {
    harness
      .current()
      .pool.intercept({
        path: (p) => (p as string).startsWith('/search?q='),
        method: 'GET',
      })
      .reply(503, 'Service Unavailable', { headers: { 'content-type': 'text/plain' } });

    await expect(
      omnisearchTool.handler(
        omnisearchTool.input.parse({ mode: 'omnisearch', query: 'x' }),
        createMockContext({ errors: omnisearchTool.errors }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'omnisearch_unreachable' },
    });
  });

  /**
   * Omnisearch 1.32.0 locates matches only for its first 10 results
   * (`search-engine.ts`, `index < 10`), cuts a result's excerpt from the
   * note's opening when it has none (`getExcerptOffset` -1), marks nothing in
   * the excerpt, and inserts the notes that embed a result with `score: 0`.
   */
  it('describes matches, excerpt, and score as Omnisearch returns them', () => {
    const hit = (
      omnisearchTool.output.shape.result as unknown as {
        options: Array<{
          shape: {
            hits: { element: { shape: Record<string, { description?: string }> } };
            truncatedReason?: unknown;
          };
        }>;
      }
    ).options.find((o) => o.shape.truncatedReason)?.shape.hits.element.shape;
    expect(hit?.matches?.description).toBe(
      'Match positions within the note body. Omnisearch locates them only for the first 10 hits it returns, so every later hit has none, and an earlier hit has none when the query words occur only in its basename.',
    );
    expect(hit?.excerpt?.description).toBe(
      "Text from the note around its first match in `matches`; a hit with empty `matches` gets the note's opening instead. HTML entities are decoded and `<br>` becomes `\\n`.",
    );
    expect(hit?.score?.description).toBe(
      "Omnisearch's BM25 relevance score; higher is more relevant. `0` marks a note Omnisearch added because it embeds an earlier hit, which need not contain the query words.",
    );
  });
});

/**
 * Omnisearch ranks and selects its results over the whole vault, so under
 * OBSIDIAN_READ_PATHS or OBSIDIAN_DENY_PATHS the mode is withheld: absent from
 * `tools/list` and `instructions`, and the plugin's URL never called, the
 * startup probe included. Write paths and read-only leave reads vault-wide and
 * keep it. Issue #173.
 */
describe('obsidian_search_notes / omnisearch availability under a read scope', () => {
  afterEach(() => {
    setObsidianService(undefined);
  });

  /** A service whose Omnisearch answers every request as a live plugin does; `omnisearch` lists each URL it was sent. */
  function serviceWithOmnisearch(config: Partial<ServerConfig>) {
    const omnisearch: string[] = [];
    const fetchImpl: ObsidianFetch = async (url) => {
      if (new URL(url).port !== '51361') throw new Error(`unexpected ${url}`);
      omnisearch.push(url);
      const hits = [
        { basename: 'a', excerpt: '', foundWords: ['x'], matches: [], path: 'Work/a.md', score: 1 },
      ];
      return mockResponse(JSON.stringify(url.endsWith('?q=') ? [] : hits), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const svc = new ObsidianService(makeTestConfig(config), fetchImpl);
    setObsidianService(svc);
    return { omnisearch, svc };
  }

  const enumOf = (tool: ReturnType<typeof buildSearchNotesTool>) =>
    (tool.input.shape.mode as unknown as { options: string[] }).options;

  it.each([
    ['OBSIDIAN_READ_PATHS', { readPaths: ['work'] }],
    ['OBSIDIAN_DENY_PATHS alone', { denyPaths: ['private'] }],
    ['both', { readPaths: ['work'], denyPaths: ['work/private'] }],
  ] as Array<[string, Partial<ServerConfig>]>)(
    'withholds the mode under %s with no request to Omnisearch',
    async (_label, config) => {
      const { omnisearch, svc } = serviceWithOmnisearch(config);
      expect(await omnisearchAvailability(svc)).toBe('withheld');
      const tool = buildSearchNotesTool({ omnisearch: 'withheld' });
      expect(enumOf(tool)).toEqual(['text', 'jsonlogic']);
      // What `tools/list` advertises: the description, the `errors[]` contract rendered into it, and both schemas, enrichment included.
      const listed = JSON.stringify({
        description: tool.description,
        errors: tool.errors,
        input: z.toJSONSchema(tool.input),
        output: z.toJSONSchema(tool.output),
        enrichment: z.toJSONSchema(z.object(tool.enrichment ?? {})),
      });
      expect(listed).not.toMatch(/omnisearch/i);
      const res = await runToolContract(tool, { mode: 'omnisearch', query: 'x' });
      expect(res.isError).toBe(true);
      expect((res.structuredContent as { error: { code: number } }).error.code).toBe(
        JsonRpcErrorCode.InvalidParams,
      );
      expect(omnisearch).toEqual([]);
    },
  );

  it.each([
    ['no path policy', {}],
    ['OBSIDIAN_WRITE_PATHS alone', { writePaths: ['work'] }],
    ['OBSIDIAN_READ_ONLY', { readOnly: true }],
  ] as Array<[string, Partial<ServerConfig>]>)(
    'probes and offers the mode under %s, which leaves reads vault-wide',
    async (_label, config) => {
      const { omnisearch, svc } = serviceWithOmnisearch(config);
      expect(await omnisearchAvailability(svc)).toBe('offered');
      expect(omnisearch).toEqual(['http://obsidian.test:51361/search?q=']);
      const tool = buildSearchNotesTool({ omnisearch: 'offered' });
      expect(enumOf(tool)).toEqual(['text', 'jsonlogic', 'omnisearch']);
      const res = await runToolContract(tool, { mode: 'omnisearch', query: 'deploy' });
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent).toMatchObject({
        result: { mode: 'omnisearch', totalCount: 1, truncated: false },
      });
      expect(omnisearch).toEqual([
        'http://obsidian.test:51361/search?q=',
        'http://obsidian.test:51361/search?q=deploy',
      ]);
    },
  );

  it('declares `omnisearch_unreachable` only where the mode is offered', () => {
    const reasons = (omnisearch: 'offered' | 'unreachable' | 'withheld') =>
      buildSearchNotesTool({ omnisearch }).errors?.map((entry) => entry.reason);
    expect(reasons('offered')).toContain('omnisearch_unreachable');
    expect(reasons('unreachable')).not.toContain('omnisearch_unreachable');
    expect(reasons('withheld')).not.toContain('omnisearch_unreachable');
  });

  it('reports the plugin unreachable, with no scope, when the probe gets no answer', async () => {
    const svc = new ObsidianService(makeTestConfig(), async () => {
      throw new TypeError('fetch failed');
    });
    expect(await omnisearchAvailability(svc)).toBe('unreachable');
  });
});

/**
 * Omnisearch 1.31.0 filters `ext:`, `path:`, and `-path:` before it keeps its
 * top 50, and quoted terms and `-exclusion` text after. A query with the
 * latter can come back short of 50 while the cap cut matches. Issue #172.
 */
describe('obsidian_search_notes / omnisearch truncated — filters applied after the cap', () => {
  it.each([
    ['no hits', 'deploy', 0],
    ['49 hits', 'deploy', 49],
    ['a path: filter', 'deploy path:work', 10],
    ['an ext: filter', 'deploy ext:pdf', 10],
    ['a -path: exclusion', 'deploy -path:archive', 10],
    ['a hyphen inside a word', 'pre-deploy', 10],
    ['an apostrophe inside a word', "don't deploy", 10],
    ['a lone dash', 'deploy -', 10],
  ])('reports a complete result for %s', async (_label, query, count) => {
    const paths = Array.from({ length: count }, (_, i) => `n${i}.md`);
    const { queries, structured, text } = await omnisearchCall(query, paths);
    expect(queries).toEqual([query]);
    const result = (structured as { result: Record<string, unknown> }).result;
    expect(result.truncated).toBe(false);
    expect(result).not.toHaveProperty('truncatedReason');
    expect(text).not.toContain('Truncated');
  });

  it.each([
    ['the cap reached', 'deploy', 50, 'cap_reached'],
    ['the cap reached with an exclusion', 'deploy -the', 50, 'cap_reached'],
    ['a -exclusion', 'deploy -the', 21, 'filtered_after_cap'],
    ['a -exclusion that removed every hit', 'deploy -the', 0, 'filtered_after_cap'],
    ['a quoted phrase', '"deploy the"', 3, 'filtered_after_cap'],
    ['a quoted single word', 'deploy "the"', 3, 'filtered_after_cap'],
    ['a single-quoted phrase', "deploy 'next week'", 0, 'filtered_after_cap'],
    ['a quoted exclusion', 'deploy -"the plan"', 5, 'filtered_after_cap'],
  ] as const)('reports truncated for %s', async (_label, query, count, reason) => {
    const paths = Array.from({ length: count }, (_, i) => `n${i}.md`);
    const { structured, text } = await omnisearchCall(query, paths);
    expect(structured).toMatchObject({
      result: { truncated: true, truncatedReason: reason, totalCount: count },
    });
    expect(text).toContain(`\n${OMNISEARCH_LINES[reason]}\n`);
  });

  it('names only the filters Omnisearch applies before its cap as the way to narrow', () => {
    const shape = (
      omnisearchTool.output.shape.result as unknown as {
        options: Array<{ shape: Record<string, { description?: string }> }>;
      }
    ).options.find((o) => o.shape.truncatedReason)?.shape;
    const truncated = shape?.truncated?.description ?? '';
    expect(truncated).toContain('`path:`, `ext:`, or more plain terms');
    expect(truncated).toContain('after its cap');
    // The mode is never offered under a read scope, so nothing here speaks of one (#173).
    expect(truncated).not.toMatch(/OBSIDIAN_READ_PATHS|OBSIDIAN_DENY_PATHS|read scope/);
    expect(shape?.truncatedReason?.description ?? '').not.toContain('read_scope');
    expect(truncated).not.toMatch(/narrow the query to surface/i);
    const mode = omnisearchTool.input.shape.mode.description ?? '';
    expect(mode).not.toMatch(/upstream caps results at 50\./);
    expect(mode).toContain('after the cap');
  });
});

describe('obsidian_search_notes / probeOmnisearch', () => {
  afterEach(() => {
    setObsidianService(undefined);
  });

  it('returns true when upstream returns 200 + application/json + JSON array', async () => {
    const fetchImpl: ObsidianFetch = async (url) => {
      if (url.includes(':51361/search')) {
        return mockResponse('[]', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected ${url}`);
    };
    const svc = new ObsidianService(makeTestConfig(), fetchImpl);
    expect(await svc.probeOmnisearch()).toBe(true);
  });

  it('returns false when upstream returns 200 but empty body (unrouted path)', async () => {
    const fetchImpl: ObsidianFetch = async () =>
      mockResponse('', { status: 200, headers: { 'content-type': 'text/plain' } });
    const svc = new ObsidianService(makeTestConfig(), fetchImpl);
    expect(await svc.probeOmnisearch()).toBe(false);
  });

  it('returns false when upstream returns 200 with JSON content-type but non-array body', async () => {
    const fetchImpl: ObsidianFetch = async () =>
      mockResponse('{"error":"x"}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const svc = new ObsidianService(makeTestConfig(), fetchImpl);
    expect(await svc.probeOmnisearch()).toBe(false);
  });

  it('returns false on network error (connection refused)', async () => {
    const fetchImpl: ObsidianFetch = async () => {
      throw new TypeError('fetch failed');
    };
    const svc = new ObsidianService(makeTestConfig(), fetchImpl);
    expect(await svc.probeOmnisearch()).toBe(false);
  });

  it('derives the omnisearch URL from baseUrl host with port 51361, mapping 127.0.0.1 → localhost', () => {
    const svc = new ObsidianService(
      makeTestConfig({ baseUrl: 'http://127.0.0.1:27123' }),
      async () => mockResponse('[]'),
    );
    expect(svc.omnisearchUrl).toBe('http://localhost:51361');
  });

  it('honors OBSIDIAN_OMNISEARCH_URL override', () => {
    const svc = new ObsidianService(
      makeTestConfig({ omnisearchUrl: 'http://omni.example:9999/' }),
      async () => mockResponse('[]'),
    );
    expect(svc.omnisearchUrl).toBe('http://omni.example:9999');
  });
});

describe('obsidian_search_notes / format()', () => {
  it('renders text hits with their context', () => {
    const blocks = obsidianSearchNotes.format!({
      result: {
        mode: 'text',
        hits: [
          {
            filename: 'A.md',
            matches: [
              {
                context: 'snippet',
                match: { start: 0, end: 1, contextStart: 0, contextEnd: 1 },
              },
            ],
          },
        ],
        totalCount: 1,
        limit: 50,
      },
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toBe(
      [
        '**Search (text) — 1 on this page · 1 total · limit=50**',
        '',
        '### A.md',
        'match at context[0–1] · subject[0–1]',
        '```text',
        'snippet',
        '```',
      ].join('\n'),
    );
  });

  it('renders structured hits as JSON code blocks', () => {
    const blocks = obsidianSearchNotes.format!({
      result: {
        mode: 'jsonlogic',
        hits: [{ filename: 'A.md', result: { mtime: 1 } }],
        totalCount: 1,
        limit: 50,
      },
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toBe(
      [
        '**Search (jsonlogic) — 1 on this page · 1 total · limit=50**',
        '',
        '### A.md',
        'result:',
        '```json',
        '{',
        '  "mtime": 1',
        '}',
        '```',
      ].join('\n'),
    );
  });

  it('annotates truncated text hits with the "truncated, showing first N of M" indicator', () => {
    const blocks = obsidianSearchNotes.format!({
      result: {
        mode: 'text',
        hits: [
          {
            filename: 'busy.md',
            matches: [
              {
                context: 'snippet',
                match: { start: 0, end: 1, contextStart: 0, contextEnd: 1 },
              },
            ],
            truncated: true,
            totalMatches: 25,
          },
        ],
        totalCount: 1,
        limit: 50,
      },
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('truncated');
    expect(text).toContain('first 1 of 25');
  });

  it('surfaces nextCursor and the more-available indicator when a page has a successor', () => {
    const blocks = obsidianSearchNotes.format!({
      result: {
        mode: 'text',
        hits: [],
        totalCount: 200,
        limit: 50,
        nextCursor: 'opaque-token',
      },
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('more available');
    expect(text).toContain('opaque-token');
    expect(text).toContain('200 total');
    expect(text).toContain('limit=50');
  });

  it('renders omnisearch hits with score, foundWords, match offsets, and a fenced excerpt', () => {
    const blocks = omnisearchTool.format!({
      result: {
        mode: 'omnisearch',
        hits: [
          {
            basename: 'Note A',
            excerpt: 'context around the match',
            filename: 'Projects/Note A.md',
            foundWords: ['match'],
            matches: [{ match: 'match', offset: 14 }],
            score: 7.4242,
          },
        ],
        totalCount: 1,
        limit: 50,
        truncated: false,
      },
    });
    const text = (blocks[0] as { text: string }).text;
    /**
     * The excerpt is vault text, so it is fenced rather than interpolated into
     * a blockquote — a blockquote leaks its own structure and folds the next
     * line in by lazy continuation. `matches[].offset` reaches the reader.
     */
    expect(text).toBe(
      [
        '**Search (omnisearch) — 1 on this page · 1 total · limit=50**',
        '',
        '### Projects/Note A.md (score: 7.42)',
        '**Matched:** `match`',
        '**Offsets:** `match` @ 14',
        '```text',
        'context around the match',
        '```',
      ].join('\n'),
    );
  });

  it.each(Object.keys(OMNISEARCH_LINES) as Array<keyof typeof OMNISEARCH_LINES>)(
    'says why a result is truncated, and how to narrow it: %s',
    (reason) => {
      const blocks = omnisearchTool.format!({
        result: {
          mode: 'omnisearch',
          hits: [],
          totalCount: 0,
          limit: 50,
          truncated: true,
          truncatedReason: reason,
        },
      });
      expect((blocks[0] as { text: string }).text).toBe(
        [
          '**Search (omnisearch) — 0 on this page · 0 total · limit=50**',
          OMNISEARCH_LINES[reason],
          '',
        ].join('\n'),
      );
    },
  );
});

describe('obsidian_search_notes / contextLength drives the rendered text', () => {
  /**
   * Echoes a context window sized the way the Local REST API sizes one —
   * `contextLength` characters each side of the match — so the rendered text
   * can be checked against the window the caller actually asked for.
   */
  const echoContextWindow: ReplyFn = (opts) => {
    const requested = Number(
      new URL(opts.path, TEST_BASE_URL).searchParams.get('contextLength') ?? '0',
    );
    const side = 'x'.repeat(requested);
    return {
      statusCode: 200,
      data: [
        {
          filename: 'long.md',
          matches: [
            { context: `${side}TERM${side}`, match: { start: requested, end: requested + 4 } },
          ],
        },
      ],
      responseOptions: { headers: { 'content-type': 'application/json' } },
    };
  };

  it.each([
    { label: 'the default window', contextLength: undefined },
    { label: 'a 400-character window', contextLength: 400 },
    { label: 'an 800-character window', contextLength: 800 },
  ])('renders $label in full, matching structuredContent', async ({ contextLength }) => {
    harness
      .current()
      .pool.intercept({
        path: (p) => (p as string).startsWith('/search/simple/'),
        method: 'POST',
      })
      .reply(echoContextWindow);

    const input = obsidianSearchNotes.input.parse({ mode: 'text', query: 'TERM', contextLength });
    const out = await obsidianSearchNotes.handler(
      input,
      createMockContext({ errors: obsidianSearchNotes.errors }),
    );
    if (out.result.mode !== 'text') throw new Error('expected text branch');

    const structured = out.result.hits[0]?.matches[0]?.context ?? '';
    // The upstream honored the caller's window; the rendered text must too.
    expect(structured).toHaveLength(input.contextLength * 2 + 'TERM'.length);

    const text = (obsidianSearchNotes.format!(out)[0] as { text: string }).text;
    expect(text).toContain(structured);
    expect(text).not.toContain('…');
  });
});

describe('obsidian_search_notes — path-policy post-filter', () => {
  afterEach(() => {
    setObsidianService(undefined);
  });

  it('drops text hits outside readPaths silently and shrinks totalCount', async () => {
    const { fetchImpl } = jsonLogicVault(
      ['public/a.md', 'secret/b.md', 'public/sub/c.md'].map((path) => ({ path, content: 'x' })),
    );
    const svc = new ObsidianService(makeTestConfig({ readPaths: ['public'] }), fetchImpl);
    setObsidianService(svc);

    const out = await obsidianSearchNotes.handler(
      obsidianSearchNotes.input.parse({ mode: 'text', query: 'x' }),
      createMockContext({ errors: obsidianSearchNotes.errors }),
    );
    if (out.result.mode !== 'text') throw new Error('expected text branch');
    expect(out.result.hits.map((h) => h.filename)).toEqual(['public/a.md', 'public/sub/c.md']);
    expect(out.result.totalCount).toBe(2);
  });

  it('filters jsonlogic hits against readPaths', async () => {
    const { fetchImpl } = jsonLogicVault([{ path: 'public/a.md' }, { path: 'secret/b.md' }]);
    const svc = new ObsidianService(makeTestConfig({ readPaths: ['public'] }), fetchImpl);
    setObsidianService(svc);

    const out = await obsidianSearchNotes.handler(
      obsidianSearchNotes.input.parse({ mode: 'jsonlogic', logic: { var: 'path' } }),
      createMockContext({ errors: obsidianSearchNotes.errors }),
    );
    if (out.result.mode !== 'jsonlogic') throw new Error('expected jsonlogic branch');
    expect(out.result.hits.map((h) => h.filename)).toEqual(['public/a.md']);
    expect(out.result.totalCount).toBe(1);
  });

  /**
   * OBSIDIAN_DENY_PATHS with no allowlist: denied hits leave both surfaces in
   * every mode a scoped server offers (`omnisearch` is withheld there).
   */
  describe('under a deny list alone', () => {
    const DENIED = { denyPaths: ['secret', 'public/hidden'] };

    it('drops denied text hits', async () => {
      const { fetchImpl } = jsonLogicVault(
        ['public/a.md', 'secret/b.md', 'Public/Hidden/c.md', 'publicity/d.md'].map((path) => ({
          path,
          content: 'x',
        })),
      );
      setObsidianService(new ObsidianService(makeTestConfig(DENIED), fetchImpl));
      const res = await runToolContract(obsidianSearchNotes, { mode: 'text', query: 'x' });
      const result = (
        res.structuredContent as {
          result: { hits: Array<{ filename: string }>; totalCount: number };
        }
      ).result;
      expect(result.hits.map((h) => h.filename)).toEqual(['public/a.md', 'publicity/d.md']);
      expect(result.totalCount).toBe(2);
      const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain('publicity/d.md');
      expect(text).not.toMatch(/secret|Hidden/);
    });

    it('evaluates jsonlogic over readable notes, and refuses the link fields without naming a deny prefix', async () => {
      const vault = serveVault(
        [
          { path: 'public/a.md', links: ['secret/b.md', 'public/c.md'], tags: ['t'] },
          { path: 'secret/b.md', links: ['public/a.md'], tags: ['t'] },
          { path: 'public/c.md', unresolvedLinks: ['public/hidden/new', 'elsewhere'] },
        ],
        DENIED,
      );
      const tags = await jsonLogicCall({ in: ['t', { var: 'tags' }] });
      expect(tags.res.isError).toBeFalsy();
      expect((tags.structured.result as { hits: unknown[] }).hits).toEqual([
        { filename: 'public/a.md', result: true },
      ]);
      expect(tags.text).not.toMatch(/secret|hidden/);
      const requests = vault.requests.length;
      for (const logic of [{ var: 'links' }, { var: 'backlinks' }, { var: 'unresolvedLinks' }]) {
        const { res, text } = await jsonLogicCall(logic);
        expect(res.isError).toBe(true);
        expect(
          (res.structuredContent as { error: { data: { reason: string } } }).error.data.reason,
        ).toBe('link_fields_unavailable');
        expect(JSON.stringify(res)).not.toMatch(/secret|hidden/);
        expect(markdownText(text)).toContain('(reason link_fields_unavailable');
      }
      expect(vault.requests).toHaveLength(requests);
    });
  });
});

/**
 * Under a read scope text mode never calls `/search/simple/`, whose match
 * windows span the whole vault: the server matches the readable notes itself.
 * Issue #163.
 */
describe('obsidian_search_notes / text under a read scope', () => {
  afterEach(() => {
    setObsidianService(undefined);
  });

  const textCall = async (input: Record<string, unknown>) => {
    const res = await runToolContract(obsidianSearchNotes, { mode: 'text', ...input });
    const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    return { res, structured: res.structuredContent as Record<string, unknown>, text };
  };

  it('answers from the readable notes on both surfaces, with no /search/simple/ request', async () => {
    const vault = serveVault(
      [
        { path: 'Work/plan.md', content: 'ship the alpha build, then alpha docs' },
        { path: 'Secret/alpha.md', content: 'alpha alpha alpha' },
      ],
      { denyPaths: ['secret'] },
    );
    const { structured, text } = await textCall({ query: 'alpha', contextLength: 5 });
    expect(structured).toEqual({
      result: {
        mode: 'text',
        totalCount: 1,
        limit: 50,
        hits: [
          {
            filename: 'Work/plan.md',
            matches: [
              {
                context: ' the alpha buil',
                match: { start: 9, end: 14, contextStart: 5, contextEnd: 10 },
              },
              {
                context: 'then alpha docs',
                match: { start: 27, end: 32, contextStart: 5, contextEnd: 10 },
              },
            ],
          },
        ],
      },
      effectiveQuery: 'alpha',
    });
    expect(text).toContain('subject[27–32]');
    expect(text).toContain('then alpha docs');
    expect(text).not.toMatch(/secret/i);
    expect(vault.requests).toEqual(['POST /search/', 'GET /vault/Work/plan.md']);
  });

  it('fails past the response ceiling with the declared context_length_too_large, decided by readable matches', async () => {
    const needles = 'needle '.repeat(20_000);
    const declared = obsidianSearchNotes.errors!.find(
      (e) => e.reason === 'context_length_too_large',
    )!;
    serveVault(
      [
        { path: 'Work/a.md', content: 'one needle' },
        { path: 'Secret/b.md', content: needles },
      ],
      { denyPaths: ['secret'] },
    );
    const fits = await textCall({ query: 'needle', contextLength: 2 ** 28 });
    expect(fits.res.isError).toBeFalsy();
    serveVault([{ path: 'Work/a.md', content: needles }], { denyPaths: ['secret'] });
    const { res, text } = await textCall({ query: 'needle', contextLength: 2 ** 28 });
    expect(res.isError).toBe(true);
    expect((res.structuredContent as { error: unknown }).error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'context_length_too_large',
        contextLength: 2 ** 28,
        recovery: { hint: declared.recovery },
      },
    });
    expect(markdownText(text)).toContain('(reason context_length_too_large');
  });

  it('declares text_search_too_costly, the scoped search past its deadline, with levers the caller holds', () => {
    const declared = obsidianSearchNotes.errors!.find((e) => e.reason === 'text_search_too_costly');
    expect(declared).toMatchObject({ code: JsonRpcErrorCode.ValidationError });
    expect(declared?.when).toContain('45 s');
    expect(declared?.recovery).toMatch(/rarer/);
    expect(declared?.recovery).toContain('OBSIDIAN_READ_PATHS');
  });
});

/**
 * Under `OBSIDIAN_READ_PATHS=work` no hit, result value, count, or error may
 * depend on a note outside `Work/`. `Work/a.md` links to an existing
 * out-of-scope note, to a missing out-of-scope one, and to `Work/b.md`;
 * `Private/y.md` links back to `Work/a.md`. The vault stub evaluates whatever
 * tree reaches it against every note, as the plugin does.
 */
/** Install a {@link jsonLogicVault} of `notes` under `config`, or serve it through `fetchImpl`. */
function serveVault(
  notes: VaultNote[],
  config: Partial<ServerConfig>,
  wrap?: (vault: ReturnType<typeof jsonLogicVault>) => ObsidianFetch,
) {
  const vault = jsonLogicVault(notes);
  setObsidianService(
    new ObsidianService(makeTestConfig(config), wrap ? wrap(vault) : vault.fetchImpl),
  );
  return vault;
}

/** One jsonlogic call through the production envelope: the result and both surfaces. */
async function jsonLogicCall(logic: Record<string, unknown>, cursor?: string) {
  const res = await runToolContract(obsidianSearchNotes, {
    mode: 'jsonlogic',
    logic,
    ...(cursor ? { cursor } : {}),
  });
  const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
  return { res, structured: res.structuredContent as Record<string, unknown>, text };
}

/** The backlink query the `link_fields_unavailable` recovery prints, as its JSON text. */
function backlinkRecipe(): string {
  const { recovery } = obsidianSearchNotes.errors!.find(
    (e) => e.reason === 'link_fields_unavailable',
  )!;
  const recipe = /`(\{"regexp": \[.*?\]\})`/.exec(recovery)?.[1];
  if (!recipe) throw new Error(`no backlink recipe in: ${recovery}`);
  return recipe;
}

/** The position a page cursor carries. */
const decodeCursor = (cursor: string): unknown =>
  JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));

describe('obsidian_search_notes / jsonlogic under OBSIDIAN_READ_PATHS', () => {
  const VAULT: VaultNote[] = [
    {
      path: 'Work/a.md',
      content: 'alpha [[Private/x]] [[Private/ghost]] [[Work/b]]',
      frontmatter: { status: 'open' },
      tags: ['work'],
      links: ['Private/x.md', 'Work/b.md'],
      unresolvedLinks: ['Private/ghost'],
    },
    {
      path: 'Work/b.md',
      content: 'beta',
      tags: [],
      unresolvedLinks: ['Work/missing'],
    },
    { path: 'Private/x.md', content: 'secret body', tags: ['secret'] },
    { path: 'Private/y.md', content: 'see [[Work/a]]', links: ['Work/a.md'] },
  ];

  const serve = (config: Partial<ServerConfig> = { readPaths: ['work'] }) =>
    serveVault(VAULT, config);
  const search = (logic: Record<string, unknown>) => jsonLogicCall(logic);

  /** The hits array of a successful call. */
  function hitsOf(structured: Record<string, unknown>) {
    return (structured.result as { hits: Array<{ filename: string; result: unknown }> }).hits;
  }

  it.each([
    ['links', { var: 'links' }],
    ['backlinks.0', { var: 'backlinks.0' }],
    ['unresolvedLinks with a default', { var: ['unresolvedLinks', []] }],
    ['an unresolved link test', { in: ['Work/x', { var: 'unresolvedLinks' }] }],
    ['a backlink test', { in: ['Work/sub/b.md', { var: 'backlinks' }] }],
    ['a missing key', { missing: ['path', 'backlinks'] }],
    ['a missing key in one array argument', { missing: [['links.0']] }],
    ['a missing_some key', { missing_some: [1, ['unresolvedLinks', 'tags']] }],
    [
      'a missing test in the array some walks',
      { some: [{ missing: ['backlinks.0'] }, { '==': [{ var: '' }, 'x'] }] },
    ],
  ])(
    'refuses a tree reading %s with the declared link_fields_unavailable, before any request',
    async (_label, logic) => {
      const vault = serve();
      const declared = obsidianSearchNotes.errors!.find(
        (e) => e.reason === 'link_fields_unavailable',
      )!;
      const { res, text } = await search(logic);
      expect(res.isError).toBe(true);
      expect((res.structuredContent as { error: unknown }).error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'link_fields_unavailable', recovery: { hint: declared.recovery } },
      });
      expect(markdownText(text)).toContain('(reason link_fields_unavailable');
      expect(markdownText(text)).toContain(`Recovery: ${declared.recovery}`);
      expect(vault.requests).toEqual([]);
    },
  );

  it.each([
    ['OBSIDIAN_READ_PATHS', { readPaths: ['work'] }],
    ['OBSIDIAN_DENY_PATHS', { denyPaths: ['private'] }],
  ] as Array<[string, Partial<ServerConfig>]>)(
    'finds the readable notes that link a note by the backlink recipe as printed, under %s',
    async (_label, config) => {
      serveVault(
        [
          { path: 'Work/plain.md', content: 'see [[Target Note]]' },
          { path: 'Work/folder.md', content: '| [[Sub/Target Note\\|a]] |' },
          { path: 'Work/other.md', content: '[[My Target Note]] [t](Target%20Note.md)' },
          { path: 'Private/p.md', content: '[[Target Note]]' },
        ],
        config,
      );
      const { structured, text } = await search(JSON.parse(backlinkRecipe()));
      expect(hitsOf(structured).map((h) => h.filename)).toEqual([
        'Work/plain.md',
        'Work/folder.md',
      ]);
      expect(text).not.toMatch(/private/i);
    },
  );

  it('hands back the whole note context with no out-of-scope path and no link field in it', async () => {
    serve();
    const { res, structured } = await search({ var: '' });
    const hits = hitsOf(structured);
    expect(hits.map((h) => h.filename)).toEqual(['Work/a.md', 'Work/b.md']);
    expect(hits[0]?.result).toEqual({
      tags: ['work'],
      frontmatter: { status: 'open' },
      stat: { ctime: 1, mtime: 2, size: VAULT[0]?.content?.length },
      path: 'Work/a.md',
      content: '',
    });
    expect(JSON.stringify(res)).not.toMatch(/priv/i);
  });

  /** A tree's outcome as both surfaces carry it — hits, count, or the error. */
  async function outcomeOf(logic: Record<string, unknown>) {
    const { res, text } = await search(logic);
    return { isError: res.isError ?? false, structured: res.structuredContent, text };
  }

  it.each([
    [
      'a query over backlinks by a computed key',
      (path: string) => ({ in: [path, { var: { cat: ['back', 'links'] } }] }),
      'Private/y.md',
    ],
    [
      'a query over links by a computed key with a default',
      (path: string) => ({ in: [path, { var: [{ cat: ['lin', 'ks'] }, []] }] }),
      'Private/x.md',
    ],
    [
      'a query over the note path',
      (path: string) => ({
        if: [{ '==': [{ var: 'path' }, path] }, { regexp: ['(', 'x'] }, false],
      }),
      'Private/x.md',
    ],
  ])(
    'returns the same outcome for %s whether the out-of-scope note exists or not',
    async (_label, build, existing) => {
      serve();
      const present = await outcomeOf(build(existing));
      const absent = await outcomeOf(build('Private/nope.md'));
      expect(present).toEqual(absent);
      expect(present.isError).toBe(false);
    },
  );

  /**
   * Obsidian resolves a link across the whole vault, so which note it points
   * to can change with notes outside the scope. Every tree answers the same
   * whichever notes exist outside it.
   */
  it.each([
    ['an unresolved link test', 'Work/x', 'unresolvedLinks'],
    ['a backlink test', 'Work/sub/b.md', 'backlinks'],
  ])(
    'answers %s the same whether Obsidian resolves the link inside the scope or outside it',
    async (_label, target, field) => {
      const before: VaultNote[] = [
        { path: 'Work/a.md', unresolvedLinks: ['Work/x'] },
        { path: 'Work/sub/b.md', links: ['Work/deep/y.md'] },
        { path: 'Work/deep/y.md' },
      ];
      const after: VaultNote[] = [
        { path: 'Work/a.md', links: ['Archive/Work/x.md'] },
        { path: 'Work/sub/b.md', links: ['Archive/y.md'] },
        { path: 'Work/deep/y.md' },
        { path: 'Archive/Work/x.md' },
        { path: 'Archive/y.md' },
      ];
      const half = Math.ceil(field.length / 2);
      const trees = [
        { in: [target, { var: field }] },
        { in: [target, { var: { cat: [field.slice(0, half), field.slice(half)] } }] },
      ];
      for (const logic of trees) {
        serveVault(before, { readPaths: ['work'] });
        const inScope = await outcomeOf(logic);
        serveVault(after, { readPaths: ['work'] });
        expect(await outcomeOf(logic)).toEqual(inScope);
      }
    },
  );

  it('returns the same outcome whatever an out-of-scope note contains', async () => {
    serve();
    const probe = (token: string) => ({
      if: [
        { and: [{ '==': [{ var: 'path' }, 'Private/x.md'] }, { in: [token, { var: 'content' }] }] },
        { regexp: ['(', 'x'] },
        false,
      ],
    });
    expect(await outcomeOf(probe('secret'))).toEqual(await outcomeOf(probe('zz-absent')));
  });

  it('never sends the caller tree upstream, and reads note bodies only when the tree names content', async () => {
    const vault = serve();
    await search({ in: ['Private/y.md', { var: 'path' }] });
    expect(vault.requests).toEqual(['POST /search/']);
    expect(vault.bodies[0]).not.toContain('Private/y.md');
    expect(vault.bodies[0]).not.toContain('"content"');

    const { structured } = await search({ in: ['alpha', { var: 'content' }] });
    // Contexts first, then one read per readable note's body.
    expect(vault.requests.slice(1)).toEqual([
      'POST /search/',
      'GET /vault/Work/a.md',
      'GET /vault/Work/b.md',
    ]);
    expect(vault.bodies[1]).not.toContain('"content"');
    expect(vault.bodies[1]).not.toContain('alpha');
    expect(hitsOf(structured)).toEqual([{ filename: 'Work/a.md', result: true }]);
  });

  it('matches the plugin in scope: pattern-first operators, truthiness, and logic_invalid', async () => {
    serve();
    expect(hitsOf((await search({ glob: ['Work/*.md', { var: 'path' }] })).structured)).toEqual([
      { filename: 'Work/a.md', result: true },
      { filename: 'Work/b.md', result: true },
    ]);
    // Reversed operands compile the note path as the pattern: no match, no error.
    expect(hitsOf((await search({ regexp: [{ var: 'path' }, 'Work'] })).structured)).toEqual([]);
    // `{}` and `[]` drop a note; a non-empty object keeps it.
    expect(hitsOf((await search({ var: 'frontmatter' })).structured)).toEqual([
      { filename: 'Work/a.md', result: { status: 'open' } },
    ]);
    expect(hitsOf((await search({ var: 'tags' })).structured)).toEqual([
      { filename: 'Work/a.md', result: ['work'] },
    ]);

    const declared = obsidianSearchNotes.errors!.find((e) => e.reason === 'logic_invalid')!;
    const badPattern = await contractErrorOf(obsidianSearchNotes, {
      mode: 'jsonlogic',
      logic: { regexp: ['(', { var: 'path' }] },
    });
    expect(badPattern).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'logic_invalid', recovery: { hint: declared.recovery } },
    });
    expect(badPattern.message).toMatch(/`regexp`/);
    const unknownOp = await contractErrorOf(obsidianSearchNotes, {
      mode: 'jsonlogic',
      logic: { bogus: [1] },
    });
    expect(unknownOp.data.reason).toBe('logic_invalid');
    expect(unknownOp.message).not.toMatch(/regexp/);
  });

  it.each([
    ['write paths alone', { writePaths: ['work'] }],
    ['read-only alone', { readOnly: true }],
  ] as Array<[string, Partial<ServerConfig>]>)(
    'passes the tree upstream unchanged with %s',
    async (_label, config) => {
      const vault = serve(config);
      const logic = { var: 'links' };
      const { structured } = await search(logic);
      expect(vault.bodies).toEqual([JSON.stringify(logic)]);
      expect(hitsOf(structured)).toEqual([
        { filename: 'Work/a.md', result: ['Private/x.md', 'Work/b.md'] },
        { filename: 'Private/y.md', result: ['Work/a.md'] },
      ]);
    },
  );
});

/**
 * A scoped walk evaluates the tree once, on its first page, and serves the
 * pages after it from the hit list that page stored — for the same tree and
 * read scope only.
 */
describe('obsidian_search_notes / scoped jsonlogic paged walks', () => {
  const pad = (i: number) => String(i).padStart(3, '0');
  const WORK = Array.from({ length: 120 }, (_, i) => `Work/n${pad(i)}.md`);
  const VAULT: VaultNote[] = [
    ...WORK.map((path, i) => ({ path, content: `x ${i % 2 === 1 ? 'odd' : 'even'}` })),
    ...Array.from({ length: 30 }, (_, i) => ({ path: `Private/p${pad(i)}.md`, content: 'x odd' })),
  ];
  const ODD = WORK.filter((_, i) => i % 2 === 1);
  const tree = { in: ['x', { var: 'content' }] };

  afterEach(() => {
    vi.useRealTimers();
  });

  const serve = (readPaths = ['work']) => serveVault(VAULT, { readPaths });

  type Page = { hits: Array<{ filename: string }>; totalCount: number; nextCursor?: string };

  /** One successful page through the production envelope: both surfaces. */
  async function pageOf(logic: Record<string, unknown>, cursor?: string) {
    const { res, structured, text } = await jsonLogicCall(logic, cursor);
    expect(res.isError).toBeFalsy();
    const page = structured.result as Page;
    return { res, page, files: page.hits.map((h) => h.filename), text };
  }

  /**
   * Each evaluation makes one context search, so `vault.bodies` (the search
   * bodies sent) counts evaluations; a page served from a stored walk makes no
   * request at all.
   */
  it('evaluates a three-page walk once and serves the later pages from its stored hits', async () => {
    const vault = serve();
    const first = await pageOf(tree);
    const firstPageRequests = [...vault.requests];
    const second = await pageOf(tree, first.page.nextCursor);
    const third = await pageOf(tree, second.page.nextCursor);
    // The first page's requests (contexts, then one read per readable body) are the walk's only ones.
    expect(firstPageRequests).toEqual(['POST /search/', ...WORK.map((p) => `GET /vault/${p}`)]);
    expect(vault.requests).toEqual(firstPageRequests);
    expect([...first.files, ...second.files, ...third.files]).toEqual(WORK);
    expect([first, second, third].map((p) => p.page.totalCount)).toEqual([120, 120, 120]);
    expect(third.page.nextCursor).toBeUndefined();
    expect(second.text).toContain(
      '**Search (jsonlogic) — 50 on this page · 120 total · limit=50 · more available**',
    );
    expect(second.text).toContain(`_Next page cursor: \`${second.page.nextCursor}\`_`);
    expect(second.text).toContain('### Work/n050.md');
    expect(third.text).toContain('### Work/n119.md');
  });

  it('answers a page past the end of a stored walk with no hits', async () => {
    const vault = serve();
    const first = await pageOf(tree);
    const position = decodeCursor(first.page.nextCursor!) as Record<string, unknown>;
    const pastEnd = Buffer.from(JSON.stringify({ ...position, offset: 120 })).toString('base64url');
    const requests = vault.requests.length;
    const page = await pageOf(tree, pastEnd);
    expect(page.page).toEqual({ mode: 'jsonlogic', hits: [], totalCount: 120, limit: 50 });
    expect(vault.requests).toHaveLength(requests);
  });

  it("evaluates a different tree fresh rather than reading another walk's hits", async () => {
    const vault = serve();
    const all = await pageOf(tree);
    const odd = await pageOf({ in: ['odd', { var: 'content' }] }, all.page.nextCursor);
    expect(odd.page.totalCount).toBe(60);
    expect(odd.files).toEqual(ODD.slice(50));
    expect(vault.bodies).toHaveLength(2);
  });

  it("evaluates under the current read scope rather than reading a wider scope's hits", async () => {
    serve(['work', 'private']);
    const wide = await pageOf(tree);
    expect(wide.page.totalCount).toBe(150);
    const vault = serve(['work']);
    const narrow = await pageOf(tree, wide.page.nextCursor);
    expect(narrow.page.totalCount).toBe(120);
    expect(narrow.files).toEqual(WORK.slice(50, 100));
    expect(JSON.stringify(narrow.res)).not.toMatch(/private/i);
    expect(vault.bodies).toHaveLength(1);
    expect(vault.requests.filter((r) => /private/i.test(r))).toEqual([]);
  });

  it('evaluates again once a stored walk sits unread past its lifetime', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.parse('2026-10-24T00:00:00Z');
    vi.setSystemTime(start);
    const vault = serve();
    const first = await pageOf(tree);
    // Each read restarts the five-minute lifetime.
    vi.setSystemTime(start + 299_000);
    const second = await pageOf(tree, first.page.nextCursor);
    vi.setSystemTime(start + 598_000);
    expect((await pageOf(tree, second.page.nextCursor)).files).toEqual(WORK.slice(100));
    expect(vault.bodies).toHaveLength(1);
    // Unread for longer than that: the cursor's page is evaluated again, and stored again.
    vi.setSystemTime(start + 899_000);
    const again = await pageOf(tree, first.page.nextCursor);
    expect(again.files).toEqual(WORK.slice(50, 100));
    expect(vault.bodies).toHaveLength(2);
    expect((await pageOf(tree, again.page.nextCursor)).files).toEqual(WORK.slice(100));
    expect(vault.bodies).toHaveLength(2);
  });

  it('sends an unscoped search upstream for every page, its cursor a plain position', async () => {
    const vault = serveVault(VAULT, { writePaths: ['work'] });
    const first = await pageOf(tree);
    const second = await pageOf(tree, first.page.nextCursor);
    expect(second.files).toEqual(WORK.slice(50, 100));
    expect(vault.bodies).toEqual([JSON.stringify(tree), JSON.stringify(tree)]);
    expect(decodeCursor(first.page.nextCursor!)).toEqual({ offset: 50, limit: 50 });
  });

  it('stores nothing for a cancelled first page, and the next walk stores its own hits', async () => {
    const controller = new AbortController();
    // Cancelled once the last readable body has arrived, before the tree is evaluated over them.
    const vault = serveVault(VAULT, { readPaths: ['work'] }, (v) => async (url, init) => {
      const res = await v.fetchImpl(url, init);
      if (v.requests.length === 1 + WORK.length) controller.abort();
      return res;
    });
    const err = await rejectionOf(
      (async () =>
        obsidianSearchNotes.handler(
          obsidianSearchNotes.input.parse({ mode: 'jsonlogic', logic: tree }),
          createMockContext({ signal: controller.signal, errors: obsidianSearchNotes.errors }),
        ))(),
    );
    expect(err).toBe(controller.signal.reason);

    const first = await pageOf(tree);
    const second = await pageOf(tree, first.page.nextCursor);
    expect(second.files).toEqual(WORK.slice(50, 100));
    expect(vault.bodies).toHaveLength(2);
  });

  it("hands the service its page's end, and stores no walk for a search that fits one page", async () => {
    serve();
    const svc = getObsidianService();
    const paged = vi.spyOn(svc, 'pageJsonLogic');
    const onePage = await pageOf({ in: ['odd', { var: 'content' }] });
    expect(onePage.page.totalCount).toBe(60);
    const single = { '<': [{ substr: [{ var: 'path' }, 6, 3] }, '050'] };
    const fits = await pageOf(single);
    expect(fits.page.totalCount).toBe(50);
    expect(fits.page.nextCursor).toBeUndefined();
    expect(paged.mock.calls.map((call) => call.slice(2))).toEqual([
      [undefined, 50],
      [undefined, 50],
    ]);
    expect((await paged.mock.results[0]?.value)?.walk).toEqual(expect.any(String));
    expect(await paged.mock.results[1]?.value).not.toHaveProperty('walk');
  });

  it('stores no walk for a fresh evaluation at a cursor whose page is the last', async () => {
    serve();
    const paged = vi.spyOn(getObsidianService(), 'pageJsonLogic');
    const first = await pageOf(tree);
    const { limit } = decodeCursor(first.page.nextCursor!) as { limit: number };
    // The last page's position, naming no walk: evaluated fresh, it leaves no later page to serve.
    const lastPage = Buffer.from(JSON.stringify({ offset: 100, limit })).toString('base64url');
    const last = await pageOf(tree, lastPage);
    expect(last.files).toEqual(WORK.slice(100));
    expect(last.page.nextCursor).toBeUndefined();
    expect((await paged.mock.results[0]?.value)?.walk).toEqual(expect.any(String));
    expect(await paged.mock.results[1]?.value).not.toHaveProperty('walk');
    paged.mockRestore();
  });

  it('stores nothing when the cancellation lands after the evaluation answers', async () => {
    const controller = new AbortController();
    const { signal } = controller;
    // The search closes its evaluation's worker once the worker has answered; cancel right then.
    const terminate = Worker.prototype.terminate;
    const terminated = vi.spyOn(Worker.prototype, 'terminate').mockImplementation(function (
      this: Worker,
    ) {
      controller.abort();
      return terminate.call(this);
    });
    const vault = serve();
    const { result } = await obsidianSearchNotes.handler(
      obsidianSearchNotes.input.parse({ mode: 'jsonlogic', logic: tree }),
      createMockContext({ signal, errors: obsidianSearchNotes.errors }),
    );
    terminated.mockRestore();
    expect(signal.aborted).toBe(true);
    expect(result.hits.map((hit) => hit.filename)).toEqual(WORK.slice(0, 50));
    expect(vault.bodies).toHaveLength(1);
    expect(decodeCursor(result.nextCursor!)).toEqual({ offset: 50, limit: 50 });
    // No walk was stored, so the next page evaluates the tree again.
    const second = await pageOf(tree, result.nextCursor);
    expect(second.files).toEqual(WORK.slice(50, 100));
    expect(vault.bodies).toHaveLength(2);
  });
});

/**
 * A scoped text walk searches once, on its first page — one candidate
 * `/search/` and one read per candidate body — and serves the pages after it
 * from the hits that page stored, for the same `query`, `contextLength`, and
 * `maxMatchesPerHit` only. Issue #177.
 */
describe('obsidian_search_notes / scoped text paged walks', () => {
  const pad = (i: number) => String(i).padStart(3, '0');
  const WORK = Array.from({ length: 120 }, (_, i) => `Work/n${pad(i)}.md`);
  /** Every readable body holds `x` three times and is the same length, so the hits keep vault order. */
  const VAULT: VaultNote[] = [
    ...WORK.map((path, i) => ({
      path,
      content: `x one x two x three ${i % 2 === 1 ? 'odd' : 'eve'}`,
    })),
    ...Array.from({ length: 30 }, (_, i) => ({ path: `Private/p${pad(i)}.md`, content: 'x odd' })),
  ];
  const READS = WORK.map((p) => `GET /vault/${p}`);
  const SCOPES = [
    ['OBSIDIAN_READ_PATHS', { readPaths: ['work'] }],
    ['OBSIDIAN_DENY_PATHS alone', { denyPaths: ['private'] }],
  ] as Array<[string, Partial<ServerConfig>]>;
  const X = { query: 'x', maxMatchesPerHit: 2 };

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  type Page = {
    hits: Array<{
      filename: string;
      matches: unknown[];
      totalMatches?: number;
      truncated?: boolean;
    }>;
    totalCount: number;
    nextCursor?: string;
  };

  /** One successful text page through the production envelope: both surfaces. */
  async function textPage(input: Record<string, unknown>, cursor?: string) {
    const res = await runToolContract(obsidianSearchNotes, {
      mode: 'text',
      ...input,
      ...(cursor ? { cursor } : {}),
    });
    expect(res.isError).toBeFalsy();
    const page = (res.structuredContent as { result: Page }).result;
    const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    return { page, files: page.hits.map((h) => h.filename), text };
  }

  /** The same position as `cursor`, naming no walk: the page a fresh search answers. */
  const freshCursor = (cursor: string) => {
    const { offset, limit } = decodeCursor(cursor) as { offset: number; limit: number };
    return Buffer.from(JSON.stringify({ offset, limit })).toString('base64url');
  };

  it.each(SCOPES)(
    'searches a three-page walk once under %s and serves the later pages from its stored hits',
    async (_label, config) => {
      const vault = serveVault(VAULT, config);
      const first = await textPage(X);
      expect(vault.requests).toEqual(['POST /search/', ...READS]);
      // The stored hits are the first page's snapshot: a later edit does not reach them.
      vault.remove('Work/n060.md');
      const second = await textPage(X, first.page.nextCursor);
      const third = await textPage(X, second.page.nextCursor);
      expect(vault.requests).toEqual(['POST /search/', ...READS]);
      expect([...first.files, ...second.files, ...third.files]).toEqual(WORK);
      expect([first, second, third].map((p) => p.page.totalCount)).toEqual([120, 120, 120]);
      expect(third.page.nextCursor).toBeUndefined();
      expect(second.page.hits[0]).toMatchObject({ truncated: true, totalMatches: 3 });
      expect(second.page.hits[0]?.matches).toHaveLength(2);
      expect(second.text).toContain(
        '**Search (text) — 50 on this page · 120 total · limit=50 · more available**',
      );
      expect(second.text).toContain(`_Next page cursor: \`${second.page.nextCursor}\`_`);
      expect(second.text).toContain('### Work/n060.md — truncated, showing first 2 of 3 locations');
      expect(`${JSON.stringify(third.page)}${third.text}`).not.toMatch(/private/i);
    },
  );

  it('serves pages equal to the pages a fresh search answers, on both surfaces', async () => {
    const vault = serveVault(VAULT, { readPaths: ['work'] });
    const first = await textPage(X);
    const stored = [await textPage(X, first.page.nextCursor)];
    stored.push(await textPage(X, stored[0]?.page.nextCursor));
    expect(vault.requests).toHaveLength(1 + WORK.length);
    const cursors = [first.page.nextCursor, stored[0]?.page.nextCursor] as string[];
    for (const [i, cursor] of cursors.entries()) {
      const fresh = await textPage(X, freshCursor(cursor));
      const served = stored[i]!;
      const withoutCursor = (p: Page) => ({ ...p, nextCursor: p.nextCursor !== undefined });
      expect(withoutCursor(served.page)).toEqual(withoutCursor(fresh.page));
      for (const page of [served.page, fresh.page]) {
        if (page.nextCursor) {
          expect(decodeCursor(page.nextCursor)).toEqual({
            offset: 50 * (i + 2),
            limit: 50,
            walk: expect.any(String),
          });
        }
      }
      const unCursored = (text: string, p: Page) =>
        p.nextCursor ? text.replaceAll(p.nextCursor, '<cursor>') : text;
      expect(unCursored(served.text, served.page)).toBe(unCursored(fresh.text, fresh.page));
    }
    // Each fresh page searched again: a candidate search and every body.
    expect(vault.requests).toHaveLength(3 * (1 + WORK.length));
  });

  /**
   * A cursor from walk A sent with inputs B (A+B) searches B fresh and stores
   * B's hits under a walk of B's own: B's next cursor (B alone) is served from
   * B's hits, and A's cursor with A's inputs still from A's.
   */
  /** The match locations of an even-numbered note, `x one x two x three eve`, for each input. */
  const BODY = 'x one x two x three eve';
  const at = (start: number, end: number, context = BODY, from = 0) => ({
    context,
    match: { start, end, contextStart: start - from, contextEnd: end - from },
  });
  const X_MATCHES = { matches: [at(0, 1), at(6, 7)], totalMatches: 3, truncated: true };

  it.each([
    ['a changed query', { query: 'three' }, { matches: [at(14, 19)] }],
    [
      'a changed contextLength',
      { contextLength: 5 },
      {
        matches: [at(0, 1, 'x one '), at(6, 7, ' one x two ', 1)],
        totalMatches: 3,
        truncated: true,
      },
    ],
    [
      'a changed maxMatchesPerHit',
      { maxMatchesPerHit: 1 },
      { matches: [at(0, 1)], totalMatches: 3, truncated: true },
    ],
  ] as Array<[string, Record<string, unknown>, Record<string, unknown>]>)(
    'searches fresh under a walk of its own for a cursor sent with %s',
    async (_label, change, bMatches) => {
      const vault = serveVault(VAULT, { readPaths: ['work'] });
      const B = { ...X, ...change };
      const a = await textPage(X);
      const aWalk = (decodeCursor(a.page.nextCursor!) as { walk: string }).walk;
      const ab = await textPage(B, a.page.nextCursor);
      expect(vault.requests).toHaveLength(2 * (1 + WORK.length));
      const bWalk = (decodeCursor(ab.page.nextCursor!) as { walk: string }).walk;
      expect(bWalk).not.toBe(aWalk);
      const bAlone = await textPage(B, ab.page.nextCursor);
      const aAgain = await textPage(X, a.page.nextCursor);
      expect(vault.requests).toHaveLength(2 * (1 + WORK.length));
      // Each page is shaped by its own inputs, never by the other walk's.
      expect(ab.files).toEqual(WORK.slice(50, 100));
      expect(ab.page.hits[0]).toEqual({ filename: 'Work/n050.md', ...bMatches });
      expect(bAlone.files).toEqual(WORK.slice(100));
      expect(bAlone.page.hits[0]).toEqual({ filename: 'Work/n100.md', ...bMatches });
      expect(aAgain.files).toEqual(WORK.slice(50, 100));
      expect(aAgain.page.hits[0]).toEqual({ filename: 'Work/n050.md', ...X_MATCHES });
    },
  );

  it("searches fresh for a JSONLogic walk's cursor, and evaluates fresh for a text walk's", async () => {
    const vault = serveVault(VAULT, { readPaths: ['work'] });
    const tree = { in: ['x', { var: 'content' }] };
    const logic = await jsonLogicCall(tree);
    const logicCursor = (logic.structured.result as Page).nextCursor!;
    const requests = vault.requests.length;
    const text = await textPage(X, logicCursor);
    expect(vault.requests.slice(requests)).toEqual(['POST /search/', ...READS]);
    expect(text.files).toEqual(WORK.slice(50, 100));
    expect(vault.bodies).toHaveLength(2);
    const back = await jsonLogicCall(tree, text.page.nextCursor);
    expect(back.res.isError).toBeFalsy();
    expect((back.structured.result as Page).hits.map((h) => h.filename)).toEqual(WORK.slice(100));
    expect(vault.bodies).toHaveLength(3);
  });

  it('applies its own pathPrefix to the stored hits on every page', async () => {
    const vault = serveVault(VAULT, { readPaths: ['work'] });
    const first = await textPage({ ...X, pathPrefix: 'Work/n0' });
    expect(first.page.totalCount).toBe(100);
    const requests = vault.requests.length;
    const second = await textPage({ ...X, pathPrefix: 'Work/n0' }, first.page.nextCursor);
    expect(second.files).toEqual(WORK.slice(50, 100));
    const other = await textPage({ ...X, pathPrefix: 'Work/n1' }, first.page.nextCursor);
    expect(other.page).toEqual({ mode: 'text', hits: [], totalCount: 20, limit: 50 });
    expect(vault.requests).toHaveLength(requests);
  });

  it('searches again once a stored walk sits unread past its lifetime, or for an unknown walk', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.parse('2026-11-10T00:00:00Z');
    vi.setSystemTime(start);
    const vault = serveVault(VAULT, { readPaths: ['work'] });
    const once = 1 + WORK.length;
    const first = await textPage(X);
    // Each read restarts the five-minute lifetime.
    vi.setSystemTime(start + 299_000);
    const second = await textPage(X, first.page.nextCursor);
    vi.setSystemTime(start + 598_000);
    expect((await textPage(X, second.page.nextCursor)).files).toEqual(WORK.slice(100));
    expect(vault.requests).toHaveLength(once);
    vi.setSystemTime(start + 899_000);
    const again = await textPage(X, first.page.nextCursor);
    expect(again.files).toEqual(WORK.slice(50, 100));
    expect(vault.requests).toHaveLength(2 * once);
    const position = decodeCursor(first.page.nextCursor!) as Record<string, unknown>;
    const unknown = Buffer.from(JSON.stringify({ ...position, walk: 'not-a-walk' })).toString(
      'base64url',
    );
    expect((await textPage(X, unknown)).files).toEqual(WORK.slice(50, 100));
    expect(vault.requests).toHaveLength(3 * once);
  });

  it('stores no walk for a search, or a pathPrefix, that fits one page', async () => {
    serveVault(VAULT, { readPaths: ['work'] });
    const paged = vi.spyOn(getObsidianService(), 'pageText');
    const fits = await textPage({ query: 'n00' });
    expect(fits.page.totalCount).toBe(10);
    const narrowed = await textPage({ ...X, pathPrefix: 'Work/n00' });
    expect(narrowed.page.totalCount).toBe(10);
    const runs = await textPage(X);
    expect(fits.page.nextCursor).toBeUndefined();
    expect(narrowed.page.nextCursor).toBeUndefined();
    expect(paged.mock.calls.map((call) => call.slice(2))).toEqual([
      [undefined, 50],
      [undefined, 50],
      [undefined, 50],
    ]);
    expect(await paged.mock.results[0]?.value).not.toHaveProperty('walk');
    expect(await paged.mock.results[1]?.value).not.toHaveProperty('walk');
    expect((await paged.mock.results[2]?.value)?.walk).toEqual(expect.any(String));
    expect(decodeCursor(runs.page.nextCursor!)).toMatchObject({ walk: expect.any(String) });
  });

  it('stores no walk for a fresh search at a cursor whose page is the last', async () => {
    const vault = serveVault(VAULT, { readPaths: ['work'] });
    const paged = vi.spyOn(getObsidianService(), 'pageText');
    const first = await textPage(X);
    const second = await textPage(X, first.page.nextCursor);
    // The last page's position, naming no walk: searched fresh, it leaves no later page to serve.
    const last = await textPage(X, freshCursor(second.page.nextCursor!));
    expect(last.files).toEqual(WORK.slice(100));
    expect(last.page.nextCursor).toBeUndefined();
    expect(vault.requests).toHaveLength(2 * (1 + WORK.length));
    expect((await paged.mock.results[1]?.value)?.walk).toEqual(expect.any(String));
    expect(await paged.mock.results[2]?.value).not.toHaveProperty('walk');
  });

  it('keeps no walk whose stored hits pass the store, and searches its later pages again', async () => {
    // 51 windows of about 700,000 characters each: about 35.7 million, past the 32 MiB store.
    const big = Array.from({ length: 51 }, (_, i) => ({
      path: `Work/big${pad(i)}.md`,
      content: `${'a'.repeat(350_000)} needle ${'a'.repeat(350_000)}`,
    }));
    const vault = serveVault(big, { readPaths: ['work'] });
    const input = { query: 'needle', contextLength: 700_000 };
    const first = await textPage(input);
    expect(first.page.totalCount).toBe(51);
    expect(decodeCursor(first.page.nextCursor!)).toEqual({ offset: 50, limit: 50 });
    const second = await textPage(input, first.page.nextCursor);
    expect(second.files).toEqual(['Work/big050.md']);
    expect(second.page.hits[0]?.matches).toHaveLength(1);
    expect(vault.requests).toHaveLength(2 * (1 + big.length));
  });

  it('stores nothing for a cancelled first page, and fails no other caller', async () => {
    const controller = new AbortController();
    // Cancelled once 60 bodies have been requested, while both searches are reading.
    const vault = serveVault(VAULT, { readPaths: ['work'] }, (v) => async (url, init) => {
      const res = await v.fetchImpl(url, init);
      if (v.requests.filter((r) => r.startsWith('GET')).length >= 60) controller.abort();
      return res;
    });
    const call = (signal?: AbortSignal) =>
      obsidianSearchNotes.handler(
        obsidianSearchNotes.input.parse({ mode: 'text', ...X }),
        createMockContext({ errors: obsidianSearchNotes.errors, ...(signal ? { signal } : {}) }),
      );
    const [cancelled, other] = await Promise.allSettled([call(controller.signal), call()]);
    expect(cancelled.status).toBe('rejected');
    expect((cancelled as PromiseRejectedResult).reason).toBe(controller.signal.reason);
    if (other.status !== 'fulfilled') throw other.reason;
    expect(other.value.result.totalCount).toBe(120);
    expect(other.value.result.hits.map((h) => h.filename)).toEqual(WORK.slice(0, 50));
    const requests = vault.requests.length;
    const second = await textPage(X, other.value.result.nextCursor);
    expect(second.files).toEqual(WORK.slice(50, 100));
    expect(vault.requests).toHaveLength(requests);
  });

  it('stores nothing when the cancellation lands after the search answers', async () => {
    const controller = new AbortController();
    const { signal } = controller;
    // The search builds its hits once every body has been matched; cancel right then.
    const hits = SimpleSearch.prototype.hits;
    vi.spyOn(SimpleSearch.prototype, 'hits').mockImplementation(function (this: SimpleSearch) {
      controller.abort();
      return hits.call(this);
    });
    const vault = serveVault(VAULT, { readPaths: ['work'] });
    const { result } = await obsidianSearchNotes.handler(
      obsidianSearchNotes.input.parse({ mode: 'text', ...X }),
      createMockContext({ signal, errors: obsidianSearchNotes.errors }),
    );
    vi.mocked(SimpleSearch.prototype.hits).mockRestore();
    expect(signal.aborted).toBe(true);
    expect(result.hits.map((hit) => hit.filename)).toEqual(WORK.slice(0, 50));
    expect(decodeCursor(result.nextCursor!)).toEqual({ offset: 50, limit: 50 });
    // No walk was stored, so the next page searches again.
    const second = await textPage(X, result.nextCursor);
    expect(second.files).toEqual(WORK.slice(50, 100));
    expect(vault.requests).toHaveLength(2 * (1 + WORK.length));
  });

  it('sends an unscoped search upstream for every page, its cursor a plain position', async () => {
    const simple: string[] = [];
    const hits = WORK.map((filename) => ({
      filename,
      score: 0,
      matches: [{ context: 'x', match: { start: 0, end: 1 } }],
    }));
    setObsidianService(
      new ObsidianService(makeTestConfig({ writePaths: ['work'] }), async (url, init) => {
        simple.push(`${init.method} ${new URL(url).pathname}`);
        return mockResponse(JSON.stringify(hits), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
    const first = await textPage(X);
    const second = await textPage(X, first.page.nextCursor);
    expect(second.files).toEqual(WORK.slice(50, 100));
    expect(simple).toEqual(['POST /search/simple/', 'POST /search/simple/']);
    expect(decodeCursor(first.page.nextCursor!)).toEqual({ offset: 50, limit: 50 });
  });
});

describe('obsidian_search_notes / scoped jsonlogic failures the server raises', () => {
  afterEach(() => {
    setObsidianService(undefined);
  });

  it('fails on a readable note too deep to evaluate with note_too_deep, then answers once it is gone', async () => {
    const deep = deepNoteFetch('Work/deep.md', 100_000);
    const vault = jsonLogicVault([{ path: 'Work/a.md' }]);
    let deepNotePresent = true;
    setObsidianService(
      new ObsidianService(makeTestConfig({ readPaths: ['work'] }), (url, init) =>
        deepNotePresent ? deep(url, init) : vault.fetchImpl(url, init),
      ),
    );
    const declared = obsidianSearchNotes.errors!.find((e) => e.reason === 'note_too_deep')!;
    const error = await contractErrorOf(obsidianSearchNotes, {
      mode: 'jsonlogic',
      logic: { var: 'path' },
    });
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.SerializationError,
      message:
        'The readable note "Work/deep.md" holds data nested 100,001 levels deep, too deep for the server to hand to its evaluator.',
      data: {
        reason: 'note_too_deep',
        path: 'Work/deep.md',
        recovery: { hint: declared.recovery },
      },
    });
    deepNotePresent = false;
    const { res, structured } = await jsonLogicCall({ var: 'path' });
    expect(res.isError).toBeFalsy();
    expect(structured.result).toEqual({
      mode: 'jsonlogic',
      hits: [{ filename: 'Work/a.md', result: 'Work/a.md' }],
      totalCount: 1,
      limit: 50,
    });
  });

  it('fails a tree nested past the depth bound with the declared logic_too_costly', async () => {
    const vault = serveVault([{ path: 'Work/a.md' }], { readPaths: ['work'] });
    let deep: Record<string, unknown> = { var: 'path' };
    for (let level = 0; level < 50_000; level++) deep = { '!!': [deep] };
    const declared = obsidianSearchNotes.errors!.find((e) => e.reason === 'logic_too_costly')!;
    const error = await contractErrorOf(obsidianSearchNotes, { mode: 'jsonlogic', logic: deep });
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: 'The JSONLogic tree nests deeper than 1,000 levels.',
      data: { reason: 'logic_too_costly', recovery: { hint: declared.recovery } },
    });
    expect(vault.bodies).toEqual([]);
  });

  it('names the link fields and the scoped walk in its parameter descriptions', () => {
    const shape = obsidianSearchNotes.input.shape;
    expect(shape.mode.description).toContain(
      '`links`, `backlinks`, and `unresolvedLinks` (on plugin versions that provide them; not under OBSIDIAN_READ_PATHS or OBSIDIAN_DENY_PATHS, where a tree that reads them is rejected)',
    );
    expect(shape.cursor.description).toContain(
      'Under OBSIDIAN_READ_PATHS or OBSIDIAN_DENY_PATHS, later `text` and `jsonlogic` pages come from the hit list the first page computed.',
    );
  });
});

/**
 * The Local REST API's `glob` / `regexp` operators take `[PATTERN, VALUE]`
 * (`docs/openapi.yaml`, the vendored upstream spec). Guidance that shows the
 * reverse order produces a clean, successful, empty result — there is no error
 * for the caller to react to, so a wrong hint is worse than no hint. These pin
 * the two in-code surfaces that document the order.
 */
describe('obsidian_search_notes / jsonlogic operator-order guidance', () => {
  const logicRequiredRecovery = obsidianSearchNotes.errors!.find(
    (e) => e.reason === 'logic_required',
  )!.recovery;

  it('gives the logic_required recovery hint a working [PATTERN, VALUE] example', () => {
    // A `{"var": ...}` in the first slot is the inverted order the upstream
    // silently evaluates to zero hits.
    expect(logicRequiredRecovery).not.toMatch(/\{\s*"glob"\s*:\s*\[\s*\{\s*"var"/);
    expect(logicRequiredRecovery).toMatch(/"glob"\s*:\s*\[\s*"/);
    expect(logicRequiredRecovery).toMatch(/\{\s*"var"\s*:\s*"path"\s*\}\s*\]/);
  });

  it.each([
    ['omnisearch-unreachable', buildSearchNotesTool({ omnisearch: 'unreachable' })],
    ['omnisearch-withheld', buildSearchNotesTool({ omnisearch: 'withheld' })],
    ['omnisearch-offered', buildSearchNotesTool({ omnisearch: 'offered' })],
  ])('states the [PATTERN, VALUE] order in the %s mode description', (_label, built) => {
    const modeDescription = built.input.shape.mode.description ?? '';
    expect(modeDescription).toContain('glob');
    expect(modeDescription).toContain('regexp');
    expect(modeDescription).toMatch(/\[PATTERN, VALUE\]/);
  });

  it('points the `logic` field to obsidian_get_note for the links of one note', () => {
    const logicDescription = obsidianSearchNotes.input.shape.logic.description ?? '';
    expect(logicDescription).toContain(
      'For the links into and out of one note, call `obsidian_get_note` with `format: "full"` and `includeLinks: true`',
    );
    expect(logicDescription).not.toContain('"regexp"');
    expect(logicDescription).not.toContain('Target Note');
  });

  it('says on the `logic` field how a note with unparseable frontmatter is searched', () => {
    expect(obsidianSearchNotes.input.shape.logic.description).toContain(
      "A note whose frontmatter isn't valid YAML is searched as if it had no properties.",
    );
  });

  /**
   * The printed recipe, run as the regex a caller would send, against links as
   * notes write them. `\|` is the only way to alias a link inside a table
   * cell; `\#` is no escape, so `[[Target Note\#H]]` links to `Target Note\`.
   */
  describe('the backlink recipe', () => {
    const [pattern, value] = (JSON.parse(backlinkRecipe()) as { regexp: [string, unknown] }).regexp;
    const backlink = new RegExp(pattern);

    it('tests the note body, pattern first', () => {
      expect(pattern).toBe('\\[\\[([^[\\]|#\\n]*/)?Target Note(\\.md)?(\\\\?\\||#|\\]\\])');
      expect(value).toEqual({ var: 'content' });
    });

    it.each([
      '[[Target Note]]',
      '[[Target Note|alias]]',
      '[[Target Note#Heading]]',
      '![[Target Note]]',
      '![[Target Note#^b]]',
      '![[Target Note\\|embed]]',
      '[[Sub/Target Note]]',
      '[[Deep/Er/Target Note]]',
      '[[../Sub/Target Note]]',
      '[[/Target Note]]',
      '[[Target Note.md]]',
      '[[Sub/Target Note.md#H|x]]',
      '| [[Sub/Target Note\\|a]] |',
      '[[ open [[Target Note]]',
      '[[ open\n\n[[Sub/Target Note]]',
    ])('matches %j', (body) => {
      expect(backlink.test(`See ${body}.`)).toBe(true);
    });

    it.each([
      '[[Target Note Extended]]',
      '[[Target Notes]]',
      '[[My Target Note]]',
      '[[Sub/My Target Note]]',
      '[[Other#Target Note]]',
      '[[Other#Sub/Target Note]]',
      '[[Other|Target Note]]',
      '[[Other|Sub/Target Note]]',
      '[[Target Note/Inner]]',
      '[[Target Note\\#H]]',
      '[[Target Note.mdx]]',
      '[[ open\n\ndocs/Target Note]]',
      '[[Other]] docs/Target Note]]',
      '[t](Sub/Target%20Note.md)',
      '[[target note]]',
      'Target Note',
    ])('leaves out %j', (body) => {
      expect(backlink.test(`See ${body}.`)).toBe(false);
    });

    it.each([
      ['unclosed links', '[[a '],
      ['bare openers', '['],
      ['folders that never end', '[[a/'],
      ['repeated names in one link', 'Target Note/'],
    ])('scans %s in linear time', async (_label, unit) => {
      await expectLinearCost(
        (size) => `[[${unit.repeat(Math.ceil(size / unit.length))}`,
        (body) => backlink.test(body),
      );
    });

    it('comes with what it misses and how to write the name', () => {
      const { recovery } = obsidianSearchNotes.errors!.find(
        (e) => e.reason === 'link_fields_unavailable',
      )!;
      expect(recovery).toContain('in any folder');
      expect(recovery).toMatch(/case-sensitive/);
      expect(recovery).toMatch(/Markdown links/);
      expect(recovery).toMatch(/escape regex characters/i);
      expect(recovery).toContain(
        '`obsidian_get_note` with `format: "full"` and `includeLinks: true`',
      );
      // The escape it shows, read from the JSON it is written in, matches that name alone.
      const escaped = /`(C[^`]*)`, written/.exec(recovery)?.[1];
      const name = JSON.parse(`"${escaped}"`) as string;
      const link = new RegExp(pattern.replace('Target Note', name));
      expect(link.test('[[Sub/C++]]')).toBe(true);
      expect(link.test('[[CC]]')).toBe(false);
    });
  });

  it('does not claim backlinks lack an upstream source', () => {
    const logicDescription = obsidianSearchNotes.input.shape.logic.description ?? '';
    expect(logicDescription).not.toContain('upstream endpoint');
  });
});

describe('obsidian_search_notes / logic_invalid', () => {
  const declaredRecovery = obsidianSearchNotes.errors!.find(
    (e) => e.reason === 'logic_invalid',
  )?.recovery;

  it('maps an upstream 400 on the jsonlogic route to reason logic_invalid', async () => {
    harness
      .current()
      .pool.intercept({ path: '/search/', method: 'POST' })
      .reply(
        400,
        { errorCode: 40000, message: 'Invalid JsonLogic query supplied.' },
        { headers: { 'content-type': 'application/json' } },
      );

    expect(
      await contractErrorOf(obsidianSearchNotes, { mode: 'jsonlogic', logic: { bogus: [1, 2] } }),
    ).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'logic_invalid', recovery: { hint: declaredRecovery } },
    });
  });

  it('leaves a 400 on the text-search route out of the logic_invalid branch', async () => {
    harness
      .current()
      .pool.intercept({
        path: (p) => (p as string).startsWith('/search/simple/'),
        method: 'POST',
      })
      .reply(
        400,
        { errorCode: 40000, message: 'Bad simple-search request.' },
        { headers: { 'content-type': 'application/json' } },
      );

    const err = await captureError(() =>
      obsidianSearchNotes.handler(
        obsidianSearchNotes.input.parse({ mode: 'text', query: 'x' }),
        createMockContext({ errors: obsidianSearchNotes.errors }),
      ),
    );
    expect(err?.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err?.data).toBeDefined();
    expect(Object.hasOwn(err!.data!, 'reason')).toBe(false);
  });
});

/**
 * Upstream reports `start`/`end` against the subject it matched, never against
 * the `context` window it ships alongside. Two subjects exist: the note body
 * (window = `body.slice(max(0, start - contextLength), min(len, end + contextLength))`)
 * and, for a filename match, the note's basename returned whole. The derived
 * `contextStart`/`contextEnd` pair must land on the matched text in both.
 */
describe('obsidian_search_notes / context-relative match offsets', () => {
  const textSearch = (reply: unknown, contextLength: number, query = 'TERM') => {
    harness
      .current()
      .pool.intercept({
        path: (p) => (p as string).startsWith('/search/simple/'),
        method: 'POST',
      })
      .reply(200, reply, { headers: { 'content-type': 'application/json' } });
    return obsidianSearchNotes.handler(
      obsidianSearchNotes.input.parse({ mode: 'text', query, contextLength }),
      createMockContext({ errors: obsidianSearchNotes.errors }),
    );
  };

  it.each([
    {
      label: 'interior body match (window full on both sides)',
      contextLength: 10,
      filename: 'Notes/Deep.md',
      context: `${'A'.repeat(10)}TERM${'B'.repeat(10)}`,
      match: { start: 500, end: 504 },
      contextStart: 10,
    },
    {
      label: 'body match near the start of the note (left side clipped)',
      contextLength: 10,
      filename: 'Notes/Deep.md',
      context: `AAATERM${'B'.repeat(10)}`,
      match: { start: 3, end: 7 },
      contextStart: 3,
    },
    {
      label: 'body match near the end of the note (right side clipped)',
      contextLength: 10,
      filename: 'Notes/Deep.md',
      context: `${'A'.repeat(10)}TERMBB`,
      match: { start: 900, end: 904 },
      contextStart: 10,
    },
    {
      /**
       * The case `Math.min(start, contextLength)` gets wrong: the whole
       * basename is the window, so the span sits at `start` even when `start`
       * runs past `contextLength`.
       */
      label: 'filename match with start beyond contextLength',
      contextLength: 3,
      filename: 'Notes/Agent TERM Library.md',
      context: 'Agent TERM Library',
      match: { start: 6, end: 10 },
      contextStart: 6,
    },
  ])('$label', async ({ contextLength, filename, context, match, contextStart }) => {
    const out = await textSearch([{ filename, matches: [{ context, match }] }], contextLength);
    if (out.result.mode !== 'text') throw new Error('expected text branch');

    const hit = out.result.hits[0];
    expect(hit).toBeDefined();
    const m = hit!.matches[0];
    expect(m).toBeDefined();

    // The subject-relative pair is passed through untouched.
    expect(m!.match.start).toBe(match.start);
    expect(m!.match.end).toBe(match.end);
    // The derived pair indexes `context` and lands exactly on the matched text.
    expect(m!.match.contextStart).toBe(contextStart);
    expect(m!.match.contextEnd).toBe(contextStart + (match.end - match.start));
    expect(m!.context.slice(m!.match.contextStart, m!.match.contextEnd)).toBe('TERM');
  });

  it('resolves both subjects independently when one hit mixes filename and body matches', async () => {
    const out = await textSearch(
      [
        {
          filename: 'Notes/Agent TERM Library.md',
          matches: [
            { context: 'Agent TERM Library', match: { start: 6, end: 10 } },
            { context: `${'A'.repeat(5)}TERM${'B'.repeat(5)}`, match: { start: 812, end: 816 } },
          ],
        },
      ],
      5,
    );
    if (out.result.mode !== 'text') throw new Error('expected text branch');
    const matches = out.result.hits[0]?.matches ?? [];
    expect(matches).toHaveLength(2);
    expect(matches[0]!.match.contextStart).toBe(6);
    expect(matches[1]!.match.contextStart).toBe(5);
    for (const m of matches) {
      expect(m.context.slice(m.match.contextStart, m.match.contextEnd)).toBe('TERM');
    }
  });

  /**
   * `context === basename` alone does not identify a filename match. A body
   * window whose left edge is trimmed can coincide with the basename — a note
   * that quotes its own name, matched so the window lands on that quote — and
   * the filename reading then slices the wrong text. Both fixtures below are
   * body matches that the coincidence test alone reads as filename matches.
   */
  it.each([
    {
      /** Filename reading runs past the end of `context`, slicing to ''. */
      label: 'body window equal to the basename, span past the end of context',
      query: 'cer',
      contextLength: 3,
      filename: 'Groceries.md',
      // body 'Buy stuff\nGroceries' (len 19); 'cer' at 13; window = body.slice(10, 19).
      context: 'Groceries',
      match: { start: 13, end: 16 },
      contextStart: 3,
    },
    {
      /** Filename reading stays in range and slices plausible-but-wrong text. */
      label: 'body window equal to the basename, span still inside context',
      query: 'rt',
      contextLength: 3,
      filename: 'Quarterly Notes.md',
      // body 'HDR: Quarterly Notes' (len 20); 'rt' at 8; window = body.slice(5, 20).
      context: 'Quarterly Notes',
      match: { start: 8, end: 10 },
      contextStart: 3,
    },
  ])('$label', async ({ query, contextLength, filename, context, match, contextStart }) => {
    const out = await textSearch(
      [{ filename, matches: [{ context, match }] }],
      contextLength,
      query,
    );
    if (out.result.mode !== 'text') throw new Error('expected text branch');
    const m = out.result.hits[0]?.matches[0];
    expect(m).toBeDefined();
    expect(m!.match.contextStart).toBe(contextStart);
    expect(m!.context.slice(m!.match.contextStart, m!.match.contextEnd)).toBe(query);
  });

  it('describes start/end against the matched subject, not the context window', () => {
    const matchShape = (
      obsidianSearchNotes.output.shape.result.options[0] as unknown as {
        shape: {
          hits: {
            element: {
              shape: {
                matches: {
                  element: {
                    shape: {
                      match: {
                        description?: string;
                        shape: Record<string, { description?: string }>;
                      };
                    };
                  };
                };
              };
            };
          };
        };
      }
    ).shape.hits.element.shape.matches.element.shape.match;

    // The three strings that previously all claimed a context-window origin.
    expect(matchShape.description).not.toMatch(/within the context window/i);
    for (const key of ['start', 'end'] as const) {
      expect(matchShape.shape[key]!.description).not.toMatch(/in the surrounding context/i);
      expect(matchShape.shape[key]!.description).toMatch(/within the (same )?subject/i);
    }
    expect(matchShape.shape.contextStart!.description).toMatch(/within `context`/);
    expect(matchShape.shape.contextEnd!.description).toMatch(/within `context`/);
  });
});

/**
 * `format()` splices upstream-authored text (note excerpts, Omnisearch
 * excerpts, JSONLogic result payloads) into markdown the model reads as the
 * tool's own output. A heading, fence, or list marker inside that text must
 * not be able to end the quoted region and have the remainder reparsed as
 * document structure. The excerpt is rendered whole either way — clipping it
 * would reintroduce the content[]/structuredContent divergence fixed in #97.
 */
describe('obsidian_search_notes / format() cannot be broken out of by upstream text', () => {
  const HOSTILE = [
    '## Not a real heading',
    '```js',
    "console.log('escaped the block')",
    '```',
    '- not a real bullet',
    '> not a real quote',
  ].join('\n');

  it('renders a text-mode context containing headings and fences verbatim and contained', () => {
    const text = (
      obsidianSearchNotes.format!({
        result: {
          mode: 'text',
          hits: [
            {
              filename: 'A.md',
              matches: [
                {
                  context: HOSTILE,
                  match: { start: 469, end: 474, contextStart: 100, contextEnd: 105 },
                },
              ],
            },
          ],
          totalCount: 1,
          limit: 50,
        },
      })[0] as { text: string }
    ).text;

    // Whole excerpt survives (no clipping, no lossy escaping).
    expect(text).toContain(HOSTILE);
    // …and is wrapped in a fence longer than the longest run inside it, so the
    // payload's own ``` cannot terminate the block.
    const fences = text.match(/^`{4,}/gm) ?? [];
    expect(fences.length).toBeGreaterThanOrEqual(2);
    // Both offset origins are legible to the reader.
    expect(text).toContain('match at context[100–105] · subject[469–474]');
  });

  it('renders an omnisearch excerpt containing markdown verbatim and contained', () => {
    const text = (
      omnisearchTool.format!({
        result: {
          mode: 'omnisearch',
          hits: [
            {
              basename: 'A',
              excerpt: HOSTILE,
              filename: 'A.md',
              foundWords: ['heading'],
              matches: [{ match: 'heading', offset: 3 }],
              score: 1,
            },
          ],
          totalCount: 1,
          limit: 50,
          truncated: false,
        },
      })[0] as { text: string }
    ).text;

    expect(text).toContain(HOSTILE);
    expect((text.match(/^`{4,}/gm) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it('sizes the fence without spreading every backtick run into Math.max', () => {
    /**
     * Pins the fold: spreading one argument per backtick run into `Math.max`
     * overflows the call stack once the runs pass ~1M, and `context` is
     * upstream text whose size the caller sets with `contextLength`. The input
     * below is pathological rather than typical — the point is that the sizing
     * has no input-dependent cliff at all.
     */
    const backtickHeavy = '`x'.repeat(1_100_000);
    const text = (
      obsidianSearchNotes.format!({
        result: {
          mode: 'text',
          hits: [
            {
              filename: 'A.md',
              matches: [
                {
                  context: backtickHeavy,
                  match: { start: 0, end: 1, contextStart: 0, contextEnd: 1 },
                },
              ],
            },
          ],
          totalCount: 1,
          limit: 50,
        },
      })[0] as { text: string }
    ).text;
    expect(text).toContain(backtickHeavy);
    // Longest run inside is 1 backtick, so the floor of 3 applies.
    expect(text).toMatch(/^```text$/m);
  });

  it('renders a jsonlogic result whose payload contains a fence without leaking out', () => {
    const payload = { note: '```\nbreak out\n```' };
    const text = (
      obsidianSearchNotes.format!({
        result: {
          mode: 'jsonlogic',
          hits: [{ filename: 'A.md', result: payload }],
          totalCount: 1,
          limit: 50,
        },
      })[0] as { text: string }
    ).text;

    expect(text).toContain('break out');
    // The opening fence must out-run the ``` embedded in the payload.
    expect(text).toMatch(/^`{4,}json$/m);
  });
});

/**
 * The Local REST API serializes every match before responding, its window
 * plus about 150 characters of offsets and framing, so it runs out of string
 * capacity once the matches pass V8's longest string and answers HTTP 500
 * with a V8 `RangeError`. Untyped, that reaches the caller as a bare -32603
 * naming neither the parameter at fault nor the levers that fix it.
 */
describe('obsidian_search_notes / context_length_too_large', () => {
  const declaredRecovery = obsidianSearchNotes.errors!.find(
    (e) => e.reason === 'context_length_too_large',
  )?.recovery;

  const input = { mode: 'text', query: 'the', contextLength: 500 } as const;

  const stubSearch = (status: number, body: unknown) => {
    harness
      .current()
      .pool.intercept({
        path: (p) => (p as string).startsWith('/search/simple/'),
        method: 'POST',
      })
      .reply(status, body, { headers: { 'content-type': 'application/json' } });
  };

  const replyWith = (status: number, body: unknown) => {
    stubSearch(status, body);
    return obsidianSearchNotes.handler(
      obsidianSearchNotes.input.parse(input),
      createMockContext({ errors: obsidianSearchNotes.errors }),
    );
  };

  const RANGE_ERROR = {
    errorCode: 50000,
    message:
      'Error encountered while calling Obsidian `prepareSimpleSearch` API.\nRangeError: Invalid string length',
  };

  it('declares context_length_too_large on the tool contract', () => {
    expect(declaredRecovery).toBeTypeOf('string');
    // Both levers must be named — lowering the window alone does not help a
    // caller whose query is simply too broad.
    expect(declaredRecovery).toMatch(/contextLength/);
    expect(declaredRecovery).toMatch(/narrow|fewer|filter/i);
    // Each match costs about 150 characters beside its window, so a common
    // token can fail at any window; the hint must not promise otherwise.
    expect(declaredRecovery).toMatch(/common token/);
    expect(declaredRecovery).toContain('`contextLength` 1');
    const declared = obsidianSearchNotes.errors!.find(
      (e) => e.reason === 'context_length_too_large',
    );
    expect(declared?.when).toContain('about 150 characters');
    expect(declared?.when).toContain('OBSIDIAN_DENY_PATHS');
  });

  it('maps the upstream RangeError to a typed, recoverable validation error', async () => {
    stubSearch(500, RANGE_ERROR);
    expect(await contractErrorOf(obsidianSearchNotes, input)).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'context_length_too_large',
        contextLength: 500,
        recovery: { hint: declaredRecovery },
      },
    });
  });

  it('does not carry the raw upstream body or envelope on the replacement error', async () => {
    const err = await captureError(() => replyWith(500, RANGE_ERROR));
    expect(err?.data?.reason).toBe('context_length_too_large');
    expect(Object.hasOwn(err!.data!, 'body')).toBe(false);
    expect(Object.hasOwn(err!.data!, 'upstream')).toBe(false);
    // The message must not smuggle the upstream body back in either.
    expect(JSON.stringify(err!.data)).not.toContain('prepareSimpleSearch');
  });

  it('leaves an unrelated upstream 500 on its existing untyped path', async () => {
    const err = await captureError(() =>
      replyWith(500, { errorCode: 50000, message: 'Something else broke.' }),
    );
    expect(err?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err?.data?.reason).toBeUndefined();
  });
});

describe('obsidian_search_notes / #180 caller-sized pages, clamping, and cursor guards', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects a malformed cursor in omnisearch mode before making any upstream request', async () => {
    let requests = 0;
    setObsidianService(
      new ObsidianService(makeTestConfig(), async () => {
        requests++;
        return mockResponse('[]', { status: 200, headers: { 'content-type': 'application/json' } });
      }),
    );

    const err = await contractErrorOf(omnisearchTool, {
      mode: 'omnisearch',
      query: 'deploy',
      cursor: 'not-a-cursor',
    });
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_cursor' },
    });
    expect(requests).toBe(0);
  });

  it('rejects cross-tool cursors (list_notes, list_tags) in all three modes with 0 upstream requests', async () => {
    let requests = 0;
    setObsidianService(
      new ObsidianService(makeTestConfig(), async () => {
        requests++;
        return mockResponse('[]', { status: 200, headers: { 'content-type': 'application/json' } });
      }),
    );

    const listTagsCursor = encodeCursor({ offset: 5, limit: 5, tool: 'list_tags' });
    const listNotesCursor = encodeCursor({
      offset: 5,
      limit: 5,
      tool: 'list_notes',
      root: '',
      depth: 2,
      frames: [{ d: '', dp: 1 }],
    });

    for (const cursor of [listTagsCursor, listNotesCursor]) {
      for (const input of [
        { mode: 'text' as const, query: 'x', cursor },
        { mode: 'jsonlogic' as const, logic: { var: 'path' }, cursor },
        { mode: 'omnisearch' as const, query: 'x', cursor },
      ]) {
        const err = await contractErrorOf(omnisearchTool, input);
        expect(err).toMatchObject({
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason: 'invalid_cursor' },
        });
      }
    }
    expect(requests).toBe(0);
  });

  it('honors limit inheritance, explicit limit overrides (including default 50), exact-multiple final page, and echoes result.limit across text, jsonlogic, and omnisearch', async () => {
    const manyText = Array.from({ length: 10 }, (_, i) => ({
      filename: `n${i}.md`,
      matches: [{ context: 'x', match: { start: 0, end: 1 } }],
    }));
    for (let i = 0; i < 4; i++) {
      harness
        .current()
        .pool.intercept({
          path: (p) => (p as string).startsWith('/search/simple/'),
          method: 'POST',
        })
        .reply(200, manyText);
    }

    // Page 1: limit 4 -> 4 hits, nextCursor set
    const p1 = await runToolContract(obsidianSearchNotes, { mode: 'text', query: 'x', limit: 4 });
    expect(p1.isError).toBeFalsy();
    const r1 = (
      p1.structuredContent as {
        result: {
          hits: Array<{ filename: string }>;
          limit: number;
          nextCursor?: string;
          totalCount: number;
        };
      }
    ).result;
    expect(r1.limit).toBe(4);
    expect(r1.hits.map((h) => h.filename)).toEqual(['n0.md', 'n1.md', 'n2.md', 'n3.md']);
    expect(r1.nextCursor).toEqual(expect.any(String));
    const t1 = p1.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(t1).toContain('limit=4');

    // Page 2: omit limit -> inherits cursor limit 4 -> [n4..n7]
    const p2 = await runToolContract(obsidianSearchNotes, {
      mode: 'text',
      query: 'x',
      cursor: r1.nextCursor,
    });
    const r2 = (p2.structuredContent as { result: typeof r1 }).result;
    expect(r2.limit).toBe(4);
    expect(r2.hits.map((h) => h.filename)).toEqual(['n4.md', 'n5.md', 'n6.md', 'n7.md']);
    expect(r2.nextCursor).toEqual(expect.any(String));

    // Page 3: explicit override limit 2 lands on exact boundary (offset 8 + limit 2 === 10) -> no nextCursor
    const p3 = await runToolContract(obsidianSearchNotes, {
      mode: 'text',
      query: 'x',
      cursor: r2.nextCursor,
      limit: 2,
    });
    const r3 = (p3.structuredContent as { result: typeof r1 }).result;
    expect(r3.limit).toBe(2);
    expect(r3.hits.map((h) => h.filename)).toEqual(['n8.md', 'n9.md']);
    expect(r3.nextCursor).toBeUndefined();

    // Explicit override with default 50 overrides cursor's limit (4) on page 2.
    const pOverride = await runToolContract(obsidianSearchNotes, {
      mode: 'text',
      query: 'x',
      cursor: r1.nextCursor,
      limit: 50,
    });
    const rOverride = (pOverride.structuredContent as { result: typeof r1 }).result;
    expect(rOverride.limit).toBe(50);
    expect(rOverride.hits.map((h) => h.filename)).toEqual([
      'n4.md',
      'n5.md',
      'n6.md',
      'n7.md',
      'n8.md',
      'n9.md',
    ]);
    expect(rOverride.nextCursor).toBeUndefined();

    // Omnisearch paging with caller limit=3 + continuation override limit=4.
    const omniHits = Array.from({ length: 7 }, (_, i) => ({
      basename: `o${i}`,
      excerpt: `ex ${i}`,
      foundWords: ['x'],
      matches: [],
      path: `o${i}.md`,
      score: 10 - i,
    }));
    harness
      .current()
      .pool.intercept({ path: (p) => (p as string).startsWith('/search?q='), method: 'GET' })
      .reply(200, omniHits);
    harness
      .current()
      .pool.intercept({ path: (p) => (p as string).startsWith('/search?q='), method: 'GET' })
      .reply(200, omniHits);
    const o1 = await runToolContract(omnisearchTool, { mode: 'omnisearch', query: 'x', limit: 3 });
    const or1 = (o1.structuredContent as { result: typeof r1 }).result;
    expect(or1.limit).toBe(3);
    expect(or1.hits).toHaveLength(3);
    expect(or1.nextCursor).toEqual(expect.any(String));
    const o2 = await runToolContract(omnisearchTool, {
      mode: 'omnisearch',
      query: 'x',
      cursor: or1.nextCursor,
      limit: 4,
    });
    const or2 = (o2.structuredContent as { result: typeof r1 }).result;
    expect(or2.limit).toBe(4);
    expect(or2.hits.map((h) => h.filename)).toEqual(['o3.md', 'o4.md', 'o5.md', 'o6.md']);
    expect(or2.nextCursor).toBeUndefined();

    // JSONLogic paging with caller limit=2 + inherited limit=2.
    const jlHits = Array.from({ length: 4 }, (_, i) => ({ filename: `j${i}.md`, result: true }));
    harness.current().pool.intercept({ path: '/search/', method: 'POST' }).reply(200, jlHits);
    harness.current().pool.intercept({ path: '/search/', method: 'POST' }).reply(200, jlHits);
    const j1 = await runToolContract(obsidianSearchNotes, {
      mode: 'jsonlogic',
      logic: { var: 'path' },
      limit: 2,
    });
    const jr1 = (j1.structuredContent as { result: typeof r1 }).result;
    expect(jr1.limit).toBe(2);
    expect(jr1.hits.map((h) => h.filename)).toEqual(['j0.md', 'j1.md']);
    const j2 = await runToolContract(obsidianSearchNotes, {
      mode: 'jsonlogic',
      logic: { var: 'path' },
      cursor: jr1.nextCursor,
    });
    const jr2 = (j2.structuredContent as { result: typeof r1 }).result;
    expect(jr2.limit).toBe(2);
    expect(jr2.hits.map((h) => h.filename)).toEqual(['j2.md', 'j3.md']);
    expect(jr2.nextCursor).toBeUndefined();
  });

  it('passes offset + appliedLimit as pageEnd to scoped walks and reuses the stored walk across varying limits with 0 extra upstream requests', async () => {
    const notes: VaultNote[] = Array.from({ length: 12 }, (_, i) => ({
      path: `Work/n${String(i).padStart(2, '0')}.md`,
      content: 'needle here',
    }));
    const vault = jsonLogicVault(notes);
    setObsidianService(
      new ObsidianService(makeTestConfig({ readPaths: ['work'] }), vault.fetchImpl),
    );
    const pagedText = vi.spyOn(getObsidianService(), 'pageText');
    const pagedLogic = vi.spyOn(getObsidianService(), 'pageJsonLogic');

    // Text mode: limit=12 fits all 12 -> pageEnd=12 -> no walk stored.
    const fitText = await runToolContract(obsidianSearchNotes, {
      mode: 'text',
      query: 'needle',
      limit: 12,
    });
    expect(fitText.isError).toBeFalsy();
    expect(pagedText).toHaveBeenCalledWith(expect.anything(), expect.anything(), undefined, 12);
    expect(await pagedText.mock.results[0]?.value).not.toHaveProperty('walk');

    // Text mode: limit=4 -> pageEnd=4 -> stores walk; page 2 with limit=5 reuses stored walk (0 extra requests).
    const before = vault.requests.length;
    const tp1 = await runToolContract(obsidianSearchNotes, {
      mode: 'text',
      query: 'needle',
      limit: 4,
    });
    const afterPage1 = vault.requests.length;
    expect(afterPage1 - before).toBe(1 + notes.length);
    const tr1 = (tp1.structuredContent as { result: { nextCursor?: string; limit: number } })
      .result;
    const tp2 = await runToolContract(obsidianSearchNotes, {
      mode: 'text',
      query: 'needle',
      cursor: tr1.nextCursor,
      limit: 5,
    });
    expect(vault.requests.length).toBe(afterPage1);
    const tr2 = (
      tp2.structuredContent as {
        result: { hits: Array<{ filename: string }>; limit: number; nextCursor?: string };
      }
    ).result;
    expect(tr2.limit).toBe(5);
    expect(tr2.hits).toHaveLength(5);
    expect(pagedText).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.any(String),
      9,
    );

    // JSONLogic mode: limit=5 -> pageEnd=5 -> stores walk; page 2 with limit=7 reuses stored walk (0 extra requests).
    const beforeJl = vault.requests.length;
    const jp1 = await runToolContract(obsidianSearchNotes, {
      mode: 'jsonlogic',
      logic: { in: ['needle', { var: 'content' }] },
      limit: 5,
    });
    const afterJl1 = vault.requests.length;
    expect(afterJl1 - beforeJl).toBe(1 + notes.length);
    const jr1 = (jp1.structuredContent as { result: { nextCursor?: string } }).result;
    const jp2 = await runToolContract(obsidianSearchNotes, {
      mode: 'jsonlogic',
      logic: { in: ['needle', { var: 'content' }] },
      cursor: jr1.nextCursor,
      limit: 7,
    });
    expect(vault.requests.length).toBe(afterJl1);
    const jr2 = (
      jp2.structuredContent as {
        result: { hits: unknown[]; limit: number; nextCursor?: string };
      }
    ).result;
    expect(jr2.limit).toBe(7);
    expect(jr2.hits).toHaveLength(7);
    expect(jr2.nextCursor).toBeUndefined();
    expect(pagedLogic).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.any(String),
      12,
    );
  });

  it('clamps limit above 500 with composed notice and counter when clampLimits is true, and rejects when clampLimits is false', async () => {
    const counterSpy = vi.spyOn(limitClampedCounter, 'add');

    // Empty search + over-cap limit: clamp notice composes with empty-result notice.
    harness
      .current()
      .pool.intercept({ path: (p) => (p as string).startsWith('/search/simple/'), method: 'POST' })
      .reply(200, []);
    const res = await runToolContract(obsidianSearchNotes, {
      mode: 'text',
      query: 'missing',
      limit: 750,
    });
    expect(res.isError).toBeFalsy();
    const structured = res.structuredContent as {
      result: { limit: number; hits: unknown[] };
      notice?: string;
    };
    expect(structured.result.limit).toBe(500);
    expect(structured.notice).toContain('750');
    expect(structured.notice).toContain('500');
    expect(structured.notice).toContain('No matches for');
    expect(counterSpy).toHaveBeenCalledWith(1, { 'mcp.tool.name': 'obsidian_search_notes' });

    // Strict mode (OBSIDIAN_CLAMP_LIMITS=false) rejects limit=501 with 0 upstream requests.
    const strict = buildSearchNotesTool({ omnisearch: 'unreachable', clampLimits: false });
    let requests = 0;
    setObsidianService(
      new ObsidianService(makeTestConfig(), async () => {
        requests++;
        return mockResponse('[]', { status: 200 });
      }),
    );
    const rejected = await runToolContract(strict, { mode: 'text', query: 'x', limit: 501 });
    expect(rejected.isError).toBe(true);
    expect(requests).toBe(0);
  });
});

describe('obsidian_search_notes / #190 past-end page notice and #191 blank cursor', () => {
  afterEach(() => {
    setObsidianService(undefined);
    vi.restoreAllMocks();
  });

  const textOf = (res: Awaited<ReturnType<typeof runToolContract>>) =>
    res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

  it('emits a past-end notice (not "No matches") on both surfaces across unscoped text, jsonlogic, and omnisearch', async () => {
    const pastCursor = encodeCursor({ offset: 5, limit: 5 });

    // Unscoped text (totalCount: 1, offset: 5)
    harness
      .current()
      .pool.intercept({ path: (p) => (p as string).startsWith('/search/simple/'), method: 'POST' })
      .reply(200, [
        {
          filename: 'README.md',
          matches: [{ match: { start: 0, end: 3 }, context: 'foo bar' }],
        },
      ]);
    const textRes = await runToolContract(obsidianSearchNotes, {
      mode: 'text',
      query: 'foo',
      cursor: pastCursor,
    });
    expect(textRes.isError).toBeFalsy();
    const textStructured = textRes.structuredContent as {
      result: { mode: string; hits: unknown[]; totalCount: number; limit: number };
      notice?: string;
    };
    expect(textStructured.result).toEqual({ mode: 'text', hits: [], totalCount: 1, limit: 5 });
    expect(textStructured.notice).toContain('offset 5');
    expect(textStructured.notice).toContain('1');
    expect(textStructured.notice).toMatch(/omit `cursor`/i);
    expect(textStructured.notice).not.toMatch(/No matches/i);
    const textRendered = textOf(textRes);
    expect(textRendered).toContain('offset 5');
    expect(textRendered).toMatch(/omit `cursor`/i);
    expect(textRendered).not.toMatch(/No matches/i);

    // Unscoped jsonlogic (totalCount: 1, offset: 5)
    harness
      .current()
      .pool.intercept({ path: '/search/', method: 'POST' })
      .reply(200, [{ filename: 'README.md', result: true }]);
    const jlRes = await runToolContract(obsidianSearchNotes, {
      mode: 'jsonlogic',
      logic: { '==': [{ var: 'path' }, 'README.md'] },
      cursor: pastCursor,
    });
    expect(jlRes.isError).toBeFalsy();
    const jlStructured = jlRes.structuredContent as typeof textStructured;
    expect(jlStructured.result).toEqual({ mode: 'jsonlogic', hits: [], totalCount: 1, limit: 5 });
    expect(jlStructured.notice).toContain('offset 5');
    expect(jlStructured.notice).toContain('1');
    expect(jlStructured.notice).toMatch(/omit `cursor`/i);
    expect(jlStructured.notice).not.toMatch(/No matches/i);
    expect(textOf(jlRes)).toContain('offset 5');
    expect(textOf(jlRes)).not.toMatch(/No matches/i);

    // Unscoped omnisearch (totalCount: 2, offset: 5)
    harness
      .current()
      .pool.intercept({ path: (p) => (p as string).startsWith('/search?q='), method: 'GET' })
      .reply(200, [
        { basename: 'a', excerpt: 'foo', foundWords: ['foo'], matches: [], path: 'a.md', score: 5 },
        { basename: 'b', excerpt: 'foo', foundWords: ['foo'], matches: [], path: 'b.md', score: 3 },
      ]);
    const omniRes = await runToolContract(omnisearchTool, {
      mode: 'omnisearch',
      query: 'foo',
      cursor: pastCursor,
    });
    expect(omniRes.isError).toBeFalsy();
    const omniStructured = omniRes.structuredContent as typeof textStructured;
    expect(omniStructured.result).toMatchObject({
      mode: 'omnisearch',
      hits: [],
      totalCount: 2,
      limit: 5,
    });
    expect(omniStructured.notice).toContain('offset 5');
    expect(omniStructured.notice).toContain('2');
    expect(omniStructured.notice).toMatch(/omit `cursor`/i);
    expect(omniStructured.notice).not.toMatch(/No Omnisearch matches/i);
    expect(textOf(omniRes)).toContain('offset 5');
    expect(textOf(omniRes)).not.toMatch(/No Omnisearch matches/i);
  });

  it('emits a past-end notice on scoped text and jsonlogic walks (readPaths and denyPaths) with 0 extra requests on stored walks', async () => {
    const notes: VaultNote[] = [
      { path: 'Work/a.md', content: 'needle alpha' },
      { path: 'Work/b.md', content: 'needle beta' },
      { path: 'Private/c.md', content: 'needle secret' },
    ];
    const vault = jsonLogicVault(notes);
    setObsidianService(
      new ObsidianService(
        makeTestConfig({ readPaths: ['work'], denyPaths: ['private'] }),
        vault.fetchImpl,
      ),
    );

    // Scoped text: page 1 with limit 1 stores the walk; past-end cursor reuses it with 0 extra requests.
    const tp1 = await runToolContract(obsidianSearchNotes, {
      mode: 'text',
      query: 'needle',
      limit: 1,
    });
    const tCursor = (tp1.structuredContent as { result: { nextCursor: string } }).result.nextCursor;
    const tDecoded = JSON.parse(Buffer.from(tCursor, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    const tPast = encodeCursor({ ...tDecoded, offset: 2, limit: 1 });
    const reqsBeforeTextPast = vault.requests.length;
    const tpPast = await runToolContract(obsidianSearchNotes, {
      mode: 'text',
      query: 'needle',
      cursor: tPast,
    });
    expect(vault.requests.length).toBe(reqsBeforeTextPast);
    const tPastStructured = tpPast.structuredContent as {
      result: { hits: unknown[]; totalCount: number; limit: number };
      notice?: string;
    };
    expect(tPastStructured.result).toMatchObject({ hits: [], totalCount: 2, limit: 1 });
    expect(tPastStructured.notice).toContain('offset 2');
    expect(tPastStructured.notice).toContain('2');
    expect(tPastStructured.notice).toMatch(/omit `cursor`/i);
    expect(tPastStructured.notice).not.toMatch(/No matches/i);
    expect(textOf(tpPast)).toContain('offset 2');

    // Scoped jsonlogic: page 1 with limit 1 stores the walk; past-end cursor reuses it with 0 extra requests.
    const jp1 = await runToolContract(obsidianSearchNotes, {
      mode: 'jsonlogic',
      logic: { in: ['needle', { var: 'content' }] },
      limit: 1,
    });
    const jCursor = (jp1.structuredContent as { result: { nextCursor: string } }).result.nextCursor;
    const jDecoded = JSON.parse(Buffer.from(jCursor, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    const jPast = encodeCursor({ ...jDecoded, offset: 5, limit: 1 });
    const reqsBeforeJlPast = vault.requests.length;
    const jpPast = await runToolContract(obsidianSearchNotes, {
      mode: 'jsonlogic',
      logic: { in: ['needle', { var: 'content' }] },
      cursor: jPast,
    });
    expect(vault.requests.length).toBe(reqsBeforeJlPast);
    const jPastStructured = jpPast.structuredContent as typeof tPastStructured;
    expect(jPastStructured.result).toMatchObject({ hits: [], totalCount: 2, limit: 1 });
    expect(jPastStructured.notice).toContain('offset 5');
    expect(jPastStructured.notice).toContain('2');
    expect(jPastStructured.notice).toMatch(/omit `cursor`/i);
    expect(jPastStructured.notice).not.toMatch(/No matches/i);
    expect(textOf(jpPast)).toContain('offset 5');
  });

  it('composes clamp notice with past-end notice on both surfaces', async () => {
    harness
      .current()
      .pool.intercept({ path: (p) => (p as string).startsWith('/search/simple/'), method: 'POST' })
      .reply(200, [{ filename: 'a.md', matches: [{ match: { start: 0, end: 1 }, context: 'x' }] }]);
    const pastCursor = encodeCursor({ offset: 5, limit: 5 });
    const res = await runToolContract(obsidianSearchNotes, {
      mode: 'text',
      query: 'x',
      cursor: pastCursor,
      limit: 750,
    });
    expect(res.isError).toBeFalsy();
    const s = res.structuredContent as {
      result: { limit: number; totalCount: number };
      notice?: string;
    };
    expect(s.result.limit).toBe(500);
    expect(s.result.totalCount).toBe(1);
    expect(s.notice).toContain('750');
    expect(s.notice).toContain('500');
    expect(s.notice).toContain('offset 5');
    expect(s.notice).toMatch(/omit `cursor`/i);
    expect(textOf(res)).toContain('750');
    expect(textOf(res)).toContain('offset 5');
  });

  it('keeps each mode "No matches..." notice when totalCount === 0 (even with non-zero cursor offset)', async () => {
    const pastCursor = encodeCursor({ offset: 5, limit: 5 });

    harness
      .current()
      .pool.intercept({ path: (p) => (p as string).startsWith('/search/simple/'), method: 'POST' })
      .reply(200, []);
    const textEmpty = await runToolContract(obsidianSearchNotes, {
      mode: 'text',
      query: 'absent',
      cursor: pastCursor,
    });
    expect((textEmpty.structuredContent as { notice?: string }).notice).toContain(
      'No matches for `absent`',
    );

    harness.current().pool.intercept({ path: '/search/', method: 'POST' }).reply(200, []);
    const jlEmpty = await runToolContract(obsidianSearchNotes, {
      mode: 'jsonlogic',
      logic: { '==': [{ var: 'path' }, 'absent.md'] },
      cursor: pastCursor,
    });
    expect((jlEmpty.structuredContent as { notice?: string }).notice).toContain(
      'No matches for the JSONLogic predicate',
    );

    harness
      .current()
      .pool.intercept({ path: (p) => (p as string).startsWith('/search?q='), method: 'GET' })
      .reply(200, []);
    const omniEmpty = await runToolContract(omnisearchTool, {
      mode: 'omnisearch',
      query: 'absent',
      cursor: pastCursor,
    });
    expect((omniEmpty.structuredContent as { notice?: string }).notice).toContain(
      'No Omnisearch matches for `absent`',
    );
  });

  it('describes past-end offsets in enrichment.notice and keeps cursor schema unchanged', () => {
    const noticeDesc = obsidianSearchNotes.enrichment?.notice?.description ?? '';
    expect(noticeDesc).toMatch(/past/i);
    const jsonSchema = z.toJSONSchema(obsidianSearchNotes.input) as {
      properties?: Record<string, { type?: string }>;
      required?: string[];
    };
    expect(jsonSchema.properties?.cursor?.type).toBe('string');
    expect(jsonSchema.required ?? []).not.toContain('cursor');
  });

  it('treats exact cursor: "" as unset (matching omitted cursor) while rejecting whitespace-only cursor with 0 upstream requests', async () => {
    const hits = [
      { filename: 'a.md', matches: [{ match: { start: 0, end: 1 }, context: 'x' }] },
      { filename: 'b.md', matches: [{ match: { start: 0, end: 1 }, context: 'x' }] },
    ];
    let requests = 0;
    setObsidianService(
      new ObsidianService(makeTestConfig(), async () => {
        requests++;
        return mockResponse(JSON.stringify(hits), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );

    const omitted = await runToolContract(obsidianSearchNotes, {
      mode: 'text',
      query: 'x',
      limit: 1,
    });
    const empty = await runToolContract(obsidianSearchNotes, {
      mode: 'text',
      query: 'x',
      limit: 1,
      cursor: '',
    });
    expect(empty.isError).toBeFalsy();
    expect(empty.structuredContent).toEqual(omitted.structuredContent);
    expect(empty.content).toEqual(omitted.content);
    expect(requests).toBe(2);

    const reqsBeforeWs = requests;
    const wsErr = await contractErrorOf(obsidianSearchNotes, {
      mode: 'text',
      query: 'x',
      cursor: '   ',
    });
    expect(wsErr).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_cursor' },
    });
    expect(requests).toBe(reqsBeforeWs);
  });

  it('treats cursor: "" as unset on jsonlogic and omnisearch and keeps plain-position cursor behavior mid-walk', async () => {
    harness
      .current()
      .pool.intercept({ path: '/search/', method: 'POST' })
      .reply(200, [{ filename: 'a.md', result: true }]);
    const jlEmptyCursor = await runToolContract(obsidianSearchNotes, {
      mode: 'jsonlogic',
      logic: { var: 'path' },
      cursor: '',
    });
    expect(jlEmptyCursor.isError).toBeFalsy();
    expect(
      (jlEmptyCursor.structuredContent as { result: { hits: Array<{ filename: string }> } }).result
        .hits,
    ).toEqual([{ filename: 'a.md', result: true }]);

    harness
      .current()
      .pool.intercept({ path: (p) => (p as string).startsWith('/search?q='), method: 'GET' })
      .reply(200, [
        { basename: 'a', excerpt: 'x', foundWords: ['x'], matches: [], path: 'a.md', score: 5 },
      ]);
    const omniEmptyCursor = await runToolContract(omnisearchTool, {
      mode: 'omnisearch',
      query: 'x',
      cursor: '',
    });
    expect(omniEmptyCursor.isError).toBeFalsy();
    expect(
      (omniEmptyCursor.structuredContent as { result: { totalCount: number } }).result.totalCount,
    ).toBe(1);

    // Changing query / contextLength / maxMatchesPerHit mid-walk continues from the cursor's offset.
    const nextCursor = encodeCursor({ offset: 1, limit: 1 });
    harness
      .current()
      .pool.intercept({
        path: (p) =>
          (p as string).startsWith('/search/simple/') && (p as string).includes('contextLength=25'),
        method: 'POST',
      })
      .reply(200, [
        {
          filename: 'first.md',
          matches: [{ match: { start: 0, end: 3 }, context: 'bar' }],
        },
        {
          filename: 'second.md',
          matches: [
            { match: { start: 0, end: 3 }, context: 'bar 1' },
            { match: { start: 10, end: 13 }, context: 'bar 2' },
          ],
        },
      ]);
    const midWalk = await runToolContract(obsidianSearchNotes, {
      mode: 'text',
      query: 'bar',
      contextLength: 25,
      maxMatchesPerHit: 1,
      cursor: nextCursor,
    });
    expect(midWalk.isError).toBeFalsy();
    const midResult = (
      midWalk.structuredContent as {
        result: { hits: Array<{ filename: string; matches: unknown[]; truncated?: boolean }> };
      }
    ).result;
    expect(midResult.hits).toHaveLength(1);
    expect(midResult.hits[0]?.filename).toBe('second.md');
    expect(midResult.hits[0]?.matches).toHaveLength(1);
    expect(midResult.hits[0]?.truncated).toBe(true);
  });
});
