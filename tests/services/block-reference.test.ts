/**
 * @fileoverview The block a `^id` names: what a section read returns for it,
 * and what a section write changes. Expected values were taken from Obsidian's
 * own index and from the Local REST API plugin at 5.6.0, 5.0.0, and 4.1.7.
 * @module tests/services/block-reference.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { findBlock } from '@/services/obsidian/block-reference.js';
import { extractSection } from '@/services/obsidian/section-extractor.js';
import type { NoteJson, PatchInstruction } from '@/services/obsidian/types.js';
import { installNoteVault, type NoteVault } from '../note-vault.js';

const PATH = 'Notes/a.md';
const TARGET = { type: 'path', path: PATH } as const;

const read = (content: string, id = 'li'): unknown =>
  extractSection({ content } as NoteJson, { type: 'block', target: id }).value;

/** Every shape a list item with an ID takes: the note, the item a read returns, and the note after `replace` with `NEW`. */
const LIST_ITEMS: Array<[string, string, string, string]> = [
  [
    'a nested item with a sibling above',
    '- a\n  - b\n  - c ^li\n- d\n',
    '- c ^li',
    '- a\n  - b\n  NEW ^li\n- d\n',
  ],
  [
    'a nested item with a sibling below',
    '- a\n  - b ^li\n  - c\n- d\n',
    '- b ^li',
    '- a\n  NEW ^li\n  - c\n- d\n',
  ],
  ['an only nested item', '- a\n  - b ^li\n- d\n', '- b ^li', '- a\n  NEW ^li\n- d\n'],
  [
    'an item two levels down',
    '- a\n  - b\n    - c ^li\n    - x\n  - y\n- d\n',
    '- c ^li',
    '- a\n  - b\n    NEW ^li\n    - x\n  - y\n- d\n',
  ],
  [
    'a loose nested item',
    '- a\n\n  - b\n\n  - c ^li\n\n- d\n',
    '- c ^li',
    '- a\n\n  - b\n\n  NEW ^li\n\n- d\n',
  ],
  [
    'a nested ordered item',
    '1. a\n   1. b\n   2. c ^li\n2. d\n',
    '2. c ^li',
    '1. a\n   1. b\n   NEW ^li\n2. d\n',
  ],
  [
    'a nested task',
    '- [ ] a\n  - [ ] b\n  - [x] c ^li\n- [ ] d\n',
    '- [x] c ^li',
    '- [ ] a\n  - [ ] b\n  NEW ^li\n- [ ] d\n',
  ],
  [
    'a nested item indented with tabs',
    '- a\n\t- b\n\t- c ^li\n- d\n',
    '- c ^li',
    '- a\n\t- b\n\tNEW ^li\n- d\n',
  ],
  [
    'an item two tabs down',
    '- a\n\t- b\n\t\t- c\td ^li\n\t\t- x\n- d\n',
    '- c\td ^li',
    '- a\n\t- b\n\t\tNEW ^li\n\t\t- x\n- d\n',
  ],
  [
    'a nested item of two lines',
    '- a\n  - b\n  - c\n    more ^li\n- d\n',
    '- c\n    more ^li',
    '- a\n  - b\n  NEW ^li\n- d\n',
  ],
  [
    'a nested item continued without indentation',
    '- a\n  - b\n  - c\nlazy ^li\n- d\n',
    '- c\nlazy ^li',
    '- a\n  - b\n  NEW ^li\n- d\n',
  ],
  [
    'a nested item with items of its own',
    '- a\n  - p ^li\n    - q\n- d\n',
    '- p ^li',
    '- a\n  NEW ^li\n    - q\n- d\n',
  ],
  [
    'an item with items of its own',
    '- a\n- p ^li\n  - c1\n- d\n',
    '- p ^li',
    '- a\nNEW ^li\n  - c1\n- d\n',
  ],
  [
    'an item with a paragraph after it',
    '- a\n\n- b ^li\n\n  more\n\n- d\n',
    '- b ^li',
    '- a\n\nNEW ^li\n\n  more\n\n- d\n',
  ],
  [
    'a second paragraph of an item',
    '- a\n\n  second para ^li\n\n- d\n',
    'second para ^li',
    '- a\n\n  NEW ^li\n\n- d\n',
  ],
  [
    'a second paragraph of two lines',
    '- a\n\n  two\n  lines ^li\n\n- d\n',
    'two\n  lines ^li',
    '- a\n\n  NEW ^li\n\n- d\n',
  ],
  ['a quote inside an item', '- a\n\n  > q ^li\n\n- d\n', '> q ^li', '- a\n\n  NEW ^li\n\n- d\n'],
  ['two markers on one line', '- - b ^li\n- d\n', '- b ^li', '- NEW ^li\n- d\n'],
  ['a nested item with an ID and no text', '- a\n  - ^li\n- d\n', '- ^li', '- a\n  NEW ^li\n- d\n'],
  [
    'a line of its own below a nested list',
    '- a\n  - b\n\n  ^li\n- d\n',
    '- b\n\n  ^li',
    '- a\n  NEW\n\n  ^li\n- d\n',
  ],
  [
    'a line of its own below a second paragraph',
    '- a\n\n  para\n\n  ^li\n\n- d\n',
    'para\n\n  ^li',
    '- a\n\n  NEW\n\n  ^li\n\n- d\n',
  ],
  [
    'a line of its own below code in an item',
    '- a\n\n  ```\n  x\n  ```\n\n  ^li\n\n- d\n',
    '```\n  x\n  ```\n\n  ^li',
    '- a\n\n  NEW\n\n  ^li\n\n- d\n',
  ],
  [
    'a line of its own directly below a table in an item',
    '- a\n\n  | x |\n  | - |\n  | 1 |\n  ^li\n\n- d\n',
    '| x |\n  | - |\n  | 1 |\n  ^li',
    '- a\n\n  NEW\n  ^li\n\n- d\n',
  ],
  [
    'Windows line endings',
    '- a\r\n  - b\r\n  - c\r\n    more ^li\r\n- d\r\n',
    '- c\r\n    more ^li\r',
    '- a\r\n  - b\r\n  NEW ^li\r\n- d\r\n',
  ],
  [
    'a list below frontmatter and a heading',
    '---\nx: 1\n---\n# H\n- a\n  - b ^li\n  - c\n',
    '- b ^li',
    '---\nx: 1\n---\n# H\n- a\n  NEW ^li\n  - c\n',
  ],
];

