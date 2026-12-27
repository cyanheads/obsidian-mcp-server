/**
 * @fileoverview How `obsidian_replace_in_note` matches text. `compileMatcher` is
 * the one compiler behind both the replacement a call runs and the retries in
 * `missExplainer` that say why one matched nothing, so every suggested change
 * makes the number of matches the notice gives.
 * @module mcp-server/tools/definitions/_shared/replace-match
 */

import { inlineLiteral } from './markdown.js';
import { nameRegexSafetyIssue } from './regex-safety.js';

/**
 * Length cap for `useRegex` patterns — higher than the 256 default for name
 * filters, since body-wide replace patterns are legitimately longer. The
 * nested-quantifier guard applies regardless of length.
 */
export const REPLACE_REGEX_MAX_LENGTH = 1024;

/** The part of a replacement that decides what it matches. */
export interface MatchOptions {
  caseSensitive: boolean;
  flexibleWhitespace: boolean;
  replaceAll: boolean;
  search: string;
  useRegex: boolean;
  wholeWord: boolean;
}

/** A compiled replacement. */
export interface Matcher {
  /** Matches the replacement would change in `text`: at most 1 without `replaceAll`. */
  count(text: string): number;
  /** `text` with those matches replaced. `$1`, `$<name>`, and `$&` expand in regex mode only. */
  replace(text: string, replacement: string): string;
}

/** Scripts written without spaces, or whose words take attached endings. */
const UNSPACED_SCRIPT =
  '[\\p{scx=Han}\\p{scx=Hira}\\p{scx=Kana}\\p{scx=Hang}\\p{scx=Thai}\\p{scx=Laoo}\\p{scx=Khmr}\\p{scx=Mymr}]';

/**
 * A word character: the `\w` UTS #18 Annex C recommends, with `_` as its only
 * connector. The emoji variation selectors and the keycap are marks too, but
 * part of the emoji before them, not of a word.
 */
const WORD_CHARACTER =
  '(?![\\uFE0E\\uFE0F\\u20E3])[\\p{Alphabetic}\\p{M}\\p{Nd}\\p{Join_Control}_]';

/**
 * A position that doesn't cut a word in two: not between two word characters of
 * the same kind, where the kinds are the unspaced scripts and everything else.
 * Needs the `u` flag.
 */
const WORD_EDGE = [`(?!${UNSPACED_SCRIPT})`, `(?=${UNSPACED_SCRIPT})`]
  .map((kind) => kind + WORD_CHARACTER)
  .map((character) => `(?<!${character}(?=${character}))`)
  .join('');

/** `WORD_EDGE`, compiled here for every search to share: V8 takes far longer over it than over a search. */
const WORD_EDGE_AT = new RegExp(WORD_EDGE, 'uy');
const NEXT_WORD_EDGE = new RegExp(WORD_EDGE, 'gu');

function isWordEdge(text: string, index: number): boolean {
  WORD_EDGE_AT.lastIndex = index;
  return WORD_EDGE_AT.test(text);
}

/** The first word edge after the character at `index`. The end of `text` is one. */
function nextWordEdge(text: string, index: number): number {
  // By code point: from inside a surrogate pair, the search would start over at `index`.
  NEXT_WORD_EDGE.lastIndex = index + ((text.codePointAt(index) ?? 0) > 0xffff ? 2 : 1);
  return NEXT_WORD_EDGE.exec(text)?.index ?? text.length;
}

/**
 * Compile a replacement. Throws the engine's `SyntaxError` on a `useRegex`
 * pattern that is not valid by itself; the length and nested-quantifier limits
 * are the caller's to check.
 */
