/**
 * @fileoverview Which files a tool may treat as text. The Local REST API
 * decodes any file as UTF-8 on request, and an edit writes that text back, so a
 * file that isn't UTF-8 comes out with U+FFFD in place of every byte that did
 * not decode. These rules judge a file by its bytes: the plugin's
 * `Content-Type` can't, since it reports `.ts` as `video/mp2t` and `.canvas` as
 * `false`.
 *
 * - An edit needs valid UTF-8 and, outside `.md`, no NUL byte: a small GIF or
 *   UTF-16 text can be valid UTF-8, and NUL is what gives them away.
 * - A read refuses only bytes that fail both ways. Text in an older encoding
 *   has no NUL, so it is still shown, U+FFFD where a byte did not decode.
 * - A YAML block or a `#tag` goes in a Markdown file, or in one that already
 *   opens with a YAML block.
 *
 * @module services/obsidian/file-text
 */

import { isUtf8 } from 'node:buffer';
import { type McpError, validationError } from '@cyanheads/mcp-ts-core/errors';
import { splice } from './frontmatter-editor.js';

/** What the bytes of a file, or the text decoded from them, say about it. */
export interface TextTraits {
  /** A NUL is in there. Decoding keeps it, so bytes and text agree. */
  nul: boolean;
  /** Every byte decodes. */
  validUtf8: boolean;
}

/** A file read from disk, as the text an edit works on. */
export interface FileText {
  /**
   * The file opens with a UTF-8 byte-order mark. `text` leaves it out, and
   * whatever writes the file has to put it back: without it, Excel reads a
   * `.csv` in the system's own encoding. Always false for `.md`, where Obsidian
   * drops the mark itself when it saves the note.
   */
  byteOrderMark: boolean;
  /** The entity tag of the bytes, for `If-Match`. Absent before plugin 5.5.0, whose tags are weak and match nothing. */
  etag?: string;
  /** Of the bytes on disk, the mark included. */
  sizeInBytes: number;
  text: string;
}

const BYTE_ORDER_MARK = [0xef, 0xbb, 0xbf] as const;

/** The traits of a file's bytes, and whether they open with a UTF-8 byte-order mark. */
export function byteTraits(bytes: Uint8Array): TextTraits & { byteOrderMark: boolean } {
  return {
    byteOrderMark: BYTE_ORDER_MARK.every((byte, i) => bytes[i] === byte),
    nul: bytes.includes(0),
    validUtf8: isUtf8(bytes),
  };
}

/**
 * The traits of a file seen only as decoded text. `validUtf8: false` means a
 * U+FFFD is in it, which is a byte that did not decode or one that was written
 * there: only the bytes can tell.
 */
export function textTraits(text: string): TextTraits {
  return { nul: text.includes('\0'), validUtf8: !text.includes('\ufffd') };
}

/** True for a path ending in `.md`, in any letter case: a note to Obsidian. */
export function isMdPath(path: string): boolean {
  return /\.md$/i.test(path);
}

/** True when an edit of the file would lose bytes, or would treat a binary file as text. */
export function refusesEdit(path: string, { nul, validUtf8 }: TextTraits): boolean {
  return !validUtf8 || (nul && !isMdPath(path));
}

/** True when the file has no text to show. A `.md` file always does: it is shown as Obsidian shows it. */
export function refusesRead(path: string, { nul, validUtf8 }: TextTraits): boolean {
  return !validUtf8 && nul && !isMdPath(path);
}

/** The `not_text` failure of a call refused by {@link refusesEdit} or {@link refusesRead}. */
export function notTextError(path: string, { nul }: TextTraits, action: 'edit' | 'read'): McpError {
  const holds = nul
    ? 'NUL bytes, as images, PDFs, other binary files, and UTF-16 text do'
    : 'bytes that do not decode, as text saved in an older encoding such as Latin-1 does';
  const damage = nul ? 'ruin it' : 'replace each one with U+FFFD';
  const outcome =
    action === 'read'
      ? 'There is no text to return.'
      : `An edit would ${damage}, so nothing was written.`;
  return validationError(`${path} is not UTF-8 text: it holds ${holds}. ${outcome}`, {
    path,
    reason: 'not_text',
  });
}

/** True for a file that may hold a YAML block or a `#tag`: a Markdown file, or one that already opens with a YAML block. */
export function takesMarkdown(path: string, text: string): boolean {
  return /\.(?:md|markdown|mdx|qmd|rmd)$/i.test(path) || splice(text).hasFrontmatter;
}

/**
 * Throw `not_markdown` when a property or a tag has no place in the file
 * ({@link takesMarkdown}). For a call that would add one; changing or removing
 * what is there needs no check.
 */
export function assertTakesMarkdown(path: string, text: string): void {
  if (takesMarkdown(path, text)) return;
  throw validationError(
    `${path} is not a Markdown file and has no YAML block, so a property or a tag does not belong in it. Nothing was written.`,
    { path, reason: 'not_markdown' },
  );
}
