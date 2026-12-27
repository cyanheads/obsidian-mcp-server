/**
 * @fileoverview Client-side section extraction from a NoteJson body for
 * `format: 'section'`. Headings are found the way the plugin's markdown-patch
 * finds them for its document map and PATCH targeting, so a section read
 * covers the span a section write edits, sliced from the note's own bytes.
 * @module services/obsidian/section-extractor
 */

import { notFound } from '@cyanheads/mcp-ts-core/errors';
import type { Tokens } from 'marked';
import { findBlock } from './block-reference.js';
import {
  type BodyScan,
  type DroppedSpan,
  lexBody,
  normalizeLineEndings,
  PLUGIN_FRONTMATTER,
  pluginBody,
  type TopLevelToken,
  trimTrailingLineFeeds,
} from './body-scan.js';
import { splice } from './frontmatter-editor.js';
import type { Within } from './patch-instruction.js';
import type { NoteJson, SectionTarget } from './types.js';

/** Delimiter joining a heading path, matching upstream's PATCH `Target-Delimiter`. */
const HEADING_DELIMITER = '::';

/** An extracted section value plus, for heading targets, how the locator resolved. */
export interface SectionExtraction {
  /**
   * Every full heading path the target could name, in document order: each
   * heading sharing a bare-leaf target, or each repeat of a delimited target's
   * resolved path. Present only when more than one heading matched — when a
   * bare leaf also matches a top-level heading the read returns that top-level
   * heading (its first occurrence), otherwise the first match in document order.
   */
  candidates?: string[];
  /**
   * Full `::`-joined heading path, root included, that the read resolved to.
   * Heading sections only.
   */
  sectionTarget?: string;
  /** Raw markdown (heading/block) or the JSON-typed frontmatter value. */
  value: unknown;
}

/**
 * Extract a section's raw markdown (heading/block) or JSON value (frontmatter).
 * Throws `NotFound` if the target does not exist in the note.
 */
export function extractSection(note: NoteJson, section: SectionTarget): SectionExtraction {
  switch (section.type) {
    case 'frontmatter':
      return { value: extractFrontmatterField(note, section.target) };
    case 'heading':
      return extractHeading(note.content, section.target);
    case 'block':
      return { value: extractBlock(note.content, section.target) };
  }
}

function extractFrontmatterField(note: NoteJson, key: string): unknown {
  if (!Object.hasOwn(note.frontmatter, key)) {
    throw notFound(`Frontmatter key '${key}' not found in ${note.path}.`, {
      path: note.path,
      key,
    });
  }
  return note.frontmatter[key];
}

/** A heading as the plugin's parser reads it, located in the note's own bytes. */
export interface Heading {
  /**
   * Offset just past the heading's last line — its underline, for a setext
   * heading — and that line's ending, or the note's length.
   */
  end: number;
  /** 1–6: the `#` count of an ATX heading, 1 or 2 for a setext `=` or `-` underline. */
  level: number;
  /** Offset of the heading's first byte: its `#` line (indent included), or a setext heading's first text line. */
  start: number;
  /**
   * Heading text as the document map keys it: the parser's text, trimmed.
   * Empty for an untitled heading; a multi-line setext heading keeps its
   * newlines.
   */
  text: string;
}

/**
 * Every heading in `content`, in document order, found the way the plugin's
 * markdown-patch 2.0 finds them for its document map and PATCH targeting: the
 * frontmatter-stripped body, line endings normalized, lexed with `marked`, and
 * each top-level `heading` token located by accumulating token `raw` lengths.
 * That reads setext headings and skips `#` lines inside fences, HTML blocks,
 * list items, and blockquotes, exactly as the map does. Offsets are mapped
 * back to `content`, so a slice between them is the note's own bytes, CRs
 * included.
 */
export function scanHeadings(content: string): Heading[] {
  const { normalized, at } = pluginBody(content);
  return lexBody(normalized).tokens.flatMap((top) => {
    const heading = headingOf(normalized, top);
    return heading ? [{ ...heading, start: at(heading.start), end: at(heading.end) }] : [];
  });
}