export function compileMatcher(options: MatchOptions): Matcher {
  const { caseSensitive, flexibleWhitespace, replaceAll, search, useRegex, wholeWord } = options;
  if (wholeWord && !useRegex) return literalWordMatcher(options);
  // An exact search stays a string: engines refuse to compile a long enough pattern.
  const target = useRegex || !caseSensitive || flexibleWhitespace ? toRegExp(options) : search;
  return {
    count(text) {
      if (typeof target === 'string') {
        return replaceAll ? text.split(target).length - 1 : Number(text.includes(target));
      }
      const matches = text.match(target);
      if (matches === null) return 0;
      return replaceAll ? matches.length : 1;
    },
    replace(text, replacement) {
      // `$$` is the replacement-string escape for `$`.
      const value = useRegex ? replacement : replacement.replaceAll('$', '$$$$');
      return replaceAll ? text.replaceAll(target, value) : text.replace(target, value);
    },
  };
}

/**
 * A literal search with `wholeWord`: the search by itself, then `isWordEdge` at
 * both ends of each hit. From one start a literal has one place to end, except
 * at whitespace, which is an edge anyway, so this finds what `WORD_EDGE` in the
 * pattern would. Regex mode needs it there, since the pattern can match another
 * way when an edge fails.
 */
function literalWordMatcher(options: MatchOptions): Matcher {
  const { caseSensitive, replaceAll, search } = options;
  // `\w` is part of the word rule, and lets the engine pass over most hits inside a longer word.
  const before = /^\w/.test(search) ? '(?<!\\w)' : '';
  const after = /\w$/.test(search) ? '(?!\\w)' : '';
  const pattern = new RegExp(
    `${before}${literalPattern(options)}${after}`,
    caseSensitive ? 'gu' : 'giu',
  );
  const hitsIn = (text: string): Array<[start: number, end: number]> => {
    const hits: Array<[start: number, end: number]> = [];
    pattern.lastIndex = 0;
    for (let hit = pattern.exec(text); hit !== null; hit = pattern.exec(text)) {
      const end = pattern.lastIndex;
      if (isWordEdge(text, hit.index) && isWordEdge(text, end)) {
        hits.push([hit.index, end]);
        if (!replaceAll) break;
      } else {
        pattern.lastIndex = nextWordEdge(text, hit.index);
      }
    }
    return hits;
  };
  return {
    count: (text) => hitsIn(text).length,
    replace(text, replacement) {
      let replaced = '';
      let from = 0;
      for (const [start, end] of hitsIn(text)) {
        replaced += text.slice(from, start) + replacement;
        from = end;
      }
      return replaced + text.slice(from);
    },
  };
}

function toRegExp(options: MatchOptions): RegExp {
  const { search, wholeWord } = options;
  const flags = `${options.replaceAll ? 'g' : ''}${options.caseSensitive ? '' : 'i'}`;
  if (options.useRegex) {
    if (!wholeWord) return new RegExp(search, flags);
    /**
     * Compiled bare before it is wrapped: the group around it would balance a
     * pattern like `a)|(?:b`, which is no regex by itself. A pattern valid only
     * without `u` falls back to `\b`, and one valid neither way throws here.
     */
    if (compiles(search, `${flags}u`)) {
      return new RegExp(`${WORD_EDGE}(?:${search})${WORD_EDGE}`, `${flags}u`);
    }
    const { source } = new RegExp(search, flags);
    return new RegExp(`\\b(?:${source})\\b`, flags);
  }
  return new RegExp(literalPattern(options), flags);
}

/** The pattern that matches a literal search. */
function literalPattern({ flexibleWhitespace, search }: MatchOptions): string {
  const pattern = search.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  if (!flexibleWhitespace) return pattern;
  // A leading run matches only from its first character, so the scan stays linear in the text.
  return pattern.replace(/^\s+/, '(?<!\\s)\\s+').replace(/\s+/g, '\\s+');
}

function compiles(pattern: string, flags: string): boolean {
  try {
    new RegExp(pattern, flags);
    return true;
  } catch {
    return false;
  }
}

/** Which part of a note the replacements run over. */
export type ReplaceScope = 'body' | 'both' | 'frontmatter';

/** A note's two editable parts. A note without a frontmatter block has an empty `frontmatter`. */
export type NoteParts = Record<'body' | 'frontmatter', string>;

