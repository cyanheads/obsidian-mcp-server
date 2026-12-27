/**
 * @fileoverview The block a `^id` names, and the edits a section write makes to
 * it. A read returns the block through its ID, and a write changes the block
 * less its ID, so the two always cover the same text.
 *
 * The plugin finds a block by searching the note for the raw text of `marked`'s
 * tokens. That misses a list item inside another item, whose raw text has lost
 * its indentation, and the plugin then takes the whole top-level item around it.
 * An ID on its own line it gives to the last token it could find above: one
 * item of a nested list, an image, or the block before an HTML block. So each
 * block says which markdown-patch formats edit exactly its text. Where none
 * does, `editBlock` makes the edit to the note's own text.
 * @module services/obsidian/block-reference
 */

import type { Tokens } from 'marked';
import { lexBody, lineBreaks, pluginBody, type TopLevelToken } from './body-scan.js';
import { splice } from './frontmatter-editor.js';
import type { PatchFormat } from './patch-instruction.js';
import type { PatchInstruction } from './types.js';

/** A block with an ID. Offsets are into the note. */
export interface BlockReference {
  /**
   * Where the block's text ends: before the ID and the spaces ahead of it, or,
   * for an ID on a line of its own with a blank line above, at the end of the
   * block above.
   */
  end: number;
  /** End of the line the ID is on, its line ending left out. */
  lineEnd: number;
  /**
   * A link to the ID opens another place in Obsidian: the last block or heading
   * that ends in the ID after a space, in any letter case. One inside an
   * Obsidian comment (`%%`) counts here, though Obsidian skips it.
   */
  linkedElsewhere: boolean;
  /**
   * False when the ID names no block a write can reach: it is on a heading's
   * line, in HTML, or in the middle of a paragraph. A read still returns the
   * text up to it.
   */
  named: boolean;
  /**
   * The lines of the block hold more than the block, so it can't be taken out
   * with them: the ID is in a blockquote, on a later paragraph of a list item,
   * or on an item with more below the ID or its parent's marker ahead of its
   * own. An item of a nested list that has its lines to itself is not nested.
   */
  nested: boolean;
  /** The markdown-patch formats whose block write changes exactly `start` to `end`. */
  plugin: readonly PatchFormat[];
  /** The ID is in the note again, on another block when this one is `named`. This is the first of them. */
  repeated: boolean;
  /**
   * Where the block starts. For an item of a nested list that is its marker,
   * past the indentation. For an ID on a line of its own with a heading or
   * nothing above, the block has no text, and starts and ends at that line.
   */
  start: number;
  /** `end` is the start of the ID's own line, so text that goes in there needs a line break after it. */
  tight: boolean;
}

/**
 * List levels followed down to the item that has an ID. Each costs a lex of the
 * item that holds the next. Below the last one, an item counts as the text of
 * the item at that level.
 */
const MAX_ITEM_DEPTH = 100;

/** A token, and the line of the body it starts on. */
interface PlacedToken {
  line: number;
  raw: string;
  type: string;
}

/** The list item a scan is inside. */
interface EnclosingItem {
  /** 1 for an item of a top-level list. */
  depth: number;
  lastLine: number;
  line: number;
  raw: string;
}

/** One place the ID is written at the end of a line. */
interface Occurrence {
  /** The block above an ID that opens its own token, when there is one. */
  above: PlacedToken | undefined;
  /**
   * Whether the ID ends its block, as one that names a block has to. On its own,
   * a heading or HTML is no such block. Inside a list item the item is.
   */
  ends: boolean;
  /** The token the ID is in. */
  holder: PlacedToken;
  item: EnclosingItem | undefined;
  line: number;
  /** Whether a link to the ID could open this place in Obsidian. */
  linkable: boolean;
  /** Whether a space or a line start is ahead of the `^`, which Obsidian asks for and the plugin doesn't. */
  spaced: boolean;
}

/**
 * The block `id` names in `note`, or `undefined` when no line ends in `^id`
 * outside code. The first ID that names a block to Obsidian wins, then the
 * first that does to the plugin alone (`text^id`), then any other line that
 * ends in the ID (`named: false`).
 */
