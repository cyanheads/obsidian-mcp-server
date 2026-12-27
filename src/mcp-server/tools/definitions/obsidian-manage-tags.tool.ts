/**
 * @fileoverview obsidian_manage_tags — add/remove/list tags across both
 * frontmatter (`tags:` array) and inline (`#tag`) syntax. The service layer
 * reconciles both representations; inline detection follows Obsidian's own
 * reading — it skips code (fenced, indented, inline), HTML blocks and
 * comments, math, wikilinks, images, a link's destination or label, and a
 * `#` glued to the text before it rather than to whitespace, line start, or
 * markup.
 * @module mcp-server/tools/definitions/obsidian-manage-tags.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { assertTakesMarkdown } from '@/services/obsidian/file-text.js';
import {
  propertiesIn,
  readFrontmatter,
  tagsProperty,
} from '@/services/obsidian/frontmatter-editor.js';
import {
  findInvalidTags,
  listTagsFromContent,
  reconcileTags,
  type TagOperation,
  type TagReconcileResult,
} from '@/services/obsidian/frontmatter-ops.js';
import { BYTE_ORDER_MARK_BYTES, getObsidianService } from '@/services/obsidian/obsidian-service.js';
import type { NoteJson } from '@/services/obsidian/types.js';
import { codeSpellings, unreadableFrontmatterNotice } from './_shared/frontmatter-notices.js';
import { composeNotices } from './_shared/limit.js';
import { inlineCode } from './_shared/markdown.js';
import { TargetSchema } from './_shared/schemas.js';

const LocationSchema = z
  .enum(['frontmatter', 'inline', 'both'])
  .default('frontmatter')
  .describe(
    'Where to apply the change. Defaults to `frontmatter` (the canonical Obsidian tag location, leaves the body untouched). `inline` mutates the note body — `add` appends `#tag` at end-of-file. `both` is opt-in reconciliation of frontmatter and inline tag locations.',
  );

export const obsidianManageTags = tool('obsidian_manage_tags', {
  description:
    "Add, remove, or list a note's tags. Defaults to the frontmatter `tags:` array — set `location` to `inline` or `both` to mutate the note body. `add` ensures the tag is present in the requested location(s); `remove` strips it; `both` reconciles across both representations. Inline `#tag` detection skips what Obsidian indexes no tag in: code (fenced, indented, and inline), wikilinks (`[[...]]` — so a heading anchor, block anchor, or wikilink alias is never read as a tag or rewritten by a removal), images, a markdown link's destination or label (its text is read), HTML blocks and comments (`<!-- … -->`), and math (`$…$`, `$$…$$`). An inline tag starts at line start, after whitespace, after another tag (`#a#b` is two tags), or right after markup such as `**`, `_…_`, `==`, `[`, a table cell's `|`, `<br>`, or a `\\`-escape (`**#x**` is a tag; `(#x`, `a *#x`, and `\\#x` are not); a `#` inside a `%% … %%` comment still counts. Inline-location additions append the new tag at end-of-file. `list` ignores the input `tags` array.",
  annotations: { destructiveHint: true },
  input: z.object({
    target: TargetSchema.describe('Where the note lives.'),
    operation: z
      .enum(['add', 'remove', 'list'])
      .describe('`add` and `remove` mutate the note; `list` reads the current tag set.'),
    tags: z
      .array(z.string().min(1))
      .optional()
      .describe(
        'Tags to add or remove. Omit the leading `#`. Required for add/remove. Matched exactly, letter case included: `Draft` is not `draft`. When the note has a tag only in another letter case, `notice` names it.',
      ),
    location: LocationSchema,
  }),
  output: z.object({
    result: z
      .discriminatedUnion('operation', [
        z
          .object({
            operation: z.literal('list').describe('Echoed operation.'),
            path: z.string().describe('Resolved vault-relative path.'),
            tags: z
              .object({
                frontmatter: z
                  .array(z.string())
                  .describe(
                    'Tags from the frontmatter property Obsidian takes them from: the first one named `tags` in any letter case.',
                  ),
                inline: z.array(z.string()).describe('Tags found in inline `#tag` syntax.'),
                all: z
                  .array(z.string())
                  .describe('Deduplicated union of frontmatter and inline tags.'),
              })
              .describe('Tags split by location plus the deduplicated union.'),
          })
          .describe('Result for `list`.'),
        z
          .object({
            operation: z.literal('add').describe('Echoed operation.'),
            path: z.string().describe('Resolved vault-relative path.'),
            applied: z.array(z.string()).describe('Tags actually changed by this call.'),
            skipped: z
              .array(z.string())
              .describe('Tags already present at the targeted location(s).'),
            tags: z.array(z.string()).describe('All tags on the note after the change.'),
            previousSizeInBytes: z.number().describe('Byte size of the note before the add.'),
            currentSizeInBytes: z
              .number()
              .describe(
                'Byte size of the note after the add. Equals `previousSizeInBytes` when no tags were applied.',
              ),
          })
          .describe('Result for `add`.'),
        z
          .object({
            operation: z.literal('remove').describe('Echoed operation.'),
            path: z.string().describe('Resolved vault-relative path.'),
            applied: z.array(z.string()).describe('Tags actually changed by this call.'),
            skipped: z.array(z.string()).describe('Tags absent from the targeted location(s).'),
            tags: z.array(z.string()).describe('All tags on the note after the change.'),
            previousSizeInBytes: z.number().describe('Byte size of the note before the remove.'),
            currentSizeInBytes: z
              .number()
              .describe(
                'Byte size of the note after the remove. Equals `previousSizeInBytes` when no tags were applied.',
              ),
          })
          .describe('Result for `remove`.'),
      ])
      .describe('Operation-discriminated result payload.'),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Present when the note had a tag to add or remove only in another letter case (names each such spelling and how to remove it), or when the YAML block at the top of the note does not parse, so the properties and tags in it are missing from the result. Both can apply at once.',
      ),
  },
  auth: ['tool:obsidian_manage_tags:write'],
  errors: [
    {
      reason: 'path_forbidden',
      thrownBy: 'service',
      code: JsonRpcErrorCode.Forbidden,
      when: '`list` requires the path to be readable; `add`/`remove` require it to be inside OBSIDIAN_WRITE_PATHS, with OBSIDIAN_READ_ONLY=false. A path inside OBSIDIAN_DENY_PATHS is neither.',
      recovery:
        'Use a path inside the configured scope. The error data echoes the active scope; a `denied_path` denial carries none, since the operator withholds that path.',
    },
    {
      reason: 'tags_required',
      code: JsonRpcErrorCode.ValidationError,
      when: '`operation` is "add" or "remove" but `tags` was empty or omitted.',
      recovery: 'Pass a non-empty `tags` array (without `#`), e.g. `["draft", "wip"]`.',
    },
    {
      reason: 'invalid_tag',
      code: JsonRpcErrorCode.ValidationError,
      when: '`operation` is "add" and one or more entries in `tags` are not valid Obsidian tags (empty after stripping leading `#`, all ASCII digits such as `2024`, or containing whitespace, `#`, commas, or other disallowed punctuation). Nothing is written.',
      recovery:
        'Use non-empty tag names with at least one non-digit character and no whitespace or punctuation other than `-`, `_`, and `/` (for example, `2024-notes` or `project/sub`), then retry.',
    },
    {
      reason: 'frontmatter_invalid',
      code: JsonRpcErrorCode.ValidationError,
      when: '`location` reaches the frontmatter and the note\'s existing block does not parse as a mapping of properties, its tags property holds an object, or the tag change would alter how another property reads, such as one that uses the tags property\'s anchor. Nothing is written — the note keeps its original bytes, and under `location: "both"` the inline half is skipped too rather than applied on its own.',
      recovery:
        'Use `location: "inline"` to change the tags in the body alone. Or edit the text between the `---` lines with obsidian_replace_in_note (scope "frontmatter") until it is valid YAML whose `tags` is a plain list that no other property refers to, then retry.',
    },
    {
      reason: 'conflict',
      thrownBy: 'service',
      code: JsonRpcErrorCode.Conflict,
      when: '`operation` is "add" or "remove". Another program kept changing the note while the edit was being applied, so nothing was written; or an attempt at the write failed without saying whether it applied, and the note has changed since. The message says which.',
      recovery:
        'Read the note with obsidian_get_note to see what it holds, then repeat the call only if the change is not in it.',
    },
    {
      reason: 'not_text',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The file is not UTF-8 text: a PDF, an image, or another binary file. `add` and `remove` also refuse text in another encoding, such as a Latin-1 `.md` note, which `list` still reads. An edit would ruin it, so nothing is written.',
      recovery:
        'Show the file to the user with obsidian_open_in_ui, or, if that fails with `unopenable_path`, ask them to open it outside Obsidian. If it is text in an older encoding, ask for it to be converted to UTF-8 outside Obsidian, then retry.',
    },
    {
      reason: 'not_markdown',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: '`add` would put a tag in a file that has no YAML block and is not Markdown (`.md`, `.markdown`, `.mdx`, `.qmd`, or `.Rmd`), such as a `.canvas`, `.base`, or `.csv` file, at any `location`. Nothing is written.',
      recovery:
        'Tag a Markdown note that links to the file instead. If the text belongs in the file itself, add it with obsidian_replace_in_note.',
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
    const { target } = input;

    if (input.operation === 'list') {
      const note = await svc.getTextNote(ctx, target);
      const split = listTagsFromContent(note.content, note.frontmatter);
      const all = Array.from(new Set([...split.frontmatter, ...split.inline]));
      const notice = unreadableFrontmatterNotice(note);
      if (notice !== undefined) ctx.enrich.notice(notice);
      return {
        result: {
          operation: 'list' as const,
          path: note.path,
          tags: { frontmatter: split.frontmatter, inline: split.inline, all },
        },
      };
    }

    const { tags, operation } = input;
    if (!tags || tags.length === 0) {
      throw ctx.fail(
        'tags_required',
        '`tags` is required and must be non-empty for add/remove operations.',
        { operation: input.operation },
      );
    }

    if (operation === 'add') {
      const invalidTags = findInvalidTags(tags);
      if (invalidTags.length > 0) {
        throw ctx.fail('invalid_tag', invalidTagMessage(invalidTags), { invalidTags });
      }
    }

    // Gate write scope before reading, and pin the note every later request names.
    const pathTarget = await svc.resolveWritableTarget(ctx, target);
    return await svc.withTurn(ctx, [pathTarget.path], async () => {
      const { byteOrderMark, edit, note, previousSizeInBytes, written } = await svc.editNote(
        ctx,
        pathTarget,
        (text) => {
          const reconciled = reconcileTags(text, tags, operation, input.location);
          if (reconciled.ok) {
            if (reconciled.applied.length === 0) return { ...reconciled, content: text };
            if (operation === 'add') assertTakesMarkdown(pathTarget.path, text);
            return reconciled;
          }
          if (reconciled.reason === 'invalid_tag') {
            throw ctx.fail('invalid_tag', invalidTagMessage(reconciled.invalidTags), {
              invalidTags: reconciled.invalidTags,
            });
          }
          throw ctx.fail(
            'frontmatter_invalid',
            `Cannot ${operation} tags in ${pathTarget.path}: its frontmatter block is not safely editable — ${reconciled.problem}`,
            { path: pathTarget.path },
          );
        },
      );
      // Obsidian's own reading of the tags, taken again unless the first read still holds.
      const after = written || !note ? await svc.getNoteJson(ctx, pathTarget) : note;
      const notice = composeNotices(
        spellingNotice(operation, edit.otherSpellings, edit.content),
        unreadableFrontmatterNotice(after),
      );
      if (notice !== undefined) ctx.enrich.notice(notice);
      const takenFromBody =
        operation === 'remove' && input.location !== 'frontmatter' ? edit.applied : [];
      return {
        result: {
          operation,
          path: after.path,
          applied: edit.applied,
          skipped: edit.skipped,
          tags: tagsOn(edit.content, after, edit.applied, takenFromBody),
          previousSizeInBytes,
          // Delivered bytes — not after.stat.size (see ObsidianService.tryGetSize) — and the mark they leave out.
          currentSizeInBytes: written
            ? Buffer.byteLength(after.content, 'utf8') + (byteOrderMark ? BYTE_ORDER_MARK_BYTES : 0)
            : previousSizeInBytes,
        },
      };
    });
  },

  format: ({ result }) => {
    if (result.operation === 'list') {
      const lines = [
        `**Tags (operation: ${result.operation}) in ${escapeMarkdownInline(result.path)}**`,
        `*Frontmatter (${result.tags.frontmatter.length}):* ${formatTags(result.tags.frontmatter)}`,
        `*Inline (${result.tags.inline.length}):* ${formatTags(result.tags.inline)}`,
        `*All (${result.tags.all.length}):* ${formatTags(result.tags.all)}`,
      ];
      return [{ type: 'text', text: lines.join('\n') }];
    }
    const lines = [
      `**${result.operation === 'add' ? 'Added tags to' : 'Removed tags from'} ${escapeMarkdownInline(result.path)}** (operation: ${result.operation})`,
      `*Size:* ${result.previousSizeInBytes} → ${result.currentSizeInBytes} bytes`,
      `*Applied (${result.applied.length}):* ${formatTags(result.applied)}`,
      `*Skipped (${result.skipped.length}):* ${formatTags(result.skipped)}`,
      `*All tags now (${result.tags.length}):* ${formatTags(result.tags)}`,
    ];
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

function formatTags(tags: string[]): string {
  if (tags.length === 0) return '_(none)_';
  return tags.map((t) => inlineCode(`#${t}`)).join(' ');
}

function invalidTagMessage(invalidTags: readonly string[]): string {
  return `Cannot add invalid tag${invalidTags.length === 1 ? '' : 's'}: ${invalidTags.map((t) => JSON.stringify(t)).join(', ')}.`;
}

/**
 * Every tag on a note whose text is `text`: Obsidian's reading in `note`,
 * corrected where it is known to be wrong. Right after a write, note JSON can
 * still answer with the properties and tags of the text before it, and the
 * plugin lists the frontmatter tags of an exact `tags` list only, even when
 * Obsidian takes them from a `Tags` above it.
 *
 * So a tag the text doesn't hold is left out when the answer's own frontmatter
 * still has it or this call took it `takenFromBody`, and the text's frontmatter
 * tags and the `applied` ones it holds are put in. Every other difference is
 * Obsidian's to decide: it counts the string `tags: a` but no word of
 * `tags: a, b`, and it reads some inline tags that `listTagsFromContent` doesn't.
 */
