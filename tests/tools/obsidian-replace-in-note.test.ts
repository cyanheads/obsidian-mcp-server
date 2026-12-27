/**
 * @fileoverview Handler tests for obsidian_replace_in_note (read → mutate → write).
 * @module tests/tools/obsidian-replace-in-note.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import type { ServerConfig } from '@/config/server-config.js';
import { obsidianAppendToNote } from '@/mcp-server/tools/definitions/obsidian-append-to-note.tool.js';
import { obsidianReplaceInNote } from '@/mcp-server/tools/definitions/obsidian-replace-in-note.tool.js';
import type { NoteTarget } from '@/services/obsidian/types.js';
import {
  contractErrorOf,
  installMovingTargetVault,
  MOVING_TARGET_NOTES,
  markdownText,
  setupHarness,
} from '../helpers.js';
import { installNoteVault } from '../note-vault.js';

const harness = setupHarness();

const cl = (n: number) => ({ headers: { 'content-length': String(n) } });

const noteJson = (content: string) => ({
  path: 'N.md',
  content,
  frontmatter: {},
  tags: [],
  stat: { ctime: 0, mtime: 0, size: content.length },
});

/** Stubs the GET → PUT → HEAD round-trip for a successful replace. */
function stubReplaceFlow(beforeContent: string, afterSize: number) {
  const pool = harness.current().pool;
  let putBody = '';
  pool
    .intercept({ path: '/vault/N.md', method: 'GET' })
    .reply(200, noteJson(beforeContent), { headers: { 'content-type': 'application/json' } });
  pool.intercept({ path: '/vault/N.md', method: 'PUT' }).reply((opts) => {
    putBody = String(opts.body ?? '');
    return { statusCode: 200, data: '' };
  });
  pool.intercept({ path: '/vault/N.md', method: 'HEAD' }).reply(200, '', cl(afterSize));
  return () => putBody;
}

describe('obsidian_replace_in_note', () => {
  it('applies replacements sequentially and writes the result back', async () => {
    const before = 'Hello world. Hello there.';
    const after = 'Hi earth. Hi there.';
    const getBody = stubReplaceFlow(before, Buffer.byteLength(after, 'utf8'));

    const out = await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        replacements: [
          { search: 'Hello', replace: 'Hi' },
          { search: 'Hi world', replace: 'Hi earth' },
        ],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(getBody()).toBe(after);
    expect(out.totalReplacements).toBe(3);
    expect(out.perReplacement).toEqual([
      { search: 'Hello', count: 2, bodyCount: 2, frontmatterCount: 0 },
      { search: 'Hi world', count: 1, bodyCount: 1, frontmatterCount: 0 },
    ]);
    expect(out.previousSizeInBytes).toBe(Buffer.byteLength(before, 'utf8'));
    expect(out.currentSizeInBytes).toBe(Buffer.byteLength(after, 'utf8'));
  });

  it('skips the write when no replacement matched and currentSize equals previousSize', async () => {
    let putCalls = 0;
    harness
      .current()
      .pool.intercept({ path: '/vault/N.md', method: 'GET' })
      .reply(200, noteJson('untouched'), { headers: { 'content-type': 'application/json' } });
    harness
      .current()
      .pool.intercept({ path: '/vault/N.md', method: 'PUT' })
      .reply(() => {
        putCalls++;
        return { statusCode: 200, data: '' };
      });

    const out = await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        replacements: [{ search: 'absent', replace: 'present' }],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(out.totalReplacements).toBe(0);
    expect(putCalls).toBe(0);
    expect(out.previousSizeInBytes).toBe(out.currentSizeInBytes);
  });

  it('honors useRegex and caseSensitive flags', async () => {
    const before = 'Foo foo FOO';
    const after = 'bar bar bar';
    const getBody = stubReplaceFlow(before, Buffer.byteLength(after, 'utf8'));

    const out = await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        replacements: [{ search: 'foo', replace: 'bar', useRegex: true, caseSensitive: false }],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(out.totalReplacements).toBe(3);
    expect(getBody()).toBe(after);
  });

  it('honors $1/$2 capture-group references in regex replacements', async () => {
    const before = 'The quick brown fox.';
    const after = 'The brown quick fox.';
    const getBody = stubReplaceFlow(before, Buffer.byteLength(after, 'utf8'));

    const out = await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        replacements: [{ search: '(quick) (brown)', replace: '$2 $1', useRegex: true }],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(getBody()).toBe(after);
    expect(out.totalReplacements).toBe(1);
  });

  it('honors wholeWord in literal mode (avoids substring matches)', async () => {
    const before = 'cat scatter category cat.';
    const after = 'dog scatter category dog.';
    const getBody = stubReplaceFlow(before, Buffer.byteLength(after, 'utf8'));

    const out = await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        replacements: [{ search: 'cat', replace: 'dog', wholeWord: true }],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(getBody()).toBe(after);
    expect(out.totalReplacements).toBe(2);
  });

  it('honors wholeWord in regex mode (wraps the pattern in \\b…\\b)', async () => {
    const before = 'foo foobar foo';
    const after = 'X foobar X';
    const getBody = stubReplaceFlow(before, Buffer.byteLength(after, 'utf8'));

    const out = await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        replacements: [{ search: 'fo+', replace: 'X', useRegex: true, wholeWord: true }],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(getBody()).toBe(after);
    expect(out.totalReplacements).toBe(2);
  });

  it('honors flexibleWhitespace in literal mode (collapses runs of whitespace)', async () => {
    const before = 'the  quick\tbrown\nfox  jumps';
    const after = 'the  slow red\nfox  jumps';
    const getBody = stubReplaceFlow(before, Buffer.byteLength(after, 'utf8'));

    const out = await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        replacements: [{ search: 'quick brown', replace: 'slow red', flexibleWhitespace: true }],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(getBody()).toBe(after);
    expect(out.totalReplacements).toBe(1);
  });

  it('keeps `$1` literal in literal mode with wholeWord (no capture-group expansion)', async () => {
    const before = 'cat sat';
    const after = 'dog$1 sat';
    const getBody = stubReplaceFlow(before, Buffer.byteLength(after, 'utf8'));

    await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        replacements: [{ search: 'cat', replace: 'dog$1', wholeWord: true }],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(getBody()).toBe(after);
  });

  it('throws regex_invalid (ValidationError) on a malformed regex', async () => {
    harness
      .current()
      .pool.intercept({ path: '/vault/N.md', method: 'GET' })
      .reply(200, noteJson('body'), { headers: { 'content-type': 'application/json' } });

    await expect(
      obsidianReplaceInNote.handler(
        obsidianReplaceInNote.input.parse({
          target: { type: 'path', path: 'N.md' },
          replacements: [{ search: '(', replace: 'x', useRegex: true }],
        }),
        createMockContext({ errors: obsidianReplaceInNote.errors }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'regex_invalid' },
    });
  });

  it('throws regex_unsafe (ValidationError) for a catastrophic-backtracking useRegex pattern', async () => {
    // The note is read first, but the guard must reject before the pattern is
    // compiled and run over the body. No PUT intercept is registered, so any
    // write attempt would fail the test.
    harness
      .current()
      .pool.intercept({ path: '/vault/N.md', method: 'GET' })
      .reply(200, noteJson('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!'), {
        headers: { 'content-type': 'application/json' },
      });

    await expect(
      obsidianReplaceInNote.handler(
        obsidianReplaceInNote.input.parse({
          target: { type: 'path', path: 'N.md' },
          replacements: [{ search: '(a+)+$', useRegex: true, replace: 'x' }],
        }),
        createMockContext({ errors: obsidianReplaceInNote.errors }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'regex_unsafe' },
    });
  });
});