export function findBlock(note: string, id: string): BlockReference | undefined {
  const needle = `^${id}`;
  if (!note.includes(needle)) return;
  const { normalized, at } = pluginBody(note);
  const lines = normalized.split('\n');
  const bodyStart = splice(note).raw.length;
  const tokens = lexBody(normalized).tokens.filter(({ offset }) => at(offset) >= bodyStart);
  const textOf = (line: number) => lines[line] ?? '';
  const anyCase = [...occurrences(tokens, normalized, 0, needle.toLowerCase())];
  const found = anyCase.filter(({ line }) => textOf(line).trimEnd().endsWith(needle));
  const chosen =
    found.find(({ ends, spaced }) => ends && spaced) ?? found.find(({ ends }) => ends) ?? found[0];
  if (!chosen) return;

  let lineStart = 0;
  const starts = lines.map((line) => {
    const start = lineStart;
    lineStart += line.length + 1;
    return start;
  });
  const offsetOf = (line: number, column: number) => at((starts[line] ?? 0) + column);
  const place = placeOf(chosen, needle, offsetOf, textOf);
  /** 1.x compares `\n` tokens with the note as it is, so with `\r` in it a block is missed or misplaced. */
  const plugin = note.includes('\r')
    ? place.plugin.filter((format) => format !== '1')
    : place.plugin;
  return {
    ...place,
    plugin,
    named: chosen.ends,
    linkedElsewhere:
      (anyCase.findLast(({ linkable }) => linkable)?.line ?? chosen.line) !== chosen.line,
    lineEnd: offsetOf(chosen.line, textOf(chosen.line).length),
    repeated: found.filter(({ ends }) => ends === chosen.ends).length > 1,
  };
}

/** Where the block of one occurrence lies, and who can edit it. */
function placeOf(
  { above, holder, item, line }: Occurrence,
  needle: string,
  offsetOf: (line: number, column: number) => number,
  textOf: (line: number) => string,
): Omit<BlockReference, 'lineEnd' | 'linkedElsewhere' | 'named' | 'repeated'> {
  const idLine = textOf(line);
  const alone = idLine.trim() === needle;
  const beforeId = alone ? 0 : idLine.slice(0, idLine.lastIndexOf(needle)).trimEnd().length;
  /** An item's own first line, or any token inside one, starts past what comes before it on the line. */
  const startOf = (token: PlacedToken, inside: boolean) =>
    offsetOf(token.line, inside ? columnOf(textOf(token.line), token.raw) : 0);

  const opensToken = holder.line === line && firstLine(holder.raw).trim() === needle;
  if (opensToken && above && (item || above.type !== 'heading')) {
    const lastLine = above.line + lineBreaks(above.raw.trimEnd());
    return {
      start: startOf(above, item !== undefined),
      end: offsetOf(lastLine, textOf(lastLine).length),
      nested: item !== undefined,
      plugin: !item && isOneTarget(above) ? ['2'] : [],
      tight: false,
    };
  }
  const end = offsetOf(line, beforeId);
  if (!item) {
    /** An ID with no block of its own to name: `start` is its line. */
    if (opensToken) return { start: end, end, nested: false, plugin: [], tight: true };
    return {
      start: startOf(holder, false),
      end,
      nested: holder.type === 'blockquote',
      plugin: ['1', '2'],
      tight: alone,
    };
  }
  /** The ID ends the first paragraph of the item, so the item is the block. */
  const isItem = holder.line === item.line || !above;
  const endsItem = isItem && item.lastLine === line;
  const topLevel = item.depth === 1;
  const ahead = topLevel ? '' : textOf(item.line).slice(0, columnOf(textOf(item.line), item.raw));
  return {
    start: isItem ? startOf({ ...item, type: 'list_item' }, !topLevel) : startOf(holder, true),
    end,
    nested: !endsItem || ahead.trim() !== '' || item.depth === MAX_ITEM_DEPTH,
    plugin: endsItem && topLevel ? ['2'] : [],
    tight: alone,
  };
}

/**
 * Whether markdown-patch 2.0 gives an ID on its own line to all of the block above it.
 * It takes the last token it finds there, so not when that block holds others:
 * the items of a list, the paragraphs of a quote, an image in a paragraph. It
 * passes over HTML and rules, to the block before them.
 */
function isOneTarget({ raw, type }: PlacedToken): boolean {
  return type === 'code' || ((type === 'paragraph' || type === 'table') && !raw.includes('!['));
}

/**
 * Every line that ends in `needle` in `tokens`, in order, those in code left
 * out. `needle` is in lower case, and the note's letter case is ignored. `tokens` were lexed from `text`, whose first line is line `firstLine` of
 * the body: the body itself, or the content of `item`, which has the same lines
 * less their indentation.
 */
function* occurrences(
  tokens: readonly TopLevelToken[],
  text: string,
  firstLine: number,
  needle: string,
  item?: EnclosingItem,
): Generator<Occurrence> {
  let above: PlacedToken | undefined;
  let line = firstLine;
  let cursor = 0;
  for (const { token, offset } of tokens) {
    if (token.type === 'space') continue;
    line += lineBreaks(text.slice(cursor, offset));
    cursor = offset;
    /** What the token covers. The `raw` of a quote that runs on without its `>` can hold other text. */
    const raw = text.slice(offset, offset + token.raw.length);
    const placed: PlacedToken = { line, raw, type: token.type };
    if (token.type !== 'code' && raw.toLowerCase().includes(needle)) {
      if (token.type === 'list') {
        yield* inList(token as Tokens.List, line, needle, (item?.depth ?? 0) + 1);
      } else {
        yield* inToken(placed, above, needle, item);
      }
    }
    above = placed;
  }
}

