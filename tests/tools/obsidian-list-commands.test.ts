/**
 * @fileoverview Handler, pagination, and clamping tests for
 * obsidian_list_commands.
 * @module tests/tools/obsidian-list-commands.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { encodeCursor } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { limitClampedCounter } from '@/mcp-server/tools/definitions/_shared/limit.js';
import {
  buildListCommandsTool,
  obsidianListCommands,
} from '@/mcp-server/tools/definitions/obsidian-list-commands.tool.js';
import { obsidianListNotes } from '@/mcp-server/tools/definitions/obsidian-list-notes.tool.js';
import { obsidianListTags } from '@/mcp-server/tools/definitions/obsidian-list-tags.tool.js';
import { obsidianSearchNotes } from '@/mcp-server/tools/definitions/obsidian-search-notes.tool.js';
import { ObsidianService, setObsidianService } from '@/services/obsidian/obsidian-service.js';
import { contractErrorOf, makeTestConfig, mockResponse, setupHarness } from '../helpers.js';

const harness = setupHarness();

const textOfRes = (res: Awaited<ReturnType<typeof runToolContract>>) =>
  res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

describe('obsidian_list_commands', () => {
  it('returns the upstream command list sorted by id with totalCount and default limit', async () => {
    harness
      .current()
      .pool.intercept({ path: '/commands/', method: 'GET' })
      .reply(
        200,
        {
          commands: [
            { id: 'workspace:close-tab', name: 'Close tab' },
            { id: 'editor:save-file', name: 'Save current file' },
          ],
        },
        { headers: { 'content-type': 'application/json' } },
      );

    const out = await obsidianListCommands.handler(
      obsidianListCommands.input.parse({}),
      createMockContext({ errors: obsidianListCommands.errors }),
    );
    expect(out.commands).toEqual([
      { id: 'editor:save-file', name: 'Save current file' },
      { id: 'workspace:close-tab', name: 'Close tab' },
    ]);
    expect(out.totalCount).toBe(2);
    expect(out.nextCursor).toBeUndefined();
    expect(out.appliedFilters).toEqual({ limit: 200 });
  });

  it('applies nameRegex to keep only matching commands by display name, sorted by id ascending', async () => {
    harness
      .current()
      .pool.intercept({ path: '/commands/', method: 'GET' })
      .reply(
        200,
        {
          commands: [
            {
              id: 'templater-obsidian:new-template',
              name: 'Templater: Create new note from template',
            },
            {
              id: 'templater-obsidian:insert-template',
              name: 'Templater: Open insert template modal',
            },
            { id: 'editor:save-file', name: 'Save current file' },
          ],
        },
        { headers: { 'content-type': 'application/json' } },
      );

    const out = await obsidianListCommands.handler(
      obsidianListCommands.input.parse({ nameRegex: '^Templater' }),
      createMockContext({ errors: obsidianListCommands.errors }),
    );
    expect(out.commands).toEqual([
      { id: 'templater-obsidian:insert-template', name: 'Templater: Open insert template modal' },
      { id: 'templater-obsidian:new-template', name: 'Templater: Create new note from template' },
    ]);
    expect(out.totalCount).toBe(2);
    expect(out.appliedFilters).toEqual({ nameRegex: '^Templater', limit: 200 });
  });

  it('returns an empty list with appliedFilters echoed and enrichment notice when nameRegex excludes everything', async () => {
    harness
      .current()
      .pool.intercept({ path: '/commands/', method: 'GET' })
      .reply(
        200,
        { commands: [{ id: 'editor:save-file', name: 'Save current file' }] },
        { headers: { 'content-type': 'application/json' } },
      );

    const ctx = createMockContext({ errors: obsidianListCommands.errors });
    const out = await obsidianListCommands.handler(
      obsidianListCommands.input.parse({ nameRegex: '^nothing-matches$' }),
      ctx,
    );
    expect(out.commands).toEqual([]);
    expect(out.totalCount).toBe(0);
    expect(out.appliedFilters).toEqual({ nameRegex: '^nothing-matches$', limit: 200 });
    expect(getEnrichment(ctx).notice).toContain('nameRegex=`^nothing-matches$`');
  });

  it('throws regex_invalid (ValidationError) when nameRegex is not valid', async () => {
    await expect(
      obsidianListCommands.handler(
        obsidianListCommands.input.parse({ nameRegex: '[' }),
        createMockContext({ errors: obsidianListCommands.errors }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'regex_invalid' },
    });
  });

  /**
   * Command display names are plugin-authored and `nameRegex` runs against
   * each one, so a catastrophic-backtracking pattern must be rejected
   * statically. No `/commands/` intercept is registered: a handler that
   * reached the upstream would fail with "No mock intercept" instead.
   */
  it('throws regex_unsafe (ValidationError) for a catastrophic-backtracking nameRegex before listing', async () => {
    await expect(
      obsidianListCommands.handler(
        obsidianListCommands.input.parse({ nameRegex: '^(a+)+$' }),
        createMockContext({ errors: obsidianListCommands.errors }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'regex_unsafe', nameRegex: '^(a+)+$' },
    });
  });
});