const FM_NOTE = [
  '---',
  'title: MCP Review Scratch',
  'status: draft',
  'tags:',
  '  - alpha',
  '  - beta',
  '---',
  '',
  '# MCP Review Scratch',
  '',
  'Body text mentioning draft.',
  '',
].join('\n');

/** The frontmatter prefix of `FM_NOTE`, fences included — the bytes a body-scoped edit may not touch. */
const FM_PREFIX = FM_NOTE.slice(0, FM_NOTE.indexOf('\n# MCP Review Scratch'));

/** GET only — for cases that must not reach the PUT at all. */
function stubReadOnly(content: string): () => number {
  let puts = 0;
  const pool = harness.current().pool;
  pool
    .intercept({ path: '/vault/N.md', method: 'GET' })
    .reply(200, noteJson(content), { headers: { 'content-type': 'application/json' } });
  pool.intercept({ path: '/vault/N.md', method: 'PUT' }).reply(() => {
    puts++;
    return { statusCode: 200, data: '' };
  });
  return () => puts;
}

describe('obsidian_replace_in_note / scope', () => {
  it('defaults to the body and leaves the frontmatter block byte-identical', async () => {
    const getBody = stubReplaceFlow(FM_NOTE, 0);

    const out = await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        replacements: [{ search: 'MCP Review Scratch', replace: 'MCP Review Scratch: v2' }],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(getBody()).toBe(FM_NOTE.replace('# MCP Review Scratch', '# MCP Review Scratch: v2'));
    expect(getBody().startsWith(FM_PREFIX)).toBe(true);
    expect(out.totalReplacements).toBe(1);
    expect(out.perReplacement).toEqual([
      { search: 'MCP Review Scratch', count: 1, bodyCount: 1, frontmatterCount: 0 },
    ]);
  });

  it('does not count or rewrite a frontmatter-only match under the default scope', async () => {
    const puts = stubReadOnly(FM_NOTE);

    const out = await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        replacements: [{ search: 'status: draft', replace: 'status: published' }],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(out.totalReplacements).toBe(0);
    expect(puts()).toBe(0);
  });

  it('rewrites only the YAML when scope is "frontmatter"', async () => {
    const getBody = stubReplaceFlow(FM_NOTE, 0);

    const out = await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        scope: 'frontmatter',
        replacements: [{ search: 'draft', replace: 'published' }],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(getBody()).toBe(FM_NOTE.replace('status: draft', 'status: published'));
    expect(out.perReplacement).toEqual([
      { search: 'draft', count: 1, bodyCount: 0, frontmatterCount: 1 },
    ]);
  });

  it('counts body and frontmatter hits separately when scope is "both"', async () => {
    const getBody = stubReplaceFlow(FM_NOTE, 0);

    const out = await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        scope: 'both',
        replacements: [{ search: 'draft', replace: 'published' }],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(getBody()).toBe(
      FM_NOTE.replace('status: draft', 'status: published').replace(
        'mentioning draft.',
        'mentioning published.',
      ),
    );
    expect(out.totalReplacements).toBe(2);
    expect(out.perReplacement).toEqual([
      { search: 'draft', count: 2, bodyCount: 1, frontmatterCount: 1 },
    ]);
  });

  it('reports zero matches for scope "frontmatter" on a note that has none', async () => {
    const puts = stubReadOnly('# Heading\n\ntitle here\n');

    const out = await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        scope: 'frontmatter',
        replacements: [{ search: 'title', replace: 'heading' }],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(out.totalReplacements).toBe(0);
    expect(puts()).toBe(0);
  });

  it('leaves a frontmatter-only note with an empty body untouched under the default scope', async () => {
    const puts = stubReadOnly('---\ntitle: a\n---\n');

    const out = await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        replacements: [{ search: 'title', replace: 'heading' }],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(out.totalReplacements).toBe(0);
    expect(puts()).toBe(0);
  });

  it('treats a `---` rule inside the body as body text and keeps the real fence', async () => {
    const before = '---\ntitle: a\n---\n\nIntro\n\n---\n\nOutro\n';
    const getBody = stubReplaceFlow(before, 0);

    const out = await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        replacements: [{ search: '---', replace: '===' }],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(getBody()).toBe('---\ntitle: a\n---\n\nIntro\n\n===\n\nOutro\n');
    expect(out.perReplacement).toEqual([
      { search: '---', count: 1, bodyCount: 1, frontmatterCount: 0 },
    ]);
  });

  it('treats an unterminated fence as body text', async () => {
    const before = '---\ntitle: a\n\nNo closing fence.\n';
    const getBody = stubReplaceFlow(before, 0);

    const out = await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        replacements: [{ search: 'title', replace: 'heading' }],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(getBody()).toBe('---\nheading: a\n\nNo closing fence.\n');
    expect(out.perReplacement).toEqual([
      { search: 'title', count: 1, bodyCount: 1, frontmatterCount: 0 },
    ]);
  });

  it('preserves a CRLF frontmatter block byte-for-byte under the default scope', async () => {
    const before = '---\r\ntitle: a\r\n---\r\n\r\nBody title here.\r\n';
    const getBody = stubReplaceFlow(before, 0);

    await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        replacements: [{ search: 'title', replace: 'heading' }],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(getBody()).toBe('---\r\ntitle: a\r\n---\r\n\r\nBody heading here.\r\n');
  });

  it('rewrites nested YAML past the first level without disturbing its siblings', async () => {
    const before = '---\nmeta:\n  inner:\n    deep: draft\nstatus: draft\n---\n\nBody.\n';
    const getBody = stubReplaceFlow(before, 0);

    const out = await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        scope: 'frontmatter',
        replacements: [{ search: 'deep: draft', replace: 'deep: published' }],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(getBody()).toBe(
      '---\nmeta:\n  inner:\n    deep: published\nstatus: draft\n---\n\nBody.\n',
    );
    expect(out.perReplacement).toEqual([
      { search: 'deep: draft', count: 1, bodyCount: 0, frontmatterCount: 1 },
    ]);
  });
});

