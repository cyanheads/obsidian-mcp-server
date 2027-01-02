/**
 * @fileoverview Handler tests for obsidian_manage_frontmatter (get/set/delete).
 * @module tests/tools/obsidian-manage-frontmatter.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import type { ServerConfig } from '@/config/server-config.js';
import { obsidianManageFrontmatter } from '@/mcp-server/tools/definitions/obsidian-manage-frontmatter.tool.js';
import type { NoteTarget } from '@/services/obsidian/types.js';
import {
  installMovingTargetVault,
  MOVING_TARGET_NOTES,
  markdownText,
  setupHarness,
} from '../helpers.js';
import { installNoteVault } from '../note-vault.js';

const harness = setupHarness();

/** The recovery hint the tool's own contract declares, so the test cannot drift from it. */
function declaredRecovery(reason: string): string {
  const entry = obsidianManageFrontmatter.errors?.find((e) => e.reason === reason);
  if (!entry) throw new Error(`obsidian_manage_frontmatter declares no '${reason}' contract entry`);
  return entry.recovery;
}

const noteJson = (content: string, frontmatter: Record<string, unknown>) => ({
  path: 'N.md',
  content,
  frontmatter,
  tags: [],
  stat: { ctime: 0, mtime: 0, size: content.length },
});

type ContractResult = Awaited<ReturnType<typeof runToolContract>>;
const resultOf = (res: ContractResult) =>
  (res.structuredContent as { result: Record<string, unknown> }).result;
const errorOf = (res: ContractResult) => (res.structuredContent as { error: unknown }).error;
const textOf = (res: ContractResult) =>
  res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

/** One call on the note at `path`, through the contract a client sees. */
const call = (
  op: {
    key: string;
    newKey?: string | undefined;
    operation: 'get' | 'set' | 'delete' | 'rename';
    value?: unknown;
  },
  path = 'N.md',
) => runToolContract(obsidianManageFrontmatter, { target: { type: 'path', path }, ...op });

describe('obsidian_manage_frontmatter / get', () => {
  it('returns the value when the key exists', async () => {
    harness
      .current()
      .pool.intercept({ path: '/vault/N.md', method: 'GET' })
      .reply(200, noteJson('body', { priority: 5 }), {
        headers: { 'content-type': 'application/json' },
      });

    const out = await obsidianManageFrontmatter.handler(
      obsidianManageFrontmatter.input.parse({
        operation: 'get',
        target: { type: 'path', path: 'N.md' },
        key: 'priority',
      }),
      createMockContext({ errors: obsidianManageFrontmatter.errors }),
    );

    expect(out.result).toEqual({
      operation: 'get',
      path: 'N.md',
      key: 'priority',
      exists: true,
      value: 5,
    });
  });

  it('reports exists=false when the key is absent', async () => {
    harness
      .current()
      .pool.intercept({ path: '/vault/N.md', method: 'GET' })
      .reply(200, noteJson('body', {}), { headers: { 'content-type': 'application/json' } });

    const out = await obsidianManageFrontmatter.handler(
      obsidianManageFrontmatter.input.parse({
        operation: 'get',
        target: { type: 'path', path: 'N.md' },
        key: 'priority',
      }),
      createMockContext({ errors: obsidianManageFrontmatter.errors }),
    );
    expect(out.result).toEqual({
      operation: 'get',
      path: 'N.md',
      key: 'priority',
      exists: false,
      value: null,
    });
  });

  it.each(['toString', 'constructor', 'valueOf', 'hasOwnProperty', '__proto__'])(
    'treats absent Object.prototype property %s as missing on both wire surfaces',
    async (key) => {
      harness
        .current()
        .pool.intercept({ path: '/vault/N.md', method: 'GET' })
        .reply(200, noteJson('body', { title: 'Hello' }), {
          headers: { 'content-type': 'application/json' },
        });

      const res = await runToolContract(obsidianManageFrontmatter, {
        operation: 'get',
        target: { type: 'path', path: 'N.md' },
        key,
      });

      expect(res.isError).toBeFalsy();
      expect(res.structuredContent).toEqual({
        result: {
          operation: 'get',
          path: 'N.md',
          key,
          exists: false,
          value: null,
        },
      });
      const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain('*Exists:* false');
      expect(text).toContain('_(absent)_');
    },
  );

  it.each<[string, unknown, string]>([
    ['toString', 'custom-str', 'custom-str'],
    ['__proto__', 'custom-proto', 'custom-proto'],
  ])(
    'reads own frontmatter key %s back on both wire surfaces',
    async (key, value, expectedText) => {
      const rawJson = JSON.stringify({
        path: 'N.md',
        content: 'body',
        frontmatter: Object.defineProperty({}, key, {
          value,
          enumerable: true,
          configurable: true,
          writable: true,
        }),
        tags: [],
        stat: { ctime: 0, mtime: 0, size: 4 },
      });
      harness
        .current()
        .pool.intercept({ path: '/vault/N.md', method: 'GET' })
        .reply(200, rawJson, { headers: { 'content-type': 'application/json' } });

      const res = await runToolContract(obsidianManageFrontmatter, {
        operation: 'get',
        target: { type: 'path', path: 'N.md' },
        key,
      });

      expect(res.isError).toBeFalsy();
      expect(res.structuredContent).toEqual({
        result: {
          operation: 'get',
          path: 'N.md',
          key,
          exists: true,
          value,
        },
      });
      const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain('*Exists:* true');
      expect(text).toContain(expectedText);
    },
  );
});

