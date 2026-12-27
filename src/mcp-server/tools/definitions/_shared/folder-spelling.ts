/**
 * @fileoverview The vault's own spelling of the folders a new or moved file goes
 * into. On a disk that ignores letter case, a file sent to `archive/` goes into
 * `Archive/`. Obsidian then holds it under both spellings until it restarts: it
 * lists the disk's, and counts the links to the file under the one it was sent.
 *
 * `spellFolders` finds the spelling before the file is sent, which leaves one
 * entry. A folder without files is in no listing, so another spelling of one
 * shows only once the file is in it: `settledPath` looks then, and the caller
 * hears of both entries from `folderNotice`.
 * @module mcp-server/tools/definitions/_shared/folder-spelling
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { ObsidianService, RequestLimits } from '@/services/obsidian/obsidian-service.js';
import { pathIdentity } from '@/services/obsidian/path-policy.js';
import { lookAgain } from './look-again.js';
import { inlineCode } from './markdown.js';
import { pathSegments } from './note-path.js';
import { walkListLimits } from './suggest-paths.js';

/** How long the vault's spelling of a folder is looked for once a file is in it. Obsidian takes 15 to 35 ms to list one that was empty, 5 ms a new one. */
const FOLDER_WAIT_MS = 1_000;

/** Codes a listing fails with when its path is no folder of the vault. Any other failure says nothing about the folder. */
const NOT_A_FOLDER: ReadonlySet<JsonRpcErrorCode> = new Set([
  JsonRpcErrorCode.NotFound,
  JsonRpcErrorCode.ValidationError,
]);

/** The path a file is about to get, its folders spelled as far as the listings show them. */
export interface NewPath {
  path: string;
  /** Present when a folder of `path` is in no listing: it is new, or there without files under some spelling. */
  unlisted?: {
    /** The folder it would be in, with its trailing slash; `''` at the top of the vault. */
    in: string;
    /** What that folder listed, so an entry of the same name that was there before is told from the new one. */
    shown: readonly string[];
  };
}

/**
 * `destination`, a path a file is about to get, with its folders spelled as the
 * vault spells them, or the `file` it goes through as if that were a folder. A
 * folder no listing shows keeps the spelling it was given (`unlisted`).
 *
 * Costs nothing at the top of the vault, and one listing when the folder exists
 * as spelled, since a listing answers only for the vault's own spelling.
 * Otherwise the walk goes down from the top of the vault. A folder with another
 * spelling is the same one only if a file in it answers under the spelling
 * given, which on a case-sensitive disk it does not.
 *
 * Throws when a listing fails. With `bestEffort`, each request is tried once,
 * all under one short limit.
 */
export async function spellFolders(
  ctx: Context,
  svc: ObsidianService,
  destination: string,
  opts?: { bestEffort?: boolean },
): Promise<(NewPath & { folder: string }) | { file: string }> {
  const folders = pathSegments(destination).slice(0, -1);
  const asGiven = { folder: folders.join('/'), path: destination };
  const limits = walkListLimits(opts?.bestEffort);

  /**
   * Entries of `folder`, subfolders with a trailing slash. Empty when the vault
   * lists no folder of that spelling: a 404, or, when a file is in the way, the
   * file itself (`path_is_file`) or a 400, since the plugin reads what follows
   * it as the name of a section.
   */
  const list = async (folder: string): Promise<string[]> => {
    try {
      return (await svc.listFiles(ctx, folder, limits())).files;
    } catch (err) {
      if (err instanceof McpError && NOT_A_FOLDER.has(err.code)) return [];
      throw err;
    }
  };
  /** Path of one file somewhere under `folder`, which ends in a slash. */
  const fileUnder = async (folder: string): Promise<string | undefined> => {
    const [entry] = await list(folder);
    if (entry === undefined) return;
    return entry.endsWith('/') ? await fileUnder(folder + entry) : folder + entry;
  };

  if (folders.length === 0 || (await list(asGiven.folder)).length > 0) return asGiven;

  /** What the walk has found, as the vault spells it, and the part of `destination` left to find. */
  let found = '';
  let rest = destination;
  for (const folder of folders) {
    const entries = await list(found);
    if (entries.includes(folder)) return { file: found + folder };
    let name = `${folder}/`;
    if (!entries.includes(name)) {
      const twin = sameFolder(entries, folder);
      const inTwin = twin && (await fileUnder(found + twin));
      const underGivenName = inTwin && found + name + inTwin.slice(found.length + twin.length);
      if (
        !underGivenName ||
        (await svc.tryGetSize(ctx, { type: 'path', path: underGivenName }, limits())) === null
      ) {
        const unlisted = { in: found, shown: entries };
        return { folder: found.slice(0, -1), path: found + rest, unlisted };
      }
      name = twin;
    }
    found += name;
    rest = rest.slice(folder.length + 1);
  }
  return { folder: found.slice(0, -1), path: found + rest };
}

/**
 * The path of the file that was sent to `sent.path`, now that it is there, with
 * its folders as the vault spells them. Asks nothing unless a folder was
 * `unlisted`, and then one listing when that folder is new. The file is already
 * in place, so a look that fails or finds nothing in time leaves the path as it
 * was sent, and only the caller's cancellation is thrown.
 */
export async function settledPath(
  ctx: Context,
  svc: ObsidianService,
  sent: NewPath,
): Promise<string> {
  if (!sent.unlisted) return sent.path;
  const looked = await lookAgain(ctx, FOLDER_WAIT_MS, (limits) =>
    listedPath(ctx, svc, sent, limits),
  );
  return looked.state === 'found' ? looked.value : sent.path;
}

/**
 * One look for `settledPath`: the listings from the first `unlisted` folder
 * down. `undefined` while one of them is not listed yet.
 */
export async function listedPath(
  ctx: Context,
  svc: ObsidianService,
  sent: NewPath,
  limits: () => RequestLimits,
): Promise<string | undefined> {
  if (!sent.unlisted) return sent.path;
  const names = pathSegments(sent.path);
  let found = sent.unlisted.in;
  let shown = sent.unlisted.shown;
  for (const folder of names.slice(pathSegments(found).length, -1)) {
    const { files } = await svc.listFiles(ctx, found, limits());
    const listed = sameFolder(
      files.filter((entry) => !shown.includes(entry)),
      folder,
    );
    if (listed === undefined) return;
    found += listed;
    shown = [];
  }
  const path = found + names.at(-1);
  return path === names.join('/') ? sent.path : path;
}

/** The entry of a listing that is `folder` under some spelling. */
function sameFolder(entries: readonly string[], folder: string): string | undefined {
  const identity = pathIdentity(folder);
  return entries.find((entry) => entry.endsWith('/') && pathIdentity(entry) === identity);
}

/**
 * The notice for a file that is now at `path` when `asked` spells its folders
 * differently; `undefined` when they agree. `sentTo` is the path a request to
 * the vault API put it at: another one than `path` stays in Obsidian as a second
 * entry. Leave it out for a file Obsidian created itself, which has one.
 */
export function folderNotice(asked: string, path: string, sentTo = path): string | undefined {
  if (asked === path) return;
  const real = inlineCode(path);
  const notice = `The path ${inlineCode(asked)} became ${real}: the vault already has that folder under this spelling, and its filesystem treats the two as one. Use ${real} from here on.`;
  return sentTo === path
    ? notice
    : `${notice} Until Obsidian restarts, it also keeps the file as ${inlineCode(sentTo)} and counts the links to it there, so the backlinks of ${real} can come back empty.`;
}
