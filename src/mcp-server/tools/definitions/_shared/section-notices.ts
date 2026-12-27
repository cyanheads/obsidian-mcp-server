/**
 * @fileoverview What the tools that write one section of a note say about it
 * beyond the result.
 * @module mcp-server/tools/definitions/_shared/section-notices
 */

import type { SectionWrite } from '@/services/obsidian/obsidian-service.js';
import { createdBesideNotice } from './frontmatter-notices.js';
import { inlineCode } from './markdown.js';

/**
 * Notice for a write to the section `target`: a property created beside another
 * spelling of its name, or a block whose ID Obsidian's links find elsewhere.
 * `undefined` when neither holds.
 */
export function sectionWriteNotice(
  target: string,
  { linkedElsewhere, otherSpellings }: Pick<SectionWrite, 'linkedElsewhere' | 'otherSpellings'>,
): string | undefined {
  if (!linkedElsewhere) return createdBesideNotice(target, otherSpellings);
  return `The note has ${inlineCode(`^${target}`)} more than once, letter case ignored. This write went to the block that \`obsidian_get_note\` returns for it, while a link to the ID opens the last one Obsidian indexes. To tell them apart, give one another ID with \`obsidian_replace_in_note\`.`;
}