describe('obsidian_manage_frontmatter / set', () => {
  it('writes the note back with only that property changed, and reports it on both surfaces', async () => {
    const before = '---\n# by hand\nid: 12345678901234567890 # keep\n---\nbody é\n';
    const vault = installNoteVault({ 'N.md': before });
    const res = await call({ operation: 'set', key: 'tags', value: ['a'] });

    expect(vault.text('N.md')).toBe(
      '---\n# by hand\nid: 12345678901234567890 # keep\ntags:\n  - a\n---\nbody é\n',
    );
    expect(vault.log).toEqual(['GET /vault/N.md', 'PUT /vault/N.md', 'HEAD /vault/N.md']);
    expect(res.structuredContent).toEqual({
      result: {
        operation: 'set',
        path: 'N.md',
        key: 'tags',
        frontmatter: { id: 12345678901234567000, tags: ['a'] },
        previousSizeInBytes: 58,
        currentSizeInBytes: 70,
      },
    });
    expect(textOf(res)).toBe(
      [
        '**Frontmatter set `tags` in N.md**',
        '*Size:* 58 → 70 bytes',
        '',
        '**Frontmatter (2 keys after change)**',
        '- `id`: `12345678901234567000`',
        '- `tags`: `["a"]`',
      ].join('\n'),
    );
  });

  it('writes nothing when the property already holds the value', async () => {
    const vault = installNoteVault({ 'N.md': '---\nk: [1, 2]\n---\n' });
    const res = await call({ operation: 'set', key: 'k', value: [1, 2] });
    expect(resultOf(res)).toMatchObject({ previousSizeInBytes: 18, currentSizeInBytes: 18 });
    expect(vault.log).toEqual(['GET /vault/N.md']);
  });

  it('adds a property to a Markdown file outside .md, and refuses a file that takes none', async () => {
    const vault = installNoteVault({ 'page.mdx': '# Hi\n', 'b.canvas': '{}' });
    const added = await call({ operation: 'set', key: 'k', value: 1 }, 'page.mdx');
    expect(resultOf(added).frontmatter).toEqual({ k: 1 });
    expect(vault.text('page.mdx')).toBe('---\nk: 1\n---\n# Hi\n');
    const refused = await call({ operation: 'set', key: 'k', value: 1 }, 'b.canvas');
    expect(errorOf(refused)).toMatchObject({ data: { reason: 'not_markdown' } });
  });

  /**
   * Regression coverage for the typed `value` union. Each JSON type must reach
   * the PATCH body as its own `JSON.stringify` form (a single encoding layer)
   * and round-trip back through the post-PATCH GET unchanged — no extra
   * stringification. With a typeless `z.unknown()` input the rendered JSON
   * Schema carries no `type`, which leads MCP clients to pre-stringify
   * non-string values and double-encode them (e.g. `[1,2]` stored as the
   * string `"[1,2]"`); the explicit union gives clients the type information
   * to serialize correctly.
   */
  it.each([
    { label: 'string', value: 'done', body: '"done"' },
    { label: 'boolean', value: true, body: 'true' },
    { label: 'array', value: ['alpha', 'beta'], body: '["alpha","beta"]' },
    { label: 'object', value: { a: 1 }, body: '{"a":1}' },
  ])('serializes a $label value as a single JSON layer in the PATCH body', async ({
    value,
    body,
  }) => {
    const pool = harness.current().pool;
    pool
      .intercept({ path: '/vault/N.md', method: 'HEAD' })
      .reply(200, '', { headers: { 'content-length': '50' } });

    let seenBody = '';
    pool.intercept({ path: '/vault/N.md', method: 'PATCH' }).reply((opts) => {
      seenBody = String(opts.body ?? '');
      return { statusCode: 200, data: '' };
    });
    pool
      .intercept({ path: '/vault/N.md', method: 'GET' })
      .reply(200, noteJson('body', { field: value }), {
        headers: { 'content-type': 'application/json' },
      });

    const out = await obsidianManageFrontmatter.handler(
      obsidianManageFrontmatter.input.parse({
        operation: 'set',
        target: { type: 'path', path: 'N.md' },
        key: 'field',
        value,
      }),
      createMockContext(),
    );

    expect(seenBody).toBe(body);
    if (out.result.operation !== 'set') throw new Error('expected set branch');
    expect(out.result.frontmatter).toEqual({ field: value });
  });

  it('throws value_required (ValidationError) when value is missing for set', async () => {
    await expect(
      obsidianManageFrontmatter.handler(
        obsidianManageFrontmatter.input.parse({
          operation: 'set',
          target: { type: 'path', path: 'N.md' },
          key: 'priority',
        }),
        createMockContext({ errors: obsidianManageFrontmatter.errors }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'value_required' },
    });
  });
});

