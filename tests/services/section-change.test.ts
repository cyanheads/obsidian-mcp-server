/**
 * @fileoverview Renaming and deleting a heading or a block in a note's text.
 * What is left was compared with Obsidian's own parse of the note before and
 * after, over generated notes; the shapes that need more than the lines taken
 * out are in the tables here.
 * @module tests/services/section-change.test
 */

import { describe, expect, it } from 'vitest';
import {
  type ChangeableSection,
  changeSection,
  type SectionChange,
} from '@/services/obsidian/section-change.js';

const block = (target: string): ChangeableSection => ({ type: 'block', target });
const heading = (target: string): ChangeableSection => ({ type: 'heading', target });
const DELETE: SectionChange = { operation: 'delete' };
const rename = (content: string): SectionChange => ({ operation: 'rename', content });

/** The note a change leaves, or the reason it was refused for. */
const outcome = (note: string, section: ChangeableSection, change: SectionChange): string => {
  const changed = changeSection(note, section, change);
  return changed.ok ? changed.content : `refused: ${changed.reason}`;
};

describe('delete a block', () => {
  it.each<[string, string, string]>([
    ['a paragraph between two others', 'a\n\nb ^x\n\nc\n', 'a\n\nc\n'],
    ['a paragraph of two lines', 'a\n\nb\nc ^x\n\nd\n', 'a\n\nd\n'],
    ['the first block', 'a ^x\n\nb\n', 'b\n'],
    ['the only block', 'a ^x\n', ''],
    ['the only block below properties', '---\nk: 1\n---\n\na ^x\n', '---\nk: 1\n---\n'],
    ['the last block', 'a\n\nb ^x\n', 'a\n'],
    ['the last block of a note with no final line break', 'a\n\nb ^x', 'a'],
    ['the last block with blank lines after it', 'a\n\n\nb ^x\n\n\n', 'a\n'],
    ['a block in Windows line endings', 'a\r\n\r\nb ^x\r\n\r\nc\r\n', 'a\r\n\r\nc\r\n'],
    ['the last block in Windows line endings', 'a\r\n\r\n\r\nb ^x\r\n', 'a\r\n'],
    ['a table with the ID below it', 'a\n\n| h |\n| - |\n| 1 |\n\n^x\n\nb\n', 'a\n\nb\n'],
    ['code with the ID below it', 'a\n\n```\nc\n\nd\n```\n\n^x\n\nb\n', 'a\n\nb\n'],
    ['a rule with the ID below it', 'a\n\n---\n\n^x\n\nb\n', 'a\n\nb\n'],
    ['a callout with the ID below it', 'a\n\n> [!note] T\n> b\n>\n> c\n\n^x\n\nd\n', 'a\n\nd\n'],
    ['a whole list with the ID below it', 'a\n\n- b\n  - c\n- d\n\n^x\n\ne\n', 'a\n\ne\n'],
    ['an ID below a heading, which names nothing else', '# H\n\n^x\n\na\n', '# H\n\na\n'],
    ['a block with a second ID below it', 'a\n\nb ^x\n\n^y\n\nc\n', 'a\n\nc\n'],
    ['a list with two IDs below it', 'a\n\n- b\n\n^x\n\n^y\n\nc\n', 'a\n\nc\n'],
    ['a block above text that starts with an ID', 'a\n\nb ^x\n\n^y\nc\n', 'a\n\n^y\nc\n'],
  ])('takes out %s', (_shape, note, after) => {
    expect(outcome(note, block('x'), DELETE)).toBe(after);
  });

  it.each<[string, string, string]>([
    ['the first item', '- a ^x\n- b\n', '- b\n'],
    ['a middle item', '- a\n- b ^x\n- c\n', '- a\n- c\n'],
    ['the last item, above text', '- a\n- b ^x\n\ny\n', '- a\n\ny\n'],
    ['the only item, below text', 'a\n- b ^x\n\ny\n', 'a\n\ny\n'],
    ['an item of a loose list', '- a\n\n- b ^x\n\n- c\n', '- a\n\n- c\n'],
    ['a task', '- [ ] a\n- [x] b ^x\n- [ ] c\n', '- [ ] a\n- [ ] c\n'],
    ['a nested item', '- a\n  - b\n  - c ^x\n- d\n', '- a\n  - b\n- d\n'],
    ['an only nested item', '- a\n  - b ^x\n- d\n', '- a\n- d\n'],
    ['a nested item of two lines', '- a\n  - b\n    c ^x\n  - d\n', '- a\n  - d\n'],
    ['an item two tabs down', '- a\n\t- b\n\t\t- c ^x\n\t\t- d\n', '- a\n\t- b\n\t\t- d\n'],
    ['a nested item above a blank line', '- a\n  - b\n  - c ^x\n\n- d\n', '- a\n  - b\n\n- d\n'],
    ['a nested item that ends the note', '- a\n  - b ^x', '- a'],
    ['a nested item above more of its parent', '- a\n  - b ^x\n\n  more\n', '- a\n\n  more\n'],
    ['an item of a list with its own ID', '- a\n- b ^x\n\n^y\n', '- a\n\n^y\n'],
    ['an only item of a list with its own ID', 'a\n\n- b ^x\n\n^y\n\nc\n', 'a\n\nc\n'],
  ])('takes out %s of a list', (_shape, note, after) => {
    expect(outcome(note, block('x'), DELETE)).toBe(after);
  });

  it.each<[string, string, string]>([
    ['a rule that would make the text above a heading', 'a\n- b ^x\n---\n', 'a\n\n---\n'],
    ['a rule that would open properties', 'a ^x\n\n---\nk: 1\n---\n', '\n---\nk: 1\n---\n'],
    [
      'a table row that would join the table above',
      '| h |\n| - |\n- b ^x\n\nc\n',
      '| h |\n| - |\n\nc\n',
    ],
    ['a nested `2.` that would join the text above', '- a\n  1. b ^x\n  2. c\n', '- a\n\n  2. c\n'],
  ])('leaves a blank line for %s', (_shape, note, after) => {
    expect(outcome(note, block('x'), DELETE)).toBe(after);
  });

  it.each<[string, string, string]>([
    ['two lists', '- a\n\nb ^x\n\n- c\n', '- a\n\n- c\n'],
    ['a list and indented code', '- a\n\nb ^x\n\n    c\n', '- a\n\n    c\n'],
    ['two pieces of indented code', '    a\n\nb ^x\n\n    c\n', '    a\n\n    c\n'],
    ['a list and an indented paragraph', '- a\n\nb ^x\n\n  c\n', '- a\n\n  c\n'],
    ['two nested lists', '- p\n  - a\n\n  1. b ^x\n\n  - c\n', '- p\n  - a\n\n  - c\n'],
    ['two lists around tight text', '- a\n1. b ^x\n- c\n', '- a\n\n- c\n'],
    ['two lists in Windows line endings', '- a\r\n\r\nb ^x\r\n\r\n- c\r\n', '- a\r\n\r\n- c\r\n'],
  ])('says that %s are joined', (_shape, note, after) => {
    expect(changeSection(note, block('x'), DELETE)).toEqual({
      ok: true,
      content: after,
      cutsComment: false,
      joined: true,
      target: 'x',
    });
  });

  it.each<[string, string]>([
    ['on a later paragraph of an item', '- a\n\n  b ^x\n\n- c\n'],
    ['below a list inside an item', '- a\n  - b\n\n  ^x\n- c\n'],
    ['on an item with a sub-list', '- a ^x\n  - b\n'],
    ['on an item with another paragraph', '- a ^x\n\n  b\n'],
    ["on an item that starts on its parent's line", '- - b ^x\n- c\n'],
    ['on nested text that only looks like an item', '- a\n  2. b ^x\n- c\n'],
    ['in a quote', '> a ^x\n'],
    ['in the middle of a paragraph', 'a ^x\nb\n'],
    ["on a heading's line", '# H ^x\n\na\n'],
  ])('refuses an ID %s', (_shape, note) => {
    expect(outcome(note, block('x'), DELETE)).toBe('refused: nested_block');
  });

  it("points a delete by the ID on a heading's line to the heading", () => {
    expect(changeSection('# H ^x\n\na\n', block('x'), DELETE)).toMatchObject({
      problem: "the ID is on a heading's line, so delete that heading by its full path instead",
    });
  });

  it('takes out the deepest item it can tell apart, and refuses one deeper', () => {
    const nested = (depth: number) =>
      `${Array.from({ length: depth }, (_, k) => `${'  '.repeat(k)}- a`).join('\n')} ^x\n`;
    const above = nested(98).replace(' ^x\n', '\n');
    expect(outcome(nested(99), block('x'), DELETE)).toBe(above);
    expect(outcome(nested(250), block('x'), DELETE)).toBe('refused: nested_block');
  });
});

