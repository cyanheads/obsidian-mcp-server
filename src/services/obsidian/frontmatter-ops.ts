/**
 * @fileoverview Tag edits over a note's raw content, in its frontmatter and its
 * inline `#tag` syntax, for the manage-tags tool. Frontmatter goes through
 * `frontmatter-editor.ts`. Also holds the wikilink span rule (`wikilinkCloser`)
 * that the inline tag reader and `obsidian_get_note`'s outgoing-link parser
 * share.
 * @module services/obsidian/frontmatter-ops
 */

import {
  editProperty,
  otherSpellings,
  type PropertyEdit,
  propertiesIn,
  readFrontmatter,
  splice,
  tagsProperty,
} from './frontmatter-editor.js';
import { HTML_TAG_SOURCE, scanBlocks } from './markdown-blocks.js';

export interface TagReconcileResult {
  /** Tags actually changed (added/removed) at one or more locations. */
  applied: string[];
  /** Updated content with the requested tag mutations applied. */
  content: string;
  /**
   * Tags that have no exact match on the note but differ only in letter case
   * from ones it holds, each with those spellings in note order. On `add` it
   * covers the applied tags, against the note before the edit; on `remove`, the
   * skipped ones.
   */
  otherSpellings: Array<{ spellings: string[]; tag: string }>;
  /** Tags that were already in the desired state at the targeted location(s). */
  skipped: string[];
}

export type TagOperation = 'add' | 'remove';
export type TagLocation = 'frontmatter' | 'inline' | 'both';

/** A completed reconciliation, or the reason the call refused without mutating. */
export type TagReconcileOutcome =
  | ({ ok: true } & TagReconcileResult)
  | { ok: false; reason: 'invalid_tag'; invalidTags: string[]; problem: string }
  | { ok: false; reason: 'frontmatter_invalid'; problem: string };

/**
 * Add or remove tags across frontmatter (`tags:` array) and inline `#tag`
 * syntax. Inline detection skips code spans, link spans, HTML comments, math,
 * and a `#` preceded by anything but whitespace, line start, or markup such
 * as `**` or `<br>` — see `splitProtectedSegments` and `TAG_LEFT_BOUNDARY`.
 *
 * `add` validates every entry against Obsidian's tag grammar (`isValidTag`)
 * before filtering or mutating any location; `remove` stays lenient so callers
 * can strip legacy invalid entries from frontmatter.
 */