/**
 * The top-level token at `offset` in `normalized` as a heading, its offsets in
 * `normalized`: `end` is just past its last line and that line's ending — or
 * `undefined` when the token is not a heading.
 */
function headingOf(normalized: string, { token, offset }: TopLevelToken): Heading | undefined {
  if (token.type !== 'heading') return;
  const { depth, text } = token as Tokens.Heading;
  const lineEnd = normalized.indexOf('\n', offset + token.raw.trimEnd().length);
  return {
    level: depth,
    text: text.trim(),
    start: offset,
    end: lineEnd === -1 ? normalized.length : lineEnd + 1,
  };
}

/** A section's own body, as markdown-patch 2.0 models it for a `within` write. */
export interface SectionBody {
  /**
   * `marked` token type of each top-level block in the section's direct body —
   * below its heading line and above its first sub-heading — in order: the
   * blocks a 2.0 `within` index counts (`paragraph`, `list`, `table`, `code`, …).
   */
  blocks: string[];
  /**
   * The section's `content` scope in the note's own bytes: below its heading
   * line through its last subsection. What 2.0's `rejectIfContentPreexists`
   * searches on a plain heading write.
   */
  content: string;
  /** Whether sub-headings follow the direct body — a plain append lands below them. */
  subsections: boolean;
}

/**
 * The body of the heading at full path `path` (its first occurrence), read
 * from one lex of the note, or `undefined` when the note has no such heading.
 * 2.0 assigns a section every top-level token between its heading and the
 * next heading of any level; a `space` token is not a block.
 */
export function sectionBody(content: string, path: string): SectionBody | undefined {
  const { normalized, at } = pluginBody(content);
  const { tokens } = lexBody(normalized);
  const { headings, paths } = indexHeadings(normalized, tokens);
  const h = paths.indexOf(path);
  const heading = headings[h];
  if (!heading) return;
  const next = headings[h + 1];
  return {
    blocks: directBody(tokens, heading, next).map(({ token }) => token.type),
    content: content.slice(at(heading.end), at(closingOf(headings, h)?.start ?? normalized.length)),
    subsections: next !== undefined && next.level > heading.level,
  };
}

/** A heading found in a body's top-level tokens, with its token's index there and `raw` text. */
interface IndexedHeading extends Heading {
  index: number;
  raw: string;
}

/** The headings among `tokens` (lexed from `normalized`), and the full path of each. */
function indexHeadings(
  normalized: string,
  tokens: readonly TopLevelToken[],
): { headings: IndexedHeading[]; paths: string[] } {
  const headings = tokens.flatMap((top, index) => {
    const heading = headingOf(normalized, top);
    return heading ? [{ ...heading, index, raw: top.token.raw }] : [];
  });
  return { headings, paths: headingPaths(headings) };
}

/** The heading closing the section of `headings[h]`: the next one at its level or shallower. */
export function closingOf(headings: readonly Heading[], h: number): Heading | undefined {
  const heading = headings[h];
  return heading && headings.find((other, i) => i > h && other.level <= heading.level);
}

/**
 * The top-level blocks of `heading`'s direct body, up to `next` (the heading
 * after it, of any level): the blocks 2.0 assigns the section and a `within`
 * index counts. A `space` token is not a block.
 */
function directBody(
  tokens: readonly TopLevelToken[],
  heading: IndexedHeading,
  next: IndexedHeading | undefined,
): TopLevelToken[] {
  return tokens.slice(heading.index + 1, next?.index).filter(({ token }) => token.type !== 'space');
}

/**
 * The span markdown-patch 1.x edits for the heading at full path `path` (its
 * first occurrence; the service refuses a write to a repeated path), as
 * offsets into `content`, or `undefined` when the note has no such heading.
 * `start` is where a prepend or replace splices in: one past the heading's raw
 * text with trailing whitespace trimmed, which is just past an ordinary
 * heading line's line ending, inside a line's trailing spaces, and past the
 * end of a note whose unterminated last line is the heading. `end` is where an
 * append splices in: the next heading at the same or a shallower level, or the
 * end of the note.
 *
 * The 1.x engine lexes the frontmatter-stripped body with its line endings
 * normalized, then applies the token offsets to the note's own bytes unmapped;
 * these offsets are computed the same way, so on a CRLF note they drift as the
 * engine's do. The engine's offsets sum only the tokens `marked` keeps, so
 * below a definition it drops they fall short of these; they agree wherever a
 * write goes out, since a write whose span such a definition shifts is
 * refused first (`droppedDefinitionInReach`).
 */
