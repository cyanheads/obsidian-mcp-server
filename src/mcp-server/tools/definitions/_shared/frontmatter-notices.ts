/**
 * @fileoverview What the tools say about a note's properties that a result
 * alone would hide: a name that has another spelling on the note, and a YAML
 * block Obsidian can't read.
 * @module mcp-server/tools/definitions/_shared/frontmatter-notices
 */

import { describeSpellings, readFrontmatter } from '@/services/obsidian/frontmatter-editor.js';
import type { NoteJson } from '@/services/obsidian/types.js';
import { inlineCode } from './markdown.js';

/** `spellings` in code spans, as the end of a sentence: "`status`, which differs only in letter case". */
export function codeSpellings(spellings: readonly string[]): string {
  return describeSpellings(spellings, inlineCode);
}

/** Notice for a write that gave the note a property `key` beside `others`, the names that differ from it only in letter case; `undefined` when there are none. */
export function createdBesideNotice(key: string, others: readonly string[]): string | undefined {
  if (others.length === 0) return;
  return `The note also has ${codeSpellings(others)}. Names match exactly, so ${inlineCode(key)} is a separate property. If one was meant, delete the other with \`obsidian_manage_frontmatter\`.`;
}

/**
 * The parser's reason when the note has properties that Obsidian can't read, so
 * their absence from `frontmatter` doesn't mean the note has none. `undefined`
 * when Obsidian returned any property, and for a note with no block, an empty
 * one, or prose between two `---` lines.
 */
export function unreadableFrontmatter({ content, frontmatter }: NoteJson): string | undefined {
  if (Object.keys(frontmatter).length > 0) return;
  const read = readFrontmatter(content);
  return read.state === 'unreadable' ? read.problem : undefined;
}

/** Notice for a result that leaves out what {@link unreadableFrontmatter} finds; `undefined` when it finds nothing. */
export function unreadableFrontmatterNotice(note: NoteJson): string | undefined {
  if (unreadableFrontmatter(note) === undefined) return;
  return 'The block between the `---` lines at the top of this note is not valid YAML, so Obsidian reads no properties from it, and any properties and tags in it are missing from this result. To repair it, read the note with `obsidian_get_note` (`format: "content"`) and edit the block with `obsidian_replace_in_note` (`scope: "frontmatter"`).';
}
