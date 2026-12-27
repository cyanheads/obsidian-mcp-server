/**
 * @fileoverview Renaming and deleting a heading or a block by its address, in
 * the note's own text. The plugin isn't asked to: 4.x has neither operation,
 * the later versions misplace every heading below a repeated link definition,
 * and their `delete` runs the text above and below a block together.
 *
 * A `delete` compares the blocks of the note before and after, so whatever
 * Markdown would make of the lines that come to meet, every other block still
 * reads as it did, or the result says that two of them were joined, or that the
 * rest of the note went into or out of an Obsidian comment.
 * @module services/obsidian/section-change
 */

import type { Tokens } from 'marked';
import { type BlockReference, findBlock } from './block-reference.js';
import { lexBody, lineBreaks, normalizeLineEndings } from './body-scan.js';
import { afterLineBreak, lineStart, skipBlanks, splice } from './frontmatter-editor.js';
import { closingOf, headingPaths, scanHeadings } from './section-extractor.js';

/** A section `changeSection` takes: not a property, which `editProperty` changes. */
export interface ChangeableSection {
  /** A heading's full `::`-joined path, or a block ID. */
  target: string;
  type: 'heading' | 'block';
}

/** `content` is the new heading text, or the new block ID. */
export type SectionChange = { operation: 'rename'; content: string } | { operation: 'delete' };

/** Why a change was refused. `problem` completes a sentence that says what can't be done. */
export type SectionRefusal =
  /** `candidates` are the full paths that end in the one asked for. */
  | { reason: 'section_target_missing'; candidates: string[] }
  /** `candidates` has the path once per heading that has it, and is empty for a block. */
  | { reason: 'ambiguous_section'; candidates: string[] }
  | { reason: 'invalid_name'; problem: string }
  | { reason: 'nested_block'; problem: string };

/** The note with the change made, or why it was refused. */
export type ChangedSection =
  | {
      ok: true;
      content: string;
      /**
       * After a `delete`, the text below the section was in an Obsidian comment
       * (`%% … %%`) and no longer is, or the other way round: one end of the
       * comment went with the section.
       */
      cutsComment: boolean;
      /**
       * After a `delete`, Markdown reads what was above and below the section as
       * one block, a blank line between them or not: two lists, most often.
       */
      joined: boolean;
      /** The section's address after the change. */
      target: string;
    }
  | ({ ok: false } & SectionRefusal);

/** Rename or delete one section of `note`. A heading is found by its full path only. */
export function changeSection(
  note: string,
  section: ChangeableSection,
  change: SectionChange,
): ChangedSection {
  return section.type === 'heading'
    ? changeHeading(note, section.target, change)
    : changeBlock(note, section.target, change);
}

function changeHeading(note: string, path: string, change: SectionChange): ChangedSection {
  const headings = scanHeadings(note);
  const paths = headingPaths(headings);
  /** The scan ends the properties where the plugin does, and can read a YAML comment as a heading. */
  const bodyStart = splice(note).raw.length;
  const found = headings.flatMap((heading, index) =>
    paths[index] === path && heading.start >= bodyStart ? [{ heading, index }] : [],
  );
  const [first] = found;
  if (!first) {
    const nested = paths.filter((other) => other.endsWith(`::${path}`));
    return { ok: false, reason: 'section_target_missing', candidates: [...new Set(nested)] };
  }
  if (found.length > 1) {
    return { ok: false, reason: 'ambiguous_section', candidates: found.map(() => path) };
  }
  const { heading, index } = first;
  if (change.operation === 'delete') {
    const end = closingOf(headings, index)?.start ?? note.length;
    return withoutLines(note, path, heading.start, end);
  }
  const named = headingName(change.content);
  if ('problem' in named) return { ok: false, reason: 'invalid_name', ...named };
  const renamed = headingPaths(headings.with(index, { ...heading, text: named.name }));
  const shared = newlyShared(paths, renamed);
  if (shared !== undefined) {
    const problem = `two headings of the note would then have the full path '${shared}'`;
    return { ok: false, reason: 'invalid_name', problem };
  }
  const [lineEnding] = /(?:\r\n|\r|\n)?$/.exec(note.slice(heading.start, heading.end)) as [string];
  const line = `${'#'.repeat(heading.level)} ${named.name}${lineEnding}`;
  return {
    ok: true,
    content: note.slice(0, heading.start) + line + note.slice(heading.end),
    cutsComment: false,
    joined: false,
    target: renamed[index] as string,
  };
}