export function v1HeadingSpan(
  content: string,
  path: string,
): { end: number; start: number } | undefined {
  const bodyStart = PLUGIN_FRONTMATTER.exec(content)?.[0].length ?? 0;
  const { normalized } = normalizeLineEndings(content.slice(bodyStart));
  const { headings, paths } = indexHeadings(normalized, lexBody(normalized).tokens);
  const h = paths.indexOf(path);
  const heading = headings[h];
  if (!heading) return;
  const closing = closingOf(headings, h);
  return {
    start: bodyStart + heading.start + heading.raw.trimEnd().length + 1,
    end: closing ? bodyStart + closing.start : content.length,
  };
}

/** The `marked` token type of each top-level block in `markdown`, in order. */
export function blockKinds(markdown: string): string[] {
  return lexBody(normalizeLineEndings(markdown).normalized).tokens.flatMap(({ token }) =>
    token.type === 'space' ? [] : [token.type],
  );
}

/** A link reference definition the plugin's `marked` drops, as a refused write names it. */
export interface DroppedDefinition {
  /** The label as the definition writes it, between its brackets. */
  label: string;
  /** 1-based line of `content` the definition starts on, counting `\r\n`, `\r`, and `\n` breaks. */
  line: number;
}

/** A heading write, as `droppedDefinitionInReach` judges it. */
interface HeadingWrite {
  /** Whether the write creates the heading when the note lacks it (`createTargetIfMissing`). */
  create: boolean;
  /** The heading's full `::`-joined path. */
  path: string;
  /** The direct-body block a 2.0 `within` write addresses; absent for a plain write. */
  within?: Within | undefined;
}

/**
 * The first top-level link reference definition the plugin's `marked` drops
 * — one repeating a label already defined, compared as `marked` compares
 * them: case-folded, whitespace runs collapsed — above the point a heading
 * write to full path `path` reads its offsets to, or `undefined` when none
 * does. Both markdown-patch engines place headings by summing the raw lengths
 * of the tokens `marked` keeps, so every offset below a dropped definition
 * falls short by its length; a write that reads one lands outside its
 * section. The point is, for:
 *
 * - a heading the note has (its first occurrence): the heading closing its
 *   section, or the heading itself when the section runs to the end of the
 *   note, whose end the engines take from the note's length;
 * - a 2.0 `within` write: the start of the direct-body block it addresses;
 * - a heading the note lacks, with `create`: the heading closing the section
 *   of its deepest existing ancestor, where the engines insert it — none
 *   when that section runs to the end of the note or no ancestor exists, since
 *   the engines then insert at the note's end. (The service refuses a create
 *   whose deepest existing ancestor repeats before calling this.)
 * - a heading the note lacks, without `create`: none, since no write goes in.
 *
 * Exact for the range each write reads: a prepend places by the section's
 * start and an append by its end, but each one's duplicate check and
 * empty-section test read the whole section, so both are judged by it.
 */
export function droppedDefinitionInReach(
  content: string,
  write: HeadingWrite,
): DroppedDefinition | undefined {
  if (!repeatsLabel(content)) return;
  const { normalized, at } = pluginBody(content);
  const scan = lexBody(normalized);
  const reach = writeReach(normalized, scan.tokens, write);
  const dropped = reach === undefined ? undefined : firstDropBefore(scan, reach);
  if (!dropped) return;
  const line = (content.slice(0, at(dropped.offset)).match(/\r\n?|\n/g)?.length ?? 0) + 1;
  return { label: definitionLabel(dropped.raw), line };
}

/**
 * Whether two `[label]:` anywhere in `content` share a coarse key. A
 * definition `marked` drops repeats one defined before it, so a note where
 * none share a key has none, and needs no lex.
 */
function repeatsLabel(content: string): boolean {
  const keys = new Set<string>();
  for (const label of containerLabels(content)) {
    const key = labelKey(label);
    if (keys.has(key)) return true;
    keys.add(key);
  }
  return false;
}

