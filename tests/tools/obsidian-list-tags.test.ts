/**
 * @fileoverview Handler tests for obsidian_list_tags.
 * @module tests/tools/obsidian-list-tags.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { encodeCursor } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '@/config/server-config.js';
import { limitClampedCounter } from '@/mcp-server/tools/definitions/_shared/limit.js';
import {
  buildListTagsTool,
  obsidianListTags,
} from '@/mcp-server/tools/definitions/obsidian-list-tags.tool.js';
import {
  type ObsidianFetch,
  ObsidianService,
  setObsidianService,
} from '@/services/obsidian/obsidian-service.js';
import {
  contractErrorOf,
  jsonLogicVault,
  makeTestConfig,
  mockResponse,
  setupHarness,
} from '../helpers.js';

const harness = setupHarness();

describe('obsidian_list_tags', () => {
  it('returns tags from the upstream payload', async () => {
    harness
      .current()
      .pool.intercept({ path: '/tags/', method: 'GET' })
      .reply(
        200,
        {
          tags: [
            { name: 'work', count: 5 },
            { name: 'work/tasks', count: 3 },
          ],
        },
        { headers: { 'content-type': 'application/json' } },
      );

    const out = await obsidianListTags.handler(
      obsidianListTags.input.parse({}),
      createMockContext({ errors: obsidianListTags.errors }),
    );
    expect(out.tags).toEqual([
      { name: 'work', count: 5 },
      { name: 'work/tasks', count: 3 },
    ]);
    // The cap is always in effect, so it is always echoed back.
    expect(out.appliedFilters).toEqual({ limit: 200 });
  });

  it('handles an empty tag list gracefully and populates enrichment notice', async () => {
    harness
      .current()
      .pool.intercept({ path: '/tags/', method: 'GET' })
      .reply(200, { tags: [] }, { headers: { 'content-type': 'application/json' } });

    const ctx = createMockContext({ errors: obsidianListTags.errors });
    const out = await obsidianListTags.handler(obsidianListTags.input.parse({}), ctx);
    expect(out.tags).toEqual([]);
    // An empty vault is not a filtered-out vault: `limit` is always applied but
    // never causes an empty result, so it must not appear in this notice.
    expect(getEnrichment(ctx).notice).toBe('No tags found. The vault may have no tagged notes.');
  });

  it('applies nameRegex to keep only matching tags', async () => {
    harness
      .current()
      .pool.intercept({ path: '/tags/', method: 'GET' })
      .reply(
        200,
        {
          tags: [
            { name: 'work', count: 5 },
            { name: 'work/tasks', count: 3 },
            { name: 'personal', count: 2 },
          ],
        },
        { headers: { 'content-type': 'application/json' } },
      );

    const out = await obsidianListTags.handler(
      obsidianListTags.input.parse({ nameRegex: '^work' }),
      createMockContext({ errors: obsidianListTags.errors }),
    );
    expect(out.tags).toEqual([
      { name: 'work', count: 5 },
      { name: 'work/tasks', count: 3 },
    ]);
    expect(out.appliedFilters).toEqual({ nameRegex: '^work', limit: 200 });
  });

  it('returns an empty list with appliedFilters echoed when nameRegex excludes everything, and populates enrichment notice', async () => {
    harness
      .current()
      .pool.intercept({ path: '/tags/', method: 'GET' })
      .reply(
        200,
        { tags: [{ name: 'work', count: 5 }] },
        { headers: { 'content-type': 'application/json' } },
      );

    const ctx = createMockContext({ errors: obsidianListTags.errors });
    const out = await obsidianListTags.handler(
      obsidianListTags.input.parse({ nameRegex: '^nothing-matches$' }),
      ctx,
    );
    expect(out.tags).toEqual([]);
    expect(out.appliedFilters).toEqual({ nameRegex: '^nothing-matches$', limit: 200 });
    const enrichment = getEnrichment(ctx);
    expect(enrichment.notice).toMatch(/no tags/i);
    expect(enrichment.notice).toContain('nameRegex=`^nothing-matches$`');
    expect(enrichment.notice).not.toMatch(/no tagged notes/i);
  });

  it('throws regex_invalid (ValidationError) when nameRegex is not valid', async () => {
    await expect(
      obsidianListTags.handler(
        obsidianListTags.input.parse({ nameRegex: '[' }),
        createMockContext({ errors: obsidianListTags.errors }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'regex_invalid' },
    });
  });

  /**
   * `nameRegex` is compiled from caller input and run against every tag name,
   * and tag names are vault-authored, so a catastrophic-backtracking pattern
   * like `^(a+)+$` against a long all-`a` tag can stall the request. The static
   * guard rejects it before any tag is read: no `/tags/` intercept is
   * registered, so a handler that reached the vault would fail with "No mock
   * intercept" instead of `regex_unsafe`.
   */
  it('throws regex_unsafe (ValidationError) for a catastrophic-backtracking nameRegex before reading tags', async () => {
    await expect(
      obsidianListTags.handler(
        obsidianListTags.input.parse({ nameRegex: '^(a+)+$' }),
        createMockContext({ errors: obsidianListTags.errors }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'regex_unsafe', nameRegex: '^(a+)+$' },
    });
  });
});