describe('obsidian_replace_in_note / frontmatter validation', () => {
  const invalidCases: Array<[string, string, string]> = [
    ['an unquoted colon breaking a scalar', 'MCP Review Scratch', 'MCP Review Scratch: v2'],
    ['a rewritten list marker becoming a YAML alias', '  - ', '  * '],
    ['a stray quote truncating a scalar', 'status: draft', 'status: "draft'],
  ];

  it.each(invalidCases)(
    'fails closed on %s and writes nothing',
    async (_label, search, replace) => {
      const puts = stubReadOnly(FM_NOTE);

      expect(
        await contractErrorOf(obsidianReplaceInNote, {
          target: { type: 'path', path: 'N.md' },
          scope: 'both',
          replacements: [{ search, replace }],
        }),
      ).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'frontmatter_invalid',
          recovery: {
            hint: obsidianReplaceInNote.errors?.find((e) => e.reason === 'frontmatter_invalid')
              ?.recovery,
          },
        },
      });
      expect(puts()).toBe(0);
    },
  );

  it('does not run the check when the frontmatter is out of scope', async () => {
    const before = '---\ntitle: a\n---\n\nRename Foo here.\n';
    const getBody = stubReplaceFlow(before, 0);

    await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        replacements: [{ search: 'Foo', replace: 'Foo: bar' }],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(getBody()).toBe('---\ntitle: a\n---\n\nRename Foo: bar here.\n');
  });

  it('does not catch a rewrite that renames a key but still parses', async () => {
    const getBody = stubReplaceFlow(FM_NOTE, 0);

    const out = await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        scope: 'frontmatter',
        replacements: [{ search: 'status:', replace: 'state:' }],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(getBody()).toBe(FM_NOTE.replace('status: draft', 'state: draft'));
    expect(out.totalReplacements).toBe(1);
  });
});