/** The offset in the body a heading write reads its offsets up to, as `droppedDefinitionInReach` lists them. */
function writeReach(
  normalized: string,
  tokens: readonly TopLevelToken[],
  write: HeadingWrite,
): number | undefined {
  const { headings, paths } = indexHeadings(normalized, tokens);
  const h = paths.indexOf(write.path);
  const heading = headings[h];
  if (heading) {
    const body = write.within === undefined ? [] : directBody(tokens, heading, headings[h + 1]);
    const block = write.within === 0 ? body[0] : body.at(-1);
    return block?.offset ?? (closingOf(headings, h) ?? heading).start;
  }
  if (!write.create) return;
  const ancestor = deepestAncestor(paths, write.path);
  return ancestor === undefined ? undefined : closingOf(headings, ancestor.index)?.start;
}

/**
 * The first definition stock `marked` drops in the body `scan` lexed that
 * starts before `reach`. Two kinds: each one the scan dropped — it registers a
 * subset of the labels `marked` does, so `marked` drops it too — and each
 * `def` block the scan kept whose label a list or blockquote above it may
 * define first. The scan lexes neither container (see `HeadingScanTokenizer`),
 * so it never registers that first label; `marked` does, and drops the later
 * definition. A container's labels are read from its raw text, which also
 * finds a `[x]:` that `marked` reads as no definition — mid-line, in a fence,
 * after a task checkbox — and keys compare coarsely (`labelKey`), so this
 * finds every definition `marked` drops and some it keeps.
 */
function firstDropBefore(scan: BodyScan, reach: number): DroppedSpan | undefined {
  const [scanned] = scan.dropped;
  const limit = Math.min(reach, scanned?.offset ?? reach);
  const defined = new Set<string>();
  for (const { offset, token } of scan.tokens) {
    if (offset >= limit) break;
    if (token.type === 'list' || token.type === 'blockquote') {
      for (const label of containerLabels(token.raw)) defined.add(labelKey(label));
    } else if (token.type === 'def' && defined.has(labelKey(definitionLabel(token.raw)))) {
      return { offset, raw: token.raw };
    }
  }
  return scanned && scanned.offset < reach ? scanned : undefined;
}

/**
 * A label as `marked` tags it (`toLowerCase()`, whitespace runs collapsed),
 * coarsened: whitespace and `>` removed and `ς` read as `σ`. A multi-line
 * label inside a list item or blockquote carries the container's prefixes
 * (indentation, `>`) in the raw text, and none in the tag `marked` gives it,
 * so equal tags always give equal keys; a few unequal ones (`a>b`, `ab`) do too.
 */
function labelKey(label: string): string {
  return label.toLowerCase().replaceAll('ς', 'σ').replace(/[\s>]/g, '');
}

/** The label a definition's `raw` opens with, between its brackets as written. */
function definitionLabel(raw: string): string {
  const open = raw.indexOf('[');
  return raw.slice(open + 1, bracketAt(raw, open + 1));
}

/**
 * The offset of the first `[` or `]` at or after `from` in `text` that no
 * backslash escapes, reading each `\` and the character after it as a pair,
 * or `text.length`.
 */
function bracketAt(text: string, from: number): number {
  let i = from;
  while (i < text.length && text[i] !== '[' && text[i] !== ']') i += text[i] === '\\' ? 2 : 1;
  return Math.min(i, text.length);
}

/**
 * Every `[label]:` in `text` whose label holds no unescaped bracket, in one
 * pass: at each unescaped `[`, the label runs to the next unescaped bracket,
 * and the scan resumes at it when it is a `[`, past it otherwise. Nothing is
 * read twice, which is sound because a definition's opening `[` is never
 * escaped and never inside such a run.
 */
function* containerLabels(text: string): Generator<string> {
  let i = 0;
  while (i < text.length) {
    if (text[i] === '\\') i += 2;
    else if (text[i] !== '[') i++;
    else {
      const end = bracketAt(text, i + 1);
      if (text[end] === ']' && text[end + 1] === ':') yield text.slice(i + 1, end);
      i = text[end] === '[' ? end : end + 1;
    }
  }
}

