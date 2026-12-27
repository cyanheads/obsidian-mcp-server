/**
 * @fileoverview obsidian_write_note — create or overwrite a note (whole file)
 * or replace the body of a single section in place. Idempotent.
 * @module mcp-server/tools/definitions/obsidian-write-note.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { asObsidianNames, getObsidianService } from '@/services/obsidian/obsidian-service.js';
import { scanHeadings } from '@/services/obsidian/section-extractor.js';
import { isUnindexedPath } from './_shared/note-path.js';
import { ContentTypeSchema, SectionSchema, TargetSchema } from './_shared/schemas.js';
import { sectionWriteNotice } from './_shared/section-notices.js';
import { caseVariantError, withCaseVariantNamed } from './_shared/suggest-paths.js';
import { creationPath, fileSpelling, settledCreation } from './_shared/whole-file-write.js';

export const obsidianWriteNote = tool('obsidian_write_note', {
  description:
    'Create or overwrite a note. With `section`, replaces just that heading/block/frontmatter section in place — use `obsidian_get_note` with `format: "document-map"` to discover available targets. Name a heading by its full `Parent::Child` path as the document map lists it, or by a bare leaf name matched at any depth. A leaf shared by several headings is rejected with `ambiguous_section`, unless one of them has no parent heading, in which case the write targets that one; a full path that occurs more than once in the note is rejected with `ambiguous_section` too. A heading section is rejected with `repeated_link_definition` when a link reference definition that repeats an earlier label sits above where it ends (for the last section, above its heading), which makes the plugin misplace the headings below it. Whole-file writes fail with `file_exists` against an existing note unless `overwrite: true`, and with `case_variant_exists`, `overwrite: true` included, when the path differs from an existing note only in letter case or accent encoding, in a folder name or the file name, on a case-insensitive filesystem (`existingPath` names the note when the folder listings show exactly one match). A new file whose name has no extension is not a note to Obsidian, and `notice` then gives the `.md` path — for in-place edits, prefer `obsidian_patch_note` (sections), `obsidian_append_to_note` (append), or `obsidian_replace_in_note` (find-and-replace). For heading sections, `content` is the new body; the heading line is preserved automatically.',
  annotations: { idempotentHint: true, destructiveHint: true },
  input: z.object({
    target: TargetSchema.describe('Where the note lives.'),
    content: z
      .string()
      .describe(
        'Body to write. For heading sections, the new section body — do not repeat the heading line (it stays in place). Markdown unless `contentType` is `json`.',
      ),
    section: SectionSchema.optional().describe(
      'Optional sub-document target. When set, only this section is replaced; rest of the note is untouched.',
    ),
    contentType: ContentTypeSchema,
    overwrite: z
      .boolean()
      .default(false)
      .describe(
        'Whole-file mode only (ignored when `section` is set). When `false` (default), the call fails with `file_exists` if the target note already exists — read it first and use `obsidian_patch_note` / `obsidian_append_to_note` / `obsidian_replace_in_note` for in-place edits, or retry with `overwrite: true` for a deliberate full replacement.',
      ),
  }),
  output: z.object({
    path: z
      .string()
      .describe(
        'Resolved vault-relative path of the note that was written. A new file is named as Obsidian names it: a no-break space in the path sent comes back as a plain one, accents composed, and a folder the vault already has under its own spelling.',
      ),
    sectionTargeted: z
      .boolean()
      .describe('True when only a section was replaced; false for full-file writes.'),
    sectionTarget: z
      .string()
      .optional()
      .describe(
        'Section locator the replacement was applied to. Present when `section` was supplied. For headings this is the resolved locator — a bare leaf name is reported back as its full `Parent::Child` path.',
      ),
    created: z
      .boolean()
      .describe(
        'True when the write created a new file. False when it replaced an existing one or targeted a section.',
      ),
    previousSizeInBytes: z
      .number()
      .describe(
        'Byte size of the note before the write. Zero when `created` is true. On overwrites this is the destructive blast radius.',
      ),
    currentSizeInBytes: z
      .number()
      .describe(
        'Byte size of the note after the write, read from the upstream after the operation completed. Compare against `previousSizeInBytes` and your own content length to detect unexpected upstream behavior.',
      ),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Present when the call created a file whose name does not end in a file extension, which Obsidian does not treat as a note (names the `.md` path to use for a note, and says so when a note is already there), and when it created one in a folder the vault spells differently from the path sent (names both paths). Both can apply at once. Also present when a write to a block found its ID on the note again, letter case ignored, where a link to the ID goes instead (says how to tell the two apart).',
      ),
  },
  auth: ['tool:obsidian_write_note:write'],
  errors: [
    {
      reason: 'file_exists',
      code: JsonRpcErrorCode.Conflict,
      when: 'Whole-file write was attempted against an existing note and `overwrite` was not set to `true`.',
      recovery: 'Retry with overwrite true or use obsidian_patch_note for in-place edits.',
    },
    {
      reason: 'case_variant_exists',
      code: JsonRpcErrorCode.Conflict,
      when: 'Whole-file write, with or without `overwrite`, to a path that differs from an existing note only in letter case or accent encoding, in a folder name or the file name, on a case-insensitive filesystem (macOS, Windows) where both name one file, or only in a no-break space where the note has a plain one. Nothing was written. `existingPath` names that note when the folder listings show exactly one match; it is omitted when several match, and when a file is at the path but no listing shows it under a matching name, such as one added a moment ago.',
      recovery:
        'Retry with the path in `existingPath` on the error data, which names the same file. Without `existingPath`, list the folder with obsidian_list_notes and use the spelling it shows, or choose another path.',
    },
    {
      reason: 'conflict',
      thrownBy: 'service',
      code: JsonRpcErrorCode.Conflict,
      when: 'A first attempt at a create failed without saying whether it applied, and the path now holds different content. Or `section` named a frontmatter field, or a block this server edits itself, such as a nested list item, and another program kept changing the note, or left it changed after an attempt that did not say whether it applied. The message says which.',
      recovery:
        'Read the note with obsidian_get_note to see what it holds, then repeat the call only if the change is not in it.',
    },
    {
      reason: 'reserved_name',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Whole-file write would create a file, and a folder in its path, or the file itself, is named exactly `block`, `heading`, or `frontmatter`. The Local REST API reads such a name as the start of a section address and cannot create a file there. Nothing was written. A file that is already there can be written to.',
      recovery:
        'To create a `.md`, `.canvas`, or `.base` file there, call obsidian_open_in_ui with `failIfMissing: false`, which creates it empty and opens it, then repeat this call with `overwrite: true`. For any other file, choose a path without that name.',
    },
    {
      reason: 'json_invalid',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: '`contentType` is "json" and `content` is not one valid JSON value, such as a string without its quotes. Nothing was written.',
      recovery:
        'Send one JSON value: a string with its quotes (`"\\"draft\\""`, not `"draft"`), or a number, boolean, array, or object as it is. To write plain text, leave out `contentType`.',
    },
    {
      reason: 'path_forbidden',
      thrownBy: 'service',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The target path is outside OBSIDIAN_WRITE_PATHS or inside OBSIDIAN_DENY_PATHS, or OBSIDIAN_READ_ONLY=true denies all writes.',
      recovery:
        'Use a path inside the configured write scope. The error data echoes the active scope; a `denied_path` denial carries none, since the operator withholds that path.',
    },
    {
      reason: 'not_text',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: '`section` was provided and the file is not UTF-8 text: a PDF, an image, or another binary file, or text in another encoding, such as a Latin-1 `.md` note. A section write would ruin it, so nothing is written. A whole-file write takes any file.',
      recovery:
        'Show the file to the user with obsidian_open_in_ui, or, if that fails with `unopenable_path`, ask them to open it outside Obsidian. If it is text in an older encoding, ask for it to be converted to UTF-8 outside Obsidian, then retry.',
    },
    {
      reason: 'note_missing',
      thrownBy: 'service',
      code: JsonRpcErrorCode.NotFound,
      when: 'Section replace targets a path that does not resolve to an existing note (section replaces require the file to exist).',
      recovery:
        'Verify the path with obsidian_list_notes, or omit `section` to fall back to whole-file write (which creates the note when it is absent).',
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
      reason: 'section_target_missing',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: '`section` was provided but the named heading/block/frontmatter field does not exist in the note.',
      recovery: 'Call obsidian_get_note with format document-map to discover available targets.',
    },
    {
      reason: 'ambiguous_section',
      thrownBy: 'service',
      code: JsonRpcErrorCode.Conflict,
      when: 'A bare heading leaf name matches more than one heading in the note, or the resolved full heading path occurs more than once, so the replacement target is undetermined.',
      recovery:
        'Retry with a distinct full Parent::Child heading path from `candidates` on the error data; when every candidate is the same path, rename the repeated headings first.',
    },
    {
      reason: 'heading_outside_section',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'On Local REST API v5.0 and later, the new body of a heading section carries a heading at or above that section’s own level, which would have to sit outside the section.',
      recovery:
        'Append the heading at the parent section or at the end of the note with obsidian_append_to_note, or write it one level below the target section or deeper.',
    },
    {
      reason: 'repeated_link_definition',
      thrownBy: 'service',
      code: JsonRpcErrorCode.Conflict,
      when: 'A link reference definition that repeats a label defined earlier in the note sits above where the target heading’s section ends (for the last section, above its heading); the Local REST API’s markdown parser drops it and misplaces every heading below it, so the replacement would land outside the section.',
      recovery:
        'Use obsidian_replace_in_note to place the new body directly, or to remove or rename the repeated definition at `line`, then retry the section write.',
    },
    {
      reason: 'frontmatter_invalid',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Section replace on a note whose YAML block does not parse, or, for a frontmatter section, holds prose or a list instead of properties, or on a property whose change would alter how another one reads, such as one that uses its anchor. The file was left untouched.',
      recovery:
        'Repair the YAML between the `---` fences with obsidian_replace_in_note (scope "frontmatter") or rewrite the note with obsidian_write_note (overwrite: true), then retry.',
    },
    {
      reason: 'patch_rejected',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The section exists but the plugin refused the new content for it — table rows for a block that is not a table, a row with the wrong cell count, or content of the wrong shape.',
      recovery:
        'Read the target with obsidian_get_note format section, then send content that fits it — rows matching the table columns, or a value of the field’s own type.',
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

    /**
     * Resolve once and pin the rest of the flow to a path target so the
     * presence probe and the write act on the same concrete file — avoids
     * re-resolving `active` / `periodic` targets across calls.
     */
    const pathTarget = await svc.resolveWritableTarget(ctx, input.target);
    const { path } = pathTarget;

    if (input.section) {
      const { type: targetType, target } = input.section;
      const body =
        input.section.type === 'heading'
          ? stripLeadingHeading(input.content, input.section.target)
          : input.content;
      const { linkedElsewhere, otherSpellings, ...written } = await svc.writeSection(
        ctx,
        pathTarget,
        body,
        {
          operation: 'replace',
          targetType,
          target,
          contentType: input.contentType,
          applyIfContentPreexists: true,
        },
      );
      const notice = sectionWriteNotice(target, { linkedElsewhere, otherSpellings });
      if (notice !== undefined) ctx.enrich.notice(notice);
      return { path, sectionTargeted: true, created: false, ...written };
    }

    const target = { ...pathTarget, path: asObsidianNames(path) };

    /**
     * Refuse a file already at the path, unless it is the one the caller
     * spelled and means to overwrite. A file no listing shows may be another
     * spelling of a note, so `overwrite` does not reach it either.
     */
    const refuseExisting = async (): Promise<void> => {
      const { exact, variants } = await fileSpelling(ctx, svc, path, target);
      if (variants.length > 0 || (input.overwrite && !exact)) {
        const { message, data, literals } = caseVariantError(path, variants);
        throw ctx.fail('case_variant_exists', message, data, { literals });
      }
      if (input.overwrite) return;
      throw ctx.fail('file_exists', `Note '${path}' already exists.`, {
        path,
        recovery: {
          hint: 'To modify in place, use obsidian_patch_note (surgical section edits), obsidian_append_to_note (append content), or obsidian_replace_in_note (search-and-replace). To replace the entire file, retry with overwrite: true.',
        },
      });
    };

    const written = await svc.withTurn(ctx, [target.path], async () => {
      const previousSizeInBytes = await svc.tryGetSize(ctx, target);
      const created = previousSizeInBytes === null;
      if (!created) await refuseExisting();
      const newFile = created ? await creationPath(ctx, svc, target.path) : undefined;
      const file = newFile ? { ...target, path: newFile.path } : target;

      try {
        await withCaseVariantNamed(ctx, svc, file.path, () =>
          svc.writeNote(ctx, file, input.content, input.contentType, {
            create: !input.overwrite,
            unindexed: !created && isUnindexedPath(target.path),
          }),
        );
      } catch (err) {
        // A file another program created after the check above, refused by the plugin.
        if (err instanceof McpError && err.data?.reason === 'file_exists') await refuseExisting();
        throw err;
      }
      const result = {
        path: file.path,
        sectionTargeted: false,
        created,
        previousSizeInBytes: previousSizeInBytes ?? 0,
        currentSizeInBytes: await svc.getSize(ctx, file),
      };
      return { newFile, result };
    });

    if (!written.newFile) return written.result;
    const { notice, path: createdPath } = await settledCreation(
      ctx,
      svc,
      target.path,
      written.newFile,
    );
    if (notice !== undefined) ctx.enrich.notice(notice);
    return { ...written.result, path: createdPath };
  },

  format: (result) => [
    {
      type: 'text',
      text: [
        `**${result.created ? 'Created' : 'Wrote'} ${escapeMarkdownInline(result.path)}**`,
        `*Size:* ${result.previousSizeInBytes} → ${result.currentSizeInBytes} bytes`,
        `*Section targeted:* ${result.sectionTargeted}${result.sectionTarget ? ` → ${escapeMarkdownInline(result.sectionTarget)}` : ''}`,
        `*Created:* ${result.created}`,
      ].join('\n'),
    },
  ],
});

/**
 * If `content` opens with a heading whose text — read by the same scan the
 * section reads use — matches the leaf of `headingTarget` (delimited by `::`),
 * drop that heading (both lines of a setext heading) plus a single blank line.
 * Upstream PATCH-replace operates on the section *body*, so a caller-supplied
 * heading line would otherwise be embedded as a duplicate.
 */
function stripLeadingHeading(content: string, headingTarget: string): string {
  const leaf = headingTarget.split('::').pop()?.trim();
  if (!leaf) return content;
  const [first] = scanHeadings(content);
  if (first?.start !== 0 || first.text !== leaf) return content;
  const lines = content.slice(first.end).split('\n');
  if (lines[0]?.trim() === '') lines.shift();
  return lines.join('\n');
}
