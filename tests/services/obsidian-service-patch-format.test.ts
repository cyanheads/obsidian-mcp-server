/**
 * @fileoverview Markdown-patch format negotiation in ObsidianService. The
 * plugin's `GET /` version picks the wire format once per service: Local REST
 * API 5.x and later get markdown-patch 2.0 (a JSON instruction body, array
 * heading targets, the nested document map), 4.x keeps the 1.x header
 * protocol. Fixtures are the shapes plugin 5.2.0 and markdown-patch 2.0.0
 * send, recorded live.
 * @module tests/services/obsidian-service-patch-format.test
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ObsidianFetch, ObsidianService } from '@/services/obsidian/obsidian-service.js';
import type { PatchInstruction } from '@/services/obsidian/types.js';
import {
  type DispatchOpts,
  documentMapV2,
  type HeadingTree,
  instructionOf,
  type MockResponse,
  makeTestConfig,
  mockResponse,
  nodeFetchRejection,
  noteJson,
  rejectionOf,
  repeatKey,
  sequencedFetch,
  servePluginVersion,
  setupHarness,
  type TestHarness,
} from '../helpers.js';

const harness = setupHarness();
let pool: TestHarness['pool'];
let service: ObsidianService;
let ctx: Context;

beforeEach(() => {
  pool = harness.current().pool;
  service = harness.current().service;
  ctx = createMockContext();
});

const NOTE = { type: 'path', path: 'N.md' } as const;
const INSTRUCTION_CT = 'application/vnd.olrapi.patch-instruction+json';
const MAP_ACCEPT = 'application/vnd.olrapi.document-map+json';

function lower(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
}

/** Record every PATCH to `N.md` and answer 200. */
function capturePatches(): DispatchOpts[] {
  const seen: DispatchOpts[] = [];
  const reply = (opts: DispatchOpts) => {
    seen.push(opts);
    return { statusCode: 200, data: '' };
  };
  for (let i = 0; i < 4; i++) pool.intercept({ path: '/vault/N.md', method: 'PATCH' }).reply(reply);
  return seen;
}

/** Answer the 2.0 document-map read a heading write makes, asserting its format pin. */
function serveMapV2(headings: Parameters<typeof documentMapV2>[0]): void {
  pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply((opts) => {
    const h = lower(opts.headers);
    expect(h.accept).toBe(MAP_ACCEPT);
    expect(h['markdown-patch-version']).toBe('2');
    return { statusCode: 200, data: documentMapV2(headings) };
  });
}

/**
 * Answer one note read (the note+json a heading write fetches once, for its
 * link definitions, list continuation, and heading levels), and count it: a
 * second read finds no intercept and fails the call.
 */
function serveNote(content: string): { reads: number } {
  const served = { reads: 0 };
  pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply((opts) => {
    expect(lower(opts.headers).accept).toBe('application/vnd.olrapi.note+json');
    served.reads++;
    return { statusCode: 200, data: noteJson('N.md', content) };
  });
  return served;
}

const heading = (target: string, extra: Partial<PatchInstruction> = {}): PatchInstruction => ({
  operation: 'append',
  targetType: 'heading',
  target,
  contentType: 'markdown',
  ...extra,
});

