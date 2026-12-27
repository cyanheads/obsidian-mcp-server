/**
 * @fileoverview Seam tests for `_shared/replace-match.ts`: the whole-word rule
 * over hand-counted pairs, the regex fallback, and every check behind the
 * notice for a replacement that matched nothing.
 * @module tests/tools/_shared/replace-match.test
 */

import { describe, expect, it } from 'vitest';
import {
  compileMatcher,
  type MatchOptions,
  missExplainer,
  type ReplaceScope,
} from '@/mcp-server/tools/definitions/_shared/replace-match.js';
import { expectLinearCost } from '../../helpers.js';

const options = (search: string, overrides: Partial<MatchOptions> = {}): MatchOptions => ({
  search,
  caseSensitive: true,
  flexibleWhitespace: false,
  replaceAll: true,
  useRegex: false,
  wholeWord: false,
  ...overrides,
});

const nfd = (text: string) => text.normalize('NFD');

/** `search`, a text, and how many whole-word matches a reader would count in it. */
type Pair = [search: string, text: string, count: number];

describe('compileMatcher / wholeWord', () => {
  const countWhole = (search: string, text: string, overrides?: Partial<MatchOptions>) =>
    compileMatcher(options(search, { wholeWord: true, ...overrides })).count(text);

  const NOTE = 'Zoë met José and Jos. Zoëlla wrote C++. Привет';

  it.each<Pair>([
    ['Jos', NOTE, 1],
    ['Zoë', NOTE, 1],
    ['José', NOTE, 1],
    ['Zoëlla', NOTE, 1],
    ['C++', NOTE, 1],
    ['Привет', NOTE, 1],
    // Latin, composed and decomposed
    ['Élodie', 'Avec Élodie.', 1],
    ['café', 'un café noir', 1],
    ['cafe', nfd('café'), 0],
    ['caf', 'café', 0],
    ['fé', 'café', 0],
    ['Jos', nfd('José x'), 0],
    ['José', nfd('José x'), 0],
    [nfd('José'), nfd('José x'), 1],
    ['naïve', 'naïvely', 0],
    ['naïve', 'naïve.', 1],
    ['Ångström', '(Ångström)', 1],
    ['ngström', 'Ångström', 0],
    ['ß', 'Straße', 0],
    ['Straße', 'Straßen Straße', 1],
    ['über', 'über, darüber', 1],
    ['œuvre', "l'œuvre", 1],
    ['Łódź', 'w Łódź.', 1],
    ['İstanbul', 'İstanbul!', 1],
    ['ñ', 'año', 0],
    ['1', '1º', 0],
    // Cyrillic and Greek
    ['Привет', 'Привет, мир', 1],
    ['Привет', 'Приветствие', 0],
    ['вет', 'Привет', 0],
    ['й', `${nfd('мой')} й`, 1],
    ['Москва', '«Москва»', 1],
    ['ё', 'ёлка', 0],
    ['λόγος', 'ὁ λόγος ἦν', 1],
    ['λόγ', 'λόγος', 0],
    ['Ελλάδα', 'Ελλάδα.', 1],
    // Arabic, Persian, and Hebrew
    ['كتاب', 'هذا كتاب جديد', 1],
    ['كتاب', 'الكتاب', 0],
    ['كتاب', 'كِتَاب', 0],
    ['كتاب', 'كتاب،', 1],
    ['١٢', '١٢٣', 0],
    ['می', 'می\u200Cخواهم', 0],
    ['کتاب', 'کتاب\u200Cها', 0],
    ['می\u200Cخواهم', 'من می\u200Cخواهم.', 1],
    ['שלום', 'שלום עולם', 1],
    ['שלום', 'שָׁלוֹם', 0],
    ['שָׁלוֹם', 'אמר שָׁלוֹם.', 1],
    ['של', 'שלום', 0],
    ['ש', 'שׁ', 0],
    // Indic
    ['हिन्दी', 'मैं हिन्दी बोलता', 1],
    ['हिन्द', 'हिन्दी', 0],
    ['हि', 'हिन्दी', 0],
    ['नमस्ते', 'नमस्ते।', 1],
    ['ক্\u200Dষ', 'ক্\u200Dষ', 1],
    // Scripts written without spaces, alone and beside another script
    ['東京', '東京 と 大阪', 1],
    ['東京', '東京都', 0],
    ['日本', '日本、東京', 1],
    ['二', '二〇二四年', 0],
    ['API', '使用API接口', 1],
    ['v2', '版本v2发布', 1],
    ['2024', '2024年', 1],
    ['12', '2024年12月', 1],
    ['２０２４', '２０２４年', 1],
    ['3', '第3章', 1],
    ['3', '第30章', 0],
    ['カタカナ', 'カタカナ', 1],
    ['カタカナ', 'カタカナを', 0],
    ['サー', 'サーバー', 0],
    ['ー', 'コーヒー', 0],
    ['コーヒー', '「コーヒー」', 1],
    ['か', 'が', 0],
    ['か', nfd('が'), 0],
    ['API', 'このAPIは', 1],
    ['iPhone', 'iPhoneを買う', 1],
    ['シャツ', 'Tシャツ', 1],
    ['서울', '서울', 1],
    ['서울', '서울은', 0],
    ['서울', '서울, 부산', 1],
    ['API', 'API를', 1],
    ['Kim', 'Kim은', 1],
    ['가', nfd('각'), 0],
    ['ไทย', 'ไทย', 1],
    ['ไทย', 'ภาษาไทย', 0],
    ['ไทย', 'ใช้ ไทย ได้', 1],
    ['PDF', 'ไฟล์PDFนี้', 1],
    ['ก', 'กำ', 0],
    // Emoji, whose selectors and keycap are no part of a word
    ['foo', '🎉foo', 1],
    ['foo', 'foo🎉', 1],
    ['NOTE', '⚠️NOTE: x', 1],
    ['NOTE', 'NOTE⚠️', 1],
    ['foo', '1️⃣foo', 1],
    ['done', '✔️done', 1],
    ['info', 'ℹ️info', 1],
    ['🎉', '🎉🎉', 2],
    ['🎉', 'a🎉b', 1],
    ['❤', '❤️ x', 1],
    ['👩', '👩‍💻', 1],
    ['dev', '👩‍💻dev', 1],
    // Superscripts, subscripts, and fractions are no part of a word; a letter outside the BMP is
    ['m', '5 m²', 1],
    ['CO', 'CO₂', 1],
    ['CO2', 'CO2-free', 1],
    ['claim', 'claim¹ stands', 1],
    ['2', '2½ cups', 1],
    ['x', 'x²+y²', 1],
    ['Ⅷ', 'Henry Ⅷ', 1],
    ['a', '𐐨a', 0],
    // Apostrophes, underscores, and hyphens
    ['it', "it's", 1],
    ["don't", "I don't know", 1],
    ['don', "don't", 1],
    ['t', "don't", 1],
    ['l', 'l’amour', 1],
    ["rock 'n' roll", "rock 'n' roll.", 1],
    ["'n'", "rock 'n' roll", 1],
    ['foo', 'foo-bar', 1],
    ['foo', 'foo_bar', 0],
    ['_foo', 'a _foo b', 1],
    ['foo', '_foo_', 0],
    ['foo', '__foo__', 0],
    ['foo', '*foo*', 1],
    ['__init__', 'x.__init__()', 1],
    ['-bar', 'foo-bar', 1],
    ['e-mail', 'e-mails', 0],
    ['mail', 'e-mail', 1],
    ['well-known', 'a well-known b', 1],
    ['-', 'a - b', 1],
    ['--', 'a--b', 1],
    // Punctuation at an edge
    ['C', 'C++', 1],
    ['foo(', 'foo(x)', 1],
    ['.field', 'obj.field', 1],
    ['$5', 'cost $5 now', 1],
    ['$5', 'cost $50 now', 0],
    ['$HOME', 'echo $HOME/bin', 1],
    ['US$', 'US$5', 1],
    ['\\n', 'a\\n b', 1],
    ['\\', 'C:\\x', 1],
    ['#tag', 'a #tag b', 1],
    ['#tag', 'a #tags b', 0],
    ['[[Note]]', 'see [[Note]]s', 1],
    ['Note', '[[Note]]', 1],
    ['## Plan', '## Plan\n', 1],
    ['...', 'wait... no', 1],
    // Invisible and edge-of-text neighbors
    ['foo', 'foo\u00A0bar', 1],
    ['foo', 'foo\u200Bbar', 1],
    ['foo', 'foo\u00ADbar', 1],
    ['foo', '', 0],
    ['foo', 'foo', 1],
    ['foo bar', 'foo  bar', 0],
    ['a', 'a a a', 3],
    // A candidate that cuts a word overlaps the match after it
    ['a a', 'ba a a', 1],
    ['é é', 'xé é é', 1],
    ['東京 東京', '新東京 東京 東京', 1],
    ['- -', '- - -', 1],
    ['𐐨 𐐨', 'a𐐨 𐐨 𐐨', 1],
  ])('%j in %j: %i', (search, text, count) => {
    expect(countWhole(search, text)).toBe(count);
  });

  it.each<[search: string, text: string, overrides: Partial<MatchOptions>, result: string]>([
    ['foo', 'food foo_ foo-foo', {}, 'food foo_ $&$1-$&$1'],
    ['foo', 'food foo_ foo-foo', { replaceAll: false }, 'food foo_ $&$1-foo'],
    ['José', 'Joséphine José', { replaceAll: false }, 'Joséphine $&$1'],
    ['foo', 'food', {}, 'food'],
    ['a a', 'ba a a a a', {}, 'ba $&$1 $&$1'],
    [
      'FOO  bar',
      'xfoo bar\nFoo\t\nBAR.',
      { caseSensitive: false, flexibleWhitespace: true },
      'xfoo bar\n$&$1.',
    ],
    [' foo ', 'a  foo\n\nb', { flexibleWhitespace: true }, 'a$&$1b'],
  ])('replaces %j in %j under %j', (search, text, overrides, result) => {
    const matcher = compileMatcher(options(search, { wholeWord: true, ...overrides }));
    expect(matcher.replace(text, '$&$1')).toBe(result);
  });

  it.each<Pair>([
    ['ZOË', 'zoë zoëlla', 1],
    ['привет', 'ПРИВЕТ', 1],
    ['ΑΣ', 'ας', 1],
    ['ς', 'Σ', 1],
    ['mass', 'maſs mass', 2],
    ['straße', 'STRAẞE', 1],
    ['straße', 'STRASSE', 0],
    ['i', 'İ I', 1],
    ['ı', 'I', 0],
    ['jos', 'JOSÉ', 0],
    ['foo', 'FOO_bar FOO', 1],
  ])('%j in %j, any letter case: %i', (search, text, count) => {
    expect(countWhole(search, text, { caseSensitive: false })).toBe(count);
  });

  it.each<Pair>([
    ['Jos|José', 'José Jos', 2],
    ['fo+', 'foo fooo food', 2],
    ['\\w+', 'Zoë x', 1],
    ['\\p{L}+', 'Zoë x', 2],
    ['[A-Z]\\w+', 'Foo Bar', 2],
    ['(\\w)\\1', 'aa bb ab', 2],
    ['(?<x>a)\\k<x>', 'aa', 1],
    ['(?<=@)\\w+', '@foo', 1],
    ['foo(?=bar)', 'foobar', 0],
    ['foo(?=-)', 'foo-bar', 1],
    ['x*', 'a - b', 6],
    ['.', '😀', 1],
    ['a|b', 'a b ab', 2],
    ['\\d{4}', '2024 20245 2024年', 2],
    ['\\u{61}', 'a', 1],
    ['\\bfoo\\b', 'foo', 1],
    ['(?i:foo)', 'FOO', 1],
    ['\\s+', 'a b', 1],
    ['C\\+\\+', 'C++ C', 1],
    // Valid only without the `u` flag, so matched between `\b`s
    ['foo\\-bar', 'a foo-bar b', 1],
    ['foo\\_bar', 'foo_bar', 1],
    ['[\\w-.]+', 'a-b.c', 1],
    ['Jos\\-?', 'José', 1],
  ])('regex %j in %j: %i', (search, text, count) => {
    expect(countWhole(search, text, { useRegex: true })).toBe(count);
  });

  it.each(['a)|(?:b', ')(', '('])('refuses %j, which is no regex by itself', (search) => {
    expect(() => countWhole(search, 'a b', { useRegex: true })).toThrow(SyntaxError);
  });

  it('agrees with `\\b` on every short ASCII text, for a search that starts and ends in a word character', () => {
    const texts = (length: number): string[] =>
      length === 0 ? [''] : texts(length - 1).flatMap((t) => [...'aB1_- '].map((c) => t + c));
    const searches = [...texts(1), ...texts(2), ...texts(3)].filter((s) => /^\w(?:.*\w)?$/.test(s));
    const differing: string[] = [];
    for (const search of searches) {
      const matcher = compileMatcher(options(search, { wholeWord: true }));
      for (const text of texts(4)) {
        const expected = text.match(new RegExp(`\\b${search}\\b`, 'g'))?.length ?? 0;
        if (matcher.count(text) !== expected) differing.push(`${search} in ${text}`);
      }
    }
    expect(searches).toHaveLength(4 + 16 + 96);
    expect(differing).toEqual([]);
  });

  it.each([
    ['prose', 'fox', (n: number) => 'The quick brown fox. '.repeat(n / 21)],
    ['one long word', 'a', (n: number) => 'a'.repeat(n)],
    ['a run of marks', 'e', (n: number) => `e${'\u0301'.repeat(n)}`],
    ['alternating scripts', '東a', (n: number) => '東a'.repeat(n / 2)],
  ])('stays linear in the text: %s', async (_label, search, build) => {
    await expectLinearCost(build, (text) => countWhole(search, text));
  });

  it('stays linear for a long search inside a longer word', async () => {
    await expectLinearCost(
      (n) => 'é'.repeat(n),
      (text) => countWhole(text.slice(0, Math.min(text.length / 2, 30_000)), text),
    );
  });

  it('stays cheap over many different searches', async () => {
    let next = 0;
    await expectLinearCost(
      (searches) => 'x '.repeat(searches),
      // New searches on every run, since an engine keeps the patterns it has compiled.
      (text) => text.replaceAll('x', () => String(countWhole(`word${next++}`, 'a wordé b'))),
      5,
    );
  });
});