describe('obsidian_list_tags / format()', () => {
  const textOf = (result: Parameters<NonNullable<typeof obsidianListTags.format>>[0]) =>
    (obsidianListTags.format!(result)[0] as { text: string }).text;

  it('renders each tag with its count under a header echoing totalCount and the default limit', () => {
    expect(
      textOf({
        tags: [
          { name: 'foo', count: 2 },
          { name: 'foo/bar', count: 1 },
        ],
        totalCount: 2,
        appliedFilters: { limit: 200 },
      }),
    ).toBe(['**2 of 2 tags** · limit=200', '', '- `#foo` (2)', '- `#foo/bar` (1)'].join('\n'));
  });

  it('renders a bare zero-count header when there are no tags', () => {
    expect(textOf({ tags: [], totalCount: 0, appliedFilters: { limit: 200 } })).toBe(
      '**0 of 0 tags** · limit=200',
    );
  });

  it('echoes the active nameRegex in the header even when the result is empty', () => {
    expect(
      textOf({
        tags: [],
        totalCount: 0,
        appliedFilters: { nameRegex: '^nothing-matches$', limit: 200 },
      }),
    ).toBe('**0 of 0 tags** · nameRegex=`^nothing-matches$` · limit=200');
  });
});

/**
 * An unfiltered `obsidian_list_tags({})` is the exploratory first call — made
 * precisely because the caller does not yet know what to filter on — and it
 * previously returned the vault's entire tag distribution on both consumption
 * paths. The cap makes that call bounded; the sort makes the retained head the
 * informative one; the enrichment makes the withholding visible.
 */
