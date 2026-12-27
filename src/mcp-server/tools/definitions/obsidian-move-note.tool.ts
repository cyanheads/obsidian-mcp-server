/**
 * @fileoverview obsidian_move_note — move or rename one file through Obsidian,
 * which rewrites the links to it. The handler settles the destination path and
 * refuses, before anything is moved, the ones that would leave the file
 * damaged or out of reach; `ObsidianService.moveNote` holds the turn of both
 * paths, sends the `MOVE`, and counts the linking notes.
 *
 * `buildMoveNoteTool` is what the entry point registers: the tool is disabled
 * under any path policy, since Obsidian edits every linking file, wherever it
 * is, and no path list can bound what a move changes.
 * @module mcp-server/tools/definitions/obsidian-move-note.tool
 */

import { disabledTool, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import type { ServerConfig } from '@/config/server-config.js';
import {
  asObsidianNames,
  encodeVaultPath,
  getObsidianService,
  type MovedLinks,
  unsentMove,
} from '@/services/obsidian/obsidian-service.js';
import { folderNotice, settledPath, spellFolders } from './_shared/folder-spelling.js';
import { composeNotices } from './_shared/limit.js';
import {
  extensionOf,
  isUnindexedPath,
  pathSegments,
  trimDotsAndSpaces,
} from './_shared/note-path.js';
import { TargetSchema } from './_shared/schemas.js';
import {
  caseVariantError,
  didYouMean,
  findCaseVariants,
  findSimilarPaths,
} from './_shared/suggest-paths.js';

export const obsidianMoveNote = tool('obsidian_move_note', {
  description:
    'Move or rename one file — a note, an attachment, a canvas — and have Obsidian update the links to it. With its setting "Automatically update internal links" on (Settings → Files and links), Obsidian rewrites every link to the file, in notes, frontmatter, and canvases, and the relative links inside it. That setting is off by default and this server cannot read it: ask the user to turn it on before the first move. With it off, a move that affects links opens an "Update links" dialog in Obsidian. The file has moved by then, but its links keep the old name, and later moves and writes to the file wait, until someone answers. Never overwrites: an existing file or folder at the destination fails with `file_exists`. The file keeps its extension. To change only the letter case of a filename, move it to a temporary name first. Moves files only, not folders. Needs Local REST API plugin 4.1.0 or later.',
  annotations: { destructiveHint: true },
  input: z.object({
    target: TargetSchema.describe(
      'The file to move: a note, an attachment, a canvas, or any other file in the vault. A path is matched exactly, letter case included.',
    ),
    destination: z
      .string()
      .min(1)
      .describe(
        'Full vault-relative path the file is to have, with the extension it has now, e.g. "Archive/2026/Plan.md". To keep the filename, give only the folder and end it with `/`, e.g. "Archive/" (`/` alone is the top of the vault). Missing folders are created. No file or folder name in it may start with a dot or contain a colon.',
      ),
  }),
  output: z.object({
    path: z
      .string()
      .describe(
        'Vault-relative path the file has now. Obsidian can change a name it is given: a no-break space becomes a plain one. A folder the vault already has keeps the vault’s own spelling.',
      ),
    previousPath: z.string().describe('Vault-relative path the file had before the move.'),
    linkingNoteCount: z
      .number()
      .describe(
        'Other notes that linked to the file just before the move. Canvases are not counted, though Obsidian updates them too.',
      ),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Present when the file went into a folder the vault spells differently from the destination (names both paths), and when links may still use the old name: Obsidian may be waiting for an answer to its "Update links" dialog, fewer notes link to the file than before, or the check of the links failed. Both can apply at once.',
      ),
  },
  auth: ['tool:obsidian_move_note:write'],
  errors: [
    {
      reason: 'invalid_destination',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The destination does not end in the file’s own extension, has a file or folder name that starts with a dot (Obsidian leaves those out of its index, so no tool could find the file or move it back), has a name with a colon or another name that Obsidian or the disk refuses, such as one that is too long, or goes through an existing file as if it were a folder. Nothing was moved.',
      recovery:
        'Send the full path the file is to have, with the extension it has now, or a folder path that ends in `/` to keep the filename. Use short names that do not start with a dot and hold no colon or other special character.',
    },
    {
      reason: 'file_exists',
      thrownBy: 'service',
      code: JsonRpcErrorCode.Conflict,
      when: 'A file or folder already exists at the destination. Nothing was moved or replaced.',
      recovery:
        'Choose another destination. To put this file in place of the one that is there, read that one with obsidian_get_note, delete it with obsidian_delete_note, and repeat the call.',
    },
    {
      reason: 'case_variant_exists',
      code: JsonRpcErrorCode.Conflict,
      when: 'The destination differs from a file already in the vault only in letter case or accent encoding, and the filesystem (macOS, Windows) treats the two as one. `existingPath` names it: the file being moved, when only the spelling of its own path was to change, or another file. It is omitted when the folder listings do not show exactly one. Nothing was moved.',
      recovery:
        'Spell folders as obsidian_list_notes shows them. To change only the letter case of a filename, move the file to a temporary name, then to the name you want. If `existingPath` is another file, choose another destination.',
    },
    {
      reason: 'note_missing',
      code: JsonRpcErrorCode.NotFound,
      when: 'No file has exactly the target path, letter case included, or a name in the path starts with a dot, which Obsidian does not index. Near matches, such as another letter case, are listed in `suggestions` and never moved in its place.',
      recovery:
        'Verify the path with obsidian_list_notes or use obsidian_search_notes to locate the file. Moves match the path exactly, letter case included; pass a path from `suggestions` as given.',
    },
    {
      reason: 'path_is_directory',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The target path names a folder. Only files can be moved.',
      recovery:
        'Call obsidian_list_notes with this path to list the folder, then move its files one at a time by their full paths.',
    },
    {
      reason: 'path_traversal',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The target path or the destination contains a `.` or `..` segment, which is rejected to prevent vault escape.',
      recovery:
        'Supply a vault-relative path with no `.` or `..` segments, e.g. "Projects/Note.md". Use obsidian_list_notes to browse the vault.',
    },
    {
      reason: 'move_unsupported',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'The Local REST API plugin in this vault is older than 4.1.0, the first version that can move a file. Nothing was moved.',
      recovery:
        'Ask the user to update the Local REST API plugin in Obsidian to 4.1.0 or later, then repeat the call.',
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
      recovery: 'Pass an explicit path target — periodic notes must already exist.',
    },
    {
      reason: 'periodic_disabled',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: "Target was `periodic` but the requested period is not enabled in Obsidian's Periodic Notes plugin settings.",
      recovery:
        "Pass an explicit path target — the requested period is disabled in the operator's Periodic Notes plugin.",
    },
  ],

  async handler(input, ctx) {
    const invalidDestination = (message: string, hint: string, literals: readonly string[] = []) =>
      ctx.fail(
        'invalid_destination',
        message,
        { path: input.destination, recovery: { hint } },
        { literals },
      );

    /** Throws `path_traversal`, ahead of the dot-name check, which a `..` would fail too. */
    if (input.target.type === 'path') encodeVaultPath(input.target.path);
    encodeVaultPath(input.destination);
    if (isUnindexedPath(input.destination)) {
      throw invalidDestination(
        `'${input.destination}' has a name that starts with a dot. Obsidian leaves such files and folders out of its index, so no tool could find the file there or move it back.`,
        'Choose a destination in which no file or folder name starts with a dot. To throw the file away, use obsidian_delete_note.',
      );
    }
    if (input.destination.includes(':')) {
      throw invalidDestination(
        `'${input.destination}' has a name with a colon, which Obsidian does not allow in the name of a file or folder.`,
        'Repeat the call with another character, such as "-", in place of each colon.',
      );
    }

    const svc = getObsidianService();
    const target = await svc.resolveWritableTarget(ctx, input.target);
    const source = pathSegments(target.path).join('/');
    const destination = destinationPath(input.destination, source);

    /**
     * A note without its `.md` is no note, and a file a move turns into one
     * stays out of Obsidian's index until it is next edited: it has no tags,
     * links, or properties, and every JSONLogic search waits 5 s for it. Letter
     * case is free, since Obsidian ignores it in an extension.
     */
    const kept = extensionOf(source);
    const given = extensionOf(destination);
    if (kept?.toLowerCase() !== given?.toLowerCase()) {
      if (kept === undefined) {
        const likely = `${source}.${given}`;
        throw invalidDestination(
          `'${source}' has no extension, and a move keeps the extension a file has, so it cannot become '${destination}'.`,
          `If you meant the file '${likely}', pass that path as the target. To rename a file that has no extension, leave the extension off the destination.`,
          [likely],
        );
      }
      if (given !== undefined) {
        throw invalidDestination(
          `'${destination}' ends in '.${given}', and a move keeps the extension the file has, '.${kept}'.`,
          `End the destination in '.${kept}'. To keep the filename, name only the folder and end it with '/'.`,
        );
      }
      const message = `'${destination}' does not end in the extension the file has, '.${kept}', and a move keeps it.`;
      /** `Plan.md.` and `Plan.md ` carry the extension, with a slip after it. */
      const trimmed = trimDotsAndSpaces(destination);
      if (extensionOf(trimmed)?.toLowerCase() === kept.toLowerCase()) {
        throw invalidDestination(message, `Repeat the call with the destination '${trimmed}'.`, [
          trimmed,
        ]);
      }
      const named = `${destination}.${kept}`;
      const folder = `${destination}/`;
      throw invalidDestination(
        message,
        `To give the file that name, use '${named}'. To move it into a folder of that name, use '${folder}'.`,
        [named, folder],
      );
    }

    const folder = pathSegments(source).slice(0, -1).join('/');
    const spelled =
      folder === pathSegments(destination).slice(0, -1).join('/')
        ? { folder, path: destination }
        : await spellFolders(ctx, svc, destination).catch((err: unknown) => {
            throw ctx.signal.aborted ? err : unsentMove(err, source);
          });
    if ('file' in spelled) {
      throw invalidDestination(
        `'${spelled.file}' is a file, so '${destination}' cannot be a path inside it.`,
        'Choose a destination whose folders are not existing files. Use obsidian_list_notes to browse the vault.',
      );
    }
    if (spelled.path !== destination) {
      if (spelled.path === source) {
        throw ctx.fail(
          'case_variant_exists',
          `'${destination}' is where the file already is: the vault spells that folder '${spelled.folder}', and its filesystem treats the two as one.`,
          {
            path: destination,
            existingPath: source,
            recovery: {
              hint: 'Moving a file does not rename its folder. To change how the folder is spelled, ask the user to rename it in Obsidian.',
            },
          },
          { literals: [source] },
        );
      }
      const { variants } = await findCaseVariants(ctx, svc, destination);
      const others = variants.filter((variant) => variant !== source);
      if (others.length > 0) {
        const { message, data, literals } = caseVariantError(destination, others);
        throw ctx.fail('case_variant_exists', message, data, { literals });
      }
    }

    try {
      const { links, ...moved } = await svc.moveNote(ctx, target, spelled.path);
      const path = await settledPath(ctx, svc, { ...spelled, path: moved.path });
      const notice = composeNotices(
        folderNotice(destination, path, moved.path),
        linksNotice(links, moved.linkingNoteCount),
      );
      if (notice !== undefined) ctx.enrich.notice(notice);
      return { ...moved, path };
    } catch (err) {
      if (!(err instanceof McpError)) throw err;
      if (err.data?.reason === 'note_missing') {
        const suggestions = await findSimilarPaths(ctx, svc, source);
        if (suggestions.length === 0) throw err;
        throw ctx.fail(
          'note_missing',
          didYouMean(err.message, suggestions),
          { path: source, suggestions },
          { cause: err, literals: suggestions },
        );
      }
      /** With `existingPath`, the file in the way is the one being moved, and the service's own hint says how to go on. */
      if (err.data?.reason === 'case_variant_exists' && err.data.existingPath === undefined) {
        const { variants } = await findCaseVariants(ctx, svc, spelled.path);
        const { message, data, literals } = caseVariantError(spelled.path, variants);
        throw ctx.fail('case_variant_exists', message, data, { cause: err, literals });
      }
      throw err;
    }
  },

  format: (result) => [
    {
      type: 'text',
      text: [
        `**Moved ${escapeMarkdownInline(result.previousPath)} → ${escapeMarkdownInline(result.path)}**`,
        `*Notes that linked to it before the move:* ${result.linkingNoteCount}`,
      ].join('\n'),
    },
  ],
});

/** The tool as this deployment registers it: disabled when a path policy is set, with the variables that set it as the reason. */
export function buildMoveNoteTool(
  config: Pick<ServerConfig, 'denyPaths' | 'readOnly' | 'readPaths' | 'writePaths'>,
) {
  const policy = [
    ...(config.readOnly ? ['OBSIDIAN_READ_ONLY=true'] : []),
    ...(config.readPaths ? ['OBSIDIAN_READ_PATHS'] : []),
    ...(config.writePaths ? ['OBSIDIAN_WRITE_PATHS'] : []),
    ...(config.denyPaths ? ['OBSIDIAN_DENY_PATHS'] : []),
  ].join(', ');
  if (policy === '') return obsidianMoveNote;
  return disabledTool(obsidianMoveNote, {
    reason: `Disabled by ${policy}. Obsidian rewrites links in any note of the vault that has one, so a move cannot be held to a path policy.`,
    hint: `Unset ${policy} to enable obsidian_move_note.`,
  });
}

/**
 * The full path `typed` gives the file at `source`: `typed` itself, or, when it
 * ends in a slash, the folder it names plus the file's own name. Names come out
 * as Obsidian will store them, which is how the vault lists them.
 */
function destinationPath(typed: string, source: string): string {
  const names = pathSegments(typed);
  if (/[/\\]$/.test(typed)) names.push(...pathSegments(source).slice(-1));
  return asObsidianNames(names.join('/'));
}

/** What the caller has to know about the links after the move; `undefined` when as many notes link to the file as before. */
function linksNotice(links: MovedLinks, before: number): string | undefined {
  const linked = `${before} ${before === 1 ? 'note' : 'notes'} linked to the file before the move`;
  switch (links.state) {
    case 'updated':
      return;
    case 'pending':
      return `The file has moved, but Obsidian has not finished the request. It may be showing its "Update links" dialog, which opens when "Automatically update internal links" is off (Settings → Files and links). Until someone answers it in Obsidian, links keep the old name (${linked}), and later moves and writes to this file wait. Ask the user to answer the dialog and to turn the setting on.`;
    case 'incomplete':
      return `${linked}, and ${links.noteCount} ${links.noteCount === 1 ? 'does' : 'do'} now, so some links may keep the old name or no longer work. This happens when the dialog that offers to update them is declined, and when the new name holds a character that breaks links, such as "#" or "|". Search for the old name, and for the new one, with obsidian_search_notes to find the links to fix.`;
    case 'unknown':
      return `The file has moved, but the check of its links afterwards failed. ${linked}, and some of those links may keep the old name. Search for the old name with obsidian_search_notes to find them.`;
    default:
      return links satisfies never;
  }
}