describe('delete a heading', () => {
  it('removes the section with its sub-headings, and leaves the one of the same name', () => {
    const note =
      '# Log\n\n## Mon\n\n### Notes\n\na\n\n## Tue\n\n### Notes\n\nb\n\n#### Deep\n\nc\n';
    expect(outcome(note, heading('Log::Tue::Notes'), DELETE)).toBe(
      '# Log\n\n## Mon\n\n### Notes\n\na\n\n## Tue\n',
    );
    expect(outcome(note, heading('Log::Mon'), DELETE)).toBe(
      '# Log\n\n## Tue\n\n### Notes\n\nb\n\n#### Deep\n\nc\n',
    );
  });

  it.each<[string, string, string, string]>([
    ['the only section', '# A\n\na\n', 'A', ''],
    ['the only section below properties', '---\nk: 1\n---\n\n# A\n', 'A', '---\nk: 1\n---\n'],
    ['a section with no blank lines around it', '# A\na\n# B\nb\n# C\n', 'B', '# A\na\n# C\n'],
    ['the last section', '# A\n\na\n\n# B\nb\n', 'B', '# A\n\na\n'],
    ['the last section, no final line break', '# A\n\na\n\n# B\nb', 'B', '# A\n\na'],
    ['an underlined section', 'A\n===\na\n\nB\n===\nb\n', 'A', 'B\n===\nb\n'],
    ['Windows line endings', '# A\r\na\r\n\r\n# B\r\nb\r\n', 'A', '# B\r\nb\r\n'],
    [
      'a section above an underlined one, whose text would join the text above',
      '# A\na\n## B\nb\n\nC\n===\nc\n',
      'A::B',
      '# A\na\n\nC\n===\nc\n',
    ],
    [
      'a section below a link definition that repeats a label',
      '[a]: /x\n\n[a]: /y\n\n# H\n\nh\n\n# K\n\nk\n',
      'K',
      '[a]: /x\n\n[a]: /y\n\n# H\n\nh\n',
    ],
    [
      'the section that defines a label a later one repeats',
      '# H\n\n[a]: /x\n\n# K\n\n[a]: /y\n',
      'H',
      '# K\n\n[a]: /y\n',
    ],
    [
      'a section between a list and an indented heading',
      '- a\n\n# B\n\n  # C\n',
      'B',
      '- a\n\n  # C\n',
    ],
  ])('takes out %s', (_shape, note, path, after) => {
    expect(outcome(note, heading(path), DELETE)).toBe(after);
  });
});

