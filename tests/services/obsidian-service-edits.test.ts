/**
 * @fileoverview Writes that share a note: `editNote`'s read, edit, conditional
 * `PUT`, and re-apply after a refusal, and the turn every write method takes.
 * Run against `installNoteVault`, so each case asserts what is in the file
 * afterwards. The queue's own rules are in `note-turns.test.ts`.
 * @module tests/services/obsidian-service-edits.test
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, type McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ObsidianService, setObsidianService } from '@/services/obsidian/obsidian-service.js';
import type { PatchInstruction, PathTarget } from '@/services/obsidian/types.js';
import { FILES, type FileName } from '../file-samples.js';
import { rejectionOf } from '../helpers.js';
import { installNoteVault, type VaultRequest, withByteOrderMark } from '../note-vault.js';

const NOTE: PathTarget = { type: 'path', path: 'Notes/a.md' };

/** Replace every `search` and report how many there were, as a find-and-replace tool does. */
const swap = (search: string, replace: string) => (text: string) => ({
  content: text.replaceAll(search, replace),
  count: text.split(search).length - 1,
});

const PLUGINS = ['5.6.0', '5.4.0'] as const;

/** A dropped connection, as Bun raises one. */
const dropped = () =>
  Object.assign(new TypeError('The socket connection was closed'), { code: 'ECONNRESET' });

const putHeaders = (requests: readonly VaultRequest[]) =>
  requests
    .filter((r) => r.method === 'PUT')
    .map((r) => ({ match: r.headers.get('if-match'), noneMatch: r.headers.get('if-none-match') }));

afterEach(() => {
  setObsidianService(undefined);
  vi.useRealTimers();
});

