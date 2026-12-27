/**
 * @fileoverview Unit tests for the frontmatter reader and property editor. The
 * states and values here were read back from Obsidian; values written by the
 * editor are read with js-yaml, a parser the editor doesn't use.
 * @module tests/services/frontmatter-editor.test
 */

import { load as yamlLoad } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import {
  editProperty,
  frontmatterParseError,
  otherSpellings,
  type PropertyChange,
  readFrontmatter,
  splice,
  tagsProperty,
} from '@/services/obsidian/frontmatter-editor.js';
import { expectLinearCost } from '../helpers.js';

const BODY = 'Body\n\n---\n\nmore: text\n';
const note = (yaml: string) => `---\n${yaml}\n---\n${BODY}`;

/** The block's YAML after an edit of `yaml`, with the body checked on the way. */
function edit(yaml: string, key: string, change: PropertyChange): string {
  const result = editProperty(note(yaml), key, change);
  if (!result.ok) throw new Error(`refused (${result.reason}): ${result.problem}`);
  const after = splice(result.content);
  expect(after.body).toBe(BODY);
  return after.yamlText;
}

const set = (value: unknown): PropertyChange => ({ op: 'set', value, create: true });
const append = (value: unknown): PropertyChange => ({ op: 'append', value, create: false });
const prepend = (value: unknown): PropertyChange => ({ op: 'prepend', value, create: false });
const without = (...items: unknown[]): PropertyChange => ({
  op: 'remove_items',
  where: (item) => items.includes(item),
});