describe('markdown-patch 2.0 on Local REST API 5.x', () => {
  it('sends a heading write as a JSON instruction with an array target', async () => {
    servePluginVersion(pool, '5.2.0');
    serveMapV2({ Top: { Child: {} } });
    serveNote('# Top\n## Child\n');
    const patches = capturePatches();

    await expect(service.patchNote(ctx, NOTE, 'Hello', heading('Top::Child'))).resolves.toBe(
      'Top::Child',
    );

    expect(patches).toHaveLength(1);
    const [patch] = patches;
    const h = lower(patch?.headers ?? {});
    expect(h['content-type']).toBe(INSTRUCTION_CT);
    expect(h['markdown-patch-version']).toBe('2');
    for (const legacy of ['operation', 'target-type', 'target', 'target-delimiter']) {
      expect(h[legacy]).toBeUndefined();
    }
    expect(instructionOf(patch as DispatchOpts)).toEqual({
      targetType: 'heading',
      target: ['Top', 'Child'],
      operation: 'append',
      content: 'Hello',
      rejectIfContentPreexists: true,
    });
  });

  it('expands a bare leaf, then targets the resolved path as an array', async () => {
    servePluginVersion(pool, '5.2.0');
    serveMapV2({ Top: { Child: {} }, '': { Untitled: {} } });
    serveNote('# Top\n## Child\n#\n## Untitled\n');
    const patches = capturePatches();

    await expect(service.patchNote(ctx, NOTE, 'x', heading('Untitled'))).resolves.toBe(
      '::Untitled',
    );
    expect(instructionOf(patches[0] as DispatchOpts).target).toEqual(['', 'Untitled']);
  });

  it('carries the option flags a 2.0 instruction has, and drops Trim-Target-Whitespace', async () => {
    servePluginVersion(pool, '5.2.0');
    const patches = capturePatches();

    await service.patchNote(ctx, NOTE, 'pre ', {
      operation: 'prepend',
      targetType: 'block',
      target: 'abc123',
      contentType: 'markdown',
      createTargetIfMissing: true,
      applyIfContentPreexists: true,
      trimTargetWhitespace: true,
    });

    expect(instructionOf(patches[0] as DispatchOpts)).toEqual({
      targetType: 'block',
      target: 'abc123',
      operation: 'prepend',
      content: 'pre ',
      createTargetIfMissing: true,
    });
  });

  it.each([
    ['a JSON string', 'json', '"Bye"', 'Bye'],
    ['a JSON list', 'json', '["a","b"]', ['a', 'b']],
    ['a JSON object', 'json', '{"x":1,"y":[true,null]}', { x: 1, y: [true, null] }],
    ['markdown text', 'markdown', 'plain', 'plain'],
  ] as const)(
    'sends a frontmatter write of %s as the structured `value`',
    async (_l, contentType, content, value) => {
      servePluginVersion(pool, '5.2.0');
      const patches = capturePatches();

      await service.patchNote(ctx, NOTE, content, {
        operation: 'replace',
        targetType: 'frontmatter',
        target: 'title',
        contentType,
        createTargetIfMissing: true,
      });

      expect(instructionOf(patches[0] as DispatchOpts)).toEqual({
        targetType: 'frontmatter',
        target: 'title',
        operation: 'replace',
        value,
        createTargetIfMissing: true,
        rejectIfContentPreexists: true,
      });
    },
  );

  it.each([
    ['one row', '["c","d"]', [['c', 'd']]],
    [
      'several rows',
      '[["c","d"],["e","f"]]',
      [
        ['c', 'd'],
        ['e', 'f'],
      ],
    ],
  ])('sends table rows (%s) as a 2-D `value`', async (_l, content, value) => {
    servePluginVersion(pool, '5.2.0');
    serveNote('| a | b |\n| - | - |\n| c | d | ^tbl\n');
    const patches = capturePatches();

    await service.patchNote(ctx, NOTE, content, {
      operation: 'append',
      targetType: 'block',
      target: 'tbl',
      contentType: 'json',
    });

    expect(instructionOf(patches[0] as DispatchOpts).value).toEqual(value);
  });

  it('rejects `json` content that does not parse, before any PATCH', async () => {
    servePluginVersion(pool, '5.2.0');

    const err = await rejectionOf(
      service.patchNote(ctx, NOTE, 'draft', {
        operation: 'replace',
        targetType: 'frontmatter',
        target: 'status',
        contentType: 'json',
      }),
    );
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.message).toContain('not valid JSON');
  });

  /**
   * markdown-patch 2.0 reads `#` levels in heading content as relative to the
   * section they land in; 1.x writes them as given. The service rewrites them
   * so the note gets the levels the caller wrote.
   */
  describe('heading levels inside heading content', () => {
    it('rewrites absolute levels to the section-relative ones 2.0 reads', async () => {
      servePluginVersion(pool, '5.2.0');
      serveMapV2({ Top: { Child: {} } });
      serveNote('# Top\nintro\n\n## Child\n- a\n');
      const patches = capturePatches();

      await service.patchNote(
        ctx,
        NOTE,
        '### Sub\ntext\n\n#### Deeper ##\n',
        heading('Top::Child'),
      );

      expect(instructionOf(patches[0] as DispatchOpts).content).toBe(
        '# Sub\ntext\n\n## Deeper ##\n',
      );
    });

    it('reads the section level from the note, not from the path depth', async () => {
      // # A / ### C — `A::C` is one level down the path but level 3 in the note.
      servePluginVersion(pool, '5.2.0');
      serveMapV2({ A: { C: {} } });
      serveNote('---\ntitle: x\n---\n# A\n### C\nbody\n');
      const patches = capturePatches();

      await service.patchNote(ctx, NOTE, '#### D\nx\n', heading('A::C'));

      expect(instructionOf(patches[0] as DispatchOpts).content).toBe('# D\nx\n');
    });

    it('bases a created section on its deepest existing ancestor plus the missing levels', async () => {
      servePluginVersion(pool, '5.2.0');
      serveMapV2({ Top: {} });
      serveNote('# Top\nbody\n');
      const patches = capturePatches();

      await service.patchNote(
        ctx,
        NOTE,
        '#### Deeper\nx\n',
        heading('Top::New::Newer', { createTargetIfMissing: true }),
      );

      // `# Top` is level 1, so `New` is created at 2 and `Newer` at 3.
      expect(instructionOf(patches[0] as DispatchOpts).content).toBe('# Deeper\nx\n');
    });

    it('bases a created top-level section on level 1', async () => {
      servePluginVersion(pool, '5.2.0');
      serveMapV2({ Top: {} });
      serveNote('# Top\nbody\n');
      const patches = capturePatches();

      await service.patchNote(
        ctx,
        NOTE,
        '## Sub\nx\n',
        heading('Fresh', { createTargetIfMissing: true }),
      );

      expect(instructionOf(patches[0] as DispatchOpts).content).toBe('# Sub\nx\n');
    });

    it('rejects content carrying a heading at or above the section level, before any PATCH', async () => {
      servePluginVersion(pool, '5.2.0');
      serveMapV2({ Top: { Child: {} } });
      serveNote('# Top\n## Child\nbody\n');
      // No PATCH intercept: a write would surface "No mock intercept".

      const err = await rejectionOf(
        service.patchNote(ctx, NOTE, 'text\n\n## Peer\nmore\n', heading('Top::Child')),
      );
      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.message).toContain("'## Peer'");
      expect(err.message).toContain('Top::Child');
      expect(err.data).toMatchObject({
        path: 'N.md',
        recovery: { hint: expect.stringContaining('Top') },
      });
    });

    it('leaves a section the write would not create to the plugin, which reports it missing', async () => {
      servePluginVersion(pool, '5.2.0');
      serveMapV2({ Top: { Child: {} } });
      serveNote('# Top\n## Child\nbody\n');
      let sent = '';
      pool.intercept({ path: '/vault/N.md', method: 'PATCH' }).reply((opts) => {
        sent = String(instructionOf(opts).content);
        return {
          statusCode: 404,
          data: { message: 'could not resolve heading target ["Top","Nope"]', errorCode: 40400 },
        };
      });

      await expect(
        service.patchNote(ctx, NOTE, '## Peer\nmore\n', heading('Top::Nope')),
      ).rejects.toMatchObject({ data: { reason: 'section_target_missing' } });
      expect(sent).toBe('## Peer\nmore\n');
    });

    it.each([
      ['plain text', 'just text\n'],
      ['a `#` line inside a fence', '```\n## not a heading\n```\n'],
      ['a setext heading, which 2.0 does not re-level', 'Sub\n---\ntext\n'],
      ['a hashtag', '#tag and more\n'],
    ])('sends %s as written, from the one note read the write makes', async (_l, content) => {
      servePluginVersion(pool, '5.2.0');
      serveMapV2({ Top: { Child: {} } });
      const note = serveNote('# Top\n## Child\nbody\n');
      const patches = capturePatches();

      await service.patchNote(ctx, NOTE, content, heading('Top::Child'));

      expect(instructionOf(patches[0] as DispatchOpts).content).toBe(content);
      expect(note.reads).toBe(1);
    });

    it('leaves block content alone — 2.0 splices it literally', async () => {
      servePluginVersion(pool, '5.2.0');
      const patches = capturePatches();

      await service.patchNote(ctx, NOTE, '\n## Heading\n', {
        operation: 'append',
        targetType: 'block',
        target: 'p1',
        contentType: 'markdown',
      });

      expect(instructionOf(patches[0] as DispatchOpts).content).toBe('\n## Heading\n');
    });
  });

  describe('the #137 repeat check reads the same 2.0 map', () => {
    it('rejects a repeated path without sending a PATCH', async () => {
      servePluginVersion(pool, '5.2.0');
      serveMapV2({ Root: { Dup: {}, [repeatKey('Dup', 1)]: {} } });

      await expect(service.patchNote(ctx, NOTE, 'x', heading('Root::Dup'))).rejects.toMatchObject({
        code: JsonRpcErrorCode.Conflict,
        data: { reason: 'ambiguous_section', candidates: ['Root::Dup', 'Root::Dup'] },
      });
    });
  });

  describe('2.0 failure responses', () => {
    it('classifies a 404 naming an unresolved target as section_target_missing', async () => {
      servePluginVersion(pool, '5.2.0');
      serveMapV2({ Top: {} });
      pool.intercept({ path: '/vault/N.md', method: 'PATCH' }).reply(404, {
        message: 'Not Found\ncould not resolve heading target ["Top","Nope"]',
        errorCode: 40400,
      });

      await expect(service.patchNote(ctx, NOTE, 'x', heading('Top::Nope'))).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: expect.stringContaining('Section target not found in N.md'),
        data: { reason: 'section_target_missing' },
      });
    });

    it('keeps a bare 404 on the PATCH as note_missing', async () => {
      servePluginVersion(pool, '5.2.0');
      pool
        .intercept({ path: '/vault/N.md', method: 'PATCH' })
        .reply(404, { message: 'Not Found', errorCode: 40400 });

      await expect(
        service.patchNote(ctx, NOTE, 'x', {
          operation: 'append',
          targetType: 'block',
          target: 'p1',
          contentType: 'markdown',
        }),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'note_missing' },
      });
    });

    it('classifies the 409 for preexisting content as content_preexists', async () => {
      servePluginVersion(pool, '5.2.0');
      serveMapV2({ Top: {} });
      serveNote('# Top\nSee - a.\n');
      pool.intercept({ path: '/vault/N.md', method: 'PATCH' }).reply(409, {
        message: 'Conflict\nthe target already contains the content to append',
        errorCode: 40900,
      });

      await expect(service.patchNote(ctx, NOTE, '- a', heading('Top'))).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: expect.stringContaining('already appears at the target'),
        data: { reason: 'content_preexists' },
      });
    });
  });

  describe('document map', () => {
    it('reads the 2.0 map and flattens it to the `::`-joined list the 1.x map carried', async () => {
      servePluginVersion(pool, '5.2.0');
      pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply((opts) => {
        const h = lower(opts.headers);
        expect(h.accept).toBe(MAP_ACCEPT);
        expect(h['markdown-patch-version']).toBe('2');
        return {
          statusCode: 200,
          data: {
            version: '9eb810',
            frontmatterFields: ['title', 'tags'],
            headings: {
              Top: { Child: { Deep: {} }, Sibling: {}, [repeatKey('Child', 1)]: {} },
              '': { Untitled: {} },
              Other: {},
            },
            blocks: ['blk1', 'blk2', repeatKey('blk1', 1)],
          },
        };
      });

      await expect(service.getDocumentMap(ctx, NOTE)).resolves.toEqual({
        headings: ['Top', 'Top::Child', 'Top::Child::Deep', 'Top::Sibling', '::Untitled', 'Other'],
        blocks: ['blk1', 'blk2'],
        frontmatterFields: ['title', 'tags'],
      });
    });

    it('orders integer-like block ids and fields first, as the 1.x map did, and headings as the note', async () => {
      servePluginVersion(pool, '5.2.0');
      pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply(200, {
        version: 'aaaaaa',
        frontmatterFields: ['title', '2024'],
        headings: { Intro: {}, '2024': {} },
        blocks: ['abc', '123456'],
      });
      serveNote('# Intro\n# 2024\n');

      await expect(service.getDocumentMap(ctx, NOTE)).resolves.toEqual({
        headings: ['Intro', '2024'],
        blocks: ['123456', 'abc'],
        frontmatterFields: ['2024', 'title'],
      });
    });

    it('returns empty lists for a note with no headings, blocks, or frontmatter', async () => {
      servePluginVersion(pool, '5.2.0');
      pool
        .intercept({ path: '/vault/N.md', method: 'GET' })
        .reply(200, { version: 'e3b0c4', frontmatterFields: [], headings: {}, blocks: [] });

      await expect(service.getDocumentMap(ctx, NOTE)).resolves.toEqual({
        headings: [],
        blocks: [],
        frontmatterFields: [],
      });
    });
  });

  it('sends no request carrying Markdown-Patch-Version: 1', async () => {
    const seen: DispatchOpts[] = [];
    servePluginVersion(pool, '5.2.0');
    const map = (opts: DispatchOpts) => {
      seen.push(opts);
      return { statusCode: 200, data: documentMapV2({ Top: { Child: {} } }) };
    };
    // In request order: the write's map read, its note read, then the document-map read.
    pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply(map);
    pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply((opts) => {
      seen.push(opts);
      return { statusCode: 200, data: noteJson('N.md', '# Top\n## Child\n') };
    });
    pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply(map);
    const patches = capturePatches();

    await service.patchNote(ctx, NOTE, '### Sub\n', heading('Top::Child'));
    await service.getDocumentMap(ctx, NOTE);
    seen.push(...patches);

    // The map read for the write, the note read for its heading levels, the PATCH, the map read.
    expect(seen).toHaveLength(4);
    for (const req of seen) expect(lower(req.headers)['markdown-patch-version']).not.toBe('1');
  });
});

/**
 * markdown-patch 2.0 addresses an isolated block id (`^id` alone on its line,
 * after a blank line) as that marker paragraph, not the table above it, so a
 * table-row write through one fails upstream with "block is not a table".
 * Plugin 5.x still accepts the 1.x format, which resolves it to the table.
 */
describe('table rows through an isolated block id on plugin v5.x', () => {
  const rows = {
    operation: 'append',
    targetType: 'block',
    target: 'tbl',
    contentType: 'json',
  } as const;
  const TABLE = '| h1 | h2 |\n| --- | --- |\n| a | b |\n';

  it.each([
    ['after a blank line', `x\n\n${TABLE}\n^tbl\n\nafter\n`],
    ['after a blank line, CRLF', `x\r\n\r\n${TABLE.replace(/\n/g, '\r\n')}\r\n^tbl\r\n`],
    ['with whitespace around it, below frontmatter', `---\na: 1\n---\n${TABLE}\n  ^tbl  \n`],
  ])('sends the 1.x headers for an id %s', async (_l, content) => {
    servePluginVersion(pool, '5.2.0');
    serveNote(content);
    const patches = capturePatches();

    await expect(service.patchNote(ctx, NOTE, '[["c","d"]]', rows)).resolves.toBe('tbl');

    const h = lower(patches[0]?.headers ?? {});
    expect(h['markdown-patch-version']).toBe('1');
    expect(h.operation).toBe('append');
    expect(h['target-type']).toBe('block');
    expect(h.target).toBe('tbl');
    expect(h['content-type']).toBe('application/json');
    expect(patches[0]?.body).toBe('[["c","d"]]');
  });

  it.each([
    ['an inline id on a table row', `${TABLE.trimEnd()} ^tbl\n`],
    ['an id line directly under the table, which the table absorbs', `${TABLE}^tbl\n`],
    ['an isolated id inside a fence only', `\`\`\`\n\n^tbl\n\`\`\`\n${TABLE.trimEnd()} ^tbl\n`],
    ['an id the note does not have', `${TABLE}\n^other\n`],
  ])('sends 2.0 for %s', async (_l, content) => {
    servePluginVersion(pool, '5.2.0');
    serveNote(content);
    const patches = capturePatches();

    await service.patchNote(ctx, NOTE, '[["c","d"]]', rows);

    expect(lower(patches[0]?.headers ?? {})['markdown-patch-version']).toBe('2');
    expect(instructionOf(patches[0] as DispatchOpts).value).toEqual([['c', 'd']]);
  });

  it('sends 2.0, without reading the note, for markdown written to an isolated id', async () => {
    servePluginVersion(pool, '5.2.0');
    // No note read intercepted: one would surface "No mock intercept".
    const patches = capturePatches();

    await service.patchNote(ctx, NOTE, ' more', { ...rows, contentType: 'markdown' });

    expect(lower(patches[0]?.headers ?? {})['markdown-patch-version']).toBe('2');
  });
});