/** The parts `scope` selects, in the order a replacement runs over them. */
export function partsInScope(scope: ReplaceScope): Array<keyof NoteParts> {
  return scope === 'both' ? ['frontmatter', 'body'] : [scope];
}

const NOTHING_IN_SCOPE: Record<ReplaceScope, string> = {
  body: ' There is no body text to search.',
  both: ' There is no text to search.',
  frontmatter: ' There are no frontmatter properties to search.',
};

/** One change to the call that might make it match: how to say it, and the options it sets. */
interface Relaxation {
  change: string;
  options: Partial<MatchOptions>;
}

/**
 * What says why a replacement of one call matched nothing: `matched nothing.`,
 * then what would have matched, or which checks found nothing either.
 * `original` is the note before the call's first replacement, and `parts` the
 * note as the replacement that missed saw it. Every count comes from
 * `compileMatcher` under the changed options, over the text the changed call
 * would run on.
 */
export function missExplainer(
  scope: ReplaceScope,
  original: Readonly<NoteParts>,
): (options: MatchOptions, parts: Readonly<NoteParts>) => string {
  const foldText = textFolder();
  return (options, parts) => explainMiss(options, scope, parts, original, foldText);
}

function explainMiss(
  options: MatchOptions,
  scope: ReplaceScope,
  parts: Readonly<NoteParts>,
  original: Readonly<NoteParts>,
  foldText: (text: string) => FoldedText,
): string {
  const selected = partsInScope(scope);
  const textsOf = (note: Readonly<NoteParts>) =>
    selected.map((part) => note[part]).filter((text) => text !== '');

  if (
    selected.some((part) => parts[part] !== original[part]) &&
    countMatches(options, textsOf(original))
  ) {
    return 'matched nothing. An earlier replacement in this call changed the text it would have matched.';
  }

  const texts = textsOf(parts);
  const missed = `matched nothing.${texts.length === 0 ? NOTHING_IN_SCOPE[scope] : ''}`;
  const other = scope === 'both' ? undefined : scope === 'body' ? 'frontmatter' : 'body';
  const elsewhere =
    other && parts[other] !== ''
      ? { change: `\`scope: "${other}"\``, texts: [parts[other]] }
      : undefined;
  const relaxations = relaxationsOf(options, [...texts, ...(elsewhere?.texts ?? [])]);

  const tried: string[] = [];
  const hits: string[] = [];
  const attempt = (change: string, changed: MatchOptions, over: readonly string[]) => {
    const count = countMatches(changed, over);
    if (count === undefined) return;
    tried.push(change);
    if (count > 0) hits.push(`${matches(count)} with ${change}`);
  };
  if (elsewhere) attempt(elsewhere.change, options, elsewhere.texts);
  if (texts.length > 0) {
    for (const { change, options: changed } of relaxations) {
      attempt(change, { ...options, ...changed }, texts);
    }
  }
  if (hits.length > 0) return `${missed} It would have had ${hits.join(', or ')}.`;

  const places = [
    ...(texts.length > 0 ? [{ change: undefined, texts }] : []),
    ...(elsewhere ? [elsewhere] : []),
  ];
  const combined = options.useRegex
    ? combineRelaxations(options, relaxations, places)
    : combineSpelling(options, places, foldText);
  if (combined.hit) return `${missed} It would have had ${combined.hit}.`;
  if (combined.tried) tried.push(combined.tried);
  return tried.length > 0
    ? `${missed} These checks found nothing either: ${tried.join(', ')}.`
    : missed;
}

/** Texts one call would run over, and the `scope` change that call needs, if any. */
interface Place {
  change: string | undefined;
  texts: readonly string[];
}

/** What the last check came to: the match it found, or how to name it among the checks that found none. */
interface Combined {
  hit?: string;
  tried?: string;
}

