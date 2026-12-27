/**
 * @fileoverview Unit tests for the client-side section extractor used by
 * obsidian_get_note when `format: "section"`.
 * @module tests/services/section-extractor.test
 */

import { Lexer, type Tokens } from 'marked';
import { describe, expect, it } from 'vitest';
import {
  atxHeadingMarkers,
  blockKinds,
  type DroppedDefinition,
  droppedDefinitionInReach,
  extractSection,
  listHeadingPaths,
  scanHeadings,
  sectionBody,
  sectionLevel,
  v1HeadingSpan,
} from '@/services/obsidian/section-extractor.js';
import type { NoteJson } from '@/services/obsidian/types.js';
import { expectLinearCost } from '../helpers.js';

const baseStat = { ctime: 0, mtime: 0, size: 0 };

function note(content: string, frontmatter: Record<string, unknown> = {}): NoteJson {
  return {
    path: 'Test/Note.md',
    content,
    frontmatter,
    tags: [],
    stat: baseStat,
  };
}

describe('extractSection / heading', () => {
  it('returns a top-level heading and its body up to the next sibling', () => {
    const md = ['# Top', 'Top body', '', '## Sub', 'Sub body', '', '# Other', 'Other body'].join(
      '\n',
    );

    const { value } = extractSection(note(md), { type: 'heading', target: 'Top' });
    expect(value).toBe(['# Top', 'Top body', '', '## Sub', 'Sub body'].join('\n'));
  });

  it('walks the "::" hierarchy for nested headings', () => {
    const md = ['# Root', '## Child A', 'A body', '## Child B', 'B body', '', '# Other'].join('\n');

    const { value } = extractSection(note(md), {
      type: 'heading',
      target: 'Root::Child B',
    });
    expect(value).toBe(['## Child B', 'B body'].join('\n'));
  });

  it('throws NotFound when the heading does not exist', () => {
    expect(() => extractSection(note('# Foo\nbody'), { type: 'heading', target: 'Bar' })).toThrow(
      /not found/i,
    );
  });

  it('throws on an empty heading target', () => {
    expect(() => extractSection(note('# Foo'), { type: 'heading', target: '   ' })).toThrow(
      /empty heading/i,
    );
  });

  it('stops at headings of the same level (not deeper ones)', () => {
    const md = ['## A', 'a body', '### sub', 'sub body', '## B', 'b body'].join('\n');
    const { value } = extractSection(note(md), { type: 'heading', target: 'A' });
    expect(value).toBe(['## A', 'a body', '### sub', 'sub body'].join('\n'));
  });

  it('reads a setext (underline) heading, which the document map lists', () => {
    const md = ['Heading', '=======', 'body'].join('\n');
    expect(extractSection(note(md), { type: 'heading', target: 'Heading' })).toEqual({
      value: md,
      sectionTarget: 'Heading',
    });
  });

  it('throws when the parent heading exists but the child does not', () => {
    const md = ['# Root', '## Child A', 'a body'].join('\n');
    expect(() => extractSection(note(md), { type: 'heading', target: 'Root::Ghost' })).toThrow(
      /not found/i,
    );
  });

  it('does not match a child that lives under a different parent', () => {
    const md = ['# Top', 'top body', '# Other', '## Foo', 'foo body'].join('\n');
    expect(() => extractSection(note(md), { type: 'heading', target: 'Top::Foo' })).toThrow(
      /not found/i,
    );
  });
});

describe('extractSection / heading resolution', () => {
  it('reports the full path for a bare leaf matched below the root', () => {
    const md = ['# Root', 'root body', '## Nested', 'nested body'].join('\n');
    const out = extractSection(note(md), { type: 'heading', target: 'Nested' });
    expect(out.sectionTarget).toBe('Root::Nested');
    expect(out.candidates).toBeUndefined();
  });

  it('reports every colliding path for an ambiguous leaf nested three deep', () => {
    const md = [
      '# Overview',
      '## Alpha',
      '### Shared',
      '',
      'Nested under Alpha.',
      '',
      '## Beta',
      '### Shared',
      '',
      'Nested under Beta.',
    ].join('\n');
    const out = extractSection(note(md), { type: 'heading', target: 'Shared' });
    expect(out.value).toBe('### Shared\n\nNested under Alpha.');
    expect(out.sectionTarget).toBe('Overview::Alpha::Shared');
    expect(out.candidates).toEqual(['Overview::Alpha::Shared', 'Overview::Beta::Shared']);
  });

  it('echoes a fully-qualified target unchanged and reports no candidates', () => {
    const md = ['# Root', '## Child', 'body'].join('\n');
    const out = extractSection(note(md), { type: 'heading', target: 'Root::Child' });
    expect(out.sectionTarget).toBe('Root::Child');
    expect(out.candidates).toBeUndefined();
  });

  it('leaves a "::"-qualified target out of ambiguity detection when the parent repeats', () => {
    const md = ['# A', '## B', 'b body', '# A', '## C', 'c body'].join('\n');
    const out = extractSection(note(md), { type: 'heading', target: 'A::B' });
    expect(out.value).toBe(['## B', 'b body'].join('\n'));
    expect(out.sectionTarget).toBe('A::B');
    expect(out.candidates).toBeUndefined();
  });

  it('repeats an identical string in candidates for same-level root duplicates', () => {
    const md = ['# Dup', 'first body', '# Dup', 'second body'].join('\n');
    const out = extractSection(note(md), { type: 'heading', target: 'Dup' });
    expect(out.value).toBe(['# Dup', 'first body'].join('\n'));
    expect(out.sectionTarget).toBe('Dup');
    expect(out.candidates).toEqual(['Dup', 'Dup']);
  });

  it('repeats an identical string in candidates for same-level nested duplicates', () => {
    const md = ['# Root', '## Dup', 'first body', '## Dup', 'second body'].join('\n');
    const out = extractSection(note(md), { type: 'heading', target: 'Dup' });
    expect(out.sectionTarget).toBe('Root::Dup');
    expect(out.candidates).toEqual(['Root::Dup', 'Root::Dup']);
  });

  it('builds the path from the body start when the note carries frontmatter', () => {
    const md = ['---', 'title: Foo', '---', '', '# Root', '## Nested', 'nested body'].join('\n');
    const out = extractSection(note(md, { title: 'Foo' }), {
      type: 'heading',
      target: 'Nested',
    });
    expect(out.value).toBe(['## Nested', 'nested body'].join('\n'));
    expect(out.sectionTarget).toBe('Root::Nested');
  });

  it('trims trailing whitespace out of every heading text in the path', () => {
    const md = ['# Root  ', '## Child  ', 'body', '## Child  ', 'other'].join('\n');
    const out = extractSection(note(md), { type: 'heading', target: 'Child' });
    expect(out.sectionTarget).toBe('Root::Child');
    expect(out.candidates).toEqual(['Root::Child', 'Root::Child']);
  });

  /**
   * The write path (`ObsidianService#resolveHeadingTarget`) resolves a locator
   * against upstream's flat `::`-joined `map.headings`: an exact member is used
   * as-is, and a bare leaf is matched with `h.split('::').pop() === target`.
   * `upstreamHeadings` is written out by hand here — an independent
   * serialization of the same fixture — so agreement is measured, not shared.
   */
  describe('byte-compatibility with the write-side resolver', () => {
    const md = [
      '# Overview',
      '## Alpha',
      '### Shared',
      'alpha body',
      '## Beta',
      '### Shared',
      'beta body',
    ].join('\n');
    const upstreamHeadings = [
      'Overview',
      'Overview::Alpha',
      'Overview::Alpha::Shared',
      'Overview::Beta',
      'Overview::Beta::Shared',
    ];

    it.each([
      ['Overview', 'Overview'],
      ['Alpha', 'Overview::Alpha'],
      ['Beta', 'Overview::Beta'],
      ['Shared', 'Overview::Alpha::Shared'],
      ['Overview::Alpha::Shared', 'Overview::Alpha::Shared'],
    ])('resolves %s to the `map.headings` entry %s', (target, entry) => {
      expect(upstreamHeadings).toContain(entry);
      expect(extractSection(note(md), { type: 'heading', target }).sectionTarget).toBe(entry);
    });

    it('matches the write-side leaf filter for the ambiguous leaf', () => {
      const out = extractSection(note(md), { type: 'heading', target: 'Shared' });
      const writeSideMatches = upstreamHeadings.filter((h) => h.split('::').pop() === 'Shared');
      expect(out.candidates).toEqual(writeSideMatches);
    });
  });

  describe('bare heading alignment with writes (#182)', () => {
    it('prefers a later top-level ATX heading over an earlier nested heading and lists all in document order', () => {
      const md = '# A\n## Notes\nnested\n# Notes\ntop\n';
      const out = extractSection(note(md), { type: 'heading', target: 'Notes' });
      expect(out.value).toBe('# Notes\ntop');
      expect(out.sectionTarget).toBe('Notes');
      expect(out.candidates).toEqual(['A::Notes', 'Notes']);
    });

    it('prefers an earlier top-level heading over a later nested heading and lists all in document order', () => {
      const md = '# Notes\ntop\n# A\n## Notes\nnested\n';
      const out = extractSection(note(md), { type: 'heading', target: 'Notes' });
      expect(out.value).toBe('# Notes\ntop');
      expect(out.sectionTarget).toBe('Notes');
      expect(out.candidates).toEqual(['Notes', 'A::Notes']);
    });

    it('prefers a later top-level setext heading over an earlier nested heading', () => {
      const md = '# A\n## Notes\nnested\n\nNotes\n=====\ntop\n';
      const out = extractSection(note(md), { type: 'heading', target: 'Notes' });
      expect(out.value).toBe('Notes\n=====\ntop');
      expect(out.sectionTarget).toBe('Notes');
      expect(out.candidates).toEqual(['A::Notes', 'Notes']);
    });

    it('prefers a leading H2 (top-level) over a nested H2 under a later H1', () => {
      const md = '## Notes\ntop\n# A\n## Notes\nnested\n';
      const out = extractSection(note(md), { type: 'heading', target: 'Notes' });
      expect(out.value).toBe('## Notes\ntop');
      expect(out.sectionTarget).toBe('Notes');
      expect(out.candidates).toEqual(['Notes', 'A::Notes']);
    });

    it('returns the first top-level occurrence when top-level repeats alongside a nested heading', () => {
      const md = '# A\n## Notes\nnested\n# Notes\ntop1\n# Notes\ntop2\n';
      const out = extractSection(note(md), { type: 'heading', target: 'Notes' });
      expect(out.value).toBe('# Notes\ntop1');
      expect(out.sectionTarget).toBe('Notes');
      expect(out.candidates).toEqual(['A::Notes', 'Notes', 'Notes']);
    });

    it('keeps untitled-parent ::Notes distinct from top-level # Notes', () => {
      const md = '#\n## Notes\nuntitled-child\n# Notes\ntop\n';
      const bare = extractSection(note(md), { type: 'heading', target: 'Notes' });
      expect(bare.value).toBe('# Notes\ntop');
      expect(bare.sectionTarget).toBe('Notes');
      expect(bare.candidates).toEqual(['::Notes', 'Notes']);

      const qualified = extractSection(note(md), { type: 'heading', target: '::Notes' });
      expect(qualified.value).toBe('## Notes\nuntitled-child');
      expect(qualified.sectionTarget).toBe('::Notes');
      expect(qualified.candidates).toBeUndefined();
    });

    it('keeps target trimming, ATX closing # stripping, exact case, and fenced-code exclusion', () => {
      const md = '# A\n## Notes ##\nnested\n```\n# Notes\n```\n# notes\nlower\n';
      const out = extractSection(note(md), { type: 'heading', target: '  Notes  ' });
      expect(out.value).toBe('## Notes ##\nnested\n```\n# Notes\n```');
      expect(out.sectionTarget).toBe('A::Notes');
      expect(out.candidates).toBeUndefined();

      const withTop = '# A\n## Notes ##\nnested\n# Notes ##\ntop\n';
      const topOut = extractSection(note(withTop), { type: 'heading', target: '  Notes  ' });
      expect(topOut.value).toBe('# Notes ##\ntop');
      expect(topOut.sectionTarget).toBe('Notes');
      expect(topOut.candidates).toEqual(['A::Notes', 'Notes']);
    });
  });
});

/**
 * Every heading locator the plugin's document map emits must read back to that
 * heading. Each `headings` array below was captured from the live Local REST API
 * document-map endpoint (markdown-patch format 1) for the fixture beside it.
 */