describe('delete one end of an Obsidian comment', () => {
  const cuts = (note: string, section: ChangeableSection) => {
    const changed = changeSection(note, section, DELETE);
    return changed.ok ? changed.cutsComment : changed.reason;
  };

  it.each<[string, string]>([
    ['the opening, with a heading inside', '# A\n\na\n\n%%\n# hidden\n%%\n\n# B\n\nb\n'],
    ['the opening of a comment that never ends', '# A\n\n%%\na\n\n# B\n\nb\n'],
    ['an opening with text on its line', '# A\n\n%% a\n\n# B\n\nb\n'],
    ['an indented opening', '# A\n\n   %%\n\n# B\n\nb\n'],
    ['an opening right below text', '# A\na\n%%\n# hidden\n%%\n\n# B\n'],
    ['an opening after a closed one', '# A\n\n%%\na\n%%\n\n%%\n# hidden\n%%\n\n# B\n'],
    ['an opening after a closed fence', '# A\n\n~~~\n```\n%%\n~~~\n\n%%\n\n# B\n'],
    ['Windows line endings', '# A\r\n\r\n%%\r\n# hidden\r\n%%\r\n\r\n# B\r\n'],
  ])('says so for %s', (_shape, note) => {
    expect(cuts(note, heading('A'))).toBe(true);
  });

  it('says so for the end of a comment that starts above', () => {
    const note = '# A\n\n%%\n# hidden\n%%\n\n# B\n\nb\n';
    expect(cuts(note, heading('hidden'))).toBe(true);
    expect(cuts('%%\nb\n\nc\n%% ^x\n\nd\n', block('x'))).toBe(true);
  });

  it.each<[string, string]>([
    ['a whole comment', '# A\n\n%%\na\n%%\n\n# B\n'],
    ['a comment that ends inside code', '# A\n\n%%\n```\n%%\n\n# B\n\n```\n'],
    ['a comment on one line', '# A\n\n%% a %%\n\n# B\n'],
    ['a mark in the middle of text', '# A\n\n100%% a\n\n# B\n'],
    ['three marks, which open nothing', '# A\n\n%%%\n\n# B\n'],
    ['a mark in a list item', '# A\n\n- %%\n\n# B\n'],
    ['a mark in a quote', '# A\n\n> %%\n\n# B\n'],
    ['a mark in fenced code', '# A\n\n```js\n%%\n```\n\n# B\n'],
    ['a mark in indented code', '# A\n\n    %%\n\n# B\n'],
    ['a mark in math', '# A\n\n$$\n%%\n$$\n\n# B\n'],
    ['an opening with nothing below it', '# B\n\nb\n\n# A\n\n%%\na\n'],
    ['no mark at all', '# A\n\na\n\n# B\n\n%%\nb\n'],
  ])('says nothing for %s', (_shape, note) => {
    expect(cuts(note, heading('A'))).toBe(false);
  });

  it('says nothing for a section inside a comment that stays whole', () => {
    expect(cuts('%%\n# A\n\na\n\n# B\n\nb\n%%\n\n# C\n', heading('A'))).toBe(false);
  });
});