describe('obsidian_manage_frontmatter / delete', () => {
  it('reads, strips the key, writes the file, and projects the post-state frontmatter without a refetch', async () => {
    const before = ['---', 'priority: 5', 'author: casey', '---', '', 'body'].join('\n');
    let putBody = '';
    let getCount = 0;
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply(() => {
      getCount++;
      return {
        statusCode: 200,
        data: noteJson(before, { priority: 5, author: 'casey' }),
        responseOptions: { headers: { 'content-type': 'application/json' } },
      };
    });
    pool.intercept({ path: '/vault/N.md', method: 'PUT' }).reply((opts) => {
      putBody = String(opts.body ?? '');
      return { statusCode: 200, data: '' };
    });
    /** Post-write HEAD — currentSizeInBytes is read from upstream after the write. */
    pool
      .intercept({ path: '/vault/N.md', method: 'HEAD' })
      .reply(200, '', { headers: { 'content-length': '20' } });

    const out = await obsidianManageFrontmatter.handler(
      obsidianManageFrontmatter.input.parse({
        operation: 'delete',
        target: { type: 'path', path: 'N.md' },
        key: 'priority',
      }),
      createMockContext({ errors: obsidianManageFrontmatter.errors }),
    );

    expect(getCount).toBe(1);
    expect(putBody).toBe(['---', 'author: casey', '---', '', 'body'].join('\n'));
    if (out.result.operation !== 'delete') throw new Error('expected delete branch');
    expect(out.result.frontmatter).toEqual({ author: 'casey' });
    expect(out.result.previousSizeInBytes).toBe(Buffer.byteLength(before, 'utf8'));
    expect(out.result.currentSizeInBytes).toBe(20);
  });
});