describe('compileMatcher / flexibleWhitespace', () => {
  it.each<Pair>([
    ['foo bar', 'foo\u00A0\n bar foobar', 1],
    [' foo', 'x  \n foo  foo', 2],
    ['  ', 'a \n b\tc', 2],
    ['foo ', 'foo  \nfoo', 1],
  ])('%j in %j: %i', (search, text, count) => {
    expect(compileMatcher(options(search, { flexibleWhitespace: true })).count(text)).toBe(count);
  });

  it.each([
    [' foo', (n: number) => ' '.repeat(n)],
    ['foo bar', (n: number) => 'foo \n'.repeat(n / 5)],
  ])('stays linear in the text: %j', async (search, build) => {
    const matcher = compileMatcher(options(search, { flexibleWhitespace: true }));
    await expectLinearCost(build, (text) => matcher.count(text));
  });
});

const PER_LINE = '`(?<=^|\\n)` for `^` and `(?=\\r?\\n|$)` for `$`';
const ANY_MIX = 'any mix of letter case, whitespace, quote, dash, and accent forms';

/** Why `search` matched nothing in a note, without the opening `matched nothing.`. */
function why(
  search: string,
  note: { body?: string; frontmatter?: string },
  overrides: Partial<MatchOptions> & { scope?: ReplaceScope } = {},
  original: { body?: string; frontmatter?: string } = note,
): string {
  const { scope = 'body', ...matchOptions } = overrides;
  const parts = { body: '', frontmatter: '', ...note };
  const explain = missExplainer(scope, { body: '', frontmatter: '', ...original });
  const text = explain(options(search, matchOptions), parts);
  expect(text.startsWith('matched nothing.')).toBe(true);
  return text.slice('matched nothing.'.length).trim();
}