describe('rename a heading', () => {
  it.each<[string, string, string, string, string, string]>([
    ['a nested one', '# L\n## A\na\n## B\n', 'L::A', 'New', '# L\n## New\na\n## B\n', 'L::New'],
    ['padding around the name', '# A\n', 'A', '  New  ', '# New\n', 'New'],
    ['a whole heading line', '# A\n', 'A', '## New name', '# New name\n', 'New name'],
    ['a closed heading line', '# A\n', 'A', '## New name ##', '# New name\n', 'New name'],
    [
      'a name that starts with a tag',
      '# A\n',
      'A',
      '#tag planning',
      '# #tag planning\n',
      '#tag planning',
    ],
    ['a name that ends in a hash', '# A\n', 'A', 'Learn C#', '# Learn C#\n', 'Learn C#'],
    ['a name that holds the delimiter', '# L\n## A\n', 'L::A', 'x::y', '# L\n## x::y\n', 'L::x::y'],
    ['an underlined heading', 'A\n=====\na\n', 'A', 'New', '# New\na\n', 'New'],
    ['an underlined heading of two lines', 'A\nB\n---\na\n', 'A\nB', 'New', '## New\na\n', 'New'],
    ['a closed heading', '## A ##\na\n', 'A', 'New', '## New\na\n', 'New'],
    ['Windows line endings', '# A\r\na\r\n', 'A', 'New', '# New\r\na\r\n', 'New'],
    ['no final line break', 'a\n\n# A', 'A', 'New', 'a\n\n# New', 'New'],
    [
      'a heading below a link definition that repeats a label',
      '[a]: /x\n\n[a]: /y\n\n# H\n\n# K\n',
      'K',
      'New',
      '[a]: /x\n\n[a]: /y\n\n# H\n\n# New\n',
      'New',
    ],
    ['its own name', '# A\n', 'A', 'A', '# A\n', 'A'],
    ['a heading beside two that share a path', '# A\n# A\n# B\n', 'B', 'C', '# A\n# A\n# C\n', 'C'],
  ])('takes %s', (_shape, note, path, name, after, target) => {
    expect(changeSection(note, heading(path), rename(name))).toEqual({
      ok: true,
      cutsComment: false,
      joined: false,
      content: after,
      target,
    });
  });

  it.each<[string, string, string]>([
    ['a blank name', '  ', 'it is empty'],
    ['a heading line with no name', '##', 'it is empty'],
    ['a name of two lines', 'x\ny', 'it spans more than one line'],
    [
      'a name Markdown reads differently',
      'Learn #',
      "Markdown reads '## Learn #' as the heading 'Learn'",
    ],
    [
      'the name of another heading',
      'Q',
      "two headings of the note would then have the full path 'Q'",
    ],
    [
      'a name that gives a sub-heading the path of another',
      'P::x',
      "two headings of the note would then have the full path 'P::x::y'",
    ],
  ])('refuses %s', (_shape, name, problem) => {
    const note = '# P\n## x::y\n# Q\n# R\n## y\n';
    expect(changeSection(note, heading('R'), rename(name))).toEqual({
      ok: false,
      reason: 'invalid_name',
      problem,
    });
  });
});