describe('readFrontmatter', () => {
  it.each([
    ['no block', 'Body\n', 'none'],
    ['a block that is never closed', '---\na: 1\nBody\n', 'none'],
    ['an empty block', '---\n---\na: 1\n\n---\nmore\n', 'empty'],
    ['a blank block', '---\n\n---\nBody\n', 'empty'],
    ['only comments', note('# a\n# b'), 'empty'],
    ['{}', note('{}'), 'empty'],
    ['prose with emphasis', note('**Bold** text'), 'not_mapping'],
    ['a quote', note('> quote'), 'not_mapping'],
    ['a link', note('[[Note]] is related'), 'not_mapping'],
    ['a list', note('- a\n- b'), 'not_mapping'],
    ['plain prose', note('some prose'), 'not_mapping'],
  ])('reads %s', (_label, content, state) => {
    expect(readFrontmatter(content).state).toBe(state);
  });

  it.each([
    ['an unquoted colon', 'status: draft\ntitle: Report: Q3', /Nested mappings/],
    ['a value that starts with @', 'n: @x', /reserved character @/],
    ['a value that starts with a backtick', 'n: `x`', /reserved character `/],
    ['a tab indent', 'a:\n\tb: 1', /Tabs are not allowed/],
    ['a duplicate key', 'a: 1\na: 2', /must be unique/],
    ['an unclosed quote', 'a: "x\nb: 1', /Missing closing "quote/],
    ['an unclosed bracket', 'a: [x\nb: 1', /end with a \]/],
    ['emphasis, which is an alias to YAML', 'note: *important*\nok: 1', /Unresolved alias/],
    ['---- x inside the block', 'a: 1\n---- x\nb: 2', /single line/],
    ['--- # x inside the block', 'a: 1\n--- # x\nb: 2', /multiple documents/],
    [
      'more aliases than the parser resolves',
      `a: &x 1\n${Array.from({ length: 101 }, (_, i) => `b${i}: *x`).join('\n')}`,
      /Excessive alias count/,
    ],
    ['nesting too deep for the parser', `a: ${'['.repeat(40_000)}${']'.repeat(40_000)}`, /stack/],
  ])("gives the parser's reason for %s", (_label, yaml, reason) => {
    expect(readFrontmatter(note(yaml))).toEqual({
      state: 'unreadable',
      problem: expect.stringMatching(reason),
    });
    expect(frontmatterParseError(yaml)).toMatch(reason);
  });

  it.each<[string, string, string[], Record<string, unknown>]>([
    ['a template tag', 'd: <% tp.date.now() %>', ['d'], { d: '<% tp.date.now() %>' }],
    ['a double brace', 'd: {{date}}', ['d'], { d: { '{ date }': null } }],
    ['an unquoted link', 'd: [[Note]]', ['d'], { d: [['Note']] }],
    ['a plain date', 'd: 2026-06-29', ['d'], { d: '2026-06-29' }],
    ['names that differ in case', 'b: 1\nB: 2\na: 3', ['b', 'B', 'a'], { b: 1, B: 2, a: 3 }],
    [
      'names that are not text, in note order',
      'z: 0\n2024: a\n1.10: b\n~: c\ntrue: d',
      ['z', '2024', '1.1', '', 'true'],
      { z: 0, '2024': 'a', '1.1': 'b', '': 'c', true: 'd' },
    ],
    ['one name written two ways', '1: a\n"1": b', ['1'], { '1': 'b' }],
    ['JSON', '{"a":1,"b":[2]}', ['a', 'b'], { a: 1, b: [2] }],
  ])('reads %s', (_label, yaml, names, properties) => {
    expect(readFrontmatter(note(yaml))).toEqual({ state: 'properties', names, properties });
  });

  it('reads a block with lone CR line endings', () => {
    expect(readFrontmatter('---\ra: 1\rb: 2\r---\rBody\r')).toMatchObject({
      properties: { a: 1, b: 2 },
    });
  });
});

describe('otherSpellings', () => {
  it.each([
    ['every other spelling, in order', ['status', 'x', 'STATUS'], 'Status', ['status', 'STATUS']],
    ['nothing beside the exact name', ['status', 'Status'], 'Status', []],
    ['nothing when no name is close', ['due'], 'Status', []],
    ['accented letters', ['école'], 'École', ['école']],
    ['nothing for ß and SS', ['straße'], 'STRASSE', []],
    ['nothing for composed and decomposed forms', ['caf\u00e9'], 'cafe\u0301', []],
    ['a repeated spelling once', ['draft', 'draft'], 'Draft', ['draft']],
  ])('gives %s', (_label, names, name, expected) => {
    expect(otherSpellings(names, name)).toEqual(expected);
  });
});

describe('tagsProperty', () => {
  it('is the first property named tags in any letter case', () => {
    expect(tagsProperty(['tag', 'TAGS', 'tags'])).toBe('TAGS');
    expect(tagsProperty(['tag', 'aliases'])).toBeUndefined();
  });
});

describe('editProperty / set', () => {
  /** Each old value, then the text that has to be left around the new one. */
  const OLD: Array<[string, string]> = [
    ['an empty value', 'a: 1\nk:\nz: 02'],
    ['a block list', 'a: 1\nk:\n  - x\n  - y\nz: 02'],
    ['a flow list', 'a: 1\nk: [x, y]\nz: 02'],
    ['a block scalar', 'a: 1\nk: |\n  one\n  two\nz: 02'],
    ['a string over two lines', 'a: 1\nk: "one\n  two"\nz: 02'],
  ];
  const NEW: Array<[string, unknown, string]> = [
    ['a string', 'new', 'k: new'],
    ['a number', 7, 'k: 7'],
    ['a list', ['n', 2], 'k:\n  - n\n  - 2'],
    ['an object', { n: 1 }, 'k:\n  n: 1'],
    ['a string of two lines', 'l1\nl2', 'k: |-\n  l1\n  l2'],
    ['an empty string', '', 'k: ""'],
    ['an empty list', [], 'k: []'],
  ];

  it.each(OLD.flatMap(([old, yaml]) => NEW.map((to) => [old, yaml, ...to] as const)))(
    'replaces %s (%j) with %s',
    (_old, yaml, _new, value, text) => {
      expect(edit(yaml, 'k', set(value))).toBe(`a: 1\n${text}\nz: 02`);
      const last = yaml.replace(/\nz: 02$/, '');
      expect(edit(last, 'k', set(value))).toBe(`a: 1\n${text}`);
    },
  );

  it('replaces a value with null, and leaves an empty one as it is', () => {
    expect(edit('k: x\nz: 02', 'k', set(null))).toBe('k: null\nz: 02');
    expect(edit('k:\nz: 02', 'k', set(null))).toBe('k:\nz: 02');
  });

  it.each([
    '02134',
    'true',
    'x: y',
    '@a',
    '',
    'ends\n\n',
    '\n',
    ' lead',
    '# no comment',
    'a\r\nb',
    '---',
    '- x',
    'null',
    '1.10',
    'tab\there',
    '\u2028',
  ])('writes the string %j so it reads back as that string', (value) => {
    for (const yaml of ['k: x\nz: 1', 'z: 1\nk: x', '{z: 1, k: x}', 'z: 1']) {
      expect(yamlLoad(edit(yaml, 'k', set(value)))).toEqual({ k: value, z: 1 });
      expect(yamlLoad(edit(yaml, 'k', set([value, { [value]: value }])))).toEqual({
        k: [value, { [value]: value }],
        z: 1,
      });
    }
  });

  it.each([
    ['a value on the key line', 'k: x # c', 'new', 'k: new # c'],
    ['no value', 'k: # c', 'new', 'k: new # c'],
    ['a flow list', 'k: [a, b]   # c', 'new', 'k: new   # c'],
    ['a value under the key', 'k: # c1\n  x # c2', 'new', 'k: # c1\n  new # c2'],
    ['a list under the key', 'k: # c\n  - a', 'new', 'k: new # c'],
    ['a block scalar', 'k: | # c\n  a', 'new', 'k: new # c'],
    ['a value that becomes a list', 'k: x # c', ['n'], 'k: # c\n  - n'],
    [
      'a value under the key that becomes a list',
      'k: # c1\n  x # c2',
      ['n'],
      'k: # c1 # c2\n  - n',
    ],
    ['a block scalar that becomes a list', 'k: | # c\n  a', ['n'], 'k: # c\n  - n'],
    ['a value that becomes a block scalar', 'k: x # c', 'a\nb', 'k: |- # c\n  a\n  b'],
    ['a string whose block form would swallow it', 'k: x\n  # c', 'a\nb', 'k: "a\\nb"\n  # c'],
  ])('keeps the comment beside %s', (_label, yaml, value, expected) => {
    expect(edit(yaml, 'k', set(value))).toBe(expected);
    expect(edit(`${yaml}\n# below\nz: 02`, 'k', set(value))).toBe(`${expected}\n# below\nz: 02`);
  });

  it.each([
    ['a value', '{a: 1, k: 2}', ['n', 'm'], '{a: 1, k: [n, m]}'],
    ['a new property', '{a: 1, b: 2}', { n: 1 }, '{a: 1, b: 2, k: {n: 1}}'],
    ['a multi-line string', '{a: 1, b: 2}', 'x\ny', '{a: 1, b: 2, k: "x\\ny"}'],
    ['a key with no value', '{a, k}', 1, '{a, k: 1}'],
    ['a new property after a trailing comma', '{\n  a: 1, # c\n}', 1, '{\n  a: 1, k: 1, # c\n}'],
    ['a value in JSON', '{"a":1,"k":2}', 'x', '{"a":1,"k":x}'],
    ['the first property of {}', '{}', 1, '{k: 1}'],
  ])('sets %s inside braces', (_label, yaml, value, expected) => {
    expect(edit(yaml, 'k', set(value))).toBe(expected);
  });

  it.each([
    ['after the last one', 'a: 1\n# tail', 'a: 1\nk: v\n# tail'],
    [
      'after a list and the comment inside it',
      'a:\n  - x\n  # in\n# out',
      'a:\n  - x\n  # in\nk: v\n# out',
    ],
    ['at the indent of the others', '  a: 1\n  b: 2', '  a: 1\n  b: 2\n  k: v'],
    ['before a ... line', 'a: 1\n...', 'a: 1\nk: v\n...'],
    ['after comments alone', '# only', '# only\nk: v'],
    ['after a block scalar that keeps its line breaks', 'a: |+\n  x\n\n', 'a: |+\n  x\n\nk: v\n'],
    ['after a key with no value', '? a', '? a\nk: v'],
  ])('adds a property %s', (_label, yaml, expected) => {
    expect(edit(yaml, 'k', set('v'))).toBe(expected);
  });

  it('gives a key with no colon its value', () => {
    expect(edit('? k # c\nz: 1', 'k', set(['v']))).toBe('? k # c\n:\n  - v\nz: 1');
  });

  it.each([
    ['no block', 'Body\n', '---\nk: v\n---\nBody\n'],
    ['no block and CRLF lines', 'Body\r\nx\n', '---\r\nk: v\r\n---\r\nBody\r\nx\n'],
    ['an empty note', '', '---\nk: v\n---\n'],
    ['an empty block', '---\n---\nx: 1\n\n---\n', '---\nk: v\n---\nx: 1\n\n---\n'],
    ['a blank block', '---\n\n---\nBody', '---\nk: v\n---\nBody'],
    ['a block at the end of the file', '---\na: 1\n---', '---\na: 1\nk: v\n---'],
    ['a closing line with a space', '---\na: 1\n--- \nBody', '---\na: 1\nk: v\n--- \nBody'],
    ['a CRLF block', '---\r\na: 1\r\n---\r\nBody\n', '---\r\na: 1\r\nk: v\r\n---\r\nBody\n'],
    ['a lone CR block', '---\ra: 1\r---\rBody', '---\ra: 1\rk: v\r---\rBody'],
  ])('adds a property to a note with %s', (_label, content, expected) => {
    expect(editProperty(content, 'k', set('v'))).toEqual({
      ok: true,
      content: expected,
      otherSpellings: [],
    });
  });

  it('keeps a CRLF block CRLF for a value of several lines', () => {
    const result = editProperty(
      '---\r\nk: x\r\nz: 1\r\n---\r\n',
      'k',
      set({ a: ['b'], c: 'd\ne' }),
    );
    expect(result).toMatchObject({
      content: '---\r\nk:\r\n  a:\r\n    - b\r\n  c: |-\r\n    d\r\n    e\r\nz: 1\r\n---\r\n',
    });
  });

  it('returns the note itself when the value is already there', () => {
    const content = note('k:   [ a,b ] # c\nid: 12345678901234567890');
    expect(editProperty(content, 'k', set(['a', 'b']))).toMatchObject({ ok: true, content });
  });

  it('finds a property by the name Obsidian gives it', () => {
    expect(edit('2024: a\n1.10: b\n~: c', '1.1', set('new'))).toBe('2024: a\n1.10: new\n~: c');
    expect(edit('2024: a\n~: c', '', set('new'))).toBe('2024: a\n~: new');
  });
});

describe('editProperty / append and prepend', () => {
  it.each([
    ['a flow list', 'k: [007, x] # c', ['y'], 'k: [007, x, y] # c', 'k: [y, 007, x] # c'],
    [
      'a block list',
      'k:\n  - 007 # c\n  - "x"\nz: 1',
      ['y', 'x'],
      'k:\n  - 007 # c\n  - "x"\n  - y\n  - x\nz: 1',
      'k:\n  - y\n  - x\n  - 007 # c\n  - "x"\nz: 1',
    ],
    [
      'a list at the key’s own indent',
      'k:\n- a\nz: 1',
      ['b'],
      'k:\n- a\n- b\nz: 1',
      'k:\n- b\n- a\nz: 1',
    ],
    ['an empty list', 'k: []', ['b'], 'k: [b]', 'k: [b]'],
    ['a string', 'k: ab # c', 'X', 'k: abX # c', 'k: Xab # c'],
    [
      'a block scalar',
      'k: |\n  one\n  two\nz: 1',
      'X',
      'k: |-\n  one\n  two\n  X\nz: 1',
      'k: |\n  Xone\n  two\nz: 1',
    ],
    [
      'an object',
      'k:\n  x: 01 # c\n  y: 02\nz: 1',
      { x: 9, n: [1] },
      'k:\n  x: 9 # c\n  y: 02\n  n:\n    - 1\nz: 1',
      'k:\n  n:\n    - 1\n  x: 01 # c\n  y: 02\nz: 1',
    ],
    [
      'a flow object',
      'k: {x: 01, y: 02}',
      { x: 9, n: [1] },
      'k: {x: 9, y: 02, n: [1]}',
      'k: {n: [1], x: 01, y: 02}',
    ],
    [
      'an alias to a list',
      'a: &l [1]\nk: *l',
      [2],
      'a: &l [1]\nk:\n  - 1\n  - 2',
      'a: &l [1]\nk:\n  - 2\n  - 1',
    ],
  ])('joins %s', (_label, yaml, value, appended, prepended) => {
    expect(edit(yaml, 'k', append(value))).toBe(appended);
    expect(edit(yaml, 'k', prepend(value))).toBe(prepended);
  });

  const VALUES = {
    string: 'x',
    list: ['x'],
    object: { x: 1 },
    number: 1,
    boolean: true,
    null: null,
  };
  const CURRENT = {
    string: 'a',
    list: '[a]',
    object: '{a: 1}',
    number: '5',
    boolean: 'true',
    null: '',
  };
  const pairs = Object.keys(CURRENT).flatMap((have) =>
    Object.keys(VALUES).map((give) => [have, give] as const),
  );
  it.each(
    pairs.filter(([have, give]) => have !== give || !['string', 'list', 'object'].includes(give)),
  )('refuses to join a current %s with a new %s', (have, give) => {
    const content = note(`k: ${CURRENT[have as keyof typeof CURRENT]}`);
    for (const op of [append, prepend]) {
      expect(editProperty(content, 'k', op(VALUES[give as keyof typeof VALUES]))).toMatchObject({
        ok: false,
        reason: 'type_mismatch',
      });
    }
  });

  it('creates a missing property only when asked, and only with a value that can be joined', () => {
    for (const op of ['append', 'prepend'] as const) {
      const create = (value: unknown) =>
        editProperty(note('a: 1'), 'k', { op, value, create: true });
      expect(create('x')).toMatchObject({ content: note('a: 1\nk: x') });
      expect(create(['x'])).toMatchObject({ content: note('a: 1\nk:\n  - x') });
      expect(create({ x: 1 })).toMatchObject({ content: note('a: 1\nk:\n  x: 1') });
      for (const value of [1, true, null]) {
        expect(create(value)).toMatchObject({ ok: false, reason: 'type_mismatch' });
      }
      for (const value of ['x', 1]) {
        expect(editProperty(note('a: 1'), 'k', { op, value, create: false })).toMatchObject({
          ok: false,
          reason: 'missing',
        });
      }
    }
  });
});

describe('editProperty / delete', () => {
  it.each([
    ['the first property, below its comment', '# top\nk: 1 # c\nz: 2', '# top\nz: 2'],
    [
      'a list with the comments inside it',
      'a: 1\n# above\nk:\n  - x # c\n  # in\n# below\nz: 2',
      'a: 1\n# above\n# below\nz: 2',
    ],
    ['the last property', 'a: 1\nk:\n  x: 1', 'a: 1'],
    ['a block scalar', 'k: |\n  one\n\n  two\nz: 1', 'z: 1'],
    [
      'a property after a scalar that keeps its line breaks',
      'a: |+\n  x\n\nk: 1',
      'a: |+\n  x\n\n',
    ],
    ['a property before a blank line', 'a: 1\nk: 2\n', 'a: 1\n'],
    ['a name written two ways', '1: a\n"1": b\nz: 1', 'z: 1'],
    ['a value YAML can’t read', 'k: *bold*\nz: 1', 'z: 1'],
    ['a flow property', '{a: 1, k: 2, z: 3}', '{a: 1, z: 3}'],
    ['the last flow property', '{a: 1, k: 2}', '{a: 1}'],
    [
      'a flow property on its own line',
      '{\n  a: 1, # a\n  k: 2, # k\n  # z\n  z: 3\n}',
      '{\n  a: 1, # a\n  # z\n  z: 3\n}',
    ],
  ])('deletes %s', (_label, yaml, expected) => {
    const key = yaml.startsWith('1:') ? '1' : 'k';
    expect(edit(yaml, key, { op: 'delete' })).toBe(expected);
  });

  it.each([
    ['comments included', '---\n# c\nk: 1\n# d\n---\n\n  - item\n', '  - item\n'],
    ['with CRLF lines', '---\r\nk: 1\r\n---\r\n \r\nBody\r\n', 'Body\r\n'],
    ['in braces', '---\n{k: 1}\n---\nBody', 'Body'],
  ])('drops the block with its last property, %s', (_label, content, expected) => {
    expect(editProperty(content, 'k', { op: 'delete' })).toMatchObject({ content: expected });
  });

  it('leaves the note alone when the property is not there', () => {
    for (const content of [note('a: 1'), 'Body', '---\n---\n']) {
      expect(editProperty(content, 'k', { op: 'delete' })).toMatchObject({ ok: true, content });
    }
  });
});

describe('editProperty / remove_items', () => {
  const BLOCK = 'k: # k\n  - a # ca\n  # above b\n  - b # cb\n  - c # cc\n  # in\n# out\nz: 1';
  const LINES = 'k: [\n  a, # ca\n  # above b\n  b, # cb\n  c # cc\n] # k\nz: 1';
  it.each<[string, string, string[], string]>([
    ['the first', BLOCK, ['a'], BLOCK.replace('  - a # ca\n', '')],
    ['a middle one', BLOCK, ['b'], BLOCK.replace('  - b # cb\n', '')],
    ['the last', BLOCK, ['c'], BLOCK.replace('  - c # cc\n', '')],
    ['two in a row', BLOCK, ['b', 'c'], BLOCK.replace('  - b # cb\n  - c # cc\n', '')],
    ['all of them', BLOCK, ['a', 'b', 'c'], '# out\nz: 1'],
    ['the last line of the block', 'k:\n- a\n- b\n- c', ['b', 'c'], 'k:\n- a'],
    ['a repeated one', 'k:\n  - a\n  - b\n  - a', ['a'], 'k:\n  - b'],
    ['the first on one line', 'k: [a, b, c] # k', ['a'], 'k: [b, c] # k'],
    ['a middle one on one line', 'k: [ a, b, c ]', ['b'], 'k: [ a, c ]'],
    ['the last on one line', 'k: [a, b, c] # k', ['c'], 'k: [a, b] # k'],
    ['all but the middle one', 'k: [a,b,c]', ['a', 'c'], 'k: [b]'],
    ['one before a trailing comma', 'k: [a, b,]', ['b'], 'k: [a, ]'],
    ['all on one line', 'k: [a, b]\nz: 1', ['a', 'b'], 'z: 1'],
    ['the first over several lines', LINES, ['a'], LINES.replace('  a, # ca\n', '')],
    ['a middle one over several lines', LINES, ['b'], LINES.replace('  b, # cb\n', '')],
    [
      'the last over several lines',
      LINES,
      ['c'],
      LINES.replace('  c # cc\n', '').replace('b,', 'b'),
    ],
    ['a line that starts with its comma', 'k: [ a\n  , b\n  , c ]', ['c'], 'k: [ a\n  , b\n   ]'],
  ])('takes out %s', (_label, yaml, items, expected) => {
    expect(edit(yaml, 'k', without(...items))).toBe(expected);
  });

  it('takes out an entry of several lines and keeps the text of the others', () => {
    const yaml = 'k:\n  - 007\n  - x: 1 # c\n    y: |\n      deep\n  - 1.10\nz: 1';
    const change: PropertyChange = { op: 'remove_items', where: (i) => typeof i === 'object' };
    expect(edit(yaml, 'k', change)).toBe('k:\n  - 007\n  - 1.10\nz: 1');
  });

  it('refuses a property that is not a list, and one that is not there', () => {
    expect(editProperty(note('k: a'), 'k', without('a'))).toMatchObject({
      ok: false,
      reason: 'type_mismatch',
    });
    expect(editProperty(note('a: 1'), 'k', without('a'))).toMatchObject({
      ok: false,
      reason: 'missing',
    });
  });
});

describe('editProperty / rename', () => {
  const rename = (newKey: string): PropertyChange => ({ op: 'rename', newKey });

  it.each([
    ['a plain key', 'a: 1\ndue: 2026-06-29 # ask Ann\nz: 02', 'due', 'deadline', 'due', 'deadline'],
    ['a key over a list', 'due:\n  - a # c\n  # d\nz: 1', 'due', 'x', 'due:', 'x:'],
    ['a double-quoted key', '"my key": 1', 'my key', 'k', '"my key"', 'k'],
    ['a single-quoted key', "'it''s': 1", "it's", 'k', "'it''s'", 'k'],
    ['a number', '2024: 1', '2024', 'k', '2024', 'k'],
    ['an empty key', '~: 1', '', 'k', '~', 'k'],
    ['an explicit key', '? due # c\n: 1', 'due', 'k', 'due', 'k'],
    ['a flow key', '{a: 1, due: 2}', 'due', 'x,y', 'due', '"x,y"'],
    ['a JSON key', '{"due":1}', 'due', 'k', '"due"', '"k"'],
    ['tags', 'tags: [a]', 'tags', 'topics', 'tags', 'topics'],
    ['a key with an anchor nothing uses', '&k due: 1', 'due', 'k', 'due', 'k'],
    ['a key whose value has a used anchor', 'due: &v 1\nz: *v', 'due', 'k', 'due', 'k'],
    ['a change of letter case', 'Status: 1', 'Status', 'status', 'Status', 'status'],
  ])('changes only the text of %s', (_label, yaml, key, newKey, from, to) => {
    expect(edit(yaml, key, rename(newKey))).toBe(yaml.replace(from, to));
  });

  it.each(['x: y', '#x', '2024', 'true', 'null', '- x', '[x]', '@x', ' lead', '', 'a\nb', '1.10'])(
    'quotes the new name %j so it reads back as that name',
    (newKey) => {
      const after = edit('due: v # c\nz: 1', 'due', rename(newKey));
      expect(after).toMatch(/^".*": v # c\nz: 1$/);
      expect(yamlLoad(after)).toEqual({ [newKey]: 'v', z: 1 });
    },
  );

  it('succeeds without a change when both names are the same', () => {
    const content = note('due: 1\nDue: 2');
    expect(editProperty(content, 'due', rename('due'))).toEqual({
      ok: true,
      content,
      otherSpellings: [],
    });
  });

  it('refuses a missing key before a taken one, and says when the new name is there', () => {
    expect(editProperty(note('a: 1'), 'due', rename('deadline'))).toMatchObject({
      reason: 'missing',
      problem: 'The frontmatter has no property named `due`.',
    });
    expect(editProperty(note('deadline: 1'), 'due', rename('deadline'))).toMatchObject({
      reason: 'missing',
      problem:
        'The frontmatter has no property named `due`, but it has `deadline`, so the rename may already have been applied.',
    });
    expect(editProperty(note('due: 1\ndeadline: 2'), 'due', rename('deadline'))).toMatchObject({
      ok: false,
      reason: 'key_exists',
    });
  });
});

describe('editProperty / other spellings', () => {
  const YAML = 'status: 1\ndue: 2\nSTATUS: 3';
  it.each<[string, string, PropertyChange, boolean, string[]]>([
    ['a set that adds the name', 'Status', set(1), true, ['status', 'STATUS']],
    ['a set of a name that is there', 'status', set(1), true, []],
    ['a delete that finds nothing', 'Status', { op: 'delete' }, true, ['status', 'STATUS']],
    ['an append to a missing name', 'Status', append('x'), false, ['status', 'STATUS']],
    ['a rename to the name', 'due', { op: 'rename', newKey: 'Status' }, true, ['status', 'STATUS']],
    ['a rename of a missing name', 'DUE', { op: 'rename', newKey: 'x' }, false, ['due']],
    ['a rename that changes letter case', 'due', { op: 'rename', newKey: 'Due' }, true, []],
  ])('are given for %s', (_label, key, change, ok, expected) => {
    expect(editProperty(note(YAML), key, change)).toMatchObject({ ok, otherSpellings: expected });
  });
});

describe('editProperty / refusals', () => {
  const ANCHOR = 'a: &x [1, 2]\nb: *x\nc: 3';
  const CHANGES: Array<[string, PropertyChange]> = [
    ['set', set('v')],
    ['append', { op: 'append', value: ['v'], create: true }],
    ['delete', { op: 'delete' }],
    ['rename', { op: 'rename', newKey: 'new' }],
    ['remove_items', without(1)],
  ];

  it.each(
    CHANGES.flatMap(([op, change]) =>
      [
        ['prose', 'some prose'],
        ['a list', '- a\n- b'],
        ['broken YAML', 'k: draft\ntitle: Report: Q3 [final'],
        ['a duplicate key', 'k: 1\nk: 2'],
        ['a tab indent', 'k:\n\tb: 1'],
        ['a directive', '%YAML 1.1\nk: 1'],
        ['another property YAML can’t read', 'k: [1]\nn: *bold*'],
      ].map(([label = '', yaml = '']) => [op, label, yaml, change] as const),
    ),
  )('%s fails on a block with %s', (_op, _label, yaml, change) => {
    expect(editProperty(note(yaml), 'k', change)).toMatchObject({
      ok: false,
      reason: 'frontmatter_invalid',
      problem: expect.stringMatching(/\S/),
    });
  });

  it.each([
    ['set', set('v')],
    ['append', append([3])],
    ['delete', { op: 'delete' }],
    ['remove_items', without(1)],
  ] as Array<[string, PropertyChange]>)(
    '%s fails on a property whose anchor another one uses',
    (_op, change) => {
      expect(editProperty(note(ANCHOR), 'a', change)).toMatchObject({
        ok: false,
        reason: 'frontmatter_invalid',
        problem: expect.stringMatching(/`b`|Unresolved alias/),
      });
    },
  );

  it('edits the property that holds the alias, and one beside it', () => {
    expect(edit(ANCHOR, 'b', set('v'))).toBe('a: &x [1, 2]\nb: v\nc: 3');
    expect(edit(ANCHOR, 'c', { op: 'delete' })).toBe('a: &x [1, 2]\nb: *x');
    expect(edit(ANCHOR, 'a', { op: 'rename', newKey: 'n' })).toBe('n: &x [1, 2]\nb: *x\nc: 3');
  });

  it('fails to rename a key whose own anchor another property uses', () => {
    expect(editProperty(note('&k a: 1\nb: *k'), 'a', { op: 'rename', newKey: 'n' })).toMatchObject({
      ok: false,
      reason: 'frontmatter_invalid',
    });
  });

  it('replaces the one value that keeps the block from being read', () => {
    expect(edit('n: *bold*\nz: 1', 'n', set('*bold*'))).toBe('n: "*bold*"\nz: 1');
  });

  it('fails to rename one of two keys that read as one name', () => {
    expect(editProperty(note('1: a\n"1": b'), '1', { op: 'rename', newKey: 'n' })).toMatchObject({
      ok: false,
      reason: 'frontmatter_invalid',
    });
  });
});

describe('frontmatter scans stay linear in note length', () => {
  const fill = (unit: string, size: number) =>
    unit.repeat(Math.ceil(size / unit.length)).slice(0, size);

  it.each<[string, (size: number) => string]>([
    ['lines that nearly close the block', (n) => `---\n${fill('---x\n', n)}`],
    ['--- and a run of spaces, with text after', (n) => `---\n---${fill(' ', n)}x\n`],
    ['--- lines with spaces and text', (n) => `---\n${fill('---  \t x\n', n)}`],
    ['line breaks of every kind', (n) => `---\n${fill('\r\n\r\n\r', n)}`],
  ])('splice: %s', async (_label, build) => {
    await expectLinearCost(build, splice);
  });

  const words = (n: number) => Array.from({ length: n / 8 }, (_, i) => `t${i % 2}xxx`);
  it.each<[string, (size: number) => string]>([
    [
      'a block list',
      (n) =>
        note(
          `k:\n${words(n)
            .map((w) => `  - ${w}`)
            .join('\n')}`,
        ),
    ],
    ['a flow list on one line', (n) => note(`k: [${words(n).join(', ')}]`)],
    ['blank lines and comments', (n) => note(`k:\n  - t0xxx\n${fill('\n    # c\n', n)}  - t1xxx`)],
  ])('taking half of the entries out of %s', async (_label, build) => {
    await expectLinearCost(build, (content) => editProperty(content, 'k', without('t0xxx')), 1_250);
  });
});
