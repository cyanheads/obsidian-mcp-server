/**
 * @fileoverview The block tokens of a note body, as the plugin's markdown-patch
 * reads them: the text it lexes, and one lex of it with `marked` whose cost is
 * bounded. Everything that has to agree with the plugin on where a heading, a
 * section, or a block sits starts here.
 * `marked` is pinned exact to the 17.x line markdown-patch parses with:
 * `marked` 18 reads some shapes differently (a `#tag` line over `===`, a tab
 * before an ATX closing sequence, an empty `- ` item), which would split this
 * scan from the plugin's document map.
 * @module services/obsidian/body-scan
 */

import { getDefaults, Lexer, type Token, Tokenizer, type Tokens } from 'marked';

/**
 * The frontmatter block markdown-patch strips before it lexes: an opening
 * `---` line, then either a `---` line at once or YAML and a closing `---`
 * line, with CRLF, LF, or lone-CR endings. `splice` — Obsidian's boundary,
 * which block extraction and the body-scoped writers use — also closes on a
 * `---` followed by spaces or tabs; the heading scan follows the plugin here so
 * its paths match the plugin's map.
 */
export const PLUGIN_FRONTMATTER =
  /^---(?:\r\n|\r|\n)(?:---(?:\r\n|\r|\n|$)|[\s\S]*?(?:\r\n|\r|\n)---(?:\r\n|\r|\n|$))/;

/**
 * The body markdown-patch lexes — `content` past its frontmatter, line endings
 * read as `\n` — and a map from an offset in it back to `content`.
 */
export function pluginBody(content: string): {
  at: (offset: number) => number;
  normalized: string;
} {
  const bodyStart = PLUGIN_FRONTMATTER.exec(content)?.[0].length ?? 0;
  const { normalized, toOriginal } = normalizeLineEndings(content.slice(bodyStart));
  return { normalized, at: (offset) => bodyStart + toOriginal(offset) };
}

/** A top-level block token and its offset in the text it was lexed from. */
export interface TopLevelToken {
  offset: number;
  token: Token;
}

/** A top-level link reference definition `marked` reads and drops, and its offset in the text lexed. */
export interface DroppedSpan {
  offset: number;
  raw: string;
}

/** One lex of a body: the top-level tokens `marked` keeps, and the definitions the scan saw it drop. */
export interface BodyScan {
  /** In order, each a definition whose label the lex had already registered. */
  dropped: DroppedSpan[];
  tokens: TopLevelToken[];
}

/**
 * The top-level block tokens `marked` reads in `markdown` (line endings
 * already `\n`), each with its offset — the running sum of the `raw` lengths
 * before it — and the definitions the scan dropped. Those lengths cover the
 * input except where `marked` drops a definition, so each dropped
 * definition's length joins the sum where the definition stood.
 *
 * With `inItem`, `markdown` is a list item's content (`Tokens.ListItem.text`),
 * lexed as `marked` lexes it inside the item: text there is a `text` token, and
 * no definition is read.
 */
export function lexBody(markdown: string, inItem = false): BodyScan {
  const tokenizer = new HeadingScanTokenizer();
  const lexer = new Lexer({ ...getDefaults(), tokenizer });
  lexer.state.top = !inItem;
  const { rules } = tokenizer;
  tokenizer.rules = { ...rules, block: { ...rules.block, paragraph: PARAGRAPH } };
  const lexed = lexer.blockTokens(markdown);
  const dropped = tokenizer.droppedDefinitions.map(({ raw, remaining }) => ({
    offset: markdown.length - remaining,
    raw,
  }));
  const tokens: TopLevelToken[] = [];
  let offset = 0;
  let next = 0;
  for (const token of lexed) {
    for (let gap = dropped[next]; gap?.offset === offset; gap = dropped[++next]) {
      offset += gap.raw.length;
    }
    tokens.push({ offset, token });
    offset += token.raw.length;
  }
  return { dropped, tokens };
}