/** An ID on its own line names the whole block above it, where the plugin edits a part of it, or another block. */
const BLOCKS_ABOVE: Array<[string, string, string, string]> = [
  ['a nested list', 'x\n\n- a\n  - b\n\n^li\n\ny\n', '- a\n  - b\n\n^li', 'x\n\nNEW\n\n^li\n\ny\n'],
  ['a loose list', 'x\n\n- a\n\n- b\n\n^li\n\ny\n', '- a\n\n- b\n\n^li', 'x\n\nNEW\n\n^li\n\ny\n'],
  ['HTML', 'x\n\n<div>h</div>\n\n^li\n\ny\n', '<div>h</div>\n\n^li', 'x\n\nNEW\n\n^li\n\ny\n'],
  ['a horizontal rule', 'x\n\n***\n\n^li\n\ny\n', '***\n\n^li', 'x\n\nNEW\n\n^li\n\ny\n'],
  [
    'a paragraph with an image in it',
    'x\n\nsee ![a](b.png) here\n\n^li\n\ny\n',
    'see ![a](b.png) here\n\n^li',
    'x\n\nNEW\n\n^li\n\ny\n',
  ],
  [
    'a callout of two paragraphs',
    'x\n\n> [!note] T\n> body\n>\n> more\n\n^li\n\ny\n',
    '> [!note] T\n> body\n>\n> more\n\n^li',
    'x\n\nNEW\n\n^li\n\ny\n',
  ],
];