/**
 * The text a heading gets when it is renamed to `content`, or why it can't have
 * it. `content` is a name, or a whole `#` line, whose level is dropped. The name
 * has to read back as written: `Learn #` would come back as `Learn`, and no
 * later call could address the section.
 */
function headingName(content: string): { name: string } | { problem: string } {
  const given = content.trim();
  if (/[\r\n]/.test(given)) return { problem: 'it spans more than one line' };
  const [line] = /^#{1,6}(?:[ \t]|$)/.test(given) ? scanHeadings(given) : [];
  const name = line?.text ?? given;
  if (name === '') return { problem: 'it is empty' };
  const [readBack] = scanHeadings(`## ${name}`);
  if (readBack?.text === name) return { name };
  return {
    problem: readBack
      ? `Markdown reads '## ${name}' as the heading '${readBack.text}'`
      : `Markdown does not read '## ${name}' as a heading`,
  };
}

/** The first path two headings share in `after` and did not in `before`. Both list the same headings, in order. */
function newlyShared(before: readonly string[], after: readonly string[]): string | undefined {
  const first = new Map<string, number>();
  for (const [index, path] of after.entries()) {
    const other = first.get(path);
    if (other === undefined) first.set(path, index);
    else if (before[other] !== before[index]) return path;
  }
  return;
}

function changeBlock(note: string, id: string, change: SectionChange): ChangedSection {
  const block = findBlock(note, id);
  if (!block) return { ok: false, reason: 'section_target_missing', candidates: [] };
  if (isShared(note, block, id)) {
    return { ok: false, reason: 'ambiguous_section', candidates: [] };
  }
  if (change.operation === 'delete') {
    if (!block.named || block.nested) {
      const problem = headingIds(note).includes(id)
        ? "the ID is on a heading's line, so delete that heading by its full path instead"
        : SHARES_LINES;
      return { ok: false, reason: 'nested_block', problem };
    }
    const from = lineStart(note, block.start);
    const below = afterLineBreak(note, lastLineEnd(note, block));
    /** One of the two blank lines around the block goes with it. */
    const to = followsBlank(note, from) ? afterBlankLine(note, below) : below;
    return withoutLines(note, id, from, to);
  }
  const name = change.content.trim().replace(/^\^/, '');
  if (!/^[A-Za-z0-9-]+$/.test(name)) {
    const problem =
      name === '' ? 'it is empty' : 'a block ID can hold only ASCII letters, digits, and hyphens';
    return { ok: false, reason: 'invalid_name', problem };
  }
  const end = note.slice(0, block.lineEnd).trimEnd().length;
  const content = note.slice(0, end - id.length) + name + note.slice(end);
  /** Obsidian compares IDs without letter case. Folding A to Z alone keeps every offset. */
  const folded = content.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  const readBack = findBlock(folded, name.toLowerCase());
  const lineEnd = block.lineEnd + name.length - id.length;
  if (readBack?.lineEnd !== lineEnd || isShared(folded, readBack, name.toLowerCase())) {
    const problem =
      'another block of the note has that ID, and letter case does not tell IDs apart';
    return { ok: false, reason: 'invalid_name', problem };
  }
  return { ok: true, content, cutsComment: false, joined: false, target: name };
}

/** Whether the note has the ID of `block` a second time, a heading's line counted, as Obsidian does. */
function isShared(note: string, block: BlockReference, id: string): boolean {
  return block.repeated || (block.named && headingIds(note).includes(id));
}

/** The block IDs that end a heading's line. */
function headingIds(note: string): string[] {
  return scanHeadings(note).flatMap(({ text }) => /(?:^|\s)\^([^\s^]+)$/.exec(text)?.[1] ?? []);
}

/**
 * Where the last line of `block` ends. A second ID on a line of its own right
 * below names the same block, so it goes too: left behind, it would name the
 * block above.
 */
