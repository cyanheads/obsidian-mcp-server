/**
 * @fileoverview Reads and edits the YAML frontmatter block of a note's raw text
 * the way Obsidian reads it. `readFrontmatter` says what the block holds, or
 * why Obsidian reads no property from it. `editProperty` changes one property
 * by replacing its own source range, so every other byte of the note is the
 * original's, and refuses an edit that would change how another property reads.
 * @module services/obsidian/frontmatter-editor
 */

import { isDeepStrictEqual } from 'node:util';
import {
  type CST,
  type Document,
  isMap,
  isNode,
  isSeq,
  Pair,
  parseDocument,
  stringify,
  YAMLMap,
  YAMLSeq,
} from 'yaml';

/**
 * A frontmatter block, with Obsidian's bounds: `---` alone on the first line,
 * YAML, then the first line that holds only `---` and optional spaces or tabs.
 * CRLF, LF, and a lone CR each end a line. The YAML and the break after it are
 * one lazy optional unit, so an empty block closes at once instead of running on
 * to a later `---`, and a `---` inside a line never closes the block.
 */
const FM_RE = /^(---(?:\r\n|\r|\n))(?:([\s\S]*?)(?:\r\n|\r|\n))??---[ \t]*(?:\r\n|\r|\n|$)/;

/** The two halves of a note: its raw frontmatter prefix and everything after it. */
export interface Splice {
  /** Everything after the closing fence. The whole file when `hasFrontmatter` is false. */
  body: string;
  /** Closing fence with the newlines around it. Empty when `hasFrontmatter` is false. */
  close: string;
  hasFrontmatter: boolean;
  /** Opening fence and its newline. Empty when `hasFrontmatter` is false. */
  open: string;
  /** The frontmatter prefix verbatim — `open + yamlText + close`, and `''` when there is none. */
  raw: string;
  /** YAML text between the `---` fences. Empty when `hasFrontmatter` is false. */
  yamlText: string;
}

/**
 * Split a note into its raw frontmatter prefix and its body. `raw + body`
 * reconstructs the input byte for byte, which is what makes this the primitive
 * for body-scoped mutations: rebuild with the original `raw` and the frontmatter
 * block is untouched by construction.
 *
 * A file whose fence is never closed, whose `---` sits below the first line, or
 * whose opening `---` carries trailing whitespace has no frontmatter — the whole
 * thing is body, which is also how Obsidian reads each of those shapes. An empty
 * block is a block: `---` immediately followed by `---` splits with an empty
 * `yamlText`, matching the properties block Obsidian reads there.
 */
export function splice(content: string): Splice {
  const m = FM_RE.exec(content);
  if (!m) {
    return { hasFrontmatter: false, raw: '', open: '', yamlText: '', close: '', body: content };
  }
  const raw = m[0];
  const open = m[1] ?? '';
  const yamlText = m[2] ?? '';
  return {
    hasFrontmatter: true,
    raw,
    open,
    yamlText,
    /**
     * Sliced rather than taken from the closing-fence capture: the separator
     * newline belongs to `close` when there is YAML and does not exist at all
     * for an empty block, and slicing keeps `open + yamlText + close === raw`
     * in both shapes.
     */
    close: raw.slice(open.length + yamlText.length),
    body: content.slice(raw.length),
  };
}

/** What a note's frontmatter block holds. */
export type FrontmatterRead =
  /** The note has no block. */
  | { state: 'none' }
  /** The block is blank, holds only comments, or is `{}`. */
  | { state: 'empty' }
  /** Prose, a list, or anything else that isn't properties, such as text between two horizontal rules. */
  | { state: 'not_mapping'; problem: string }
  /** The block holds properties and its YAML is broken, so Obsidian reads none of them. `problem` is the parser's reason. */
  | { state: 'unreadable'; problem: string }
  /** `names` are the property names in note order; `properties` holds their values. */
  | { state: 'properties'; names: string[]; properties: Record<string, unknown> };

/** Read the frontmatter block at the top of `content` as Obsidian does. */
export function readFrontmatter(content: string): FrontmatterRead {
  const block = splice(content);
  return block.hasFrontmatter ? readBlock(block.yamlText) : { state: 'none' };
}

/** The properties of `content` as Obsidian reads them: none from a block it can't read. */
export function propertiesIn(content: string): Record<string, unknown> {
  const read = readFrontmatter(content);
  return read.state === 'properties' ? read.properties : {};
}

/**
 * Why `yamlText` is not usable as a frontmatter block, or `undefined` when it
 * is: YAML that doesn't parse, YAML that isn't a mapping, or an alias with no
 * anchor. In each of these Obsidian reads no properties at all.
 *
 * It cannot catch an edit that stays well-formed while meaning something else:
 * a renamed key, a scalar that re-parses as a different type. Those are valid
 * YAML and pass this check.
 */