/**
 * `marked`'s GFM paragraph rule, changed in cost and not in outcome. At every
 * line a paragraph runs on to, the stock rule asks whether a table starts
 * there, and its table pattern goes on through every following row before the
 * answer comes back — a scan of the rest of the note per paragraph, so a note
 * of pipe lines over one-dash lines (`| a | b |` / `| - |`, repeated) lexes in
 * quadratic time. The rows cannot change the answer (the pattern accepts none
 * of them), so here the check ends after the header and delimiter lines.
 * Built from the stock rule's own source, so it follows the installed
 * `marked`; a source that no longer embeds the table pattern fails at load.
 */
const PARAGRAPH = ((): RegExp => {
  const { paragraph, table } = Lexer.rules.block.gfm;
  /** The table pattern as `marked` embeds it: every `^` outside a class dropped. */
  const embedded = table.source.replace(/(^|[^[])\^/g, '$1');
  const rows = embedded.indexOf('(?:\\n((?:');
  const bounded = `${embedded.slice(0, rows)}(?:\\n|$)`;
  const source = paragraph.source.replace(embedded, () => bounded);
  if (rows === -1 || source === paragraph.source) {
    throw new Error("marked's GFM paragraph rule no longer embeds its table rule as expected.");
  }
  return new RegExp(source, paragraph.flags);
})();

/**
 * `marked`'s tokenizer, changed in cost and not in the top-level tokens'
 * types and extents — all the heading scan reads.
 *
 * - `table`: the GFM table rule matches every following row before it checks
 *   the header and delimiter lines, so a line that looks like a header over
 *   one that looks like a delimiter but fails the column check (`t` over `-`,
 *   `a|b` over `-`) costs a scan of the rest of the note, repeated at each
 *   such pair. The header and delimiter lines decide the outcome on their
 *   own, so the rule runs on those two lines first and on the whole source
 *   only when they pass.
 * - `blockquote`: the stock rule lexes a blockquote's content to find where
 *   it ends, and each nested level lexes it again, so `>` nested a thousand
 *   deep costs a thousand passes over every line after it. A run of lines
 *   that each open with `>` and that ends the note or meets an empty line is
 *   the whole blockquote whatever the lines hold, so its extent is known
 *   without lexing it. The token then carries no child tokens, which nothing
 *   here reads. Any other shape — a lazy continuation line — goes to the
 *   stock rule, which costs a pass per nesting level and recurses a call
 *   deeper for each, until `MAX_LAZY_QUOTE_DEPTH` stock calls are open. Past
 *   that, a blockquote takes the rule's own match as its extent, unlexed: the
 *   lines right after innermost code then join the quote where stock `marked`
 *   ends it at the code, so a paragraph there becomes part of the quote, and
 *   a setext heading's text and underline drop out of the heading scan.
 * - `list`: the stock rule fixes every item's `raw`, and the list's, before it
 *   lexes each item's content as a document of its own — one call deeper per
 *   nesting level, so a line of list markers costs time quadratic in their
 *   count and overflows the stack. That lex only fills child tokens and
 *   looseness, so it is skipped, leaving `lexer.state.top` true as the lex
 *   would. Definitions inside an item then go unregistered, as those inside
 *   an unlexed blockquote do, so a later top-level definition of the same
 *   label stays a `def` block where stock `marked` drops it.
 * - `def`: `marked` drops a top-level definition whose label is already
 *   registered but still consumes its text. Each one is recorded in
 *   `droppedDefinitions`, so the scan's offsets cover the note exactly.
 */
class HeadingScanTokenizer extends Tokenizer {
  /**
   * Each top-level definition `marked` drops, in order: the length of the
   * source left when it was read — its position counted from the end — and
   * its text.
   */
  readonly droppedDefinitions: Array<{ raw: string; remaining: number }> = [];
  /** Stock blockquote calls open on the stack; only within one does a nested lex run. */
  #quoteDepth = 0;

  override def(src: string): Tokens.Def | undefined {
    const token = super.def(src);
    if (token && this.#quoteDepth === 0 && this.lexer.tokens.links[token.tag]) {
      this.droppedDefinitions.push({ raw: token.raw, remaining: src.length });
    }
    return token;
  }

  override list(src: string): Tokens.List | undefined {
    const { lexer } = this;
    const { blockTokens } = lexer;
    lexer.blockTokens = ((_src: string, tokens: Token[] = []) => {
      lexer.state.top = true;
      return tokens;
    }) as typeof blockTokens;
    try {
      return super.list(src);
    } finally {
      lexer.blockTokens = blockTokens;
    }
  }

  override table(src: string): Tokens.Table | undefined {
    const headerEnd = src.indexOf('\n');
    const delimiterEnd = headerEnd === -1 ? -1 : src.indexOf('\n', headerEnd + 1);
    if (delimiterEnd !== -1 && !super.table(src.slice(0, delimiterEnd + 1))) return;
    return super.table(src);
  }

  override blockquote(src: string): Tokens.Blockquote | undefined {
    const { blockquoteStart, blockquoteSetextReplace, blockquoteSetextReplace2 } = this.rules.other;
    let end = -1;
    let next = 0;
    while (next < src.length) {
      const newline = src.indexOf('\n', next);
      const lineEnd = newline === -1 ? src.length : newline;
      if (!blockquoteStart.test(src.slice(next, lineEnd))) break;
      end = lineEnd;
      next = lineEnd + 1;
    }
    if (end === -1) return super.blockquote(src);
    /**
     * A run of `>` lines that ends the note or meets an empty line is the whole
     * blockquote: only a non-empty line can continue it lazily.
     */
    let raw = src.slice(0, end);
    if (next < src.length && src[next] !== '\n') {
      if (this.#quoteDepth < MAX_LAZY_QUOTE_DEPTH) {
        this.#quoteDepth++;
        try {
          return super.blockquote(src);
        } finally {
          this.#quoteDepth--;
        }
      }
      const cap = this.rules.block.blockquote.exec(src);
      if (!cap) return;
      raw = trimTrailingLineFeeds(cap[0]);
    }
    const text = raw
      .replace(blockquoteSetextReplace, '\n    $1')
      .replace(blockquoteSetextReplace2, '');
    return { type: 'blockquote', raw, text, tokens: [] };
  }
}

/**
 * Stock blockquote calls the scan lets open at once. Each `>` level a lazy
 * line reaches through opens one, and so does each return of a nested quote
 * after a lazy line (`> > a`, `lazy`, `> > b`, …). Below the bound a lazily
 * continued quote reads as in stock `marked`, at a cost of at most this many
 * passes over its lines; past it only the lines right after innermost code
 * read differently, joining the quote.
 */
const MAX_LAZY_QUOTE_DEPTH = 16;

/**
 * `text` with every `\r\n` and lone `\r` read as `\n` — what `marked` lexes —
 * and a map from an offset in that text back to the same position in `text`.
 * A collapsed `\r\n` maps to its `\r`.
 */
export function normalizeLineEndings(text: string): {
  normalized: string;
  toOriginal: (offset: number) => number;
} {
  /** Offsets in `normalized` of each `\n` that stands for a `\r\n`, ascending. */
  const collapsed: number[] = [];
  const normalized = text.replace(/\r\n?/g, (ending: string, at: number) => {
    if (ending.length === 2) collapsed.push(at - collapsed.length);
    return '\n';
  });
  return {
    normalized,
    toOriginal: (offset) => {
      let lo = 0;
      let hi = collapsed.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if ((collapsed[mid] ?? 0) < offset) lo = mid + 1;
        else hi = mid;
      }
      return offset + lo;
    },
  };
}

/** How many `\n` are in `text`. */
export function lineBreaks(text: string): number {
  let n = 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) n++;
  return n;
}

/**
 * `text` less its trailing run of `\n`, as `/\n+$/` leaves it, found by a scan
 * back from the end: the regex retries at every `\n` of a run that does not
 * end the text, in time quadratic in the run.
 */
export function trimTrailingLineFeeds(text: string): string {
  let end = text.length;
  while (text[end - 1] === '\n') end--;
  return text.slice(0, end);
}