describe('obsidian_replace_in_note / format()', () => {
  it('renders the per-scope counts alongside the total', () => {
    const render = obsidianReplaceInNote.format;
    if (!render) throw new Error('obsidian_replace_in_note declares no format()');
    const text = render({
      path: 'N.md',
      totalReplacements: 4,
      perReplacement: [
        { search: 'draft', count: 3, bodyCount: 2, frontmatterCount: 1 },
        { search: 'todo', count: 1, bodyCount: 1, frontmatterCount: 0 },
      ],
      previousSizeInBytes: 10,
      currentSizeInBytes: 12,
    })
      .map((c) => (c.type === 'text' ? c.text : ''))
      .join('\n');

    expect(text).toBe(
      [
        '**Replaced in N.md**',
        '*Total replacements:* 4',
        '*Size:* 10 → 12 bytes',
        '',
        '**Per replacement**',
        '- `draft` → 3 matches (body 2, frontmatter 1)',
        '- `todo` → 1 match (body 1, frontmatter 0)',
      ].join('\n'),
    );
  });
});

describe('obsidian_replace_in_note / replaceAll false across scopes', () => {
  it('spends its single substitution on the frontmatter when both are in scope', async () => {
    const getBody = stubReplaceFlow(FM_NOTE, 0);

    const out = await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        scope: 'both',
        replacements: [{ search: 'draft', replace: 'published', replaceAll: false }],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(getBody()).toBe(FM_NOTE.replace('status: draft', 'status: published'));
    expect(out.perReplacement).toEqual([
      { search: 'draft', count: 1, bodyCount: 0, frontmatterCount: 1 },
    ]);
  });

  it('falls through to the body when the frontmatter has no match', async () => {
    const getBody = stubReplaceFlow(FM_NOTE, 0);

    const out = await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        scope: 'both',
        replacements: [{ search: 'Body text', replace: 'Prose', replaceAll: false }],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(getBody()).toBe(FM_NOTE.replace('Body text', 'Prose'));
    expect(out.perReplacement).toEqual([
      { search: 'Body text', count: 1, bodyCount: 1, frontmatterCount: 0 },
    ]);
  });
});

/**
 * An empty properties block is a block. Reading its fences as body text put
 * them back in scope for the default `body` scope, where a replacement could
 * rewrite them and cost the note its block entirely.
 */
describe('obsidian_replace_in_note / empty properties block', () => {
  const EMPTY_BLOCK = '---\n---\n# Heading\n\nDraft text.\n';

  it('keeps the fences of an empty block out of the default body scope', async () => {
    let putCalls = 0;
    harness
      .current()
      .pool.intercept({ path: '/vault/N.md', method: 'GET' })
      .reply(200, noteJson(EMPTY_BLOCK), { headers: { 'content-type': 'application/json' } });
    harness
      .current()
      .pool.intercept({ path: '/vault/N.md', method: 'PUT' })
      .reply(() => {
        putCalls++;
        return { statusCode: 200, data: '' };
      });
    // Stubbed so a write that shouldn't happen fails the assertions, not the transport.
    harness.current().pool.intercept({ path: '/vault/N.md', method: 'HEAD' }).reply(200, '', cl(0));

    const out = await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        replacements: [{ search: '---', replace: '===' }],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(putCalls).toBe(0);
    expect(out.totalReplacements).toBe(0);
    expect(out.perReplacement).toEqual([
      { search: '---', count: 0, bodyCount: 0, frontmatterCount: 0 },
    ]);
  });

  it('reports 0 frontmatter matches for an empty block rather than reaching the body', async () => {
    let putCalls = 0;
    harness
      .current()
      .pool.intercept({ path: '/vault/N.md', method: 'GET' })
      .reply(200, noteJson(EMPTY_BLOCK), { headers: { 'content-type': 'application/json' } });
    harness
      .current()
      .pool.intercept({ path: '/vault/N.md', method: 'PUT' })
      .reply(() => {
        putCalls++;
        return { statusCode: 200, data: '' };
      });

    const out = await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        scope: 'frontmatter',
        replacements: [{ search: 'Draft', replace: 'Final' }],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(putCalls).toBe(0);
    expect(out.perReplacement).toEqual([
      { search: 'Draft', count: 0, bodyCount: 0, frontmatterCount: 0 },
    ]);
  });

  it.each([
    ['LF', '---\n---\nBody\n', 'a: 1', '---\na: 1\n---\nBody\n'],
    ['CRLF', '---\r\n---\r\nBody\r\n', 'a: 1', '---\r\na: 1\r\n---\r\nBody\r\n'],
    ['its own line ending', '---\n---\nBody\n', 'a: 1\n', '---\na: 1\n---\nBody\n'],
  ])(
    'keeps the closing fence on its own line when properties fill an empty block: %s',
    async (_label, before, replace, after) => {
      const { counts, written } = await replaceIn(
        before,
        [{ search: '^', replace, useRegex: true }],
        'frontmatter',
      );
      expect(written).toBe(after);
      expect(counts).toEqual([[1, 0]]);
    },
  );

  it('reassembles an empty block byte-identically around a body edit', async () => {
    const after = EMPTY_BLOCK.replace('Draft text.', 'Final text.');
    const getBody = stubReplaceFlow(EMPTY_BLOCK, Buffer.byteLength(after, 'utf8'));

    const out = await obsidianReplaceInNote.handler(
      obsidianReplaceInNote.input.parse({
        target: { type: 'path', path: 'N.md' },
        scope: 'both',
        replacements: [{ search: 'Draft', replace: 'Final' }],
      }),
      createMockContext({ errors: obsidianReplaceInNote.errors }),
    );

    expect(getBody()).toBe(after);
    expect(out.perReplacement).toEqual([
      { search: 'Draft', count: 1, bodyCount: 1, frontmatterCount: 0 },
    ]);
  });
});