/**
 * markdown-patch 2.0 takes table rows only through a block target — a heading
 * write carries its payload in `content`, never `value` — while the 1.x engine
 * appends rows to the table that ends the section. Plugin 5.x still accepts
 * 1.x, so a JSON write to a heading goes out in it.
 */
describe('table rows under a heading on plugin v5.x', () => {
  it('sends the 1.x headers, resolved against the 1.x map', async () => {
    servePluginVersion(pool, '5.2.0');
    pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply((opts) => {
      expect(lower(opts.headers)['markdown-patch-version']).toBe('1');
      return {
        statusCode: 200,
        data: { headings: ['T', 'T::A'], blocks: [], frontmatterFields: [] },
      };
    });
    serveNote('# T\n## A\n| a | b |\n| - | - |\n| 1 | 2 |\n');
    const patches = capturePatches();

    await expect(
      service.patchNote(ctx, NOTE, '[["3","4"]]', heading('A', { contentType: 'json' })),
    ).resolves.toBe('T::A');

    const h = lower(patches[0]?.headers ?? {});
    expect(h['markdown-patch-version']).toBe('1');
    expect(h['target-type']).toBe('heading');
    expect(decodeURIComponent(h.target ?? '')).toBe('T::A');
    expect(h['content-type']).toBe('application/json');
    expect(patches[0]?.body).toBe('[["3","4"]]');
  });
});

/**
 * Plugin 5.x separates inserted content from its neighbours with a blank line,
 * wherever it lands; an append at the end of a note goes out as the same plain
 * content-scope instruction as any other.
 */
it('sends an end-of-note heading append as a plain 2.0 content append', async () => {
  servePluginVersion(pool, '5.2.0');
  serveMapV2({ Top: {}, Other: {} });
  serveNote('# Top\n- a\n# Other\nLast words.');
  const patches = capturePatches();

  await service.patchNote(ctx, NOTE, '- c', heading('Other'));

  expect(instructionOf(patches[0] as DispatchOpts)).toEqual({
    targetType: 'heading',
    target: ['Other'],
    operation: 'append',
    content: '- c',
    rejectIfContentPreexists: true,
  });
});

/**
 * markdown-patch 2.0 puts a blank line between a plain heading append (or
 * prepend) and the section's own content, which turns a tight list loose when
 * the content is one more item. A list item written next to the list a
 * section ends (prepend: opens) with goes out as a `within` splice on that
 * list instead: `content` scope, spliced literally, so the service supplies
 * the line break. Issue #145.
 */
describe('a list item written beside the list its section ends or opens with, on plugin v5.x', () => {
  const LIST = '# T\n## A\n- one\n- two\n';
  const plain = (operation: 'append' | 'prepend', content: string) => ({
    targetType: 'heading',
    target: ['T', 'A'],
    operation,
    content,
    rejectIfContentPreexists: true,
  });
  const within = (operation: 'append' | 'prepend', content: string) => ({
    targetType: 'heading',
    target: ['T', 'A'],
    operation,
    scope: 'content',
    within: operation === 'append' ? -1 : 0,
    content,
    rejectIfContentPreexists: true,
  });

  async function send(
    note: string,
    content: string,
    extra: Partial<PatchInstruction> = {},
  ): Promise<Record<string, unknown>> {
    servePluginVersion(pool, '5.2.0');
    serveMapV2({ T: { A: {}, B: {} } });
    serveNote(note);
    const patches = capturePatches();
    await expect(service.patchNote(ctx, NOTE, content, heading('T::A', extra))).resolves.toBe(
      'T::A',
    );
    expect(patches).toHaveLength(1);
    return instructionOf(patches[0] as DispatchOpts);
  }

  it('appends as a `within: -1` splice that opens with its own line break', async () => {
    await expect(send(LIST, '- three')).resolves.toEqual(within('append', '\n- three'));
  });

  it('prepends as a `within: 0` splice that closes with its own line break', async () => {
    await expect(send(LIST, '- zero', { operation: 'prepend' })).resolves.toEqual(
      within('prepend', '- zero\n'),
    );
  });

  it.each([
    ['a trailing line break', '- three\n', '\n- three'],
    ['blank lines around it', '\n\n- three\n\n', '\n- three'],
    ['trailing spaces', '- three  \n', '\n- three'],
    ['CRLF line endings', '- three\r\n- four\r\n', '\n- three\n- four'],
    ['a task item', '- [ ] three', '\n- [ ] three'],
    ['an ordered item', '1. three', '\n1. three'],
    ['a star bullet', '* three', '\n* three'],
    ['an indented item', '  - three', '\n  - three'],
    [
      'a list item followed by more blocks',
      '- three\n\nA paragraph.\n',
      '\n- three\n\nA paragraph.',
    ],
  ])('reduces content with %s as 2.0 reduces a plain write', async (_l, content, spliced) => {
    await expect(send(LIST, content)).resolves.toEqual(within('append', spliced));
  });

  it.each([
    ['a nested list', '# T\n## A\n- one\n  - nested\n'],
    [
      'a list after a blank line, above a blank line and the next heading',
      '# T\n## A\n\n- one\n- two\n\n## B\ntext\n',
    ],
    ['a list below frontmatter', '---\ntags: [x]\n---\n# T\n## A\n- one\n'],
    ['a loose list', '# T\n## A\n- one\n\n- two\n'],
    ['a CRLF list', '# T\r\n## A\r\n- one\r\n- two\r\n'],
    ['an ordered list', '# T\n## A\n1. one\n2. two\n'],
    ['a list after a paragraph', '# T\n## A\nIntro.\n\n- one\n'],
  ])('appends beside %s', async (_l, note) => {
    await expect(send(note, '- three')).resolves.toEqual(within('append', '\n- three'));
  });

  it('prepends beside the list a section opens with, above its sub-headings', async () => {
    await expect(
      send('# T\n## A\n- one\n### Sub\ntext\n', '- zero', { operation: 'prepend' }),
    ).resolves.toEqual(within('prepend', '- zero\n'));
  });

  it('drops `createTargetIfMissing`, which 2.0 refuses beside `within`, for a section the note has', async () => {
    await expect(send(LIST, '- three', { createTargetIfMissing: true })).resolves.toEqual(
      within('append', '\n- three'),
    );
  });

  it('carries no `rejectIfContentPreexists` when duplicates are allowed', async () => {
    const { rejectIfContentPreexists: _, ...allowed } = within('append', '\n- three');
    await expect(send(LIST, '- three', { applyIfContentPreexists: true })).resolves.toEqual(
      allowed,
    );
  });

  it.each([
    ['a paragraph', '# T\n## A\n- one\n\nClosing words.\n'],
    ['a table', '# T\n## A\n| a |\n| - |\n| 1 |\n'],
    ['a fenced code block', '# T\n## A\n```\n- one\n```\n'],
    ['an indented code block', '# T\n## A\n- one\n\nText.\n\n    code\n'],
    ['a blockquote holding a list', '# T\n## A\n> - one\n'],
    ['a list and its isolated block id', '# T\n## A\n- one\n\n^list\n'],
    ['a list, then sub-headings the append lands below', '# T\n## A\n- one\n### Sub\n- two\n'],
    ['no content at all', '# T\n## A\n## B\n'],
  ])('appends a list item to a section ending in %s as the plain write', async (_l, note) => {
    await expect(send(note, '- three')).resolves.toEqual(plain('append', '- three'));
  });

  it.each([
    ['a paragraph', '# T\n## A\nIntro.\n\n- one\n'],
    ['a sub-heading', '# T\n## A\n### Sub\n- one\n'],
    ['no content at all', '# T\n## A\n'],
  ])('prepends a list item to a section opening with %s as the plain write', async (_l, note) => {
    await expect(send(note, '- zero', { operation: 'prepend' })).resolves.toEqual(
      plain('prepend', '- zero'),
    );
  });

  /**
   * A prepend's last block is the one that meets the section's list. Spliced
   * flush, a paragraph there takes in an ordered list that does not start at
   * 1, and an HTML block takes in whatever follows it up to a blank line.
   */
  it.each([
    ['a paragraph', '# T\n## A\n3. three\n4. four\n', '- zero\n\nA paragraph.'],
    ['an HTML block', LIST, '- zero\n\n<div>x</div>'],
  ])('prepends a list item followed by %s as the plain write', async (_l, note, content) => {
    await expect(send(note, content, { operation: 'prepend' })).resolves.toEqual(
      plain('prepend', content),
    );
  });

  it.each([
    ['a paragraph', 'three'],
    ['a paragraph, then a list item', 'Three:\n- three'],
    ['a thematic break', '---'],
    ['a fenced list', '```\n- three\n```'],
  ])(
    'appends content opening with %s as the plain write, from the one note read the write makes',
    async (_l, content) => {
      servePluginVersion(pool, '5.2.0');
      serveMapV2({ T: { A: {} } });
      const note = serveNote(LIST);
      const patches = capturePatches();

      await service.patchNote(ctx, NOTE, content, heading('T::A'));

      expect(instructionOf(patches[0] as DispatchOpts)).toEqual(plain('append', content));
      expect(note.reads).toBe(1);
    },
  );

  it('appends a list item carrying a heading as the plain write, heading levels rewritten', async () => {
    await expect(send(LIST, '- three\n\n### Sub\n')).resolves.toEqual(
      plain('append', '- three\n\n# Sub\n'),
    );
  });

  it('replaces the section body with the plain write', async () => {
    servePluginVersion(pool, '5.2.0');
    serveMapV2({ T: { A: {} } });
    serveNote(LIST);
    const patches = capturePatches();

    await service.patchNote(ctx, NOTE, '- new', heading('T::A', { operation: 'replace' }));

    expect(instructionOf(patches[0] as DispatchOpts)).toEqual(
      plain('replace' as 'append', '- new'),
    );
  });

  it('keeps the plain write when the section already holds the content, so 2.0 still refuses the duplicate', async () => {
    await expect(send('# T\n## A\nSee - three.\n\n- one\n', '- three')).resolves.toEqual(
      plain('append', '- three'),
    );
  });

  it('keeps the plain write for a section the note does not have, so it can still be created', async () => {
    await expect(
      send('# T\n## B\n- one\n', '- three', { createTargetIfMissing: true }),
    ).resolves.toEqual({ ...plain('append', '- three'), createTargetIfMissing: true });
  });

  it('classifies a `within` index the note no longer has as section_target_missing', async () => {
    servePluginVersion(pool, '5.2.0');
    serveMapV2({ T: { A: {} } });
    serveNote(LIST);
    pool.intercept({ path: '/vault/N.md', method: 'PATCH' }).reply(404, {
      message: 'Not Found\n`within` index -1 is out of range: ["T","A"] has 0 top-level blocks',
      errorCode: 40400,
    });

    await expect(service.patchNote(ctx, NOTE, '- three', heading('T::A'))).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'section_target_missing' },
    });
  });

  it('sends the 1.x headers, and the content closed by a line break, on plugin v4.x', async () => {
    servePluginVersion(pool, '4.2.0');
    pool
      .intercept({ path: '/vault/N.md', method: 'GET' })
      .reply(200, { headings: ['T', 'T::A'], blocks: [], frontmatterFields: [] });
    serveNote(LIST);
    const patches = capturePatches();

    await service.patchNote(ctx, NOTE, '- three', heading('T::A'));

    const h = lower(patches[0]?.headers ?? {});
    expect(h['markdown-patch-version']).toBe('1');
    expect(h.operation).toBe('append');
    expect(decodeURIComponent(h.target ?? '')).toBe('T::A');
    expect(patches[0]?.body).toBe('- three\n');
  });
});

