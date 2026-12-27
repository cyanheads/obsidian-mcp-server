/**
 * @fileoverview obsidian_replace_in_note — string/regex search-replace inside a
 * single note. Replacements are applied sequentially over the evolving text of
 * whichever parts of the note `scope` selects, with the frontmatter block out of
 * scope by default, as one pure edit that `ObsidianService.editNote` reads the
 * note for and writes. A replacement that matched nothing is explained in `notice`.
 * @module mcp-server/tools/definitions/obsidian-replace-in-note.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { frontmatterParseError, splice } from '@/services/obsidian/frontmatter-editor.js';
import { getObsidianService } from '@/services/obsidian/obsidian-service.js';
import { inlineLiteral } from './_shared/markdown.js';
import { nameRegexSafetyIssue } from './_shared/regex-safety.js';
import {
  compileMatcher,
  type Matcher,
  missExplainer,
  type NoteParts,
  partsInScope,
  REPLACE_REGEX_MAX_LENGTH,
} from './_shared/replace-match.js';
import { TargetSchema } from './_shared/schemas.js';

const ReplacementSchema = z
  .object({
    search: z.string().min(1).describe('Substring or regex pattern to match.'),
    replace: z.string().describe('Replacement text. Empty string deletes matches.'),
    useRegex: z
      .boolean()
      .default(false)
      .describe(
        'Treat `search` as an ECMAScript regex pattern (≤1024 chars, no nested quantifiers like `(a+)+` — catastrophic-backtracking guard). `^` and `$` match the ends of the body or frontmatter text, not of a line: for a line, write `(?<=^|\\n)` for `^` and `(?=\\r?\\n|$)` for `$`.',
      ),
    caseSensitive: z.boolean().default(true).describe('When false, match case-insensitively.'),
    wholeWord: z
      .boolean()
      .default(false)
      .describe(
        'Match only at word boundaries: a match that cuts a word in two at either end is rejected. A word is a run of letters, marks, decimal digits, and `_` in any script, so `Jos` misses `José`, while `C++` and the `foo` in `foo-bar` match. Chinese, Japanese, Korean, Thai, Lao, Khmer, and Burmese text is not split into words: `東京` misses `東京都`, and `API` matches in `使用API接口`. Applies in both literal and regex modes. A regex runs with the `u` flag here; one valid only without it, such as `foo\\-bar`, is wrapped with `\\b…\\b` instead, which knows only ASCII letters, digits, and `_`.',
      ),
    flexibleWhitespace: z
      .boolean()
      .default(false)
      .describe(
        'Treat any run of whitespace in `search` as matching any whitespace in the body. Literal mode only — has no effect when `useRegex: true` (express it directly with `\\s+`).',
      ),
    replaceAll: z.boolean().default(true).describe('When false, only the first match is replaced.'),
  })
  .describe('A single search/replace operation.');

type Replacement = z.infer<typeof ReplacementSchema>;

export const obsidianReplaceInNote = tool('obsidian_replace_in_note', {
  description:
    "Search and replace inside a single note, literally or by regex. Replacements run in array order, each over the previous one's output, and cover the note body only unless `scope` says otherwise — the YAML frontmatter block is left byte-identical by default, because a prose edit that lands in a scalar can silently invalidate the whole block. Use for edits that don't fit `obsidian_patch_note`'s structural targets — e.g., body-wide find-and-replace. Prefer `obsidian_manage_frontmatter` for typed edits to a single property.",
  annotations: { destructiveHint: true },
  input: z.object({
    target: TargetSchema.describe('Where the note lives.'),
    scope: z
      .enum(['body', 'frontmatter', 'both'])
      .default('body')
      .describe(
        "Which part of the note the replacements run over. `body` leaves the YAML frontmatter block byte-identical. `frontmatter` and `both` also rewrite the YAML between the `---` fences — never the fences themselves — and re-parse it afterwards, failing the whole call and writing nothing if the result no longer parses. That check catches YAML that breaks, not YAML that still parses while meaning something else: a replacement that renames a key or strips a scalar's quotes passes it.",
      ),
    replacements: z
      .array(ReplacementSchema)
      .min(1)
      .describe('Replacements to apply in array order over the evolving content.'),
  }),
  output: z.object({
    path: z.string().describe('Resolved vault-relative path of the note.'),
    totalReplacements: z
      .number()
      .describe('Total number of substitutions applied across all replacement entries.'),
    perReplacement: z
      .array(
        z
          .object({
            search: z.string().describe('The search term/pattern that ran.'),
            count: z
              .number()
              .describe('Number of matches replaced for this entry, across every scope it ran in.'),
            bodyCount: z.number().describe('Matches replaced in the note body.'),
            frontmatterCount: z
              .number()
              .describe(
                'Matches replaced inside the YAML frontmatter block. Always 0 under the default `body` scope.',
              ),
          })
          .describe('Counts for one replacement entry.'),
      )
      .describe('Per-entry counts in the order replacements were applied.'),
    previousSizeInBytes: z
      .number()
      .describe('Byte size of the note before replacements were applied.'),
    currentSizeInBytes: z
      .number()
      .describe(
        'Byte size of the note after replacements were applied. Equals `previousSizeInBytes` when no matches were found and no write was issued.',
      ),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'One line for each replacement that matched nothing, named by its index in `replacements`: the option, `scope`, line anchor, or spelling that would have matched and how many matches it would have had, or the checks that found nothing either. Absent when every replacement matched.',
      ),
  },
  auth: ['tool:obsidian_replace_in_note:write'],
  errors: [
    {
      reason: 'path_forbidden',
      thrownBy: 'service',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The target path is outside OBSIDIAN_WRITE_PATHS or inside OBSIDIAN_DENY_PATHS, or OBSIDIAN_READ_ONLY=true denies all writes. The pre-read also requires the path to be readable.',
      recovery:
        'Use a path inside the configured write scope. The error data echoes the active scope; a `denied_path` denial carries none, since the operator withholds that path.',
    },
    {
      reason: 'regex_invalid',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A `useRegex: true` replacement supplied a `search` pattern that is not a valid ECMAScript regex.',
      recovery:
        'Use a valid ECMAScript regex, or set useRegex to false to match `search` as a literal string.',
    },
    {
      reason: 'regex_unsafe',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A `useRegex: true` replacement supplied a `search` pattern that is well-formed but exceeds the 1024-character limit or contains nested quantifiers known to cause catastrophic backtracking against the note body.',
      recovery:
        'Avoid nested quantifiers like `(a+)+` or `(.*)*`. Use a simpler pattern, or set useRegex to false to match `search` as a literal string.',
    },
    {
      reason: 'search_too_long',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A literal `search` with `caseSensitive: false`, `wholeWord: true`, or `flexibleWhitespace: true` is too long for the regex engine, which starts at tens of thousands of characters. Nothing is written.',
      recovery:
        'Send a shorter `search`, or copy the exact text from the note and match it with `caseSensitive: true`, `wholeWord: false`, and `flexibleWhitespace: false`, which has no length limit.',
    },
    {
      reason: 'frontmatter_invalid',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A `scope` of "frontmatter" or "both" produced YAML that no longer parses as a mapping of properties, or that holds an alias whose anchor the replacement removed, which leaves Obsidian no property to read. Nothing is written — the note keeps its original bytes. The check reads the rewritten YAML only, so a replacement that renames a key or changes a scalar\'s type while still parsing is not caught by it.',
      recovery:
        'Narrow the search so it cannot match inside the YAML, or leave scope at "body" and edit the property with obsidian_manage_frontmatter.',
    },
    {
      reason: 'conflict',
      thrownBy: 'service',
      code: JsonRpcErrorCode.Conflict,
      when: 'Another program kept changing the note while the edit was being applied, or an attempt at the write failed without saying whether it applied and the note has changed since. The message says which.',
      recovery:
        'Read the note with obsidian_get_note to see what it holds, then repeat the call only if the change is not in it.',
    },
    {
      reason: 'not_text',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The file is not UTF-8 text: a PDF, an image, or another binary file, or text in another encoding, such as a Latin-1 `.md` note. An edit would ruin it, so nothing is written.',
      recovery:
        'Show the file to the user with obsidian_open_in_ui, or, if that fails with `unopenable_path`, ask them to open it outside Obsidian. If it is text in an older encoding, ask for it to be converted to UTF-8 outside Obsidian, then retry.',
    },
    {
      reason: 'note_missing',
      thrownBy: 'service',
      code: JsonRpcErrorCode.NotFound,
      when: 'The vault path does not resolve to an existing note.',
      recovery:
        'Verify the path with obsidian_list_notes or use obsidian_search_notes to locate the note.',
    },
    {
      reason: 'no_active_file',
      thrownBy: 'service',
      code: JsonRpcErrorCode.NotFound,
      when: 'Target was `active` but no file is currently open in Obsidian.',
      recovery:
        'Call obsidian_open_in_ui to focus a file, or pass an explicit path target instead.',
    },
    {
      reason: 'periodic_unsupported',
      thrownBy: 'service',
      code: JsonRpcErrorCode.NotFound,
      when: 'Target was `periodic` and this vault runs Local REST API v5.0.2 or later without the companion periodic-notes extension, so the `/periodic/` routes are not served at all.',
      recovery:
        'Install the periodic-notes extension from https://github.com/coddingtonbear/obsidian-local-rest-api-periodic-notes, or address the note by an explicit vault path.',
    },
    {
      reason: 'periodic_not_found',
      thrownBy: 'service',
      code: JsonRpcErrorCode.NotFound,
      when: 'Target was `periodic`, the `/periodic/` routes are served on this vault, and no note exists for the requested period.',
      recovery: 'Create the periodic note first or pass an explicit path target.',
    },
    {
      reason: 'periodic_disabled',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: "Target was `periodic` but the requested period is not enabled in Obsidian's Periodic Notes plugin settings.",
      recovery:
        "Pass an explicit path target — the requested period is disabled in the operator's Periodic Notes plugin.",
    },
    {
      reason: 'path_is_directory',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The supplied path names a folder rather than a note file.',
      recovery:
        'Call obsidian_list_notes with this path to list the folder, then retry with the full path of one of the files it returns.',
    },
    {
      reason: 'path_traversal',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The path contains a `.` or `..` segment, which is rejected to prevent vault escape.',
      recovery:
        'Supply a vault-relative path with no `.` or `..` segments, e.g. "Projects/Note.md". Use obsidian_list_notes to browse the vault.',
    },
  ],

  async handler(input, ctx) {
    const svc = getObsidianService();
    // Gate write scope before the read the edit is based on, and pin an active or periodic target to its note.
    const target = await svc.resolveWritableTarget(ctx, input.target);

    const compile = (r: Replacement): Matcher => {
      if (!r.useRegex) return compileMatcher(r);
      const safetyIssue = nameRegexSafetyIssue(r.search, REPLACE_REGEX_MAX_LENGTH);
      if (safetyIssue) {
        throw ctx.fail('regex_unsafe', `Unsafe regex '${r.search}': ${safetyIssue}`, {
          search: r.search,
        });
      }
      try {
        return compileMatcher(r);
      } catch (err) {
        throw ctx.fail(
          'regex_invalid',
          `Invalid regex '${r.search}': ${(err as Error).message}`,
          { search: r.search },
          { cause: err },
        );
      }
    };

    /** Pure: `editNote` runs it again, from the start, on a note that changed before its write. */
    const applyReplacements = (content: string) => {
      /**
       * `content` is the whole file. Split it so each replacement runs only over
       * the parts `scope` selects, and so the untouched half is re-attached from
       * the original bytes rather than re-emitted.
       */
      const fm = splice(content);
      const original: NoteParts = { frontmatter: fm.yamlText, body: fm.body };
      const parts = { ...original };
      const selected = partsInScope(input.scope).filter(
        (part) => part === 'body' || fm.hasFrontmatter,
      );
      // Each replacement that matched nothing, with the text it ran over.
      const missed: Array<{ index: number; parts: NoteParts; replacement: Replacement }> = [];

      const perReplacement = input.replacements.map((r, index) => {
        const counts = { frontmatter: 0, body: 0 };
        try {
          const matcher = compile(r);
          for (const part of selected) {
            counts[part] = matcher.count(parts[part]);
            if (counts[part] === 0) continue;
            parts[part] = matcher.replace(parts[part], r.replace);
            // One substitution for the note, and the frontmatter comes first: a hit there is that one.
            if (!r.replaceAll) break;
          }
        } catch (err) {
          // The engine's own refusal of a long pattern, which V8 makes only when it runs. It quotes the pattern, so it isn't passed on.
          if (!(err instanceof SyntaxError)) throw err;
          throw ctx.fail(
            'search_too_long',
            `\`replacements[${index}].search\` is ${r.search.length} characters, too long to match with \`caseSensitive: false\`, \`wholeWord: true\`, or \`flexibleWhitespace: true\`.`,
          );
        }
        const count = counts.frontmatter + counts.body;
        if (count === 0) missed.push({ index, parts: { ...parts }, replacement: r });
        return {
          search: r.search,
          count,
          bodyCount: counts.body,
          frontmatterCount: counts.frontmatter,
        };
      });

      // Validate before the write: a broken block reaching disk costs the note its
      // properties, and Obsidian reports nothing.
      if (parts.frontmatter !== fm.yamlText) {
        const problem = frontmatterParseError(parts.frontmatter);
        if (problem) {
          throw ctx.fail(
            'frontmatter_invalid',
            `Replacements left the frontmatter of ${target.path} unparseable: ${problem}`,
            { path: target.path },
          );
        }
      }

      // An empty block has no line break before its closing fence, so properties put in one bring their own.
      const lineBreak =
        fm.yamlText === '' && /[^\n]$/.test(parts.frontmatter) ? fm.open.slice('---'.length) : '';

      return {
        content: fm.open + parts.frontmatter + lineBreak + fm.close + parts.body,
        missed,
        original,
        perReplacement,
      };
    };

    const { edit, note, previousSizeInBytes, currentSizeInBytes } = await svc.measureEdit(
      ctx,
      target,
      applyReplacements,
    );

    if (edit.missed.length > 0) {
      const explain = missExplainer(input.scope, edit.original);
      ctx.enrich.notice(
        edit.missed
          .map(
            ({ index, parts, replacement }) =>
              `\`replacements[${index}]\` ${explain(replacement, parts)}`,
          )
          .join('\n'),
      );
    }

    return {
      path: note?.path ?? target.path,
      totalReplacements: edit.perReplacement.reduce((sum, r) => sum + r.count, 0),
      perReplacement: edit.perReplacement,
      previousSizeInBytes,
      currentSizeInBytes,
    };
  },

  format: (result) => {
    const lines = [
      `**Replaced in ${escapeMarkdownInline(result.path)}**`,
      `*Total replacements:* ${result.totalReplacements}`,
      `*Size:* ${result.previousSizeInBytes} → ${result.currentSizeInBytes} bytes`,
      '',
      '**Per replacement**',
    ];
    for (const r of result.perReplacement) {
      lines.push(
        `- ${inlineLiteral(r.search)} → ${r.count} match${r.count === 1 ? '' : 'es'} (body ${r.bodyCount}, frontmatter ${r.frontmatterCount})`,
      );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
