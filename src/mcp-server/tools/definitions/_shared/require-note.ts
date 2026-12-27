/**
 * @fileoverview The exact-path existence check for tools that act on a file
 * without reading it.
 * @module mcp-server/tools/definitions/_shared/require-note
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { notFound } from '@cyanheads/mcp-ts-core/errors';
import type { ObsidianService } from '@/services/obsidian/obsidian-service.js';
import type { NoteTarget } from '@/services/obsidian/types.js';
import { isUnindexedPath, pathSegments } from './note-path.js';

/**
 * Resolve when Obsidian's index holds a file at exactly the path of `target`,
 * letter case included, and otherwise fail as a read of the note does:
 * `note_missing`, or `path_is_directory` and `path_forbidden` from the service.
 * No body is transferred, whatever the size of the file.
 *
 * The index leaves out every name that starts with a dot, so for one of those a
 * miss says nothing about the disk, and the message doesn't claim it does.
 */
export async function requireNote(
  ctx: Context,
  svc: ObsidianService,
  target: NoteTarget,
): Promise<void> {
  const pinned = await svc.resolveTarget(ctx, target);
  if (await svc.noteExists(ctx, pinned)) return;
  const path = pathSegments(pinned.path).join('/');
  throw notFound(
    isUnindexedPath(path)
      ? `Obsidian does not index '${path}', since it holds a name that starts with a dot.`
      : `Not found: ${path}`,
    { path, reason: 'note_missing' },
  );
}