function tagsOn(
  text: string,
  note: NoteJson,
  applied: readonly string[],
  takenFromBody: readonly string[],
): string[] {
  const properties = propertiesIn(text);
  const { frontmatter, inline } = listTagsFromContent(text, properties);
  const held = new Set([...frontmatter, ...inline]);
  const outdated = new Set([
    ...takenFromBody,
    ...listTagsFromContent('', note.frontmatter).frontmatter,
    ...listTagsFromContent('', { tags: note.frontmatter.tags }).frontmatter,
  ]);
  const value = properties[tagsProperty(Object.keys(properties)) ?? 'tags'];
  const uncounted = typeof value === 'string' && /[\s,]/.test(value.trim());
  return [
    ...new Set([
      ...note.tags.filter((tag) => held.has(tag) || !outdated.has(tag)),
      ...(uncounted ? [] : frontmatter),
      ...applied.filter((tag) => held.has(tag)),
    ]),
  ];
}

/**
 * Notice for the tags the note had only in another letter case; `undefined`
 * when there are none. The location it names reaches every spelling: the body
 * alone when the block at the top of `text` can't be edited, since a call that
 * reaches such a block fails.
 */
function spellingNotice(
  operation: TagOperation,
  others: TagReconcileResult['otherSpellings'],
  text: string,
): string | undefined {
  if (others.length === 0) return;
  const location = `\`location: "${'problem' in readFrontmatter(text) ? 'inline' : 'both'}"\``;
  if (operation === 'add') {
    const added = others.map(
      ({ spellings, tag }) => `Added ${inlineCode(tag)} beside ${codeSpellings(spellings)}.`,
    );
    return `${added.join(' ')} Obsidian treats such tags as one, but \`obsidian_list_tags\` counts each spelling apart. If one tag was meant, remove the spelling you don't want with \`operation: "remove"\` and ${location}.`;
  }
  const missed = others.map(
    ({ spellings, tag }) =>
      `No ${inlineCode(tag)} tag was found, but the note has ${codeSpellings(spellings)}.`,
  );
  return `${missed.join(' ')} Tags match exactly, so to remove one, send it as it is spelled on the note, with ${location}.`;
}