/**
 * A delete is a read-modify-write, so a frontmatter block the helper cannot
 * re-emit faithfully is a block it must refuse to rewrite at all. Issues #123
 * and #124: each of these either silently destroyed the block (the whole of
 * it, keys the caller never named included) or escaped as an undeclared
 * `-32603`. The note must come out byte-identical, which is asserted as the
 * absence of any PUT, and the failure must be the typed, declared one.
 */
describe('obsidian_manage_frontmatter / delete refuses an unsafe frontmatter block', () => {
  /** Runs a delete against `content`, counting writes. */
  async function deleteKey(content: string, key: string): Promise<{ puts: number }> {
    const pool = harness.current().pool;
    let puts = 0;
    pool
      .intercept({ path: '/vault/N.md', method: 'GET' })
      .reply(200, noteJson(content, {}), { headers: { 'content-type': 'application/json' } });
    pool.intercept({ path: '/vault/N.md', method: 'PUT' }).reply(() => {
      puts++;
      return { statusCode: 200, data: '' };
    });

    await expect(
      obsidianManageFrontmatter.handler(
        obsidianManageFrontmatter.input.parse({
          operation: 'delete',
          target: { type: 'path', path: 'N.md' },
          key,
        }),
        createMockContext({ errors: obsidianManageFrontmatter.errors }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'frontmatter_invalid', path: 'N.md' },
    });

    return { puts };
  }

  it('carries frontmatter_invalid to both wire surfaces', async () => {
    const pool = harness.current().pool;
    let puts = 0;
    pool
      .intercept({ path: '/vault/N.md', method: 'GET' })
      .reply(200, noteJson('---\na: "unterminated\nkeep: yes\n---\nBody\n', {}), {
        headers: { 'content-type': 'application/json' },
      });
    pool.intercept({ path: '/vault/N.md', method: 'PUT' }).reply(() => {
      puts++;
      return { statusCode: 200, data: '' };
    });

    const res = await runToolContract(obsidianManageFrontmatter, {
      operation: 'delete',
      target: { type: 'path', path: 'N.md' },
      key: 'a',
    });

    expect(res.isError).toBe(true);
    const error = (
      res.structuredContent as {
        error: { code: number; message: string; data: { reason: string } };
      }
    ).error;
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data.reason).toBe('frontmatter_invalid');
    const text = markdownText(
      res.content.map((b) => (b as { text?: string }).text ?? '').join('\n'),
    );
    expect(text).toContain(error.message);
    expect(text).toContain("Cannot delete the property 'a' in N.md: Missing closing");
    expect(text).toContain(declaredRecovery('frontmatter_invalid'));
    expect(puts).toBe(0);
  });

  it.each([
    ['the YAML does not parse (#123 1a)', '---\na: "unterminated\nkeep: yes\n---\nBody\n', 'a'],
    [
      'an unresolved alias makes the block unserializable (#124 r1)',
      '---\nbad: *missing\nvictim: delete-me\n---\nbody',
      'victim',
    ],
    [
      'deleting the anchor owner would leave a dangling alias (#124 r2)',
      '---\nbase: &base\n  kept: yes\nconsumer: *base\n---\nbody',
      'base',
    ],
    ['the YAML root is not a mapping', '---\nParagraph between rules\n---\nBody after', 'anything'],
  ])('refuses and writes nothing when %s', async (_label, content, key) => {
    const { puts } = await deleteKey(content, key);
    expect(puts).toBe(0);
  });
});

/**
 * Issue #125 3b: when the last key goes, the block goes with it — but only the
 * whitespace-only separator lines between the fence and the body. The first
 * content line keeps its own indentation, which an indented code block is made
 * of.
 */