function lastLineEnd(note: string, { lineEnd, start }: BlockReference): number {
  const below = note.slice(lineEnd);
  const next = below.trimStart();
  const line = /^\^([^\s^]+)[^\S\r\n]*(?=[\r\n]|$)/.exec(next);
  const second = line && findBlock(note, line[1] as string);
  return second?.named && second.start >= start ? second.lineEnd : lineEnd;
}

const SHARES_LINES = 'it shares its lines with other text of the note';

/**
 * `note` without the section `target`: its lines from the offset `from` up to
 * `to`, each the start of a line or the end of the note. The lines that come to
 * meet get as little between them as keeps every other block as it was: nothing,
 * or a blank line. Where that isn't enough (`joined`), as between two lists, or a
 * list and indented code, they keep the blank line: only text or markup nobody
 * asked for would part them. Refused when a block is only partly on those lines.
 */
function withoutLines(note: string, target: string, from: number, to: number): ChangedSection {
  const { body, raw } = splice(note);
  const blocks = blocksOf(normalizeLineEndings(body).normalized, 0);
  const lineOf = (offset: number) =>
    lineBreaks(normalizeLineEndings(note.slice(raw.length, offset)).normalized);
  const cut = { first: lineOf(from), last: lineOf(from + note.slice(from, to).trimEnd().length) };
  if (!isWhole(blocks, cut)) return { ok: false, reason: 'nested_block', problem: SHARES_LINES };

  const below = note.slice(to);
  if (below.trim() === '') {
    const content = endedAt(note, from);
    return { ok: true, content, cutsComment: false, joined: false, target };
  }
  const above = note.slice(0, from);
  const cutsComment =
    note.slice(from, to).includes('%%') &&
    isInComment(note, to) !== isInComment(above + below, from);
  const lineEnding = note.includes('\r\n') ? '\r\n' : '\n';
  for (const gap of ['', lineEnding]) {
    const content = above + gap + below;
    const after = splice(content);
    const left = blocksOf(normalizeLineEndings(after.body).normalized, 0);
    if (after.raw === raw && isSameLess(blocks, left, cut)) {
      return { ok: true, content, cutsComment, joined: false, target };
    }
  }
  const apart = followsBlank(note, from) || afterBlankLine(note, to) > to;
  const content = above + (apart ? '' : lineEnding) + below;
  return { ok: true, content, cutsComment, joined: true, target };
}

/**
 * A line that opens something Obsidian reads on past it: fenced code, display
 * math, or a comment. A `%%` with a second one on its line, three in a row, or
 * one further into a line, a list item, or a quote hides no later block.
 */
const SPAN_OPENER =
  /^ {0,3}(?:(?<fence>`{3,}(?=[^`\r\n]*$)|~{3,})|(?<math>\$\$)(?!.*\$\$)|%%(?!%)(?!.*%%))/gm;

/**
 * Whether the line that starts at `offset` is in an Obsidian comment. `marked`
 * doesn't know them, and the plugin lists the headings in one like any other.
 */
function isInComment(note: string, offset: number): boolean {
  const opener = new RegExp(SPAN_OPENER);
  opener.lastIndex = splice(note).raw.length;
  for (let open = opener.exec(note); open && open.index < offset; open = opener.exec(note)) {
    const { fence, math } = open.groups as { fence?: string; math?: string };
    const past = opener.lastIndex;
    const end = fence ? fenceEnd(note, past, fence) : note.indexOf(math ?? '%%', past) + 2;
    if (end < past || end > offset) return !fence && !math;
    opener.lastIndex = end;
  }
  return false;
}