describe('a read of a block ID', () => {
  it('finds an ID below a quote that runs on without its marker', () => {
    expect(read('> - a\n> - b\n    c\n\n- d\n  - e ^li\n')).toBe('- e ^li');
    expect(read('> - a\n> - \n    ^li\n')).toBe('> - a\n> - \n    ^li');
  });

  it.each([...LIST_ITEMS, ...BLOCKS_ABOVE])('returns %s alone', (_shape, note, block) => {
    expect(read(note)).toBe(block);
  });
});

describe('a write to a block ID', () => {
  const patch = (
    { service }: NoteVault,
    content: string,
    extra: Partial<PatchInstruction> = {},
  ): Promise<string> =>
    service.patchNote(createMockContext(), TARGET, content, {
      operation: 'replace',
      targetType: 'block',
      target: 'li',
      ...extra,
    });
  const write = async (
    note: string,
    content: string,
    extra: Partial<PatchInstruction> = {},
    plugin: '5.6.0' | '5.4.0' | '5.0.0' | '4.0.3' = '5.6.0',
  ) => {
    const vault = installNoteVault({ [PATH]: note }, { plugin });
    await patch(vault, content, extra);
    return vault;
  };

  it.each([...LIST_ITEMS, ...BLOCKS_ABOVE])(
    'replaces %s alone',
    async (_shape, note, _b, after) => {
      const vault = await write(note, 'NEW');
      expect(vault.text(PATH)).toBe(after);
    },
  );

  it.each<[string, PatchInstruction['operation'], string, string, string]>([
    [
      'appends to a nested item',
      'append',
      '- a\n  - b ^li\n  - c\n',
      ' x',
      '- a\n  - b x ^li\n  - c\n',
    ],
    [
      'prepends to a nested item',
      'prepend',
      '- a\n  - b ^li\n  - c\n',
      '- x\n  ',
      '- a\n  - x\n  - b ^li\n  - c\n',
    ],
    [
      'appends to a list with an ID below it',
      'append',
      '- a\n  - b\n\n^li\n',
      '\n- c',
      '- a\n  - b\n- c\n\n^li\n',
    ],
    [
      'prepends to a list with an ID below it',
      'prepend',
      '- a\n  - b\n\n^li\n',
      '- z\n',
      '- z\n- a\n  - b\n\n^li\n',
    ],
    [
      'writes under a heading that has an ID below it',
      'replace',
      '# H\n\n^li\n',
      'text',
      '# H\n\ntext\n^li\n',
    ],
    [
      'writes to an ID with nothing above it',
      'prepend',
      '^li\n\nBody\n',
      'text',
      'text\n^li\n\nBody\n',
    ],
    ['clears a nested item', 'replace', '- a\n  - b ^li\n', '', '- a\n   ^li\n'],
    [
      'writes several lines in the note\u2019s own line endings',
      'replace',
      '- a\r\n  - b ^li\r\n',
      '- x\n    y',
      '- a\r\n  - x\r\n    y ^li\r\n',
    ],
  ])('%s', async (_label, operation, note, content, after) => {
    const vault = await write(note, content, { operation });
    expect(vault.text(PATH)).toBe(after);
  });

  it.each([...LIST_ITEMS, ...BLOCKS_ABOVE])(
    'sends nothing for %s written back as it was read',
    async (_shape, note, block) => {
      const vault = await write(note, block);
      expect(vault.text(PATH)).toBe(note);
      expect(vault.log.filter((line) => !line.startsWith('GET'))).toEqual([]);
    },
  );

  it.each([
    ['on its line', '- a\n  - b ^li\n', '- new ^li', '- a\n  - new ^li\n'],
    ['on a line of its own', '- a\n  - b\n\n^li\n', '- new\n\n^li\n', '- new\n\n^li\n'],
    ['as another ID', '- a\n  - b ^li\n', '- new ^lix', '- a\n  - new ^lix ^li\n'],
  ])('keeps one ID when the content ends with it %s', async (_label, note, content, after) => {
    expect((await write(note, content)).text(PATH)).toBe(after);
  });

  it('refuses an append the item already holds, unless told otherwise', async () => {
    const note = '- a\n  - b x ^li\n';
    await expect(write(note, ' x', { operation: 'append' })).rejects.toMatchObject({
      data: { path: PATH, reason: 'content_preexists' },
    });
    const forced = { operation: 'append', applyIfContentPreexists: true } as const;
    expect((await write(note, ' x', forced)).text(PATH)).toBe('- a\n  - b x x ^li\n');
  });

  it.each(['5.6.0', '4.0.3'] as const)(
    'edits the first block when two have the ID, as a read does \u2014 plugin %s',
    async (plugin) => {
      const note = 'one ^li\n\n- a\n  - two ^li\n';
      expect(read(note)).toBe('one ^li');
      expect((await write(note, 'new', {}, plugin)).text(PATH)).toBe(
        'new ^li\n\n- a\n  - two ^li\n',
      );
    },
  );

  it.each([
    ['in a code block', '```\n- a ^li\n```\n'],
    ['in the middle of a paragraph', 'a ^li\nb\n'],
    ['on a heading', '## H ^li\n'],
    ['nowhere', 'text\n'],
  ])('fails with no write for an ID %s', async (_label, note) => {
    const vault = installNoteVault({ [PATH]: note });
    await expect(patch(vault, 'new')).rejects.toMatchObject({
      data: { path: PATH, reason: 'section_target_missing' },
    });
    expect(vault.log.filter((line) => !line.startsWith('GET'))).toEqual([]);
  });

  /** What the plugin edits as a read returns it stays with the plugin, whose write is one step. */
  it.each<[string, string, string, string?]>([
    ['a paragraph', 'one\ntwo ^li\n', 'new'],
    ['an item of a top-level list', '- a\n- b ^li\n- c\n', 'new'],
    ['a loose item of a top-level list', '- a\n\n- b ^li\n\n- c\n', 'new'],
    ['an item of an indented list', '  - a ^li\n  - b\n', 'new'],
    ['a table with the ID on its own line', '| a |\n| - |\n| 1 |\n\n^li\n', 'new'],
    ['code with the ID on its own line', '```\nx\n```\n\n^li\n', 'new'],
    ['a paragraph with the ID directly below it', 'one\n^li\n', 'new', 'new\n'],
    ['an item with the ID directly below it', '- a\n- b\n^li\n', 'new', 'new\n'],
  ])('sends %s to the plugin', async (_shape, note, content, sent = content) => {
    const vault = await write(note, content);
    const patches = vault.requests.filter(({ method }) => method === 'PATCH');
    expect(patches.map(({ body }) => (JSON.parse(body) as { content: string }).content)).toEqual([
      sent,
    ]);
    expect(vault.log.filter((line) => line.startsWith('PUT'))).toEqual([]);
  });

  it('writes a block of a note with Windows line endings itself on plugin 4.x', async () => {
    const vault = await write('one\r\ntwo ^li\r\n', 'new', {}, '4.0.3');
    expect(vault.text(PATH)).toBe('new ^li\r\n');
  });

  it('writes any list item itself on plugin 4.x, whose format edits a loose or tabbed one wrongly', async () => {
    const vault = await write('- a\n- b ^li\n', 'new', {}, '4.0.3');
    expect(vault.text(PATH)).toBe('- a\nnew ^li\n');
  });
});