describe('editNote — read, edit, write', () => {
  it('writes the edit against the version it read, and reports the edit, the note, and its size', async () => {
    const vault = installNoteVault({ 'Notes/a.md': 'w1 w1 \u00e9\n' });
    const out = await vault.service.editNote(createMockContext(), NOTE, swap('w1', 'W1'));
    expect(vault.text('Notes/a.md')).toBe('W1 W1 \u00e9\n');
    expect(out).toMatchObject({
      edit: { count: 2 },
      note: { path: 'Notes/a.md', content: 'w1 w1 \u00e9\n' },
      previousSizeInBytes: 9,
      written: true,
    });
    expect(vault.log).toEqual(['GET /vault/Notes/a.md', 'PUT /vault/Notes/a.md']);
    expect(putHeaders(vault.requests)).toEqual([{ match: '"8d241a"', noneMatch: null }]);
  });

  it('sends no precondition to a plugin that reports no version', async () => {
    const vault = installNoteVault({ 'Notes/a.md': 'w1\n' }, { plugin: '5.4.0' });
    await vault.service.editNote(createMockContext(), NOTE, swap('w1', 'W1'));
    expect(vault.text('Notes/a.md')).toBe('W1\n');
    expect(putHeaders(vault.requests)).toEqual([{ match: null, noneMatch: null }]);
  });

  it('writes nothing when the edit leaves the text as it was', async () => {
    const vault = installNoteVault({ 'Notes/a.md': 'w1\n' });
    const out = await vault.service.editNote(createMockContext(), NOTE, swap('absent', 'x'));
    expect(out).toMatchObject({ edit: { count: 0 }, previousSizeInBytes: 3, written: false });
    expect(vault.log).toEqual(['GET /vault/Notes/a.md']);
  });

  it('writes nothing when the edit throws, passes its error on, and leaves the note free', async () => {
    const vault = installNoteVault({ 'Notes/a.md': 'w1\n' });
    const failure = new Error('not editable');
    const ctx = createMockContext();
    await expect(
      vault.service.editNote(ctx, NOTE, () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    await vault.service.editNote(createMockContext(), NOTE, swap('w1', 'W1'));
    expect(vault.text('Notes/a.md')).toBe('W1\n');
  });

  it('refuses a path outside the write scope before any request, and a missing note before any write', async () => {
    const vault = installNoteVault({}, { config: { writePaths: ['notes'] } });
    const outside = await rejectionOf(
      vault.service.editNote(
        createMockContext(),
        { type: 'path', path: 'Other/a.md' },
        swap('a', 'b'),
      ),
    );
    expect(outside.data).toMatchObject({ reason: 'path_forbidden', op: 'write' });
    expect(vault.log).toEqual([]);
    const missing = await rejectionOf(
      vault.service.editNote(createMockContext(), NOTE, swap('a', 'b')),
    );
    expect(missing.data).toMatchObject({ reason: 'note_missing', path: 'Notes/a.md' });
    expect(vault.log).toEqual(['GET /vault/Notes/a.md']);
  });
});

describe.each(PLUGINS)('writes sent in parallel keep every edit — plugin %s', (plugin) => {
  it('two edits of one note', async () => {
    const vault = installNoteVault({ 'Notes/a.md': 'w1 w2' }, { plugin });
    const [one, two] = await Promise.all(
      ['1', '2'].map((n) =>
        vault.service.editNote(createMockContext(), NOTE, swap(`w${n}`, `W${n}`)),
      ),
    );
    expect([one?.edit.count, two?.edit.count]).toEqual([1, 1]);
    expect(vault.text('Notes/a.md')).toBe('W1 W2');
  });

  it('an edit and an append', async () => {
    const vault = installNoteVault({ 'Notes/a.md': 'w1\n' }, { plugin });
    await Promise.all([
      vault.service.appendToNote(createMockContext(), NOTE, 'appended'),
      vault.service.editNote(createMockContext(), NOTE, swap('w1', 'W1')),
    ]);
    expect(vault.text('Notes/a.md')).toBe('W1\nappended');
  });

  it('six appends', async () => {
    const vault = installNoteVault({ 'Notes/a.md': 'x\n' }, { plugin });
    await Promise.all(
      [0, 1, 2, 3, 4, 5].map((n) =>
        vault.service.appendToNote(createMockContext(), NOTE, `L${n}\n`),
      ),
    );
    expect(vault.text('Notes/a.md')).toBe('x\nL0\nL1\nL2\nL3\nL4\nL5\n');
  });

  it('four block writes the plugin applies', async () => {
    const vault = installNoteVault({ 'Notes/a.md': 'text ^b\n' }, { plugin });
    await Promise.all(
      [1, 2, 3, 4].map((n) =>
        vault.service.patchNote(createMockContext(), NOTE, ` L${n}`, {
          operation: 'append',
          targetType: 'block',
          target: 'b',
        }),
      ),
    );
    expect(vault.text('Notes/a.md')).toBe('text L1 L2 L3 L4 ^b\n');
  });

  it('four property writes', async () => {
    const vault = installNoteVault({ 'Notes/a.md': '---\nz: 0\n---\nbody\n' }, { plugin });
    await Promise.all(
      ['a', 'b', 'c', 'd'].map((key) =>
        vault.service.writeSection(createMockContext(), NOTE, '1', {
          operation: 'replace',
          targetType: 'frontmatter',
          target: key,
          contentType: 'json',
          createTargetIfMissing: true,
        }),
      ),
    );
    expect(vault.text('Notes/a.md')).toBe('---\nz: 0\na: 1\nb: 1\nc: 1\nd: 1\n---\nbody\n');
  });
});

describe('editNote — the file changed since it was read', () => {
  it('re-applies the edit to the file as it stands, and reports that attempt', async () => {
    const vault = installNoteVault({ 'Notes/a.md': 'w1\n' });
    vault.before = ({ method }) => {
      if (method !== 'PUT') return;
      vault.before = () => {};
      vault.outside('Notes/a.md', 'w1\noutside w1\n');
    };
    const out = await vault.service.editNote(createMockContext(), NOTE, swap('w1', 'W1'));
    expect(vault.text('Notes/a.md')).toBe('W1\noutside W1\n');
    expect(out).toEqual({
      byteOrderMark: false,
      edit: { content: 'W1\noutside W1\n', count: 2 },
      previousSizeInBytes: 14,
      written: true,
    });
    expect(vault.log).toEqual([
      'GET /vault/Notes/a.md',
      'PUT /vault/Notes/a.md',
      'GET /vault/Notes/a.md',
      'PUT /vault/Notes/a.md',
    ]);
    // The second read is the raw file, whose tag hashes the bytes the next PUT is checked against.
    expect(vault.requests[2]?.headers.get('accept')).toBe('text/markdown');
    expect(putHeaders(vault.requests)).toEqual([
      { match: '"1ed4dd"', noneMatch: null },
      { match: '"ce9e81"', noneMatch: null },
    ]);
  });

  it('keeps an outside change that note JSON does not show yet', async () => {
    const vault = installNoteVault({ 'Notes/a.md': 'w1\n' });
    vault.outside('Notes/a.md', 'w1\noutside\n', { seen: false });
    await vault.service.editNote(createMockContext(), NOTE, swap('w1', 'W1'));
    expect(vault.text('Notes/a.md')).toBe('W1\noutside\n');
  });

  it('edits a note with a byte-order mark, whose note JSON version matches no bytes', async () => {
    const vault = installNoteVault({ 'Notes/a.md': withByteOrderMark('w1 bom\n') });
    const out = await vault.service.editNote(createMockContext(), NOTE, swap('w1', 'W1'));
    expect(vault.text('Notes/a.md')).toBe('W1 bom\n');
    expect(out).toMatchObject({ edit: { count: 1 }, previousSizeInBytes: 10, written: true });
  });

  it('writes nothing more when the edit no longer matches, and reports no change', async () => {
    const vault = installNoteVault({ 'Notes/a.md': 'w1\n' });
    vault.outside('Notes/a.md', 'rewritten\n', { seen: false });
    const out = await vault.service.editNote(createMockContext(), NOTE, swap('w1', 'W1'));
    expect(out).toEqual({
      byteOrderMark: false,
      edit: { content: 'rewritten\n', count: 0 },
      previousSizeInBytes: 10,
      written: false,
    });
    expect(vault.text('Notes/a.md')).toBe('rewritten\n');
    expect(vault.log.filter((line) => line.startsWith('PUT'))).toHaveLength(1);
  });

  it('fails conflict after three re-applies, with nothing overwritten and every PUT conditional', async () => {
    const vault = installNoteVault({ 'Notes/a.md': 'w1\n' });
    let writes = 0;
    vault.before = ({ method }) => {
      if (method === 'PUT') vault.outside('Notes/a.md', `w1 outside ${++writes}\n`);
    };
    const err = await rejectionOf(
      vault.service.editNote(createMockContext(), NOTE, swap('w1', 'W1')),
    );
    expect(err.code).toBe(JsonRpcErrorCode.Conflict);
    expect(err.message).toBe(
      'Another program kept changing Notes/a.md while this edit was being applied, so nothing was written.',
    );
    expect(err.data).toEqual({ path: 'Notes/a.md', reason: 'conflict' });
    expect(vault.text('Notes/a.md')).toBe('w1 outside 4\n');
    const sent = putHeaders(vault.requests);
    expect(sent).toHaveLength(4);
    expect(sent.every(({ match }) => /^"[0-9a-f]{6}"$/.test(match ?? ''))).toBe(true);
  });

  it('fails note_missing when the file went away, without creating it again', async () => {
    const vault = installNoteVault({ 'Notes/a.md': 'w1\n' });
    vault.before = ({ method }) => {
      if (method === 'PUT') vault.remove('Notes/a.md');
    };
    const err = await rejectionOf(
      vault.service.editNote(createMockContext(), NOTE, swap('w1', 'W1')),
    );
    expect(err.data).toMatchObject({ reason: 'note_missing' });
    expect(vault.text('Notes/a.md')).toBeUndefined();
  });
});

describe('a PUT whose first attempt got no answer', () => {
  /** Lose the first PUT's answer after it was applied, then run `then` before the retry arrives. */
  const loseFirstAnswer = (vault: ReturnType<typeof installNoteVault>, then: () => void) => {
    vault.after = ({ method }) => {
      if (method !== 'PUT') return;
      vault.after = () => {};
      then();
      throw dropped();
    };
  };

  it('succeeds when the file holds exactly what was sent', async () => {
    const vault = installNoteVault({ 'Notes/a.md': 'a\n' });
    loseFirstAnswer(vault, () => {});
    const edit = vi.fn(swap('a', 'aa'));
    const out = await vault.service.editNote(createMockContext(), NOTE, edit);
    expect(vault.text('Notes/a.md')).toBe('aa\n');
    expect(out).toMatchObject({ edit: { count: 1 }, previousSizeInBytes: 2, written: true });
    expect(edit).toHaveBeenCalledTimes(1);
    expect(vault.log.filter((line) => line.startsWith('PUT'))).toHaveLength(2);
  });

  it('fails conflict, saying the edit may have applied, when the file holds something else', async () => {
    const vault = installNoteVault({ 'Notes/a.md': 'a\n' });
    loseFirstAnswer(vault, () => vault.outside('Notes/a.md', 'aa\nother\n'));
    const edit = vi.fn(swap('a', 'aa'));
    const err = await rejectionOf(vault.service.editNote(createMockContext(), NOTE, edit));
    expect(err.code).toBe(JsonRpcErrorCode.Conflict);
    expect(err.data).toEqual({ path: 'Notes/a.md', reason: 'conflict' });
    expect(err.message).toContain('may already have been applied');
    // Applied once by the lost attempt, and never again.
    expect(vault.text('Notes/a.md')).toBe('aa\nother\n');
    expect(edit).toHaveBeenCalledTimes(1);
  });

  it('goes on when the lost attempt never reached the file', async () => {
    const vault = installNoteVault({ 'Notes/a.md': 'a\n' });
    vault.before = ({ method }) => {
      if (method !== 'PUT') return;
      vault.before = () => {};
      throw dropped();
    };
    await vault.service.editNote(createMockContext(), NOTE, swap('a', 'aa'));
    expect(vault.text('Notes/a.md')).toBe('aa\n');
  });

  it.each([
    ['markdown', 'one\n', 'one\n'],
    ['markdown', '\ufeffone \ud800', 'one \ufffd'],
    ['json', '{ "a": [1, 2] }', '{"a":[1,2]}'],
  ] as const)(
    'a create of %s content succeeds when the file holds it as the plugin stores it: %j',
    async (contentType, content, stored) => {
      const vault = installNoteVault();
      vault.before = ({ method }) => {
        if (method !== 'PUT') return;
        vault.before = () => {};
        vault.outside('Notes/a.md', stored);
        throw dropped();
      };
      await vault.service.writeNote(createMockContext(), NOTE, content, contentType, {
        create: true,
      });
      expect(vault.text('Notes/a.md')).toBe(stored);
    },
  );

  it('a create fails conflict, not file_exists, when the file holds something else', async () => {
    const vault = installNoteVault();
    loseFirstAnswer(vault, () => vault.outside('Notes/a.md', 'theirs\n'));
    const err = await rejectionOf(
      vault.service.writeNote(createMockContext(), NOTE, 'mine\n', 'markdown', { create: true }),
    );
    expect(err.data).toEqual({ path: 'Notes/a.md', reason: 'conflict' });
    expect(vault.text('Notes/a.md')).toBe('theirs\n');
  });
});

describe.each(['5.6.0', '5.4.0'] as const)('JSON content of a whole file — plugin %s', (plugin) => {
  it.each([
    ['{ "a": 1,  "b": [2] }', '{"a":1,"b":[2]}'],
    ['"a \\"b\\"\\n"', 'a "b"\n'],
    ['null', 'null'],
  ])('an overwrite with %s holds the value as text, in one write', async (content, text) => {
    const vault = installNoteVault({ 'Notes/a.md': 'old\n' }, { plugin });
    await vault.service.writeNote(createMockContext(), NOTE, content, 'json');
    expect(vault.text('Notes/a.md')).toBe(text);
    expect(vault.log).toEqual(['PUT /vault/Notes/a.md']);
  });

  it('an append adds the value as text', async () => {
    const vault = installNoteVault({ 'Notes/a.md': '{"n":1}\n' }, { plugin });
    await vault.service.appendToNote(createMockContext(), NOTE, '{ "n": 2 }', 'json');
    expect(vault.text('Notes/a.md')).toBe('{"n":1}\n{"n":2}');
  });

  it.each(['writeNote', 'appendToNote'] as const)(
    '%s refuses content that is not JSON, with nothing sent',
    async (method) => {
      const vault = installNoteVault({ 'Notes/a.md': 'old\n' }, { plugin });
      const err = await rejectionOf(
        vault.service[method](createMockContext(), NOTE, '{a:', 'json'),
      );
      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.message).toBe('`content` is not valid JSON, so nothing was written.');
      expect(err.data).toEqual({ path: 'Notes/a.md', reason: 'json_invalid' });
      expect(vault.log).toEqual([]);
    },
  );
});

describe('a section write', () => {
  const PROPERTIES =
    '---\n# reviewed by hand\ntitle: "Report" # final\naliases: [x, y]\nzip: 02134\nid: 12345678901234567890\nversion: 1.10\n---\nbody\n';
  const property = (target: string, extra: Partial<PatchInstruction> = {}): PatchInstruction => ({
    operation: 'replace',
    targetType: 'frontmatter',
    target,
    contentType: 'json',
    ...extra,
  });
  const write = (
    vault: ReturnType<typeof installNoteVault>,
    content: string,
    instruction: PatchInstruction,
    target = NOTE,
  ) => vault.service.writeSection(createMockContext(), target, content, instruction);

  it.each(['5.6.0', '5.4.0', '5.0.0', '4.0.3'] as const)(
    'to a property changes its own lines and writes the note back — plugin %s',
    async (plugin) => {
      const vault = installNoteVault({ 'Notes/a.md': PROPERTIES }, { plugin });
      const out = await write(vault, '["z"]', property('aliases', { operation: 'append' }));
      const after = PROPERTIES.replace('[x, y]', '[x, y, z]');
      expect(vault.text('Notes/a.md')).toBe(after);
      expect(out).toEqual({
        sectionTarget: 'aliases',
        otherSpellings: [],
        linkedElsewhere: false,
        previousSizeInBytes: PROPERTIES.length,
        currentSizeInBytes: after.length,
      });
      expect(vault.log).toEqual([
        'GET /vault/Notes/a.md',
        'PUT /vault/Notes/a.md',
        'HEAD /vault/Notes/a.md',
      ]);
    },
  );

  it('to a property through patchNote takes the same way', async () => {
    const vault = installNoteVault({ 'Notes/a.md': PROPERTIES });
    const at = await vault.service.patchNote(createMockContext(), NOTE, '7', property('zip'));
    expect(at).toBe('zip');
    expect(vault.text('Notes/a.md')).toBe(PROPERTIES.replace('zip: 02134', 'zip: 7'));
    expect(vault.log).not.toContain('PATCH /vault/Notes/a.md');
  });

  it('takes `markdown` content as a string, and joins it to the one there', async () => {
    const vault = installNoteVault({ 'Notes/a.md': '---\nk: "007"\n---\n' });
    await write(vault, '8', property('k', { operation: 'append', contentType: 'markdown' }));
    expect(vault.text('Notes/a.md')).toBe('---\nk: "0078"\n---\n');
  });

  it('creates a property after the last one, and hands back the names that differ only in letter case', async () => {
    const vault = installNoteVault({ 'Notes/a.md': '---\nstatus: a\nSTATUS: b\n---\n' });
    const create = { createTargetIfMissing: true };
    const created = await write(vault, '"c"', property('Status', create));
    expect(vault.text('Notes/a.md')).toBe('---\nstatus: a\nSTATUS: b\nStatus: c\n---\n');
    expect(created.otherSpellings).toEqual(['status', 'STATUS']);
    const changed = await write(vault, '"d"', property('Status', create));
    expect(changed.otherSpellings).toEqual([]);
  });

  it('sends nothing when the property already holds the value', async () => {
    const vault = installNoteVault({ 'Notes/a.md': PROPERTIES });
    const out = await write(vault, '"Report"', property('title'));
    expect(vault.log).toEqual(['GET /vault/Notes/a.md']);
    expect(out.currentSizeInBytes).toBe(out.previousSizeInBytes);
  });

  it('is applied again to a file that changed since it was read', async () => {
    const vault = installNoteVault({ 'Notes/a.md': '---\nk: [a]\n---\n' });
    vault.before = ({ method }) => {
      if (method !== 'PUT') return;
      vault.before = () => {};
      vault.outside('Notes/a.md', '---\nk: [a, b]\nnew: 1\n---\n');
    };
    const out = await write(vault, '["c"]', property('k', { operation: 'append' }));
    expect(vault.text('Notes/a.md')).toBe('---\nk: [a, b, c]\nnew: 1\n---\n');
    expect(out).toMatchObject({ previousSizeInBytes: 25, currentSizeInBytes: 28 });
  });

  it.each<[string, string, string, PatchInstruction, string, string]>([
    [
      'a property that is not there',
      '---\na: 1\n---\n',
      '1',
      property('k'),
      'section_target_missing',
      "Notes/a.md has no property named 'k'. Names match exactly, letter case included.",
    ],
    [
      'one spelled another way',
      '---\nstatus: 1\n---\n',
      '1',
      property('Status', { operation: 'append' }),
      'section_target_missing',
      "Notes/a.md has no property named 'Status', but it has 'status', which differs only in letter case.",
    ],
    [
      'one spelled two other ways',
      '---\nstatus: 1\nSTATUS: 2\n---\n',
      '1',
      property('Status'),
      'section_target_missing',
      "Notes/a.md has no property named 'Status', but it has 'status' and 'STATUS', which differ only in letter case.",
    ],
    [
      'a value that does not merge',
      '---\nk: [a]\n---\n',
      '"b"',
      property('k', { operation: 'append' }),
      'patch_rejected',
      "Cannot append to the property 'k' in Notes/a.md: The value cannot be merged with the property's current value: append and prepend need two lists, two objects, or two strings.",
    ],
    [
      'a number to create a property with',
      '---\na: 1\n---\n',
      '7',
      property('k', { operation: 'append', createTargetIfMissing: true }),
      'patch_rejected',
      "Cannot append to the property 'k' in Notes/a.md: The note has no such property, and append and prepend can create one only from a list, an object, or a string. Set any other value with obsidian_manage_frontmatter.",
    ],
    [
      'an anchor another property uses',
      '---\nx: &v 1\ny: *v\n---\n',
      '2',
      property('x'),
      'frontmatter_invalid',
      "Cannot set the property 'x' in Notes/a.md: ",
    ],
    [
      'prose between two rules',
      '---\nSome prose\n---\n',
      '2',
      property('x', { createTargetIfMissing: true }),
      'frontmatter_invalid',
      "Cannot set the property 'x' in Notes/a.md: Frontmatter must be a YAML mapping of properties.",
    ],
  ])(
    'refuses %s, and writes nothing',
    async (_label, note, content, instruction, reason, message) => {
      const vault = installNoteVault({ 'Notes/a.md': note });
      const err = await rejectionOf(write(vault, content, instruction));
      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.data).toEqual({ path: 'Notes/a.md', reason });
      expect(err.message).toContain(message);
      expect(vault.log).toEqual(['GET /vault/Notes/a.md']);
    },
  );

  it('refuses `json` content that does not parse, before any request', async () => {
    const vault = installNoteVault({ 'Notes/a.md': PROPERTIES });
    const err = await rejectionOf(write(vault, 'draft', property('zip')));
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toEqual({ path: 'Notes/a.md', reason: 'json_invalid' });
    expect(vault.log).toEqual([]);
  });

  it.each(['5.6.0', '5.4.0'] as const)(
    'to a block goes out as a PATCH, and needs the note to exist — plugin %s',
    async (plugin) => {
      const block: PatchInstruction = { operation: 'append', targetType: 'block', target: 'b' };
      const vault = installNoteVault({ 'Notes/a.md': 'text ^b\n' }, { plugin });
      expect(await write(vault, 'more\n', block)).toEqual({
        sectionTarget: 'b',
        otherSpellings: [],
        linkedElsewhere: false,
        previousSizeInBytes: 8,
        currentSizeInBytes: 13,
      });
      expect(vault.log).toContain('PATCH /vault/Notes/a.md');
      const gone = { type: 'path', path: 'gone.md' } as const;
      const err = await rejectionOf(write(vault, 'more\n', block, gone));
      expect(err.data).toMatchObject({ reason: 'note_missing' });
    },
  );

  it.each([
    ['a PATCH', 'a ^x\n\nb ^X\n', 'PATCH'],
    ['an edit of the text', '- a\n  - b ^x\n\nc ^X\n', 'PUT'],
  ])(
    'to a block by %s says when a link to the ID opens another one',
    async (_label, note, method) => {
      const vault = installNoteVault({ 'Notes/a.md': note });
      const block: PatchInstruction = { operation: 'replace', targetType: 'block', target: 'x' };
      const out = await write(vault, 'new ^x', block);
      expect(out).toMatchObject({ sectionTarget: 'x', linkedElsewhere: true });
      expect(vault.log).toContain(`${method} /vault/Notes/a.md`);
      const other = await write(vault, 'other', { ...block, target: 'X' });
      expect(other.linkedElsewhere).toBe(false);
    },
  );
});