describe('missExplainer / one change that would have matched', () => {
  const REGEX = { useRegex: true };

  it.each<
    [
      string,
      string,
      { body?: string; frontmatter?: string },
      Partial<MatchOptions> & { scope?: ReplaceScope },
      string,
    ]
  >([
    [
      'the frontmatter the scope left out',
      'status: open',
      { frontmatter: 'status: open', body: 'Body\n' },
      {},
      '1 match with `scope: "frontmatter"`',
    ],
    [
      'the body the scope left out',
      'Plan',
      { frontmatter: 'a: 1', body: '# Plan\nPlan\n' },
      { scope: 'frontmatter' },
      '2 matches with `scope: "body"`',
    ],
    [
      'both the other part and another letter case',
      'Weekly sync',
      { frontmatter: 'title: Weekly sync', body: '# Weekly Sync\n' },
      {},
      '1 match with `scope: "frontmatter"`, or 1 match with `caseSensitive: false`',
    ],
    [
      '`^` at each line',
      '^- \\[ \\]',
      { body: 'Intro\n- [ ] a\n- [ ] b\n' },
      REGEX,
      `2 matches with ${PER_LINE}`,
    ],
    [
      '`$` at each Windows line ending',
      'done$',
      { body: 'a done\r\nb done\r\nend\r\n' },
      REGEX,
      `2 matches with ${PER_LINE}`,
    ],
    [
      'an anchor beside an escaped `$`',
      '\\$5$',
      { body: 'cost $5\nend\n' },
      REGEX,
      `1 match with ${PER_LINE}`,
    ],
    [
      'an anchor under wholeWord',
      '^Zo[eë]',
      { body: 'Ana\nZoë\nZoëlla\n' },
      { ...REGEX, wholeWord: true },
      `1 match with ${PER_LINE}`,
    ],
    [
      'the inside of a longer word',
      'plan',
      { body: 'planning plans\n' },
      { wholeWord: true },
      '2 matches with `wholeWord: false`',
    ],
    [
      'another letter case',
      'kickoff',
      { body: 'Kickoff now. KICKOFF\n' },
      {},
      '2 matches with `caseSensitive: false`',
    ],
    [
      'another letter case, by regex',
      'kick\\w+',
      { body: 'Kickoff\n' },
      REGEX,
      '1 match with `caseSensitive: false`',
    ],
    [
      'a no-break space',
      '10 km',
      { body: '10\u00A0km\n' },
      {},
      '1 match with `flexibleWhitespace: true`',
    ],
    [
      'a line break',
      'foo bar',
      { body: 'foo\r\nbar\n' },
      {},
      '1 match with `flexibleWhitespace: true`',
    ],
    [
      'the one match `replaceAll: false` would make',
      'kickoff',
      { frontmatter: 'a: Kickoff', body: 'Kickoff Kickoff\n' },
      { replaceAll: false, scope: 'both' },
      '1 match with `caseSensitive: false`',
    ],
  ])('names %s', (_label, search, note, overrides, expected) => {
    expect(why(search, note, overrides)).toBe(`It would have had ${expected}.`);
  });

  it('says only that an earlier replacement changed the text it matched', () => {
    expect(why('foo', { body: 'bar Foo\n' }, {}, { body: 'foo Foo\n' })).toBe(
      'An earlier replacement in this call changed the text it would have matched.',
    );
  });

  it('runs the other checks when an earlier replacement changed something else', () => {
    expect(why('kick', { body: 'new Kick\n' }, {}, { body: 'old Kick\n' })).toBe(
      'It would have had 1 match with `caseSensitive: false`.',
    );
  });

  it('counts what the suggested call matches', () => {
    const body = 'Planning: plan\u00A0B, PLAN B, plan B.\n';
    expect(why('PLAN b', { body })).toBe(
      'It would have had 2 matches with `caseSensitive: false`.',
    );
    expect(compileMatcher(options('PLAN b', { caseSensitive: false })).count(body)).toBe(2);
  });
});