describe('obsidian_list_commands / format()', () => {
  const textOf = (result: Parameters<NonNullable<typeof obsidianListCommands.format>>[0]) =>
    (obsidianListCommands.format!(result)[0] as { text: string }).text;

  it('renders totalCount, limit, and id + name for each command', () => {
    expect(
      textOf({
        commands: [
          { id: 'a:b', name: 'A B' },
          { id: 'c:d', name: 'C D' },
        ],
        totalCount: 2,
        appliedFilters: { limit: 200 },
      }),
    ).toBe(['**2 of 2 commands** · limit=200', '', '- `a:b` — A B', '- `c:d` — C D'].join('\n'));
  });

  it('echoes active nameRegex, totalCount, limit, and nextCursor in the header', () => {
    expect(
      textOf({
        commands: [{ id: 'templater-obsidian:new-template', name: 'Templater: New note' }],
        totalCount: 5,
        nextCursor: 'tok123',
        appliedFilters: { nameRegex: '^Templater', limit: 1 },
      }),
    ).toBe(
      [
        '**1 of 5 commands** · nameRegex=`^Templater` · limit=1',
        '_Next page cursor: `tok123`_',
        '',
        '- `templater-obsidian:new-template` — Templater: New note',
      ].join('\n'),
    );
  });

  it('renders a zero-count header with filters when no commands matched', () => {
    expect(
      textOf({
        commands: [],
        totalCount: 0,
        appliedFilters: { nameRegex: '^nothing-matches$', limit: 200 },
      }),
    ).toBe('**0 of 0 commands** · nameRegex=`^nothing-matches$` · limit=200');
  });
});