function* inList(
  list: Tokens.List,
  firstLine: number,
  needle: string,
  depth: number,
): Generator<Occurrence> {
  let line = firstLine;
  for (const { raw, text } of list.items) {
    if (raw.toLowerCase().includes(needle)) {
      const item = { depth, line, raw, lastLine: line + lineBreaks(raw.trimEnd()) };
      if (depth < MAX_ITEM_DEPTH) {
        yield* occurrences(lexBody(text, true).tokens, text, line, needle, item);
      } else {
        yield* inToken({ line, raw, type: 'text' }, undefined, needle, item);
      }
    }
    line += lineBreaks(raw);
  }
}

function* inToken(
  holder: PlacedToken,
  above: PlacedToken | undefined,
  needle: string,
  item: EnclosingItem | undefined,
): Generator<Occurrence> {
  const rows = holder.raw.trimEnd().split('\n');
  for (const [k, row] of rows.entries()) {
    const text = row.trimEnd();
    if (!text.toLowerCase().endsWith(needle)) continue;
    const spaced = /^$|\s$/.test(text.slice(0, -needle.length).slice(-1));
    const isQuote = holder.type === 'blockquote';
    const isLast = k === rows.length - 1;
    const isBlock = item !== undefined || /^(?:paragraph|table|text)$/.test(holder.type);
    /** In a quote, a line with nothing but its markers ends a paragraph. */
    const endsText = isLast || (isQuote && /^[\s>]*$/.test(rows[k + 1] as string));
    yield {
      above,
      ends: isQuote || (isLast && isBlock),
      holder,
      item,
      line: holder.line + k,
      linkable: spaced && endsText && (isQuote || isBlock || holder.type === 'heading'),
      spaced,
    };
  }
}

function firstLine(text: string): string {
  const end = text.indexOf('\n');
  return end === -1 ? text : text.slice(0, end);
}

/**
 * Where in `line` of the note a token inside a list item starts, from the
 * token's `raw` text. `marked` strips an item's indentation and markers and
 * rewrites tabs as spaces, so only the characters that aren't whitespace match:
 * as many as the token's first line has, counted from the end of `line`.
 */
function columnOf(line: string, raw: string): number {
  let left = firstLine(raw).replace(/\s+/g, '').length;
  let column = line.length;
  while (left > 0 && column > 0) {
    if (!/\s/.test(line[--column] as string)) left--;
  }
  return column;
}

/** A write to a block's text. */
type BlockOperation = PatchInstruction['operation'];

/**
 * `content` as it goes into `block`. A read ends with the ID, so a `replace`
 * whose content ends with it too would write it twice: it is left out. Content
 * that lands directly above the ID's own line is closed with a line break.
 */
export function blockContent(
  block: BlockReference,
  id: string,
  operation: BlockOperation,
  content: string,
): string {
  const text = operation === 'replace' ? withoutId(content, id) : content;
  const meetsId = operation !== 'prepend' || block.start === block.end;
  return block.tight && meetsId && text !== '' && !/[\r\n]$/.test(text) ? `${text}\n` : text;
}

function withoutId(content: string, id: string): string {
  const text = content.trimEnd();
  if (!text.endsWith(`^${id}`)) return content;
  const kept = text.slice(0, -id.length - 1);
  return kept === '' || /\s$/.test(kept) ? kept.trimEnd() : content;
}

/** Whether `content` is what a read of `block` returns, line endings and the space at its end aside. */
export function isBlockAsRead(note: string, block: BlockReference, content: string): boolean {
  return (
    lineFeeds(note.slice(block.start, block.lineEnd)).trimEnd() === lineFeeds(content).trimEnd()
  );
}

/** Whether `block` already holds `content`, which an append or a prepend is refused for. */
export function blockHolds(note: string, block: BlockReference, content: string): boolean {
  const text = lineFeeds(content).trim();
  return text !== '' && lineFeeds(note.slice(block.start, block.end)).includes(text);
}

/** `note` with `content` (`blockContent`) written to `block` as given, in the note's own line endings. */
export function editBlock(
  note: string,
  block: BlockReference,
  operation: BlockOperation,
  content: string,
): string {
  const from = operation === 'append' ? block.end : block.start;
  const to = operation === 'prepend' ? block.start : block.end;
  const text = lineFeeds(content).replaceAll('\n', note.includes('\r\n') ? '\r\n' : '\n');
  return note.slice(0, from) + text + note.slice(to);
}

function lineFeeds(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}
