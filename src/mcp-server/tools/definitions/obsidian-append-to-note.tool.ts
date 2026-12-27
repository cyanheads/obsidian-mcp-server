/**
 * @fileoverview obsidian_append_to_note — append content to the end of a note,
 * or to the end of a heading/block/frontmatter section via PATCH-with-append.
 * Whole-file appends are silently upserts (POST creates the file when the path
 * does not exist), so the response surface flags `created` and `previousSize`
 * for agent self-correction.
 * @module mcp-server/tools/definitions/obsidian-append-to-note.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { asObsidianNames, getObsidianService } from '@/services/obsidian/obsidian-service.js';
import { isUnindexedPath } from './_shared/note-path.js';
import { ContentTypeSchema, SectionSchema, TargetSchema } from './_shared/schemas.js';
import { sectionWriteNotice } from './_shared/section-notices.js';
import { caseVariantError, withCaseVariantNamed } from './_shared/suggest-paths.js';
import { creationPath, fileSpelling, settledCreation } from './_shared/whole-file-write.js';

export const obsidianAppendToNote = tool('obsidian_append_to_note', {
  description:
    'Append content to a note. **Without `section`: appends to the end of the file, or creates the file if it does not exist (your content becomes the full file).** When an existing file does not end in a line break, one is inserted before your content. On a case-insensitive filesystem, a path that differs from an existing note only in letter case or accent encoding, in a folder name or the file name, fails with `case_variant_exists` (`existingPath` names the note when the folder listings show exactly one match). A new file whose name has no extension is not a note to Obsidian, and `notice` then gives the `.md` path. With `section`: appends to the end of that heading/block/frontmatter (on Local REST API v5.0 and later, content appended to a heading is separated from the section’s existing content by a blank line, except a list item appended to a section that ends in a list and has no sub-headings, which continues that list) — use `obsidian_get_note` with `format: "document-map"` to discover available targets. Name a heading by its full `Parent::Child` path as the document map lists it, or by a bare leaf name matched at any depth. A leaf shared by several headings is rejected with `ambiguous_section`, unless one of them has no parent heading, in which case the write targets that one; a full path that occurs more than once in the note — or a `createTargetIfMissing` append whose deepest existing ancestor occurs more than once — is rejected with `ambiguous_section` too. A heading append is rejected with `repeated_link_definition` when a link reference definition that repeats an earlier label sits above where its section ends (for the last section, above its heading), which makes the plugin misplace the headings below it. For block-reference targets, content is concatenated adjacent to the block line without inserting a separator — include a leading newline in `content` if you want one. Set `createTargetIfMissing` to bring the target section into existence rather than failing when it does not exist.',
  annotations: { destructiveHint: true },
  input: z.object({
    target: TargetSchema.describe('Where the note lives.'),
    content: z.string().describe('Body to append. Markdown unless `contentType` is `json`.'),
    section: SectionSchema.optional().describe(
      'Optional sub-document target. When set, content is appended to that section instead of the file.',
    ),
    contentType: ContentTypeSchema,
    createTargetIfMissing: z
      .boolean()
      .default(false)
      .describe(
        'When `section` is provided, create the section if it does not already exist (otherwise the call fails when the section is missing).',
      ),
  }),
  output: z.object({
    path: z
      .string()
      .describe(
        'Resolved vault-relative path of the note. A new file is named as Obsidian names it: a no-break space in the path sent comes back as a plain one, accents composed, and a folder the vault already has under its own spelling.',
      ),
    sectionTargeted: z
      .boolean()
      .describe(
        'True when the append targeted a heading, block, or frontmatter section; false for whole-file appends.',
      ),
    sectionTarget: z
      .string()
      .optional()
      .describe(
        'Section locator the append was applied to. Present when `section` was supplied. For headings this is the resolved locator — a bare leaf name is reported back as its full `Parent::Child` path.',
      ),
    created: z
      .boolean()
      .describe(
        'True when the whole-file append created a new file. Always false for section appends, which require the file to exist. Exact among calls to this server; best-effort only against a writer outside it, which can create the file between the existence check and the write.',
      ),
    previousSizeInBytes: z
      .number()
      .describe('Byte size of the note before the append. Zero when `created` is true.'),
    currentSizeInBytes: z
      .number()
      .describe(
        'Byte size of the note after the append, read from the upstream after the operation completed. Compare against `previousSizeInBytes` and your own content length to detect unexpected upstream behavior (e.g. auto-newline injection, concurrent writers).',
      ),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Present when the call created a file whose name does not end in a file extension, which Obsidian does not treat as a note (names the `.md` path to use for a note, and says so when a note is already there), and when it created one in a folder the vault spells differently from the path sent (names both paths). Both can apply at once. Also present when a section append created a frontmatter field and the note already had one whose name differs only in letter case (names it), and when an append to a block found its ID on the note again, letter case ignored, where a link to the ID goes instead (says how to tell the two apart).',
      ),
  },
  auth: ['tool:obsidian_append_to_note:write'],
  errors: [
    {
      reason: 'case_variant_exists',
      code: JsonRpcErrorCode.Conflict,
      when: 'Whole-file append to a path that differs from an existing note only in letter case or accent encoding, in a folder name or the file name, on a case-insensitive filesystem (macOS, Windows) where both name one file, or only in a no-break space where the note has a plain one. Nothing was written. `existingPath` names that note when the folder listings show exactly one match; it is omitted when several match, and when a file is at the path but no listing shows it under a matching name, such as one added a moment ago.',
      recovery:
        'Retry with the path in `existingPath` on the error data, which names the same file. Without `existingPath`, list the folder with obsidian_list_notes and use the spelling it shows, or choose another path.',
    },
    {
      reason: 'conflict',
      thrownBy: 'service',
      code: JsonRpcErrorCode.Conflict,
      when: 'Append to a frontmatter field, or to a block this server edits itself, such as a nested list item, or whole-file append to a file that Obsidian does not index or that opens with a byte-order mark: another program kept changing it, or an attempt at the write failed without saying whether it applied and the file has changed since. The message says which.',
      recovery:
        'Read the note with obsidian_get_note to see what it holds, then repeat the call only if the content is not in it.',
    },
    {
      reason: 'reserved_name',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Whole-file append would create a file, and a folder in its path, or the file itself, is named exactly `block`, `heading`, or `frontmatter`. The Local REST API reads such a name as the start of a section address and cannot create a file there. Nothing was written. A file that is already there can be written to.',
      recovery:
        'To create a `.md`, `.canvas`, or `.base` file there, call obsidian_open_in_ui with `failIfMissing: false`, which creates it empty and opens it, then repeat this call. For any other file, choose a path without that name.',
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
      when: 'The file is not UTF-8 text: a PDF, an image, or another binary file, or text in another encoding, such as a Latin-1 `.md` note. An append would ruin it, so nothing is written.',
      recovery:
        'Show the file to the user with obsidian_open_in_ui, or, if that fails with `unopenable_path`, ask them to open it outside Obsidian. If it is text in an older encoding, ask for it to be converted to UTF-8 outside Obsidian, then retry.',
    },
    {
      reason: 'not_markdown',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: '`section` names a frontmatter field with `createTargetIfMissing: true`, on a file that has no YAML block and is not Markdown (`.md`, `.markdown`, `.mdx`, `.qmd`, or `.Rmd`), such as a `.canvas`, `.base`, or `.csv` file. Nothing is written.',
      recovery:
        'Put the property on a Markdown note that links to the file, or change the text of the file itself with obsidian_replace_in_note.',
    },
    {
      reason: 'note_missing',
      thrownBy: 'service',
      code: JsonRpcErrorCode.NotFound,
      when: 'Section append targets a path that does not resolve to an existing note (section appends require the file to exist).',
      recovery:
        'Verify the path with obsidian_list_notes, or omit `section` to fall back to whole-file append (which creates the note if missing).',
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
      recovery:
        'Call obsidian_get_note with format document-map to discover available targets, or pass createTargetIfMissing: true to bring it into existence.',
    },
    {
      reason: 'ambiguous_section',
      thrownBy: 'service',
      code: JsonRpcErrorCode.Conflict,
      when: 'A bare heading leaf name matches more than one heading in the note, the resolved full heading path occurs more than once, or `createTargetIfMissing` tries to create a heading whose deepest existing ancestor occurs more than once, so the append target is undetermined.',
      recovery:
        'Retry with a distinct full Parent::Child heading path from `candidates` on the error data; when every candidate is the same path, rename the repeated headings first.',
    },
    {
      reason: 'content_preexists',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Append to a heading or block where the supplied content already appears at the target — rejected to keep retries idempotent (the default for the section path). A frontmatter field has no such check: a repeated append adds the content again.',
      recovery:
        'Change the content to something not already present at the target, or use obsidian_patch_note with `patchOptions.applyIfContentPreexists: true` if a duplicate is intended.',
    },
    {
      reason: 'heading_outside_section',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'On Local REST API v5.0 and later, content appended to a heading carries a heading at or above that section’s own level, which would have to sit outside the section.',
      recovery:
        'Append the heading at the parent section or at the end of the note (no `section`), or write it one level below the target section or deeper.',
    },
    {
      reason: 'repeated_link_definition',
      thrownBy: 'service',
      code: JsonRpcErrorCode.Conflict,
      when: 'A link reference definition that repeats a label defined earlier in the note sits above where the target heading’s section ends (for the last section, above its heading); the Local REST API’s markdown parser drops it and misplaces every heading below it, so the append would land outside the section.',
      recovery:
        'Use obsidian_replace_in_note to place the content directly, or to remove or rename the repeated definition at `line`, then retry the section append.',
    },
    {
      reason: 'frontmatter_invalid',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Section append to a note whose YAML block does not parse, or, for a frontmatter section, holds prose or a list instead of properties, or to a property whose change would alter how another one reads, such as one that uses its anchor. The file was left untouched.',
      recovery:
        'Repair the YAML between the `---` fences with obsidian_replace_in_note (scope "frontmatter") or rewrite the note with obsidian_write_note (overwrite: true), then retry.',
    },
    {
      reason: 'patch_rejected',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The section exists but the plugin refused the content for it — table rows for a block that is not a table, a row with the wrong cell count, a frontmatter value that cannot merge, or content of the wrong shape.',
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
     * presence probe and the write itself act on the same concrete file —
     * avoids re-resolving `active` / `periodic` targets across calls.
     */
    const pathTarget = await svc.resolveWritableTarget(ctx, input.target);
    const { path } = pathTarget;

    if (input.section) {
      const { type: targetType, target } = input.section;
      const { linkedElsewhere, otherSpellings, ...written } = await svc.writeSection(
        ctx,
        pathTarget,
        input.content,
        {
          operation: 'append',
          targetType,
          target,
          createTargetIfMissing: input.createTargetIfMissing,
          contentType: input.contentType,
        },
      );
      const notice = sectionWriteNotice(target, { linkedElsewhere, otherSpellings });
      if (notice !== undefined) ctx.enrich.notice(notice);
      return { path, sectionTargeted: true, created: false, ...written };
    }

    const target = { ...pathTarget, path: asObsidianNames(path) };
    const unindexed = isUnindexedPath(target.path);
    const { result: newFile, ...sizes } = await svc.measureWrite(ctx, target, async (before) => {
      if (before !== null) {
        const { exact, variants } = await fileSpelling(ctx, svc, path, target);
        if (!exact) {
          const { message, data, literals } = caseVariantError(path, variants);
          throw ctx.fail('case_variant_exists', message, data, { literals });
        }
      }
      const created = before === null ? await creationPath(ctx, svc, target.path) : undefined;
      const file = created ? { ...target, path: created.path } : target;
      await withCaseVariantNamed(ctx, svc, file.path, () =>
        svc.appendToNote(ctx, file, input.content, input.contentType, { before, unindexed }),
      );
      return created;
    });
    const settled = newFile && (await settledCreation(ctx, svc, target.path, newFile));
    if (settled?.notice !== undefined) ctx.enrich.notice(settled.notice);
    return {
      path: settled?.path ?? target.path,
      sectionTargeted: false,
      created: newFile !== undefined,
      previousSizeInBytes: sizes.previousSizeInBytes ?? 0,
      currentSizeInBytes: sizes.currentSizeInBytes,
    };
  },

  format: (result) => {
    const action = result.created ? 'Created' : 'Appended to';
    const lines = [`**${action} ${escapeMarkdownInline(result.path)}**`];
    if (result.created) {
      lines.push(
        '*Note:* this file did not exist before — your content is now the entire file. If you expected to add to existing content, double-check the path.',
      );
    }
    lines.push(`*Size:* ${result.previousSizeInBytes} → ${result.currentSizeInBytes} bytes`);
    lines.push(`*Created:* ${result.created}`);
    lines.push(
      `*Section targeted:* ${result.sectionTargeted}${result.sectionTarget ? ` → ${escapeMarkdownInline(result.sectionTarget)}` : ''}`,
    );
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