type ReplacementInput = { search: string; replace: string } & Partial<
  Record<'caseSensitive' | 'flexibleWhitespace' | 'replaceAll' | 'useRegex' | 'wholeWord', boolean>
>;

/**
 * Run `replacements` over a note holding `content` through the production
 * result pipeline: the output, the rendered text, and the bytes written, which
 * stay `undefined` when nothing was.
 */
async function replaceIn(
  content: string,
  replacements: ReplacementInput[],
  scope: 'body' | 'both' | 'frontmatter' = 'body',
) {
  const pool = harness.current().pool;
  let written: string | undefined;
  pool
    .intercept({ path: '/vault/N.md', method: 'GET' })
    .reply(200, noteJson(content), { headers: { 'content-type': 'application/json' } });
  pool.intercept({ path: '/vault/N.md', method: 'PUT' }).reply((opts) => {
    written = String(opts.body ?? '');
    return { statusCode: 200, data: '' };
  });
  pool.intercept({ path: '/vault/N.md', method: 'HEAD' }).reply(200, '', cl(0));

  const res = await runToolContract(obsidianReplaceInNote, {
    target: { type: 'path', path: 'N.md' },
    scope,
    replacements,
  });
  expect(res.isError, JSON.stringify(res.structuredContent)).toBeFalsy();
  const structured = res.structuredContent as { notice?: string };
  return {
    counts: obsidianReplaceInNote.output
      .parse(structured)
      .perReplacement.map(({ bodyCount, frontmatterCount }) => [frontmatterCount, bodyCount]),
    notice: structured.notice,
    text: (res.content ?? []).map((c) => (c.type === 'text' ? c.text : '')).join(''),
    written,
  };
}

describe('obsidian_replace_in_note / what each option matches and writes', () => {
  it.each<[string, string, ReplacementInput, string, number]>([
    ['first match only', 'a a a', { search: 'a', replace: 'b', replaceAll: false }, 'b a a', 1],
    ['no overlap', 'aaa', { search: 'aa', replace: 'b' }, 'ba', 1],
    ['`$&` as text', 'cost', { search: 'cost', replace: "$& $1 $'" }, "$& $1 $'", 1],
    [
      '`$&` as text, any case',
      'Cost COST',
      { search: 'cost', replace: '$&', caseSensitive: false },
      '$& $&',
      2,
    ],
    [
      'first match only, any case',
      'Cost COST',
      { search: 'cost', replace: 'x', caseSensitive: false, replaceAll: false },
      'x COST',
      1,
    ],
    [
      'regex characters as text, any case',
      'a.b A.B axb',
      { search: 'a.b', replace: 'x', caseSensitive: false },
      'x x axb',
      2,
    ],
    [
      'no Unicode case folding',
      'mass maſs',
      { search: 'MASS', replace: 'x', caseSensitive: false },
      'x maſs',
      1,
    ],
    [
      '`$&` as text, flexible whitespace',
      'x  \n foo',
      { search: ' foo', replace: '$&', flexibleWhitespace: true },
      'x$&',
      1,
    ],
    [
      'whitespace-only search, flexible whitespace',
      'a \n b\tc',
      { search: '  ', replace: '_', flexibleWhitespace: true },
      'a_b_c',
      2,
    ],
    [
      'regex groups by number, name, and whole match',
      'ann@home',
      { search: '(?<who>\\w+)@(\\w+)', replace: '$2@$<who> ($&)', useRegex: true },
      'home@ann (ann@home)',
      1,
    ],
    [
      'regex, first match only',
      'a1 a2',
      { search: 'a(\\d)', replace: '$1', useRegex: true, replaceAll: false },
      '1 a2',
      1,
    ],
    [
      'regex `^` once per text',
      'a\nb',
      { search: '^', replace: '> ', useRegex: true },
      '> a\nb',
      1,
    ],
    [
      'regex without the `u` flag',
      '😀',
      { search: '^.', replace: '', useRegex: true },
      '\ude00',
      1,
    ],
    [
      'regex escaped hyphen',
      'foo-bar',
      { search: 'foo\\-bar', replace: 'x', useRegex: true },
      'x',
      1,
    ],
    [
      'a search longer than a compiled regex can be',
      `${'(é) '.repeat(500_000)}end`,
      { search: '(é) '.repeat(500_000), replace: '' },
      'end',
      1,
    ],
  ])('%s', async (_label, before, replacement, after, count) => {
    const { counts, written } = await replaceIn(before, [replacement]);
    expect(written).toBe(after);
    expect(counts).toEqual([[0, count]]);
  });

  it('accepts a 1,024-character regex and refuses one longer, or with nested quantifiers', async () => {
    const { counts } = await replaceIn('b', [
      { search: `b${'a?'.repeat(511)}$`, replace: '', useRegex: true },
    ]);
    expect(counts).toEqual([[0, 1]]);

    for (const search of ['a'.repeat(1025), '(a+)+']) {
      stubReadOnly('b');
      expect(
        await contractErrorOf(obsidianReplaceInNote, {
          target: { type: 'path', path: 'N.md' },
          replacements: [{ search, replace: '', useRegex: true }],
        }),
      ).toMatchObject({ data: { reason: 'regex_unsafe' } });
    }
  });
});