describe('findBlock / linkedElsewhere', () => {
  /** Each note has `one ^li` first. Obsidian's own index says which place `[[N#^li]]` goes to. */
  it.each([
    ['a later paragraph', 'one ^li\n\ntwo ^li\n'],
    ['a later paragraph in another letter case', 'one ^li\n\ntwo ^LI\n'],
    ['a later heading', 'one ^li\n\n## H ^li\n\nx\n'],
    ['a later quote', 'one ^li\n\n> two ^li\n'],
    ['a quote whose first paragraph ends in it', 'one ^li\n\n> two ^li\n>\n> three\n'],
    ['a later list item', 'one ^li\n\n- two ^li\n- three\n'],
    ['a later paragraph of an item', 'one ^li\n\n- two\n\n  more ^li\n'],
    ['a later line of its own', 'one ^li\n\ntwo\n\n^li\n'],
    ['a line right below a later table', 'one ^li\n\n| a |\n|---|\n| b |\n^li\n'],
    ['the last of three', 'one ^li\n\ntwo ^li\n\nthree ^li\n'],
    ['a heading, where the ID of the block follows its text directly', 'one^li\n\n## H ^li\n'],
  ])('is true with %s', (_where, note) => {
    expect(findBlock(note, 'li')).toMatchObject({ linkedElsewhere: true });
  });

  it.each([
    ['the ID once', 'one ^li\n'],
    ['a later ID that starts with it', 'one ^li\n\ntwo ^li-2\n'],
    ['an earlier heading', '## H ^li\n\none ^li\n'],
    ['an earlier one in another letter case', 'one ^LI\n\ntwo ^li\n'],
    ['a later one with no space ahead of it', 'one ^li\n\ntwo^li\n'],
    ['an earlier one with no space ahead of it', 'one^li\n\ntwo ^li\n'],
    ['a later one mid-paragraph', 'one ^li\n\ntwo ^li\nthree\n'],
    ['a later one mid-paragraph in a quote', 'one ^li\n\n> two ^li\n> three\n'],
    ['a later one mid-paragraph in an item', 'one ^li\n\n- two ^li\n  lazy\n- three\n'],
    ['a later one in code', 'one ^li\n\n```\ntwo ^li\n```\n'],
    ['a later one in inline code', 'one ^li\n\ntwo `x ^li`\n'],
    ['a later one in HTML', 'one ^li\n\n<div>\ntwo ^li\n</div>\n'],
  ])('is false with %s', (_where, note) => {
    expect(findBlock(note, 'li')).toMatchObject({ linkedElsewhere: false });
  });
});

