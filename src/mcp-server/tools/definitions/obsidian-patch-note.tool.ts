/**
 * @fileoverview obsidian_patch_note — surgical edit (`append` / `prepend` /
 * `replace`) of a heading, block reference, or frontmatter field, and `rename`
 * and `delete` of a heading or a block. Headings and most blocks go through
 * the Local REST API's PATCH endpoint, in whichever markdown-patch format the
 * installed plugin speaks. The service writes properties, renames, deletes, and
 * the blocks that endpoint would edit wrongly, itself.
 * @module mcp-server/tools/definitions/obsidian-patch-note.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { getObsidianService } from '@/services/obsidian/obsidian-service.js';
import { composeNotices } from './_shared/limit.js';
import {
  ContentTypeSchema,
  PatchOptionsSchema,
  SectionSchema,
  TargetSchema,
} from './_shared/schemas.js';
import { sectionWriteNotice } from './_shared/section-notices.js';

export const obsidianPatchNote = tool('obsidian_patch_note', {
  description:
    'Edit a heading, block reference, or frontmatter field in place — append to, prepend to, or replace the target\'s body — or rename or delete a heading or a block. On Local REST API v5.0 and later, content appended or prepended to a heading is separated from the section’s existing content by a blank line, except a list item appended to a section that ends in a list and has no sub-headings, or prepended to one that opens with a list, which continues that list. Use `obsidian_get_note` with `format: "document-map"` to discover available targets first. Name a heading by its full `Parent::Child` path as the document map lists it, or by a bare leaf name matched at any depth. A leaf shared by several headings is rejected with `ambiguous_section`, unless one of them has no parent heading, in which case the write targets that one; a full path that occurs more than once in the note — or a `createTargetIfMissing` write whose deepest existing ancestor occurs more than once — is rejected with `ambiguous_section` too. An append, prepend, or replace on a heading is rejected with `repeated_link_definition` when a link reference definition that repeats an earlier label sits above where its section ends (for the last section, above its heading), which makes the plugin misplace the headings below it. A block write changes the text `obsidian_get_note` returns for that block ID, less the ID: for an ID on a list item, that item alone, and for an ID on its own line, the whole block above it. Replacement text can end with the ID or leave it out. `rename` gives a heading the text in `content`, keeping its level and everything under it, or gives a block the ID in `content`. Links to the old name or ID, such as `[[Note#Old heading]]`, are not updated. `delete` removes a heading with its whole section, sub-headings included, or a block with its ID. To empty a section and keep its heading, use `replace` with empty `content`. `rename` and `delete` take a heading only by its full path, never a bare nested name, and reject a heading path or a block ID that occurs more than once with `ambiguous_section`. For a frontmatter field, use `obsidian_manage_frontmatter` instead.',
  annotations: { destructiveHint: true },
  input: z.object({
    target: TargetSchema.describe('Where the note lives.'),
    section: SectionSchema.describe('Which heading/block/frontmatter field to edit.'),
    operation: z
      .enum(['append', 'prepend', 'replace', 'rename', 'delete'])
      .describe(
        "How to apply `content` relative to the targeted section. `append` — at the end of the target's body (for headings, before the next sibling/parent heading; for frontmatter array fields, as a new array item). `prepend` — at the start. `replace` — swaps the target's body. `rename` — changes a heading's text or a block's ID to `content`. `delete` — removes the heading and its section, or the block and its ID.",
      ),
    content: z
      .string()
      .optional()
      .describe(
        'Body to insert/replace. Markdown unless `contentType` is `json`. For `rename`, the new heading text on one line (a `## ` in front is dropped, and the level stays) or the new block ID (ASCII letters, digits, and `-`). Required for every operation but `delete`, which takes none. An empty string with `replace` clears the target.',
      ),
    contentType: ContentTypeSchema,
    patchOptions: PatchOptionsSchema.describe(
      'Optional flags: createTargetIfMissing, applyIfContentPreexists, trimTargetWhitespace. No effect on `rename` and `delete`.',
    ),
  }),
  output: z.object({
    path: z.string().describe('Resolved vault-relative path of the note.'),
    section: SectionSchema.describe(
      'Section locator the patch was applied to. For headings this is the resolved locator — a bare leaf name is reported back as its full `Parent::Child` path. After a `rename`, the new locator: use it for later calls. After a `delete`, the locator that is gone.',
    ),
    operation: z
      .enum(['append', 'prepend', 'replace', 'rename', 'delete'])
      .describe('Echoed operation that was applied.'),
    previousSizeInBytes: z.number().describe('Byte size of the note before the patch was applied.'),
    currentSizeInBytes: z
      .number()
      .describe(
        'Byte size of the note after the patch, read from the upstream after the operation completed.',
      ),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Present when the call created a property and the note already had one whose name differs only in letter case (names it), when a write to a block found its ID on the note again, letter case ignored, where a link to the ID goes instead (says how to tell the two apart), or when, after a `delete`, Markdown reads what was above and below the section as one block, such as two lists that are now one, or one end of an Obsidian comment (`%%`) went with the section, so text below it is newly hidden or shown.',
      ),
  },
  auth: ['tool:obsidian_patch_note:write'],
  errors: [
    {
      reason: 'content_required',
      code: JsonRpcErrorCode.ValidationError,
      when: '`operation` is not "delete" and `content` was left out.',
      recovery:
        'Send `content`: the text to write, or for a rename the new heading text or block ID. To clear a section with replace, send an empty string.',
    },
    {
      reason: 'content_unexpected',
      code: JsonRpcErrorCode.ValidationError,
      when: '`operation` is "delete" and `content` is not empty. A delete removes the whole section, so nothing is written in case only that text was meant.',
      recovery:
        'To remove the whole section, repeat the delete without `content`. To remove only that text, use obsidian_replace_in_note with it as the search.',
    },
    {
      reason: 'operation_unsupported',
      code: JsonRpcErrorCode.ValidationError,
      when: '`operation` is "rename" or "delete" and `section.type` is "frontmatter".',
      recovery:
        'Use obsidian_manage_frontmatter with the field as `key` and the same operation: "delete", or "rename" with the new name as `newKey`.',
    },
    {
      reason: 'invalid_name',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: '`operation` is "rename" and `content` could not address the section afterwards: a heading name that is blank, spans lines, reads back differently in Markdown, or gives two headings of the note the same full path; or a block ID with anything but ASCII letters, digits, and `-`, or that another block has, compared without letter case.',
      recovery:
        'Choose another name for `content`: one line of heading text whose full path no other heading of the note has, or an ID of letters, digits, and hyphens that no other block has.',
    },
    {
      reason: 'nested_block',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: '`operation` is "delete" and the block shares its lines with something else: its ID is in a quote, on a heading\'s line, in a later paragraph of a list item, or on an item that starts on its parent\'s line or has more below the ID, such as a sub-list.',
      recovery:
        'Read the note with obsidian_get_note, then remove the lines you mean with obsidian_replace_in_note, matching enough of their text to find them once.',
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
      when: 'The file is not UTF-8 text: a PDF, an image, or another binary file, or text in another encoding, such as a Latin-1 `.md` note. An edit would ruin it, so nothing is written.',
      recovery:
        'Show the file to the user with obsidian_open_in_ui, or, if that fails with `unopenable_path`, ask them to open it outside Obsidian. If it is text in an older encoding, ask for it to be converted to UTF-8 outside Obsidian, then retry.',
    },
    {
      reason: 'not_markdown',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The write targets a frontmatter field with `createTargetIfMissing: true`, on a file that has no YAML block and is not Markdown (`.md`, `.markdown`, `.mdx`, `.qmd`, or `.Rmd`), such as a `.canvas`, `.base`, or `.csv` file. Nothing is written.',
      recovery:
        'Put the property on a Markdown note that links to the file, or change the text of the file itself with obsidian_replace_in_note.',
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
      reason: 'section_target_missing',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The named heading/block/frontmatter field does not exist in the note. For `rename` and `delete`, also when a heading is named by less than its full path (the paths that end in it come back as `candidates`), and when the same call already applied. Use `obsidian_get_note` with `format: "document-map"` to discover available targets.',
      recovery:
        'Call obsidian_get_note with format document-map to discover the available targets.',
    },
    {
      reason: 'ambiguous_section',
      thrownBy: 'service',
      code: JsonRpcErrorCode.Conflict,
      when: 'A bare heading leaf name matches more than one heading in the note, the resolved full heading path occurs more than once, `createTargetIfMissing` tries to create a heading whose deepest existing ancestor occurs more than once, or a `rename` or `delete` names a block ID that occurs more than once, so the write target is undetermined.',
      recovery:
        'Retry with a distinct full Parent::Child heading path from `candidates` on the error data; when every candidate is the same path, rename the repeated headings first.',
    },
    {
      reason: 'content_preexists',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Append or prepend to a heading or block where the supplied content already appears at the target — the patch was rejected to keep retries idempotent (the default). A frontmatter field has no such check: a repeated append adds the content again.',
      recovery:
        'Pass `patchOptions.applyIfContentPreexists: true` to force-apply over preexisting content, or change the content to something not already present.',
    },
    {
      reason: 'heading_outside_section',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'On Local REST API v5.0 and later, the content of a heading write carries a heading at or above the target section’s own level, which would have to sit outside the section.',
      recovery:
        'Append the heading at the parent section or at the end of the note with obsidian_append_to_note, or write it one level below the target section or deeper.',
    },
    {
      reason: 'repeated_link_definition',
      thrownBy: 'service',
      code: JsonRpcErrorCode.Conflict,
      when: 'A link reference definition that repeats a label defined earlier in the note sits above where the target heading’s section ends (for the last section, above its heading); the Local REST API’s markdown parser drops it and misplaces every heading below it, so the write would land outside the section.',
      recovery:
        'Use obsidian_replace_in_note to place the content directly, or to remove or rename the repeated definition at `line`, then retry the section write.',
    },
    {
      reason: 'frontmatter_invalid',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: "The note's YAML block does not parse, or, for a frontmatter field, holds prose or a list instead of properties, or the change would alter how another property reads, such as one that uses this one's anchor. The file was left untouched.",
      recovery:
        'Repair the YAML between the `---` fences with obsidian_replace_in_note (scope "frontmatter") or rewrite the note with obsidian_write_note (overwrite: true), then retry.',
    },
    {
      reason: 'patch_rejected',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The target exists but the content does not fit it — table rows for a block that is not a table, a row with the wrong cell count, a frontmatter value that cannot merge, or content of the wrong shape.',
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
    const { content = '', operation, section } = input;
    const { target, type } = section;
    if (input.content === undefined && operation !== 'delete') {
      throw ctx.fail('content_required', `\`${operation}\` needs \`content\`.`, { operation });
    }

    if (operation === 'rename' || operation === 'delete') {
      if (type === 'frontmatter') {
        throw ctx.fail(
          'operation_unsupported',
          `\`${operation}\` works on a heading or a block, and '${target}' is a frontmatter field.`,
          { operation },
        );
      }
      if (operation === 'delete' && content !== '') {
        throw ctx.fail(
          'content_unexpected',
          '`delete` removes the whole section and takes no `content`. Nothing was written.',
          { operation },
        );
      }
      const pathTarget = await svc.resolveWritableTarget(ctx, input.target);
      const { currentSizeInBytes, cutsComment, joined, previousSizeInBytes, sectionTarget } =
        await svc.changeSection(ctx, pathTarget, { target, type }, { operation, content });
      const notice = composeNotices(
        joined
          ? 'Markdown now reads what was above and below the section as one block: two lists with only a blank line between them are one list, and indented text below a list is part of it. To part them, put a line of text between them with obsidian_replace_in_note.'
          : undefined,
        cutsComment
          ? 'The section held one end of an Obsidian comment (`%%`), so text below it that Obsidian showed is now hidden, or text it hid now shows. Read the note, and use obsidian_replace_in_note to remove the `%%` left over or to put the missing one back.'
          : undefined,
      );
      if (notice !== undefined) ctx.enrich.notice(notice);
      return {
        path: pathTarget.path,
        section: { type, target: sectionTarget },
        operation,
        previousSizeInBytes,
        currentSizeInBytes,
      };
    }

    const pathTarget = await svc.resolveWritableTarget(ctx, input.target);
    const { sectionTarget, linkedElsewhere, otherSpellings, ...sizes } = await svc.writeSection(
      ctx,
      pathTarget,
      content,
      {
        operation,
        targetType: type,
        target,
        createTargetIfMissing: input.patchOptions?.createTargetIfMissing,
        applyIfContentPreexists: input.patchOptions?.applyIfContentPreexists,
        trimTargetWhitespace: input.patchOptions?.trimTargetWhitespace,
        contentType: input.contentType,
      },
    );
    const notice = sectionWriteNotice(target, { linkedElsewhere, otherSpellings });
    if (notice !== undefined) ctx.enrich.notice(notice);
    return {
      path: pathTarget.path,
      section: { ...section, target: sectionTarget },
      operation,
      ...sizes,
    };
  },

  format: (result) => [
    {
      type: 'text',
      text: [
        `**Patched ${escapeMarkdownInline(result.path)}**`,
        `*Operation:* ${result.operation}`,
        `*Section:* ${result.section.type} → ${escapeMarkdownInline(result.section.target)}`,
        `*Size:* ${result.previousSizeInBytes} → ${result.currentSizeInBytes} bytes`,
      ].join('\n'),
    },
  ],
});