export function frontmatterParseError(yamlText: string): string | undefined {
  const read = readBlock(yamlText);
  return 'problem' in read ? read.problem : undefined;
}

function readBlock(yamlText: string): Exclude<FrontmatterRead, { state: 'none' }> {
  const block = parseBlock(yamlText);
  if (!block.ok) return { state: block.state, problem: block.problem };
  if (block.properties.length === 0) return { state: 'empty' };
  const values = resolve(() => block.doc.toJS() as Record<string, unknown>);
  if (!values.ok) return { state: 'unreadable', problem: values.problem };
  return {
    state: 'properties',
    names: [...new Set(block.properties.map((p) => p.name))],
    properties: values.value,
  };
}

/**
 * The names in `names` that differ from `name` only in letter case, in their
 * own order, or none when `name` itself is among them. Letter case is folded
 * with `toLowerCase()`, as Obsidian compares property names and tags; accents
 * and Unicode forms are not folded.
 */
export function otherSpellings(names: readonly string[], name: string): string[] {
  if (names.includes(name)) return [];
  const folded = name.toLowerCase();
  return [...new Set(names.filter((n) => n.toLowerCase() === folded))];
}

const LIST = new Intl.ListFormat('en', { type: 'conjunction' });

/** What {@link otherSpellings} found, to end a sentence with: "'status' and 'STATUS', which differ only in letter case". */
export function describeSpellings(
  spellings: readonly string[],
  quote: (name: string) => string = (name) => `'${name}'`,
): string {
  return `${LIST.format(spellings.map(quote))}, which ${spellings.length === 1 ? 'differs' : 'differ'} only in letter case`;
}

/** The property Obsidian takes a note's tags from: the first one named `tags` in any letter case, even when it is empty. */
export function tagsProperty(names: readonly string[]): string | undefined {
  return names.find((n) => n.toLowerCase() === 'tags');
}

/** One change to one property. Values are JSON values. */
export type PropertyChange =
  /**
   * `append` and `prepend` join two lists, join two strings with no separator,
   * and merge two objects one level deep: on a shared key `append` takes the new
   * value and `prepend` keeps the old one. `create` adds a property the block
   * doesn't have, after its last one.
   */
  | { op: 'set' | 'append' | 'prepend'; value: unknown; create: boolean }
  /** Deleting a property that isn't there succeeds. Deleting the last one drops the block. */
  | { op: 'delete' }
  /** The value, its position, and its comments stay as they are. */
  | { op: 'rename'; newKey: string }
  /** Removes the list entries `where` accepts, and the property once its list is empty. */
  | { op: 'remove_items'; where: (item: unknown) => boolean };

/**
 * The outcome of `editProperty`: the whole note with the change applied, or why
 * it was refused.
 *
 * - `frontmatter_invalid`: the block can't be read, or the edit would change
 *   how another property reads (one that uses this property's anchor).
 * - `missing`: the block has no property of that name.
 * - `type_mismatch`: the current value and the change don't fit together.
 * - `key_exists`: the new name of a `rename` is taken.
 *
 * `otherSpellings` holds the block's names that differ only in letter case from
 * the name the call asked for, when that exact name isn't there: the new name of
 * a `rename` that went through, and `key` for everything else.
 */
export type PropertyEdit = { otherSpellings: string[] } & (
  | { ok: true; content: string }
  | {
      ok: false;
      reason: 'frontmatter_invalid' | 'missing' | 'type_mismatch' | 'key_exists';
      problem: string;
    }
);

/**
 * Change one property of `content`'s frontmatter block and leave every other
 * byte alone. `key` is the name Obsidian gives the property: `2024`, not
 * `"2024"`, for a key written either way.
 *
 * The result is parsed again before it is returned, and has to read as the old
 * properties with this one change. That check, not a list of YAML features, is
 * what refuses an edit to an anchor another property uses. An edit that leaves
 * the note as it is returns `content` itself.
 */