/**
 * The markdown-patch 1.x engine plugin v4.x runs splices a heading write in
 * exactly as given, with no line break on either side: `- three` appended to a
 * section lands as `- three## B`. The service closes the content with a line
 * break, and opens it with one where the note text before the splice point
 * does not end in one. Issue #146.
 */
describe('markdown heading writes on plugin v4.x', () => {
  const TIGHT = '# T\n## A\n- one\n- two\n## B\ntext\n';

  /** Serve the reads a 1.x heading write makes for `note`, and return the PATCH body sent. */
  async function sentBody(
    note: string,
    content: string,
    target: string,
    extra: Partial<PatchInstruction> = {},
  ): Promise<string | undefined> {
    servePluginVersion(pool, '4.2.0');
    pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply((opts) => {
      expect(lower(opts.headers)['markdown-patch-version']).toBe('1');
      return {
        statusCode: 200,
        data: { headings: ['T', 'T::A', 'T::B'], blocks: [], frontmatterFields: [] },
      };
    });
    serveNote(note);
    const patches = capturePatches();
    await service.patchNote(ctx, NOTE, content, heading(target, extra));
    expect(patches).toHaveLength(1);
    expect(lower(patches[0]?.headers ?? {})['markdown-patch-version']).toBe('1');
    return patches[0]?.body;
  }

  it.each([
    ['appends', 'append', '- three', '- three\n'],
    ['prepends', 'prepend', '- zero', '- zero\n'],
    ['replaces', 'replace', '- x', '- x\n'],
  ] as const)(
    '%s a list item on its own line, above the next heading',
    async (_l, operation, content, body) => {
      await expect(sentBody(TIGHT, content, 'T::A', { operation })).resolves.toBe(body);
    },
  );

  it('opens an append with a line break when the section ends a note with no final line break', async () => {
    await expect(sentBody('# T\n## A\n- one\n- two', '- x\n', 'T::A')).resolves.toBe('\n- x\n');
  });

  it('opens an append with a line break when `trimTargetWhitespace` trims the one before it', async () => {
    await expect(sentBody(TIGHT, '- x', 'T::A', { trimTargetWhitespace: true })).resolves.toBe(
      '\n- x\n',
    );
  });

  it.each(['append', 'prepend', 'replace'] as const)(
    'opens a %s with a line break under an empty heading on the note’s unterminated last line',
    async (operation) => {
      await expect(sentBody('# T\n## A', '- x', 'T::A', { operation })).resolves.toBe('\n- x\n');
    },
  );

  it('opens a prepend with a line break under a heading line carrying trailing spaces', async () => {
    await expect(
      sentBody('# T\n## A  \n- one\n## B\n', '- x', 'T::A', { operation: 'prepend' }),
    ).resolves.toBe('\n- x\n');
  });

  it.each([
    ['opening and closing breaks', '# T\n## A\n- one\n- two', '\n- x\n'],
    ['a closing CRLF', TIGHT, '- x\r\n'],
    ['a closing blank line', TIGHT, '- x\n\n'],
  ])('leaves content that already carries %s as written', async (_l, note, content) => {
    await expect(sentBody(note, content, 'T::A')).resolves.toBe(content);
  });

  it.each([
    ['above the next heading', TIGHT],
    ['under a heading on the note’s unterminated last line', '# T\n## A'],
  ])('keeps empty content empty, so a replace still clears a section %s', async (_l, note) => {
    await expect(sentBody(note, '', 'T::A', { operation: 'replace' })).resolves.toBe('');
  });

  it('closes a write that creates a missing section, which the engine opens on its own line', async () => {
    await expect(
      sentBody('# T\n## A\n- one', '- x', 'T::A::New', { createTargetIfMissing: true }),
    ).resolves.toBe('- x\n');
  });

  it('places a write to a section nested below the first level by that section’s own extent', async () => {
    servePluginVersion(pool, '4.2.0');
    pool
      .intercept({ path: '/vault/N.md', method: 'GET' })
      .reply(200, { headings: ['T', 'T::A', 'T::A::C'], blocks: [], frontmatterFields: [] });
    serveNote('---\ntags: [x]\n---\n# T\n## A\n- one\n### C');
    const patches = capturePatches();

    await expect(service.patchNote(ctx, NOTE, '- x', heading('C'))).resolves.toBe('T::A::C');

    expect(patches[0]?.body).toBe('\n- x\n');
  });

  it.each([
    ['a block', 'block', 'b1', ' x'],
    ['a frontmatter field', 'frontmatter', 'title', 'b'],
  ] as const)(
    'sends a markdown write to %s as written',
    async (_l, targetType, target, content) => {
      servePluginVersion(pool, '4.2.0');
      const patches = capturePatches();

      await service.patchNote(ctx, NOTE, content, {
        operation: 'append',
        targetType,
        target,
        contentType: 'markdown',
      });

      expect(patches[0]?.body).toBe(content);
    },
  );

  it('sends JSON table rows under a heading as written', async () => {
    await expect(sentBody(TIGHT, '[["3","4"]]', 'T::A', { contentType: 'json' })).resolves.toBe(
      '[["3","4"]]',
    );
  });
});

/**
 * JavaScript orders integer-like object keys first, so the plugin's 2.0 heading
 * tree — and the keys of 4.x's flat map — list a `## 2025` above a `## 2024`
 * the wrong way round. Heading paths follow the note instead.
 */
describe('heading order with integer-like names', () => {
  const JOURNAL = '# Journal\n## 2025\n### Notes\nb\n## 2024\n### Notes\na\n# 2023 recap\n';

  it('lists 2.0 map headings in note order', async () => {
    servePluginVersion(pool, '5.2.0');
    pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply(200, {
      version: 'v',
      frontmatterFields: [],
      headings: { Journal: { '2025': { Notes: {} }, '2024': { Notes: {} } }, '2023 recap': {} },
      blocks: [],
    });
    serveNote(JOURNAL);

    await expect(service.getDocumentMap(ctx, NOTE)).resolves.toMatchObject({
      headings: [
        'Journal',
        'Journal::2025',
        'Journal::2025::Notes',
        'Journal::2024',
        'Journal::2024::Notes',
        '2023 recap',
      ],
    });
  });

  it('lists top-level integer headings from the 1.x map in note order', async () => {
    servePluginVersion(pool, '4.2.0');
    pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply(200, {
      headings: ['2024', '2025', 'Intro', '2025::Notes', '2024::Notes'],
      blocks: [],
      frontmatterFields: [],
    });
    serveNote('# Intro\n# 2025\n## Notes\n# 2024\n## Notes\n');

    await expect(service.getDocumentMap(ctx, NOTE)).resolves.toMatchObject({
      headings: ['Intro', '2025', '2025::Notes', '2024', '2024::Notes'],
    });
  });

  it('reads no note when no heading name is integer-like', async () => {
    servePluginVersion(pool, '5.2.0');
    pool
      .intercept({ path: '/vault/N.md', method: 'GET' })
      .reply(200, documentMapV2({ B: {}, A: {} }));
    // No note read intercepted: one would surface "No mock intercept".

    await expect(service.getDocumentMap(ctx, NOTE)).resolves.toMatchObject({
      headings: ['B', 'A'],
    });
  });

  it.each([
    [
      'plugin v5.x',
      '5.2.0',
      () => serveMapV2({ Journal: { '2025': { Notes: {} }, '2024': { Notes: {} } } }),
    ],
    [
      'plugin v4.x',
      '4.2.0',
      () =>
        pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply(200, {
          headings: [
            'Journal',
            'Journal::2025',
            'Journal::2025::Notes',
            'Journal::2024',
            'Journal::2024::Notes',
          ],
          blocks: [],
          frontmatterFields: [],
        }),
    ],
  ])('names ambiguous-leaf candidates in note order on %s', async (_l, version, serveMap) => {
    servePluginVersion(pool, version);
    serveMap();
    serveNote('# Journal\n## 2025\n### Notes\n## 2024\n### Notes\n');

    const err = await rejectionOf(service.patchNote(ctx, NOTE, 'x', heading('Notes')));
    expect(err.data).toMatchObject({
      reason: 'ambiguous_section',
      candidates: ['Journal::2025::Notes', 'Journal::2024::Notes'],
      recovery: { hint: expect.stringContaining('"Journal::2025::Notes"') },
    });
  });

  it('names top-level integer candidates in note order on plugin v4.x', async () => {
    servePluginVersion(pool, '4.2.0');
    pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply(200, {
      headings: ['2024', '2025', '2025::Notes', '2024::Notes'],
      blocks: [],
      frontmatterFields: [],
    });
    serveNote('# 2025\n## Notes\n# 2024\n## Notes\n');

    const err = await rejectionOf(service.patchNote(ctx, NOTE, 'x', heading('Notes')));
    expect(err.data).toMatchObject({ candidates: ['2025::Notes', '2024::Notes'] });
  });
});