/** Regex mode's last check: every relaxation at once. */
function combineRelaxations(
  options: MatchOptions,
  relaxations: readonly Relaxation[],
  places: readonly Place[],
): Combined {
  const relaxed: MatchOptions = Object.assign({}, options, ...relaxations.map((r) => r.options));
  let tried: string | undefined;
  for (const { change, texts } of places) {
    const changes = [change, ...relaxations.map((r) => r.change)].filter((c) => c !== undefined);
    // One change by itself has been tried already.
    if (changes.length < 2) continue;
    const count = countMatches(relaxed, texts);
    if (count === undefined) continue;
    if (count > 0) return { hit: `${matches(count)} with ${allOf(changes)}` };
    tried = 'all of these at once';
  }
  return tried ? { tried } : {};
}

/**
 * Literal mode's last check: the note's own spelling of `search`, up to letter
 * case, whitespace, quote and dash characters, and how accents are encoded.
 */
function combineSpelling(
  options: MatchOptions,
  places: readonly Place[],
  foldText: (text: string) => FoldedText,
): Combined {
  if (places.length === 0 || !/\S/.test(options.search)) return {};
  for (const { change, texts } of places) {
    const spellings = texts
      .map((text) => findSpelling(foldText(text), options))
      .filter((s) => s !== undefined);
    const spelling = spellings.find((s) => s.wholeWord === options.wholeWord) ?? spellings[0];
    if (!spelling) continue;
    const count = countMatches({ ...options, ...spelling }, texts);
    if (!count) continue;
    const changes = [
      change,
      spelling.wholeWord === options.wholeWord ? undefined : '`wholeWord: false`',
      spelling.search === options.search
        ? undefined
        : describeSpelling(spelling.search, options.search),
    ].filter((c) => c !== undefined);
    return { hit: `${matches(count)} with ${allOf(changes)}` };
  }
  return { tried: 'any mix of letter case, whitespace, quote, dash, and accent forms' };
}

function matches(count: number): string {
  return `${count} ${count === 1 ? 'match' : 'matches'}`;
}

function allOf(changes: readonly string[]): string {
  return changes.length === 1 ? `${changes[0]}` : `these together: ${changes.join(', ')}`;
}

/**
 * Matches a call with `options` would make over `texts`, or `undefined` when the
 * engine refuses its pattern: V8 rejects one that is too long only when it runs.
 */
function countMatches(options: MatchOptions, texts: readonly string[]): number | undefined {
  try {
    const matcher = compileMatcher(options);
    let count = 0;
    for (const text of texts) {
      count += matcher.count(text);
      if (count > 0 && !options.replaceAll) break;
    }
    return count;
  } catch (err) {
    if (err instanceof SyntaxError) return;
    throw err;
  }
}

/**
 * The changes worth trying on `options` over `texts`: ones the call doesn't
 * already have, that can make a difference to `search`, and whose cost stays in
 * proportion to the call's own.
 */
function relaxationsOf(options: MatchOptions, texts: readonly string[]): Relaxation[] {
  const { search, useRegex } = options;
  const relaxations: Relaxation[] = [];
  if (useRegex) {
    const perLine = anchorToLines(search);
    if (
      perLine !== search &&
      nameRegexSafetyIssue(perLine, REPLACE_REGEX_MAX_LENGTH) === undefined &&
      texts.every((text) => perLineReach(search, text) <= MAX_PER_LINE_REACH)
    ) {
      relaxations.push({
        change: `\`${LINE_START}\` for \`^\` and \`${LINE_END}\` for \`$\``,
        options: { search: perLine },
      });
    }
  }
  if (options.wholeWord) {
    relaxations.push({ change: '`wholeWord: false`', options: { wholeWord: false } });
  }
  // These compile `search` into a pattern. The spelling check covers a longer literal search.
  if (useRegex || search.length <= REPLACE_REGEX_MAX_LENGTH) {
    if (options.caseSensitive && search.toLowerCase() !== search.toUpperCase()) {
      relaxations.push({ change: '`caseSensitive: false`', options: { caseSensitive: false } });
    }
    // On a whitespace-only search this would match every line break in the note.
    if (!useRegex && !options.flexibleWhitespace && /\s/.test(search) && /\S/.test(search)) {
      relaxations.push({
        change: '`flexibleWhitespace: true`',
        options: { flexibleWhitespace: true },
      });
    }
  }
  return relaxations;
}

