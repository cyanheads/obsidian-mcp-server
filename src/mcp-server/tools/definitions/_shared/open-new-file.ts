/**
 * @fileoverview Creating a file on open, and finding out what came of it.
 *
 * Without a path list Obsidian does both, and the file is looked for afterwards:
 * the plugin answers before Obsidian has acted, and Obsidian, which reads the
 * path as a link, may open a file of that name in another folder instead.
 *
 * With `OBSIDIAN_READ_PATHS` or `OBSIDIAN_DENY_PATHS` set, the file is created
 * through the vault API, at exactly its path, and opened once Obsidian has
 * indexed it. The name then resolves to that file, so the answer depends on
 * nothing outside the scope. Obsidian creates `.md`, `.canvas`, and `.base` files
 * empty, and so does this.
 * @module mcp-server/tools/definitions/_shared/open-new-file
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import type { ObsidianService } from '@/services/obsidian/obsidian-service.js';
import { listedPath, type NewPath, settledPath } from './folder-spelling.js';
import { lookAgain } from './look-again.js';

/** How long the new file is looked for in Obsidian's index, requests included. Obsidian takes a few milliseconds. */
const FILE_WAIT_MS = 2_000;

/** What came of an open that may create the file. `path` is the file's, as the vault spells it. */
export type NewFile =
  /** The file is open. `created` is false when it turned up between the check and the create. `sentTo` is the path it was created at. */
  | { state: 'opened'; created: boolean; path: string; sentTo: string }
  /** Obsidian took the request, and looking for the file failed. */
  | { state: 'unchecked'; path: string }
  /** The file was created, and is not open. */
  | { state: 'unopened'; path: string; sentTo: string }
  /** Obsidian took the request, and no file is there. */
  | { state: 'elsewhere' }
  /** Nothing was sent: the disk has a file there that Obsidian lists under another name, or not at all. */
  | { state: 'taken' };

/**
 * Create the missing file at `file.path` and open it. Call it in the turn of
 * that path. Throws what a create or an open is refused with, and the caller's
 * cancellation.
 */
export async function openNewFile(
  ctx: Context,
  svc: ObsidianService,
  file: NewPath,
  opts: { newLeaf: boolean },
): Promise<NewFile> {
  if (svc.policy.restrictsReads) return await createThenOpen(ctx, svc, file, opts);
  await svc.openInUi(ctx, file.path, { ...opts, createIfMissing: true });
  const looked = await lookAgain(ctx, FILE_WAIT_MS, async (limits) => {
    const isThere = (path: string) => svc.noteExists(ctx, { type: 'path', path }, limits());
    if (await isThere(file.path)) return file.path;
    if (!file.unlisted) return;
    const own = await listedPath(ctx, svc, file, limits);
    return own !== undefined && own !== file.path && (await isThere(own)) ? own : undefined;
  });
  if (looked.state === 'absent') return { state: 'elsewhere' };
  if (looked.state === 'unknown') return { state: 'unchecked', path: file.path };
  return { state: 'opened', created: true, path: looked.value, sentTo: looked.value };
}

async function createThenOpen(
  ctx: Context,
  svc: ObsidianService,
  file: NewPath,
  opts: { newLeaf: boolean },
): Promise<NewFile> {
  const sentTo = file.path;
  const created = await createEmpty(ctx, svc, sentTo);
  const path = created ? await settledPath(ctx, svc, file) : sentTo;
  const looked = await lookAgain(
    ctx,
    FILE_WAIT_MS,
    async (limits) => (await svc.noteExists(ctx, { type: 'path', path }, limits())) || undefined,
  );
  if (!created) {
    if (looked.state === 'unknown') throw looked.failure;
    if (looked.state === 'absent') return { state: 'taken' };
    await svc.openInUi(ctx, path, opts);
    return { state: 'opened', created, path, sentTo };
  }
  if (looked.state !== 'found') return { state: 'unopened', path, sentTo };
  try {
    await svc.openInUi(ctx, path, opts);
  } catch (err) {
    // The file is there now, which an error would leave out.
    if (ctx.signal.aborted) throw err;
    return { state: 'unopened', path, sentTo };
  }
  return { state: 'opened', created, path, sentTo };
}

/**
 * Create an empty file at `path`, unless the disk already has one there: the raw
 * size read finds it under any spelling, where a plugin before 5.4.0 would
 * replace it. Returns whether this call created it.
 */
async function createEmpty(ctx: Context, svc: ObsidianService, path: string): Promise<boolean> {
  const target = { type: 'path', path } as const;
  if ((await svc.tryGetSize(ctx, target)) !== null) return false;
  try {
    await svc.writeNote(ctx, target, '', 'markdown', { create: true });
    return true;
  } catch (err) {
    // Another program's file, there since the check above.
    const reason = err instanceof McpError ? err.data?.reason : undefined;
    if (reason === 'file_exists' || reason === 'conflict') return false;
    throw err;
  }
}
