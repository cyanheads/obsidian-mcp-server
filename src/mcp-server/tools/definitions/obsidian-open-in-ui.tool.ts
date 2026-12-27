/**
 * @fileoverview obsidian_open_in_ui — open a file in the Obsidian app UI.
 * Defaults to `failIfMissing: true` because Obsidian silently creates files on
 * open otherwise; opt out for an "open or create" flow.
 *
 * The existence probe runs on both paths. It is what lets `createdIfMissing`
 * report what actually happened, and it is the point where an open that would
 * create a file is gated as a write — so opening a note that already exists
 * keeps working under `OBSIDIAN_READ_ONLY`, while the create-capable branch is
 * refused there and outside `OBSIDIAN_WRITE_PATHS`.
 *
 * Obsidian can open or create another file than the one the path names
 * (`_shared/open-path.ts`). The file it would create is worked out first, so
 * that path is the one looked up, gated, sent, and reported, and a path it
 * cannot open is refused before anything is sent. `_shared/open-new-file.ts`
 * creates it.
 * @module mcp-server/tools/definitions/obsidian-open-in-ui.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { getObsidianService } from '@/services/obsidian/obsidian-service.js';
import { folderNotice } from './_shared/folder-spelling.js';
import { composeNotices } from './_shared/limit.js';
import { inlineCode } from './_shared/markdown.js';
import { isUnindexedPath, pathSegments } from './_shared/note-path.js';
import { openNewFile } from './_shared/open-new-file.js';
import {
  createdPathFor,
  explicitLink,
  linkedPaths,
  type PlaceLink,
  placeLinkIn,
  whyUnopenable,
} from './_shared/open-path.js';
import { requireNote } from './_shared/require-note.js';
import {
  type CaseFallback,
  discloseCaseSubstitution,
  withCaseFallback,
} from './_shared/suggest-paths.js';
import { creationPath } from './_shared/whole-file-write.js';

export const obsidianOpenInUi = tool('obsidian_open_in_ui', {
  description:
    'Open a file in the Obsidian app UI. By default fails when the path does not exist; the `failIfMissing` flag controls the open-or-create behavior. Opening an existing file needs read access; opening a missing one creates it, so that case needs write access to the path. A path with no exact match opens the one file that matches it when letter case and accent encoding are ignored, folder names included, and reports the path as sent in `requestedPath`. A path can end in a link to a heading or block of the file, as in `Plan.md#Goals` or `Plan.md#^block-id`: the file opens at that place if it has it, and is never created from such a path. Obsidian cannot open a file whose own name, or the name of a folder it is in, holds a `#` or starts with a dot, or a file without an extension.',
  annotations: { openWorldHint: true, destructiveHint: false, idempotentHint: true },
  input: z.object({
    path: z
      .string()
      .min(1)
      .describe(
        'Vault-relative path of the file to open, with `#` and a heading or `#^` and a block ID after it to open it there. Keep the extension before the `#`: `Projects/Plan.md#Goals`.',
      ),
    failIfMissing: z
      .boolean()
      .default(true)
      .describe(
        'When true (default), fails if the file does not exist. When false, a missing file is created empty and opened — which requires write access to the path and is rejected in read-only mode. Only `.md`, `.canvas`, and `.base` files are created, so any other missing path stands for that path plus `.md`: `Ideas/v1.2` opens `Ideas/v1.2.md`, or creates it. A folder the vault already has keeps the vault’s own spelling.',
      ),
    newLeaf: z
      .boolean()
      .default(false)
      .describe('Open in a new leaf (split pane) instead of the active one.'),
  }),
  output: z.object({
    path: z
      .string()
      .describe('Vault-relative path of the file that was opened, without a heading or block.'),
    opened: z
      .boolean()
      .describe(
        'True when Obsidian took the request to open the file. False when this call created the file and could not open it, as `notice` then says.',
      ),
    createdIfMissing: z
      .boolean()
      .describe(
        'True when the file did not exist before the call and this call created it. When `notice` says that the check for the new file failed, the create was asked for and not seen.',
      ),
  }),
  enrichment: {
    requestedPath: z
      .string()
      .optional()
      .describe(
        'The `path` as sent. Present only when the output `path` is another one: the file a heading or block link points into, the single match when letter case and accent encoding are ignored, or the file kept or created under that name — write and delete tools need the output `path`.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Names both paths, and says how they relate, when the file opened or created has another path than the one requested. Also present when a new file could not be checked or could not be opened.',
      ),
  },
  auth: ['tool:obsidian_open_in_ui:write'],
  errors: [
    {
      reason: 'path_forbidden',
      thrownBy: 'service',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The path is outside OBSIDIAN_READ_PATHS or inside OBSIDIAN_DENY_PATHS, or — when the file does not exist and `failIfMissing: false` would have Obsidian create it — outside OBSIDIAN_WRITE_PATHS or blocked by OBSIDIAN_READ_ONLY=true.',
      recovery:
        'Open a path inside the configured scope; `op` on the error data names whether read or write access was the one denied. The error data echoes the active scope; a `denied_path` denial carries none, since the operator withholds that path.',
    },
    {
      reason: 'note_missing',
      code: JsonRpcErrorCode.NotFound,
      when: '`failIfMissing: true` (default) and the path does not exist in the vault, or, with either value, the path links to a heading or block of a file that does not exist; `path` on the error data is then the file. Pass `failIfMissing: false`, and the path of the file alone, to create it on open.',
      recovery:
        'Verify the path with obsidian_list_notes or obsidian_search_notes first — a typo would otherwise materialize as an empty file. If creation is intended, retry with failIfMissing: false and the path of the file, without a heading or block.',
    },
    {
      reason: 'ambiguous_path',
      thrownBy: 'service',
      code: JsonRpcErrorCode.Conflict,
      when: 'The path has no exact match and several files match it when letter case and accent encoding are ignored, in one folder or in folders whose names differ only that way (case-sensitive filesystems only).',
      recovery: 'Retry with one of the exact paths listed in `matches` on the error data.',
    },
    {
      reason: 'unopenable_path',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Obsidian would open or create a different file for this path: the name of the file or of a folder holds a `#`, which Obsidian reads as the start of a link to a heading, or, with `failIfMissing: false`, it has a name that starts with a dot, which Obsidian does not index, or it is an existing file without an extension. Nothing was sent. With `failIfMissing: true`, a path Obsidian does not list, any dot-name included, fails with `note_missing` instead.',
      recovery:
        'Read the file with obsidian_get_note and `format: "content"`, or create it with obsidian_write_note. To open it in Obsidian, it needs a path without `#`, no name that starts with a dot, and an extension.',
    },
    {
      reason: 'not_created',
      code: JsonRpcErrorCode.Conflict,
      when: '`failIfMissing: false` and the path does not exist, but no file was created there: Obsidian opened a file of the same name in another folder, put the new note in its default location for new notes, or refused a character in the name, or the disk already has a file there that Obsidian lists under another name. The message says which.',
      recovery:
        'Create the file at this path with obsidian_write_note, then open it. If the path has no folder, look first for an empty note of that name in the folder where Obsidian creates new notes: this call may have left one there.',
    },
    {
      reason: 'reserved_name',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: '`failIfMissing: false`, the path does not exist, OBSIDIAN_READ_PATHS or OBSIDIAN_DENY_PATHS is set, and a folder in the path is named exactly `block`, `heading`, or `frontmatter`. The Local REST API reads such a name as the start of a section address and cannot create a file there. Nothing was created. A file that is already there opens.',
      recovery:
        'Choose a path without that name, or ask the user to create the file in Obsidian: once it is there, it can be read, written, and opened.',
    },
    {
      reason: 'path_is_directory',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The supplied path names a folder rather than a file.',
      recovery:
        'Call obsidian_list_notes with this path to list the folder, then open one of the files it returns.',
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
    /** The file Obsidian creates for this path, and so the one a missing path stands for. */
    const createdPath = createdPathFor(input.path);

    /** The file at `path`, or the one match for it `withCaseFallback` finds; the `note_missing` error when there is neither. */
    const lookUp = async (path: string): Promise<CaseFallback<void> | McpError> => {
      try {
        return await withCaseFallback(ctx, svc, { type: 'path', path }, (target) =>
          requireNote(ctx, svc, target),
        );
      } catch (err) {
        // Match on `data.reason` rather than the JSON-RPC code so the handler text
        // doesn't trip `error-contract-prefer-fail` on a comparison literal.
        if (err instanceof McpError && err.data?.reason === 'note_missing') return err;
        throw err;
      }
    };

    /** Fails `unopenable_path` when Obsidian would take `path` for another file. `link` is what a missing path with a `#` may have meant. */
    const refuseUnopenable = (path: string, link?: string): void => {
      const why = whyUnopenable(path);
      if (why === undefined) return;
      const hint =
        link &&
        `${asLinkHint(link)} To create a file of this name, use obsidian_write_note; Obsidian cannot open it.`;
      throw ctx.fail(
        'unopenable_path',
        `Obsidian cannot open '${path}': ${why}.`,
        { path, ...(hint ? { recovery: { hint } } : {}) },
        { literals: link ? [link] : [] },
      );
    };

    const openExisting = async (path: string, place?: string) => {
      refuseUnopenable(path);
      await svc.openInUi(ctx, path, { newLeaf: input.newLeaf, ...(place ? { place } : {}) });
      return { path, opened: true, createdIfMissing: false };
    };

    /** Open the file `link` points into, at that place. A missing one is never created. */
    const openPlace = async (link: PlaceLink) => {
      const [file, ...others] = linkedPaths(link);
      const first = await lookUp(file);
      let found = first;
      for (const other of others) if (found instanceof McpError) found = await lookUp(other);
      if (found instanceof McpError) {
        const suggestions = suggestionsOf(first as McpError);
        throw ctx.fail(
          'note_missing',
          `Cannot open '${input.path}' — it links to a place in '${file}', which does not exist.`,
          {
            path: file,
            ...(suggestions.length > 0 ? { suggestions } : {}),
            recovery: {
              hint: `${didYouMeanHint(suggestions)}Verify the path with obsidian_list_notes or obsidian_search_notes — or, if creation is intended, call again with the path '${file}' and failIfMissing: false.`,
            },
          },
          { cause: first, literals: [input.path, file, ...suggestions] },
        );
      }
      const result = await openExisting(found.resolvedPath ?? file, link.place);
      const real = inlineCode(result.path);
      ctx.enrich({ requestedPath: input.path });
      ctx.enrich.notice(
        `${inlineCode(input.path)} links to a place in ${real}, which was opened. Obsidian goes to ${inlineCode(link.place)} when the file has it, and does not say whether it did. Pass ${real} to other tools.`,
      );
      return result;
    };

    /** Create the missing file `input.path` stands for, or open the one that is there under that name. */
    const openOrCreate = async () => {
      const asked = pathSegments(input.path).join('/');
      const newFile = await creationPath(ctx, svc, createdPath);
      if (newFile.path !== asked) {
        const kept = await lookUp(createdPath);
        const own =
          kept instanceof McpError && newFile.path !== createdPath
            ? await lookUp(newFile.path)
            : kept;
        if (!(own instanceof McpError)) {
          const result = await openExisting(own.resolvedPath ?? newFile.path);
          const real = inlineCode(result.path);
          ctx.enrich({ requestedPath: input.path });
          ctx.enrich.notice(
            `${inlineCode(input.path)} is not in the vault; opened ${real}, the file Obsidian keeps under that name. Write and delete tools match paths exactly — pass them ${real}.`,
          );
          return result;
        }
      }
      refuseUnopenable(createdPath, explicitLink(input.path));

      const file = await openNewFile(ctx, svc, newFile, { newLeaf: input.newLeaf });
      if (file.state === 'elsewhere') {
        throw ctx.fail(
          'not_created',
          `No file appeared at '${newFile.path}'. Obsidian looks a name up across the whole vault, so it may have opened a file of that name in another folder. It also creates a path without a folder in its default location for new notes, and refuses some characters, such as a colon.`,
          { path: newFile.path },
          { literals: [newFile.path] },
        );
      }
      if (file.state === 'taken') {
        throw ctx.fail(
          'not_created',
          `The disk already has a file that '${newFile.path}' reaches, and Obsidian does not list it under that name, so nothing was created or opened.`,
          {
            path: newFile.path,
            recovery: {
              hint: 'List the folder with obsidian_list_notes and open the file under the name it shows. If it shows none, the file may be a moment old: repeat the call.',
            },
          },
          { literals: [newFile.path] },
        );
      }

      const real = inlineCode(file.path);
      const notice = composeNotices(
        createdPath === asked
          ? undefined
          : `${inlineCode(input.path)} was created as ${real}, the name Obsidian gives a new file: it keeps only the extensions \`.md\`, \`.canvas\`, and \`.base\`, in lower case, adds \`.md\` to any other name, and normalizes spaces and accents. Pass ${real} to other tools.`,
        folderNotice(createdPath, file.path, 'sentTo' in file ? file.sentTo : undefined),
        file.state === 'unchecked'
          ? `Obsidian was asked to create and open ${real}, but the check for the new file failed, so \`createdIfMissing\` is what was asked for, not what was seen. Look for the file with obsidian_list_notes before relying on it.`
          : file.state === 'unopened'
            ? `Created ${real}, an empty file, but did not open it: the request to Obsidian failed, or Obsidian had not indexed the new file in time. Repeat the call to open it.`
            : undefined,
      );
      if (file.path !== asked) ctx.enrich({ requestedPath: input.path });
      if (notice !== undefined) ctx.enrich.notice(notice);
      return {
        path: file.path,
        opened: file.state !== 'unopened',
        createdIfMissing: file.state !== 'opened' || file.created,
      };
    };

    const open = async () => {
      const link = placeLinkIn(input.path);
      // Only the file is gated, so a file named like the whole link is looked for where it could be read.
      if (link && !svc.policy.isReadable(input.path)) return await openPlace(link);

      const sent = await lookUp(input.path);
      if (!(sent instanceof McpError)) {
        const result = await openExisting(sent.resolvedPath ?? input.path);
        discloseCaseSubstitution(ctx, sent, 'opened');
        return result;
      }
      const suggestions = suggestionsOf(sent);
      if (link && !suggestions.some((near) => near.includes('#'))) return await openPlace(link);
      if (!input.failIfMissing) return await openOrCreate();

      const why = whyUnopenable(createdPath);
      const meant = explicitLink(input.path);
      // Lead with verification so a typo doesn't get materialized as an empty
      // file by following the recovery hint blindly. Creation stays as the
      // explicit opt-in second path, offered only where it can work.
      const next =
        why === undefined
          ? 'Verify the path with obsidian_list_notes or obsidian_search_notes — or, if creation is intended, retry with failIfMissing: false.'
          : input.path.includes('#')
            ? `Obsidian cannot open this path: ${why}. ${meant ? `${asLinkHint(meant)} ` : ''}To create a file of this name, use obsidian_write_note.`
            : `Obsidian cannot open this path: ${why}. Read the file with obsidian_get_note and \`format: "content"\`, or create it with obsidian_write_note.`;
      throw ctx.fail(
        'note_missing',
        isUnindexedPath(input.path)
          ? `Cannot open '${input.path}' — Obsidian does not index names that start with a dot.`
          : `Cannot open '${input.path}' — file does not exist.`,
        {
          path: input.path,
          ...(suggestions.length > 0 ? { suggestions } : {}),
          recovery: { hint: `${didYouMeanHint(suggestions)}${next}` },
        },
        { cause: sent, literals: meant ? [...suggestions, meant] : suggestions },
      );
    };

    /**
     * An open that may create the file is a write based on the probe, so it
     * holds the turn of the file it would create across both. One that never
     * creates takes none.
     */
    return await (input.failIfMissing
      ? open()
      : svc.withTurn(ctx, [input.path, createdPath], open));
  },

  format: (result) => [
    {
      type: 'text',
      text: [
        result.opened
          ? `**Opened ${escapeMarkdownInline(result.path)}**`
          : `**Created ${escapeMarkdownInline(result.path)}, not opened**`,
        `*Opened:* ${result.opened}`,
        `*Created if missing:* ${result.createdIfMissing}`,
      ].join('\n'),
    },
  ],
});

/** The near files a `note_missing` error of `withCaseFallback` names. */
const suggestionsOf = (missing: McpError): string[] =>
  (missing.data?.suggestions as string[] | undefined) ?? [];

/** The start of a hint that asks after `suggestions`; empty when there are none. */
const didYouMeanHint = (suggestions: readonly string[]): string =>
  suggestions.length > 0 ? `Did you mean: ${suggestions.map((s) => `"${s}"`).join(', ')}? ` : '';

const asLinkHint = (link: string): string =>
  `To open a note at a heading or block, put its extension before the \`#\`: '${link}'.`;