/**
 * Build the full `Parent::Child` path of every heading, in document order. A
 * heading's path is its parent's path (`headingParents`) plus its own text —
 * the serialization the document map emits, so a path built here is a locator
 * the write path resolves as an exact map entry. Untitled headings contribute
 * an empty segment (`::Request body`, `Top::::Child`), and a top-level
 * untitled heading's own path is `""`, which the map omits.
 */
export function headingPaths(headings: ReadonlyArray<Pick<Heading, 'level' | 'text'>>): string[] {
  const parents = headingParents(headings);
  const paths: string[] = [];
  headings.forEach(({ text }, i) => {
    const parent = paths[parents[i] ?? -1];
    paths.push(parent === undefined ? text : `${parent}${HEADING_DELIMITER}${text}`);
  });
  return paths;
}

/**
 * The index of each heading's parent in `headings` — the nearest preceding
 * heading strictly shallower than it, as the document map nests them — or -1
 * for a heading with none.
 */
function headingParents(headings: ReadonlyArray<Pick<Heading, 'level'>>): number[] {
  const open: Array<{ index: number; level: number }> = [];
  return headings.map(({ level }, index) => {
    while ((open.at(-1)?.level ?? 0) >= level) open.pop();
    const parent = open.at(-1)?.index ?? -1;
    open.push({ index, level });
    return parent;
  });
}

/**
 * Full `::`-joined path of every heading in `content`, in document order,
 * repeats included — the markdown-patch 2.0 map's heading tree, flattened.
 * Deduplicated and with the `""` entry dropped, it is the 1.x map's `headings`
 * array.
 */
export function listHeadingPaths(content: string): string[] {
  return headingPaths(scanHeadings(content));
}

/**
 * The level of the heading at full path `path` in `content` — its first
 * occurrence. For a path the note does not have: with `create`, the level
 * markdown-patch 2.0 gives it when `createTargetIfMissing` creates it — one
 * below the deepest existing ancestor for each missing segment, counted from 0
 * when no ancestor exists — and without, `undefined`.
 */
export function sectionLevel(content: string, path: string, create: boolean): number | undefined {
  const headings = scanHeadings(content);
  const paths = headingPaths(headings);
  const own = headings[paths.indexOf(path)];
  if (own || !create) return own?.level;
  const ancestor = deepestAncestor(paths, path);
  if (ancestor === undefined) return cutsOf(path).length + 1;
  return (headings[ancestor.index] as Heading).level + ancestor.missing;
}

/**
 * The deepest proper ancestor of heading path `path` that `paths` holds — a
 * prefix ending where `path.split(HEADING_DELIMITER)` cuts it — as the index
 * of its first occurrence and the count of `path`'s segments below it, or
 * `undefined` when `paths` holds none. Each of `paths` is compared at most
 * once, at the one cut its length matches, so the search is linear in their
 * length and in `path`'s.
 */
export function deepestAncestor(
  paths: readonly string[],
  path: string,
): { index: number; missing: number } | undefined {
  const byLength = new Map<number, number[]>();
  paths.forEach((p, index) => {
    const same = byLength.get(p.length);
    if (same) same.push(index);
    else byLength.set(p.length, [index]);
  });
  const cuts = cutsOf(path);
  for (let k = cuts.length - 1; k >= 0; k--) {
    const index = byLength.get(cuts[k] as number)?.find((i) => path.startsWith(paths[i] as string));
    if (index !== undefined) return { index, missing: cuts.length - k };
  }
  return;
}

/** The offsets at which `path.split(HEADING_DELIMITER)` cuts `path`, in order. */
function cutsOf(path: string): number[] {
  const cuts: number[] = [];
  for (let at = path.indexOf(HEADING_DELIMITER); at !== -1; ) {
    cuts.push(at);
    at = path.indexOf(HEADING_DELIMITER, at + HEADING_DELIMITER.length);
  }
  return cuts;
}

/**
 * True when `lines[i]` is a standalone `^blockId` marker line (not indented
 * as code, and preceded by a blank line or starting the body). Accepts lines
 * with or without trailing `\r`.
 */