describe('a file an edit cannot decode and write back', () => {
  const pathOf = (path: string): PathTarget => ({ type: 'path', path });

  /** Each way this server changes part of a file, as its tools call the service. */
  const EDITS: Record<string, (svc: ObsidianService, target: PathTarget) => Promise<unknown>> = {
    'a text edit': (svc, target) =>
      svc.editNote(createMockContext(), target, (text) => ({ content: `${text}more` })),
    'an append': (svc, target) => {
      const ctx = createMockContext();
      return svc.measureWrite(ctx, target, () => svc.appendToNote(ctx, target, 'more'));
    },
    'a block write': (svc, target) =>
      svc.writeSection(createMockContext(), target, 'more', {
        operation: 'append',
        targetType: 'block',
        target: 'b',
        createTargetIfMissing: true,
      }),
  };
  const named = (edit: boolean) =>
    Object.entries(FILES).flatMap(([name, file]) => (file.edit === edit ? [name as FileName] : []));

  describe.each(Object.entries(EDITS))('%s', (label, edit) => {
    it.each(named(false))(
      'refuses %s after one download, and leaves its bytes alone',
      async (name) => {
        const vault = installNoteVault({ [name]: FILES[name].bytes });
        const err = await rejectionOf(edit(vault.service, pathOf(name)));
        expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(err.data).toEqual({ path: name, reason: 'not_text' });
        expect(vault.bytes(name)).toEqual(FILES[name].bytes);
        // Only a `.md` note is read as note JSON first, whose text shows whether the bytes need a look.
        const viaJson = label === 'a text edit' && name.endsWith('.md');
        expect(vault.requests.map((r) => [r.method, r.headers.get('accept')])).toEqual([
          ...(viaJson ? [['GET', 'application/vnd.olrapi.note+json']] : []),
          ['GET', 'text/markdown'],
        ]);
      },
    );

    it.each(named(true))('still applies to %s', async (name) => {
      const vault = installNoteVault({ [name]: FILES[name].bytes });
      await edit(vault.service, pathOf(name));
      expect(vault.requests.filter((r) => r.method !== 'GET' && r.method !== 'HEAD')).toHaveLength(
        1,
      );
      // An append to a file that ends inside a line starts a new one.
      const before = new TextDecoder().decode(FILES[name].bytes);
      const breaks = label === 'an append' && !before.endsWith('\n');
      const after = new TextDecoder().decode(vault.bytes(name));
      expect(after).toBe(`${before}${breaks ? '\n' : ''}more`);
    });
  });

  it('costs a .md note one more read only when its text holds a U+FFFD', async () => {
    const vault = installNoteVault({ 'a.md': 'w1\n', 'b.md': 'w1 \ufffd\n' });
    await vault.service.editNote(createMockContext(), pathOf('a.md'), swap('w1', 'W1'));
    expect(vault.log.splice(0)).toEqual(['GET /vault/a.md', 'PUT /vault/a.md']);
    await vault.service.editNote(createMockContext(), pathOf('b.md'), swap('w1', 'W1'));
    expect(vault.log.splice(0)).toEqual(['GET /vault/b.md', 'GET /vault/b.md', 'PUT /vault/b.md']);
    expect(vault.text('b.md')).toBe('W1 \ufffd\n');
  });

  it('reads the raw file in place of the size request before a write the plugin applies', async () => {
    const vault = installNoteVault({ 'a.md': 'é\n' });
    const ctx = createMockContext();
    const target = pathOf('a.md');
    const before = vi.fn(() => vault.service.appendToNote(ctx, target, 'x'));
    const out = await vault.service.measureWrite(ctx, target, before);
    expect(vault.log).toEqual(['GET /vault/a.md', 'POST /vault/a.md', 'HEAD /vault/a.md']);
    expect(out).toMatchObject({ previousSizeInBytes: 3, currentSizeInBytes: 4 });
    expect(before).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ text: 'é\n', sizeInBytes: 3, byteOrderMark: false }),
    );
  });

  it('edits the bytes on disk when Obsidian still serves an older text, and hands back no stale note', async () => {
    const vault = installNoteVault({ 'a.csv': 'w1\n' });
    vault.outside('a.csv', 'w1\noutside\n', { seen: false });
    const out = await vault.service.editNote(
      createMockContext(),
      pathOf('a.csv'),
      swap('w1', 'W1'),
    );
    expect(vault.text('a.csv')).toBe('W1\noutside\n');
    expect(out.note).toBeUndefined();
    expect(vault.log).toEqual(['GET /vault/a.csv', 'GET /vault/a.csv', 'PUT /vault/a.csv']);
  });

  it.each([
    ['5.6.0', /^"[0-9a-f]{6}"$/],
    ['5.4.0', undefined],
  ] as const)(
    'sends the raw read’s tag in If-Match only when it is strong — %s',
    async (plugin, tag) => {
      const vault = installNoteVault({ 'a.csv': 'w1\n' }, { plugin });
      await vault.service.editNote(createMockContext(), pathOf('a.csv'), swap('w1', 'W1'));
      const [sent] = putHeaders(vault.requests);
      if (tag) expect(sent?.match).toMatch(tag);
      else expect(sent?.match).toBeNull();
      expect(vault.text('a.csv')).toBe('W1\n');
    },
  );

  it('needs the exact spelling of a file that is not .md, as of a note', async () => {
    const vault = installNoteVault({ 'Data/a.csv': 'w1\n' });
    const err = await rejectionOf(
      vault.service.editNote(createMockContext(), pathOf('data/a.csv'), swap('w1', 'W1')),
    );
    expect(err.data).toMatchObject({ reason: 'note_missing', path: 'data/a.csv' });
    expect(vault.text('Data/a.csv')).toBe('w1\n');
  });

  it('refuses a file that stopped being text before the write, on the read made after the refusal', async () => {
    const vault = installNoteVault({ 'a.md': 'w1\n', 'b.csv': 'w1\n' });
    for (const [name, bytes] of [
      ['a.md', FILES['legacy.md'].bytes],
      ['b.csv', FILES['pic.png'].bytes],
    ] as const) {
      vault.before = ({ method }) => {
        if (method === 'PUT') vault.outside(name, bytes);
      };
      const err = await rejectionOf(
        vault.service.editNote(createMockContext(), pathOf(name), swap('w1', 'W1')),
      );
      expect(err.data).toEqual({ path: name, reason: 'not_text' });
      expect(vault.bytes(name)).toEqual(bytes);
    }
  });

  it('checks write scope before it reads anything', async () => {
    const vault = installNoteVault(
      { 'Papers/r.pdf': FILES['report.pdf'].bytes },
      { config: { writePaths: ['notes'] } },
    );
    for (const edit of Object.values(EDITS)) {
      const err = await rejectionOf(edit(vault.service, pathOf('Papers/r.pdf')));
      expect(err.data).toMatchObject({ reason: 'path_forbidden' });
    }
    expect(vault.log).toEqual([]);
  });

  describe('the active file', () => {
    it.each(Object.entries(EDITS))(
      '%s on a PDF is refused from the read that resolved it',
      async (_l, edit) => {
        const name = 'Papers/r.pdf';
        const { bytes } = FILES['report.pdf'];
        const vault = installNoteVault({ [name]: bytes }, { active: name });
        const target = await vault.service.resolveWritableTarget(createMockContext(), {
          type: 'active',
        });
        const err = await rejectionOf(edit(vault.service, target));
        expect(err.data).toEqual({ path: name, reason: 'not_text' });
        expect(vault.log).toEqual(['GET /active/']);
        expect(vault.bytes(name)).toEqual(bytes);
      },
    );

    it('in an older encoding is refused after one look at its bytes', async () => {
      const vault = installNoteVault({ 'a.csv': FILES['legacy.csv'].bytes }, { active: 'a.csv' });
      const target = await vault.service.resolveWritableTarget(createMockContext(), {
        type: 'active',
      });
      const err = await rejectionOf(
        vault.service.editNote(createMockContext(), target, swap('J', 'j')),
      );
      expect(err.data).toEqual({ path: 'a.csv', reason: 'not_text' });
      expect(vault.log).toEqual(['GET /active/', 'GET /vault/a.csv']);
    });

    it('takes a whole-file write and a delete whatever it holds', async () => {
      const files = { 'r.pdf': FILES['report.pdf'].bytes };
      const vault = installNoteVault(files, { active: 'r.pdf' });
      const ctx = createMockContext();
      const target = await vault.service.resolveWritableTarget(ctx, { type: 'active' });
      await vault.service.writeNote(ctx, target, 'text now\n');
      expect(vault.text('r.pdf')).toBe('text now\n');
      await vault.service.deleteNote(ctx, target);
      expect(vault.bytes('r.pdf')).toBeUndefined();
    });
  });

  describe('a write that would add a YAML block', () => {
    const add = (name: string, content: string | Uint8Array, create = true) => {
      const vault = installNoteVault({ [name]: content });
      const write = vault.service.writeSection(createMockContext(), pathOf(name), '1', {
        operation: 'replace',
        targetType: 'frontmatter',
        target: 'k',
        contentType: 'json',
        createTargetIfMissing: create,
      });
      return { vault, write };
    };

    it.each([
      ['not_markdown, when the file is not Markdown and has none', '{"nodes":[]}', true],
      ['section_target_missing, when it was not asked to add one', '{"nodes":[]}', false],
      ['not_text, ahead of both', FILES['report.pdf'].bytes, true],
    ] as const)('is refused with %s', async (label, content, create) => {
      const { vault, write } = add('board.canvas', content, create);
      const err = await rejectionOf(write);
      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.data).toEqual({ path: 'board.canvas', reason: label.split(',')[0] });
      expect(vault.log.filter((line) => !line.startsWith('GET'))).toEqual([]);
    });

    it.each([
      ['a .mdx file with no block', 'page.mdx', '# Hi\n', '---\nk: 1\n---\n# Hi\n'],
      ['a text file that opens with one', 'page.txt', '---\na: 1\n---\n', '---\na: 1\nk: 1\n---\n'],
    ])('is made in %s', async (_label, name, content, after) => {
      const { vault, write } = add(name, content);
      await write;
      expect(vault.text(name)).toBe(after);
    });
  });
});

