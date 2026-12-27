/**
 * @fileoverview One small file of each kind the byte checks tell apart, with
 * whether it can be read as text and edited as text. The magic numbers and
 * encodings are the formats' own, so the verdicts are facts about the files.
 * @module tests/file-samples
 */

const latin1 = (text: string) => Buffer.from(text, 'latin1');
const utf16le = (text: string) => Buffer.from(text, 'utf16le');

export interface FileSample {
  bytes: Buffer;
  /** An edit can decode it and write it back without losing a byte. */
  edit: boolean;
  /** A read returns its text. */
  read: boolean;
}

/** Keyed by file name, since the rules depend on the extension. */
export const FILES = {
  // Binary: bytes that are not UTF-8, and NUL among them.
  'report.pdf': {
    bytes: latin1(
      '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj<</Length 4>>stream\n\x00\x9c\x03\xff\nendstream\n%%EOF\n',
    ),
    edit: false,
    read: false,
  },
  'pic.png': {
    bytes: Buffer.from('89504e470d0a1a0a0000000d494844520000000100ff', 'hex'),
    edit: false,
    read: false,
  },
  'photo.jpg': {
    bytes: Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex'),
    edit: false,
    read: false,
  },
  'utf16-marked.txt': {
    bytes: Buffer.concat([Buffer.from([0xff, 0xfe]), utf16le('hello\n')]),
    edit: false,
    read: false,
  },
  // Valid UTF-8 that is still not text.
  'dot.gif': {
    bytes: Buffer.from('474946383961010001000000002c00000000010001000002003b', 'hex'),
    edit: false,
    read: true,
  },
  'utf16.txt': { bytes: utf16le('hello\n'), edit: false, read: true },
  // Text in an older encoding: readable, never writable.
  'legacy.csv': { bytes: latin1('name,city\nJos\xe9,M\xe1laga\n'), edit: false, read: true },
  'legacy.md': {
    bytes: latin1('# Caf\xe9\n\nJos\xe9 was here\n\nline ^blk1\n'),
    edit: false,
    read: true,
  },
  'streams.pdf': { bytes: latin1('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n%%EOF\n'), edit: false, read: true },
  // UTF-8 text, whatever the name says.
  'board.canvas': { bytes: Buffer.from('{"nodes":[],"edges":[]}'), edit: true, read: true },
  'view.base': { bytes: Buffer.from('filters:\n  and: []\n'), edit: true, read: true },
  'data.csv': { bytes: Buffer.from('a,b\né,2\n'), edit: true, read: true },
  'icon.svg': {
    bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>\n'),
    edit: true,
    read: true,
  },
  'app.ts': { bytes: Buffer.from('export const a = 1;\n'), edit: true, read: true },
  'plain.pdf': { bytes: Buffer.from('%PDF-1.4\n%%EOF\n'), edit: true, read: true },
  'marked.csv': {
    bytes: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('a,b\né,2\n')]),
    edit: true,
    read: true,
  },
  'empty.txt': { bytes: Buffer.alloc(0), edit: true, read: true },
  LICENSE: { bytes: Buffer.from('MIT\n'), edit: true, read: true },
  'replacement.md': { bytes: Buffer.from('# A\n\nliteral \ufffd here\n'), edit: true, read: true },
  // Only bytes that don't decode are lost from a note, so a NUL alone doesn't stop an edit.
  'nul.md': { bytes: Buffer.from('a\0b\n'), edit: true, read: true },
  // A note is always shown, as Obsidian shows it.
  'image.md': {
    bytes: Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
    edit: false,
    read: true,
  },
} satisfies Record<string, FileSample>;

export type FileName = keyof typeof FILES;