describe('extractSection / document-map locators round-trip', () => {
  const FIXTURES: Array<[name: string, md: string, headings: string[]]> = [
    [
      'untitled top-level heading',
      '##\n\n### Request body\n\nbody text\n\n### Returns\n\nreturns text\n',
      ['::Request body', '::Returns'],
    ],
    [
      'untitled heading under a titled one',
      '# Top\n\n##\n\n### Child\n\ntext\n',
      ['Top', 'Top::', 'Top::::Child'],
    ],
    [
      'two untitled top-level headings',
      '#\n\n## Child A\n\na\n\n#\n\n## Child B\n\nb\n',
      ['::Child A', '::Child B'],
    ],
    [
      'tab, closing sequence, indent, and trailing-space untitled heading',
      '#\tTab Title\n\n## Closed ##\n\n   ## Indented\n\n##   \n### After trailing-space empty\n\nx\n',
      [
        'Tab Title',
        'Tab Title::Closed',
        'Tab Title::Indented',
        'Tab Title::',
        'Tab Title::::After trailing-space empty',
      ],
    ],
    [
      'untitled tab heading and an all-hash heading',
      '#\t\n## After tab empty\n\n### ###\n#### After closing-seq empty\n\ny\n',
      ['::After tab empty', '::After tab empty::', '::After tab empty::::After closing-seq empty'],
    ],
    ['repeated root heading', '# Dup\nfirst body\n# Dup\nsecond body\n', ['Dup']],
    ['repeated nested heading', '# Root\n## Dup\nfirst\n## Dup\nsecond\n', ['Root', 'Root::Dup']],
    ['nested untitled headings', '#\n##\n### X\n\nx\n', ['::', '::::X']],
    [
      'leaf shared across levels',
      '# A\n## B\n### C\nbc body\n## C\nac body\n',
      ['A', 'A::B', 'A::B::C', 'A::C'],
    ],
    ['repeated parent', '# A\n## B\nb\n# A\n## C\nc\n', ['A', 'A::B', 'A::C']],
    [
      'closing sequences the plugin keeps or strips',
      '# T\n## Foo\t##\n### Bar ##  \n## Baz#\n## #\n',
      ['T', 'T::Foo\t##', 'T::Foo\t##::Bar', 'T::Baz#', 'T::'],
    ],
    [
      'CRLF line endings',
      '##\r\n\r\n### Request body\r\n\r\nbody text\r\n\r\n### Returns\r\n\r\nreturns text\r\n',
      ['::Request body', '::Returns'],
    ],
    ['untitled CRLF heading', '# T\n##\r\n### Sub\r\n', ['T', 'T::', 'T::::Sub']],
  ];

  describe.each(FIXTURES)('%s', (_name, md, headings) => {
    it.each(headings)('reads %j back as its own locator', (locator) => {
      const out = extractSection(note(md), { type: 'heading', target: locator });
      expect(out.sectionTarget).toBe(locator);
    });

    it('lists the same paths the document map does, repeats collapsed', () => {
      expect([...new Set(listHeadingPaths(md).filter((p) => p !== ''))]).toEqual(headings);
    });
  });

  it('reads the issue repro by its map locator and by its bare leaf alike', () => {
    const md = '##\n\n### Request body\n\nbody text\n\n### Returns\n\nreturns text\n';
    const qualified = extractSection(note(md), { type: 'heading', target: '::Request body' });
    expect(qualified).toEqual({
      value: '### Request body\n\nbody text',
      sectionTarget: '::Request body',
    });
    expect(extractSection(note(md), { type: 'heading', target: 'Request body' })).toEqual(
      qualified,
    );
  });

  it.each([
    ['# Top\n##\n### Child\ntext', 'Top::', '##\n### Child\ntext'],
    ['#\n## Child A\na\n#\n## Child B\nb', '::Child B', '## Child B\nb'],
    ['# T\n## Closed ##\nclosed\n   ## Indented\nindented', 'T::Closed', '## Closed ##\nclosed'],
    [
      '# T\n## Closed ##\nclosed\n   ## Indented\nindented',
      'T::Indented',
      '   ## Indented\nindented',
    ],
    ['#\t\n## After\n### ###\n#### Deep\ny', '::After::', '### ###\n#### Deep\ny'],
    ['# A\n## B\nb\n# A\n## C\nc', 'A::C', '## C\nc'],
    ['# A\n## B\n### C\nbc\n## C\nac', 'A::C', '## C\nac'],
  ])('reads the heading a map locator names in %j (%s)', (md, locator, value) => {
    expect(extractSection(note(md), { type: 'heading', target: locator })).toEqual({
      value,
      sectionTarget: locator,
    });
  });

  it('falls back to the segment walk for a path that skips an untitled level', () => {
    const md = '# Top\n\n##\n\n### Child\n\ntext\n';
    const out = extractSection(note(md), { type: 'heading', target: 'Top::Child' });
    expect(out.value).toBe('### Child\n\ntext');
    expect(out.sectionTarget).toBe('Top::::Child');
  });

  it.each([
    ['a bare ##', '##'],
    ['trailing spaces', '##   '],
    ['a tab', '##\t'],
    ['a carriage return', '##\r'],
    ['a closing sequence', '## ##'],
    ['a lone closing hash', '## #'],
  ])('ends the section above at an untitled heading with %s', (_label, line) => {
    const md = ['## X', 'x body', line, '### Sub', 'sub body'].join('\n');
    expect(extractSection(note(md), { type: 'heading', target: 'X' }).value).toBe('## X\nx body');
  });

  it.each([
    ['### ###', 'T::'],
    ['#\t', ''],
    ['##\r', 'T::'],
    ['   ## Indented', 'T::Indented'],
    ['## Closed ##', 'T::Closed'],
    ['# foo#', 'foo#'],
    ['#hashtag', undefined],
    ['####### x', undefined],
    ['    # x', undefined],
  ])('scans %j as heading path %j', (line, path) => {
    const paths = listHeadingPaths(`# T\n${line}`);
    expect(paths).toEqual(path === undefined ? ['T'] : ['T', path]);
  });

  it('returns only its paragraph for a block reference directly under an untitled heading', () => {
    const md = ['##', 'paragraph ^b'].join('\n');
    expect(extractSection(note(md), { type: 'block', target: 'b' }).value).toBe('paragraph ^b');
  });

  it.each(['Root::::Child', 'Root::'])(
    'throws NotFound for %j, which names an untitled heading the note does not have',
    (target) => {
      const md = ['# Root', '## Child', 'child body'].join('\n');
      expect(() => extractSection(note(md), { type: 'heading', target })).toThrow(/not found/i);
    },
  );

  it('discloses every occurrence of a full path that repeats and reads the first', () => {
    const md = ['# Root', '## Dup', 'first', '## Dup', 'second'].join('\n');
    const out = extractSection(note(md), { type: 'heading', target: 'Root::Dup' });
    expect(out.value).toBe('## Dup\nfirst');
    expect(out.sectionTarget).toBe('Root::Dup');
    expect(out.candidates).toEqual(['Root::Dup', 'Root::Dup']);
  });
});

/**
 * A note and the document maps captured for it from the live Local REST API
 * 5.2.0 on Obsidian 1.13.7: `v1` is the markdown-patch format-1 `headings`
 * array, `v2` the format-2 heading tree flattened in document order with one
 * entry per heading — repeats and top-level untitled (`""`) entries kept.
 */
type CapturedMap = [name: string, md: string, v1: string[], v2: string[]];

/** Every map path is scanned as the plugin scans it, and reads back as itself. */
function expectMapParity(md: string, v1: string[], v2: string[]): void {
  const paths = listHeadingPaths(md);
  expect(paths).toEqual(v2);
  expect([...new Set(paths.filter((p) => p !== ''))]).toEqual(v1);
  for (const locator of v1) {
    expect(extractSection(note(md), { type: 'heading', target: locator }).sectionTarget).toBe(
      locator,
    );
  }
}

/** Shapes where a line scan and the plugin's parser already agree. Pinned so the token scan keeps them. */
describe('extractSection / shapes the plugin reads as a line scan does', () => {
  const MAPS: CapturedMap[] = [
    [
      'list-unindented',
      '# Root\n- item\n## After\nmore\n',
      ['Root', 'Root::After'],
      ['Root', 'Root::After'],
    ],
    [
      'list-deep',
      '# Root\n- a\n  - b\n    - c\n      ## Deep\n## Real\nx\n',
      ['Root', 'Root::Real'],
      ['Root', 'Root::Real'],
    ],
    ['fence-backtick', '# T\n```\n## Fenced\n```\n## Real\n', ['T', 'T::Real'], ['T', 'T::Real']],
    [
      'fence-tilde-long',
      '# T\n~~~~\n## A\n~~~\n## B\n~~~~\n## Real\n',
      ['T', 'T::Real'],
      ['T', 'T::Real'],
    ],
    ['fence-unclosed', '# T\n```\n## Never\n', ['T'], ['T']],
    ['fence-indented', '# T\n   ```\n## In\n   ```\n## Real\n', ['T', 'T::Real'], ['T', 'T::Real']],
    [
      'fence-in-list',
      '# T\n- item\n  ```\n  ## In\n  ```\n## Real\n',
      ['T', 'T::Real'],
      ['T', 'T::Real'],
    ],
    ['blockquote', '# T\n> ## Quoted\n> text\n\n## Real\n', ['T', 'T::Real'], ['T', 'T::Real']],
    ['indented-code-lazy', '# T\npara\n    ## lazy\n## Real\n', ['T', 'T::Real'], ['T', 'T::Real']],
    ['hr-vs-setext', '# T\npara\n\n---\n## X\nx\n', ['T', 'T::X'], ['T', 'T::X']],
    [
      'table-then-heading',
      '# T\n| a | b |\n| - | - |\n| 1 | 2 |\n## X\nx\n',
      ['T', 'T::X'],
      ['T', 'T::X'],
    ],
    ['table-valid', 'a|b\n-|-\n1|2\n# H\nh\n', ['H'], ['H']],
    [
      'inline-markup',
      '# T\n## **Bold** [l](x) `c`\nbody\n## Foo \\#\n',
      ['T', 'T::**Bold** [l](x) `c`', 'T::Foo \\#'],
      ['T', 'T::**Bold** [l](x) `c`', 'T::Foo \\#'],
    ],
    ['fm-close-suffix', '---\ntitle: a\n---x\n# H\nbody\n', ['H'], ['H']],
    ['fm-crlf', '---\r\ntitle: a\r\n---\r\n# H\r\n## S\r\ns\r\n', ['H', 'H::S'], ['H', 'H::S']],
    [
      'children-append',
      '# Top\ntop body\n\n## Child\nchild body\n\n\n# Next\nnext\n',
      ['Top', 'Top::Child', 'Next'],
      ['Top', 'Top::Child', 'Next'],
    ],
    ['empty', '', [], []],
    ['fm-only', '---\na: 1\n---\n', [], []],
  ];

  it.each(MAPS)('%s: scans the paths the document map lists', (_name, md, v1, v2) => {
    expectMapParity(md, v1, v2);
  });

  it('reads a section through its children up to the next heading at its level', () => {
    const md = '# Top\ntop body\n\n## Child\nchild body\n\n\n# Next\nnext\n';
    expect(extractSection(note(md), { type: 'heading', target: 'Top' }).value).toBe(
      '# Top\ntop body\n\n## Child\nchild body',
    );
  });

  it('keeps a whitespace-only last line and drops only the trailing newlines', () => {
    const md = '# A\nbody\n   \n\n# B\nb';
    expect(extractSection(note(md), { type: 'heading', target: 'A' }).value).toBe('# A\nbody\n   ');
  });

  it('reads a CRLF section below frontmatter byte for byte', () => {
    const md = '---\r\ntitle: a\r\n---\r\n# H\r\n## S\r\ns\r\n';
    expect(extractSection(note(md), { type: 'heading', target: 'H::S' })).toEqual({
      value: '## S\r\ns\r',
      sectionTarget: 'H::S',
    });
  });

  it('runs a section to the end of an unclosed fence', () => {
    const md = '# T\n```\n## Never\n';
    expect(extractSection(note(md), { type: 'heading', target: 'T' }).value).toBe(
      '# T\n```\n## Never',
    );
    expect(() => extractSection(note(md), { type: 'heading', target: 'Never' })).toThrow(
      /not found/i,
    );
  });

  it('throws NotFound for a heading target in a note with no headings', () => {
    for (const md of ['', '---\na: 1\n---\n', 'plain text\n']) {
      expect(() => extractSection(note(md), { type: 'heading', target: 'X' })).toThrow(
        /not found/i,
      );
    }
  });
});

/**
 * Shapes a line scan misreads: setext headings, `#` lines that continue a
 * list item or sit inside an HTML block, and CRLF or lone-CR notes carrying
 * either. The plugin reads headings as top-level `marked` heading tokens.
 */