describe('getNoteJson — a file Obsidian reads no properties from', () => {
  it.each([
    [
      'page.mdx',
      '---\nstatus: a\nTags: [x]\n---\n#y #x\n',
      { status: 'a', Tags: ['x'] },
      ['x', 'y'],
    ],
    ['notes.txt', '---\nn: 1\n---\n', { n: 1 }, []],
    ['broken.mdx', '---\nn: a: b\n---\n#y\n', {}, ['y']],
    ['site.css', '#header { color: red }\n', {}, []],
  ])('fills them in from the text of %s', async (name, content, frontmatter, tags) => {
    const vault = installNoteVault({ [name]: content });
    const target: PathTarget = { type: 'path', path: name };
    expect(await vault.service.getNoteJson(createMockContext(), target)).toMatchObject({
      frontmatter,
      tags,
    });
  });
});

describe('a byte-order mark', () => {
  const CSV: PathTarget = { type: 'path', path: 'a.csv' };
  const MARK = '\ufeff';

  it('stays in front of a file that is not .md, out of the text the edit sees', async () => {
    const vault = installNoteVault({ 'a.csv': withByteOrderMark('w1,é\n') });
    const edit = vi.fn(swap('w1', 'W1'));
    const out = await vault.service.editNote(createMockContext(), CSV, edit);
    expect(edit).toHaveBeenCalledExactlyOnceWith('w1,é\n');
    expect(vault.text('a.csv')).toBe(`${MARK}W1,é\n`);
    expect(out).toMatchObject({ byteOrderMark: true, previousSizeInBytes: 9, written: true });
  });

  it('stays when the edit is re-applied to a later read', async () => {
    const vault = installNoteVault({ 'a.csv': withByteOrderMark('w1\n') });
    vault.before = ({ method }) => {
      if (method !== 'PUT') return;
      vault.before = () => {};
      vault.outside('a.csv', withByteOrderMark('w1\noutside\n'));
    };
    await vault.service.editNote(createMockContext(), CSV, swap('w1', 'W1'));
    expect(vault.text('a.csv')).toBe(`${MARK}W1\noutside\n`);
  });

  it('counts when a retry checks whether the lost attempt was applied', async () => {
    const vault = installNoteVault({ 'a.csv': withByteOrderMark('a\n') });
    vault.after = ({ method }) => {
      if (method !== 'PUT') return;
      vault.after = () => {};
      throw dropped();
    };
    const out = await vault.service.editNote(createMockContext(), CSV, swap('a', 'aa'));
    expect(out.written).toBe(true);
    expect(vault.text('a.csv')).toBe(`${MARK}aa\n`);
  });

  it('keeps both marks of a file that starts with two', async () => {
    const vault = installNoteVault({ 'a.csv': withByteOrderMark(`${MARK}w1\n`) });
    await vault.service.editNote(createMockContext(), CSV, swap('w1', 'W1'));
    expect(vault.text('a.csv')).toBe(`${MARK}${MARK}W1\n`);
  });

  it('sends nothing when the edit changes nothing', async () => {
    const vault = installNoteVault({ 'a.csv': withByteOrderMark('w1\n') });
    const out = await vault.service.editNote(createMockContext(), CSV, swap('absent', 'x'));
    expect(out).toMatchObject({ previousSizeInBytes: 6, written: false });
    expect(vault.log.filter((line) => line.startsWith('PUT'))).toEqual([]);
  });

  it('goes from a .md note, as it does when Obsidian saves one', async () => {
    const vault = installNoteVault({ 'Notes/a.md': withByteOrderMark('w1 \ufffd\n') });
    const out = await vault.service.editNote(createMockContext(), NOTE, swap('w1', 'W1'));
    expect(vault.text('Notes/a.md')).toBe('W1 \ufffd\n');
    expect(out.byteOrderMark).toBe(false);
  });
});