describe('obsidian_list_tags / cap, sort, and truncation disclosure', () => {
  /**
   * Deliberately NOT count-descending. Fixtures that happen to arrive sorted
   * cannot fail if the sort regresses.
   */
  const UNSORTED = [
    { name: 'alpha', count: 1 },
    { name: 'beta', count: 97 },
    { name: 'gamma', count: 12 },
    { name: 'delta', count: 5 },
    { name: 'epsilon', count: 40 },
  ];

  const reply = (tags: Array<{ name: string; count: number }>) => {
    harness
      .current()
      .pool.intercept({ path: '/tags/', method: 'GET' })
      .reply(200, { tags }, { headers: { 'content-type': 'application/json' } });
  };

  const call = async (input: Record<string, unknown>) => {
    const ctx = createMockContext({ errors: obsidianListTags.errors });
    const out = await obsidianListTags.handler(obsidianListTags.input.parse(input), ctx);
    return { out, enrichment: getEnrichment(ctx) };
  };

  it('sorts by count descending rather than passing upstream order through', async () => {
    reply(UNSORTED);
    const { out } = await call({});
    expect(out.tags.map((t) => t.name)).toEqual(['beta', 'epsilon', 'gamma', 'delta', 'alpha']);
    expect(out.tags.map((t) => t.count)).toEqual([97, 40, 12, 5, 1]);
  });

  it('breaks count ties by name so the order is deterministic', async () => {
    reply([
      { name: 'zulu', count: 7 },
      { name: 'alpha', count: 7 },
      { name: 'mike', count: 7 },
    ]);
    const { out } = await call({});
    expect(out.tags.map((t) => t.name)).toEqual(['alpha', 'mike', 'zulu']);
  });

  it('caps at the default 200 and discloses truncation through enrichment', async () => {
    // 260 tags, counts ascending in the payload so the cap must follow the sort.
    reply(Array.from({ length: 260 }, (_, i) => ({ name: `t${i}`, count: i + 1 })));
    const { out, enrichment } = await call({});

    expect(out.tags).toHaveLength(200);
    // The retained head is the most-used, not an arbitrary upstream prefix.
    expect(out.tags[0]).toEqual({ name: 't259', count: 260 });
    expect(out.tags.at(-1)).toEqual({ name: 't60', count: 61 });

    expect(enrichment.truncated).toBe(true);
    expect(enrichment.shown).toBe(200);
    expect(enrichment.cap).toBe(200);
  });

  it('discloses nothing when the candidate set fits under the cap', async () => {
    reply(UNSORTED);
    const { out, enrichment } = await call({});
    expect(out.tags).toHaveLength(5);
    expect(enrichment.truncated).toBeUndefined();
  });

  it('discloses nothing when the candidate count lands exactly on the cap', async () => {
    reply(Array.from({ length: 4 }, (_, i) => ({ name: `t${i}`, count: i + 1 })));
    const { out, enrichment } = await call({ limit: 4 });
    expect(out.tags).toHaveLength(4);
    expect(enrichment.truncated).toBeUndefined();
  });

  it('returns the complete set when limit is raised to the ceiling', async () => {
    reply(Array.from({ length: 1_500 }, (_, i) => ({ name: `t${i}`, count: i + 1 })));
    const { out, enrichment } = await call({ limit: 10_000 });
    expect(out.tags).toHaveLength(1_500);
    expect(enrichment.truncated).toBeUndefined();
    expect(out.appliedFilters.limit).toBe(10_000);
  });

  it('rejects a limit below 1 in both modes and rejects above the ceiling when clampLimits is false', () => {
    const strict = buildListTagsTool({ clampLimits: false });
    expect(() => strict.input.parse({ limit: 10_001 })).toThrow();
    expect(() => strict.input.parse({ limit: 0 })).toThrow();
    expect(() => obsidianListTags.input.parse({ limit: 0 })).toThrow();
    expect(obsidianListTags.input.parse({ limit: 10_001 }).limit).toBe(10_001);
    expect(obsidianListTags.input.parse({ limit: 10_000 }).limit).toBe(10_000);
    expect(obsidianListTags.input.parse({ limit: 1 }).limit).toBe(1);
  });

  it('drops the single-use tail with minCount and echoes it', async () => {
    reply(UNSORTED);
    const { out } = await call({ minCount: 12 });
    expect(out.tags).toEqual([
      { name: 'beta', count: 97 },
      { name: 'epsilon', count: 40 },
      { name: 'gamma', count: 12 },
    ]);
    expect(out.appliedFilters.minCount).toBe(12);
  });

  it('omits minCount from appliedFilters when it is omitted or explicitly 0', async () => {
    reply(UNSORTED);
    expect((await call({})).out.appliedFilters.minCount).toBeUndefined();
    reply(UNSORTED);
    // The field's own describe offers 0 as the no-filter spelling, so it must
    // be accepted and echoed the same way an omission is.
    const zero = await call({ minCount: 0 });
    expect(zero.out.appliedFilters.minCount).toBeUndefined();
    expect(zero.out.tags).toHaveLength(UNSORTED.length);
  });

  /**
   * Pipeline order is nameRegex → minCount → sort → limit, and the truncation
   * math is computed against the post-filter candidate count. Reporting
   * "shown 2 of 5" here — counting tags `minCount` had already excluded —
   * would misdescribe what was withheld.
   */
  it('applies nameRegex, then minCount, then sort, then limit', async () => {
    reply([
      { name: 'work/a', count: 3 },
      { name: 'personal/x', count: 900 },
      { name: 'work/b', count: 50 },
      { name: 'work/c', count: 1 },
      { name: 'work/d', count: 22 },
    ]);
    const { out, enrichment } = await call({ nameRegex: '^work/', minCount: 3, limit: 2 });

    // personal/x excluded by nameRegex despite the highest count; work/c by minCount.
    expect(out.tags).toEqual([
      { name: 'work/b', count: 50 },
      { name: 'work/d', count: 22 },
    ]);
    // Candidates after both filters = 3 (work/b, work/d, work/a), not 5.
    expect(enrichment.truncated).toBe(true);
    expect(enrichment.shown).toBe(2);
    expect(enrichment.cap).toBe(2);
    expect(out.appliedFilters).toEqual({ nameRegex: '^work/', minCount: 3, limit: 2 });
  });

  it('still reports the empty-result notice when filters exclude everything', async () => {
    reply(UNSORTED);
    const { out, enrichment } = await call({ minCount: 5_000 });
    expect(out.tags).toEqual([]);
    expect(enrichment.notice).toBe(
      'No tags matched minCount=5000. Loosen or drop the filters to widen the listing.',
    );
    expect(enrichment.truncated).toBeUndefined();
  });

  /**
   * The handler-level cases read the mock's enrichment store, which keeps
   * whatever the handler set. Only the declared `enrichment` schema lets
   * `truncated` / `shown` / `cap` through to a client, so this runs the
   * production pipeline and reads both wire surfaces.
   */
  it('carries truncated, shown, and cap to both wire surfaces when the cap bites', async () => {
    reply(UNSORTED);
    const res = await runToolContract(obsidianListTags, { limit: 2 });

    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      tags: [
        { name: 'beta', count: 97 },
        { name: 'epsilon', count: 40 },
      ],
      truncated: true,
      shown: 2,
      cap: 2,
    });
    const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('**truncated:** true\n**shown:** 2\n**cap:** 2');
    expect(text).toContain('Showing the 2 most-used of 5 matching tags.');
  });

  it('describes the tags output as ordered by count, ties by name', () => {
    expect(obsidianListTags.output.shape.tags.description).toBe(
      'Matching tags ordered by `count` descending, ties broken by name ascending, truncated to `appliedFilters.limit`.',
    );
  });
});