describe('extractSection / headings the plugin parser reads', () => {
  const MAPS: CapturedMap[] = [
    [
      '#128 F4 with its setext heading',
      '#\tTab Title\n\n## Closed ##\n\n   ## Indented\n\nSetext\n======\n\n##   \n### After trailing-space empty\n\nx\n',
      [
        'Tab Title',
        'Tab Title::Closed',
        'Tab Title::Indented',
        'Setext',
        'Setext::',
        'Setext::::After trailing-space empty',
      ],
      [
        'Tab Title',
        'Tab Title::Closed',
        'Tab Title::Indented',
        'Setext',
        'Setext::',
        'Setext::::After trailing-space empty',
      ],
    ],
    [
      'repro-br',
      '# Root\n## Dup\nfirst\n\n<br>\n## Dup\nnot a heading\n',
      ['Root', 'Root::Dup'],
      ['Root', 'Root::Dup'],
    ],
    ['setext-h2', '# Root\nDup\n---\nbody\n', ['Root', 'Root::Dup'], ['Root', 'Root::Dup']],
    [
      'setext-h1',
      'Title\n=====\n\n## Child\nchild body\n',
      ['Title', 'Title::Child'],
      ['Title', 'Title::Child'],
    ],
    [
      'setext-multiline',
      '# Root\nLine one\nLine two\n---\nafter\n',
      ['Root', 'Root::Line one\nLine two'],
      ['Root', 'Root::Line one\nLine two'],
    ],
    [
      'setext-after-para',
      '# Root\n\npara\nDup\n---\nbody\n',
      ['Root', 'Root::para\nDup'],
      ['Root', 'Root::para\nDup'],
    ],
    [
      'setext-trailing-ws',
      '# Root\nDup  \n---   \nbody\n',
      ['Root', 'Root::Dup'],
      ['Root', 'Root::Dup'],
    ],
    [
      'setext-nested',
      'A\n===\nB\n---\n### C\nc\n',
      ['A', 'A::B', 'A::B::C'],
      ['A', 'A::B', 'A::B::C'],
    ],
    [
      'setext-repeat',
      '# Root\n## Dup\na\n\nDup\n---\n',
      ['Root', 'Root::Dup'],
      ['Root', 'Root::Dup', 'Root::Dup'],
    ],
    ['setext-dash-pairs', 't\n-\nu\n-\n', ['t', 'u'], ['t', 'u']],
    ['pipe-dash', 'a|b\n-\nbody\n', ['a|b'], ['a|b']],
    ['list-indented', '# Root\n- item\n  ## Nested\nmore\n', ['Root'], ['Root']],
    [
      'list-ordered-blank',
      '# Root\n1. item\n\n   ## Sub\n\n   text\n## Real\n',
      ['Root', 'Root::Real'],
      ['Root', 'Root::Real'],
    ],
    [
      'html-comment',
      '# Root\n## Dup\na\n\n<!--\n## Dup\n\nold\n-->\n## Next\nn\n',
      ['Root', 'Root::Dup', 'Root::Next'],
      ['Root', 'Root::Dup', 'Root::Next'],
    ],
    [
      'html-details',
      '# Root\n<details>\n## Inside\n</details>\n\n## After\nafter\n',
      ['Root', 'Root::After'],
      ['Root', 'Root::After'],
    ],
    [
      'html-pre',
      '# Root\n<pre>\n## Inside\n\n## Still\n</pre>\n## After\nx\n',
      ['Root', 'Root::After'],
      ['Root', 'Root::After'],
    ],
    [
      'html-div-blank',
      '# Root\n<div>\n## In div\n\n## Out\nx\n',
      ['Root', 'Root::Out'],
      ['Root', 'Root::Out'],
    ],
    [
      'crlf-repro',
      '# Root\r\n## Dup\r\nfirst\r\n\r\n<br>\r\n## Dup\r\nnot a heading\r\n',
      ['Root', 'Root::Dup'],
      ['Root', 'Root::Dup'],
    ],
    [
      'crlf-setext',
      '# Root\r\nDup\r\n---\r\nbody\r\n\r\n## Next\r\nnext\r\n',
      ['Root', 'Root::Dup', 'Root::Next'],
      ['Root', 'Root::Dup', 'Root::Next'],
    ],
    [
      'crlf-many',
      '# A\r\n\r\ntext\r\n\r\n## B\r\nb\r\n\r\n<!--\r\n## Hidden\r\n-->\r\n\r\n## C\r\nc\r\n# D\r\n',
      ['A', 'A::B', 'A::C', 'D'],
      ['A', 'A::B', 'A::C', 'D'],
    ],
    [
      'html-then-atx-crlf',
      '# R\r\n<details>\r\n## In\r\n</details>\r\n\r\n## Out\r\no\r\n',
      ['R', 'R::Out'],
      ['R', 'R::Out'],
    ],
    [
      'fm-setext',
      '---\ntitle: x\n---\nTop\n===\n## Child\nc\n',
      ['Top', 'Top::Child'],
      ['Top', 'Top::Child'],
    ],
    ['lone-cr', '# A\r## B\rtext\r', ['A', 'A::B'], ['A', 'A::B']],
    /**
     * `---x` closes no frontmatter block for the plugin, so the `# Comment`
     * line after the opening `---` is a heading.
     */
    ['fm-close-suffix-heading', '---\n# Comment\n---x\n# H\n', ['Comment', 'H'], ['Comment', 'H']],
  ];

  it.each(MAPS)('%s: scans the paths the document map lists', (_name, md, v1, v2) => {
    expectMapParity(md, v1, v2);
  });

  it('reads the issue repro through the line the map does not count, with no candidates', () => {
    const md = '# Root\n## Dup\nfirst\n\n<br>\n## Dup\nnot a heading';
    expect(extractSection(note(md), { type: 'heading', target: 'Root::Dup' })).toEqual({
      value: '## Dup\nfirst\n\n<br>\n## Dup\nnot a heading',
      sectionTarget: 'Root::Dup',
    });
  });

  it('reads a setext heading as its text line, underline, and body', () => {
    const md = '# Root\nDup\n---\nbody';
    expect(extractSection(note(md), { type: 'heading', target: 'Root::Dup' })).toEqual({
      value: 'Dup\n---\nbody',
      sectionTarget: 'Root::Dup',
    });
  });

  it('keeps every carriage return of a CRLF setext section', () => {
    const md = '# Root\r\nDup\r\n---\r\nbody';
    expect(extractSection(note(md), { type: 'heading', target: 'Dup' })).toEqual({
      value: 'Dup\r\n---\r\nbody',
      sectionTarget: 'Root::Dup',
    });
  });

  it('reads a level-1 setext section through its ATX child', () => {
    const md = 'Title\n=====\n\n## Child\nchild body\n';
    expect(extractSection(note(md), { type: 'heading', target: 'Title' }).value).toBe(
      'Title\n=====\n\n## Child\nchild body',
    );
  });

  it('walks a path through two setext levels to an ATX heading', () => {
    const md = 'A\n===\nB\n---\n### C\nc\n';
    expect(extractSection(note(md), { type: 'heading', target: 'A::B::C' })).toEqual({
      value: '### C\nc',
      sectionTarget: 'A::B::C',
    });
    expect(extractSection(note(md), { type: 'heading', target: 'C' }).sectionTarget).toBe(
      'A::B::C',
    );
    expect(extractSection(note(md), { type: 'heading', target: 'A::B' }).value).toBe(
      'B\n---\n### C\nc',
    );
  });

  it.each(['Root::Nested', 'Nested'])(
    'throws NotFound for %j, a heading line that continues a list item',
    (target) => {
      const md = '# Root\n- item\n  ## Nested\nmore';
      expect(() => extractSection(note(md), { type: 'heading', target })).toThrow(/not found/i);
      expect(extractSection(note(md), { type: 'heading', target: 'Root' }).value).toBe(md);
    },
  );

  it.each([
    [
      'an HTML comment',
      '# Root\n## Dup\na\n\n<!--\n## Dup\n\nold\n-->\n## Next\nn',
      '## Dup\na\n\n<!--\n## Dup\n\nold\n-->',
    ],
    [
      'a details block',
      '# Root\n## Dup\na\n<details>\n## Dup\n</details>\n\n## Next\nn',
      '## Dup\na\n<details>\n## Dup\n</details>',
    ],
    [
      'a pre block',
      '# Root\n## Dup\na\n<pre>\n## Dup\n\n## Dup\n</pre>\n## Next\nn',
      '## Dup\na\n<pre>\n## Dup\n\n## Dup\n</pre>',
    ],
  ])(
    'reads a section through %s whose heading lines the map does not count',
    (_label, md, value) => {
      expect(extractSection(note(md), { type: 'heading', target: 'Root::Dup' })).toEqual({
        value,
        sectionTarget: 'Root::Dup',
      });
    },
  );

  it('discloses a path that repeats through a setext heading and reads the first', () => {
    const md = '# Root\n## Dup\na\n\nDup\n---\n';
    expect(extractSection(note(md), { type: 'heading', target: 'Root::Dup' })).toEqual({
      value: '## Dup\na',
      sectionTarget: 'Root::Dup',
      candidates: ['Root::Dup', 'Root::Dup'],
    });
  });

  it('stops a block walk-back at a setext underline', () => {
    const md = 'Title\n---\nparagraph ^b';
    expect(extractSection(note(md), { type: 'block', target: 'b' }).value).toBe('paragraph ^b');
  });
});

/**
 * Lines that are not ATX headings under CommonMark or the plugin's parser,
 * and CRLF bodies. Pinned so a wider heading scan cannot start matching them.
 */
describe('extractSection / heading lines the scan leaves alone', () => {
  it.each([
    ['a hashtag with no space', '#hashtag line'],
    ['seven hashes', '####### seven'],
    ['a four-space-indented line (indented code)', '    # indented code'],
  ])('does not end a section at %s', (_label, line) => {
    const md = ['# Top', line, 'top body', '# Next', 'next body'].join('\n');
    const { value } = extractSection(note(md), { type: 'heading', target: 'Top' });
    expect(value).toBe(['# Top', line, 'top body'].join('\n'));
  });

  it('keeps a trailing hash that has no space before it as heading text', () => {
    const md = ['# foo#', 'body'].join('\n');
    const out = extractSection(note(md), { type: 'heading', target: 'foo#' });
    expect(out.value).toBe(['# foo#', 'body'].join('\n'));
    expect(out.sectionTarget).toBe('foo#');
  });

  it('resolves nested paths in a CRLF body, keeping the carriage returns in the value', () => {
    const md = '# Root\r\n## Child\r\nbody\r\n# Other\r\n';
    const qualified = extractSection(note(md), { type: 'heading', target: 'Root::Child' });
    expect(qualified.value).toBe('## Child\r\nbody\r');
    expect(qualified.sectionTarget).toBe('Root::Child');
    const leaf = extractSection(note(md), { type: 'heading', target: 'Child' });
    expect(leaf.sectionTarget).toBe('Root::Child');
    expect(leaf.candidates).toBeUndefined();
  });

  it('stops a block walk-back at a titled heading line', () => {
    const md = ['## Title', 'paragraph ^b'].join('\n');
    expect(extractSection(note(md), { type: 'block', target: 'b' }).value).toBe('paragraph ^b');
  });
});