describe('which writes carry a precondition', () => {
  it('a create asks that nothing be there, and fails file_exists when something is', async () => {
    const vault = installNoteVault({ 'Notes/a.md': 'theirs\n' });
    const err = await rejectionOf(
      vault.service.writeNote(createMockContext(), NOTE, 'mine\n', 'markdown', { create: true }),
    );
    expect(err.code).toBe(JsonRpcErrorCode.Conflict);
    expect(err.data).toEqual({ path: 'Notes/a.md', reason: 'file_exists' });
    expect(putHeaders(vault.requests)).toEqual([{ match: null, noneMatch: '*' }]);
    expect(vault.text('Notes/a.md')).toBe('theirs\n');
  });

  it('an overwrite, an append, a block write, and a delete carry none', async () => {
    const vault = installNoteVault({ 'Notes/a.md': 'old\n' });
    const { service } = vault;
    await service.writeNote(createMockContext(), NOTE, 'text ^b\n');
    await service.appendToNote(createMockContext(), NOTE, '\nmore');
    await service.patchNote(createMockContext(), NOTE, 'more', {
      operation: 'append',
      targetType: 'block',
      target: 'b',
    });
    await service.deleteNote(createMockContext(), NOTE);
    const writes = vault.requests.filter((r) => r.method !== 'GET');
    expect(writes.map((r) => r.method)).toEqual(['PUT', 'POST', 'PATCH', 'DELETE']);
    for (const { headers, method } of writes) {
      expect(headers.has('if-match'), method).toBe(false);
      expect(headers.has('if-none-match'), method).toBe(false);
    }
  });
});

