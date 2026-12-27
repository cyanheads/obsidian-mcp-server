/**
 * @fileoverview obsidian_get_note — read a note's content, full NoteJson,
 * structural document map, or a single section.
 * @module mcp-server/tools/definitions/obsidian-get-note.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdown } from '@cyanheads/mcp-ts-core/utils';
import { isMdPath } from '@/services/obsidian/file-text.js';
import { describeSpellings, otherSpellings } from '@/services/obsidian/frontmatter-editor.js';
import { wikilinkCloser } from '@/services/obsidian/frontmatter-ops.js';
import { getObsidianService } from '@/services/obsidian/obsidian-service.js';
import {
  computeFenceMask,
  extractSection,
  type SectionExtraction,
} from '@/services/obsidian/section-extractor.js';
import type { NoteTarget } from '@/services/obsidian/types.js';
import {
  unreadableFrontmatter,
  unreadableFrontmatterNotice,
} from './_shared/frontmatter-notices.js';
import { composeNotices } from './_shared/limit.js';
import { inlineCode } from './_shared/markdown.js';
import { isUnindexedPath, pathSegments } from './_shared/note-path.js';
import { SectionSchema, TargetSchema } from './_shared/schemas.js';
import {
  type CaseFallback,
  discloseCaseSubstitution,
  findCaseVariants,
  withCaseFallback,
} from './_shared/suggest-paths.js';

const StatSchema = z.object({
  ctime: z.number().describe('Created time, ms since epoch.'),
  mtime: z.number().describe('Modified time, ms since epoch.'),
  size: z.number().describe('File size in bytes.'),
});

export const obsidianGetNote = tool('obsidian_get_note', {
  description:
    'Read a note from the vault — by path, the active file, or a periodic note. Choose a `format` projection: raw body, full object, structural document map, or a single section. A `path` with no exact match reads the one file that matches it when letter case and accent encoding are ignored, folder names included, and reports the path as sent in `requestedPath`; write and delete tools match paths exactly. A file that holds no text, such as most PDFs and images, fails with `not_text`.',
  annotations: { readOnlyHint: true, idempotentHint: true },
  input: z.object({
    format: z
      .enum(['content', 'full', 'document-map', 'section'])
      .describe(
        'Which projection to return. `content` — raw markdown body, and the only format that reads a file whose name, or a folder of its path, starts with a dot, since Obsidian does not index those. `full` — content plus parsed frontmatter, tags, and file metadata. `document-map` — catalog of headings, block IDs, and frontmatter field names (use to discover patch targets). `section` — a single heading, block, or frontmatter section (requires `section`); heading sections include the full subtree under that heading and use `Parent::Child` syntax for nesting.',
      ),
    target: TargetSchema.describe('Where the note lives.'),
    section: SectionSchema.optional().describe(
      'Required when `format` is `"section"`. Identifies the heading/block/frontmatter to extract.',
    ),
    includeLinks: z
      .boolean()
      .default(false)
      .describe(
        'When true with `format: "full"`, returns links in both directions: `outgoingLinks`, the wiki and markdown link references parsed from the note body, and `backlinks`, the files that link to this note. `backlinks` is left out under OBSIDIAN_READ_PATHS or OBSIDIAN_DENY_PATHS. Skipped for other formats.',
      ),
  }),
  output: z.object({
    result: z
      .discriminatedUnion('format', [
        z
          .object({
            format: z.literal('content').describe('Echoed format discriminator.'),
            path: z.string().describe('Resolved vault-relative path of the note.'),
            content: z.string().describe('Raw markdown body.'),
          })
          .describe('Content-only projection.'),
        z
          .object({
            format: z.literal('full').describe('Echoed format discriminator.'),
            path: z.string().describe('Resolved vault-relative path of the note.'),
            content: z.string().describe('Raw markdown body.'),
            frontmatter: z
              .record(z.string(), z.unknown())
              .describe(
                'Parsed YAML frontmatter. Values are strings, numbers, booleans, arrays, or nested objects.',
              ),
            tags: z.array(z.string()).describe('Tags from frontmatter and inline #tag syntax.'),
            stat: StatSchema.describe('File metadata.'),
            outgoingLinks: z
              .array(
                z
                  .object({
                    target: z
                      .string()
                      .describe(
                        'Link target — a vault path or basename. A wikilink gives it as Obsidian reads it, without its `#heading` or `|alias` (`\\|alias` in a table); a markdown link gives its URL as written. No existence check.',
                      ),
                    type: z.enum(['wikilink', 'markdown']).describe('Source syntax.'),
                  })
                  .describe('A single outgoing link reference.'),
              )
              .optional()
              .describe(
                'Outgoing link references parsed from the note body. Present when `includeLinks` is true. Vault-internal references only — external URLs (http, mailto, etc.) are filtered out.',
              ),
            backlinks: z
              .array(z.string())
              .optional()
              .describe(
                'Vault paths of every file that links to this note, from Obsidian’s link index: sorted, each listed once, `.canvas` files and the note itself included. Empty means nothing links here. Present when `includeLinks` is true, except under OBSIDIAN_READ_PATHS or OBSIDIAN_DENY_PATHS, since the list covers the whole vault.',
              ),
          })
          .describe('Full projection — content plus parsed metadata.'),
        z
          .object({
            format: z.literal('document-map').describe('Echoed format discriminator.'),
            path: z.string().describe('Resolved vault-relative path of the note.'),
            headings: z.array(z.string()).describe('All headings in document order.'),
            blocks: z.array(z.string()).describe('All block reference IDs.'),
            frontmatterFields: z.array(z.string()).describe('All frontmatter field keys.'),
          })
          .describe('Document-map projection — catalog of patch targets.'),
        z
          .object({
            format: z.literal('section').describe('Echoed format discriminator.'),
            path: z.string().describe('Resolved vault-relative path of the note.'),
            section: SectionSchema.describe('Echoed section locator.'),
            sectionTarget: z
              .string()
              .optional()
              .describe(
                'Section locator the read was resolved against. For headings this is the resolved locator — a bare leaf name is reported back as its full `Parent::Child` path.',
              ),
            candidates: z
              .array(z.string())
              .optional()
              .describe(
                'Every full heading path `section.target` could name, in document order: each heading sharing a bare leaf name, or each repeat of a full path that occurs more than once in the note (the strings are then identical). Present only when more than one heading matched; when a bare leaf also matches a top-level heading the read returns that top-level heading (its first occurrence), otherwise the first match in document order. Same field the write tools carry as `ambiguous_section` error data — re-issue with a distinct path from this list to pin the section.',
              ),
            valueText: z
              .string()
              .optional()
              .describe('Section value as raw markdown (heading/block sections).'),
            valueJson: z
              .unknown()
              .optional()
              .describe(
                'Section value as the JSON-typed frontmatter value (frontmatter sections only).',
              ),
          })
          .describe('Single-section projection.'),
      ])
      .describe('Mode-discriminated projection of the requested note.'),
  }),
  enrichment: {
    requestedPath: z
      .string()
      .optional()
      .describe(
        'The `target.path` as sent. Present only when it had no exact match and `result.path`, the single match when letter case and accent encoding are ignored, was read instead — write and delete tools need `result.path`.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when the read substituted a case-insensitive path match (names both paths), when a heading locator matched several headings (names the path that was read and points at `candidates` for the rest), when the file is one Obsidian does not index, so its letter case was not checked, when `format` is `full` and the YAML block at the top of the note does not parse, so the properties and tags in it are missing from the result, or when `backlinks` was left out under a path scope (names the search to run instead). Several can apply at once.',
      ),
  },
  auth: ['tool:obsidian_get_note:read'],
  errors: [
    {
      reason: 'section_required',
      code: JsonRpcErrorCode.ValidationError,
      when: '`format` is "section" but no `section` locator was provided.',
      recovery:
        'Pass `section: { type, target }` (e.g. `{ type: "heading", target: "Intro" }`), or use `format: "full"` / `"document-map"` instead.',
    },
    {
      reason: 'path_forbidden',
      thrownBy: 'service',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The target path is outside OBSIDIAN_READ_PATHS (and OBSIDIAN_WRITE_PATHS, since write paths imply read access), or inside OBSIDIAN_DENY_PATHS.',
      recovery:
        'Use a path inside the configured read scope. The error data echoes the active scope; a `denied_path` denial carries none, since the operator withholds that path.',
    },
    {
      reason: 'not_text',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The file has no text to return: its bytes are not UTF-8 and hold a NUL, as in most PDFs, images, and other binary files, and in UTF-16 text. A `.md` note is always returned, and so is text in an older encoding, with U+FFFD for each byte that does not decode.',
      recovery:
        'Show the file to the user with obsidian_open_in_ui, or, if that fails with `unopenable_path`, ask them to open it outside Obsidian. UTF-16 text can be read once it has been converted to UTF-8 outside Obsidian.',
    },
    {
      reason: 'note_missing',
      thrownBy: 'service',
      code: JsonRpcErrorCode.NotFound,
      when: 'The vault path does not resolve to an existing note, or it holds a name that starts with a dot and `format` is not `content`.',
      recovery:
        'Verify the path with obsidian_list_notes or use obsidian_search_notes to locate the note.',
    },
    {
      reason: 'ambiguous_path',
      thrownBy: 'service',
      code: JsonRpcErrorCode.Conflict,
      when: 'The path has no exact match and several files match it when letter case and accent encoding are ignored, in one folder or in folders whose names differ only that way (case-sensitive filesystems only).',
      recovery: 'Retry with one of the exact paths listed in `matches` on the error data.',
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
      reason: 'frontmatter_invalid',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: '`format` is `"document-map"`, or `"section"` for a frontmatter field, and the note\'s YAML frontmatter does not parse, so Obsidian reads no properties from it. A heading or block section of such a note can still be read.',
      recovery:
        'Read the raw note with obsidian_get_note (format "content") and repair the YAML between the `---` fences with obsidian_replace_in_note (scope "frontmatter") or obsidian_write_note (overwrite: true).',
    },
    {
      reason: 'section_missing',
      code: JsonRpcErrorCode.NotFound,
      when: '`format` was `"section"` and the named heading, block reference, or frontmatter field does not exist in the resolved note. The message names a frontmatter field the note has under the same name in another letter case.',
      recovery:
        'Call obsidian_get_note with format "document-map" to list available headings, blocks, and frontmatter fields, then retry with one of those locators.',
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
    const { target } = input;
    const unindexed = target.type === 'path' && isUnindexedPath(target.path);

    /**
     * `withCaseFallback` on `target`. The contract's `note_missing` recovery
     * points at the listing and search tools, which never show a file Obsidian
     * does not index, so a miss on one gets a hint of its own.
     */
    const read = async <T>(fn: (t: NoteTarget) => Promise<T>): Promise<CaseFallback<T>> => {
      try {
        return await withCaseFallback(ctx, svc, target, fn);
      } catch (err) {
        if (!unindexed || !(err instanceof McpError) || err.data?.reason !== 'note_missing') {
          throw err;
        }
        const hint =
          input.format === 'content'
            ? 'Send the exact path of the file, letter case included. Obsidian does not index names that start with a dot, so obsidian_list_notes and obsidian_search_notes cannot show it.'
            : 'Read this path with `format: "content"`. Obsidian does not index names that start with a dot, so no other format can read it.';
        throw ctx.fail(
          'note_missing',
          err.message,
          { ...err.data, recovery: { hint } },
          { cause: err },
        );
      }
    };

    if (input.format === 'content') {
      if (target.type !== 'path' || (isMdPath(target.path) && !unindexed)) {
        const fallback = await read((t) => svc.getTextNote(ctx, t));
        discloseCaseSubstitution(ctx, fallback, 'read');
        const note = fallback.result;
        return {
          result: { format: 'content' as const, path: note.path, content: note.content },
        };
      }
      let fallback = await read((t) => svc.getTextContent(ctx, t));
      if (unindexed) {
        ctx.enrich.notice(
          `Obsidian does not index names that start with a dot, so ${inlineCode(target.path)} was read from disk as spelled, and its letter case was not checked against the file's own name.`,
        );
      } else if (fallback.requestedPath === undefined) {
        const { exact, variants } = await findCaseVariants(ctx, svc, target.path, {
          bestEffort: true,
        });
        const sole = !exact && variants.length === 1 ? variants[0] : undefined;
        if (sole !== undefined) {
          fallback = { result: fallback.result, resolvedPath: sole, requestedPath: target.path };
        }
      }
      discloseCaseSubstitution(ctx, fallback, 'read');
      return {
        result: {
          format: 'content' as const,
          path: fallback.resolvedPath ?? target.path,
          content: fallback.result,
        },
      };
    }

    if (input.format === 'full') {
      const fallback = await read((t) => svc.getTextNote(ctx, t));
      const caseNotice = discloseCaseSubstitution(ctx, fallback, 'read');
      const note = fallback.result;
      /**
       * Obsidian resolves backlinks across the whole vault, so under a read
       * scope the list, and even its length, would tell of notes outside it.
       */
      const withheld = input.includeLinks && svc.policy.restrictsReads;
      const notice = composeNotices(
        caseNotice,
        unreadableFrontmatterNotice(note),
        withheld ? backlinksWithheldNotice(note.path) : undefined,
      );
      if (notice !== undefined) ctx.enrich.notice(notice);
      const full = {
        format: 'full' as const,
        path: note.path,
        content: note.content,
        frontmatter: note.frontmatter,
        tags: note.tags,
        stat: note.stat,
      };
      if (!input.includeLinks) return { result: full };
      return {
        result: {
          ...full,
          outgoingLinks: parseOutgoingLinks(note.content),
          ...(note.backlinks && !withheld ? { backlinks: note.backlinks.toSorted() } : {}),
        },
      };
    }

    if (input.format === 'document-map') {
      if (target.type === 'path') {
        const fallback = await read((t) => svc.getDocumentMap(ctx, t));
        discloseCaseSubstitution(ctx, fallback, 'read');
        const map = fallback.result;
        return {
          result: {
            format: 'document-map' as const,
            path: fallback.resolvedPath ?? target.path,
            headings: map.headings,
            blocks: map.blocks,
            frontmatterFields: map.frontmatterFields,
          },
        };
      }
      // Resolve once and read the map from that note, so `path` and the map always agree.
      const pinned = svc.pinTarget(target, (await svc.getTextNote(ctx, target)).path);
      const map = await svc.getDocumentMap(ctx, pinned);
      return {
        result: {
          format: 'document-map' as const,
          path: pinned.path,
          headings: map.headings,
          blocks: map.blocks,
          frontmatterFields: map.frontmatterFields,
        },
      };
    }

    if (!input.section) {
      throw ctx.fail('section_required', '`section` is required when `format` is "section".', {
        format: input.format,
      });
    }
    const fallback = await read((t) => svc.getTextNote(ctx, t));
    const caseNotice = discloseCaseSubstitution(ctx, fallback, 'read');
    const note = fallback.result;
    const property = input.section.type === 'frontmatter' ? input.section.target : undefined;
    const problem = property === undefined ? undefined : unreadableFrontmatter(note);
    if (property !== undefined && problem !== undefined) {
      throw ctx.fail(
        'frontmatter_invalid',
        `Cannot read the property '${property}' in ${note.path}: ${problem}`,
        { path: note.path },
        { literals: [property] },
      );
    }
    // `extractSection` throws `NotFound` for missing heading/block/frontmatter
    // targets — those route through the contract; anything else bubbles up to
    // the framework's default classifier.
    let extracted: SectionExtraction;
    try {
      extracted = extractSection(note, input.section);
    } catch (err) {
      if (!(err instanceof McpError) || err.code !== JsonRpcErrorCode.NotFound) throw err;
      const spellings =
        property === undefined ? [] : otherSpellings(Object.keys(note.frontmatter), property);
      const known = spellings.length > 0 ? ` It has ${describeSpellings(spellings)}.` : '';
      throw ctx.fail(
        'section_missing',
        `${err.message}${known}`,
        { path: note.path, section: input.section },
        { cause: err, literals: spellings },
      );
    }
    const { candidates, sectionTarget, value } = extracted;
    if (candidates) {
      const resolvedMatches = candidates.filter((c) => c === sectionTarget).length;
      const repeatNote =
        resolvedMatches === candidates.length
          ? ' Every one has the same full path, so the write tools reject it with `ambiguous_section`.'
          : resolvedMatches > 1
            ? ` The path ${inlineCode(String(sectionTarget))} repeats in this note, so the write tools reject it with \`ambiguous_section\`.`
            : '';
      const headingNotice = `Heading ${inlineCode(input.section.target)} is ambiguous — ${candidates.length} headings share that name; read ${inlineCode(String(sectionTarget))}. See \`candidates\` for the rest.${repeatNote}`;
      ctx.enrich.notice(caseNotice ? `${caseNotice} ${headingNotice}` : headingNotice);
    }
    return {
      result: {
        format: 'section' as const,
        path: note.path,
        section: input.section,
        ...(sectionTarget === undefined ? {} : { sectionTarget }),
        ...(candidates ? { candidates } : {}),
        ...(input.section.type === 'frontmatter'
          ? { valueJson: value }
          : { valueText: typeof value === 'string' ? value : String(value) }),
      },
    };
  },

  format: ({ result }) => {
    const header = `**${escapeMarkdownInline(result.path)}** (format: ${result.format})`;
    if (result.format === 'content') {
      return [{ type: 'text', text: `${header}\n\n${result.content}` }];
    }
    if (result.format === 'full') {
      const lines = [
        header,
        `*Tags:* ${result.tags.length > 0 ? result.tags.map(escapeMarkdownInline).join(', ') : '(none)'}`,
        `*Stat:* ctime=${result.stat.ctime} mtime=${result.stat.mtime} size=${result.stat.size}`,
      ];
      const fmKeys = Object.keys(result.frontmatter);
      if (fmKeys.length > 0) {
        lines.push('', '**Frontmatter**');
        for (const k of fmKeys) {
          lines.push(`- ${inlineCode(k)}: ${inlineValue(result.frontmatter[k])}`);
        }
      }
      if (result.outgoingLinks) {
        lines.push('', `**Outgoing links (${result.outgoingLinks.length})**`);
        for (const l of result.outgoingLinks) {
          lines.push(`- [${l.type}] ${escapeMarkdownInline(l.target)}`);
        }
      }
      if (result.backlinks) {
        lines.push('', `**Backlinks (${result.backlinks.length})**`);
        for (const path of result.backlinks) lines.push(`- ${escapeMarkdownInline(path)}`);
      }
      // The blank line keeps the raw body's first line out of the label's block.
      lines.push('', '**Content**', '', result.content);
      return [{ type: 'text', text: lines.join('\n') }];
    }
    if (result.format === 'document-map') {
      const lines = [
        header,
        '',
        `**Headings (${result.headings.length})**`,
        ...result.headings.map((h) => `- ${escapeMarkdownInline(h)}`),
        '',
        `**Blocks (${result.blocks.length})**`,
        ...result.blocks.map((b) => `- ^${escapeMarkdownInline(b)}`),
        '',
        `**Frontmatter fields (${result.frontmatterFields.length})**`,
        ...result.frontmatterFields.map((f) => `- ${escapeMarkdownInline(f)}`),
      ];
      return [{ type: 'text', text: lines.join('\n') }];
    }
    // valueText: heading/block sections (note body, raw); valueJson: frontmatter sections.
    // Rendered independently on presence so format-parity sees both optional fields.
    const values: string[] = [];
    if (result.valueText !== undefined) values.push(result.valueText);
    if (result.valueJson !== undefined) values.push(blockValue(result.valueJson));
    const value = values.length > 0 ? values.join('\n\n') : '_(empty)_';
    const lines = [
      header,
      `*Section:* ${result.section.type} → ${escapeMarkdownInline(result.section.target)}`,
    ];
    if (result.sectionTarget !== undefined) {
      lines.push(`*Resolved:* ${escapeMarkdownInline(result.sectionTarget)}`);
    }
    if (result.candidates && result.candidates.length > 0) {
      lines.push(`*Candidates:* ${result.candidates.map(escapeMarkdownInline).join(', ')}`);
    }
    lines.push('', '**Value:**', '', value);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/**
 * Why `backlinks` is missing under a read scope, and the search that finds the
 * readable ones: notes whose text holds the name a link to `path` is written
 * with, which for a note is its file name without `.md`.
 */
function backlinksWithheldNotice(path: string): string {
  const name = (pathSegments(path).at(-1) ?? path).replace(/\.md$/i, '');
  const logic = JSON.stringify({ in: [name, { var: 'content' }] });
  return `\`backlinks\` is left out: Obsidian's list covers the whole vault, and OBSIDIAN_READ_PATHS or OBSIDIAN_DENY_PATHS limits what this server can read. To find links from readable notes, search \`content\` for the link text with \`obsidian_search_notes\`: \`mode: "jsonlogic"\` and \`logic\` ${inlineCode(logic)}. Each hit holds that text, as a link or not.`;
}

/** A frontmatter section's value as its own block: a string as escaped text, anything else as fenced JSON. */
function blockValue(v: unknown): string {
  if (v === null) return '(empty)';
  if (typeof v === 'string') return escapeMarkdownInline(v);
  return markdown()
    .codeBlock(JSON.stringify(v, null, 2), 'json')
    .build();
}

/** A frontmatter value in a list item: a string as escaped text, anything else as its JSON in a code span. */
function inlineValue(v: unknown): string {
  if (v === null || v === undefined) return '(empty)';
  if (typeof v === 'string') return escapeMarkdownInline(v);
  return inlineCode(JSON.stringify(v));
}

/**
 * The target of a wikilink body: the text before the first `|` (alias) or `#`
 * (section). A backslash right before the alias pipe escapes it — Obsidian
 * reads `[[Note\|A]]` as `Note` (the only way to alias inside a table cell) —
 * while any other backslash stays: `[[Note\#H]]` and `[[Note\\|A]]` give `Note\`.
 */
function wikilinkTarget(body: string): string {
  const end = body.search(/[|#]/);
  if (end < 0) return body.trim();
  const target = body.slice(0, end);
  return (body[end] === '|' && target.endsWith('\\') ? target.slice(0, -1) : target).trim();
}

/**
 * Markdown link: `[text](url)` or `[text](url "title")`. The URL is either
 * `<bracketed text with spaces>` — the markdown spec's escape hatch for paths
 * containing spaces — or a non-whitespace run whose parentheses come in
 * balanced pairs (`Note(1).md`). The text may not contain `[` or `]`, and a
 * bare URL ends at an unpaired `(`, so an unclosed `[` or `[a](` stops at the
 * next bracket or parenthesis instead of scanning to the end of the note.
 */
const MARKDOWN_LINK = /\[[^[\]]*\]\((<[^<>\n]+>|(?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?\)/g;

/**
 * Extract outgoing link references from note content. Captures Obsidian
 * wikilinks (`[[target]]`, `![[target]]`, with optional `|alias` or
 * `#section`) and markdown links (`[text](target)`). External URIs
 * (any `scheme:` form) are filtered out — only vault-internal references
 * remain. No existence checks; this is the link graph as written.
 *
 * A wikilink's extent is `wikilinkCloser`'s, the rule `obsidian_manage_tags`
 * protects links by; the `!` of an embed sits before the `[[` and changes
 * neither. An opener with no closer is passed over one character at a time,
 * since its second `[` may open a link (`[[[[Note]]` links `[Note`).
 * {@link wikilinkTarget} takes the target out of the body.
 *
 * Fenced code blocks and inline code are blanked before matching so notes
 * documenting markdown syntax don't yield false-positive links.
 */
function parseOutgoingLinks(
  content: string,
): Array<{ target: string; type: 'wikilink' | 'markdown' }> {
  const cleaned = stripMarkdownCode(content);
  const links: Array<{ target: string; type: 'wikilink' | 'markdown' }> = [];

  const linkEnd = wikilinkCloser(cleaned);
  for (let open = cleaned.indexOf('[['); open >= 0; ) {
    const end = linkEnd(open);
    if (end === undefined) {
      open = cleaned.indexOf('[[', open + 1);
      continue;
    }
    const target = wikilinkTarget(cleaned.slice(open + 2, end - 2));
    if (target) links.push({ target, type: 'wikilink' });
    open = cleaned.indexOf('[[', end);
  }

  for (const m of cleaned.matchAll(MARKDOWN_LINK)) {
    let target = m[1]?.trim();
    if (!target) continue;
    if (target.startsWith('<') && target.endsWith('>')) {
      target = target.slice(1, -1).trim();
    }
    if (target && !/^[a-z][a-z0-9+\-.]*:/i.test(target)) {
      links.push({ target, type: 'markdown' });
    }
  }

  return links;
}

/**
 * Return `content` with fenced code blocks and inline code spans replaced by
 * spaces of equal length so downstream regex offsets remain coherent. Inline-
 * code stripping is line-bounded — covers the common `` `[[example]]` `` case
 * but not the rare multi-line backtick spans permitted by CommonMark.
 */
function stripMarkdownCode(content: string): string {
  const lines = content.split('\n');
  const inFence = computeFenceMask(lines);
  return lines
    .map((line, i) =>
      inFence[i]
        ? ' '.repeat(line.length)
        : line.replace(/`[^`\n]+`/g, (s) => ' '.repeat(s.length)),
    )
    .join('\n');
}