describe('extractSection / block', () => {
  it('returns the line that owns a block reference', () => {
    const md = ['Some intro.', '', 'A claim worth citing. ^abc-123', '', '# Other'].join('\n');
    const { value } = extractSection(note(md), { type: 'block', target: 'abc-123' });
    expect(value).toBe('A claim worth citing. ^abc-123');
  });

  it('walks back through the paragraph that ends in the reference', () => {
    const md = ['Line 1', 'Line 2', 'Line 3 ^xyz', '', 'Next paragraph.'].join('\n');
    const { value } = extractSection(note(md), { type: 'block', target: 'xyz' });
    expect(value).toBe(['Line 1', 'Line 2', 'Line 3 ^xyz'].join('\n'));
  });

  it('throws NotFound when the block reference is missing', () => {
    expect(() =>
      extractSection(note('Some text without a block ref.'), {
        type: 'block',
        target: 'missing',
      }),
    ).toThrow(/not found/i);
  });

  it('does not pull frontmatter into the block when no blank line follows the closing fence', () => {
    const md = ['---', 'title: Foo', '---', 'A paragraph ^abc'].join('\n');
    const { value } = extractSection(note(md), { type: 'block', target: 'abc' });
    expect(value).toBe('A paragraph ^abc');
  });

  it('matches block IDs containing regex special characters literally', () => {
    // Read as a pattern, `a.b+c` would match the earlier `^aXbbc` first.
    const md = 'decoy ^aXbbc\n\nparagraph ^a.b+c';
    const { value } = extractSection(note(md), { type: 'block', target: 'a.b+c' });
    expect(value).toBe('paragraph ^a.b+c');
  });

  it('extracts the preceding table through an isolated ^id (1 or 2 blank lines)', () => {
    const oneBlank = ['| A | B |', '| - | - |', '| 1 | 2 |', '', '^my-table', '', 'After.'].join(
      '\n',
    );
    expect(extractSection(note(oneBlank), { type: 'block', target: 'my-table' }).value).toBe(
      ['| A | B |', '| - | - |', '| 1 | 2 |', '', '^my-table'].join('\n'),
    );

    const twoBlanks = ['| A | B |', '| - | - |', '| 1 | 2 |', '', '', '^my-table'].join('\n');
    expect(extractSection(note(twoBlanks), { type: 'block', target: 'my-table' }).value).toBe(
      twoBlanks,
    );
  });

  it('extracts backtick and tilde fences with internal blank lines for an isolated ^id', () => {
    const backtick = [
      'Intro.',
      '',
      '```ts',
      'const a = 1;',
      '',
      'const b = 2;',
      '```',
      '',
      '^my-code',
    ].join('\n');
    expect(extractSection(note(backtick), { type: 'block', target: 'my-code' }).value).toBe(
      ['```ts', 'const a = 1;', '', 'const b = 2;', '```', '', '^my-code'].join('\n'),
    );

    const tilde = ['~~~python', 'x = 1', '', 'y = 2', '~~~', '', '^my-tilde'].join('\n');
    expect(extractSection(note(tilde), { type: 'block', target: 'my-tilde' }).value).toBe(tilde);
  });

  it('extracts a blockquote/callout containing `>` blank lines for an isolated ^id', () => {
    const md = [
      'Before.',
      '',
      '> [!note] Callout',
      '> line one',
      '>',
      '> line two',
      '',
      '^my-callout',
    ].join('\n');
    expect(extractSection(note(md), { type: 'block', target: 'my-callout' }).value).toBe(
      ['> [!note] Callout', '> line one', '>', '> line two', '', '^my-callout'].join('\n'),
    );
  });

  it('extracts tight and loose lists and multi-line paragraphs for an isolated ^id', () => {
    const tight = ['Before.', '', '- one', '- two', '', '^tight-list'].join('\n');
    expect(extractSection(note(tight), { type: 'block', target: 'tight-list' }).value).toBe(
      ['- one', '- two', '', '^tight-list'].join('\n'),
    );

    const loose = ['Before.', '', '- one', '', '- two', '', '^loose-list'].join('\n');
    expect(extractSection(note(loose), { type: 'block', target: 'loose-list' }).value).toBe(
      ['- one', '', '- two', '', '^loose-list'].join('\n'),
    );

    const para = ['First.', '', 'Second line 1', 'Second line 2', '', '^my-para'].join('\n');
    expect(extractSection(note(para), { type: 'block', target: 'my-para' }).value).toBe(
      ['Second line 1', 'Second line 2', '', '^my-para'].join('\n'),
    );
  });

  it('preserves CRLF bytes when extracting a block through an isolated ^id', () => {
    const md = '| A | B |\r\n| - | - |\r\n| 1 | 2 |\r\n\r\n^my-crlf\r\n\r\nAfter\r\n';
    expect(extractSection(note(md), { type: 'block', target: 'my-crlf' }).value).toBe(
      '| A | B |\r\n| - | - |\r\n| 1 | 2 |\r\n\r\n^my-crlf\r',
    );
  });

  it('finds a block between an empty frontmatter block and a later --- line', () => {
    expect(
      extractSection(note('---\n---\nFirst ^one\n\n---\nLast ^two\n'), {
        type: 'block',
        target: 'one',
      }).value,
    ).toBe('First ^one');
  });

  it('returns only the marker line for an isolated ^id at start of file, after frontmatter, or after a heading', () => {
    expect(
      extractSection(note('^start-only\n\nBody'), { type: 'block', target: 'start-only' }).value,
    ).toBe('^start-only');
    expect(
      extractSection(note('---\ntitle: X\n---\n\n^after-fm-blank'), {
        type: 'block',
        target: 'after-fm-blank',
      }).value,
    ).toBe('^after-fm-blank');
    expect(
      extractSection(note('---\ntitle: X\n---\n^after-fm-tight'), {
        type: 'block',
        target: 'after-fm-tight',
      }).value,
    ).toBe('^after-fm-tight');
    expect(
      extractSection(note('---\ntitle: X\n---x\n\n^after-fm-trailing'), {
        type: 'block',
        target: 'after-fm-trailing',
      }).value,
    ).toBe('title: X\n---x\n\n^after-fm-trailing');
    expect(
      extractSection(note('# ATX Heading\n\n^after-atx'), {
        type: 'block',
        target: 'after-atx',
      }).value,
    ).toBe('^after-atx');
    expect(
      extractSection(note('Setext Heading\n===\n\n^after-setext'), {
        type: 'block',
        target: 'after-setext',
      }).value,
    ).toBe('^after-setext');
  });

  it('does not swallow a following non-blank line after an isolated ^id', () => {
    const md = ['| A |', '| - |', '| 1 |', '', '^my-tbl', 'Following line'].join('\n');
    expect(extractSection(note(md), { type: 'block', target: 'my-tbl' }).value).toBe(
      ['| A |', '| - |', '| 1 |', '', '^my-tbl'].join('\n'),
    );
  });

  it('checks isolation on the matched line, so an earlier inline ^id beats a later isolated duplicate', () => {
    const md = ['Earlier paragraph ^dup', '', '| A |', '| - |', '| 1 |', '', '^dup'].join('\n');
    expect(extractSection(note(md), { type: 'block', target: 'dup' }).value).toBe(
      'Earlier paragraph ^dup',
    );
  });
});

describe('extractSection / fenced code blocks', () => {
  it('does not match a # heading inside a fenced code block', () => {
    const md = [
      '# Real',
      'body',
      '',
      '```markdown',
      '# Fake',
      'fake body',
      '```',
      '',
      '# Other',
    ].join('\n');
    expect(() => extractSection(note(md), { type: 'heading', target: 'Fake' })).toThrow(
      /not found/i,
    );
  });

  it('does not stop slicing at a # heading inside a fenced code block', () => {
    const md = [
      '# Real',
      'before fence',
      '',
      '```markdown',
      '# Fake',
      '```',
      'after fence',
      '',
      '# Other',
    ].join('\n');
    const { value } = extractSection(note(md), { type: 'heading', target: 'Real' });
    expect(value).toBe(
      ['# Real', 'before fence', '', '```markdown', '# Fake', '```', 'after fence'].join('\n'),
    );
  });

  it('respects tilde-fenced code blocks too', () => {
    const md = ['# Real', 'body', '', '~~~markdown', '# Fake', '~~~'].join('\n');
    expect(() => extractSection(note(md), { type: 'heading', target: 'Fake' })).toThrow(
      /not found/i,
    );
  });

  it('does not match a ^blockId inside a fenced code block', () => {
    const md = ['real paragraph ^abc', '', '```markdown', 'fake paragraph ^xyz', '```'].join('\n');
    expect(() => extractSection(note(md), { type: 'block', target: 'xyz' })).toThrow(/not found/i);
    expect(extractSection(note(md), { type: 'block', target: 'abc' }).value).toBe(
      'real paragraph ^abc',
    );
  });
});

describe('extractSection / frontmatter boundary', () => {
  it('does not match a YAML comment line as a heading', () => {
    const md = [
      '---',
      '# this is a yaml comment',
      'title: Foo',
      '---',
      '',
      '# Real Heading',
      'body',
    ].join('\n');
    const { value } = extractSection(note(md), { type: 'heading', target: 'Real Heading' });
    expect(value).toBe(['# Real Heading', 'body'].join('\n'));
  });

  /**
   * Trailing whitespace after the opening `---` is a YAML syntax error in
   * Obsidian: no properties are parsed and the whole file is body. Reading it
   * as a fence hid every heading and block above the second `---`.
   */
  it('scans from the first line when the opening fence carries trailing whitespace', () => {
    const md = '--- \n# Real Heading\n\nBody text.\n---\n';
    const { value } = extractSection(note(md), { type: 'heading', target: 'Real Heading' });
    expect(value).toBe('# Real Heading\n\nBody text.\n---');
  });

  it('scans from the first line for a CRLF trailing-whitespace fence too', () => {
    const md = '--- \r\n# Real Heading\r\n\r\nBody text.\r\n---\r\n';
    const { value } = extractSection(note(md), { type: 'heading', target: 'Real Heading' });
    expect(value).toBe('# Real Heading\r\n\r\nBody text.\r\n---\r');
  });

  it('finds a block reference below a trailing-whitespace opening fence', () => {
    const md = '--- \n\nA claim worth citing. ^abc\n---\n';
    const { value } = extractSection(note(md), { type: 'block', target: 'abc' });
    expect(value).toBe('A claim worth citing. ^abc');
  });

  it('skips an empty properties block when scanning for a heading', () => {
    const md = '---\n---\n# Heading\nbody ^blk';
    expect(extractSection(note(md), { type: 'heading', target: 'Heading' }).value).toBe(
      '# Heading\nbody ^blk',
    );
    expect(extractSection(note(md), { type: 'block', target: 'blk' }).value).toBe('body ^blk');
  });

  it('leaves a YAML comment unreachable when the block runs to end of file', () => {
    const md = '---\n# Foo\ntitle: a\n---';
    expect(() => extractSection(note(md), { type: 'heading', target: 'Foo' })).toThrow(
      /not found/i,
    );
  });
});