describe('obsidian_manage_frontmatter / dropping the block keeps body indentation', () => {
  it('strips only the separator lines, not the code block that follows', async () => {
    const before = '---\ntags: [a]\n---\n\n    indented code line\n    second line\n';
    let putBody = '';
    const pool = harness.current().pool;
    pool
      .intercept({ path: '/vault/N.md', method: 'GET' })
      .reply(200, noteJson(before, { tags: ['a'] }), {
        headers: { 'content-type': 'application/json' },
      });
    pool.intercept({ path: '/vault/N.md', method: 'PUT' }).reply((opts) => {
      putBody = String(opts.body ?? '');
      return { statusCode: 200, data: '' };
    });
    pool
      .intercept({ path: '/vault/N.md', method: 'HEAD' })
      .reply(200, '', { headers: { 'content-length': '40' } });

    await obsidianManageFrontmatter.handler(
      obsidianManageFrontmatter.input.parse({
        operation: 'delete',
        target: { type: 'path', path: 'N.md' },
        key: 'tags',
      }),
      createMockContext({ errors: obsidianManageFrontmatter.errors }),
    );

    expect(putBody).toBe('    indented code line\n    second line\n');
  });
});

/**
 * An `active` or `periodic` target is resolved by the read; the delete writes
 * to the note that read returned even when the target has moved to another
 * note since.
 */
describe('obsidian_manage_frontmatter delete writes to the note its read resolved', () => {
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

    const res = await runToolContract(obsidianManageFrontmatter, {
      target,
      operation: 'delete',
      key: 'status',
    });

    expect(res.isError).toBeFalsy();
    expect(obsidianManageFrontmatter.output.parse(res.structuredContent).result.path).toBe(first);
    expect(vault.requests.filter((r) => r.startsWith('PUT '))).toEqual([`PUT /vault/${first}`]);
    // The target route is resolved once; every other request names the pinned path.
    expect(vault.requests.filter((r) => r !== 'GET /' && !r.includes(' /vault/'))).toEqual([
      `GET ${route}`,
    ]);
    expect(vault.notes[first]).not.toContain('status: draft');
    expect(vault.notes[first]).toContain(`body of ${first}`);
    expect(vault.notes[second]).toBe(body(second));
  });
});

/**
 * YAML that Obsidian reads no property from. `status` is plainly there, so a
 * read that answered "absent" would be a guess.
 */
const UNREADABLE: Array<[string, string]> = [
  ['an unquoted colon', 'status: draft\ntitle: Report: Q3 [final'],
  ['an alias with no anchor', 'status: ok\nnote: *important*'],
  ['a duplicate key', 'status: 1\nstatus: 2'],
];

describe('obsidian_manage_frontmatter / a block whose YAML is broken', () => {
  const operations: Array<Parameters<typeof call>[0]> = [
    { operation: 'get', key: 'status' },
    { operation: 'get', key: 'nowhere' },
    { operation: 'set', key: 'other', value: 1 },
    { operation: 'delete', key: 'status' },
    { operation: 'rename', key: 'status', newKey: 'state' },
  ];

  it.each(
    UNREADABLE.flatMap(([label, yaml]) =>
      operations.map((op) => [label, `${op.operation} ${op.key}`, yaml, op] as const),
    ),
  )('fails frontmatter_invalid on %s, for %s', async (_label, _op, yaml, op) => {
    const note = `---\n${yaml}\n---\nBody\n`;
    const vault = installNoteVault({ 'N.md': note });
    const res = await call(op);
    const error = errorOf(res) as { code: number; message: string; data: unknown };
    const hint = declaredRecovery('frontmatter_invalid');
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data).toEqual({ path: 'N.md', reason: 'frontmatter_invalid', recovery: { hint } });
    expect(markdownText(textOf(res))).toContain(hint);
    expect(vault.text('N.md')).toBe(note);
  });

  it.each([
    ['no block', 'Body\n'],
    ['an empty block', '---\n---\nBody\n'],
    ['only comments', '---\n# status: x\n---\nBody\n'],
    ['prose between two rules', '---\n**Bold** text\n---\nBody\n'],
    ['a list between two rules', '---\n- a\n- b\n---\nBody\n'],
    ['a block that never closes', '---\nstatus: [x\nBody\n'],
  ])('answers exists: false, with no notice, on %s', async (_label, note) => {
    installNoteVault({ 'N.md': note });
    const res = await call({ operation: 'get', key: 'status' });
    expect(res.structuredContent).toEqual({
      result: { operation: 'get', path: 'N.md', key: 'status', exists: false, value: null },
    });
  });
});