export function editProperty(content: string, key: string, change: PropertyChange): PropertyEdit {
  const note = splice(content);
  const block = parseBlock(note.yamlText);
  if (!block.ok) {
    return {
      ok: false,
      reason: 'frontmatter_invalid',
      problem: block.problem,
      otherSpellings: [],
    };
  }
  const names = block.properties.map((p) => p.name);
  const plan = planChange(note, block, key, change);
  if (plan.kind === 'refused') {
    const { reason, problem } = plan;
    return { ok: false, reason, problem, otherSpellings: otherSpellings(names, key) };
  }

  const renamed = change.op === 'rename' && plan.kind === 'edit';
  const spellings = renamed
    ? otherSpellings(
        names.filter((n) => n !== key),
        change.newKey,
      )
    : otherSpellings(names, key);
  if (plan.kind === 'done') {
    return { ok: true, content: plan.content, otherSpellings: spellings };
  }

  let problem = '';
  for (const yamlText of plan.drafts) {
    const next = withYaml(note, yamlText);
    const found = draftProblem(next, yamlText, note.body, plan.expected, key);
    if (found === undefined) return { ok: true, content: next, otherSpellings: spellings };
    problem ||= found;
  }
  return { ok: false, reason: 'frontmatter_invalid', problem, otherSpellings: spellings };
}

/** One property, or one entry of a nested map, with the tokens it was written in. */
interface Property {
  entry: Entry;
  name: string;
  pair: Pair;
}

type ParsedBlock =
  | { ok: true; doc: Document; properties: Property[]; root: Collection | undefined }
  | { ok: false; problem: string; state: 'not_mapping' | 'unreadable' };

/** One `key: value` or `- item` as written, comments and spacing included. */
type Entry = CST.CollectionItem;
/** Typed by its entries: the parser's own union can't be filtered. */
type Collection = (CST.BlockMap | CST.BlockSequence | CST.FlowCollection) & { items: Entry[] };

/**
 * Parse a block's YAML. A lone CR ends a line for Obsidian and not for the
 * parser, so it is read as LF; the lengths match, and offsets hold in the
 * original text.
 */
function parseBlock(yamlText: string): ParsedBlock {
  const parsed = resolve(() =>
    parseDocument(yamlText.replace(/\r(?!\n)/g, '\n'), {
      keepSourceTokens: true,
      logLevel: 'error',
    }),
  );
  if (!parsed.ok) return { ok: false, state: 'unreadable', problem: parsed.problem };
  const doc = parsed.value;
  const { contents } = doc;
  const [error] = doc.errors;
  if (!isMap(contents)) {
    if (contents === null && !error) return { ok: true, doc, properties: [], root: undefined };
    return {
      ok: false,
      state: 'not_mapping',
      problem: contents
        ? 'Frontmatter must be a YAML mapping of properties.'
        : (error?.message ?? ''),
    };
  }
  if (error) return { ok: false, state: 'unreadable', problem: error.message };
  const properties = resolve(() => propertiesOf(contents, doc));
  if (!properties.ok) return { ok: false, state: 'unreadable', problem: properties.problem };
  return { ok: true, doc, properties: properties.value, root: contents.srcToken as Collection };
}

/**
 * `read()`, or the parser's complaint about it. The parser accepts an alias with
 * no anchor and only throws once the value is resolved, and it throws outright
 * on nesting too deep for its stack.
 */