describe('rename a block ID', () => {
  it.each<[string, string, string]>([
    ['on a paragraph', 'a ^x\n\nb\n', 'a ^new-1\n\nb\n'],
    ['on a line of its own', '- a\n- b\n\n^x\n', '- a\n- b\n\n^new-1\n'],
    ['on a nested item', '- a\n  - b ^x\n  - c\n', '- a\n  - b ^new-1\n  - c\n'],
    ['in a quote', '> a ^x\n> b\n', '> a ^new-1\n> b\n'],
    ["on a heading's line", '# H ^x\n', '# H ^new-1\n'],
    ['in Windows line endings', 'a ^x \r\n\r\nb\r\n', 'a ^new-1 \r\n\r\nb\r\n'],
    ['at the end of a note with no final line break', 'a ^x', 'a ^new-1'],
  ])('changes one %s', (_shape, note, after) => {
    expect(outcome(note, block('x'), rename('new-1'))).toBe(after);
  });

  it.each<[string, string, string]>([
    ['drops a leading caret', '^new', 'a ^new\n\nb ^b2\n'],
    ['changes only the letter case', 'X', 'a ^X\n\nb ^b2\n'],
    ['refuses an underscore', 'x_y', 'refused: invalid_name'],
    ['refuses a letter outside ASCII', 'é', 'refused: invalid_name'],
    ['refuses a blank ID', ' ', 'refused: invalid_name'],
    ['refuses the ID of another block', 'b2', 'refused: invalid_name'],
    ['refuses the ID of another block in another letter case', 'B2', 'refused: invalid_name'],
  ])('%s', (_rule, name, after) => {
    expect(outcome('a ^x\n\nb ^b2\n', block('x'), rename(name))).toBe(after);
  });

  it("refuses an ID on a heading's line, and takes one that only text holds", () => {
    expect(outcome('# H ^h\n\na ^x\n', block('x'), rename('H'))).toBe('refused: invalid_name');
    expect(outcome('a ^x\n\nb ^t\nc\n\n    ^u\n', block('x'), rename('t'))).toBe(
      'a ^t\n\nb ^t\nc\n\n    ^u\n',
    );
    expect(outcome('a ^x\n\nb\n\n    ^u\n', block('x'), rename('u'))).toBe('a ^u\n\nb\n\n    ^u\n');
  });
});