describe('obsidian_list_commands / #196 pagination, clamping, and #191 blank cursor', () => {
  afterEach(() => {
    setObsidianService(undefined);
    vi.restoreAllMocks();
  });

  it('sorts commands deterministically by id ascending (code-unit order) and reports totalCount and appliedFilters.limit', async () => {
    harness
      .current()
      .pool.intercept({ path: '/commands/', method: 'GET' })
      .reply(
        200,
        {
          commands: [
            { id: 'workspace:close-tab', name: 'Close tab' },
            { id: 'app:go-back', name: 'Navigate back' },
            { id: 'Editor:upper', name: 'Upper prefix' },
            { id: 'editor:save-file', name: 'Save current file' },
          ],
        },
        { headers: { 'content-type': 'application/json' } },
      );

    const res = await runToolContract(obsidianListCommands, {});
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      commands: [
        { id: 'Editor:upper', name: 'Upper prefix' },
        { id: 'app:go-back', name: 'Navigate back' },
        { id: 'editor:save-file', name: 'Save current file' },
        { id: 'workspace:close-tab', name: 'Close tab' },
      ],
      totalCount: 4,
      appliedFilters: { limit: 200 },
    });
  });

  it('defaults to limit 200 and emits truncated enrichment and nextCursor on both surfaces when more commands remain', async () => {
    const all = Array.from({ length: 260 }, (_, i) => ({
      id: `cmd:${String(259 - i).padStart(3, '0')}`,
      name: `Command ${259 - i}`,
    }));
    harness
      .current()
      .pool.intercept({ path: '/commands/', method: 'GET' })
      .reply(200, { commands: all }, { headers: { 'content-type': 'application/json' } });

    const res = await runToolContract(obsidianListCommands, {});
    expect(res.isError).toBeFalsy();
    const s = res.structuredContent as {
      commands: Array<{ id: string }>;
      totalCount?: number;
      nextCursor?: string;
      truncated?: boolean;
      shown?: number;
      cap?: number;
      notice?: string;
    };
    expect(s.commands).toHaveLength(200);
    expect(s.commands[0]?.id).toBe('cmd:000');
    expect(s.commands.at(-1)?.id).toBe('cmd:199');
    expect(s.totalCount).toBe(260);
    expect(s.nextCursor).toEqual(expect.any(String));
    expect(s.truncated).toBe(true);
    expect(s.shown).toBe(200);
    expect(s.cap).toBe(200);
    expect(s.notice).toContain('200 of 260');
    expect(s.notice).toContain('raise `limit` (max 1000)');

    const text = textOfRes(res);
    expect(text).toContain('**200 of 260 commands** · limit=200');
    expect(text).toContain(`_Next page cursor: \`${s.nextCursor}\`_`);
    expect(text).toContain('**truncated:** true\n**shown:** 200\n**cap:** 200');
    expect(text).toContain('Showing 200 of 260 matching commands.');
  });

  it('pages across sorted commands, inherits cursor limit, honors explicit overrides (including default 200), and omits nextCursor on an exact final page', async () => {
    const all = Array.from({ length: 6 }, (_, i) => ({
      id: `cmd:${5 - i}`,
      name: `Command ${5 - i}`,
    }));
    for (let i = 0; i < 4; i++) {
      harness
        .current()
        .pool.intercept({ path: '/commands/', method: 'GET' })
        .reply(200, { commands: all });
    }

    // Page 1: limit 2 -> [cmd:0, cmd:1]
    const p1 = await runToolContract(obsidianListCommands, { limit: 2 });
    expect(p1.isError).toBeFalsy();
    const s1 = p1.structuredContent as {
      commands: Array<{ id: string }>;
      totalCount: number;
      nextCursor?: string;
      truncated?: boolean;
      notice?: string;
      appliedFilters: { limit: number };
    };
    expect(s1.commands.map((c) => c.id)).toEqual(['cmd:0', 'cmd:1']);
    expect(s1.totalCount).toBe(6);
    expect(s1.truncated).toBe(true);
    expect(s1.appliedFilters.limit).toBe(2);
    expect(s1.nextCursor).toEqual(expect.any(String));

    // Page 2: omit limit -> inherits cursor limit 2 -> [cmd:2, cmd:3]
    const p2 = await runToolContract(obsidianListCommands, { cursor: s1.nextCursor });
    expect(p2.isError).toBeFalsy();
    const s2 = p2.structuredContent as typeof s1;
    expect(s2.commands.map((c) => c.id)).toEqual(['cmd:2', 'cmd:3']);
    expect(s2.appliedFilters.limit).toBe(2);
    expect(s2.truncated).toBe(true);
    expect(s2.notice).toContain('offset 2');
    expect(s2.nextCursor).toEqual(expect.any(String));

    // Page 3: exact-multiple final page (2 remaining, inherited limit 2) -> no nextCursor, no truncated
    const p3 = await runToolContract(obsidianListCommands, { cursor: s2.nextCursor });
    expect(p3.isError).toBeFalsy();
    const s3 = p3.structuredContent as typeof s1;
    expect(s3.commands.map((c) => c.id)).toEqual(['cmd:4', 'cmd:5']);
    expect(s3.totalCount).toBe(6);
    expect(s3.nextCursor).toBeUndefined();
    expect(s3.truncated).toBeUndefined();

    // Explicit override with default 200 on page 2 overrides cursor's limit (2).
    const pOverride = await runToolContract(obsidianListCommands, {
      cursor: s1.nextCursor,
      limit: 200,
    });
    expect(pOverride.isError).toBeFalsy();
    const sOverride = pOverride.structuredContent as typeof s1;
    expect(sOverride.commands.map((c) => c.id)).toEqual(['cmd:2', 'cmd:3', 'cmd:4', 'cmd:5']);
    expect(sOverride.appliedFilters.limit).toBe(200);
    expect(sOverride.nextCursor).toBeUndefined();
    expect(sOverride.truncated).toBeUndefined();
  });

  it('surfaces distinct structured notices on both surfaces for empty vault, filtered-empty, and past-end offset', async () => {
    // Empty vault
    harness
      .current()
      .pool.intercept({ path: '/commands/', method: 'GET' })
      .reply(200, { commands: [] });
    const emptyRes = await runToolContract(obsidianListCommands, {});
    expect(emptyRes.isError).toBeFalsy();
    expect(emptyRes.structuredContent).toMatchObject({
      commands: [],
      totalCount: 0,
      appliedFilters: { limit: 200 },
      notice: 'No commands available in the active Obsidian instance.',
    });
    expect(textOfRes(emptyRes)).toContain('No commands available in the active Obsidian instance.');

    // Filtered-empty
    harness
      .current()
      .pool.intercept({ path: '/commands/', method: 'GET' })
      .reply(200, { commands: [{ id: 'editor:save-file', name: 'Save current file' }] });
    const filteredRes = await runToolContract(obsidianListCommands, { nameRegex: '^nope$' });
    expect(filteredRes.isError).toBeFalsy();
    const filteredStructured = filteredRes.structuredContent as {
      totalCount: number;
      notice?: string;
    };
    expect(filteredStructured.totalCount).toBe(0);
    expect(filteredStructured.notice).toContain('nameRegex=`^nope$`');
    expect(textOfRes(filteredRes)).toContain('nameRegex=`^nope$`');

    // Past-end offset (singular: 1 matching command)
    harness
      .current()
      .pool.intercept({ path: '/commands/', method: 'GET' })
      .reply(200, { commands: [{ id: 'editor:save-file', name: 'Save current file' }] });
    const pastCursor = encodeCursor({ offset: 50, limit: 10, tool: 'list_commands' });
    const pastRes = await runToolContract(obsidianListCommands, { cursor: pastCursor });
    expect(pastRes.isError).toBeFalsy();
    expect(pastRes.structuredContent).toMatchObject({
      commands: [],
      totalCount: 1,
      appliedFilters: { limit: 10 },
      notice: expect.stringContaining('offset 50'),
    });
    expect(pastRes.structuredContent).not.toHaveProperty('nextCursor');
    expect((pastRes.structuredContent as { notice: string }).notice).toContain(
      '1 matching command',
    );
    expect(textOfRes(pastRes)).toContain('offset 50');
    expect(textOfRes(pastRes)).toMatch(/omit `cursor`/i);
  });

  it('clamps limit above 1_000, increments obsidian.limit.clamped, composes notices, omits raise-limit at cap, and rejects when clampLimits is false', async () => {
    const counterSpy = vi.spyOn(limitClampedCounter, 'add');

    // Empty vault + over-cap limit: clamp notice composes with empty notice.
    harness
      .current()
      .pool.intercept({ path: '/commands/', method: 'GET' })
      .reply(200, { commands: [] });
    const emptyRes = await runToolContract(obsidianListCommands, { limit: 1_500 });
    expect(emptyRes.isError).toBeFalsy();
    const emptyStructured = emptyRes.structuredContent as {
      appliedFilters: { limit: number };
      notice?: string;
    };
    expect(emptyStructured.appliedFilters.limit).toBe(1_000);
    expect(emptyStructured.notice).toContain('1500');
    expect(emptyStructured.notice).toContain('1000');
    expect(emptyStructured.notice).toContain('No commands available');
    expect(counterSpy).toHaveBeenCalledWith(1, { 'mcp.tool.name': 'obsidian_list_commands' });

    // >1_000 commands + over-cap limit: clamp notice composes with truncation guidance omitting "raise `limit`".
    const huge = Array.from({ length: 1_002 }, (_, i) => ({
      id: `cmd:${String(i).padStart(4, '0')}`,
      name: `Command ${i}`,
    }));
    harness
      .current()
      .pool.intercept({ path: '/commands/', method: 'GET' })
      .reply(200, { commands: huge });
    const hugeRes = await runToolContract(obsidianListCommands, { limit: 2_000 });
    expect(hugeRes.isError).toBeFalsy();
    const hugeStructured = hugeRes.structuredContent as {
      commands: unknown[];
      totalCount: number;
      nextCursor?: string;
      truncated?: boolean;
      notice?: string;
      appliedFilters: { limit: number };
    };
    expect(hugeStructured.commands).toHaveLength(1_000);
    expect(hugeStructured.totalCount).toBe(1_002);
    expect(hugeStructured.appliedFilters.limit).toBe(1_000);
    expect(hugeStructured.truncated).toBe(true);
    expect(hugeStructured.nextCursor).toEqual(expect.any(String));
    expect(hugeStructured.notice).toContain('2000');
    expect(hugeStructured.notice).toContain('nextCursor');
    expect(hugeStructured.notice).not.toMatch(/raise `limit`/i);

    // Strict mode (clampLimits: false) rejects limit=1_001 with 0 upstream requests, and limit=0 fails both modes.
    const strict = buildListCommandsTool({ clampLimits: false });
    expect(() => strict.input.parse({ limit: 0 })).toThrow();
    expect(() => obsidianListCommands.input.parse({ limit: 0 })).toThrow();
    let requests = 0;
    setObsidianService(
      new ObsidianService(makeTestConfig(), async () => {
        requests++;
        return mockResponse(JSON.stringify({ commands: [] }), { status: 200 });
      }),
    );
    const rejected = await runToolContract(strict, { limit: 1_001 });
    expect(rejected.isError).toBe(true);
    expect(requests).toBe(0);
  });

  it('treats exact cursor: "" as unset, keeps cursor schema optional string, and rejects whitespace-only/malformed/cross-tool/filter-mismatched cursors with 0 upstream requests (both directions)', async () => {
    const jsonSchema = z.toJSONSchema(obsidianListCommands.input) as {
      properties?: Record<string, { type?: string }>;
      required?: string[];
    };
    expect(jsonSchema.properties?.cursor?.type).toBe('string');
    expect(jsonSchema.required ?? []).not.toContain('cursor');
    expect(obsidianListCommands.enrichment?.notice?.description ?? '').not.toContain('ctx.');

    let requests = 0;
    setObsidianService(
      new ObsidianService(makeTestConfig(), async () => {
        requests++;
        return mockResponse(
          JSON.stringify({
            commands: [
              { id: 'a:one', name: 'Alpha' },
              { id: 'b:two', name: 'Beta' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );

    const omitted = await runToolContract(obsidianListCommands, { limit: 1 });
    const empty = await runToolContract(obsidianListCommands, { limit: 1, cursor: '' });
    expect(empty.isError).toBeFalsy();
    expect(empty.structuredContent).toEqual(omitted.structuredContent);
    expect(empty.content).toEqual(omitted.content);
    expect(requests).toBe(2);

    const listCommandsCursor = (omitted.structuredContent as { nextCursor: string }).nextCursor;
    const searchCursor = encodeCursor({ offset: 1, limit: 1 });
    const listTagsCursor = encodeCursor({ offset: 1, limit: 1, tool: 'list_tags' });
    const listNotesCursor = encodeCursor({
      offset: 1,
      limit: 1,
      tool: 'list_notes',
      root: '',
      depth: 2,
      frames: [{ d: '', dp: 1 }],
    });
    const regexCursor = encodeCursor({
      offset: 1,
      limit: 1,
      tool: 'list_commands',
      nameRegex: '^Alpha',
    });
    const badRegexFieldCursor = encodeCursor({
      offset: 1,
      limit: 1,
      tool: 'list_commands',
      nameRegex: 123,
    });

    const reqsBeforeBad = requests;
    for (const [label, input] of [
      ['whitespace-only', { cursor: '   ' }],
      ['malformed', { cursor: 'not-base64-json' }],
      ['search_notes cursor', { cursor: searchCursor }],
      ['list_tags cursor', { cursor: listTagsCursor }],
      ['list_notes cursor', { cursor: listNotesCursor }],
      ['nameRegex mismatch', { cursor: regexCursor, nameRegex: '^Beta' }],
      ['nameRegex dropped', { cursor: regexCursor }],
      ['malformed nameRegex in cursor', { cursor: badRegexFieldCursor }],
    ] as Array<[string, Record<string, unknown>]>) {
      const err = await contractErrorOf(obsidianListCommands, input);
      expect(err, label).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_cursor' },
      });
    }

    // Reverse direction: a minted list_commands cursor is rejected by every sibling paged tool with 0 upstream requests.
    for (const [label, err] of [
      [
        'list_notes rejects list_commands cursor',
        await contractErrorOf(obsidianListNotes, { cursor: listCommandsCursor }),
      ],
      [
        'list_tags rejects list_commands cursor',
        await contractErrorOf(obsidianListTags, { cursor: listCommandsCursor }),
      ],
      [
        'search_notes rejects list_commands cursor',
        await contractErrorOf(obsidianSearchNotes, {
          mode: 'text',
          query: 'x',
          cursor: listCommandsCursor,
        }),
      ],
    ] as const) {
      expect(err, label).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_cursor' },
      });
    }
    expect(requests).toBe(reqsBeforeBad);
  });
});
