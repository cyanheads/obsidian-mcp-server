/**
 * @fileoverview What a whole-file write does around the write itself, shared by
 * `obsidian_write_note` and `obsidian_append_to_note`: where a new file goes,
 * the check that a file already there is the one the caller named, and the
 * notices about a new file.
 * @module mcp-server/tools/definitions/_shared/whole-file-write
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { ObsidianService } from '@/services/obsidian/obsidian-service.js';
import type { PathTarget } from '@/services/obsidian/types.js';
import { folderNotice, type NewPath, settledPath, spellFolders } from './folder-spelling.js';
import { composeNotices } from './limit.js';
import { inlineCode } from './markdown.js';
import { extensionOf, isUnindexedPath, notePathFor, pathSegments } from './note-path.js';
import { type CaseVariants, findCaseVariants } from './suggest-paths.js';

/**
 * Where a file about to be created at `path` goes: `path` with its folders as
 * the vault spells them (`spellFolders`). `path` itself when they agree, when
 * the index leaves the file out anyway, and when the lookup fails, since a
 * create does not depend on it.
 */
export async function creationPath(
  ctx: Context,
  svc: ObsidianService,
  path: string,
): Promise<NewPath> {
  if (isUnindexedPath(path)) return { path };
  const asked = pathSegments(path).join('/');
  try {
    const spelled = await spellFolders(ctx, svc, asked, { bestEffort: true });
    if ('file' in spelled) return { path };
    return spelled.path === asked ? { ...spelled, path } : spelled;
  } catch (err) {
    // The caller's cancellation is not a listing that failed.
    if (ctx.signal?.aborted) throw err;
    return { path };
  }
}

/**
 * How the file found on disk at `target` is spelled, `target` being
 * `asObsidianNames(asked)`. `exact` means it is the file `asked` names, letter for
 * letter. Without it, `variants` holds the vault's spelling of the file when a
 * listing shows one, and is empty when none does, which leaves the file unknown.
 *
 * The size read before a write goes to the disk, which on macOS and Windows
 * answers for other spellings too, and the plugin's index is what tells them
 * apart. One small request confirms an exact path; the folders are listed only
 * without that. A path the index leaves out (`isUnindexedPath`) makes no
 * request: nothing can say how it is spelled, so it is taken at its word.
 */
export async function fileSpelling(
  ctx: Context,
  svc: ObsidianService,
  asked: string,
  target: PathTarget,
): Promise<CaseVariants> {
  const respelled = asked !== target.path;
  const listed: CaseVariants =
    isUnindexedPath(target.path) || (!respelled && (await svc.noteExists(ctx, target)))
      ? { exact: true, variants: [] }
      : await findCaseVariants(ctx, svc, target.path);
  return respelled && listed.exact ? { exact: false, variants: [target.path] } : listed;
}

/**
 * The notice for a file this call created at `path` when its name doesn't end
 * in an extension: it names the `.md` path, and says so when that note exists.
 * The lookup is best-effort, so a listing that fails, or that the read scope
 * withholds, reads as no such note. `undefined`, with nothing asked, for any
 * other name.
 */
export async function extensionlessNotice(
  ctx: Context,
  svc: ObsidianService,
  path: string,
): Promise<string | undefined> {
  if (isUnindexedPath(path) || extensionOf(path) !== undefined) return;
  const notePath = notePathFor(path);
  const { exact, variants } = await findCaseVariants(ctx, svc, notePath, { bestEffort: true });
  const existing = exact ? notePath : variants.length === 1 ? variants[0] : undefined;
  const next =
    existing === undefined
      ? `If you meant a note, write it to ${inlineCode(notePath)} and delete this file.`
      : `The note ${inlineCode(existing)} already exists and was not changed; if you meant that one, write to it and delete this file.`;
  return `Created ${inlineCode(path)}, whose name does not end in a file extension, so Obsidian does not treat it as a note: it does not open in the app, and searches leave it out. ${next}`;
}

/**
 * The path of the file this call created for `asked` by sending it to
 * `sent.path`, as the vault spells it, with what the caller has to know about
 * it: the folders it went into, and that Obsidian won't treat it as a note.
 * `notice` is `undefined` when neither applies. Call it after the note's turn,
 * since a slow listing would hold up every other call on the path.
 */
export async function settledCreation(
  ctx: Context,
  svc: ObsidianService,
  asked: string,
  sent: NewPath,
): Promise<{ notice: string | undefined; path: string }> {
  const path = await settledPath(ctx, svc, sent);
  const notice = composeNotices(
    folderNotice(asked, path, sent.path),
    await extensionlessNotice(ctx, svc, path),
  );
  return { notice, path };
}