describe('obsidian_replace_in_note / a literal search too long to compile', () => {
  // It starts and ends in an ASCII letter: V8 runs any other exact search as a string search, at any length.
  const LONG = `${'e (é) '.repeat(400_000)}e`;

  it.each<[string, Record<string, boolean>]>([
    ['caseSensitive: false', { caseSensitive: false }],
    ['wholeWord: true', { wholeWord: true }],
    ['flexibleWhitespace: true', { flexibleWhitespace: true }],
  ])('fails as search_too_long with %s, without repeating the search', async (_label, options) => {
    stubReadOnly(`${LONG}end`);
    const error = await contractErrorOf(obsidianReplaceInNote, {
      target: { type: 'path', path: 'N.md' },
      replacements: [
        { search: 'end', replace: 'fin' },
        { search: LONG, replace: '', ...options },
      ],
    });
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'search_too_long',
        recovery: { hint: expect.stringContaining('`caseSensitive: true`') },
      },
    });
    expect(error.message).toContain('`replacements[1].search`');
    expect(JSON.stringify(error).length).toBeLessThan(1_000);
  });
});

/** The rule's own table is in `tests/tools/_shared/replace-match.test.ts`; these prove the wiring. */
describe('obsidian_replace_in_note / wholeWord', () => {
  const NOTE = 'Zoë met José and Jos. Zoëlla wrote C++. Привет';

  it.each<[string, string]>([
    ['Jos', 'Zoë met José and _. Zoëlla wrote C++. Привет'],
    ['Zoë', '_ met José and Jos. Zoëlla wrote C++. Привет'],
    ['José', 'Zoë met _ and Jos. Zoëlla wrote C++. Привет'],
    ['Zoëlla', 'Zoë met José and Jos. _ wrote C++. Привет'],
    ['C++', 'Zoë met José and Jos. Zoëlla wrote _. Привет'],
    ['Привет', 'Zoë met José and Jos. Zoëlla wrote C++. _'],
  ])('changes only the whole word %s, literally and by regex', async (search, after) => {
    for (const useRegex of [false, true]) {
      const { counts, written } = await replaceIn(NOTE, [
        {
          search: useRegex ? search.replaceAll('+', '\\+') : search,
          replace: '_',
          wholeWord: true,
          useRegex,
        },
      ]);
      expect(written).toBe(after);
      expect(counts).toEqual([[0, 1]]);
    }
  });

  it('expands `$1`, `$<name>`, and `$&` from the caller’s own groups in regex mode only', async () => {
    const regex = await replaceIn('Zoë Zoëlla', [
      { search: '(Z)(?<rest>oë)', replace: '$<rest>$1[$&]', useRegex: true, wholeWord: true },
    ]);
    expect(regex.written).toBe('oëZ[Zoë] Zoëlla');

    const literal = await replaceIn('Zoë Zoëlla', [
      { search: 'Zoë', replace: '$1 $<rest> $&', wholeWord: true },
    ]);
    expect(literal.written).toBe('$1 $<rest> $& Zoëlla');
  });

  it('runs a regex that is valid only without the `u` flag', async () => {
    const { written } = await replaceIn('a foo-bar foo-bars', [
      { search: 'foo\\-bar', replace: 'x', useRegex: true, wholeWord: true },
    ]);
    expect(written).toBe('a x foo-bars');
  });

  it.each([['a)|(?:b'], [')('], ['(']])(
    'refuses the invalid regex %j as regex_invalid',
    async (search) => {
      stubReadOnly('a b');
      expect(
        await contractErrorOf(obsidianReplaceInNote, {
          target: { type: 'path', path: 'N.md' },
          replacements: [{ search, replace: 'x', useRegex: true, wholeWord: true }],
        }),
      ).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'regex_invalid',
          recovery: {
            hint: 'Use a valid ECMAScript regex, or set useRegex to false to match `search` as a literal string.',
          },
        },
      });
    },
  );

  it('applies the length and nested-quantifier limits to the caller’s pattern alone', async () => {
    const { counts } = await replaceIn(`x ${'é'.repeat(1024)} y`, [
      { search: 'é'.repeat(1024), replace: '', useRegex: true, wholeWord: true },
    ]);
    expect(counts).toEqual([[0, 1]]);

    for (const search of ['é'.repeat(1025), '(a+)+']) {
      stubReadOnly('b');
      expect(
        await contractErrorOf(obsidianReplaceInNote, {
          target: { type: 'path', path: 'N.md' },
          replacements: [{ search, replace: '', useRegex: true, wholeWord: true }],
        }),
      ).toMatchObject({ data: { reason: 'regex_unsafe' } });
    }
  });
});