describe('extractSection / frontmatter', () => {
  it('returns the JSON-typed frontmatter value', () => {
    const { value } = extractSection(note('body', { author: 'casey', priority: 3 }), {
      type: 'frontmatter',
      target: 'priority',
    });
    expect(value).toBe(3);
  });

  it('throws NotFound when the frontmatter key is absent', () => {
    expect(() =>
      extractSection(note('body', { author: 'casey' }), {
        type: 'frontmatter',
        target: 'priority',
      }),
    ).toThrow(/not found/i);
  });

  it('returns array values', () => {
    const { value } = extractSection(note('body', { tags: ['a', 'b'] }), {
      type: 'frontmatter',
      target: 'tags',
    });
    expect(value).toEqual(['a', 'b']);
  });

  it('returns nested object values', () => {
    const { value } = extractSection(note('body', { meta: { author: 'casey' } }), {
      type: 'frontmatter',
      target: 'meta',
    });
    expect(value).toEqual({ author: 'casey' });
  });

  it('returns boolean values', () => {
    const { value } = extractSection(note('body', { archived: false }), {
      type: 'frontmatter',
      target: 'archived',
    });
    expect(value).toBe(false);
  });

  it('returns null values', () => {
    const { value } = extractSection(note('body', { reviewer: null }), {
      type: 'frontmatter',
      target: 'reviewer',
    });
    expect(value).toBe(null);
  });

  it.each(['toString', 'constructor', 'valueOf', 'hasOwnProperty', '__proto__'])(
    'throws NotFound for absent Object.prototype property %s',
    (key) => {
      expect(() =>
        extractSection(note('body', { title: 'Hello' }), {
          type: 'frontmatter',
          target: key,
        }),
      ).toThrow(/not found/i);
    },
  );

  it('reads own frontmatter keys literally named toString and __proto__', () => {
    const fm = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(fm, 'toString', {
      value: 'custom-to-string',
      enumerable: true,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(fm, '__proto__', {
      value: 'custom-proto',
      enumerable: true,
      configurable: true,
      writable: true,
    });

    expect(
      extractSection(note('body', fm), { type: 'frontmatter', target: 'toString' }).value,
    ).toBe('custom-to-string');
    expect(
      extractSection(note('body', fm), { type: 'frontmatter', target: '__proto__' }).value,
    ).toBe('custom-proto');

    const plain: Record<string, unknown> = {};
    Object.defineProperty(plain, '__proto__', {
      value: { nested: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(plain, 'toString', {
      value: 42,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expect(
      extractSection(note('body', plain), { type: 'frontmatter', target: '__proto__' }).value,
    ).toEqual({ nested: true });
    expect(
      extractSection(note('body', plain), { type: 'frontmatter', target: 'toString' }).value,
    ).toBe(42);
  });
});

/**
 * markdown-patch 2.0's heading paths, computed from stock `marked` the way
 * the plugin computes them: its frontmatter strip (`preProcess`), then the
 * top-level heading tokens (`findHeadings`), joined into `::` paths.
 */
function pluginPaths(md: string): string[] {
  const frontmatter =
    /^---(?:\r\n|\r|\n)(?:---(?:\r\n|\r|\n|$)|([\s\S]*?)(?:\r\n|\r|\n)---(?:\r\n|\r|\n|$))/.exec(
      md,
    );
  const stack: Array<{ level: number; path: string }> = [];
  const paths: string[] = [];
  for (const token of new Lexer().lex(md.slice(frontmatter?.[0].length ?? 0))) {
    if (token.type !== 'heading') continue;
    const { depth, text } = token as Tokens.Heading;
    while ((stack.at(-1)?.level ?? 0) >= depth) stack.pop();
    const parent = stack.at(-1);
    const path = parent ? `${parent.path}::${text.trim()}` : text.trim();
    stack.push({ level: depth, path });
    paths.push(path);
  }
  return paths;
}

describe('listHeadingPaths / the plugin parser', () => {
  it.each([
    ['a table', 'a|b\n-|-\n1|2\n# H\n'],
    ['an aligned table', '| a |\n|:-:|\n| 1 |\n## H\nh\n'],
    ['a table with too few delimiter cells', '| a | b |\n| - |\nx\n## H\n'],
    ['a pipe line over one dash', 'a|b\n-\nc|d\n--\n'],
    ['an escaped pipe', 'a\\|b|c\n-|-\n## H\n'],
    ['a table interrupting a paragraph', 'para\n| a | b |\n| - | - |\n## H\n'],
    ['a table under a heading line', '# T\n|a|\n|-|\n## H\n'],
    ['repeated one-dash setext headings', 't\n-\n'.repeat(50)],
    ['repeated mismatched tables', '| a | b |\n| - |\n'.repeat(50)],
    ['repeated pipe lines over one dash', 'a|b\n-\n'.repeat(50)],
    ['a table ending a paragraph at the end of the note', 'para\n| a | b |\n| - | - |'],
    ['a nested blockquote run ending the note', `${'>'.repeat(30)} x\n${'> ## q\n'.repeat(5)}`],
    [
      'a nested blockquote run meeting an empty line',
      `${'>'.repeat(30)} x\n> y\n\nAfter\n===\n## H\n`,
    ],
    ['a blockquote with lazy lines', `${'>'.repeat(5)} x\nlazy\nText\n===\n\n## H\n`],
    ['a blockquote whose code block stops a lazy line', '>     code\nText\n===\n'],
    ['a blockquote run over a tab-only line', '> a\n\t\nText\n---\n'],
    [
      'setext, lists, HTML, and fences together',
      '# R\nA\n===\n- x\n  ## no\n<div>\n## no\n</div>\n\n```\n## no\n```\nB\n-\n',
    ],
  ])('lists the paths stock marked yields for %s', (_label, md) => {
    expect(listHeadingPaths(md)).toEqual(pluginPaths(md));
  });
});

/** `unit` repeated to exactly `size` characters. */
const fill = (unit: string, size: number) =>
  unit.repeat(Math.ceil(size / unit.length)).slice(0, size);

/**
 * Nesting stock `marked` lexes one call deeper per level, each shape as one
 * long line ending in a break and with breaks throughout: list markers on one
 * line, alone and over lazy lines every nested item runs on to; markers in a
 * lazily continued blockquote; a `>` run over a lazy line; and quoted lines
 * alternating with lazy ones, each pair continuing the quote one level deeper.
 * Duplicate definitions between headings exercise the offsets' accounting for
 * each definition `marked` drops. The third element is where a shape's span
 * starts when the default one would cross the size at which Bun's regex engine
 * slows on it (~13× from 20k to 40k characters of alternating quotes, ~15× from
 * 160k to 320k on one line of markers), so the span stays inside one tier.
 */
const NESTING_SHAPES: Array<[string, (size: number) => string, number?]> = [
  ['`* ` markers on one line', (n) => `${'* '.repeat(n / 2)}x\n`, 2_500],
  ['`* ` markers over lazy lines', (n) => `${'* '.repeat(n / 4)}x\n${'y\n'.repeat(n / 4)}`],
  ['`- ` markers on one line', (n) => `${'- '.repeat(n / 2)}x\n`, 2_500],
  ['`+ ` markers on one line', (n) => `${'+ '.repeat(n / 2)}x\n`],
  ['`1. ` markers on one line', (n) => `${'1. '.repeat(n / 3)}x\n`],
  ['`1. ` markers over lazy lines', (n) => `${'1. '.repeat(n / 6)}x\n${'y\n'.repeat(n / 4)}`],
  ['mixed markers on one line', (n) => `${'- * + 1. '.repeat(n / 9)}x\n`],
  ['markers in a blockquote over a lazy line', (n) => `> ${'* '.repeat(n / 2)}x\nlazy\n`, 2_500],
  [
    'markers in a blockquote over lazy lines',
    (n) => `> ${'* '.repeat(n / 4)}x\n${'lazy\n'.repeat(n / 10)}`,
  ],
  ['a `>` run over a lazy line', (n) => `${'> '.repeat(n / 2)}x\nlazy\n`],
  ['quoted lines alternating with lazy ones', (n) => fill('> > x\nlazy\n', n), 300],
  ['duplicate definitions between headings', (n) => fill('[r]: /a\n# h\n', n)],
];

/**
 * The scan is linear in note length: each shape — including ones built to
 * stress the lexer — scans inside the CPU budget at every size of its span and
 * grows well short of quadratically across it.
 */
describe('listHeadingPaths / cost', () => {
  it.each<[string, (size: number) => string, number?]>([
    ['ATX headings', (n) => fill('## h\n', n)],
    ['untitled headings', (n) => fill('#\n', n)],
    [
      'headings over prose',
      (n) => fill('# H\n\nSome *text* with **bold**, `code`, and [a link](x).\n\n', n),
    ],
    ['setext headings with a one-dash underline', (n) => fill('t\n-\n', n)],
    ['pipe lines over one dash', (n) => fill('a|b\n-\n', n)],
    ['pipe lines over a delimiter with too few cells', (n) => fill('| a | b |\n| - |\n', n)],
    ['a blockquote nested a thousand deep', (n) => `${'>'.repeat(1_000)} x\n${fill('> x\n', n)}`],
    ['setext headings with a three-dash underline', (n) => fill('t\n---\n', n)],
    ['heading lines in list items', (n) => fill('- item\n  ## Nested\n', n)],
    [
      'a deeply nested list',
      (n) => {
        let md = '';
        for (let depth = 0; md.length < n; depth++) md += `${'  '.repeat(depth % 40)}- x\n`;
        return md;
      },
    ],
    ['one long HTML block', (n) => `<div>\n${fill('## not a heading\n', n)}</div>\n`],
    ['an unclosed HTML comment', (n) => `<!--\n${fill('## not a heading\n', n)}`],
    ['HTML lines between headings', (n) => fill('<br>\n## x\n\n', n)],
    ['an unclosed fence', (n) => `\`\`\`\n${fill('## not a heading\n', n)}`],
    ['one long table', (n) => `| a |\n| - |\n${fill('| x |\n', n)}`],
    ['CRLF headings', (n) => fill('## h\r\ntext\r\n\r\n', n)],
    ...NESTING_SHAPES,
  ])(
    'scans %s in linear time, inside the budget',
    async (_label, build, from) => {
      await expectLinearCost(build, (md) => listHeadingPaths(md), from);
    },
    0,
  );
});

/**
 * A heading section is read with its trailing line feeds dropped, exactly as
 * `/\n+$/` drops them: a CR, a line separator, or any other whitespace ends the
 * run, and nothing inside the section changes.
 */
describe('extractSection / heading section end', () => {
  it.each([
    ['a heading that ends the note', '# H', '# H'],
    ['one trailing line feed', '# H\n', '# H'],
    ['a run of trailing line feeds', '# H\nx\n\n\n', '# H\nx'],
    ['CRLF blank lines, whose last CR stays', '# H\r\n\r\n', '# H\r\n\r'],
    ['mixed CRLF and LF breaks', '# H\r\nx\r\n\n\r\n', '# H\r\nx\r\n\n\r'],
    ['blank lines before the next sibling', '# H\nx\n\n\n# G\n', '# H\nx'],
    ['blank lines before a shallower heading', '## H\n\n### s\n\n\n# G', '## H\n\n### s'],
    ['a whitespace-only last line', '# H\nx\n \t\n', '# H\nx\n \t'],
    ['a trailing no-break space', '# H\nx\u{a0}\n', '# H\nx\u{a0}'],
    ['a trailing line separator', '# H\nx\u{2028}\n\n', '# H\nx\u{2028}'],
    ['a trailing byte order mark', '# H\nx\n\u{feff}', '# H\nx\n\u{feff}'],
    ['a trailing non-BMP character', '# H\n\u{1F600}\n\n', '# H\n\u{1F600}'],
  ])('drops the trailing line feeds of %s', (_label, md, expected) => {
    expect(extractSection(note(md), { type: 'heading', target: 'H' }).value).toBe(expected);
  });

  /**
   * The section read runs over caller-sized notes, so it is timed over a 64×
   * span on a heading's body: a run of blank lines that does not end the note,
   * from 5k to 320k characters, and one long line ending in a break. Bun's
   * regex engine lexes that line ~10× slower from about 12k characters on, so
   * its span runs from 150 to 9,600, inside one tier.
   */
  it.each<[string, (size: number) => string, number?]>([
    ['one long line ending in a break', (n) => `# H\na${' '.repeat(n)}b\n`, 150],
    ['a run of blank lines', (n) => `# H\n${'\n'.repeat(n)}x\n`],
  ])('reads a section over %s in linear time', async (_label, build, from) => {
    await expectLinearCost(
      build,
      (md) => {
        const { value } = extractSection(note(md), { type: 'heading', target: 'H' });
        expect(value).toBe(md.slice(0, -1));
      },
      from,
    );
  });
});

/**
 * markdown-patch 2.0's direct-body blocks of the section at `path`, computed
 * from stock `marked` the way the plugin computes `bodyChildren`: the
 * frontmatter-stripped body lexed whole, and every top-level token between
 * the section's heading and the next heading of any level, `space` excepted.
 */
function pluginBody(md: string, path: string): { blocks: string[]; subsections: boolean } {
  const frontmatter =
    /^---(?:\r\n|\r|\n)(?:---(?:\r\n|\r|\n|$)|([\s\S]*?)(?:\r\n|\r|\n)---(?:\r\n|\r|\n|$))/.exec(
      md,
    );
  const tokens = new Lexer().lex(md.slice(frontmatter?.[0].length ?? 0));
  const stack: Array<{ level: number; path: string }> = [];
  let level = 0;
  let inSection = false;
  const blocks: string[] = [];
  for (const token of tokens) {
    if (token.type === 'heading') {
      const { depth, text } = token as Tokens.Heading;
      if (inSection) return { blocks, subsections: depth > level };
      while ((stack.at(-1)?.level ?? 0) >= depth) stack.pop();
      const parent = stack.at(-1);
      const own = parent ? `${parent.path}::${text.trim()}` : text.trim();
      stack.push({ level: depth, path: own });
      if (own === path) {
        inSection = true;
        level = depth;
      }
    } else if (inSection && token.type !== 'space') {
      blocks.push(token.type);
    }
  }
  return { blocks, subsections: false };
}

describe('sectionBody', () => {
  it('lists the top-level blocks of the section’s own body, in order', () => {
    const md = '# T\n## A\nIntro.\n\n- one\n- two\n\n| a |\n| - |\n\n```\nx\n```\n## B\n';
    expect(sectionBody(md, 'T::A')).toEqual({
      blocks: ['paragraph', 'list', 'table', 'code'],
      subsections: false,
      content: 'Intro.\n\n- one\n- two\n\n| a |\n| - |\n\n```\nx\n```\n',
    });
  });

  it('stops the body at the first sub-heading and keeps the subsections in `content`', () => {
    const md = '# T\n## A\n- one\n### Sub\ntext\n#### Deeper\n- two\n## B\nafter\n';
    expect(sectionBody(md, 'T::A')).toEqual({
      blocks: ['list'],
      subsections: true,
      content: '- one\n### Sub\ntext\n#### Deeper\n- two\n',
    });
  });

  it('reads a nested list as one list, and a list item’s indented lines as part of it', () => {
    expect(sectionBody('# A\n- one\n  - nested\n\n\n    more\n', 'A')?.blocks).toEqual(['list']);
  });

  it('reads an empty section as no blocks', () => {
    expect(sectionBody('# T\n## A\n\n\n## B\n', 'T::A')).toEqual({
      blocks: [],
      subsections: false,
      content: '\n\n',
    });
  });

  it('keeps a CRLF note’s own bytes in `content`', () => {
    expect(sectionBody('# A\r\n- one\r\n- two\r\n# B\r\n', 'A')).toEqual({
      blocks: ['list'],
      subsections: false,
      content: '- one\r\n- two\r\n',
    });
  });

  it('skips frontmatter and resolves a setext heading and an untitled parent', () => {
    const md = '---\na: 1\n---\n#\nSetext\n------\n- one\n';
    expect(sectionBody(md, '::Setext')?.blocks).toEqual(['list']);
  });

  it('returns `undefined` for a path the note does not have', () => {
    expect(sectionBody('# T\n## A\n- one\n', 'T::Nope')).toBeUndefined();
    expect(sectionBody('# T\n## A\n- one\n', 'A')).toBeUndefined();
  });

  it.each([
    ['a list', '# T\n## A\n- one\n- two\n'],
    ['a list, then a paragraph', '# T\n## A\n- one\n\ntext\n'],
    ['a lazy paragraph line', '# T\n## A\n- one\nlazy\n'],
    ['a list and its isolated block id', '# T\n## A\n- one\n\n^id\n'],
    ['a blockquote list', '# T\n## A\n> - one\n'],
    ['an HTML block', '# T\n## A\n<div>\n- one\n</div>\n'],
    ['a thematic break', '# T\n## A\n- one\n\n---\n'],
    ['a table interrupting a paragraph', '# T\n## A\npara\n| a | b |\n| - | - |\n'],
    ['a list with a heading line inside an item', '# T\n## A\n- one\n  ## no\n'],
    ['a sub-heading', '# T\n## A\n- one\n### S\n- two\n'],
    ['a sibling heading', '# T\n## A\n- one\n## B\n- two\n'],
    ['a setext underline over a list', '# T\n## A\n- one\n---\n'],
    ['a fence holding a heading line', '# T\n## A\n```\n## no\n```\n- one\n'],
    ['a nested blockquote run', `# T\n## A\n${'>'.repeat(30)} x\n> y\n\n- one\n`],
    ['CRLF line endings', '# T\r\n## A\r\n- one\r\n\r\ntext\r\n'],
  ])('reads the blocks stock marked yields for %s', (_label, md) => {
    const body = sectionBody(md, 'T::A');
    expect(body && { blocks: body.blocks, subsections: body.subsections }).toEqual(
      pluginBody(md, 'T::A'),
    );
  });
});

/**
 * markdown-patch 1.x's span for the heading at `path`, transcribed from its
 * `getHeadingPositions` (1.0.0 and 1.1.0 agree): stock `marked` lexes the
 * frontmatter-stripped body, token offsets are the running sum of `raw`
 * lengths applied to the note's own bytes, the content starts one past the
 * heading's trimmed raw, and ends at the next heading at the same or a
 * shallower level, or the end of the note.
 */
function engineSpan(md: string, path: string): { end: number; start: number } | undefined {
  const frontmatter =
    /^---(?:\r\n|\r|\n)(?:---(?:\r\n|\r|\n|$)|([\s\S]*?)(?:\r\n|\r|\n)---(?:\r\n|\r|\n|$))/.exec(
      md,
    );
  const offset = frontmatter?.[0].length ?? 0;
  const body = md.slice(offset);
  const tokens = new Lexer().lex(body);
  const starts: number[] = [];
  let running = 0;
  for (const token of tokens) {
    starts.push(running);
    running += token.raw.length;
  }
  const stack: Array<{ level: number; path: string }> = [];
  let found: { end: number; start: number } | undefined;
  tokens.forEach((token, i) => {
    if (token.type !== 'heading') return;
    const { depth, text } = token as Tokens.Heading;
    while ((stack.at(-1)?.level ?? 0) >= depth) stack.pop();
    const parent = stack.at(-1);
    const own = parent ? `${parent.path}::${text.trim()}` : text.trim();
    stack.push({ level: depth, path: own });
    if (own !== path) return;
    const next = tokens.findIndex(
      (t, j) => j > i && t.type === 'heading' && (t as Tokens.Heading).depth <= depth,
    );
    found = {
      start: offset + (starts[i] ?? 0) + token.raw.trimEnd().length + 1,
      end: offset + (next === -1 ? body.length : (starts[next] ?? 0)),
    };
  });
  return found;
}

describe('v1HeadingSpan', () => {
  it('spans a section from just below its heading line to the next heading', () => {
    expect(v1HeadingSpan('# T\n## A\n- one\n- two\n## B\ntext\n', 'T::A')).toEqual({
      start: 9,
      end: 21,
    });
  });

  it('runs a section with no closing heading to the end of the note', () => {
    expect(v1HeadingSpan('# T\n## A\n- one', 'T::A')).toEqual({ start: 9, end: 14 });
  });

  it('starts one past the end of a note whose last line is the heading', () => {
    expect(v1HeadingSpan('# T\n## A', 'T::A')).toEqual({ start: 9, end: 8 });
  });

  it('returns `undefined` for a path the note does not have', () => {
    expect(v1HeadingSpan('# T\n## A\n', 'T::Nope')).toBeUndefined();
  });

  it.each([
    ['a tight list above a sibling', '# T\n## A\n- one\n- two\n## B\ntext\n', 'T::A'],
    ['a parent past its sub-headings', '# T\n## A\n- one\n### S\nsub\n## B\n# U\n', 'T'],
    ['a section three levels down', '# T\n## A\n### C\n- x\n#### D\ny\n## B\n', 'T::A::C'],
    ['blank lines under the heading', '# T\n## A\n\n\n- one\n\n\n## B\n', 'T::A'],
    ['a heading line with trailing spaces', '# T\n## A  \n- one\n## B\n', 'T::A'],
    ['a closing hash sequence', '# T\n## A ##\n- one\n', 'T::A'],
    ['setext headings', 'T\n===\n\nA\n---\nx\n', 'T::A'],
    ['frontmatter', '---\na: 1\n---\n# T\n## A\n- one\n', 'T::A'],
    ['a table that ends the section', '# T\n## A\n| a |\n| - |\n| 1 |\n\n## B\n', 'T::A'],
    ['a fence holding a heading line', '# T\n## A\n```\n## no\n```\n## B\n', 'T::A'],
    ['a blockquote', '# T\n## A\n> quote\n> more\n\n## B\n', 'T::A'],
    ['an unterminated last heading', '# T\n## A', 'T::A'],
    ['an unterminated last section', '# T\n## A\n- one\n- two', 'T::A'],
    [
      'CRLF line endings, offsets drifting as the engine’s do',
      '# T\r\n## A\r\n- one\r\n## B\r\n',
      'T::A',
    ],
  ])('matches the 1.x engine’s offsets for %s', (_label, md, path) => {
    expect(v1HeadingSpan(md, path)).toEqual(engineSpan(md, path));
  });
});

/**
 * markdown-patch 1.x and 2.x both parse with `marked` 17, and the scan has to
 * read a note the way the plugin does. `marked` 18 parses each shape below
 * differently, which would split the scan's headings and section blocks from
 * the plugin's map and `within` indexes — what keeps `marked` pinned to 17.
 */
describe('sectionBody and listHeadingPaths / shapes marked 18 reads differently', () => {
  it('keeps a `#tag` line over a `===` underline in the section, as a paragraph', () => {
    const md = '# T\n## A\n#tag line\n===\n';
    expect(listHeadingPaths(md)).toEqual(['T', 'T::A']);
    expect(sectionBody(md, 'T::A')).toEqual({
      blocks: ['paragraph'],
      content: '#tag line\n===\n',
      subsections: false,
    });
  });

  it('keeps a tab before an ATX closing sequence in the heading text', () => {
    expect(listHeadingPaths('# T\n## A\n### H\t###\n')).toEqual(['T', 'T::A', 'T::A::H\t###']);
  });

  it.each([
    ['a tab-only line between paragraph lines', '# T\n## A\np1\n\t\np2\n', ['paragraph']],
    ['an empty list item carrying a trailing space', '# T\n## A\n- \n- b\n', ['paragraph', 'list']],
    ['a fence opener on the note’s unterminated last line', '# T\n## A\npara\n```', ['paragraph']],
  ])('reads %s as marked 17 does', (_label, md, blocks) => {
    expect(sectionBody(md, 'T::A')?.blocks).toEqual(blocks);
  });
});

describe('blockKinds', () => {
  it.each([
    ['a bullet item', '- a', ['list']],
    ['an ordered item', '3. a', ['list']],
    ['a task item after blank lines', '\n\n- [ ] a', ['list']],
    ['a paragraph a list interrupts', 'text\n- a', ['paragraph', 'list']],
    ['a list, then a paragraph', '- a\n\ntext\n', ['list', 'paragraph']],
    ['a list, then an HTML block', '- a\n\n<div>x</div>', ['list', 'html']],
    ['a thematic break', '---', ['hr']],
    ['a fence', '```\n- a\n```', ['code']],
    ['a heading', '## H\n- a', ['heading', 'list']],
    ['nothing', '', []],
  ])('reads %s', (_label, md, kinds) => {
    expect(blockKinds(md)).toEqual(kinds);
  });
});

/** The type of each top-level block stock `marked` reads in `md`, `space` excepted. */
function stockKinds(md: string): string[] {
  return new Lexer()
    .lex(md)
    .filter((token) => token.type !== 'space')
    .map((token) => token.type);
}

/**
 * The scan skips lexing list items and bounds how deep it lexes a lazily
 * continued blockquote; neither changes the top-level blocks below the bound.
 * Each note reads as stock `marked` reads it: the same block types, the same
 * heading paths, and — through the 1.x engine's raw-length offsets — the same
 * heading positions.
 */
describe('lists and lazily continued blockquotes / the top-level blocks stock marked yields', () => {
  it.each([
    ['a list, then a paragraph', '- item\n\nparagraph after\n\n# H\nh\n'],
    ['a tight list a heading interrupts', '- a\n- b\n# H\ntext\n## I\n'],
    ['a loose list', '- a\n\n- b\n\n## H\n'],
    ['a task list', '- [ ] a\n- [x] b\n\n# H\n'],
    ['an ordered list from 3', '3. a\n4. b\n\npara\n# H\n'],
    ['nested lists over a lazy line', '- a\n  - b\n    - c\nlazy\n\n# H\n'],
    [
      'a list item holding a fence and a heading line',
      '- a\n  ```\n  # no\n  ```\n  ## no\n\n# H\n',
    ],
    ['markers on one line', '* * - + 1. x\n\n# H\nx\n===\n'],
    ['a list item holding a definition', '- [r]: /a\n\n# H\n[r]\n'],
    ['a list item holding indented code', '- a\n\n      code\n\n# H\n'],
    ['a list in a lazily continued blockquote', '> - a\n> - b\nlazy\n\n# H\n'],
    ['a quote nested 16 deep over a lazy line', `${'> '.repeat(16)}x\nlazy\n\n# H\n`],
    [
      'a quote nested 16 deep whose indented code stops a lazy line',
      `${'> '.repeat(16)}    code\nlazy\nText\n===\n\n# H\n`,
    ],
    [
      'a quote nested 16 deep whose fence stops a lazy line',
      `${'> '.repeat(16)}\`\`\`\nlazy\nText\n===\n\n# H\n`,
    ],
    [
      'a quote nested 16 deep holding a list over a lazy line',
      `${'> '.repeat(16)}- a\nlazy\n# H\n`,
    ],
    ['a quote stepping down a level per line', `${'> '.repeat(3)}a\n> > b\n> c\nlazy\n\n# H\n`],
    ['quoted lines alternating with lazy ones', `${'> > x\nlazy\n'.repeat(15)}\n# H\n`],
  ])('reads %s as stock marked does', (_label, md) => {
    expect(blockKinds(md)).toEqual(stockKinds(md));
    const paths = listHeadingPaths(md);
    expect(paths).toEqual(pluginPaths(md));
    for (const path of paths) expect(v1HeadingSpan(md, path)).toEqual(engineSpan(md, path));
  });
});

/**
 * Stock `marked` lexes each list item's content as a document of its own and
 * re-lexes a blockquote over a lazy line once per nesting level, one call
 * deeper each time. Every scan entry point completes at any depth and reads
 * the headings and block around the nesting.
 */
describe('scan entry points / list and blockquote nesting at any depth', () => {
  const SHAPES: Array<[string, (depth: number) => string, string]> = [
    ['`* ` markers', (d) => `${'* '.repeat(d)}x`, 'list'],
    ['`- ` markers', (d) => `${'- '.repeat(d)}x`, 'list'],
    ['`+ ` markers', (d) => `${'+ '.repeat(d)}x`, 'list'],
    ['`1. ` markers', (d) => `${'1. '.repeat(d)}x`, 'list'],
    ['mixed markers', (d) => `${'- * + 1. '.repeat(d / 4)}x`, 'list'],
    ['markers in a lazily continued blockquote', (d) => `> ${'* '.repeat(d)}x\nlazy`, 'blockquote'],
    ['a `>` run over a lazy line', (d) => `${'> '.repeat(d)}x\nlazy`, 'blockquote'],
  ];

  describe.each([10_000, 100_000])('%i levels', (depth) => {
    it.each(SHAPES)('%s', { timeout: 0 }, (_label, build, kind) => {
      const body = build(depth);
      const md = `# Top\n\ntext\n\n${body}\n\npara ^abc\n\n## Next\n\nend\n`;
      const next = md.indexOf('## Next');

      expect(scanHeadings(md)).toEqual([
        { level: 1, text: 'Top', start: 0, end: 6 },
        { level: 2, text: 'Next', start: next, end: next + 8 },
      ]);
      expect(extractSection(note(md), { type: 'heading', target: 'Next' }).value).toBe(
        '## Next\n\nend',
      );
      expect(extractSection(note(md), { type: 'block', target: 'abc' }).value).toBe('para ^abc');
      expect(listHeadingPaths(md)).toEqual(['Top', 'Top::Next']);
      expect(sectionBody(md, 'Top')).toEqual({
        blocks: ['paragraph', kind, 'paragraph'],
        content: md.slice(6),
        subsections: true,
      });
      expect(sectionLevel(md, 'Top::Next', false)).toBe(2);
      expect(v1HeadingSpan(md, 'Top')).toEqual({ start: 6, end: md.length });
      expect(blockKinds(body)).toEqual([kind]);
      expect(atxHeadingMarkers(body).markers).toEqual([]);
    });
  });
});

/**
 * Past 16 open stock calls, a blockquote over a lazy line takes the
 * blockquote rule's own match as its extent, unlexed: the lines right after
 * innermost code join the quote where stock `marked` ends it at the code —
 * a paragraph, or the text and underline of a setext heading, which then
 * leaves the heading paths. Any other quote reads as stock `marked` reads it.
 */
describe('lazily continued blockquotes / past the depth bound', () => {
  it.each([16, 17, 150])('reads a quote nested %i deep whose code a paragraph follows', (depth) => {
    const md = `${'> '.repeat(depth)}    code\nlazy\n\nText\n===\n\n# H\n`;
    expect(stockKinds(md)).toEqual(['blockquote', 'paragraph', 'heading', 'heading']);
    expect(blockKinds(md)).toEqual(
      depth > 16
        ? ['blockquote', 'heading', 'heading']
        : ['blockquote', 'paragraph', 'heading', 'heading'],
    );
    expect(listHeadingPaths(md)).toEqual(['Text', 'H']);
    expect(pluginPaths(md)).toEqual(['Text', 'H']);
    expect(extractSection(note(md), { type: 'heading', target: 'H' }).value).toBe('# H');
  });

  it.each([16, 17, 150])(
    'reads a quote nested %i deep whose code a setext heading follows',
    (depth) => {
      const md = `${'> '.repeat(depth)}    code\nText\n===\n\n# H\n`;
      expect(pluginPaths(md)).toEqual(['Text', 'H']);
      expect(listHeadingPaths(md)).toEqual(depth > 16 ? ['H'] : ['Text', 'H']);
      expect(extractSection(note(md), { type: 'heading', target: 'H' }).value).toBe('# H');
    },
  );

  /**
   * The bound counts stock calls open at once, not quotes read so far: each
   * call closes before the next quote starts, so after any number of separate
   * lazily continued quotes, a quote whose code a setext heading follows still
   * reads as stock `marked` reads it.
   */
  it.each([16, 40])(
    'reads a quote whose code a setext heading follows after %i separate lazily continued quotes',
    (count) => {
      const md = `${'> a\nlazy\n\n'.repeat(count)}>     code\nText\n===\n\n# H\n`;
      expect(pluginPaths(md)).toEqual(['Text', 'H']);
      expect(listHeadingPaths(md)).toEqual(['Text', 'H']);
      expect(blockKinds(md)).toEqual(stockKinds(md));
      expect(extractSection(note(md), { type: 'heading', target: 'Text' }).value).toBe('Text\n===');
    },
  );

  it.each([
    ['a quote nested 150 deep over a lazy line', `${'> '.repeat(150)}x\nlazy\n\n# H\n`],
    ['quoted lines alternating with lazy ones 40 times', `${'> > x\nlazy\n'.repeat(40)}\n# H\n`],
    [
      'a quote nested 150 deep holding a list over a lazy line',
      `${'> '.repeat(150)}- a\nlazy\n# H\n`,
    ],
  ])('reads %s as stock marked does', (_label, md) => {
    expect(blockKinds(md)).toEqual(stockKinds(md));
    expect(listHeadingPaths(md)).toEqual(pluginPaths(md));
  });
});

/**
 * `marked` drops a link reference definition whose label is already defined
 * but still consumes its text, so the raw lengths of the tokens it keeps no
 * longer cover the note. Every heading after the duplicate is located in the
 * note's own bytes regardless, by each reader, `sectionBody`, and the 1.x
 * write span. The engine sums the kept tokens and so splices short of each
 * heading after a dropped definition; the service refuses every write that
 * would read such an offset (`droppedDefinitionInReach`), so the 1.x span
 * agrees with the engine's wherever a write goes out.
 */
describe('duplicate link reference definitions', () => {
  const tail = '# H\n\nbody\n\n# Next\n\ntail\n';
  /** Notes whose duplicate the scan drops as stock `marked` — the engine's lexer — does. */
  const TOP_LEVEL = `[r]: /a\n[r]: /b\n\n${tail}`;
  const DROPPED: Array<[string, string]> = [
    ['a top-level duplicate', TOP_LEVEL],
    ['a footnote-style duplicate', `text[^1]\n\n[^1]: first\n[^1]: second\n\n${tail}`],
    ['a case-folded duplicate', `[A]: /x\n[a]: /y\n\n${tail}`],
    ['three definitions of one label', `[r]: /a\n[r]: /b\n[r]: /c\n\n${tail}`],
    ['a first definition inside a lazily continued quote', `> [r]: /a\nlazy\n\n[r]: /b\n\n${tail}`],
  ];
  const ITEM_FIRST = `- [r]: /a\n\n[r]: /b\n\n${tail}`;
  const NOTES: Array<[string, string]> = [
    ...DROPPED,
    ['a first definition inside a list item', ITEM_FIRST],
  ];

  it.each(NOTES)('reads each section after %s from the note’s own bytes', (_label, md) => {
    const h = md.indexOf('# H');
    const next = md.indexOf('# Next');
    expect(listHeadingPaths(md)).toEqual(['H', 'Next']);
    expect(scanHeadings(md).map(({ start, end }) => [start, end])).toEqual([
      [h, h + 4],
      [next, next + 7],
    ]);
    expect(extractSection(note(md), { type: 'heading', target: 'H' }).value).toBe('# H\n\nbody');
    expect(extractSection(note(md), { type: 'heading', target: 'Next' }).value).toBe(
      '# Next\n\ntail',
    );
    expect(sectionBody(md, 'H')).toEqual({
      blocks: ['paragraph'],
      content: '\nbody\n\n',
      subsections: false,
    });
  });

  /**
   * The engine's span counts the kept tokens alone: for the top-level
   * duplicate, `# H` at 17 and `# Next` at 28 fall 9 characters short (the
   * dropped `[r]: /b\n\n`), so it splices from 8 + `# H`.length + 1 = 12 to 19.
   * The 1.x span stays on the note's own headings.
   */
  it('spans a 1.x write on the note’s own headings, where the engine falls short', () => {
    expect(engineSpan(TOP_LEVEL, 'H')).toEqual({ start: 12, end: 19 });
    expect(v1HeadingSpan(TOP_LEVEL, 'H')).toEqual({ start: 21, end: 28 });
  });

  it.each(NOTES)('spans a 1.x write on the note’s own headings after %s', (_label, md) => {
    const h = md.indexOf('# H');
    const next = md.indexOf('# Next');
    expect(v1HeadingSpan(md, 'H')).toEqual({ start: h + 4, end: next });
    expect(v1HeadingSpan(md, 'Next')).toEqual({ start: next + 7, end: md.length });
  });

  it.each<[string, string, string[]]>([
    [
      'a repeat inside the last section',
      '# H\n\nbody\n\n# Next\n\n[r]: /a\n[r]: /b\n\n## Sub\nx\n',
      ['H', 'Next'],
    ],
    [
      'a label a list item defines first',
      '# A\nx\n# B\n\n- [r]: /a\n\n[r]: /b\n\n## C\ny\n',
      ['A', 'B'],
    ],
    ['a repeat at the top', `${TOP_LEVEL}## Sub\nx\n`, []],
  ])('spans a 1.x write as the engine does wherever one goes out, after %s', (_l, md, sent) => {
    const paths = listHeadingPaths(md);
    expect(paths.filter((path) => !droppedDefinitionInReach(md, { path, create: false }))).toEqual(
      sent,
    );
    for (const path of sent) expect(v1HeadingSpan(md, path)).toEqual(engineSpan(md, path));
    for (const path of paths.filter((p) => !sent.includes(p))) {
      expect(v1HeadingSpan(md, path)).not.toEqual(engineSpan(md, path));
    }
  });

  it.each(NOTES)('stops a block walk-back at the heading line after %s', (_label, md) => {
    const withBlock = md.replace('# H\n\nbody', '# H\nbody ^id');
    expect(extractSection(note(withBlock), { type: 'block', target: 'id' }).value).toBe('body ^id');
  });

  it('reads a CRLF section after a duplicate byte for byte', () => {
    const md = '[r]: /a\r\n[r]: /b\r\n\r\n# H\r\nbody\r\n# Next\r\ntail\r\n';
    expect(extractSection(note(md), { type: 'heading', target: 'H' }).value).toBe('# H\r\nbody\r');
  });

  it('locates an ATX heading in written content below a duplicate', () => {
    const { markers, normalized } = atxHeadingMarkers('[r]: /a\n[r]: /b\n\n## H\n');
    expect(markers).toEqual([{ hashes: 2, line: '## H', start: normalized.indexOf('## H') }]);
  });

  it('drops a top-level duplicate from the block kinds, as stock marked does', () => {
    const md = `[r]: /a\n[r]: /b\n\n${tail}`;
    expect(blockKinds(md)).toEqual(['def', 'heading', 'paragraph', 'heading', 'paragraph']);
    expect(blockKinds(md)).toEqual(stockKinds(md));
  });

  /**
   * List items go unlexed, so a definition inside one is never registered and
   * a later top-level definition of its label stays a block of its own, as a
   * definition inside a blockquote's unlexed extent already does.
   */
  it('keeps a top-level definition whose label a list item defines first', () => {
    const md = '- [r]: /a\n\n[r]: /b\n\n# H\n';
    expect(stockKinds(md)).toEqual(['list', 'heading']);
    expect(blockKinds(md)).toEqual(['list', 'def', 'heading']);
  });

  /**
   * A heading write is refused when the first top-level definition stock
   * `marked` drops starts before the end of the write's reach: the heading
   * closing the target's section, or the target heading itself when nothing
   * closes it; the addressed block for a `within` write; and for a write that
   * creates the heading, the heading closing its deepest existing ancestor's
   * section. The refusal names the dropped definition's label as that
   * definition writes it, and the line it starts on.
   */
  describe('droppedDefinitionInReach', () => {
    it.each<[string, string, DroppedDefinition]>([
      ['a top-level duplicate', TOP_LEVEL, { label: 'r', line: 2 }],
      [
        'a footnote-style duplicate',
        `text[^1]\n\n[^1]: first\n[^1]: second\n\n${tail}`,
        { label: '^1', line: 4 },
      ],
      ['a case-folded duplicate', `[A]: /x\n[a]: /y\n\n${tail}`, { label: 'a', line: 2 }],
      [
        'a whitespace-folded duplicate',
        `[a  b]: /x\n[a b]: /y\n\n${tail}`,
        { label: 'a b', line: 2 },
      ],
      [
        'a first definition inside a lazily continued quote',
        `> [r]: /a\nlazy\n\n[r]: /b\n\n${tail}`,
        { label: 'r', line: 4 },
      ],
      ['a first definition inside a list item', ITEM_FIRST, { label: 'r', line: 3 }],
    ])('refuses a write to the section below %s, naming the repeat', (_label, md, expected) => {
      expect(droppedDefinitionInReach(md, { path: 'H', create: false })).toEqual(expected);
    });

    it.each<[string, string, string, DroppedDefinition | undefined]>([
      ['a repeat above the target heading', TOP_LEVEL, 'H', { label: 'r', line: 2 }],
      [
        'a repeat inside a section a later heading closes',
        '# H\n\n[r]: /a\n[r]: /b\n\nbody\n\n# Next\n\ntail\n',
        'H',
        { label: 'r', line: 4 },
      ],
      [
        'a repeat under a sub-heading, above the heading closing the section',
        '# H\n## S\n\n[r]: /a\n[r]: /b\n\n# Next\n',
        'H',
        { label: 'r', line: 5 },
      ],
      [
        'a repeat below the heading closing the section',
        '# H\n\nbody\n\n# Next\n\n[r]: /a\n[r]: /b\n\ntail\n',
        'H',
        undefined,
      ],
      [
        'a repeat inside the section after the one the target closes',
        '# H\n\nbody\n\n# Next\n\n[r]: /a\n[r]: /b\n\n# Last\n\ntail\n',
        'H',
        undefined,
      ],
      [
        'a repeat above a section nothing closes',
        '[r]: /a\n[r]: /b\n\n# H\n\nbody\n',
        'H',
        { label: 'r', line: 2 },
      ],
      [
        'a repeat inside a section nothing closes',
        '# H\n\nbody\n\n[r]: /a\n[r]: /b\n',
        'H',
        undefined,
      ],
      ['a repeat, for a heading the note lacks', TOP_LEVEL, 'Nope', undefined],
      ['no repeat', tail, 'H', undefined],
    ])('judges a plain write against %s', (_label, md, path, expected) => {
      expect(droppedDefinitionInReach(md, { path, create: false })).toEqual(expected);
    });

    /**
     * A container's labels are read from its raw text and keys compare
     * coarsely, so each top-level definition below — which stock `marked`
     * keeps, since the `[r]:` before it is not a definition or the labels
     * differ — is refused as a repeat: a `[r]:` mid-line in a list item,
     * after a task checkbox, or in a fence inside an item, and a label equal
     * to an item's once `>` is removed. The refusal never misses a
     * definition stock `marked` drops at the cost of these.
     */
    it.each<[string, string, DroppedDefinition]>([
      [
        'a `[r]:` mid-line in a list item',
        `- see [r]: x\n\n[r]: /b\n\n${tail}`,
        { label: 'r', line: 3 },
      ],
      [
        'a `[r]:` after a task checkbox',
        `- [ ] [r]: /a\n\n[r]: /b\n\n${tail}`,
        { label: 'r', line: 3 },
      ],
      [
        'a `[r]:` in a fence inside a list item',
        `- item\n\n  ~~~\n  [r]: /a\n  ~~~\n\n[r]: /b\n\n${tail}`,
        { label: 'r', line: 7 },
      ],
      [
        'a label equal to an item’s once `>` is removed',
        `- [a>b]: /x\n\n[ab]: /y\n\n${tail}`,
        { label: 'ab', line: 3 },
      ],
    ])('refuses a write below a definition stock marked keeps after %s', (_label, md, expected) => {
      expect(stockKinds(md)).toEqual([
        'list',
        'def',
        'heading',
        'paragraph',
        'heading',
        'paragraph',
      ]);
      expect(droppedDefinitionInReach(md, { path: 'H', create: false })).toEqual(expected);
    });

    /**
     * A `within` write reads only the block it addresses: the repeat between
     * the section's two lists sits before the last one, which an append
     * addresses, and after the first, which a prepend addresses.
     */
    it.each<[string, 0 | -1 | undefined, DroppedDefinition | undefined]>([
      ['`within: -1`', -1, { label: 'r', line: 6 }],
      ['`within: 0`', 0, undefined],
      ['a plain', undefined, { label: 'r', line: 6 }],
    ])('judges %s write by the span it reads', (_label, within, expected) => {
      const md = '# H\n\n- a\n\n[r]: /a\n[r]: /b\n\n- c\n\n# Next\n';
      expect(sectionBody(md, 'H')?.blocks).toEqual(['list', 'def', 'list']);
      expect(droppedDefinitionInReach(md, { path: 'H', create: false, within })).toEqual(expected);
    });

    /**
     * A heading the note lacks is created where its deepest existing
     * ancestor's section ends: at the heading closing that section, or at the
     * end of the note, which no definition shifts, when nothing closes it or
     * no ancestor exists. Without `create`, nothing is written.
     */
    it.each<[string, string, string, DroppedDefinition | undefined]>([
      [
        'under an ancestor a later heading closes',
        '# A\n\n[r]: /a\n[r]: /b\n\nbody\n\n# B\n',
        'A::New',
        { label: 'r', line: 4 },
      ],
      [
        'two levels under that ancestor',
        '# A\n\n[r]: /a\n[r]: /b\n\nbody\n\n# B\n',
        'A::X::New',
        { label: 'r', line: 4 },
      ],
      [
        'under the deepest existing ancestor, closed above the repeat',
        '# A\n## S\ns\n## T\n[r]: /a\n[r]: /b\n\nt\n# B\n',
        'A::S::New',
        undefined,
      ],
      [
        'under an ancestor that runs to the end of the note',
        '[r]: /a\n[r]: /b\n\n# A\n\nbody\n',
        'A::New',
        undefined,
      ],
      ['with no existing ancestor', TOP_LEVEL, 'Fresh', undefined],
      [
        'under a unique deepest ancestor behind a repeated parent when that ancestor runs to the end of the note',
        '[r]: /a\n\n# H\n\n[r]: /b\n\n# H\n\n## Sub\n',
        'H::Sub::New',
        undefined,
      ],
      [
        'under a unique deepest ancestor behind a repeated parent when a later heading closes that ancestor past the repeat',
        '[r]: /a\n\n# H\n\n[r]: /b\n\n# H\n\n## Sub\n\n# Z\n',
        'H::Sub::New',
        { label: 'r', line: 5 },
      ],
      [
        'under a unique deepest ancestor behind a repeated parent when a repeat sits inside that closed ancestor',
        '# H\n\nfirst\n\n# H\n\n## Sub\n\n[r]: /a\n[r]: /b\n\n# Z\n',
        'H::Sub::New',
        { label: 'r', line: 10 },
      ],
    ])('judges a write that creates a heading %s', (_label, md, path, expected) => {
      expect(droppedDefinitionInReach(md, { path, create: true })).toEqual(expected);
      expect(droppedDefinitionInReach(md, { path, create: false })).toBeUndefined();
    });

    it.each<[string, string, number, string[]]>([
      [
        'repeats it at the top level',
        `[a\\]b]: /x\n[a\\]b]: /y\n\n${tail}`,
        2,
        ['def', 'heading', 'paragraph', 'heading', 'paragraph'],
      ],
      [
        'defines it first in a list item',
        `- [a\\]b]: /x\n\n[a\\]b]: /y\n\n${tail}`,
        3,
        ['list', 'heading', 'paragraph', 'heading', 'paragraph'],
      ],
    ])('names a label holding an escaped bracket when a note %s', (_label, md, line, kinds) => {
      expect(stockKinds(md)).toEqual(kinds);
      expect(droppedDefinitionInReach(md, { path: 'H', create: false })).toEqual({
        label: 'a\\]b',
        line,
      });
    });

    /**
     * A label broken across lines inside a container carries the container's
     * prefixes (indentation, `>`) in its raw text and none in the tag stock
     * `marked` gives it, which equals the top-level definition's.
     */
    it.each<[string, string, string]>([
      ['a list item', `- [a\n  b]: /x\n\n[a b]: /y\n\n${tail}`, 'list'],
      ['a blockquote', `> [a\n> b]: /x\n\n[a b]: /y\n\n${tail}`, 'blockquote'],
    ])('finds the repeat of a label %s defines across two lines', (_label, md, container) => {
      expect(stockKinds(md)).toEqual([container, 'heading', 'paragraph', 'heading', 'paragraph']);
      expect(droppedDefinitionInReach(md, { path: 'H', create: false })).toEqual({
        label: 'a b',
        line: 4,
      });
    });

    it.each<[string, string, DroppedDefinition]>([
      [
        'three definitions of one label',
        `[r]: /a\n[R]: /b\n[r]: /c\n\n${tail}`,
        { label: 'R', line: 2 },
      ],
      [
        'a repeat a list item defines first, above one the lex drops',
        `- [s]: /a\n\n[s]: /b\n\n[r]: /a\n[r]: /b\n\n${tail}`,
        { label: 's', line: 3 },
      ],
      [
        'a repeat the lex drops, above one a list item defines first',
        `[r]: /a\n[r]: /b\n\n- [s]: /a\n\n[s]: /b\n\n${tail}`,
        { label: 'r', line: 2 },
      ],
    ])('names the first dropped definition of %s', (_label, md, expected) => {
      expect(droppedDefinitionInReach(md, { path: 'H', create: false })).toEqual(expected);
    });

    it.each([
      ['CRLF', '[r]: /a\r\n\r\n[r]: /b\r\n\r\n# H\r\nbody\r\n# Next\r\n'],
      ['lone CR', '[r]: /a\r\r[r]: /b\r\r# H\rbody\r# Next\r'],
    ])('counts %s breaks in the line it names', (_label, md) => {
      expect(droppedDefinitionInReach(md, { path: 'H', create: false })).toEqual({
        label: 'r',
        line: 3,
      });
    });
  });
});

/**
 * Both scans lex the whole input once, so their cost grows linearly with it:
 * each shape, including the ones built to stress the lexer, stays inside the
 * CPU budget at every size of its span and grows well short of quadratically
 * across it.
 */
describe('sectionBody and blockKinds / cost', () => {
  it.each<[string, (size: number) => string, number?]>([
    ['list items', (n) => fill('- item\n', n)],
    ['nested list items', (n) => fill('- a\n  - b\n    - c\n', n)],
    ['headings over prose', (n) => fill('## H\n\nSome *text* with `code`.\n\n', n)],
    ['setext headings with a one-dash underline', (n) => fill('t\n-\n', n)],
    ['pipe lines over one dash', (n) => fill('a|b\n-\n', n)],
    ['pipe lines over a delimiter with too few cells', (n) => fill('| a | b |\n| - |\n', n)],
    ['a blockquote nested a thousand deep', (n) => `${'>'.repeat(1_000)} x\n${fill('> x\n', n)}`],
    ['heading lines in list items', (n) => fill('- item\n  ## Nested\n', n)],
    ['an unclosed fence', (n) => `\`\`\`\n${fill('- not a list\n', n)}`],
    ['one long table', (n) => `| a |\n| - |\n${fill('| x |\n', n)}`],
    ['CRLF list items', (n) => fill('- item\r\n', n)],
    ...NESTING_SHAPES,
  ])(
    'scans %s in linear time, inside the budget',
    async (_label, build, from) => {
      await expectLinearCost(
        (size) => `# T\n## A\n${build(size)}`,
        (md) => {
          sectionBody(md, 'T::A');
          blockKinds(md);
        },
        from,
      );
    },
    0,
  );
});

/** `line(i)` for i = 0, 1, … joined until the text reaches `size` characters. */
function lines(size: number, line: (i: number) => string): string {
  let text = '';
  for (let i = 0; text.length < size; i++) text += line(i);
  return text;
}

/**
 * The refusal check lexes the note once and reads each list and blockquote
 * above the write's reach once, so its cost grows linearly with the note:
 * each shape — one long line ending in a break, line breaks throughout, the
 * bracket runs the label scanner reads, and definitions by the thousand —
 * stays inside the CPU budget at every size of its span and grows well short
 * of quadratically across it. The third element is where a shape's span
 * starts below the size at which Bun's regex engine changes speed on it, so
 * a span stays inside one tier. Those spans run from 150 to 9,600.
 */
describe('droppedDefinitionInReach / cost', () => {
  it.each<[string, (size: number) => string, number?]>([
    ['one long line ending in a break', (n) => `${'§1 x'.repeat(n / 4)}\ny`, 150],
    ['line breaks throughout', (n) => '  \r\n'.repeat(n / 4)],
    ['a list item of `[\\[` repeats', (n) => '- [\\['.repeat(n / 5)],
    ['a list item opening a run of escaped openers', (n) => `- [${'\\['.repeat(n / 2)}`, 150],
    ['a blockquote opening a run of escaped openers', (n) => `> [${'\\['.repeat(n / 2)}`, 150],
    ['a list item of unclosed openers', (n) => `- ${'['.repeat(n)}`],
    ['a blockquote line of `[a` repeats', (n) => '> [a'.repeat(n / 4), 150],
    ['repeated definitions of one label', (n) => '[r]: /a\n'.repeat(n / 8)],
    ['distinct top-level definitions', (n) => lines(n, (i) => `[d${i}]: /x\n`)],
    ['list items defining distinct labels', (n) => lines(n, (i) => `- [l${i}]: /x\n`)],
  ])('judges a write below %s in linear time, inside the budget', async (_label, build, from) => {
    // The repeat below `Z` is outside the write's reach, but it makes every note lex in full.
    await expectLinearCost(
      (size) => `# A\n${build(size)}\n# Z\n\n[r]: /a\n[r]: /b\n`,
      (md) => droppedDefinitionInReach(md, { path: 'Z', create: false }),
      from,
    );
  });

  /** The path a write creates is the caller's, and its segments are unbounded in number. */
  it.each([
    ['under an existing ancestor', 'A'],
    ['with no existing ancestor', 'Q'],
  ])(
    'judges a write creating a heading of many segments %s in linear time',
    async (_label, root) => {
      const md = '# A\n\n[r]: /a\n[r]: /b\n\n# Z\n';
      await expectLinearCost(
        (size) => `${root}${'::x'.repeat(size / 3)}`,
        (path) => droppedDefinitionInReach(md, { path, create: true }),
      );
    },
  );
});

/**
 * Isolated block extraction scans the lines once and lexes the body once, so
 * its cost grows linearly across both line-break shapes and block structures.
 */
describe('extractSection / block / cost', () => {
  it.each<[string, (size: number) => string, number?]>([
    ['one long line ending in a break', (n) => `${' ^target'.repeat(n / 8)}\ny\n\n^target`, 150],
    [
      'line breaks throughout',
      (n) => `${'  \r\n'.repeat(n / 4)}| a |\r\n| - |\r\n| 1 |\r\n\r\n^target`,
    ],
    [
      'one long table before an isolated marker',
      (n) => `| a |\n| - |\n${fill('| x |\n', n)}\n^target`,
    ],
    [
      'fenced lines containing decoys before an isolated marker',
      (n) => `\`\`\`\n${fill('^target\n', n)}\`\`\`\n\n^target`,
    ],
    [
      'a deep blockquote before an isolated marker',
      (n) => `${'>'.repeat(1_000)} x\n${fill('> x\n', n)}\n^target`,
    ],
  ])(
    'extracts an isolated block over %s in linear time',
    { timeout: 0 },
    async (_label, build, from) => {
      await expectLinearCost(
        build,
        (md) => extractSection(note(md), { type: 'block', target: 'target' }),
        from,
      );
    },
  );
});