describe('obsidian_manage_frontmatter / files Obsidian reads no properties from', () => {
  it('reads and deletes the properties of a Markdown file outside .md', async () => {
    installNoteVault({ 'page.mdx': '---\nstatus: draft\nn: 2\n---\n' });
    const got = await call({ operation: 'get', key: 'status' }, 'page.mdx');
    expect(resultOf(got)).toMatchObject({ exists: true, value: 'draft' });
    const deleted = await call({ operation: 'delete', key: 'status' }, 'page.mdx');
    expect(resultOf(deleted).frontmatter).toEqual({ n: 2 });
  });

  it('says so when that file’s YAML is broken', async () => {
    installNoteVault({ 'page.mdx': '---\nstatus: a: b\n---\n' });
    const res = await call({ operation: 'get', key: 'status' }, 'page.mdx');
    expect(errorOf(res)).toMatchObject({ data: { reason: 'frontmatter_invalid' } });
  });
});

describe('obsidian_manage_frontmatter / rename', () => {
  const NOTE = '---\n# dates\n"due": 2026-06-29 # ask Ann\ntags: [x, 007]\n---\nbody\n';

  it('changes the key text and nothing else, and reports both names on both surfaces', async () => {
    const vault = installNoteVault({ 'N.md': NOTE });
    const res = await call({ operation: 'rename', key: 'due', newKey: 'deadline' });
    expect(vault.text('N.md')).toBe(NOTE.replace('"due"', 'deadline'));
    expect(res.structuredContent).toEqual({
      result: {
        operation: 'rename',
        path: 'N.md',
        key: 'due',
        newKey: 'deadline',
        frontmatter: { deadline: '2026-06-29', tags: ['x', 7] },
        previousSizeInBytes: 64,
        currentSizeInBytes: 67,
      },
    });
    expect(textOf(res)).toBe(
      [
        '**Frontmatter rename `due` → `deadline` in N.md**',
        '*Size:* 64 → 67 bytes',
        '',
        '**Frontmatter (2 keys after change)**',
        '- `deadline`: 2026-06-29',
        '- `tags`: `["x",7]`',
      ].join('\n'),
    );
  });

  it('writes nothing when the names are equal', async () => {
    const vault = installNoteVault({ 'N.md': NOTE });
    const res = await call({ operation: 'rename', key: 'due', newKey: 'due' });
    expect(resultOf(res)).toMatchObject({ previousSizeInBytes: 64, currentSizeInBytes: 64 });
    expect(vault.log).toEqual(['GET /vault/N.md']);
  });

  it.each([
    ['no newKey', undefined],
    ['a blank newKey', '  '],
  ])('fails new_key_required with %s, before any request', async (_label, newKey) => {
    const vault = installNoteVault({ 'N.md': NOTE });
    const res = await call({ operation: 'rename', key: 'due', newKey });
    expect(errorOf(res)).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'new_key_required',
        recovery: { hint: declaredRecovery('new_key_required') },
      },
    });
    expect(vault.log).toEqual([]);
  });

  it.each([
    [
      'key_missing, when neither name is there',
      'due_date',
      'deadline',
      JsonRpcErrorCode.NotFound,
      'has no property named `due_date`.',
    ],
    [
      'key_missing, naming newKey when it is already there',
      'gone',
      'tags',
      JsonRpcErrorCode.NotFound,
      'has no property named `gone`, but it has `tags`, so the rename may already have been applied.',
    ],
    [
      'key_missing, naming another spelling of key',
      'DUE',
      'deadline',
      JsonRpcErrorCode.NotFound,
      "has no property named `DUE`. It has 'due', which differs only in letter case.",
    ],
    [
      'key_exists, when both names are there',
      'due',
      'tags',
      JsonRpcErrorCode.Conflict,
      'already has a property named `tags`.',
    ],
  ])('fails %s, and writes nothing', async (label, key, newKey, code, message) => {
    const vault = installNoteVault({ 'N.md': NOTE });
    const res = await call({ operation: 'rename', key, newKey });
    const reason = label.split(',')[0] as string;
    const error = errorOf(res) as { code: number; message: string; data: unknown };
    expect(error.code).toBe(code);
    expect(error.data).toEqual({
      path: 'N.md',
      reason,
      recovery: { hint: declaredRecovery(reason) },
    });
    expect(error.message).toContain(message);
    // The names come through content[] as code, so none carries an escape into the next call.
    expect(textOf(res)).toContain(`\`${key}\``);
    expect(vault.log).toEqual(['GET /vault/N.md']);
  });

  it('names the new spelling once when a rename of letter case alone is repeated', async () => {
    installNoteVault({ 'N.md': '---\nstatus: a\n---\n' });
    const res = await call({ operation: 'rename', key: 'Status', newKey: 'status' });
    const { message } = errorOf(res) as { message: string };
    expect(message).toContain('so the rename may already have been applied.');
    expect(message).not.toContain('differs only in letter case');
  });

  it.each(['get', 'set', 'delete'] as const)('leaves newKey out of %s', async (operation) => {
    installNoteVault({ 'N.md': NOTE });
    const res = await call({ operation, key: 'due', value: 1, newKey: 'ignored' });
    expect(resultOf(res)).not.toHaveProperty('newKey');
    expect(res.isError).toBeFalsy();
  });
});