/** Each check has its own table in `tests/tools/_shared/replace-match.test.ts`; these prove the wiring. */
describe('obsidian_replace_in_note / notice for a replacement that matched nothing', () => {
  it('names every option that would have matched, and writes nothing', async () => {
    const { counts, notice, text, written } = await replaceIn(
      '---\ntitle: Weekly sync\n---\n\n# Weekly Sync\n',
      [{ search: 'Weekly sync', replace: 'Standup' }],
    );
    const line =
      '`replacements[0]` matched nothing. It would have had 1 match with `scope: "frontmatter"`, or 1 match with `caseSensitive: false`.';
    expect(notice).toBe(line);
    expect(text).toContain(`> ${line}`);
    expect(counts).toEqual([[0, 0]]);
    expect(written).toBeUndefined();
  });

  it('gives each failing replacement its own line, by index, and skips the ones that matched', async () => {
    const { counts, notice, text, written } = await replaceIn('foo Kickoff\n', [
      { search: 'foo', replace: 'bar' },
      { search: 'foo', replace: 'baz' },
      { search: 'kickoff', replace: 'x' },
    ]);
    const second =
      '`replacements[1]` matched nothing. An earlier replacement in this call changed the text it would have matched.';
    const third =
      '`replacements[2]` matched nothing. It would have had 1 match with `caseSensitive: false`.';
    expect(notice).toBe(`${second}\n${third}`);
    expect(text).toContain(`> ${second}\n> ${third}`);
    expect(counts).toEqual([
      [0, 1],
      [0, 0],
      [0, 0],
    ]);
    expect(written).toBe('bar Kickoff\n');
  });

  it('sends no notice when every replacement matched', async () => {
    const { notice, text } = await replaceIn('foo bar\n', [
      { search: 'foo', replace: 'a' },
      { search: 'bar', replace: 'b' },
    ]);
    expect(notice).toBeUndefined();
    expect(text).not.toContain('replacements[');
  });

  it.each([
    ['a backtick', "it's `ok`", 'It’s `ok`', 'U+2019'],
    ['a line break', "it's ok *now*", 'It’s ok\n*now*', 'U+2019, U+000A'],
  ])(
    'renders a quoted spelling holding %s so it reads back as written',
    async (_label, search, spelling, points) => {
      const { notice, text } = await replaceIn(`${spelling}\n`, [{ search, replace: 'x' }]);
      expect(notice).toContain('1 match with `search` as the note spells it');
      const read = `replacements[0] matched nothing. It would have had 1 match with search as the note spells it, ${spelling} (${points}).`;
      expect(markdownText(notice ?? '')).toBe(read);
      expect(markdownText(text)).toContain(read);
    },
  );
});