function isIsolatedMarkerLine(
  lines: readonly string[],
  i: number,
  bodyStart: number,
  blockId: string,
): boolean {
  const line = lines[i] ?? '';
  return (
    i >= bodyStart &&
    line.trim() === `^${blockId}` &&
    !/^(?: {4}|\t)/.test(line) &&
    (i === bodyStart || (lines[i - 1] ?? '').trim() === '')
  );
}

/**
 * True when `blockId` is referenced in `content` by an isolated marker: a
 * `^blockId` line on its own, after a blank line (or at the body's start), so
 * the parser reads it as its own paragraph and the id names the block above.
 * A marker line with no blank line above it continues that block instead (a
 * table row, a paragraph line, a list item), and a line inside a fence or
 * indented as code is not a marker.
 */
export function isIsolatedBlockId(content: string, blockId: string): boolean {
  const lines = content.split('\n');
  const bodyStart = frontmatterEndLine(content);
  const inFence = computeFenceMask(lines, bodyStart);
  return lines.some((_, i) => !inFence[i] && isIsolatedMarkerLine(lines, i, bodyStart, blockId));
}

/** The `#` run opening a top-level ATX heading in a markdown fragment. */
export interface AtxHeadingMarker {
  /** Length of the `#` run — the heading's level. */
  hashes: number;
  /** The heading's line, trimmed, for messages. */
  line: string;
  /** Offset of the run's first `#` in the fragment's `normalized` text. */
  start: number;
}

/** A markdown fragment with its line endings read as `\n`, and its ATX heading markers. */
export interface AtxHeadingFragment {
  markers: AtxHeadingMarker[];
  normalized: string;
}