/** The offset past the line that closes the code `fence` opened, looked for from `from` on, or -1. */
function fenceEnd(note: string, from: number, fence: string): number {
  const closer = /^ {0,3}(`{3,}|~{3,})[ \t]*$/gm;
  closer.lastIndex = from;
  for (let line = closer.exec(note); line; line = closer.exec(note)) {
    if (line[1]?.startsWith(fence)) return closer.lastIndex;
  }
  return -1;
}

/** `note` up to the line that starts at `offset`, blank lines above it left out, with a final line break if `note` has one. */
function endedAt(note: string, offset: number): string {
  let end = offset;
  while (end > 0 && followsBlank(note, end)) end = lineAbove(note, end).start;
  const kept = note.slice(0, end);
  return /[\r\n]$/.test(note) ? kept : kept.replace(/(?:\r\n|\r|\n)$/, '');
}

/** Lines of a note's body, `first` to `last`, counted from 0. */
interface Lines {
  first: number;
  last: number;
}

/** A top-level block, a list, or an item of one. */
interface PlacedBlock extends Lines {
  /** The content of a list item. */
  inner?: string;
  items?: PlacedBlock[];
  raw: string;
  type: string;
}

/** Whether the lines of `cut` hold whole blocks: none at any depth of a list is partly on them. */
function isWhole(blocks: readonly PlacedBlock[], cut: Lines): boolean {
  return blocks.every((block) => {
    if (isWithin(block, cut) || isOutside(block, cut)) return true;
    const parts = partsOf(block);
    return parts !== undefined && isWhole(parts, cut);
  });
}

function isWithin({ first, last }: Lines, cut: Lines): boolean {
  return first >= cut.first && last <= cut.last;
}

function isOutside({ first, last }: Lines, cut: Lines): boolean {
  return last < cut.first || first > cut.last;
}

/** Whether `after` is `before` less the blocks on the lines of `cut`, at any depth of a list. */
function isSameLess(
  before: readonly PlacedBlock[],
  after: readonly PlacedBlock[],
  cut: Lines,
): boolean {
  const kept = before.filter((block) => !isWithin(block, cut));
  return (
    kept.length === after.length &&
    kept.every((block, i) => {
      const other = after[i] as PlacedBlock;
      if (block.type !== other.type) return false;
      if (isOutside(block, cut)) return block.raw.trim() === other.raw.trim();
      return isSameLess(partsOf(block) ?? [], partsOf(other) ?? [], cut);
    })
  );
}

/** The items of a list, or the blocks in an item. No other block has parts. */
function partsOf({ first, inner, items }: PlacedBlock): PlacedBlock[] | undefined {
  return items ?? (inner === undefined ? undefined : blocksOf(inner, first));
}

/**
 * The blocks of `text`, whose first line is line `firstLine` of the body, a
 * definition `marked` drops included. The content of a list item is read as a
 * body is, as Obsidian reads it: `marked` itself starts a list at a `2.` right
 * below text there, which Obsidian takes for more of that text.
 */
function blocksOf(text: string, firstLine: number): PlacedBlock[] {
  const { dropped, tokens } = lexBody(text);
  const spans = [
    ...dropped.map(({ offset, raw }) => ({
      offset,
      length: raw.length,
      type: 'def',
      list: undefined,
    })),
    ...tokens.map(({ offset, token }) => ({
      offset,
      length: token.raw.length,
      type: token.type,
      list: token.type === 'list' ? (token as Tokens.List) : undefined,
    })),
  ].sort((a, b) => a.offset - b.offset);
  let line = firstLine;
  let cursor = 0;
  return spans.flatMap(({ length, list, offset, type }) => {
    if (type === 'space') return [];
    line += lineBreaks(text.slice(cursor, offset));
    cursor = offset;
    const block = placed(type, text.slice(offset, offset + length), line);
    return [list ? { ...block, items: itemsOf(list, line) } : block];
  });
}

function itemsOf(list: Tokens.List, firstLine: number): PlacedBlock[] {
  let line = firstLine;
  return list.items.map(({ raw, text }) => {
    const item = { ...placed('list_item', raw, line), inner: text };
    line += lineBreaks(raw);
    return item;
  });
}

function placed(type: string, raw: string, first: number): PlacedBlock {
  return { type, raw, first, last: first + lineBreaks(raw.trimEnd()) };
}

/** The offset past the line that starts at `offset`, when that line is blank and ends, or else `offset`. */
function afterBlankLine(note: string, offset: number): number {
  const end = skipBlanks(note, offset);
  const next = afterLineBreak(note, end);
  return next > end ? next : offset;
}

/** Whether the line that starts at `offset` is the first of the note, or has a blank line above it. */
function followsBlank(note: string, offset: number): boolean {
  const { start, end } = lineAbove(note, offset);
  return note.slice(start, end).trim() === '';
}

/** The line above the one that starts at `offset`, its line ending left out. */
function lineAbove(note: string, offset: number): { end: number; start: number } {
  let end = offset;
  if (note[end - 1] === '\n') end--;
  if (note[end - 1] === '\r') end--;
  return { end, start: lineStart(note, end) };
}
