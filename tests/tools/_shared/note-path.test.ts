/**
 * @fileoverview Value tables for `_shared/note-path.ts`: which names carry an
 * extension, which paths Obsidian leaves out of its index, and the note path a
 * name without an extension stands for.
 * @module tests/tools/_shared/note-path.test
 */

import { describe, expect, it } from 'vitest';
import {
  extensionOf,
  isUnindexedPath,
  notePathFor,
  pathSegments,
} from '@/mcp-server/tools/definitions/_shared/note-path.js';
import { expectLinearCost } from '../../helpers.js';

describe('extensionOf', () => {
  it.each([
    ['Roadmap.md', 'md'],
    ['Roadmap.MD', 'MD'],
    ['draw.excalidraw.md', 'md'],
    ['board.canvas', 'canvas'],
    ['view.base', 'base'],
    ['data.csv', 'csv'],
    ['song.mp3', 'mp3'],
    ['clip.3gp', '3gp'],
    ['CLIP.3GP', '3GP'],
    ['archive.tar.gz', 'gz'],
    ['my.code-workspace', 'code-workspace'],
    ['file.x_t', 'x_t'],
    ['main.c', 'c'],
    ['Roadmap..md', 'md'],
    ['Node.js', 'js'],
    ['.env.local', 'local'],
    ['Release v1.2/Notes.md', 'md'],
    ['Ideas\\Plan.md', 'md'],
    ['Ideas/Plan.md/', 'md'],
  ])('%s has the extension %s', (path, extension) => {
    expect(extensionOf(path)).toBe(extension);
  });

  it.each([
    'Roadmap',
    'LICENSE',
    '2026-12-26',
    '2026.12.26',
    'Release v1.2',
    'Release v1.2-beta',
    'Release 3.0rc1',
    'Python 3.12b2',
    'Call 10.30am',
    'Scale 1.5x',
    'Budget $1.5M',
    'Rating 4.5★',
    '§ 1.2(b)',
    'Dr. Smith',
    'Call with Dr. Smith',
    'Acme Inc.',
    'To be continued...',
    'Réunion M.Dupré',
    '会議 2026.1月',
    'メモ.草案',
    'Привет.мир',
    'Plan.🚀',
    'Roadmap.md.',
    'Roadmap.md ',
    'Roadmap. md',
    '.gitignore',
    'Notes.md/Roadmap',
    'Notes.md\\Roadmap',
    '',
    '/',
  ])('%j has none', (path) => {
    expect(extensionOf(path)).toBeUndefined();
  });
});

describe('isUnindexedPath', () => {
  it.each([
    '.gitignore',
    '.env.local',
    '.claude/commands/fix',
    'Projects/.hidden.md',
    'Projects/.git/config',
    '/.claude/CLAUDE.md',
    'Projects\\.hidden.md',
    '...',
  ])('%s is left out of the index', (path) => {
    expect(isUnindexedPath(path)).toBe(true);
  });

  it.each(['Roadmap.md', 'a.b/c.d', 'Acme Inc./note.md', '_drafts/~note.md', ' .md', 'x/', ''])(
    '%j is not',
    (path) => {
      expect(isUnindexedPath(path)).toBe(false);
    },
  );
});

describe('notePathFor', () => {
  it.each([
    ['Ideas/Roadmap', 'Ideas/Roadmap.md'],
    ['2026.12.26', '2026.12.26.md'],
    ['Node.js', 'Node.js.md'],
    ['Acme Inc.', 'Acme Inc..md'],
    ['To be continued...', 'To be continued....md'],
    ['Roadmap ', 'Roadmap .md'],
    ['Roadmap.md.', 'Roadmap.md'],
    ['Roadmap.md ', 'Roadmap.md'],
    ['Roadmap.MD. .', 'Roadmap.MD'],
    ['Ideas/Roadmap.md', 'Ideas/Roadmap.md'],
    ['Ideas.md/ ', 'Ideas.md/ .md'],
    ['/Ideas//Roadmap', 'Ideas/Roadmap.md'],
    ['Ideas\\Roadmap', 'Ideas/Roadmap.md'],
  ])('%j stands for %j', (path, note) => {
    expect(notePathFor(path)).toBe(note);
  });
});

describe('pathSegments', () => {
  it('splits on either slash and drops empty segments', () => {
    expect(pathSegments('/a//b\\c d\\\\e.md/')).toEqual(['a', 'b', 'c d', 'e.md']);
    expect(pathSegments('//')).toEqual([]);
  });
});

describe('cost', () => {
  it.each([
    ['dots', '.'],
    ['dots and spaces', '. '],
    ['slashes', '/'],
    ['letters after a dot', 'a'],
  ])('reads a name holding many %s in linear time', async (_label, unit) => {
    await expectLinearCost(
      (n) => `x.${unit.repeat(n / unit.length)}é`,
      (path) => {
        expect(extensionOf(path)).toBeUndefined();
        expect(notePathFor(path).endsWith('é.md')).toBe(true);
        expect(isUnindexedPath(path)).toBe(false);
      },
    );
  });
});