describe('obsidian_replace_in_note / calls sharing a note', () => {
  const replace = (replacements: ReplacementInput[], target: NoteTarget = N) =>
    runToolContract(obsidianReplaceInNote, { target, replacements });
  const N: NoteTarget = { type: 'path', path: 'N.md' };

  it.each(['5.6.0', '5.4.0'] as const)(
    'keeps both of two parallel edits, and an append beside one — plugin %s',
    async (plugin) => {
      const vault = installNoteVault({ 'N.md': 'w1 w2\n' }, { plugin });
      const results = await Promise.all([
        replace([{ search: 'w1', replace: 'one' }]),
        replace([{ search: 'w2', replace: 'two' }]),
        runToolContract(obsidianAppendToNote, { target: N, content: 'three\n' }),
      ]);
      expect(results.map((r) => r.structuredContent)).toMatchObject([
        { totalReplacements: 1, previousSizeInBytes: 6, currentSizeInBytes: 7 },
        { totalReplacements: 1, previousSizeInBytes: 7, currentSizeInBytes: 8 },
        { previousSizeInBytes: 8, currentSizeInBytes: 14 },
      ]);
      expect(vault.text('N.md')).toBe('one two\nthree\n');
    },
  );

  it('describes the attempt that was written when an outside write makes it start over', async () => {
    const vault = installNoteVault({ 'N.md': 'foo Bar\n' });
    let edits = 0;
    vault.before = ({ method }) => {
      if (method === 'PUT' && edits++ === 0) vault.outside('N.md', 'foo foo bar\n');
    };
    const res = await replace([
      { search: 'foo', replace: 'x' },
      { search: 'bar', replace: 'y' },
      { search: 'zed', replace: 'z', caseSensitive: false },
    ]);
    expect(vault.text('N.md')).toBe('x x y\n');
    expect(res.structuredContent).toEqual({
      path: 'N.md',
      totalReplacements: 3,
      perReplacement: [
        { search: 'foo', count: 2, bodyCount: 2, frontmatterCount: 0 },
        { search: 'bar', count: 1, bodyCount: 1, frontmatterCount: 0 },
        { search: 'zed', count: 0, bodyCount: 0, frontmatterCount: 0 },
      ],
      previousSizeInBytes: 12,
      currentSizeInBytes: 6,
      notice:
        '`replacements[2]` matched nothing. These checks found nothing either: any mix of letter case, whitespace, quote, dash, and accent forms.',
    });
  });

  it('writes nothing when an outside write takes the match away', async () => {
    const vault = installNoteVault({ 'N.md': 'foo\n' });
    vault.before = ({ method }) => {
      if (method === 'PUT') vault.outside('N.md', 'Foo!\n');
    };
    const res = await replace([{ search: 'foo', replace: 'x' }]);
    expect(vault.text('N.md')).toBe('Foo!\n');
    expect(res.structuredContent).toMatchObject({
      totalReplacements: 0,
      previousSizeInBytes: 5,
      currentSizeInBytes: 5,
      notice:
        '`replacements[0]` matched nothing. It would have had 1 match with `caseSensitive: false`.',
    });
  });

  it('edits the text an active note holds once its turn comes', async () => {
    const vault = installNoteVault({ 'N.md': 'foo\n' }, { active: 'N.md' });
    vault.after = ({ route }) => {
      if (route === '/active/') vault.outside('N.md', 'foo and more\n');
    };
    await replace([{ search: 'foo', replace: 'x' }], { type: 'active' });
    expect(vault.text('N.md')).toBe('x and more\n');
  });

  it('fails conflict, with nothing written, on a note another program keeps changing', async () => {
    const vault = installNoteVault({ 'N.md': 'foo\n' });
    let version = 0;
    vault.before = ({ method }) => {
      if (method === 'PUT') vault.outside('N.md', `foo ${++version}\n`);
    };
    const error = await contractErrorOf(obsidianReplaceInNote, {
      target: N,
      replacements: [{ search: 'foo', replace: 'x' }],
    });
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Conflict,
      data: {
        reason: 'conflict',
        recovery: {
          hint: 'Read the note with obsidian_get_note to see what it holds, then repeat the call only if the change is not in it.',
        },
      },
    });
    expect(vault.text('N.md')).toBe(`foo ${version}\n`);
  });
});

/**
 * An `active` or `periodic` target is resolved by the read; the write goes to
 * the note that read returned even when the target has moved to another note
 * since.
 */
describe('obsidian_replace_in_note writes to the note its read resolved', () => {
  it.each<[string, NoteTarget, string, Partial<ServerConfig>]>([
    ['active, no path policy', { type: 'active' }, '/active/', {}],
    ['active, OBSIDIAN_READ_PATHS', { type: 'active' }, '/active/', { readPaths: ['work'] }],
    ['daily, no path policy', { type: 'periodic', period: 'daily' }, '/periodic/daily/', {}],
    [
      'weekly for 2026-10-01, OBSIDIAN_READ_PATHS',
      { type: 'periodic', period: 'weekly', date: '2026-10-01' },
      '/periodic/weekly/2026/10/01/',
      { readPaths: ['work'] },
    ],
    [
      'active, OBSIDIAN_READ_PATHS + OBSIDIAN_WRITE_PATHS',
      { type: 'active' },
      '/active/',
      { readPaths: ['work'], writePaths: ['work'] },
    ],
  ])('%s', async (_label, target, route, config) => {
    const { first, second, body } = MOVING_TARGET_NOTES;
    const vault = installMovingTargetVault(config);

    const res = await runToolContract(obsidianReplaceInNote, {
      target,
      replacements: [{ search: 'body of', replace: 'edited' }],
    });

    expect(res.isError).toBeFalsy();
    expect(obsidianReplaceInNote.output.parse(res.structuredContent).path).toBe(first);
    expect(vault.requests.filter((r) => r.startsWith('PUT '))).toEqual([`PUT /vault/${first}`]);
    // The target route is resolved once; every other request names the pinned path.
    expect(vault.requests.filter((r) => r !== 'GET /' && !r.includes(' /vault/'))).toEqual([
      `GET ${route}`,
    ]);
    expect(vault.notes[first]).toBe(body(first).replace('body of', 'edited'));
    expect(vault.notes[second]).toBe(body(second));
  });
});
