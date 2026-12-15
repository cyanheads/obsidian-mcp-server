/**
 * @fileoverview obsidian_patch_note — surgical edit (`append` / `prepend` /
 * `replace`) of a heading, block reference, or frontmatter field, through the
 * Local REST API's PATCH endpoint in whichever markdown-patch format the
 * installed plugin speaks.
 * @module mcp-server/tools/definitions/obsidian-patch-note.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { getObsidianService } from '@/services/obsidian/obsidian-service.js';
import {
  ContentTypeSchema,
  PatchOptionsSchema,
  SectionSchema,
  TargetSchema,
} from './_shared/schemas.js';

export const obsidianPatchNote = tool('obsidian_patch_note', {
  description:
    'Edit a heading, block reference, or frontmatter field in place — append to, prepend to, or replace the target\'s body. On Local REST API v5.0 and later, content appended or prepended to a heading is separated from the section’s existing content by a blank line, except a list item appended to a section that ends in a list and has no sub-headings, or prepended to one that opens with a list, which continues that list. Use `obsidian_get_note` with `format: "document-map"` to discover available targets first. Name a heading by its full `Parent::Child` path as the document map lists it, or by a bare leaf name matched at any depth. A leaf shared by several headings is rejected with `ambiguous_section`, unless one of them has no parent heading, in which case the write targets that one; a full path that occurs more than once in the note — or a `createTargetIfMissing` write whose deepest existing ancestor occurs more than once — is rejected with `ambiguous_section` too. A heading write is rejected with `repeated_link_definition` when a link reference definition that repeats an earlier label sits above where its section ends (for the last section, above its heading), which makes the plugin misplace the headings below it.',
  annotations: { destructiveHint: true },
  input: z.object({
    target: TargetSchema.describe('Where the note lives.'),
    section: SectionSchema.describe('Which heading/block/frontmatter field to edit.'),
    operation: z
      .enum(['append', 'prepend', 'replace'])
      .describe(
        "How to apply `content` relative to the targeted section. `append` — at the end of the target's body (for headings, before the next sibling/parent heading; for frontmatter array fields, as a new array item). `prepend` — at the start. `replace` — swaps the target's body.",
      ),
    content: z
      .string()
      .describe('Body to insert/replace. Markdown unless `contentType` is `json`.'),
    contentType: ContentTypeSchema,
    patchOptions: PatchOptionsSchema.describe(
      'Optional flags: createTargetIfMissing, applyIfContentPreexists, trimTargetWhitespace.',
    ),
  }),
  output: z.object({
    path: z.string().describe('Resolved vault-relative path of the note.'),
    section: SectionSchema.describe(
      'Section locator the patch was applied to. For headings this is the resolved locator — a bare leaf name is reported back as its full `Parent::Child` path.',
    ),
    operation: z
      .enum(['append', 'prepend', 'replace'])
      .describe('Echoed operation that was applied.'),
    previousSizeInBytes: z.number().describe('Byte size of the note before the patch was applied.'),
    currentSizeInBytes: z
      .number()
      .describe(
        'Byte size of the note after the patch, read from the upstream after the operation completed.',
      ),
  }),
  auth: ['tool:obsidian_patch_note:write'],
  errors: [
    {
      reason: 'path_forbidden',
      thrownBy: 'service',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The target path is outside OBSIDIAN_WRITE_PATHS or inside OBSIDIAN_DENY_PATHS, or OBSIDIAN_READ_ONLY=true denies all writes.',
      recovery:
        'Use a path inside the configured write scope. The error data echoes the active scope; a `denied_path` denial carries none, since the operator withholds that path.',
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
      when: 'The named heading/block/frontmatter field does not exist in the note. Use `obsidian_get_note` with `format: "document-map"` to discover available targets.',
      recovery:
        'Call obsidian_get_note with format document-map to discover the available targets.',
    },
    {
      reason: 'ambiguous_section',
      thrownBy: 'service',
      code: JsonRpcErrorCode.Conflict,
      when: 'A bare heading leaf name matches more than one heading in the note, the resolved full heading path occurs more than once, or `createTargetIfMissing` tries to create a heading whose deepest existing ancestor occurs more than once, so the write target is undetermined.',
      recovery:
        'Retry with a distinct full Parent::Child heading path from `candidates` on the error data; when every candidate is the same path, rename the repeated headings first.',
    },
    {
      reason: 'content_preexists',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The supplied content already appears at the target — the patch was rejected to keep retries idempotent (the default).',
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
      when: "The note's existing YAML frontmatter could not be parsed by the Local REST API, so the patch was refused and the file was left untouched.",
      recovery:
        'Repair the YAML between the `---` fences with obsidian_replace_in_note (scope "frontmatter") or rewrite the note with obsidian_write_note (overwrite: true), then retry.',
    },
    {
      reason: 'patch_rejected',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The target exists but the plugin refused the content for it — table rows for a block that is not a table, a row with the wrong cell count, a frontmatter value that cannot merge, or content of the wrong shape.',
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
     * pre-PATCH size probe and the PATCH itself act on the same concrete file.
     */
    const pathTarget = await svc.resolveWritableTarget(ctx, input.target);
    const { path } = pathTarget;

    const previousSizeInBytes = await svc.getSize(ctx, pathTarget);
    const resolvedTarget = await svc.patchNote(ctx, pathTarget, input.content, {
      operation: input.operation,
      targetType: input.section.type,
      target: input.section.target,
      createTargetIfMissing: input.patchOptions?.createTargetIfMissing,
      applyIfContentPreexists: input.patchOptions?.applyIfContentPreexists,
      trimTargetWhitespace: input.patchOptions?.trimTargetWhitespace,
      contentType: input.contentType,
    });
    const currentSizeInBytes = await svc.getSize(ctx, pathTarget);

    return {
      path,
      section: { ...input.section, target: resolvedTarget },
      operation: input.operation,
      previousSizeInBytes,
      currentSizeInBytes,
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