describe('missExplainer / the note’s own spelling', () => {
  const spelled = (rest: string) => `It would have had ${rest}.`;

  it.each<[string, string, string, string]>([
    [
      'curly quotes',
      "it's",
      'it’s and it’s\n',
      '2 matches with `search` as the note spells it, `it’s` (`U+2019`)',
    ],
    [
      'straight quotes',
      '“hi”',
      'say "hi"\n',
      '1 match with `search` as the note spells it, `"hi"` (`U+0022`)',
    ],
    [
      'a dash',
      '2020-2024',
      '2020–2024\n',
      '1 match with `search` as the note spells it, `2020–2024` (`U+2013`)',
    ],
    [
      'only a quote',
      '"',
      'say “hi”\n',
      '1 match with `search` as the note spells it, `“` (`U+201C`)',
    ],
    ['only a dash', '-', 'a — b\n', '1 match with `search` as the note spells it, `—` (`U+2014`)'],
    [
      'a Windows line break',
      "it's\nok",
      'it’s\r\nok\n',
      '1 match with `search` as the note spells it, it’s&#13;\\\nok (`U+2019`, `U+000D`), its line break sent as `\\r\\n`',
    ],
    [
      'Windows line breaks and a plain one',
      "it's\nok\nyes",
      'it’s\r\nok\nyes\r\n',
      '1 match with `search` as the note spells it, it’s&#13;\\\nok\\\nyes (`U+2019`, `U+000D`), its line breaks sent as `\\r\\n`, `\\n`',
    ],
    [
      'a decomposed accent',
      'café',
      `${nfd('café')}\n`,
      `1 match with \`search\` as the note spells it, \`${nfd('café')}\` (\`U+0301\`)`,
    ],
    [
      'a composed accent',
      nfd('café'),
      'café\n',
      '1 match with `search` as the note spells it, `café` (`U+00E9`)',
    ],
    [
      'a partly composed letter',
      'Việt',
      'Vi\u00EA\u0323t\n',
      '1 match with `search` as the note spells it, `Vi\u00EA\u0323t` (`U+00EA`, `U+0323`)',
    ],
    [
      'the same marks in another order',
      'e\u0302\u0323',
      'e\u0323\u0302\n',
      '1 match with `search` as the note spells it, `e\u0323\u0302` (`U+0323`, `U+0302`)',
    ],
    [
      'a sign equal to a letter',
      '10 Å',
      '10 \u212B\n',
      '1 match with `search` as the note spells it, `10 \u212B` (`U+212B`)',
    ],
    [
      'decomposed Hangul',
      '한글',
      `${nfd('한글')}\n`,
      `1 match with \`search\` as the note spells it, \`${nfd('한글')}\` (\`U+1112\`, \`U+1161\`, \`U+11AB\`, \`U+1100\`, \`U+1173\`, \`U+11AF\`)`,
    ],
    [
      'letter case and a quote at once',
      "it's kickoff",
      'It’s Kickoff\n',
      '1 match with `search` as the note spells it, `It’s Kickoff` (`U+2019`)',
    ],
    [
      'letter case, a quote, and whitespace at once',
      "it's  ok",
      'It’s\u00A0ok\n',
      '1 match with `search` as the note spells it, `It’s\u00A0ok` (`U+2019`, `U+00A0`)',
    ],
    [
      'the first of several spellings',
      "it's",
      'it’s it‘s it’s\n',
      '2 matches with `search` as the note spells it, `it’s` (`U+2019`)',
    ],
    [
      'a backtick',
      "`it's`",
      '`it’s`\n',
      '1 match with `search` as the note spells it, `` `it’s` `` (`U+2019`)',
    ],
  ])('reports %s', (_label, search, body, expected) => {
    expect(why(search, { body })).toBe(spelled(expected));
  });

  it('adds the change the spelling still needs', () => {
    expect(why('plan', { body: 'Planning\n' }, { wholeWord: true })).toBe(
      spelled(
        '1 match with these together: `wholeWord: false`, `search` as the note spells it, `Plan`',
      ),
    );
    expect(why('Status: Open', { frontmatter: 'status: open', body: 'x\n' })).toBe(
      spelled(
        '1 match with these together: `scope: "frontmatter"`, `search` as the note spells it, `status: open`',
      ),
    );
    expect(why('plan', { frontmatter: 'a: planning', body: 'x\n' }, { wholeWord: true })).toBe(
      spelled('1 match with these together: `scope: "frontmatter"`, `wholeWord: false`'),
    );
  });

  it('prefers a whole word when one is asked for', () => {
    expect(why("it's", { body: 'bit‘s it’s\n' }, { wholeWord: true })).toBe(
      spelled('1 match with `search` as the note spells it, `it’s` (`U+2019`)'),
    );
  });

  it('does not take a letter apart from its accent', () => {
    for (const body of ['’é\n', nfd('’é\n'), '’각\n']) {
      expect(why(body.includes('각') ? "'가" : "'e", { body })).toMatch(
        /^These checks found nothing/,
      );
    }
  });

  it('finds a search longer than the options are retried on', () => {
    const paragraph = "It's a long paragraph. ".repeat(100);
    const inNote = paragraph.replaceAll("'", '’');
    expect(why(paragraph, { body: `x ${inNote}y\n` })).toBe(
      spelled(`1 match with \`search\` as the note spells it, \`${inNote}\` (\`U+2019\`)`),
    );
  });

  it('keeps its place past every character that decomposes or changes case', () => {
    let everything = '';
    for (let point = 0x21; point <= 0x10ffff; point++) {
      const character = String.fromCodePoint(point);
      if (!/['\p{Cn}\p{Co}\p{Cs}\p{Z}\u2018-\u201B\u02BC\u2032\uFF07]/u.test(character)) {
        everything += character;
      }
    }
    expect(why("x'", { body: `${everything}\nx’\n` })).toBe(
      spelled('1 match with `search` as the note spells it, `x’` (`U+2019`)'),
    );
  });
});

describe('missExplainer / regex options that match only together', () => {
  it.each<[string, string, { body?: string; frontmatter?: string }, Partial<MatchOptions>, string]>(
    [
      [
        'a line anchor and letter case',
        '^- task',
        { body: 'a\n- TASK x\n' },
        {},
        `${PER_LINE}, \`caseSensitive: false\``,
      ],
      [
        'the other part and letter case',
        'status: o\\w+',
        { frontmatter: 'Status: Open', body: 'x\n' },
        {},
        '`scope: "frontmatter"`, `caseSensitive: false`',
      ],
      [
        'three changes',
        '^plan',
        { body: 'x\nPlanning\n' },
        { wholeWord: true },
        `${PER_LINE}, \`wholeWord: false\`, \`caseSensitive: false\``,
      ],
    ],
  )('names %s', (_label, search, note, overrides, changes) => {
    expect(why(search, note, { useRegex: true, ...overrides })).toBe(
      `It would have had 1 match with these together: ${changes}.`,
    );
  });
});

describe('missExplainer / nothing would have matched', () => {
  const REGEX = { useRegex: true };
  const nothing = (...checks: string[]) =>
    `These checks found nothing either: ${checks.join(', ')}.`;

  it.each<
    [
      string,
      string,
      { body?: string; frontmatter?: string },
      Partial<MatchOptions> & { scope?: ReplaceScope },
      string,
    ]
  >([
    [
      'every check a literal search can take',
      'big zebra',
      { frontmatter: 'k: v', body: 'nothing\n' },
      { wholeWord: true },
      nothing(
        '`scope: "frontmatter"`',
        '`wholeWord: false`',
        '`caseSensitive: false`',
        '`flexibleWhitespace: true`',
        ANY_MIX,
      ),
    ],
    [
      'every check a regex can take',
      '^zebra',
      { frontmatter: 'k: v', body: 'nothing\n' },
      { ...REGEX, wholeWord: true },
      nothing(
        '`scope: "frontmatter"`',
        PER_LINE,
        '`wholeWord: false`',
        '`caseSensitive: false`',
        'all of these at once',
      ),
    ],
    [
      'only the checks that apply',
      'zebra',
      { body: 'nothing\n' },
      { caseSensitive: false, flexibleWhitespace: true },
      nothing(ANY_MIX),
    ],
    [
      'no line anchor for a `^` inside a class',
      '[^a-z]Q',
      { body: 'xyz\n' },
      REGEX,
      nothing('`caseSensitive: false`'),
    ],
    [
      'no blank line between a carriage return and its line feed',
      '^$',
      { body: 'a\r\nb' },
      REGEX,
      nothing(PER_LINE),
    ],
    [
      'no match in the block a note doesn’t have',
      '^$',
      { body: 'a\nb' },
      { ...REGEX, scope: 'both' },
      nothing(PER_LINE),
    ],
    [
      'no option for a regex that needs the `u` flag `wholeWord` adds',
      '[\\u{1F600}-\\u{1F64F}]1',
      { body: '😀 1\n' },
      { ...REGEX, wholeWord: true },
      nothing('`caseSensitive: false`'),
    ],
    ['no check for a whitespace-only search', '  ', { body: 'a b c\nd e\n\nf\n' }, {}, ''],
    ['no check for a regex none applies to', '[0-9]+', { body: 'a b\n' }, REGEX, ''],
  ])('lists %s', (_label, search, note, overrides, expected) => {
    expect(why(search, note, overrides)).toBe(expected);
  });

  it('says when there is no text to search', () => {
    expect(why('Plan', { body: '# Plan\n' }, { scope: 'frontmatter' })).toBe(
      'There are no frontmatter properties to search. It would have had 1 match with `scope: "body"`.',
    );
    expect(why('Plan', { frontmatter: 'a: 1' })).toBe(
      `There is no body text to search. ${nothing('`scope: "frontmatter"`', ANY_MIX)}`,
    );
    expect(why('Plan', {}, { scope: 'both' })).toBe('There is no text to search.');
  });

  it('suggests no regex the length limit would refuse', () => {
    const search = `^${'a'.repeat(1020)}$`;
    expect(why(search, { body: `x\n${'a'.repeat(1020)}\ny` }, REGEX)).toBe(
      nothing('`caseSensitive: false`'),
    );
  });

  it('leaves the line anchors out where a regex can run from every line to the end of a long note', () => {
    const line = 'The quick brown fox jumps over the dog.\n';
    const crossing = ['^[\\s\\S]*zebra', '^(?:.|\\n)*zebra', '^(?s:.*)zebra', '^[^#]*zebra'];
    for (const search of crossing) {
      expect(why(search, { body: line.repeat(10) }, REGEX)).toContain(PER_LINE);
      expect(why(search, { body: line.repeat(5_000) }, REGEX)).not.toContain(PER_LINE);
    }
    for (const search of [
      '^\\s*zebra',
      '^[\\s>-]*zebra',
      '^.*fox.*zebra',
      '^- \\[ \\] zebra',
      'zebra[\\s\\S]*$',
    ]) {
      expect(why(search, { body: line.repeat(5_000) }, REGEX)).toContain(PER_LINE);
    }
  });

  it.each<[string, string, Partial<MatchOptions>, (n: number) => string]>([
    ['prose', 'big zebra', { wholeWord: true }, (n) => 'The quick brown fox. '.repeat(n / 21)],
    ['whitespace', ' foo', {}, (n) => ' '.repeat(n)],
    ['quotes and dashes', `"'-x`, {}, (n) => '“’—'.repeat(n / 3)],
    ['marks', nfd('éx'), {}, (n) => '\u0301\u0323'.repeat(n / 2)],
    ['accented letters', "'e", {}, (n) => '’é'.repeat(n / 2)],
    ['longer words', "'e", { wholeWord: true }, (n) => '’Ex'.repeat(n / 3)],
    ['a regex over lines', '^\\s*zebra', REGEX, (n) => 'a b\n'.repeat(n / 4)],
    ['a regex across lines', '^[\\s\\S]*zebra', REGEX, (n) => 'a b\n'.repeat(n / 4)],
  ])('stays linear in the note: %s', async (_label, search, overrides, build) => {
    await expectLinearCost(build, (body) => why(search, { body }, overrides));
  });

  it.each([
    ['match nothing', 'big zebra'],
    ['the note spells another way', "the dog's bowl"],
  ])('stays cheap over many searches that %s', async (_label, search) => {
    const parts = {
      frontmatter: 'k: v',
      body: `${'The quick brown fox. '.repeat(10_000)}The dog’s bowl`,
    };
    await expectLinearCost(
      (misses) => 'x'.repeat(misses),
      (misses) => {
        const explain = missExplainer('both', parts);
        return misses.replaceAll('x', () => explain(options(search), parts));
      },
      5,
    );
  });

  it('explains each miss over the note as that replacement saw it', () => {
    const original = { frontmatter: 'title: Plan', body: 'It’s a plan' };
    const explain = missExplainer('both', original);
    const spelling =
      'It would have had 1 match with `search` as the note spells it, `It’s` (`U+2019`).';
    const nothing =
      'These checks found nothing either: `caseSensitive: false`, any mix of letter case, whitespace, quote, dash, and accent forms.';
    const search = options("It's");
    expect(explain(search, original)).toBe(`matched nothing. ${spelling}`);
    expect(explain(search, { ...original, body: 'That is a plan' })).toBe(
      `matched nothing. ${nothing}`,
    );
    expect(explain(search, { ...original, body: 'x It’s' })).toBe(`matched nothing. ${spelling}`);
    expect(explain(search, original)).toBe(`matched nothing. ${spelling}`);
  });
});
