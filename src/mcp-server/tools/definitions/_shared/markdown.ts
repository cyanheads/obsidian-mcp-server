/**
 * @fileoverview Code-span encoding for the values `format()` and enrichment
 * notices show as code — paths, tags, keys, command IDs, regexes, search terms.
 * Free text outside a span goes through the framework's `escapeMarkdownInline`.
 * @module mcp-server/tools/definitions/_shared/markdown
 */

import { escapeMarkdownInline, markdown } from '@cyanheads/mcp-ts-core/utils';

/**
 * `value` as an inline code span whose delimiter outgrows its longest backtick
 * run, so a value the tool did not author reads back byte-identical under a
 * CommonMark parse and cannot close the span early. A line break inside reads
 * back as a space.
 */
export function inlineCode(value: string): string {
  return markdown().inlineCode(value).build();
}

/**
 * Note or search text quoted inside a line: a code span, or escaped text when it
 * holds a line break, which a code span would read back as a space.
 */
export function inlineLiteral(value: string): string {
  return /[\r\n]/.test(value) ? escapeMarkdownInline(value) : inlineCode(value);
}