describe('a section that is not there, or is there twice', () => {
  it.each([DELETE, rename('New')])('refuses it for %o', (change) => {
    const note = '# L\n## N\n# M\n## N\n## N\n# D\n# D\na ^x\n\nb ^x\n\nc ^h\n# E ^h\n';
    const refusal = (section: ChangeableSection) => changeSection(note, section, change);
    const missing = { ok: false, reason: 'section_target_missing' };
    const shared = { ok: false, reason: 'ambiguous_section' };
    expect(refusal(heading('N'))).toEqual({ ...missing, candidates: ['L::N', 'M::N'] });
    expect(refusal(heading('Z'))).toEqual({ ...missing, candidates: [] });
    expect(refusal(heading('D'))).toEqual({ ...shared, candidates: ['D', 'D'] });
    expect(refusal(block('z'))).toEqual({ ...missing, candidates: [] });
    expect(refusal(block('x'))).toEqual({ ...shared, candidates: [] });
    expect(refusal(block('h'))).toEqual({ ...shared, candidates: [] });
  });

  it('refuses an ID that only text holds twice', () => {
    expect(outcome('a ^x\nb\n\nc ^x\nd\n', block('x'), rename('y'))).toBe(
      'refused: ambiguous_section',
    );
  });

  it('does not take a comment in the properties for a heading', () => {
    expect(outcome('---\n# A\nk: 1\n--- \n# B\n', heading('A'), DELETE)).toBe(
      'refused: section_target_missing',
    );
  });
});

describe('changeSection / cost', () => {
  const spent = () => {
    const { system, user } = process.threadCpuUsage();
    return system + user;
  };

  it.each<[string, (size: number) => string]>([
    ['items around the one it takes', (n) => `- a\n- b ^x\n${'- c\n'.repeat(n / 4)}`],
    [
      'deep items around the one it takes',
      (n) => {
        const above = Array.from({ length: 90 }, (_, k) => `${'  '.repeat(k)}- a`).join('\n');
        return `${above} ^x\n${`${'  '.repeat(89)}- b\n`.repeat(n / 182)}\ny\n`;
      },
    ],
    [
      'two long lists it parts',
      (n) => `${'- a\n'.repeat(n / 8)}\nb ^x\n\n${'- c\n'.repeat(n / 8)}`,
    ],
    [
      'blank lines around the block',
      (n) => `a\n${' \n'.repeat(n / 4)}b ^x\n${'\n'.repeat(n / 2)}c\n`,
    ],
    ['blank lines above the last block', (n) => `a\n${' \n'.repeat(n / 2)}b ^x\n`],
    ['IDs below the block', (n) => `a ^x\n\n${'^z\n\n'.repeat(n / 4)}`],
    [
      'comments and code around it',
      (n) => `${'%%\na\n%%\n~~~\n```\n~~~\n'.repeat(n / 32)}\n%% ^x\n\n${'%%\n'.repeat(n / 6)}`,
    ],
  ])('deletes a block with %s in linear time', { timeout: 0 }, (_shape, build) => {
    const cost = (size: number) => {
      const note = build(size);
      let best = Number.POSITIVE_INFINITY;
      for (let run = 0; run < 5; run++) {
        const from = spent();
        changeSection(note, block('x'), DELETE);
        best = Math.min(best, spent() - from);
      }
      return best;
    };
    cost(20_000);
    // Four times the text: linear is 4, quadratic 16.
    expect(cost(80_000) / Math.max(cost(20_000), 200)).toBeLessThan(9);
  });
});