describe('obsidian_list_tags / format() echoes the applied cap and filters', () => {
  it('renders nameRegex, minCount, totalCount, and limit in the header', () => {
    const text = (
      obsidianListTags.format!({
        tags: [{ name: 'work', count: 5 }],
        totalCount: 1,
        appliedFilters: { nameRegex: '^work', minCount: 3, limit: 25 },
      })[0] as { text: string }
    ).text;
    expect(text).toBe(
      ['**1 of 1 tags** · nameRegex=`^work` · minCount=3 · limit=25', '', '- `#work` (5)'].join(
        '\n',
      ),
    );
  });
});

/**
 * Under `OBSIDIAN_READ_PATHS` or `OBSIDIAN_DENY_PATHS`, tags come from readable notes only, counted as
 * readable notes carrying the tag or a tag nested under it. The stub serves a
 * vault-wide `/tags/` too, so a listing that ignored the scope would surface
 * `secret` and `proj/z` and the vault-wide `misc` count.
 */
describe('obsidian_list_tags / OBSIDIAN_READ_PATHS scope', () => {
  const NOTES = [
    { path: 'Work/a.md', tags: ['proj/x', 'misc'] },
    { path: 'Work/b.md', tags: ['proj/x', 'proj/y'] },
    { path: 'Work/c.md', tags: ['proj/y', 'solo'] },
    { path: 'Private/p.md', tags: ['proj/z', 'secret', 'misc'] },
  ];
  const VAULT_WIDE = [
    { name: 'proj', count: 5 },
    { name: 'proj/x', count: 2 },
    { name: 'proj/y', count: 2 },
    { name: 'proj/z', count: 1 },
    { name: 'misc', count: 2 },
    { name: 'secret', count: 1 },
    { name: 'solo', count: 1 },
  ];

  afterEach(() => {
    setObsidianService(undefined);
  });

  function scope(config: Partial<ServerConfig>) {
    const vault = jsonLogicVault(NOTES);
    const fetchImpl: ObsidianFetch = async (url, init) => {
      if (new URL(url).pathname === '/search/') return vault.fetchImpl(url, init);
      return mockResponse(JSON.stringify({ tags: VAULT_WIDE }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    setObsidianService(new ObsidianService(makeTestConfig(config), fetchImpl));
  }

  it('returns only readable-note tags with note counts on both wire surfaces', async () => {
    scope({ readPaths: ['work'] });
    const res = await runToolContract(obsidianListTags, {});

    expect(res.isError).toBeFalsy();
    const structured = res.structuredContent as {
      tags: Array<{ name: string; count: number }>;
      appliedFilters: Record<string, unknown>;
    };
    expect(structured.tags).toEqual([
      { name: 'proj', count: 3 },
      { name: 'proj/x', count: 2 },
      { name: 'proj/y', count: 2 },
      { name: 'misc', count: 1 },
      { name: 'solo', count: 1 },
    ]);
    expect(structured.appliedFilters).toEqual({ limit: 200 });

    const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toBe(
      [
        '**5 of 5 tags** · limit=200',
        '',
        '- `#proj` (3)',
        '- `#proj/x` (2)',
        '- `#proj/y` (2)',
        '- `#misc` (1)',
        '- `#solo` (1)',
      ].join('\n'),
    );
  });

  it('applies nameRegex, minCount, limit, and truncated to the scoped set', async () => {
    scope({ readPaths: ['work'] });
    const ctx = createMockContext({ errors: obsidianListTags.errors });
    const out = await obsidianListTags.handler(
      obsidianListTags.input.parse({ nameRegex: '^proj', minCount: 2, limit: 2 }),
      ctx,
    );
    // Scoped candidates: proj 3, proj/x 2, proj/y 2 — proj/z is out of scope.
    expect(out.tags).toEqual([
      { name: 'proj', count: 3 },
      { name: 'proj/x', count: 2 },
    ]);
    const enrichment = getEnrichment(ctx);
    expect(enrichment).toMatchObject({ truncated: true, shown: 2, cap: 2 });
    expect(enrichment.notice).toContain('Showing the 2 most-used of 3 matching tags.');
  });

  it.each([
    ['a read scope', { readPaths: ['nowhere'] }],
    ['a deny list covering every tagged note', { denyPaths: ['work', 'private'] }],
  ] as Array<[string, Partial<ServerConfig>]>)(
    'reports an empty listing under %s with the scoped notice',
    async (_label, config) => {
      scope(config);
      const ctx = createMockContext({ errors: obsidianListTags.errors });
      const out = await obsidianListTags.handler(obsidianListTags.input.parse({}), ctx);
      expect(out.tags).toEqual([]);
      expect(getEnrichment(ctx).notice).toBe(
        'No tags found in the notes the path policy makes readable.',
      );
    },
  );

  it('under a deny list alone, counts readable notes and leaves the denied note out, on both surfaces', async () => {
    scope({ denyPaths: ['private'] });
    const res = await runToolContract(obsidianListTags, {});
    expect(res.isError).toBeFalsy();
    expect((res.structuredContent as { tags: unknown[] }).tags).toEqual([
      { name: 'proj', count: 3 },
      { name: 'proj/x', count: 2 },
      { name: 'proj/y', count: 2 },
      { name: 'misc', count: 1 },
      { name: 'solo', count: 1 },
    ]);
    const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('`#proj` (3)');
    expect(text).not.toMatch(/secret|proj\/z/);
  });

  it('describes count as readable notes under a read scope or deny list', () => {
    const count = obsidianListTags.output.shape.tags.element.shape.count.description ?? '';
    expect(count).toMatch(/OBSIDIAN_READ_PATHS or OBSIDIAN_DENY_PATHS is set/);
    expect(count).toMatch(/readable notes carrying the tag or a tag nested under it/);
  });
});

describe('obsidian_list_tags / #180 paging and clamping', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('pages across sorted tags, honors limit inheritance and explicit overrides (including default 200), and omits nextCursor on an exact final page', async () => {
    const all = Array.from({ length: 6 }, (_, i) => ({ name: `t${i}`, count: i + 1 }));
    for (let i = 0; i < 4; i++) {
      harness.current().pool.intercept({ path: '/tags/', method: 'GET' }).reply(200, { tags: all });
    }

    // Page 1: limit 2 -> [t5, t4]
    const p1 = await runToolContract(obsidianListTags, { limit: 2 });
    expect(p1.isError).toBeFalsy();
    const s1 = p1.structuredContent as {
      tags: Array<{ name: string }>;
      totalCount: number;
      nextCursor?: string;
      truncated?: boolean;
      appliedFilters: { limit: number };
    };
    expect(s1.tags.map((t) => t.name)).toEqual(['t5', 't4']);
    expect(s1.totalCount).toBe(6);
    expect(s1.truncated).toBe(true);
    expect(s1.appliedFilters.limit).toBe(2);
    expect(s1.nextCursor).toEqual(expect.any(String));
    const t1 = p1.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(t1).toContain('**2 of 6 tags** · limit=2');
    expect(t1).toContain(`_Next page cursor: \`${s1.nextCursor}\`_`);

    // Page 2: omit limit -> inherits cursor limit 2 -> [t3, t2]
    const p2 = await runToolContract(obsidianListTags, { cursor: s1.nextCursor });
    expect(p2.isError).toBeFalsy();
    const s2 = p2.structuredContent as typeof s1;
    expect(s2.tags.map((t) => t.name)).toEqual(['t3', 't2']);
    expect(s2.appliedFilters.limit).toBe(2);
    expect(s2.truncated).toBe(true);
    expect(s2.nextCursor).toEqual(expect.any(String));

    // Page 3: exact-multiple final page (2 remaining, inherited limit 2) -> no nextCursor, no truncated
    const p3 = await runToolContract(obsidianListTags, { cursor: s2.nextCursor });
    expect(p3.isError).toBeFalsy();
    const s3 = p3.structuredContent as typeof s1;
    expect(s3.tags.map((t) => t.name)).toEqual(['t1', 't0']);
    expect(s3.totalCount).toBe(6);
    expect(s3.nextCursor).toBeUndefined();
    expect(s3.truncated).toBeUndefined();

    // Explicit override with the default value (200) on page 2 overrides cursor's limit (2).
    const pOverride = await runToolContract(obsidianListTags, {
      cursor: s1.nextCursor,
      limit: 200,
    });
    expect(pOverride.isError).toBeFalsy();
    const sOverride = pOverride.structuredContent as typeof s1;
    expect(sOverride.tags.map((t) => t.name)).toEqual(['t3', 't2', 't1', 't0']);
    expect(sOverride.appliedFilters.limit).toBe(200);
    expect(sOverride.nextCursor).toBeUndefined();
    expect(sOverride.truncated).toBeUndefined();
  });

  it('handles offset past end cleanly with empty tags, totalCount, and notice', async () => {
    harness
      .current()
      .pool.intercept({ path: '/tags/', method: 'GET' })
      .reply(200, { tags: [{ name: 'only', count: 3 }] });

    const pastEnd = encodeCursor({ offset: 50, limit: 10, tool: 'list_tags' });
    const res = await runToolContract(obsidianListTags, { cursor: pastEnd });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      tags: [],
      totalCount: 1,
      appliedFilters: { limit: 10 },
      notice: expect.stringContaining('offset 50'),
    });
    expect(res.structuredContent).not.toHaveProperty('nextCursor');
  });

  it('clamps limit above 10_000, increments obsidian.limit.clamped, composes notices, and never tells caller to raise limit when already at cap', async () => {
    const counterSpy = vi.spyOn(limitClampedCounter, 'add');

    // Empty vault + over-cap limit: clamp notice composes with empty-vault notice.
    harness.current().pool.intercept({ path: '/tags/', method: 'GET' }).reply(200, { tags: [] });
    const emptyRes = await runToolContract(obsidianListTags, { limit: 10_001 });
    expect(emptyRes.isError).toBeFalsy();
    const emptyStructured = emptyRes.structuredContent as {
      appliedFilters: { limit: number };
      notice?: string;
    };
    expect(emptyStructured.appliedFilters.limit).toBe(10_000);
    expect(emptyStructured.notice).toContain('10001');
    expect(emptyStructured.notice).toContain('10000');
    expect(emptyStructured.notice).toContain('No tags found.');
    expect(counterSpy).toHaveBeenCalledWith(1, { 'mcp.tool.name': 'obsidian_list_tags' });

    // >10_000 tags + over-cap limit: clamp notice composes with truncation guidance that omits "raise limit".
    const huge = Array.from({ length: 10_002 }, (_, i) => ({ name: `t${i}`, count: i + 1 }));
    harness.current().pool.intercept({ path: '/tags/', method: 'GET' }).reply(200, { tags: huge });
    const hugeRes = await runToolContract(obsidianListTags, { limit: 15_000 });
    expect(hugeRes.isError).toBeFalsy();
    const hugeStructured = hugeRes.structuredContent as {
      tags: unknown[];
      totalCount: number;
      nextCursor?: string;
      truncated?: boolean;
      notice?: string;
      appliedFilters: { limit: number };
    };
    expect(hugeStructured.tags).toHaveLength(10_000);
    expect(hugeStructured.totalCount).toBe(10_002);
    expect(hugeStructured.appliedFilters.limit).toBe(10_000);
    expect(hugeStructured.truncated).toBe(true);
    expect(hugeStructured.nextCursor).toEqual(expect.any(String));
    expect(hugeStructured.notice).toContain('15000');
    expect(hugeStructured.notice).toContain('nextCursor');
    expect(hugeStructured.notice).not.toMatch(/raise `limit`/i);
  });

  it('rejects limit above 10_000 with 0 upstream requests when clampLimits is false', async () => {
    const strict = buildListTagsTool({ clampLimits: false });
    let requests = 0;
    setObsidianService(
      new ObsidianService(makeTestConfig(), async () => {
        requests++;
        return mockResponse(JSON.stringify({ tags: [] }), { status: 200 });
      }),
    );

    const res = await runToolContract(strict, { limit: 10_001 });
    expect(res.isError).toBe(true);
    expect(requests).toBe(0);
  });

  it('rejects malformed, cross-tool, and filter-mismatched cursors as invalid_cursor with 0 upstream requests', async () => {
    let requests = 0;
    setObsidianService(
      new ObsidianService(makeTestConfig(), async () => {
        requests++;
        return mockResponse(JSON.stringify({ tags: [{ name: 'a', count: 5 }] }), { status: 200 });
      }),
    );

    const searchCursor = encodeCursor({ offset: 10, limit: 10 });
    const listNotesCursor = encodeCursor({
      offset: 10,
      limit: 10,
      tool: 'list_notes',
      root: '',
      depth: 2,
      frames: [{ d: '', dp: 1 }],
    });
    const regexCursor = encodeCursor({
      offset: 2,
      limit: 2,
      tool: 'list_tags',
      nameRegex: '^work',
    });
    const minCountCursor = encodeCursor({
      offset: 2,
      limit: 2,
      tool: 'list_tags',
      minCount: 3,
    });

    for (const [label, input] of [
      ['malformed', { cursor: 'not-base64-json' }],
      ['search_notes cursor', { cursor: searchCursor }],
      ['list_notes cursor', { cursor: listNotesCursor }],
      ['nameRegex mismatch', { cursor: regexCursor, nameRegex: '^other' }],
      ['nameRegex dropped', { cursor: regexCursor }],
      ['minCount mismatch', { cursor: minCountCursor, minCount: 5 }],
      ['minCount dropped', { cursor: minCountCursor }],
    ] as Array<[string, Record<string, unknown>]>) {
      const err = await contractErrorOf(obsidianListTags, input);
      expect(err, label).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_cursor' },
      });
    }
    expect(requests).toBe(0);

    // minCount: 0 matches a cursor minted with minCount omitted (#110 equivalence).
    const noMinCountCursor = encodeCursor({ offset: 0, limit: 2, tool: 'list_tags' });
    const ok = await runToolContract(obsidianListTags, { cursor: noMinCountCursor, minCount: 0 });
    expect(ok.isError).toBeFalsy();
    expect(requests).toBe(1);
  });

  it('treats exact cursor: "" as unset (matching omitted cursor) while rejecting whitespace-only cursor with 0 upstream requests', async () => {
    let requests = 0;
    setObsidianService(
      new ObsidianService(makeTestConfig(), async () => {
        requests++;
        return mockResponse(
          JSON.stringify({
            tags: [
              { name: 'alpha', count: 5 },
              { name: 'beta', count: 3 },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );

    const omitted = await runToolContract(obsidianListTags, { limit: 1 });
    const empty = await runToolContract(obsidianListTags, { limit: 1, cursor: '' });
    expect(empty.isError).toBeFalsy();
    expect(empty.structuredContent).toEqual(omitted.structuredContent);
    expect(empty.content).toEqual(omitted.content);
    expect(requests).toBe(2);

    const wsErr = await contractErrorOf(obsidianListTags, { cursor: '   ' });
    expect(wsErr).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_cursor' },
    });
    expect(requests).toBe(2);
  });
});