/** An ATX heading's opening: up to three spaces or tabs, then its `#` run. */
const ATX_OPENING = /^([ \t]{0,3})(#+)/;

/**
 * The `#` run of every top-level ATX heading in `markdown`, found as
 * markdown-patch 2.0 finds the headings it re-levels in written content: line
 * endings normalized, lexed with `marked`, and each top-level `heading` token
 * whose raw text opens with a `#` run. A setext heading, a `#` line inside a
 * fence or HTML block, and a hashtag carry none.
 */
export function atxHeadingMarkers(markdown: string): AtxHeadingFragment {
  const { normalized } = normalizeLineEndings(markdown);
  const markers: AtxHeadingMarker[] = [];
  for (const { token, offset } of lexBody(normalized).tokens) {
    const opening = token.type === 'heading' ? ATX_OPENING.exec(token.raw) : null;
    if (!opening) continue;
    const [, indent = '', hashes = ''] = opening;
    markers.push({
      hashes: hashes.length,
      line: token.raw.trim().split('\n')[0] ?? '',
      start: offset + indent.length,
    });
  }
  return { markers, normalized };
}

/**
 * Walk a `::`-split target one segment at a time: each segment matches the
 * first heading with that text below the previous match, at any depth, before
 * the walk leaves the previous match's subtree. Returns the index of the heading
 * the last segment matched, or -1.
 */
function walkSegments(headings: readonly Heading[], parts: readonly string[]): number {
  let cursor = 0;
  let parentLevel = 0;
  let matched = -1;
  for (const part of parts) {
    let found = -1;
    for (let i = cursor; i < headings.length; i++) {
      const heading = headings[i];
      if (!heading) continue;
      if (parentLevel > 0 && heading.level <= parentLevel) break;
      if (heading.text === part) {
        found = i;
        break;
      }
    }
    const hit = headings[found];
    if (!hit) return -1;
    matched = found;
    cursor = found + 1;
    parentLevel = hit.level;
  }
  return matched;
}

/**
 * Match a heading by "::"-delimited hierarchy or bare leaf name. Every target
 * resolves by exact full path first — so every document-map locator reads back
 * as itself and a bare leaf matching a top-level heading reads that top-level
 * heading (matching the write-side `#expandHeadingLeaf` rule); failing that,
 * the segments walk the hierarchy, which matches a bare leaf to the first
 * nested heading in document order and lets a delimited path that skips an
 * untitled level (`Top::Child` for `Top::::Child`) still resolve. Empty
 * segments are kept — they name untitled headings.
 *
 * The resolution is reported back in `sectionTarget`. When the read could have
 * meant another heading, `candidates` lists every full path it could name in
 * document order: for a bare leaf, each heading sharing that text; for a
 * delimited target, each occurrence of the resolved path when that path
 * repeats in the note.
 */
function extractHeading(content: string, target: string): SectionExtraction {
  const parts = target.split(HEADING_DELIMITER).map((p) => p.trim());
  const [leaf] = parts;
  const qualified = parts.length > 1;
  if (!qualified && !leaf) {
    throw notFound('Empty heading target.', { target });
  }

  const headings = scanHeadings(content);
  const paths = headingPaths(headings);

  const exact = paths.indexOf(parts.join(HEADING_DELIMITER));
  const matched = exact >= 0 ? exact : walkSegments(headings, parts);
  const hit = headings[matched];
  const resolved = paths[matched];
  if (!hit || resolved === undefined) {
    throw notFound(`Heading '${target}' not found.`, { target });
  }

  const end = closingOf(headings, matched);
  const candidates = qualified
    ? paths.filter((p) => p === resolved)
    : paths.filter((_, i) => headings[i]?.text === leaf);

  return {
    value: trimTrailingLineFeeds(content.slice(hit.start, end?.start)),
    sectionTarget: resolved,
    ...(candidates.length > 1 ? { candidates } : {}),
  };
}

/**
 * The block `blockId` names (`findBlock`) through the end of the ID's line, as
 * the note has it. A CRLF line keeps its `\r`.
 */
function extractBlock(content: string, blockId: string): string {
  const block = findBlock(content, blockId);
  if (!block) throw notFound(`Block reference '^${blockId}' not found.`, { blockId });
  const { start, lineEnd } = block;
  return content.slice(start, content.startsWith('\r\n', lineEnd) ? lineEnd + 1 : lineEnd);
}

/**
 * Return the line index where the document body starts, skipping a leading YAML
 * frontmatter block. Returns 0 when no frontmatter is present. Without this
 * guard, block extraction would scan inside the frontmatter and falsely match a
 * reference there or include the fence in a paragraph walk-back.
 *
 * The boundary comes from `splice` rather than a second line scan, so the read
 * path and every body-scoped write path agree on where the body starts —
 * notably on an opening fence carrying trailing whitespace, which Obsidian
 * reads as body and a lenient `/^---\s*$/` scan hid behind a fence that isn't
 * one.
 */
function frontmatterEndLine(content: string): number {
  const { hasFrontmatter, raw } = splice(content);
  if (!hasFrontmatter) return 0;
  /**
   * `content === raw + body`, so the newlines inside `raw` count the lines it
   * owns. A `raw` with no line break at its end is the whole note, and its last
   * line is the fence. One that ends in a lone CR shares its last LF line with
   * the body, so that line is still scanned.
   */
  const consumed = raw.split('\n').length - 1;
  return /[\r\n]$/.test(raw) ? consumed : consumed + 1;
}

/**
 * Mark line indices that fall inside fenced code blocks (` ``` ` or `~~~`) so
 * downstream scanning doesn't false-match on markdown-about-markdown notes.
 * The closer must match the opener's fence char, have at least as many fence
 * chars, and carry no info string (per CommonMark). An unclosed fence extends
 * to EOF. Pass `from` to skip a leading frontmatter block.
 */
export function computeFenceMask(lines: string[], from = 0): boolean[] {
  const mask: boolean[] = new Array(lines.length).fill(false);
  let openChar: '`' | '~' | null = null;
  let openLen = 0;
  for (let i = from; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const m = /^\s{0,3}([`~]{3,})/.exec(line);
    if (openChar === null) {
      if (m) {
        const fence = m[1] ?? '';
        openChar = fence[0] as '`' | '~';
        openLen = fence.length;
        mask[i] = true;
      }
      continue;
    }
    mask[i] = true;
    if (m && /^\s{0,3}[`~]{3,}\s*$/.test(line)) {
      const fence = m[1] ?? '';
      if (fence[0] === openChar && fence.length >= openLen) {
        openChar = null;
        openLen = 0;
      }
    }
  }
  return mask;
}