export function reconcileTags(
  content: string,
  tags: string[],
  operation: TagOperation,
  location: TagLocation,
): TagReconcileOutcome {
  let wanted: string[];
  if (operation === 'add') {
    const invalidTags = findInvalidTags(tags);
    if (invalidTags.length > 0) {
      return {
        ok: false,
        reason: 'invalid_tag',
        invalidTags,
        problem: `Invalid tag${invalidTags.length === 1 ? '' : 's'}: ${invalidTags.map((t) => JSON.stringify(t)).join(', ')}.`,
      };
    }
    wanted = tags.map(normalizeAddTag);
  } else {
    wanted = tags.map((t) => t.replace(/^#+/, '').trim()).filter((t) => t.length > 0);
  }
  const applied = new Set<string>();
  const skipped = new Set<string>();

  let updated = content;

  if (location === 'frontmatter' || location === 'both') {
    const edit = mutateFrontmatterTags(updated, wanted, operation, applied, skipped);
    /**
     * A refusal ends the whole call, `both` included. The frontmatter half runs
     * first precisely so that returning here leaves the note byte-identical —
     * proceeding to the inline half would tag the body on the strength of a
     * frontmatter edit that never happened (issue #124).
     */
    if (!edit.ok) return { ok: false, reason: 'frontmatter_invalid', problem: edit.problem };
    updated = edit.content;
  }
  if (location === 'inline' || location === 'both') {
    updated = mutateInlineTags(updated, wanted, operation, applied, skipped);
  }

  // For location='both', a tag that was already-in-frontmatter may have been
  // missing inline (or vice versa). If applied is non-empty for the tag, drop
  // it from skipped.
  for (const t of applied) skipped.delete(t);

  return {
    ok: true,
    content: updated,
    applied: [...applied],
    skipped: [...skipped],
    otherSpellings: tagSpellings(content, operation === 'add' ? applied : skipped),
  };
}

/** Each of `tags` that `content` holds only in another letter case, compared whole with its frontmatter and inline tags. */
function tagSpellings(
  content: string,
  tags: ReadonlySet<string>,
): TagReconcileResult['otherSpellings'] {
  if (tags.size === 0) return [];
  const present = listTagsFromContent(content, propertiesIn(content));
  const names = [...present.frontmatter, ...present.inline];
  return [...tags]
    .map((tag) => ({ tag, spellings: otherSpellings(names, tag) }))
    .filter(({ spellings }) => spellings.length > 0);
}

/**
 * Add or remove tags in the property Obsidian takes tags from, or in a new
 * `tags` when the note has none.
 *
 * A list is edited in place: `tags` is free-form YAML, and entries that aren't
 * tags (a number, a nested map) stay, with the text and comments of every entry
 * the call didn't name. A string (`tags: alpha beta`) or a missing property is
 * written out as a list, the shape Obsidian's own properties editor produces.
 */
function mutateFrontmatterTags(
  content: string,
  tags: string[],
  operation: TagOperation,
  applied: Set<string>,
  skipped: Set<string>,
): PropertyEdit {
  const refused = (problem: string): PropertyEdit => ({
    ok: false,
    reason: 'frontmatter_invalid',
    problem,
    otherSpellings: [],
  });
  const read = readFrontmatter(content);
  if ('problem' in read) return refused(read.problem);
  const { names, properties } =
    read.state === 'properties' ? read : { names: [], properties: { tags: undefined } };
  const key = tagsProperty(names) ?? 'tags';
  const current: unknown = (properties as Record<string, unknown>)[key];

  const present = new Set(normalizeTagList(current));
  const changes = planTagChanges(tags, operation, present, applied, skipped);
  if (changes.length === 0) return { ok: true, content, otherSpellings: [] };

  if (Array.isArray(current)) {
    if (operation === 'add') {
      return editProperty(content, key, { op: 'append', value: changes, create: false });
    }
    const gone = new Set(changes);
    return editProperty(content, key, {
      op: 'remove_items',
      where: (item) => gone.has(normalizeTag(item) ?? ''),
    });
  }
  if (typeof current === 'object' && current !== null) {
    return refused(`\`${key}\` holds an object, not a list of tags.`);
  }
  if (present.size === 0) return editProperty(content, key, { op: 'delete' });
  const kept = typeof current === 'number' || typeof current === 'boolean' ? [current] : [];
  return editProperty(content, key, { op: 'set', value: [...kept, ...present], create: true });
}

/**
 * The tags whose state actually differs from `present`, with every tag
 * recorded as applied or skipped along the way. `present` is updated as the
 * walk goes, so a tag named twice in one call changes once and is skipped
 * thereafter.
 */
function planTagChanges(
  tags: string[],
  operation: TagOperation,
  present: Set<string>,
  applied: Set<string>,
  skipped: Set<string>,
): string[] {
  const adding = operation === 'add';
  const changes: string[] = [];
  for (const tag of tags) {
    if (present.has(tag) === adding) {
      skipped.add(tag);
      continue;
    }
    if (adding) present.add(tag);
    else present.delete(tag);
    changes.push(tag);
    applied.add(tag);
  }
  return changes;
}

/** The tag a list entry carries, without its `#`, or `undefined` when it holds none. */
function normalizeTag(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  return value.replace(/^#+/, '').trim() || undefined;
}

/** The tags a `tags` value holds: a list's string entries, or the words of a string. */
function normalizeTagList(value: unknown): string[] {
  const entries = typeof value === 'string' ? value.split(/[\s,]+/) : value;
  if (!Array.isArray(entries)) return [];
  return entries.map(normalizeTag).filter((tag) => tag !== undefined);
}

/**
 * The opening backtick run of a code span. It closes at the next whole
 * backtick run of the same length in the paragraph, across line breaks:
 * `` a ``b ` #x`` `` is code, `` a `` #x ``` `` is not. Only the opener is a
 * regex; `codeSpanCloser` finds the closer.
 */
const INLINE_CODE = /(?<code>`+)/;

/**
 * The end of the code span each opener in `text` starts, or `undefined` when
 * it has none. Whole backtick runs are listed once, by length; openers must be
 * looked up in ascending order, so each length's list is walked once.
 */
function codeSpanCloser(text: string): (open: number, length: number) => number | undefined {
  const runs = new Map<number, number[]>();
  for (let i = 0; i < text.length; ) {
    if (text[i] !== '`') {
      i++;
      continue;
    }
    const start = i;
    while (text[i] === '`') i++;
    const list = runs.get(i - start);
    if (list) list.push(start);
    else runs.set(i - start, [start]);
  }
  const walked = new Map<number, number>();
  return (open, length) => {
    const list = runs.get(length);
    if (!list) return;
    let k = walked.get(length) ?? 0;
    while ((list[k] ?? Number.POSITIVE_INFINITY) <= open) k++;
    walked.set(length, k);
    const close = list[k];
    return close === undefined ? undefined : close + length;
  };
}

/**
 * The end of the wikilink each `[[` in `text` opens, or `undefined` when it
 * opens none, as Obsidian's metadata cache reads links: from `[[` to the first
 * `]]` on the same line. Single `[` and `]` belong to the link
 * (`[[Note|see [1]]]` links `Note`), a second `[[` before that `]]` starts the
 * link over (`[[a [[b]]` links `b`), and no link crosses a line break.
 *
 * Every opener before the same `[[`, `]]`, or line break stops there, so that
 * stop is scanned for once and shared. Openers must be looked up in ascending
 * order; the scan is then linear in `text`.
 */
export function wikilinkCloser(text: string): (open: number) => number | undefined {
  let stop = -1;
  return (open) => {
    if (open + 2 > stop) {
      stop = open + 2;
      while (
        stop < text.length &&
        text[stop] !== '\n' &&
        !(text[stop + 1] === text[stop] && (text[stop] === '[' || text[stop] === ']'))
      ) {
        stop++;
      }
    }
    return text[stop] === ']' ? stop + 2 : undefined;
  };
}

/**
 * The `[[` that opens `[[Target#Heading|Alias]]`. The `#` in a wikilink opens a
 * heading anchor and the text after `|` is display text — neither is a tag.
 * Protecting the whole span rather than tightening the tag's left boundary is
 * what makes the result independent of what the linked note is named:
 * `[[Note#Overview]]` only escapes a boundary rule because the name happens to
 * end in a word character, while `[[Note (Draft)#Overview]]` does not. Only the
 * opener is a regex; `wikilinkCloser` finds the closer, the rule
 * `obsidian_get_note` reads outgoing links by. The span can hold single `[` and
 * `]` (`[[Note|a #b [1]]]` is one link) but never a second `[[`, so one
 * wikilink never holds another.
 */
const WIKILINK_OPEN = /(?<wikilink>\[\[)/;
/** `![alt](source)` and `![alt][label]` — Obsidian reads no tag in an image's alt text. */
const IMAGE = /!\[[^[\]\n]*\](?:\([^()\n]*\)|\[[^[\]\n]*\])/;
/**
 * The `](destination)` or `][label]` that makes the bracketed text before it a
 * link. Only this tail is link syntax: Obsidian reads a tag in link text
 * (`[Discord #tf](https://x.y)` is tagged `tf`) and none in a destination, a
 * title, or a label. The text must open on the same line with no bracket in it;
 * a bracketed phrase followed by a space and a second one (`[note #work] [ref]`)
 * is no link.
 */
const LINK_TAIL = /(?<linkTail>\](?<=\[[^[\]\n]*\])(?:\([^()\n]*\)|\[[^[\]\n]*\]))/;
/** The `[label]:` that opens a link reference definition. */
const LINK_DEFINITION = /\[(?<=(?:^|\n)[ ]{0,3}\[)[^[\]\n]+\]:/;

/**
 * Obsidian's metadata cache reads no tag inside an HTML comment or math. The
 * rules below are pinned against its readback (Obsidian 1.13.7) rather than a
 * spec. HTML blocks and display math blocks are block structure and live in
 * `markdown-blocks.ts`; these are the spans inside one paragraph. Issue #138.
 *
 * An **inline comment**: `<!--`, then text that does not open with `>` or `->`
 * and holds no `--`, then `-->`. `<!-- x -- y -->` is not a comment, and
 * neither is an unclosed `<!--`.
 */
const HTML_COMMENT = /<!--(?!-?>)(?:(?!--|\n *\r?\n)[\s\S])*-->/;
/** Unescaped `$$ … $$` within one paragraph, with no spacing rule. */
const INLINE_DOUBLE_MATH = /(?<=(?:^|[^\\])(?:\\\\)*)\$\$(?:(?!\n *\r?\n)[\s\S])*?\$\$/;
/**
 * Unescaped `$ … $` within one paragraph. The opener is not followed by a space
 * or tab; the closer is not preceded by one and not followed by a digit, and a
 * `$` that fails those is passed over rather than ending the span. That is what
 * keeps `cost $5 and #rc for $10` out of math while `m $a #ra b$ n` is in it.
 *
 * Only the opener is a regex; `inlineMathCloser` finds the closer. A lazy
 * regex body would rescan to the end of the paragraph from every opener that
 * never closes — quadratic in a table of prices (issue #143).
 */
const INLINE_MATH_OPEN = /(?<inlineMath>(?<=(?:^|[^\\])(?:\\\\)*)\$(?![ \t$]))/;

/** The start of an empty or spaces-only line, which inline math cannot cross. */
const PARAGRAPH_BREAK = /\n *\r?\n/y;

/**
 * The closer of the inline math span each opener in `content` starts, or
 * `undefined` when it has none. Whether a `$` can close a span does not depend
 * on where the span opened, so the closers and paragraph breaks are listed
 * once and each opener takes the first closer after it, provided no break
 * comes first. Openers must be looked up in ascending order.
 */
function inlineMathCloser(content: string): (open: number) => number | undefined {
  const closers: number[] = [];
  const breaks: number[] = [];
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '$' && closesInlineMath(content, i)) closers.push(i);
    if (content[i] === '\n') {
      PARAGRAPH_BREAK.lastIndex = i;
      if (PARAGRAPH_BREAK.test(content)) breaks.push(i);
    }
  }
  let c = 0;
  let b = 0;
  return (open) => {
    while ((closers[c] ?? Infinity) <= open) c++;
    while ((breaks[b] ?? Infinity) <= open) b++;
    const close = closers[c];
    if (close === undefined || (breaks[b] ?? Infinity) < close) return;
    return close;
  };
}

/** Whether the `$` at `i` can close inline math: unescaped, after no space or tab, before no digit. */
function closesInlineMath(content: string, i: number): boolean {
  const before = content[i - 1];
  if (before === ' ' || before === '\t' || /[0-9]/.test(content[i + 1] ?? '')) return false;
  let backslashes = 0;
  while (content[i - 1 - backslashes] === '\\') backslashes++;
  return backslashes % 2 === 0;
}

/**
 * Markup Obsidian parses as a node of its own, so a `#` right after it opens a
 * tag the way one does after whitespace, while the same character as plain
 * text blocks the tag. Protecting each span makes the `#` after it a segment
 * start. Pinned against Obsidian 1.13.7 readback; issue #138.
 *
 * A **backslash escape** of ASCII punctuation: `\]#t` and `\\#t` are tags,
 * `\#t` is an escaped hash and not one.
 */
const ESCAPE = /(?<escape>\\[!-/:-@[-`{-~])/;
/**
 * An **inline HTML tag**: `<br>#t`, `x <b>#t</b>`, `<a href="u">#t</a>`. Only
 * a tag CommonMark's grammar accepts is one; `x <a b #t> y` is text.
 */
const HTML_TAG = new RegExp(`(?:${HTML_TAG_SOURCE})`);
/**
 * An **emphasis, highlight, or strikethrough delimiter run** directly before
 * `#` that has a partner elsewhere on its line: `**#t**`, `*#t*`, `**x**#t`,
 * `foo*#t*bar`, `==#t==`, `~~#t~~`. An unpartnered run is literal text to
 * Obsidian (`a *#t`, `a ==#t`), and so is a single `~`. The partner test is
 * the same delimiter anywhere else on the line. `_` pairs by rules of its own,
 * in `underscoreMarks`.
 */
const EMPHASIS_RUN =
  /(?<!\*)(?=\*+#)(?:(?<=\*[^\n]*?)|(?=\*+#[^\n]*?\*))\*+|(?<!=)(?===#)(?:(?<===[^\n]*?)|(?===#[^\n]*?==))==|(?<!~)(?=~~#)(?:(?<=~~[^\n]*?)|(?=~~#[^\n]*?~~))~~/;
/**
 * A **blockquote marker** directly before `#`: `>#t`, `> >#t`. A table cell
 * pipe is the same kind of node; `markupMarks` protects those, since telling a
 * table row from a pipe in prose takes the block structure around it.
 */
const QUOTE_MARKER = />(?=#)(?<=(?:^|\n)[ \t]*(?:>[ \t]*)*>)/;

/**
 * Every span a tag cannot live in, or that a `#` right after opens a tag, in
 * the order `protectedSpans` tries them: the construct that opens first wins,
 * so `$b <!-- c$` is math and `<!-- $b -->` is a comment.
 */
const INLINE_SPANS = new RegExp(
  [
    INLINE_CODE,
    WIKILINK_OPEN,
    IMAGE,
    LINK_TAIL,
    LINK_DEFINITION,
    HTML_COMMENT,
    INLINE_DOUBLE_MATH,
    INLINE_MATH_OPEN,
    ESCAPE,
    HTML_TAG,
    EMPHASIS_RUN,
    QUOTE_MARKER,
  ]
    .map((r) => r.source)
    .join('|'),
  'g',
);

/**
 * The characters that end an inline tag, as the body of a character class:
 * whitespace, ASCII punctuation other than `_`, `-`, and `/`, and the General
 * (U+2000–U+206F) and Supplemental (U+2E00–U+2E7F) Punctuation blocks. Every
 * other code point — letters and digits in any script, emoji, variation
 * selectors, combining marks, symbols such as `€` or `©` — continues a tag.
 * Read off Obsidian's own metadata cache (1.13.7): `#café`, `#日本語`, and
 * `#✅done` are tags, `#tag—dash` ends at the em dash, and a zero-width joiner
 * ends a tag mid-emoji. Every regex using it carries the `u` flag, so the class
 * matches whole code points rather than surrogate halves.
 */
const TAG_STOP = String.raw`\s!-,.:-@\[-\^\x60{-~\u2000-\u206F\u2E00-\u2E7F`;

/** One code point that continues an inline tag. */
const TAG_CHAR = `[^${TAG_STOP}]`;

/**
 * A tag's left boundary: the start of a segment, or whitespace (`\s`, which
 * takes in NBSP and U+3000). A punctuation mark that is plain text before `#`
 * blocks a tag in Obsidian — `(#a`, `.#b`, `x—#c`, an unpartnered `a *#d` —
 * and so does the `\` of an escaped `\#`. A segment starts at the note body or
 * right after a protected span, and Obsidian reads a tag glued to either:
 * `[[x]]#t`, `` `c`#t ``, `**#t**`, `<br>#t`, `[#t]`, `_#t_`, and a table
 * cell's `|#t|` are tags.
 */
const TAG_LEFT_BOUNDARY = String.raw`(^|\s)`;

/** Obsidian rejects a tag made only of ASCII digits (`#1984`); `#1990s` and `#١٢٣` are tags. */
const ALL_DIGITS = /^[0-9]+$/;

/** Whole-string match of one or more valid Obsidian tag characters. */
const VALID_TAG = new RegExp(`^${TAG_CHAR}+$`, 'u');

/**
 * Whether `tag` (without a leading `#`) is a valid Obsidian tag name: one or
 * more `TAG_CHAR` code points and not all ASCII digits. Matches the grammar
 * Obsidian's metadata cache (1.13.7) and this module's inline reader use.
 */
export function isValidTag(tag: string): boolean {
  return VALID_TAG.test(tag) && !ALL_DIGITS.test(tag);
}

/**
 * Normalize an incoming tag for `add`: trim outer whitespace first, then strip
 * leading `#` characters so `"# foo"` keeps its internal space and fails
 * `isValidTag` rather than silently becoming `"foo"`.
 */
function normalizeAddTag(raw: string): string {
  return raw.trim().replace(/^#+/, '');
}

/**
 * Entries in `tags` that fail `isValidTag` after `add` normalization, returned
 * in their raw caller form (deduplicated, preserving first-seen order).
 */
export function findInvalidTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const invalid: string[] = [];
  for (const raw of tags) {
    if (!isValidTag(normalizeAddTag(raw)) && !seen.has(raw)) {
      seen.add(raw);
      invalid.push(raw);
    }
  }
  return invalid;
}

/**
 * A run of tags glued end to end, `#a#b`. Obsidian reads each `#` that
 * directly follows a tag as the start of another one — `#tl#tm` is two tags,
 * `#tn/#to` is `tn/` and `to` — but not one after an all-digit run, since that
 * run was never a tag (`#1984#x` holds none).
 */
const TAG_CHAIN_SOURCE = `${TAG_LEFT_BOUNDARY}((?:#${TAG_CHAR}+)+)`;
const TAG_CHAIN = new RegExp(TAG_CHAIN_SOURCE, 'gu');
/** A chain plus the single horizontal space after it, which a removal may take. */
const TAG_CHAIN_SPACED = new RegExp(`${TAG_CHAIN_SOURCE}([ \\t]?)`, 'gu');

/** The tags in a matched chain: each name, up to the first all-digit one. */
function chainTags(chain: string): string[] {
  const tags: string[] = [];
  for (const name of chain.slice(1).split('#')) {
    if (ALL_DIGITS.test(name)) break;
    tags.push(name);
  }
  return tags;
}

/**
 * Inline `#tag` syntax lives in the body. The frontmatter block is spliced off
 * first and re-attached verbatim, so a `#` inside a YAML scalar is neither read
 * as a tag nor rewritten by a removal.
 */
function mutateInlineTags(
  content: string,
  tags: string[],
  operation: TagOperation,
  applied: Set<string>,
  skipped: Set<string>,
): string {
  const { raw, body } = splice(content);
  const segments = splitProtectedSegments(body);
  let updatedNonCode = false;

  if (operation === 'add') {
    const present = new Set(inlineTags(segments));
    const additions = planTagChanges(tags, 'add', present, applied, skipped)
      .map((t) => `#${t}`)
      .join(' ');
    if (additions.length > 0) {
      /**
       * The separator turns on everything that precedes the insertion point in
       * the finished note — `raw` and every segment — not on any one of them.
       * A note that is nothing but frontmatter has an empty body while `raw`
       * already ends in a newline, and a note whose body ends at a closing code
       * fence ends in a protected segment the tag must not be glued to.
       */
      const preceding = raw + segments.map((s) => s.text).join('');
      const sep = preceding.endsWith('\n') ? '' : '\n';
      const trailing = segments.length > 0 ? (segments[segments.length - 1] ?? null) : null;
      if (trailing && !trailing.protected) {
        trailing.text = `${trailing.text}${sep}${additions}\n`;
      } else {
        segments.push({ protected: false, text: `${sep}${additions}\n` });
      }
      updatedNonCode = true;
    }
  } else {
    for (const tag of tags) {
      /** `#1984` is text to Obsidian and to `list`, so a removal leaves it too. */
      if (ALL_DIGITS.test(tag)) {
        skipped.add(tag);
        continue;
      }
      const remove = removeFromChain(tag);
      let found = false;
      for (const s of segments) {
        if (s.protected) continue;
        /**
         * One pass is not enough: the regex consumes the space after the tag,
         * and that space is the left boundary the next occurrence needs, so a
         * single pass stops at the first of two same tags separated by one
         * space. Repeat until the segment stops changing — every pass drops at
         * least the tag itself, so this terminates.
         */
        for (
          let next = replaceChains(s.text, remove);
          next !== s.text;
          next = replaceChains(s.text, remove)
        ) {
          s.text = next;
          found = true;
        }
      }
      if (found) {
        applied.add(tag);
        updatedNonCode = true;
      } else {
        skipped.add(tag);
      }
    }
  }

  if (!updatedNonCode) return content;
  return raw + segments.map((s) => s.text).join('');
}

/**
 * Close the gap a removed tag leaves without touching anything else. Exactly one
 * adjacent horizontal space goes with the tag — the one before it when there is
 * one, otherwise the one after — so neighbouring words neither jam together nor
 * end up separated by a widened gap. Everything outside that span survives byte
 * for byte: list and code-block indentation, a trailing two-space hard line
 * break, table cell padding.
 */
function removeAt(
  full: string,
  leading: string,
  trailing: string,
  offset: number,
  whole: string,
): string {
  if (!/^[ \t]$/.test(leading)) return leading;
  // A space is all that marks the start of an immediately following tag —
  // taking it would silently stop that tag being one.
  if (trailing === '' && whole[offset + full.length] === '#') return leading;
  return trailing;
}

interface Segment {
  protected: boolean;
  text: string;
}

/** Rewrites one `TAG_CHAIN_SPACED` match; the match itself leaves the chain as it is. */
type ChainReplacer = (
  full: string,
  leading: string,
  chain: string,
  trailing: string,
  offset: number,
  whole: string,
) => string;

/**
 * One pass of `replace` over the tag chains in `text`. A chain it leaves as it
 * is gives back the space after it, which is the left boundary of a tag that
 * follows.
 */
function replaceChains(text: string, replace: ChainReplacer): string {
  let out = '';
  let from = 0;
  TAG_CHAIN_SPACED.lastIndex = 0;
  for (let m = TAG_CHAIN_SPACED.exec(text); m; m = TAG_CHAIN_SPACED.exec(text)) {
    const [full, leading = '', chain = '', trailing = ''] = m;
    const next = replace(full, leading, chain, trailing, m.index, text);
    if (next === full) {
      TAG_CHAIN_SPACED.lastIndex -= trailing.length;
    } else {
      out += text.slice(from, m.index) + next;
      from = TAG_CHAIN_SPACED.lastIndex;
    }
  }
  return out + text.slice(from);
}

/**
 * A `replaceChains` replacer that drops every tag named `tag` from a chain and
 * keeps the rest. Chains are split at `#` rather than matched against the
 * name, so removing `caf` cannot strip the front off `#café`. A chain that
 * loses all its tags takes one adjacent space with it, per `removeAt`.
 */
function removeFromChain(tag: string): ChainReplacer {
  return (full, leading, chain, trailing, offset, whole) => {
    const names = chain.slice(1).split('#');
    const tagged = chainTags(chain).length;
    const kept = names.filter((name, i) => i >= tagged || name !== tag);
    if (kept.length === names.length) return full;
    if (kept.length === 0) return removeAt(full, leading, trailing, offset, whole);
    return `${leading}#${kept.join('#')}${trailing}`;
  };
}

/** Every inline tag in the segments a tag may live in, each once, in order of first appearance. */
function inlineTags(segments: Segment[]): string[] {
  const tags = new Set<string>();
  for (const seg of segments) {
    if (seg.protected) continue;
    for (const m of seg.text.matchAll(TAG_CHAIN)) {
      for (const tag of chainTags(m[2] ?? '')) tags.add(tag);
    }
  }
  return [...tags];
}

/**
 * Split the body into stretches a tag may live in and stretches it may not.
 * `scanBlocks` finds the block structure — code, HTML blocks, and display math
 * are hidden whole — and each paragraph, heading, and table row is split by
 * `splitInline`. Both the read and the write path run over the result, so
 * `list` and `remove` agree on what counts as a tag.
 */
function splitProtectedSegments(content: string): Segment[] {
  const segments: Segment[] = [];
  let cursor = 0;
  const push = (isProtected: boolean, text: string) => {
    if (text.length > 0) segments.push({ protected: isProtected, text });
  };
  for (const block of scanBlocks(content)) {
    push(false, content.slice(cursor, block.start));
    const text = content.slice(block.start, block.end);
    if (block.kind === 'hidden') push(true, text);
    else for (const seg of splitInline(text, block.tableRow)) push(seg.protected, seg.text);
    cursor = block.end;
  }
  push(false, content.slice(cursor));
  return segments;
}

/** A protected span inside one paragraph, heading, or table row. */
interface InlineSpan {
  end: number;
  kind: 'escape' | 'linkTail' | 'other';
  start: number;
}

/**
 * The spans of `text` a tag cannot live in, or that a `#` right after opens a
 * tag, in order.
 */
function protectedSpans(text: string): InlineSpan[] {
  const spans: InlineSpan[] = [];
  const mathCloser = inlineMathCloser(text);
  const codeCloser = codeSpanCloser(text);
  const linkCloser = wikilinkCloser(text);
  INLINE_SPANS.lastIndex = 0;
  for (;;) {
    const m = INLINE_SPANS.exec(text);
    if (!m) break;
    let start = m.index;
    let end = start + m[0].length;
    if (m.groups?.code !== undefined) {
      /**
       * A run with no closer leaves its first backtick as text, and the rest of
       * the run is tried as an opener of its own — where CommonMark would make
       * the whole run text, Obsidian reads `` a ``b #x` `` as the code span
       * `` `b #x` ``. Each shorter opener is tried here rather than by
       * re-running the regex, which would rescan the run from every backtick.
       */
      const runEnd = end;
      let close = codeCloser(start, runEnd - start);
      while (close === undefined && ++start < runEnd) close = codeCloser(start, runEnd - start);
      if (close === undefined) continue;
      end = close;
      INLINE_SPANS.lastIndex = end;
    } else if (m.groups?.wikilink !== undefined) {
      /**
       * An opener with no closer is text, and its second `[` may open a link
       * of its own — `[[[[a]]` links `[a` from its second `[[` — so the scan
       * resumes one character on rather than past the whole opener.
       */
      const close = linkCloser(start);
      if (close === undefined) {
        INLINE_SPANS.lastIndex = start + 1;
        continue;
      }
      end = close;
      INLINE_SPANS.lastIndex = end;
    } else if (m.groups?.inlineMath !== undefined) {
      /**
       * The `$$` constructs are tried before this one and nothing after it
       * opens with `$`, so an opener with no closer leaves this position to
       * plain text and the scan resumes one character on.
       */
      const close = mathCloser(m.index);
      if (close === undefined) continue;
      end = close + 1;
      INLINE_SPANS.lastIndex = end;
    }
    const kind =
      m.groups?.escape !== undefined
        ? 'escape'
        : m.groups?.linkTail !== undefined
          ? 'linkTail'
          : 'other';
    spans.push({ start, end, kind });
  }
  return spans;
}

/**
 * Split one paragraph, heading, or table row. Beyond the spans of
 * `protectedSpans`, three kinds of markup become protected one-character (or
 * one-run) segments, since a `#` directly after each opens a tag: the brackets
 * of a bracketed span, a table row's cell pipes, and an underscore run that
 * pairs as emphasis (`underscoreMarks`).
 */
function splitInline(text: string, tableRow: boolean): Segment[] {
  const spans = protectedSpans(text);
  /** `markEnd[i]` is the end of the mark starting at `i`, or 0. */
  const markEnd = new Uint32Array(text.length);
  const linkTexts = markupMarks(text, spans, tableRow, markEnd);
  underscoreMarks(text, spans, linkTexts, markEnd);

  const segments: Segment[] = [];
  let cursor = 0;
  const cut = (start: number, end: number) => {
    if (start > cursor) segments.push({ protected: false, text: text.slice(cursor, start) });
    segments.push({ protected: true, text: text.slice(start, end) });
    cursor = end;
  };
  let s = 0;
  for (let i = 0; i < text.length; ) {
    const span = spans[s];
    if (span?.start === i) {
      cut(i, span.end);
      i = span.end;
      s++;
    } else if (markEnd[i]) {
      const end = markEnd[i] as number;
      cut(i, end);
      i = end;
    } else i++;
  }
  if (cursor < text.length) segments.push({ protected: false, text: text.slice(cursor) });
  return segments;
}

/**
 * Mark the brackets of every bracketed span and, in a table row, every cell
 * pipe; return the link texts — the ranges between a `[` and the `LINK_TAIL`
 * that closes it. Pinned against Obsidian readback: `[#t]`, `x [a]#t`, and
 * `[#t](u)` are tags, as is `[#t` closed on the next line of the paragraph,
 * while `x [#t` (never closed), `x []#t` (empty), `[^#t]` (a footnote), and
 * the outer `[` of `[#t [b] c]` (a `[` before the `]`) open none. A `]]`
 * closes a wikilink, not a bracketed span.
 */
function markupMarks(
  text: string,
  spans: InlineSpan[],
  tableRow: boolean,
  markEnd: Uint32Array,
): Array<[number, number]> {
  const linkTexts: Array<[number, number]> = [];
  let open = -1;
  let s = 0;
  for (let i = 0; i < text.length; ) {
    const span = spans[s];
    if (span?.start === i) {
      if (span.kind === 'linkTail') {
        if (open >= 0 && i > open + 1) {
          markEnd[open] = open + 1;
          linkTexts.push([open + 1, i]);
        }
        open = -1;
      }
      i = span.end;
      s++;
      continue;
    }
    const ch = text[i];
    if (ch === '[') {
      open = text[i + 1] === '^' ? -1 : i;
    } else if (ch === ']') {
      if (open >= 0 && i > open + 1 && text[i + 1] !== ']') {
        markEnd[open] = open + 1;
        markEnd[i] = i + 1;
      }
      open = -1;
    } else if (ch === '|' && tableRow) {
      markEnd[i] = i + 1;
    }
    i++;
  }
  return linkTexts;
}

const TAG_AT = new RegExp(`#${TAG_CHAR}+`, 'uy');

/**
 * Mark the underscore runs that pair as emphasis. `_` is a tag character, so
 * this decides both where a tag may start (`x _#t_ y` is tagged `t`,
 * `snake_case_#t` is tagged `t`) and where one ends (the closing `_` of
 * `_#t_` is not part of it). None of this is CommonMark's flanking rule; it is
 * fitted to more than eighty Obsidian 1.13.7 readback probes. Walking the
 * paragraph's runs in order, with at most one opener pending:
 *
 * - With none pending, a run becomes the opener.
 * - A run followed by an ASCII letter or digit cannot close (`x _#t_b` holds
 *   no tag) and is passed over.
 * - A run longer than the opener cannot close it and is passed over.
 * - When the text between opener and run both starts and ends with whitespace
 *   (`a_ _#t`), the pair fails and the run becomes the opener instead.
 * - Otherwise the two pair, and both are marks.
 *
 * A run inside a tag's name, or inside a protected span — code, math, a
 * comment, a link destination — can close but never open: `#qb_name_ x` is the
 * tag `qb_name_`, and `x `a_` b_#t` holds no tag while `x _a `_` b_#t` pairs
 * the first two runs. An escaped `\_` is text. Link text pairs on its own, as
 * CommonMark nests it: `[x _a_#t](u)` is tagged `t`, while the run in
 * `[a_](u) b_#t` cannot reach past the link.
 */
function underscoreMarks(
  text: string,
  spans: InlineSpan[],
  linkTexts: Array<[number, number]>,
  markEnd: Uint32Array,
): void {
  type Run = { start: number; end: number };
  let outer: Run | undefined;
  let inner: Run | undefined;
  /** Index of the link text the walk is in, or -1 outside every link. */
  let link = -1;
  let tagEnd = -1;
  let s = 0;
  let l = 0;

  /** Offer `run` to the pending opener; returns the opener pending afterwards. */
  const offer = (opener: Run | undefined, run: Run, closeOnly: boolean): Run | undefined => {
    if (!opener) return closeOnly ? undefined : run;
    if (/[A-Za-z0-9]/.test(text[run.end] ?? '')) return opener;
    if (run.end - run.start > opener.end - opener.start) return opener;
    if (/\s/.test(text[opener.end] ?? '') && /\s/.test(text[run.start - 1] ?? '')) {
      return closeOnly ? undefined : run;
    }
    markEnd[opener.start] = opener.end;
    markEnd[run.start] = run.end;
    return;
  };

  for (let i = 0; i < text.length; ) {
    while ((spans[s]?.end ?? Number.POSITIVE_INFINITY) <= i) s++;
    const span = spans[s];
    const inSpan = span !== undefined && span.start <= i;
    if (inSpan && span.kind === 'escape') {
      i = span.end;
      continue;
    }
    const ch = text[i];
    if (ch === '#' && !inSpan) {
      TAG_AT.lastIndex = i;
      if (TAG_AT.test(text)) tagEnd = TAG_AT.lastIndex;
    }
    if (ch !== '_') {
      i++;
      continue;
    }
    const run = { start: i, end: i };
    while (text[run.end] === '_' && (!inSpan || run.end < span.end)) run.end++;
    i = run.end;
    const closeOnly = inSpan || run.start < tagEnd;
    while ((linkTexts[l]?.[1] ?? Number.POSITIVE_INFINITY) <= run.start) l++;
    if ((linkTexts[l]?.[0] ?? Number.POSITIVE_INFINITY) <= run.start) {
      if (link !== l) inner = undefined;
      link = l;
      inner = offer(inner, run, closeOnly);
    } else {
      outer = offer(outer, run, closeOnly);
    }
  }
}

/**
 * Read-only helpers for `obsidian_manage_tags list`. Frontmatter tags come from
 * the property Obsidian takes them from (`tagsProperty`). Inline tags are read from
 * the body only, and through the same protected-segment split and left boundary
 * a removal uses, so what `list` reports is exactly what `remove` can reach — a
 * `#` inside a YAML scalar, code, an HTML block or comment, math, an image, or
 * a link's destination or label, or one glued to the character before it
 * (`\#`, `(#x`), is none of them. A tag runs for as long as `TAG_CHAR`
 * matches, and an all-digit run is not a tag.
 */
export function listTagsFromContent(
  content: string,
  frontmatter: Record<string, unknown>,
): {
  frontmatter: string[];
  inline: string[];
} {
  const key = tagsProperty(Object.keys(frontmatter));
  return {
    frontmatter: key === undefined ? [] : normalizeTagList(frontmatter[key]),
    inline: inlineTags(splitProtectedSegments(splice(content).body)),
  };
}