describe('the turn', () => {
  /** Hold the turn of `path` until the returned function runs. */
  const hold = (service: ObsidianService, path: string) => {
    const gate = Promise.withResolvers<void>();
    const held = service.withTurn(createMockContext(), [path], () => gate.promise);
    return async () => {
      gate.resolve();
      await held;
    };
  };
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

  it.each<[string, (svc: ObsidianService, ctx: Context) => Promise<unknown>, string]>([
    ['writeNote', (svc, ctx) => svc.writeNote(ctx, NOTE, 'x'), 'PUT /vault/Notes/a.md'],
    ['appendToNote', (svc, ctx) => svc.appendToNote(ctx, NOTE, 'x'), 'POST /vault/Notes/a.md'],
    [
      'patchNote',
      (svc, ctx) =>
        svc.patchNote(ctx, NOTE, 'x', {
          operation: 'append',
          targetType: 'block',
          target: 'b',
          createTargetIfMissing: true,
        }),
      'GET /',
    ],
    [
      'writeSection, on a property',
      (svc, ctx) =>
        svc.writeSection(ctx, NOTE, 'x', {
          operation: 'replace',
          targetType: 'frontmatter',
          target: 'z',
        }),
      'GET /vault/Notes/a.md',
    ],
    ['deleteNote', (svc, ctx) => svc.deleteNote(ctx, NOTE), 'DELETE /vault/Notes/a.md'],
    ['editNote', (svc, ctx) => svc.editNote(ctx, NOTE, swap('z', 'y')), 'GET /vault/Notes/a.md'],
    [
      'measureWrite',
      (svc, ctx) => svc.measureWrite(ctx, NOTE, async () => {}),
      'GET /vault/Notes/a.md',
    ],
    [
      'openInUi, creating',
      (svc, ctx) => svc.openInUi(ctx, NOTE.path, { createIfMissing: true }),
      'POST /open/Notes/a.md',
    ],
  ])('%s sends nothing until the call ahead on that note is done', async (_label, call, first) => {
    const vault = installNoteVault({ 'Notes/a.md': '---\nz: 0\n---\n' });
    // Another spelling of the same file on disk.
    const release = hold(vault.service, 'NOTES//A.md');
    const pending = call(vault.service, createMockContext());
    await settle();
    expect(vault.log).toEqual([]);
    await release();
    await pending;
    expect(vault.log[0]).toBe(first);
  });

  it('an open that creates nothing, a read, and a write to another note do not wait', async () => {
    const vault = installNoteVault({ 'Notes/a.md': 'x', 'Notes/b.md': 'y' });
    const release = hold(vault.service, NOTE.path);
    await vault.service.openInUi(createMockContext(), NOTE.path);
    await vault.service.getNoteContent(createMockContext(), NOTE);
    await vault.service.writeNote(createMockContext(), { type: 'path', path: 'Notes/b.md' }, 'z');
    expect(vault.log).toHaveLength(3);
    await release();
  });

  it('a write to the active note takes the turn of the note it resolves to', async () => {
    const vault = installNoteVault({ 'Notes/a.md': 'x\n' }, { active: 'Notes/a.md' });
    const release = hold(vault.service, NOTE.path);
    const pending = vault.service.appendToNote(createMockContext(), { type: 'active' }, 'y');
    await settle();
    expect(vault.log).toEqual(['GET /active/']);
    await release();
    await pending;
    expect(vault.log).toEqual(['GET /active/', 'POST /vault/Notes/a.md']);
  });

  it('write methods called with the context that holds the turn run inside it', async () => {
    const vault = installNoteVault({ 'Notes/a.md': 'w1\n' });
    const ctx = createMockContext();
    await vault.service.withTurn(ctx, [NOTE.path], async () => {
      await vault.service.appendToNote(ctx, NOTE, 'w1\n');
      await vault.service.editNote(ctx, NOTE, swap('w1', 'W1'));
    });
    expect(vault.text('Notes/a.md')).toBe('W1\nW1\n');
  });

  it('measureWrite sizes the file on both sides of the write, and fails note_missing before writing when it must exist', async () => {
    const vault = installNoteVault();
    const append = (ctx: Context) => () => vault.service.appendToNote(ctx, NOTE, 'abc');
    const strict = createMockContext();
    const err = await rejectionOf(
      vault.service.measureWrite(strict, NOTE, append(strict), { mustExist: true }),
    );
    expect(err.data).toMatchObject({ reason: 'note_missing', path: 'Notes/a.md' });
    expect(vault.log).toEqual(['GET /vault/Notes/a.md']);

    const create = createMockContext();
    expect(await vault.service.measureWrite(create, NOTE, append(create))).toEqual({
      result: undefined,
      previousSizeInBytes: null,
      currentSizeInBytes: 3,
    });
    const again = createMockContext();
    expect(
      await vault.service.measureWrite(again, NOTE, append(again), { mustExist: true }),
    ).toEqual({ result: undefined, previousSizeInBytes: 3, currentSizeInBytes: 7 });
  });

  it('a call whose budget ends while it waits fails obsidian_timeout and has sent nothing', async () => {
    vi.useFakeTimers();
    const vault = installNoteVault({ 'Notes/a.md': 'x\n', 'Notes/b.md': 'y\n' });
    const release = hold(vault.service, NOTE.path);
    const ctx = createMockContext();
    // The budget runs from the call's first request, 10 s before it starts to wait.
    await vault.service.getNoteContent(ctx, { type: 'path', path: 'Notes/b.md' });
    await vi.advanceTimersByTimeAsync(10_000);
    let err: McpError | undefined;
    const waiting = vault.service.appendToNote(ctx, NOTE, 'late').catch((e: McpError) => {
      err = e;
    });
    await vi.advanceTimersByTimeAsync(34_999);
    expect(err).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      message:
        "This call's 45 s budget ended while it waited for an earlier edit of the same note, so nothing was sent and the note is unchanged by this call.",
      data: {
        reason: 'obsidian_timeout',
        recovery: { hint: expect.stringContaining('Repeat the call as it is.') },
      },
    });
    await release();
    await vi.advanceTimersByTimeAsync(0);
    expect(vault.log).toEqual(['GET /vault/Notes/b.md']);
    expect(vault.text('Notes/a.md')).toBe('x\n');
  });

  it('a call that gets its turn as its budget ends says that nothing was sent', async () => {
    vi.useFakeTimers();
    const vault = installNoteVault(
      { 'Notes/a.md': 'x\n' },
      { config: { requestTimeoutMs: 30_000 } },
    );
    vault.before = ({ method, signal }) => {
      if (method !== 'PUT') return;
      return new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    };
    const messages: string[] = [];
    const calls: Promise<unknown>[] = [];
    for (const text of ['one', 'two', 'three']) {
      calls.push(
        vault.service
          .editNote(createMockContext(), NOTE, swap('x', text))
          .catch((err: McpError) => messages.push(err.message)),
      );
      await vi.advanceTimersByTimeAsync(5);
    }
    await vi.advanceTimersByTimeAsync(46_000);
    await Promise.all(calls);
    expect(messages.map((message) => message.includes('nothing was sent'))).toEqual([
      false,
      true,
      true,
    ]);
    expect(vault.log.filter((line) => line.startsWith('GET'))).toHaveLength(1);
  });

  it('a cancelled call rejects with its own reason while the one ahead is still working', async () => {
    const vault = installNoteVault({ 'Notes/a.md': 'x\n' });
    const release = hold(vault.service, NOTE.path);
    const caller = new AbortController();
    const waiting = vault.service.appendToNote(
      createMockContext({ signal: caller.signal }),
      NOTE,
      'never',
    );
    const reason = new Error('caller left');
    caller.abort(reason);
    await expect(waiting).rejects.toBe(reason);
    await release();
    expect(vault.log).toEqual([]);
  });

  it('close rejects the calls still waiting', async () => {
    const vault = installNoteVault({ 'Notes/a.md': 'x\n' });
    const release = hold(vault.service, NOTE.path);
    const waiting = vault.service.appendToNote(createMockContext(), NOTE, 'never');
    await vault.service.close();
    await expect(waiting).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    await release();
    expect(vault.log).toEqual([]);
  });
});