/** What `^` and `$` have to become to match at each line, under LF and CRLF alike. */
const LINE_START = '(?<=^|\\n)';
const LINE_END = '(?=\\r?\\n|$)';

/** An escape, a class, or an anchor. An escaped `^` or `$`, and one inside a class, is no anchor. */
const PATTERN_TOKEN = /\\[pP]\{[^}]*\}|\\.|\[(?:\\.|[^\]\\])*\]?|[$^]/gs;

/** `pattern` with each anchor in its per-line form. */
function anchorToLines(pattern: string): string {
  return pattern.replace(PATTERN_TOKEN, (token) => {
    if (token === '^') return LINE_START;
    return token === '$' ? LINE_END : token;
  });
}

/** The most characters the per-line check may visit at worst, a fraction of a second's work. */
const MAX_PER_LINE_REACH = 100_000_000;

/**
 * An upper bound on the characters `pattern` visits when its `^` is tried at
 * every line of `text` instead of once; `$` adds no starting point. A pattern
 * that stays on its line stays in proportion to the text. One that can run past
 * a line break can cover, from each line, as far as its repeats reach: a token
 * that matches a line break, its longest run in the text; a repeated group
 * holding one, or a `.` under the `s` modifier, the whole text.
 */
function perLineReach(pattern: string, text: string): number {
  const tokens: string[] = pattern.match(PATTERN_TOKEN) ?? [];
  if (!tokens.includes('^')) return 0;
  const crossing = tokens.filter(matchesLineBreak);
  const structure = pattern.replace(PATTERN_TOKEN, 'x');
  const crossesAnywhere =
    /\(\?[a-z]*s/.test(structure) || (crossing.length > 0 && /\)(?:[*+]|\{\d+,)/.test(structure));
  let reach = text.split('\n').length * (crossesAnywhere ? text.length : 1);
  for (const token of new Set(crossing)) {
    const runs = text.match(new RegExp(`(?:${token})+`, `g${unicodeFlag(token)}`)) ?? [];
    const longest = runs.reduce((length, run) => Math.max(length, run.length), 1);
    reach *= longest ** crossing.filter((other) => other === token).length;
  }
  return reach;
}

function matchesLineBreak(token: string): boolean {
  return new RegExp(`^(?:${token})$`, unicodeFlag(token)).test('\n');
}

/** `u` where `token` compiles with it, so `\P{L}` reads as the property it names. */
function unicodeFlag(token: string): 'u' | '' {
  return compiles(token, 'u') ? 'u' : '';
}

/** The spelling a note has for a search, and whether `wholeWord` can stay as sent. */
interface Spelling {
  search: string;
  wholeWord: boolean;
}

/**
 * How `note` spells `search` where they are equal once folded: the first
 * occurrence that is a whole word when `wholeWord` asks for one, else the first.
 * An occurrence that would start or end inside a character is passed over.
 */
function findSpelling(note: FoldedText, { search, wholeWord }: MatchOptions): Spelling | undefined {
  const needle = fold(search);
  const { folded, text } = note;
  let hit = folded.indexOf(needle);
  if (hit === -1) return;
  const { starts } = note;
  let first: string | undefined;
  for (; hit !== -1; hit = folded.indexOf(needle, hit + needle.length)) {
    const start = starts[hit] ?? -1;
    const end = starts[hit + needle.length] ?? -1;
    if (start === -1 || end === -1) continue;
    const found = text.slice(start, end);
    if (!wholeWord || (isWordEdge(text, start) && isWordEdge(text, end))) {
      return { search: found, wholeWord };
    }
    first ??= found;
  }
  return first === undefined ? undefined : { search: first, wholeWord: false };
}

/** A text as the spelling check compares it, with `characterStarts` worked out once a search is found in it. */
class FoldedText {
  readonly text: string;
  readonly folded: string;
  #starts: Int32Array | undefined;

  constructor(text: string) {
    this.text = text;
    this.folded = fold(text);
  }

  get starts(): Int32Array {
    this.#starts ??= characterStarts(this.text, this.folded.length);
    return this.#starts;
  }
}

/**
 * Folds texts, keeping the last two: a note has two parts, and consecutive
 * misses run over the same ones until a replacement changes them.
 */
function textFolder(): (text: string) => FoldedText {
  let kept: FoldedText[] = [];
  return (text) => {
    const wanted = kept.find((folded) => folded.text === text) ?? new FoldedText(text);
    kept = [wanted, ...kept.filter((folded) => folded !== wanted)].slice(0, 2);
    return wanted;
  };
}

/**
 * `text` without the differences the spelling check looks past: canonically
 * equal spellings of an accented letter, letter case, quote and dash variants,
 * and the length and kind of a whitespace run. Outside whitespace, a character
 * folds to as many code units as its NFD form has, which `characterStarts`
 * relies on.
 */
function fold(text: string): string {
  return (
    text
      // Unicode's stream-safe limit: a longer run of marks is ordered in pieces, which keeps this linear.
      .split(/(?<=\p{M}{30})/u)
      .map((piece) => piece.normalize('NFD'))
      .join('')
      .toLowerCase()
      .replace(/ς/g, 'σ')
      .replace(/[\u2018-\u201B\u02BC\u2032\uFF07]/g, "'")
      .replace(/[\u201C-\u201F\u2033\uFF02]/g, '"')
      .replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-')
      // A single space is left alone, so prose costs no substitutions.
      .replace(/\s{2,}|[^\S ]/g, ' ')
  );
}

/**
 * For each offset in `fold(text)`, the index in `text` of the character that
 * starts there, and -1 where none does: inside a character's folded form, or
 * before a mark, which belongs to the letter it follows. The last entry is the
 * end of `text`.
 */
function characterStarts(text: string, foldedLength: number): Int32Array {
  const starts = new Int32Array(foldedLength + 1).fill(-1);
  let offset = 0;
  let index = 0;
  let inWhitespace = false;
  for (const character of text) {
    const isWhitespace = /\s/.test(character);
    // A run folds to one space, which its first character stands for.
    if (!(isWhitespace && inWhitespace)) {
      if (!/\p{M}/u.test(character)) starts[offset] = index;
      offset += character < '\u0080' ? 1 : character.normalize('NFD').length;
    }
    inWhitespace = isWhitespace;
    index += character.length;
  }
  starts[offset] = index;
  return starts;
}

/**
 * The note's spelling, with the code points `search` lacks, since two spellings
 * can look the same. ASCII letters are left out: they differ by case alone,
 * which shows. When both hold the same code points in another order, every
 * non-ASCII one is listed as it stands. Every line break prints alike, so
 * Windows ones are named.
 */
function describeSpelling(spelling: string, search: string): string {
  const sent = new Set(search);
  const characters = [...spelling];
  const lacking = characters.filter((c) => !sent.has(c) && !/[a-z]/i.test(c));
  const shown = lacking.length > 0 ? new Set(lacking) : characters.filter((c) => c >= '\u0080');
  const points = [...shown].map(
    (c) => `\`U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}\``,
  );
  const breaks = spelling.includes('\r') ? (spelling.match(/\r\n|\r|\n/g) ?? []) : [];
  const kinds = new Set(breaks).size === 1 ? breaks.slice(0, 1) : breaks;
  const sentAs = kinds.map((b) => `\`${JSON.stringify(b).slice(1, -1)}\``).join(', ');
  return `\`search\` as the note spells it, ${inlineLiteral(spelling)}${points.length > 0 ? ` (${points.join(', ')})` : ''}${sentAs === '' ? '' : `, ${breaks.length === 1 ? 'its line break' : 'its line breaks'} sent as ${sentAs}`}`;
}