function resolve<T>(read: () => T): { ok: true; value: T } | { ok: false; problem: string } {
  try {
    return { ok: true, value: read() };
  } catch (err) {
    return { ok: false, problem: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * The entries of a map, in order, each under the name Obsidian gives it: the
 * object key the parser makes of the YAML key, so `2024` is `"2024"` and `1.10`
 * is `"1.1"`. One single-entry map per key keeps the order and the repeats an
 * object would lose.
 */
function propertiesOf(map: YAMLMap, doc: Document): Property[] {
  const keys = new YAMLSeq<YAMLMap>(doc.schema);
  keys.items = map.items.map(({ key }) => mapOf([new Pair(key, null)], doc));
  const names = (keys.toJS(doc) as Record<string, null>[]).map((one) => Object.keys(one)[0] ?? '');
  return map.items.map((pair, i) => ({
    entry: pair.srcToken ?? { start: [] },
    name: names[i] ?? '',
    pair,
  }));
}

function mapOf(items: Pair[], doc: Document): YAMLMap {
  const map = new YAMLMap(doc.schema);
  map.items = items;
  return map;
}

type Refusal = Extract<PropertyEdit, { ok: false }>['reason'];

/** What `editProperty` has to do: nothing more, refuse, or try each draft of the block's YAML until one reads as `expected`. */
type Plan =
  | { kind: 'done'; content: string }
  | { kind: 'refused'; problem: string; reason: Refusal }
  | { drafts: Iterable<string>; expected: Record<string, unknown>; kind: 'edit' };

/** The way a value or a key is written: as `yaml` would, or as JSON, which quotes what the first form can't carry. */
const STYLES = ['yaml', 'json'] as const;
type Style = (typeof STYLES)[number];

function planChange(
  note: Splice,
  block: Extract<ParsedBlock, { ok: true }>,
  key: string,
  change: PropertyChange,
): Plan {
  const { doc, properties } = block;
  const text: Text = { yaml: note.yamlText, eol: blockEol(note) };
  const unchanged: Plan = { kind: 'done', content: note.raw + note.body };
  const refused = (reason: Refusal, problem: string): Plan => ({
    kind: 'refused',
    reason,
    problem,
  });

  const rest = properties.filter((p) => p.name !== key);
  const others = resolve(
    () =>
      mapOf(
        rest.map((p) => p.pair),
        doc,
      ).toJS(doc) as Record<string, unknown>,
  );
  if (!others.ok) return refused('frontmatter_invalid', others.problem);

  /** Two spellings of one name (`1` and `"1"`) read as the last. */
  const target = properties.findLast((p) => p.name === key);
  const node = target?.pair.value;
  const current = resolve(() => (isNode(node) ? (node.toJS(doc) as unknown) : null));

  if (change.op === 'delete') {
    if (!target || !block.root) return unchanged;
    if (rest.length === 0) return { kind: 'done', content: withoutBlock(note) };
    const gone = new Set(properties.filter((p) => p.name === key).map((p) => p.entry));
    return { kind: 'edit', expected: others.value, drafts: removals(text, block.root, gone) };
  }

  if (change.op === 'rename') {
    const { newKey } = change;
    const taken = properties.some((p) => p.name === newKey);
    if (!target) {
      return refused(
        'missing',
        taken
          ? `The frontmatter has no property named \`${key}\`, but it has \`${newKey}\`, so the rename may already have been applied.`
          : `The frontmatter has no property named \`${key}\`.`,
      );
    }
    if (newKey === key) return unchanged;
    if (taken) {
      return refused('key_exists', `The frontmatter already has a property named \`${newKey}\`.`);
    }
    if (!current.ok) return refused('frontmatter_invalid', current.problem);
    const flow = block.root?.type === 'flow-collection';
    return {
      kind: 'edit',
      expected: { ...others.value, [newKey]: current.value },
      drafts: drafts(text, (style) => [
        { ...keyRange(text, target.entry), text: renderKey(newKey, flow, style) },
      ]),
    };
  }

  if (!target && !(change.op !== 'remove_items' && change.create)) {
    return refused('missing', `The frontmatter has no property named \`${key}\`.`);
  }

  if (change.op === 'remove_items') {
    if (!current.ok) return refused('frontmatter_invalid', current.problem);
    const list = isSeq(node) ? (node.srcToken as Collection | undefined) : undefined;
    if (!list || !Array.isArray(current.value)) {
      return refused('type_mismatch', `\`${key}\` is not a list.`);
    }
    const items: unknown[] = current.value;
    const kept = items.filter((item) => !change.where(item));
    if (kept.length === items.length) return unchanged;
    if (kept.length === 0) return planChange(note, block, key, { op: 'delete' });
    const gone = new Set(list.items.filter(isEntry).filter((_, i) => change.where(items[i])));
    return {
      kind: 'edit',
      expected: { ...others.value, [key]: kept },
      drafts: removals(text, list, gone),
    };
  }

  let value = change.value;
  if (change.op !== 'set') {
    if (target && !current.ok) return refused('frontmatter_invalid', current.problem);
    const merged = target
      ? mergeValues(change.op, current.ok ? current.value : undefined, value)
      : mergeable(value);
    if (merged === undefined) {
      return refused(
        'type_mismatch',
        target
          ? "The value cannot be merged with the property's current value: append and prepend need two lists, two objects, or two strings."
          : 'The note has no such property, and append and prepend can create one only from a list, an object, or a string. Set any other value with obsidian_manage_frontmatter.',
      );
    }
    value = merged;
  }
  if (target && current.ok && isDeepStrictEqual(current.value, value)) return unchanged;
  return {
    kind: 'edit',
    expected: { ...others.value, [key]: value },
    drafts: drafts(text, (style) => {
      if (!target) return [createPatch(text, block.root, key, value, style)];
      const flow = block.root?.type === 'flow-collection';
      if (change.op === 'set') return [valuePatch(text, target.entry, value, flow, style)];
      return (
        mergePatches(text, doc, node, change.op, change.value, style) ?? [
          valuePatch(text, target.entry, value, flow, style),
        ]
      );
    }),
  };
}

/** `value` when `append` or `prepend` can create a property with it: a string, a list, or an object. */
function mergeable(value: unknown): unknown {
  return typeof value === 'string' || (typeof value === 'object' && value !== null)
    ? value
    : undefined;
}

/** `current` with `value` appended or prepended, or `undefined` when the two don't merge. */
function mergeValues(op: 'append' | 'prepend', current: unknown, value: unknown): unknown {
  const [first, second] = op === 'append' ? [current, value] : [value, current];
  if (typeof first === 'string' && typeof second === 'string') return first + second;
  if (Array.isArray(first) && Array.isArray(second)) return [...first, ...second];
  /** The later spread wins a shared key: the new value on `append`, the old one on `prepend`. */
  if (isRecord(first) && isRecord(second)) return { ...first, ...second };
  return;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The line ending new lines take: the block's own, or for a new block the body's first. */
function blockEol({ hasFrontmatter, open, body }: Splice): string {
  if (hasFrontmatter) return open.slice(3);
  return /\r\n|\n/.exec(body)?.[0] ?? '\n';
}

/** The note with `yamlText` as its block's YAML, in a new block when it has none. */
function withYaml(note: Splice, yamlText: string): string {
  const eol = blockEol(note);
  if (!note.hasFrontmatter) return `---${eol}${yamlText}${eol}---${eol}${note.body}`;
  /** An empty block has no line break of its own before the closing `---`. */
  const gap = note.close.startsWith('-') ? eol : '';
  return note.open + yamlText + gap + note.close + note.body;
}

/** The note without its block, and without the blank lines that set it off from the body. */
function withoutBlock({ body }: Splice): string {
  return body.replace(/^(?:[ \t]*(?:\r\n|\r|\n))+/, '');
}

/** What is wrong with `next`, or `undefined` when it still has `body` and its block reads as `expected`. */
function draftProblem(
  next: string,
  yamlText: string,
  body: string,
  expected: Record<string, unknown>,
  key: string,
): string | undefined {
  const after = splice(next);
  if (after.yamlText !== yamlText || after.body !== body) {
    return 'The edit would move the end of the frontmatter block.';
  }
  const read = readBlock(yamlText);
  if ('problem' in read) return `The edit would leave a block that can't be read: ${read.problem}`;
  const properties = read.state === 'properties' ? read.properties : {};
  const changed = Object.keys({ ...expected, ...properties }).find(
    (name) =>
      !(Object.hasOwn(expected, name) && Object.hasOwn(properties, name)) ||
      !isDeepStrictEqual(properties[name], expected[name]),
  );
  if (changed === undefined) return;
  return changed === key
    ? `\`${key}\` is written in a form this edit can't change without rewriting it.`
    : `The edit would also change how \`${changed}\` reads.`;
}

/** The block's YAML and the line ending its new lines take. */
interface Text {
  eol: string;
  yaml: string;
}

interface Range {
  from: number;
  to: number;
}

/** `[from, to)` of the block's YAML, replaced by `text`. */
interface Patch extends Range {
  text: string;
}

/** `yaml` with `patches` applied. Ranges may touch or overlap; text goes in at each `from`, in order. */
function applyPatches(yaml: string, patches: Patch[]): string {
  let out = '';
  let at = 0;
  for (const patch of patches.toSorted((a, b) => a.from - b.from)) {
    out += yaml.slice(at, Math.max(at, patch.from)) + patch.text;
    at = Math.max(at, patch.to);
  }
  return out + yaml.slice(at);
}

/** The block's YAML with `patches` applied, once per style, first choice first. */
function* drafts({ yaml }: Text, patches: (style: Style) => Patch[]): Generator<string> {
  for (const style of STYLES) yield applyPatches(yaml, patches(style));
}

const BREAK = /[\r\n]/;

/** Where the line that holds `at` starts. CRLF, LF, and a lone CR each end a line. */
export function lineStart(text: string, at: number): number {
  let start = at;
  while (start > 0 && !BREAK.test(text[start - 1] ?? '')) start--;
  return start;
}

/** The end of the line holding `at`, before its line break. */
function lineEnd(yaml: string, at: number): number {
  let end = at;
  while (end < yaml.length && !BREAK.test(yaml[end] ?? '')) end++;
  return end;
}

/** The offset past the line ending at `at`, or `at` when none is there. */
export function afterLineBreak(text: string, at: number): number {
  if (text.startsWith('\r\n', at)) return at + 2;
  return BREAK.test(text[at] ?? '') ? at + 1 : at;
}

/** The first offset at or after `at` that holds no space or tab. */
export function skipBlanks(text: string, at: number): number {
  let next = at;
  while (text[next] === ' ' || text[next] === '\t') next++;
  return next;
}

/** Tokens that open an entry ahead of its key or value. */
const ENTRY_MARKS = new Set<string>(['anchor', 'tag', 'explicit-key-ind', 'seq-item-ind']);

const isProp = ({ type }: CST.SourceToken) => type === 'anchor' || type === 'tag';
const endOf = ({ offset, source }: CST.SourceToken) => offset + source.length;

/** False for the tokens a collection keeps only for a comment or a trailing comma. */
function isEntry({ start, key, sep, value }: Entry): boolean {
  return Boolean(key || sep || value) || start.some((token) => ENTRY_MARKS.has(token.type));
}

function colonOf({ sep }: Entry): CST.SourceToken | undefined {
  return sep?.find((token) => token.type === 'map-value-ind');
}

function entryStart(entry: Entry): number {
  const mark = entry.start.find((token) => ENTRY_MARKS.has(token.type));
  return (mark ?? entry.key ?? colonOf(entry) ?? entry.value)?.offset ?? 0;
}

/** Just past the last character of an entry that isn't a comment or space. */
function entryEnd({ start, key, sep, value }: Entry): number {
  if (value) return tokenEnd(value);
  const last = sep?.findLast((token) => isProp(token) || token.type === 'map-value-ind');
  if (last) return endOf(last);
  if (key) return tokenEnd(key);
  const mark = start.findLast((token) => ENTRY_MARKS.has(token.type));
  return mark ? endOf(mark) : 0;
}

/** Just past `token`. A block scalar runs through its own last line break. */
function tokenEnd(token: CST.Token): number {
  switch (token.type) {
    case 'block-map':
    case 'block-seq': {
      const last = (token.items as Entry[]).findLast(isEntry);
      return last ? entryEnd(last) : token.offset;
    }
    case 'flow-collection':
      return token.end[0] ? endOf(token.end[0]) : token.offset;
    case 'block-scalar':
      return (
        token.offset +
        token.props.reduce(
          (length, prop) => length + ('source' in prop ? prop.source.length : 0),
          0,
        ) +
        token.source.length
      );
    default:
      return token.offset + ('source' in token ? token.source.length : 0);
  }
}

/** `end`, or the end of the line before it when `end` sits behind a line break. */
function beforeBreak(yaml: string, end: number): number {
  if (!BREAK.test(yaml[end - 1] ?? '')) return end;
  return end - (yaml.startsWith('\r\n', end - 2) ? 2 : 1);
}

/** The end of the last line `entry` has text on, before its line break. */
function lastLineEnd(yaml: string, entry: Entry): number {
  const end = entryEnd(entry);
  const text = beforeBreak(yaml, end);
  return text < end ? text : lineEnd(yaml, end);
}

/**
 * The end of the last line that belongs to a block entry, before its line break:
 * its own last line, or the last comment line below it that is indented deeper
 * than the entry.
 */
function blockEnd(yaml: string, entry: Entry): number {
  const start = entryStart(entry);
  const column = start - lineStart(yaml, start);
  let end = lastLineEnd(yaml, entry);
  for (let line = afterLineBreak(yaml, end); line < yaml.length; ) {
    const text = skipBlanks(yaml, line);
    const to = lineEnd(yaml, text);
    if (yaml[text] === '#' && text - line > column) end = to;
    else if (text < to) break;
    line = afterLineBreak(yaml, to);
  }
  return end;
}

/** The text of an entry's key, or the empty place it would take. */
function keyRange({ yaml }: Text, entry: Entry): Range {
  const { key } = entry;
  if (!key) {
    const at = colonOf(entry)?.offset ?? entryEnd(entry);
    return { from: at, to: at };
  }
  return { from: key.offset, to: beforeBreak(yaml, tokenEnd(key)) };
}

/**
 * Long lines and quoted strings stay on one line, flow collections stay
 * unpadded, and an object used twice is written twice instead of anchored.
 */
const RENDER = {
  lineWidth: 0,
  doubleQuotedMinMultiLineLength: Number.POSITIVE_INFINITY,
  flowCollectionPadding: false,
  aliasDuplicateObjects: false,
} as const;

/** `value` as block YAML with no final line break. */
function renderBlock(value: unknown): string {
  return stringify(value, RENDER).replace(/\n$/, '');
}

/**
 * The entries of `value`, a list or an object, as they go between `[]` or `{}`,
 * on one line. A string the emitter would break over several is written as JSON,
 * with its line breaks escaped.
 */
function renderFlow(value: object, style: Style): string {
  const text = stringify(value, { ...RENDER, collectionStyle: 'flow' }).trimEnd();
  return (style === 'json' || text.includes('\n') ? JSON.stringify(value) : text).slice(1, -1);
}

/** The entries of a list, as they go in one of that style. */
function renderItems(items: unknown[], flow: boolean, style: Style): string {
  if (flow) return renderFlow(items, style);
  return style === 'json'
    ? items.map((item) => `- ${JSON.stringify(item)}`).join('\n')
    : renderBlock(items);
}

/** What follows a key's colon: ` v`, or in block style also ` |-\n  v` and `\n  - v`. */
function renderValue(value: unknown, flow: boolean, style: Style): string {
  if (style === 'json') return ` ${JSON.stringify(value)}`;
  return flow ? ` ${renderFlow([value], style)}` : renderBlock({ k: value }).slice(2);
}

function renderKey(key: string, flow: boolean, style: Style): string {
  const pair = flow ? renderFlow({ [key]: 0 }, 'yaml') : renderBlock({ [key]: 0 });
  /** A key too long or too odd for `key: value` comes back as `? key`. */
  const plain = style === 'yaml' && !pair.startsWith('? ') && pair.endsWith(': 0');
  return plain ? pair.slice(0, -3) : JSON.stringify(key);
}

function renderPair(key: string, value: unknown, flow: boolean, style: Style): string {
  return flow || style === 'json'
    ? `${renderKey(key, flow, style)}:${renderValue(value, flow, style)}`
    : renderBlock({ [key]: value });
}

/** `text` with every line after its first indented to `column`; blank lines stay blank. */
function hang(text: string, column: number, eol: string): string {
  const pad = ' '.repeat(column);
  return text
    .split('\n')
    .map((line, i) => (i > 0 && line ? pad + line : line))
    .join(eol);
}

/**
 * Replace the value of `entry`. A value that fits on one line takes the exact
 * place of the old text, so what surrounds it stays. A block value, old or new,
 * takes the rest of the key's line and keeps the comment there.
 */
function valuePatch(
  { yaml, eol }: Text,
  entry: Entry,
  value: unknown,
  flow: boolean,
  style: Style,
): Patch {
  const start = entryStart(entry);
  const text = renderValue(value, flow, style);
  const colon = colonOf(entry);
  if (!colon) {
    /** `? key` in a block, or a bare `key` in `{key}`. */
    if (flow) return insertion(entryEnd(entry), `:${text}`);
    const column = start - lineStart(yaml, start);
    const at = lastLineEnd(yaml, entry);
    return insertion(at, eol + ' '.repeat(column) + hang(`:${text}`, column, eol));
  }

  const { value: old } = entry;
  const wasBlock =
    old?.type === 'block-map' || old?.type === 'block-seq' || old?.type === 'block-scalar';
  if (!wasBlock && !text.includes('\n')) {
    const from = entry.sep?.find(isProp)?.offset ?? old?.offset;
    return from === undefined
      ? insertion(endOf(colon), text)
      : { from, to: entryEnd(entry), text: text.slice(1) };
  }

  const end = lastLineEnd(yaml, entry);
  const beside = old && !wasBlock ? yaml.slice(entryEnd(entry), end) : '';
  const comment = (keyLineComment(entry) + beside).trimEnd();
  const [head = '', ...lines] = text.split('\n');
  const column = start - lineStart(yaml, start);
  return {
    from: endOf(colon),
    to: end,
    text: hang([head + comment, ...lines].join('\n'), column, eol),
  };
}

function insertion(at: number, text: string): Patch {
  return { from: at, to: at, text };
}

/** The comment on the key's own line and the space before it, when the value doesn't come between them. */
function keyLineComment({ sep = [], value }: Entry): string {
  const colon = sep.findIndex((token) => token.type === 'map-value-ind');
  const header = value?.type === 'block-scalar' ? value.props : [];
  let space = '';
  for (const token of [...sep.slice(colon + 1), ...header]) {
    if (token.type === 'newline') return '';
    if (token.type === 'comment') return space + token.source;
    space = token.type === 'space' ? token.source : '';
  }
  return '';
}

/** Add `key` after the last property, or after the comments of a block that has none. */
function createPatch(
  text: Text,
  root: Collection | undefined,
  key: string,
  value: unknown,
  style: Style,
): Patch {
  if (root) {
    const flow = root.type === 'flow-collection';
    return insertPatch(text, root, renderPair(key, value, flow, style), 'append');
  }
  const { yaml, eol } = text;
  const gap = yaml === '' || BREAK.test(yaml.at(-1) ?? '') ? '' : eol;
  return insertion(yaml.length, gap + hang(renderPair(key, value, false, style), 0, eol));
}

/** Put `rendered` before the first entry of `collection`, or after its last. */
function insertPatch(
  { yaml, eol }: Text,
  collection: Collection,
  rendered: string,
  op: 'append' | 'prepend',
): Patch {
  const first = collection.items.find(isEntry);
  const last = collection.items.findLast(isEntry);
  /** Only `[]` and `{}` have no entry. */
  if (!first || !last) return insertion(collection.offset + 1, rendered);
  if (collection.type === 'flow-collection') {
    return op === 'prepend'
      ? insertion(entryStart(first), `${rendered}, `)
      : insertion(entryEnd(last), `, ${rendered}`);
  }
  const start = entryStart(first);
  const column = start - lineStart(yaml, start);
  const lines = hang(rendered, column, eol);
  const pad = ' '.repeat(column);
  return op === 'prepend'
    ? insertion(start, lines + eol + pad)
    : insertion(blockEnd(yaml, last), eol + pad + lines);
}

/**
 * Append or prepend to a list or an object in place, so the entries already
 * there keep their text, or `undefined` when the value isn't written as one
 * (a string, an alias).
 */
function mergePatches(
  text: Text,
  doc: Document,
  node: unknown,
  op: 'append' | 'prepend',
  value: unknown,
  style: Style,
): Patch[] | undefined {
  if (isSeq(node) && node.srcToken) {
    const list = node.srcToken as Collection;
    const flow = list.type === 'flow-collection';
    return [insertPatch(text, list, renderItems(value as unknown[], flow, style), op)];
  }
  if (!isMap(node) || !node.srcToken) return;
  const map = node.srcToken as Collection;
  const flow = map.type === 'flow-collection';
  const present = new Map(propertiesOf(node, doc).map((p) => [p.name, p.entry]));
  const patches: Patch[] = [];
  const added: string[] = [];
  for (const [name, item] of Object.entries(value as Record<string, unknown>)) {
    const entry = present.get(name);
    if (!entry) added.push(renderPair(name, item, flow, style));
    else if (op === 'append') patches.push(valuePatch(text, entry, item, flow, style));
  }
  if (added.length > 0) patches.push(insertPatch(text, map, added.join(flow ? ', ' : '\n'), op));
  return patches;
}

/**
 * The block's YAML without the entries in `gone`, which leave at least one
 * behind. Taking the last line out leaves the break above it to the closing
 * `---`, so that break goes first; it stays in the second draft, for a block
 * scalar above that counts its trailing line breaks (`|+`).
 */
function* removals(
  { yaml }: Text,
  collection: Collection,
  gone: ReadonlySet<Entry>,
): Generator<string> {
  const patches =
    collection.type === 'flow-collection'
      ? flowRemovals(yaml, collection, gone)
      : collection.items
          .filter((entry) => gone.has(entry))
          .map((entry) => ({
            from: lineStart(yaml, entryStart(entry)),
            to: afterLineBreak(yaml, blockEnd(yaml, entry)),
            text: '',
          }));
  const out = applyPatches(yaml, patches);
  const tookLastLine = patches.some(({ to }) => to === yaml.length);
  if (tookLastLine && !BREAK.test(yaml.at(-1) ?? '')) yield out.replace(/(?:\r\n|\r|\n)$/, '');
  yield out;
}

/**
 * Take entries out of `[…]` or `{…}`. Each goes with the comma after it and the
 * comment beside it, and with its whole line when nothing else is on it. When
 * the last entry goes and has no comma after it, the one before it goes too.
 */
function flowRemovals(
  yaml: string,
  { items }: CST.FlowCollection,
  gone: ReadonlySet<Entry>,
): Patch[] {
  const commaAfter = (i: number) => items[i + 1]?.start.find((token) => token.type === 'comma');
  const patches: Patch[] = [];
  const cut = (from: number, to: number) => patches.push({ from, to, text: '' });
  let kept = -1;
  let last = -1;
  for (const [i, entry] of items.entries()) {
    if (!gone.has(entry)) {
      if (isEntry(entry)) kept = last = i;
      continue;
    }
    last = i;
    let from = entryStart(entry);
    let to = entryEnd(entry);
    const comma = commaAfter(i);
    if (comma && skipBlanks(yaml, to) === comma.offset) to = skipBlanks(yaml, endOf(comma));
    else if (comma) cut(comma.offset, endOf(comma));
    const beside = skipBlanks(yaml, to);
    const lineDone = yaml[beside] === '#' ? lineEnd(yaml, beside) : beside;
    if (lineDone === yaml.length || BREAK.test(yaml[lineDone] ?? '')) {
      while (from > 0 && (yaml[from - 1] === ' ' || yaml[from - 1] === '\t')) from--;
      const ownLine = from === 0 || BREAK.test(yaml[from - 1] ?? '');
      to = ownLine ? afterLineBreak(yaml, lineDone) : lineDone;
    }
    cut(from, to);
  }
  const comma = commaAfter(kept);
  if (kept >= 0 && last > kept && !commaAfter(last) && comma) {
    /** On one line, the space up to the entry that went goes with the comma. */
    const next = skipBlanks(yaml, endOf(comma));
    const sameLine = yaml[next] !== '#' && !BREAK.test(yaml[next] ?? '');
    cut(comma.offset, sameLine ? next : endOf(comma));
  }
  return patches;
}
