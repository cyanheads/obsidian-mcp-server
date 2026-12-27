/**
 * @fileoverview The rules for which files can be read as text, edited as text,
 * and given a YAML block or a tag, over the bytes and names of real file kinds.
 * @module tests/services/file-text.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { describe, expect, it } from 'vitest';
import {
  assertTakesMarkdown,
  byteTraits,
  isMdPath,
  notTextError,
  refusesEdit,
  refusesRead,
  textTraits,
} from '@/services/obsidian/file-text.js';
import { FILES } from '../file-samples.js';

describe('byteTraits', () => {
  it.each([
    ['ASCII', 'a,b\n', { nul: false, validUtf8: true }],
    ['multi-byte UTF-8', 'é 日本 😀', { nul: false, validUtf8: true }],
    ['a literal U+FFFD', 'a \ufffd b', { nul: false, validUtf8: true }],
    ['nothing', '', { nul: false, validUtf8: true }],
    ['a NUL byte', 'a\0b', { nul: true, validUtf8: true }],
  ])('%s', (_label, text, traits) => {
    expect(byteTraits(Buffer.from(text))).toEqual({ ...traits, byteOrderMark: false });
  });

  it.each([
    ['a UTF-8 byte-order mark', [0xef, 0xbb, 0xbf, 0x61], true, true],
    ['a mark and nothing else', [0xef, 0xbb, 0xbf], true, true],
    ['two bytes of a mark', [0xef, 0xbb], false, false],
    ['a mark further in', [0x61, 0xef, 0xbb, 0xbf], false, true],
    ['a UTF-16 mark', [0xff, 0xfe, 0x61], false, false],
    ['a surrogate encoded as UTF-8', [0xed, 0xa0, 0x80], false, false],
    ['a sequence cut off at the end', [0x61, 0xc3], false, false],
  ])('%s', (_label, bytes, byteOrderMark, validUtf8) => {
    expect(byteTraits(Uint8Array.from(bytes))).toMatchObject({ byteOrderMark, validUtf8 });
  });
});

describe('textTraits, for a file seen only as decoded text', () => {
  it.each(Object.entries(FILES))('finds the NUL bytes of %s', (_name, { bytes }) => {
    expect(textTraits(new TextDecoder().decode(bytes)).nul).toBe(byteTraits(bytes).nul);
  });

  it('counts a U+FFFD as a byte that did not decode, since the text cannot tell them apart', () => {
    expect(textTraits('caf\ufffd')).toEqual({ nul: false, validUtf8: false });
    expect(textTraits('café')).toEqual({ nul: false, validUtf8: true });
  });
});

describe('which files are refused', () => {
  it.each(Object.entries(FILES))('%s', (name, { bytes, edit, read }) => {
    const traits = byteTraits(bytes);
    expect({ edit: !refusesEdit(name, traits), read: !refusesRead(name, traits) }).toEqual({
      edit,
      read,
    });
  });

  it.each([
    ['Notes/a.md', true],
    ['Notes/A.MD', true],
    ['Notes/a.Md', true],
    ['.md', true],
    ['Notes/a.mdx', false],
    ['Notes/a.md.pdf', false],
    ['Notes.md/a', false],
    ['a.md ', false],
  ])('%s is a .md path: %s', (path, expected) => {
    expect(isMdPath(path)).toBe(expected);
  });
});

describe('notTextError', () => {
  it('says what the bytes hold, and what the call did about it', () => {
    const binary = notTextError('Papers/r.pdf', { nul: true, validUtf8: false }, 'edit');
    expect(binary.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(binary.data).toEqual({ path: 'Papers/r.pdf', reason: 'not_text' });
    expect(binary.message).toBe(
      'Papers/r.pdf is not UTF-8 text: it holds NUL bytes, as images, PDFs, other binary files, and UTF-16 text do. An edit would ruin it, so nothing was written.',
    );
    expect(notTextError('a.csv', { nul: false, validUtf8: false }, 'edit').message).toBe(
      'a.csv is not UTF-8 text: it holds bytes that do not decode, as text saved in an older encoding such as Latin-1 does. An edit would replace each one with U+FFFD, so nothing was written.',
    );
    expect(notTextError('r.pdf', { nul: true, validUtf8: false }, 'read').message).toBe(
      'r.pdf is not UTF-8 text: it holds NUL bytes, as images, PDFs, other binary files, and UTF-16 text do. There is no text to return.',
    );
  });
});

describe('assertTakesMarkdown', () => {
  const refused = (path: string, text: string) => {
    try {
      assertTakesMarkdown(path, text);
    } catch (err) {
      return (err as { data: { reason: string } }).data.reason;
    }
    return;
  };

  it.each(['a.md', 'a.MD', 'a.markdown', 'a.mdx', 'a.qmd', 'a.Rmd', 'a.rmd', 'x/a.b.MDX'])(
    '%s takes a property or a tag with no YAML block in it',
    (path) => {
      expect(refused(path, '# Hi\n')).toBeUndefined();
    },
  );

  it.each([
    ['board.canvas', '{"nodes":[],"edges":[]}'],
    ['view.base', 'filters:\n  and: []\n'],
    ['data.csv', 'a,b\n'],
    ['notes.txt', 'hello\n'],
    ['README', 'hello\n'],
    ['a.md.txt', 'hello\n'],
    ['empty.json', ''],
    ['rule.txt', 'a\n---\nb: 1\n---\n'],
    ['open.yaml', '---\na: 1\n'],
  ])('%s holding %j does not', (path, text) => {
    expect(refused(path, text)).toBe('not_markdown');
  });

  it.each([
    ['page.txt', '---\ntitle: a\n---\n# Hi\n'],
    ['page.html', '---\r\ntitle: a\r\n---\r\n<p>\r\n'],
    ['empty-block.txt', '---\n---\n'],
  ])('%s does, since it opens with a YAML block', (path, text) => {
    expect(refused(path, text)).toBeUndefined();
  });

  it('names the file and says nothing was written', () => {
    expect(() => assertTakesMarkdown('b.canvas', '{}')).toThrow(
      'b.canvas is not a Markdown file and has no YAML block, so a property or a tag does not belong in it. Nothing was written.',
    );
  });
});