/**
 * PATCH rejections other than a missing target, in the shapes plugin 5.2.0
 * returns them: the 1.x engine's `PatchFailed` reason tokens and the 2.0
 * engine's `PatchFailed` / `InvalidPatchInstruction` bodies.
 */
describe('PATCH rejection classification', () => {
  const block = {
    operation: 'append',
    targetType: 'block',
    target: 'tbl',
    contentType: 'json',
  } as const;

  const rejectWith = async (version: string, status: number, body: unknown) => {
    servePluginVersion(pool, version);
    if (version.startsWith('5')) serveNote('text\n\n| a | b |\n| - | - |\n| c | d | ^tbl\n');
    pool.intercept({ path: '/vault/N.md', method: 'PATCH' }).reply(status, body);
    return rejectionOf(service.patchNote(ctx, NOTE, '[["x","y"]]', block));
  };

  const failed = (detail: string) => ({
    errorCode: 40080,
    message: `The patch you provided could not be applied to the target content.\n${detail}`,
  });

  it.each([
    ['1.x content-not-mergeable', '4.2.0', failed('content-not-mergeable'), 'cannot be merged'],
    [
      '1.x content-type-invalid-for-target',
      '4.2.0',
      failed('content-type-invalid-for-target'),
      // The 1.x table writer reports a wrong cell count under this token too (seen live).
      "not a table, or a row's cell count does not match",
    ],
    [
      '1.x table-content-incorrect-column-count',
      '4.2.0',
      failed('table-content-incorrect-column-count'),
      'column count',
    ],
    [
      '1.x content-type-invalid',
      '4.2.0',
      failed('content-type-invalid'),
      'shape this target takes',
    ],
    [
      '2.0 not-a-table',
      '5.2.0',
      failed('block "tbl" is not a table; row writes require a table block'),
      'not a table',
    ],
    [
      '2.0 column count',
      '5.2.0',
      failed('row ["x"] has 1 cell(s); table "tbl" has 2 column(s)'),
      'column count',
    ],
    [
      '2.0 merge failure',
      '5.2.0',
      failed('frontmatter key "k" cannot be merged with the given value'),
      'cannot be merged',
    ],
    [
      '2.0 malformed instruction',
      '5.2.0',
      {
        errorCode: 40081,
        message:
          'The patch instruction you provided was malformed or outside the supported algebra.\nvalue: Expected array',
      },
      'shape this target takes',
    ],
    ['an unrecognized PatchFailed', '5.2.0', failed('secret-note-body-zq81'), 'could not apply'],
  ])('classifies %s as patch_rejected, in its own words', async (_l, version, body, phrase) => {
    const err = await rejectWith(version, 400, body);

    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({ reason: 'patch_rejected', path: 'N.md' });
    expect(err.message).toContain('N.md');
    expect(err.message).toContain(phrase);
    // Containment: none of the upstream body reaches the wire.
    const wire = JSON.stringify({ message: err.message, data: err.data });
    expect(wire).not.toContain(body.message.split('\n')[1]);
    expect(wire).not.toContain('could not be applied to the target content');
  });

  it('keeps a genuine 1.x missing target as section_target_missing', async () => {
    const err = await rejectWith('4.2.0', 400, failed('invalid-target'));
    expect(err.data).toMatchObject({ reason: 'section_target_missing' });
  });
});

describe('markdown-patch 1.x on Local REST API 4.x', () => {
  it('keeps the header protocol and never sends a 2.0 body or target', async () => {
    servePluginVersion(pool, '4.2.0');
    pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply((opts) => {
      expect(lower(opts.headers)['markdown-patch-version']).toBe('1');
      return {
        statusCode: 200,
        data: { headings: ['Top', 'Top::Child'], blocks: [], frontmatterFields: [] },
      };
    });
    serveNote('# Top\n## Child\n');
    const patches = capturePatches();

    await service.patchNote(ctx, NOTE, '### Sub\n', heading('Child'));

    const h = lower(patches[0]?.headers ?? {});
    expect(h['markdown-patch-version']).toBe('1');
    expect(h.operation).toBe('append');
    expect(h['target-type']).toBe('heading');
    expect(decodeURIComponent(h.target ?? '')).toBe('Top::Child');
    expect(h['target-delimiter']).toBe('::');
    expect(h['content-type']).toBe('text/markdown');
    expect(patches[0]?.body).toBe('### Sub\n');
  });
});