describe('obsidian_manage_frontmatter / a name that differs only in letter case', () => {
  const noticeOf = (res: ContractResult) =>
    (res.structuredContent as { notice?: string }).notice ?? null;
  const TWO = '---\nstatus: a\nSTATUS: b\n---\n';
  const ONE = '---\nstatus: a\ndue: 1\n---\n';
  const separate = (key: string, others: string) =>
    `The note also has ${others} only in letter case. Names match exactly, so \`${key}\` is a separate property. If one was meant, delete the other with \`obsidian_manage_frontmatter\`.`;

  it.each<[string, string, Parameters<typeof call>[0], string]>([
    [
      'get, naming every spelling in note order',
      TWO,
      { operation: 'get', key: 'Status' },
      'The note has no property named `Status`, but it has `status` and `STATUS`, which differ only in letter case. Names match exactly, so send one as it is spelled there.',
    ],
    [
      'set, once the property is added',
      ONE,
      { operation: 'set', key: 'Status', value: 'x' },
      separate('Status', '`status`, which differs'),
    ],
    [
      'delete, which removes nothing',
      ONE,
      { operation: 'delete', key: 'STATUS' },
      'Nothing was deleted. The note has no property named `STATUS`, but it has `status`, which differs only in letter case. Names match exactly, so send one as it is spelled there.',
    ],
    [
      'rename, about the new name',
      ONE,
      { operation: 'rename', key: 'due', newKey: 'Status' },
      separate('Status', '`status`, which differs'),
    ],
  ])('is noted by %s', async (_label, note, op, notice) => {
    installNoteVault({ 'N.md': note });
    const res = await call(op);
    expect(res.isError).toBeFalsy();
    expect(noticeOf(res)).toBe(notice);
    expect(textOf(res)).toContain(notice);
  });

  it.each<[string, string, Parameters<typeof call>[0]]>([
    ['get of the exact name beside another', TWO, { operation: 'get', key: 'status' }],
    ['get of a name with no other spelling', TWO, { operation: 'get', key: 'state' }],
    [
      'get of a name whose accent is written another way',
      '---\n"\u00e9t\u00e9": 1\n---\n',
      { operation: 'get', key: 'e\u0301te\u0301' },
    ],
    ['set of a property that exists', TWO, { operation: 'set', key: 'status', value: 'x' }],
    ['delete of a property that exists', TWO, { operation: 'delete', key: 'STATUS' }],
    ['delete of a name with no other spelling', TWO, { operation: 'delete', key: 'state' }],
    [
      'a rename that only changes letter case',
      ONE,
      { operation: 'rename', key: 'status', newKey: 'Status' },
    ],
  ])('is not claimed by %s', async (_label, note, op) => {
    installNoteVault({ 'N.md': note });
    const res = await call(op);
    expect(res.isError).toBeFalsy();
    expect(noticeOf(res)).toBeNull();
  });
});