describe('findBlock / cost', () => {
  const read80k = (build: (size: number) => string) => (size: number) => {
    const note = build(size);
    const spent = () => {
      const { system, user } = process.threadCpuUsage();
      return system + user;
    };
    let best = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 5; run++) {
      const from = spent();
      findBlock(note, 'li');
      best = Math.min(best, spent() - from);
    }
    return best;
  };

  it.each<[string, (size: number) => string]>([
    ['one line of nested list markers', (n) => `${'- '.repeat(n / 2)}x ^li\n`],
    [
      'a list nested by indentation',
      (n) => {
        const depth = Math.floor(Math.sqrt(n));
        return `${Array.from({ length: depth }, (_, k) => `${'  '.repeat(k)}- a`).join('\n')} ^li\n`;
      },
    ],
    ['items that each hold the ID mid-paragraph', (n) => '- a ^li\n  b\n'.repeat(n / 12)],
    ['a run of carets', (n) => `${'^li '.repeat(n / 4)}x\n`],
    ['spaces ahead of the ID', (n) => `- a\n  - b${' '.repeat(n)}^li\n`],
  ])('finds an ID after %s in linear time', { timeout: 0 }, (_shape, build) => {
    const cost = read80k(build);
    cost(20_000);
    // Four times the text: linear is 4, quadratic 16.
    expect(cost(80_000) / Math.max(cost(20_000), 200)).toBeLessThan(9);
  });
});