describe('format negotiation', () => {
  it.each([
    ['a pre-release tag', '5.3.0-beta.1', '2'],
    ['a future major', '6.0.0', '2'],
    ['an unparseable version', 'dev-build', '2'],
    ['no `versions` at all', undefined, '2'],
    ['a 4.x release', '4.0.0', '1'],
  ])('reads %s as markdown-patch %s', async (_l, self, expected) => {
    servePluginVersion(pool, self);
    const patches = capturePatches();

    await service.patchNote(ctx, NOTE, 'x', {
      operation: 'append',
      targetType: 'block',
      target: 'p1',
      contentType: 'markdown',
    });

    expect(lower(patches[0]?.headers ?? {})['markdown-patch-version']).toBe(expected);
  });

  it('reads the version once per service', async () => {
    servePluginVersion(pool, '5.2.0');
    const patches = capturePatches();
    const block = {
      operation: 'append',
      targetType: 'block',
      target: 'p1',
      contentType: 'markdown',
    } as const;

    await service.patchNote(ctx, NOTE, 'a', block);
    await service.patchNote(ctx, NOTE, 'b', block);

    // A second GET / would find no intercept and fail the call.
    expect(patches).toHaveLength(2);
  });

  it("reads the version again for a write whose shared read another call's cancellation ended", async () => {
    let reads = 0;
    let readStarted: () => void = () => {};
    const firstRead = new Promise<void>((resolve) => {
      readStarted = resolve;
    });
    const fetchImpl: ObsidianFetch = async (url, init) => {
      if (new URL(url).pathname !== '/') return mockResponse('', { status: 200 });
      reads++;
      if (reads > 1) {
        return mockResponse(
          JSON.stringify({ status: 'OK', service: 's', versions: { self: '5.2.0' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      readStarted();
      return await new Promise<never>((_, reject) => {
        const { signal } = init;
        if (signal?.aborted) reject(signal.reason);
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    };
    const svc = new ObsidianService(makeTestConfig(), fetchImpl);
    const block = {
      operation: 'append',
      targetType: 'block',
      target: 'p1',
      contentType: 'markdown',
    } as const;
    const cancelled = new AbortController();

    const first = svc.patchNote(createMockContext({ signal: cancelled.signal }), NOTE, 'a', block);
    await firstRead;
    const second = svc.patchNote(createMockContext(), NOTE, 'b', block);
    await new Promise((resolve) => setTimeout(resolve, 0));
    cancelled.abort(new Error('the first caller cancelled'));

    await expect(first).rejects.toThrow('the first caller cancelled');
    await expect(second).resolves.toBe('p1');
    expect(reads).toBe(2);
  });

  it('surfaces a failing GET / as its classified error and sends no PATCH', async () => {
    const { calls, fetchImpl } = sequencedFetch(() =>
      mockResponse(JSON.stringify({ message: 'boom' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const svc = new ObsidianService(makeTestConfig(), fetchImpl);

    const err = await rejectionOf(
      svc.patchNote(ctx, NOTE, 'x', {
        operation: 'append',
        targetType: 'block',
        target: 'p1',
        contentType: 'markdown',
      }),
    );

    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(calls.every((c) => new URL(c.url).pathname === '/')).toBe(true);
    expect(calls.some((c) => c.init.method === 'PATCH')).toBe(false);
  });

  it('surfaces a failing GET / on a document-map read without reading the map', async () => {
    const { calls, fetchImpl } = sequencedFetch(() => mockResponse('', { status: 500 }));
    const svc = new ObsidianService(makeTestConfig(), fetchImpl);

    await expect(svc.getDocumentMap(ctx, NOTE)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
    });
    expect(calls.every((c) => new URL(c.url).pathname === '/')).toBe(true);
  });

  it('tries again after a failed read instead of caching the failure', async () => {
    const { fetchImpl } = sequencedFetch(
      () => mockResponse('', { status: 500 }),
      () => mockResponse('', { status: 500 }),
      () => mockResponse('', { status: 500 }),
      () => mockResponse('', { status: 500 }),
      () =>
        mockResponse(JSON.stringify({ status: 'OK', service: 's', versions: { self: '5.2.0' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      () => mockResponse('', { status: 200 }),
    );
    const svc = new ObsidianService(makeTestConfig(), fetchImpl);
    const block = {
      operation: 'append',
      targetType: 'block',
      target: 'p1',
      contentType: 'markdown',
    } as const;

    await expect(svc.patchNote(ctx, NOTE, 'x', block)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
    });
    await expect(svc.patchNote(ctx, NOTE, 'x', block)).resolves.toBe('p1');
  });

  it('shares the report with the /periodic/ diagnostic instead of reading it again', async () => {
    pool.intercept({ path: '/', method: 'GET' }).reply(200, {
      status: 'OK',
      service: 'Obsidian Local REST API',
      authenticated: true,
      versions: { obsidian: '1.13.7', self: '5.2.0' },
      apiExtensions: [],
    });
    capturePatches();
    pool
      .intercept({ path: '/periodic/daily/', method: 'GET' })
      .reply(404, { message: 'Not Found' });

    await service.patchNote(ctx, NOTE, 'x', {
      operation: 'append',
      targetType: 'block',
      target: 'p1',
      contentType: 'markdown',
    });
    // A second GET / would find no intercept; the diagnostic reads the cached report.
    await expect(
      service.getNoteJson(ctx, { type: 'periodic', period: 'daily' }),
    ).rejects.toMatchObject({
      data: { reason: 'periodic_unsupported' },
    });
  });
});

/**
 * `marked` drops a link reference definition whose label is already defined,
 * and both markdown-patch engines place headings by summing the raw lengths of
 * the tokens it keeps, so every heading below a dropped definition sits short
 * by its length. A heading write is refused before any PATCH when the first
 * dropped definition starts above the point the engine reads its offsets to:
 * the heading closing the section (the section's own heading when nothing
 * closes it), the `within` block, or the heading closing a created section's
 * ancestor. Issue #175.
 */
describe('a heading write below a repeated link definition', () => {
  const TAIL = '# H\n\nbody\n\n# Next\n\ntail\n';
  const TOP = `[r]: /a\n[r]: /b\n\n${TAIL}`;

  /** The 2.0 heading tree for `::`-joined `paths`. */
  const treeOf = (paths: readonly string[]): HeadingTree => {
    const tree: HeadingTree = {};
    for (const path of paths) {
      let node = tree;
      for (const segment of path.split('::')) node = node[segment] ??= {};
    }
    return tree;
  };

  /** Serve the reads a heading write to `note` makes: the version, the map listing `paths`, the note. */
  function serveReads(version: string, note: string, paths: readonly string[]): void {
    servePluginVersion(pool, version);
    if (version.startsWith('5')) serveMapV2(treeOf(paths));
    else {
      pool
        .intercept({ path: '/vault/N.md', method: 'GET' })
        .reply(200, { headings: paths, blocks: [], frontmatterFields: [] });
    }
    serveNote(note);
  }

  const refusal = (label: string, line: number, target: string) => ({
    code: JsonRpcErrorCode.Conflict,
    message: `Line ${line} of N.md defines the link label [${label}] a second time. The Local REST API's markdown parser drops a repeated definition and misplaces every heading below it, so this write to section '${target}' would land outside that section.`,
    data: { path: 'N.md', reason: 'repeated_link_definition', label, line },
  });

  describe('refuses before any PATCH', () => {
    const SHAPES = {
      'a definition repeated at the top': [TOP, 'r', 2],
      'a repeat inside the section': [
        '# H\n\n[r]: /a\n[r]: /b\n\nbody\n\n# Next\n\ntail\n',
        'r',
        4,
      ],
      'a label a list item defined first': [`- [r]: /a\n\n[r]: /b\n\n${TAIL}`, 'r', 3],
      'a label a blockquote defined first': [`> [r]: /a\n\n[r]: /b\n\n${TAIL}`, 'r', 3],
      'a repeated footnote-style label': [
        `text[^1]\n\n[^1]: first\n[^1]: second\n\n${TAIL}`,
        '^1',
        4,
      ],
      'a label repeated in another letter case': [`[A]: /x\n[a]: /y\n\n${TAIL}`, 'a', 2],
      'a label repeated with other whitespace': [`[a  b]: /x\n[a b]: /y\n\n${TAIL}`, 'a b', 2],
      // Narrowing: a prepend reads only the section's start, but the guard judges the whole section.
      'a repeat inside the section, for a prepend': [
        '[r]: /a\n\n# H\n\nbody\n\n[r]: /b\n\n# Next\n',
        'r',
        7,
      ],
    } as const;

    it.each([
      ['a definition repeated at the top', '5.2.0', 'append'],
      ['a definition repeated at the top', '5.2.0', 'prepend'],
      ['a definition repeated at the top', '5.2.0', 'replace'],
      ['a definition repeated at the top', '4.2.0', 'append'],
      ['a definition repeated at the top', '4.2.0', 'prepend'],
      ['a definition repeated at the top', '4.2.0', 'replace'],
      ['a repeat inside the section', '5.2.0', 'append'],
      ['a repeat inside the section', '4.2.0', 'replace'],
      ['a label a list item defined first', '5.2.0', 'append'],
      ['a label a list item defined first', '4.2.0', 'prepend'],
      ['a label a blockquote defined first', '5.2.0', 'replace'],
      ['a label a blockquote defined first', '4.2.0', 'append'],
      ['a repeated footnote-style label', '5.2.0', 'append'],
      ['a repeated footnote-style label', '4.2.0', 'replace'],
      ['a label repeated in another letter case', '5.2.0', 'prepend'],
      ['a label repeated in another letter case', '4.2.0', 'append'],
      ['a label repeated with other whitespace', '5.2.0', 'append'],
      ['a label repeated with other whitespace', '4.2.0', 'prepend'],
      ['a repeat inside the section, for a prepend', '5.2.0', 'prepend'],
      ['a repeat inside the section, for a prepend', '4.2.0', 'prepend'],
    ] as const)('%s, on plugin %s, for an %s', async (shape, version, operation) => {
      const [note, label, line] = SHAPES[shape];
      serveReads(version, note, ['H', 'Next']);
      const patches = capturePatches();

      const err = await rejectionOf(service.patchNote(ctx, NOTE, 'X', heading('H', { operation })));

      expect(err).toMatchObject(refusal(label, line, 'H'));
      expect(err.literals).toEqual([`[${label}]`]);
      expect(patches).toHaveLength(0);
    });

    it.each([
      ['append', '- c'],
      ['prepend', '- z'],
    ] as const)(
      'for a list item %sed `within` the section’s list, on plugin v5.x',
      async (operation, content) => {
        serveReads('5.2.0', '[r]: /a\n[r]: /b\n\n# H\n\n- a\n- b\n\n# Next\n', ['H', 'Next']);
        const patches = capturePatches();

        const err = await rejectionOf(
          service.patchNote(ctx, NOTE, content, heading('H', { operation })),
        );

        expect(err).toMatchObject(refusal('r', 2, 'H'));
        expect(patches).toHaveLength(0);
      },
    );

    it('for table rows under a heading, which plugin v5.x takes in the 1.x format', async () => {
      servePluginVersion(pool, '5.2.0');
      pool
        .intercept({ path: '/vault/N.md', method: 'GET' })
        .reply(200, { headings: ['H', 'Next'], blocks: [], frontmatterFields: [] });
      serveNote('[r]: /a\n[r]: /b\n\n# H\n| a |\n| - |\n| 1 |\n# Next\n');
      const patches = capturePatches();

      const err = await rejectionOf(
        service.patchNote(ctx, NOTE, '[["2"]]', heading('H', { contentType: 'json' })),
      );

      expect(err).toMatchObject(refusal('r', 2, 'H'));
      expect(patches).toHaveLength(0);
    });

    it.each(['5.2.0', '4.2.0'])(
      'for a section created under an ancestor whose section holds the repeat, on plugin %s',
      async (version) => {
        serveReads(version, '# A\n\n[r]: /a\n[r]: /b\n\nbody\n\n# B\n', ['A', 'B']);
        const patches = capturePatches();

        const err = await rejectionOf(
          service.patchNote(ctx, NOTE, 'X', heading('A::New', { createTargetIfMissing: true })),
        );

        expect(err).toMatchObject(refusal('r', 4, 'A::New'));
        expect(patches).toHaveLength(0);
      },
    );

    it('names an expanded leaf by the path it resolved to', async () => {
      serveReads('5.2.0', `[r]: /a\n[r]: /b\n\n# T\n## H\nbody\n# Next\n`, ['T', 'T::H', 'Next']);

      await expect(service.patchNote(ctx, NOTE, 'X', heading('H'))).rejects.toMatchObject(
        refusal('r', 2, 'T::H'),
      );
    });

    it('counts lines in the note’s own bytes, frontmatter and CRLF endings included', async () => {
      serveReads('5.2.0', '---\r\ntitle: x\r\n---\r\n[r]: /a\r\n[r]: /b\r\n\r\n# H\r\nbody\r\n', [
        'H',
      ]);

      await expect(
        service.patchNote(ctx, NOTE, 'X', heading('H', { operation: 'prepend' })),
      ).rejects.toMatchObject(refusal('r', 5, 'H'));
    });
  });

  describe('leaves alone', () => {
    it.each([
      ['5.2.0', 'append'],
      ['4.2.0', 'append'],
      ['5.2.0', 'replace'],
    ] as const)(
      'a section that ends above the first repeat, on plugin %s, for an %s',
      async (version, operation) => {
        serveReads(version, '# H\n\nbody\n\n# Next\n\n[r]: /a\n[r]: /b\n\ntail\n', ['H', 'Next']);
        const patches = capturePatches();

        await expect(service.patchNote(ctx, NOTE, 'X', heading('H', { operation }))).resolves.toBe(
          'H',
        );
        expect(patches).toHaveLength(1);
      },
    );

    it.each([
      ['5.2.0', 'append'],
      ['5.2.0', 'prepend'],
      ['5.2.0', 'replace'],
      ['4.2.0', 'append'],
      ['4.2.0', 'prepend'],
      ['4.2.0', 'replace'],
    ] as const)(
      'repeats at the bottom of the last section, on plugin %s, for a %s',
      async (version, operation) => {
        serveReads(version, '# H\n\nbody\n\n[r]: /a\n[r]: /b\n', ['H']);
        const patches = capturePatches();

        await expect(service.patchNote(ctx, NOTE, 'X', heading('H', { operation }))).resolves.toBe(
          'H',
        );
        expect(patches).toHaveLength(1);
      },
    );

    it.each(['5.2.0', '4.2.0'])(
      'a missing top-level heading created at the end of the note, on plugin %s',
      async (version) => {
        serveReads(version, TOP, ['H', 'Next']);
        const patches = capturePatches();

        await expect(
          service.patchNote(ctx, NOTE, 'X', heading('Fresh', { createTargetIfMissing: true })),
        ).resolves.toBe('Fresh');
        expect(patches).toHaveLength(1);
      },
    );

    it.each(['5.2.0', '4.2.0'])(
      'a section created under an ancestor that runs to the end of the note, on plugin %s',
      async (version) => {
        serveReads(version, '[r]: /a\n[r]: /b\n\n# A\n\nbody\n', ['A']);
        const patches = capturePatches();

        await expect(
          service.patchNote(ctx, NOTE, 'X', heading('A::New', { createTargetIfMissing: true })),
        ).resolves.toBe('A::New');
        expect(patches).toHaveLength(1);
      },
    );

    it('a missing heading the write will not create, reading no note, so the plugin reports it', async () => {
      servePluginVersion(pool, '5.2.0');
      serveMapV2({ H: {}, Next: {} });
      // No note read intercepted: one would surface "No mock intercept".
      pool.intercept({ path: '/vault/N.md', method: 'PATCH' }).reply(404, {
        message: 'Not Found\ncould not resolve heading target ["Nope"]',
        errorCode: 40400,
      });

      await expect(service.patchNote(ctx, NOTE, 'X', heading('Nope'))).rejects.toMatchObject({
        data: { reason: 'section_target_missing' },
      });
    });

    it.each([
      ['5.2.0', 'block', 'p1'],
      ['5.2.0', 'frontmatter', 'title'],
      ['4.2.0', 'block', 'p1'],
      ['4.2.0', 'frontmatter', 'title'],
    ] as const)(
      'a write to a %s target on plugin %s, reading no note',
      async (version, targetType, target) => {
        servePluginVersion(pool, version);
        // No note read intercepted: one would surface "No mock intercept".
        const patches = capturePatches();

        await service.patchNote(ctx, NOTE, 'X', {
          operation: 'append',
          targetType: targetType as 'block',
          target,
          contentType: 'markdown',
        });
        expect(patches).toHaveLength(1);
      },
    );

    it.each(['5.2.0', '4.2.0'])(
      'a note without a repeated definition, on plugin %s',
      async (version) => {
        serveReads(version, `[r]: /a\n[s]: /b\n\n${TAIL}`, ['H', 'Next']);
        const patches = capturePatches();

        await expect(service.patchNote(ctx, NOTE, 'X', heading('H'))).resolves.toBe('H');
        expect(patches).toHaveLength(1);
      },
    );

    it.each([
      ['append', '- c', { within: -1, content: '\n- c' }],
      ['prepend', '- z', { within: 0, content: '- z\n' }],
    ] as const)(
      'a list item %sed `within` a list above the repeat',
      async (operation, content, shape) => {
        serveReads('5.2.0', '[r]: /a\n\n# H\n\n- a\n- b\n\n[r]: /b\n\n# Next\n', ['H', 'Next']);
        const patches = capturePatches();

        await service.patchNote(ctx, NOTE, content, heading('H', { operation }));

        expect(instructionOf(patches[0] as DispatchOpts)).toMatchObject({
          scope: 'content',
          ...shape,
        });
      },
    );
  });

  /**
   * The check's note read goes through the same request path as the PATCH it
   * guards: a failure fails the write with the reason the PATCH would have
   * failed with. A GET retries a 5xx, a timeout, and an unreachable plugin, where
   * the PATCH makes one attempt.
   */
  describe('a failed note read', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    type Failure = (signal: AbortSignal | undefined) => Promise<MockResponse>;
    const status =
      (code: number, message: string): Failure =>
      async () =>
        mockResponse(JSON.stringify({ message, errorCode: code * 100 }), {
          status: code,
          headers: { 'content-type': 'application/json' },
        });
    const FAILURES: ReadonlyArray<readonly [string, Failure]> = [
      ['404', status(404, 'Not Found')],
      ['403', status(403, 'Forbidden')],
      ['400', status(400, 'Bad Request')],
      ['405', status(405, 'Method Not Allowed')],
      ['429', status(429, 'Too Many Requests')],
      ['500', status(500, 'Internal Server Error')],
      ['503', status(503, 'Service Unavailable')],
      [
        'an unreachable plugin',
        async () => {
          throw nodeFetchRejection('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:27123');
        },
      ],
      [
        'a connection dropped mid-body',
        async () =>
          mockResponse(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"content":"'));
              },
              pull(controller) {
                controller.error(
                  new TypeError('terminated', {
                    cause: Object.assign(new Error('other side closed'), {
                      name: 'SocketError',
                      code: 'UND_ERR_SOCKET',
                    }),
                  }),
                );
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      ],
      [
        'no response headers before the request timeout',
        (signal) =>
          new Promise((_, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          }),
      ],
    ];

    /** A plugin v5.x that serves the map and the note and answers 200 to a PATCH, except where `fails`. */
    async function writeFailing(fails: 'note' | 'patch', failure: Failure) {
      const seen: string[] = [];
      const ok = (body: unknown) =>
        mockResponse(JSON.stringify(body), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-disposition': 'attachment; filename="N.md"',
          },
        });
      const fetchImpl: ObsidianFetch = async (url, init) => {
        const accept = (init.headers as Record<string, string>).Accept ?? '';
        const kind =
          new URL(url).pathname === '/'
            ? 'version'
            : init.method === 'PATCH'
              ? 'patch'
              : accept === MAP_ACCEPT
                ? 'map'
                : 'note';
        seen.push(kind);
        if (kind === fails) return failure(init.signal);
        if (kind === 'version')
          return ok({ status: 'OK', service: 's', versions: { self: '5.2.0' } });
        if (kind === 'map') return ok(documentMapV2({ H: {}, Next: {} }));
        if (kind === 'note') return ok(noteJson('N.md', TAIL));
        return mockResponse('', { status: 200 });
      };
      vi.useFakeTimers();
      const svc = new ObsidianService(makeTestConfig(), fetchImpl);
      const settled = svc.patchNote(createMockContext(), NOTE, 'X', heading('H')).then(
        () => expect.unreachable('expected a rejection'),
        (e: unknown) => e as { code: number; data: Record<string, unknown>; message: string },
      );
      await vi.runAllTimersAsync();
      return { err: await settled, seen };
    }

    it.each(FAILURES)('fails with the reason a PATCH failing with %s has', async (_l, failure) => {
      const patch = await writeFailing('patch', failure);
      const read = await writeFailing('note', failure);

      expect(read.seen).not.toContain('patch');
      expect(read.err.code).toBe(patch.err.code);
      expect(read.err.data.reason).toBe(patch.err.data.reason);
      expect(read.err.data.status).toBe(patch.err.data.status);
      // A retried read may add "(failed after N attempts)"; the PATCH's message leads it.
      expect(read.err.message).toContain(patch.err.message);
    });
  });
});

describe('repeated ancestor headings (#181)', () => {
  const DUPLICATE_MARKER = '\u{FC750}';

  function serveV1(headings: string[], content: string): void {
    servePluginVersion(pool, '4.2.0');
    pool
      .intercept({ path: '/vault/N.md', method: 'GET' })
      .reply(200, { headings, blocks: [], frontmatterFields: [] });
    serveNote(content);
  }

  describe('markdown-patch 2.0 on Local REST API 5.x', () => {
    it('sends the map’s disambiguated ancestor key for a unique heading under a repeated ancestor', async () => {
      const reads = { map: 0, note: 0 };
      servePluginVersion(pool, '5.2.0');
      for (let i = 0; i < 2; i++) {
        pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply((opts) => {
          if (lower(opts.headers).accept === MAP_ACCEPT) {
            reads.map++;
            return {
              statusCode: 200,
              data: documentMapV2({ H: {}, [repeatKey('H', 1)]: { Sub: {} } }),
            };
          }
          reads.note++;
          return { statusCode: 200, data: noteJson('N.md', '# H\nfirst\n# H\n## Sub\nx\n') };
        });
      }
      const patches = capturePatches();

      const resolved = await service.patchNote(ctx, NOTE, 'y', heading('H::Sub'));

      expect(resolved).toBe('H::Sub');
      expect(resolved).not.toContain(DUPLICATE_MARKER);
      expect(reads).toEqual({ map: 1, note: 1 });
      expect(patches).toHaveLength(1);
      expect(instructionOf(patches[0] as DispatchOpts).target).toEqual([repeatKey('H', 1), 'Sub']);
    });

    it('edits the existing heading under a repeated ancestor when createTargetIfMissing is true', async () => {
      servePluginVersion(pool, '5.2.0');
      serveMapV2({ H: {}, [repeatKey('H', 1)]: { Sub: {} } });
      serveNote('# H\nfirst\n# H\n## Sub\nx\n');
      const patches = capturePatches();

      const resolved = await service.patchNote(
        ctx,
        NOTE,
        'y',
        heading('H::Sub', { createTargetIfMissing: true }),
      );

      expect(resolved).toBe('H::Sub');
      expect(instructionOf(patches[0] as DispatchOpts).target).toEqual([repeatKey('H', 1), 'Sub']);
    });

    it('expands a bare leaf under a repeated ancestor and sends its disambiguated key', async () => {
      servePluginVersion(pool, '5.2.0');
      serveMapV2({ H: {}, [repeatKey('H', 1)]: { Sub: {} } });
      serveNote('# H\nfirst\n# H\n## Sub\nx\n');
      const patches = capturePatches();

      const resolved = await service.patchNote(ctx, NOTE, 'y', heading('Sub'));

      expect(resolved).toBe('H::Sub');
      expect(resolved).not.toContain(DUPLICATE_MARKER);
      expect(instructionOf(patches[0] as DispatchOpts).target).toEqual([repeatKey('H', 1), 'Sub']);
    });

    it('sends the disambiguated empty key for a unique heading under a repeated untitled heading', async () => {
      servePluginVersion(pool, '5.2.0');
      serveMapV2({ '': {}, [repeatKey('', 1)]: { Sub: {} } });
      serveNote('#\nfirst\n#\n## Sub\nx\n');
      const patches = capturePatches();

      const resolved = await service.patchNote(ctx, NOTE, 'y', heading('::Sub'));

      expect(resolved).toBe('::Sub');
      expect(resolved).not.toContain(DUPLICATE_MARKER);
      expect(instructionOf(patches[0] as DispatchOpts).target).toEqual([repeatKey('', 1), 'Sub']);
    });

    it('handles multi-level repeated ancestors (H::Mid::Sub)', async () => {
      servePluginVersion(pool, '5.2.0');
      serveMapV2({
        H: { Mid: {} },
        [repeatKey('H', 1)]: { Mid: { Sub: {} } },
      });
      serveNote('# H\n## Mid\n# H\n## Mid\n### Sub\nx\n');
      const patches = capturePatches();

      const resolved = await service.patchNote(ctx, NOTE, 'y', heading('H::Mid::Sub'));

      expect(resolved).toBe('H::Mid::Sub');
      expect(instructionOf(patches[0] as DispatchOpts).target).toEqual([
        repeatKey('H', 1),
        'Mid',
        'Sub',
      ]);
    });

    it('carries the disambiguated ancestor key onto 2.0 list continuations (`within`)', async () => {
      servePluginVersion(pool, '5.2.0');
      serveMapV2({ H: {}, [repeatKey('H', 1)]: { Sub: {} } });
      serveNote('# H\nfirst\n# H\n## Sub\n- one\n- two\n');
      const patches = capturePatches();

      const resolved = await service.patchNote(ctx, NOTE, '- three', heading('H::Sub'));

      expect(resolved).toBe('H::Sub');
      expect(instructionOf(patches[0] as DispatchOpts)).toEqual({
        targetType: 'heading',
        target: [repeatKey('H', 1), 'Sub'],
        operation: 'append',
        scope: 'content',
        within: -1,
        content: '\n- three',
        rejectIfContentPreexists: true,
      });
    });

    it('creates a missing tail under a unique deepest ancestor behind a repeated parent, with sectionLevel re-leveling', async () => {
      servePluginVersion(pool, '5.2.0');
      serveMapV2({ H: {}, [repeatKey('H', 1)]: { Sub: {} } });
      serveNote('# H\nfirst\n# H\n## Sub\nx\n');
      const patches = capturePatches();

      const resolved = await service.patchNote(
        ctx,
        NOTE,
        '#### Child\nbody\n',
        heading('H::Sub::New', { createTargetIfMissing: true }),
      );

      expect(resolved).toBe('H::Sub::New');
      expect(resolved).not.toContain(DUPLICATE_MARKER);
      expect(instructionOf(patches[0] as DispatchOpts)).toEqual({
        targetType: 'heading',
        target: [repeatKey('H', 1), 'Sub', 'New'],
        operation: 'append',
        content: '# Child\nbody\n',
        createTargetIfMissing: true,
        rejectIfContentPreexists: true,
      });
    });

    it('preserves disambiguated raw path when the note also has an integer-like heading', async () => {
      const reads = { map: 0, note: 0 };
      servePluginVersion(pool, '5.2.0');
      for (let i = 0; i < 2; i++) {
        pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply((opts) => {
          if (lower(opts.headers).accept === MAP_ACCEPT) {
            reads.map++;
            return {
              statusCode: 200,
              data: documentMapV2({ '2025': {}, [repeatKey('2025', 1)]: { Sub: {} } }),
            };
          }
          reads.note++;
          return { statusCode: 200, data: noteJson('N.md', '# 2025\nfirst\n# 2025\n## Sub\nx\n') };
        });
      }
      const patches = capturePatches();

      const resolved = await service.patchNote(ctx, NOTE, 'y', heading('2025::Sub'));

      expect(resolved).toBe('2025::Sub');
      expect(reads).toEqual({ map: 1, note: 1 });
      expect(instructionOf(patches[0] as DispatchOpts).target).toEqual([
        repeatKey('2025', 1),
        'Sub',
      ]);
    });

    it('refuses createTargetIfMissing when the deepest existing ancestor repeats (H::New), before any PATCH', async () => {
      servePluginVersion(pool, '5.2.0');
      serveMapV2({ H: {}, [repeatKey('H', 1)]: {} });
      // No note GET and no PATCH intercept — reaching either fails the test.

      const err = await rejectionOf(
        service.patchNote(ctx, NOTE, 'y', heading('H::New', { createTargetIfMissing: true })),
      );

      expect(err.code).toBe(JsonRpcErrorCode.Conflict);
      expect(err.message).not.toContain(DUPLICATE_MARKER);
      expect(err.data).toMatchObject({
        path: 'N.md',
        reason: 'ambiguous_section',
        candidates: ['H', 'H'],
      });
    });

    it('refuses createTargetIfMissing when a nested deepest existing ancestor repeats (H::Mid::New)', async () => {
      servePluginVersion(pool, '5.2.0');
      serveMapV2({
        H: { Mid: {} },
        [repeatKey('H', 1)]: { Mid: {} },
      });

      const err = await rejectionOf(
        service.patchNote(ctx, NOTE, 'y', heading('H::Mid::New', { createTargetIfMissing: true })),
      );

      expect(err.code).toBe(JsonRpcErrorCode.Conflict);
      expect(err.data).toMatchObject({
        path: 'N.md',
        reason: 'ambiguous_section',
        candidates: ['H::Mid', 'H::Mid'],
      });
    });

    it('refuses createTargetIfMissing under repeated untitled headings (::New)', async () => {
      servePluginVersion(pool, '5.2.0');
      serveMapV2({ '': {}, [repeatKey('', 1)]: {} });

      const err = await rejectionOf(
        service.patchNote(ctx, NOTE, 'y', heading('::New', { createTargetIfMissing: true })),
      );

      expect(err.code).toBe(JsonRpcErrorCode.Conflict);
      expect(err.data).toMatchObject({
        path: 'N.md',
        reason: 'ambiguous_section',
        candidates: ['', ''],
      });
    });

    it('leaves unique first-occurrence ancestor unchanged', async () => {
      servePluginVersion(pool, '5.2.0');
      serveMapV2({ H: { Sub: {} }, [repeatKey('H', 1)]: {} });
      serveNote('# H\n## Sub\nfirst\n# H\nsecond\n');
      const patches = capturePatches();

      await expect(service.patchNote(ctx, NOTE, 'y', heading('H::Sub'))).resolves.toBe('H::Sub');
      expect(instructionOf(patches[0] as DispatchOpts).target).toEqual(['H', 'Sub']);
    });

    it('leaves a missing path without createTargetIfMissing reaching PATCH (section_target_missing)', async () => {
      servePluginVersion(pool, '5.2.0');
      serveMapV2({ H: {}, [repeatKey('H', 1)]: {} });
      pool.intercept({ path: '/vault/N.md', method: 'PATCH' }).reply(404, {
        errorCode: 40400,
        message: 'Not Found\ncould not resolve heading target ["H","New"]',
      });

      await expect(service.patchNote(ctx, NOTE, 'y', heading('H::New'))).rejects.toMatchObject({
        data: { reason: 'section_target_missing' },
      });
    });

    it('leaves a create with no existing ancestor unchanged', async () => {
      servePluginVersion(pool, '5.2.0');
      serveMapV2({ H: {}, [repeatKey('H', 1)]: {} });
      const patches = capturePatches();

      await expect(
        service.patchNote(ctx, NOTE, 'y', heading('Fresh::New', { createTargetIfMissing: true })),
      ).resolves.toBe('Fresh::New');
      expect(instructionOf(patches[0] as DispatchOpts).target).toEqual(['Fresh', 'New']);
    });
  });

  describe('markdown-patch 1.x on Local REST API 4.x', () => {
    it('edits a unique heading under a repeated ancestor (H::Sub and H::Sub::New)', async () => {
      serveV1(['H', 'H::Sub'], '# H\nfirst\n# H\n## Sub\nx\n');
      const patches = capturePatches();

      await expect(service.patchNote(ctx, NOTE, 'y', heading('H::Sub'))).resolves.toBe('H::Sub');
      expect(decodeURIComponent(lower(patches[0]?.headers ?? {}).target ?? '')).toBe('H::Sub');

      pool
        .intercept({ path: '/vault/N.md', method: 'GET' })
        .reply(200, { headings: ['H', 'H::Sub'], blocks: [], frontmatterFields: [] });
      serveNote('# H\nfirst\n# H\n## Sub\nx\n');

      await expect(
        service.patchNote(ctx, NOTE, 'y', heading('H::Sub::New', { createTargetIfMissing: true })),
      ).resolves.toBe('H::Sub::New');
      expect(decodeURIComponent(lower(patches[1]?.headers ?? {}).target ?? '')).toBe('H::Sub::New');
    });

    it('supports bare leaf and untitled repeated ancestor (::Sub) on 1.x', async () => {
      serveV1(['::Sub'], '#\nfirst\n#\n## Sub\nx\n');
      const patches = capturePatches();

      await expect(service.patchNote(ctx, NOTE, 'y', heading('Sub'))).resolves.toBe('::Sub');
      expect(decodeURIComponent(lower(patches[0]?.headers ?? {}).target ?? '')).toBe('::Sub');
    });

    it('refuses createTargetIfMissing when the deepest existing ancestor repeats (ATX and setext), before any PATCH', async () => {
      serveV1(['H'], '# H\nfirst\n# H\nsecond\n');

      const atxErr = await rejectionOf(
        service.patchNote(ctx, NOTE, 'y', heading('H::New', { createTargetIfMissing: true })),
      );
      expect(atxErr.code).toBe(JsonRpcErrorCode.Conflict);
      expect(atxErr.data).toMatchObject({
        path: 'N.md',
        reason: 'ambiguous_section',
        candidates: ['H', 'H'],
      });

      pool
        .intercept({ path: '/vault/N.md', method: 'GET' })
        .reply(200, { headings: ['H', 'H::Mid'], blocks: [], frontmatterFields: [] });
      serveNote('H\n=\n\nMid\n---\n\nH\n=\n\nMid\n---\n');

      const setextErr = await rejectionOf(
        service.patchNote(ctx, NOTE, 'y', heading('H::Mid::New', { createTargetIfMissing: true })),
      );
      expect(setextErr.code).toBe(JsonRpcErrorCode.Conflict);
      expect(setextErr.data).toMatchObject({
        path: 'N.md',
        reason: 'ambiguous_section',
        candidates: ['H::Mid', 'H::Mid'],
      });
    });

    it('applies the same repeated-ancestor rules to 5.x table-row heading writes (which route through 1.x)', async () => {
      servePluginVersion(pool, '5.2.0');
      pool
        .intercept({ path: '/vault/N.md', method: 'GET' })
        .reply(200, { headings: ['H', 'H::Sub'], blocks: [], frontmatterFields: [] });
      serveNote('# H\nfirst\n# H\n## Sub\n| a |\n| - |\n| 1 |\n');
      const patches = capturePatches();

      await expect(
        service.patchNote(ctx, NOTE, '[["2"]]', heading('H::Sub', { contentType: 'json' })),
      ).resolves.toBe('H::Sub');
      expect(decodeURIComponent(lower(patches[0]?.headers ?? {}).target ?? '')).toBe('H::Sub');

      pool
        .intercept({ path: '/vault/N.md', method: 'GET' })
        .reply(200, { headings: ['H'], blocks: [], frontmatterFields: [] });
      serveNote('# H\nfirst\n# H\nsecond\n');
      await expect(
        service.patchNote(
          ctx,
          NOTE,
          '[["2"]]',
          heading('H::New', { contentType: 'json', createTargetIfMissing: true }),
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.Conflict,
        data: { reason: 'ambiguous_section', candidates: ['H', 'H'] },
      });
    });
  });
});