describe.each(['5.6.0', '5.4.0'] as const)(
  'obsidian_manage_frontmatter / calls sharing a note — plugin %s',
  (plugin) => {
    const target = { type: 'path', path: 'N.md' } as const;

    it('three deletes sent at once all land', async () => {
      const vault = installNoteVault(
        { 'N.md': '---\na: 1\nb: 2\nc: 3\nd: 4\n---\nbody\n' },
        { plugin },
      );
      const results = await Promise.all(
        ['a', 'b', 'c'].map((key) =>
          runToolContract(obsidianManageFrontmatter, { target, operation: 'delete', key }),
        ),
      );
      expect(results.map((r) => resultOf(r).frontmatter)).toEqual([
        { b: 2, c: 3, d: 4 },
        { c: 3, d: 4 },
        { d: 4 },
      ]);
      expect(vault.text('N.md')).toBe('---\nd: 4\n---\nbody\n');
    });

    it('two sets sent at once report sizes that follow on from each other', async () => {
      const vault = installNoteVault({ 'N.md': '---\nz: 0\n---\n' }, { plugin });
      const results = await Promise.all(
        ['a', 'b'].map((key) =>
          runToolContract(obsidianManageFrontmatter, { target, operation: 'set', key, value: 1 }),
        ),
      );
      expect(results.map(resultOf)).toMatchObject([
        { previousSizeInBytes: 13, currentSizeInBytes: 18, frontmatter: { a: 1, z: 0 } },
        { previousSizeInBytes: 18, currentSizeInBytes: 23, frontmatter: { a: 1, b: 1, z: 0 } },
      ]);
      expect(vault.text('N.md')).toBe('---\nz: 0\na: 1\nb: 1\n---\n');
    });
  },
);

describe('obsidian_manage_frontmatter / delete on a note another program changes', () => {
  const del = () =>
    runToolContract(obsidianManageFrontmatter, {
      target: { type: 'path', path: 'N.md' },
      operation: 'delete',
      key: 'a',
    });

  it('reports the frontmatter and sizes of the note it wrote, the outside change included', async () => {
    const vault = installNoteVault({ 'N.md': '---\na: 1\nb: 2\n---\n' });
    vault.outside('N.md', '---\na: 1\nb: 2\nnew: 3\n---\n', { seen: false });
    const res = await del();
    expect(vault.text('N.md')).toBe('---\nb: 2\nnew: 3\n---\n');
    expect(resultOf(res)).toMatchObject({
      frontmatter: { b: 2, new: 3 },
      previousSizeInBytes: 25,
      currentSizeInBytes: 20,
    });
  });

  it('writes nothing when the change already dropped the key', async () => {
    const vault = installNoteVault({ 'N.md': '---\na: 1\nb: 2\n---\n' });
    vault.before = ({ method }) => {
      if (method === 'PUT') vault.outside('N.md', '---\nb: 9\n---\n');
    };
    const res = await del();
    expect(resultOf(res)).toMatchObject({
      frontmatter: { b: 9 },
      previousSizeInBytes: 13,
      currentSizeInBytes: 13,
    });
    expect(vault.text('N.md')).toBe('---\nb: 9\n---\n');
  });

  it('fails conflict with its declared recovery when the note keeps changing', async () => {
    const vault = installNoteVault({ 'N.md': '---\na: 0\n---\n' });
    let n = 0;
    vault.before = ({ method }) => {
      if (method === 'PUT') vault.outside('N.md', `---\na: ${++n}\n---\n`);
    };
    const res = await del();
    expect(errorOf(res)).toMatchObject({
      code: JsonRpcErrorCode.Conflict,
      data: { reason: 'conflict', recovery: { hint: declaredRecovery('conflict') } },
    });
    expect(vault.text('N.md')).toBe('---\na: 4\n---\n');
  });
});

describe('obsidian_manage_frontmatter / not_text', () => {
  it('has a recovery for a file obsidian_open_in_ui refuses', () => {
    expect(declaredRecovery('not_text')).toContain('if that fails with `unopenable_path`');
  });
});
