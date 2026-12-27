/**
 * @fileoverview What a vault path says by its spelling alone: its segments,
 * whether Obsidian indexes the file, whether its name has an extension, and
 * the note a name without one stands for. No vault access.
 * @module mcp-server/tools/definitions/_shared/note-path
 */

import { isMdPath } from '@/services/obsidian/file-text.js';

/**
 * The names in `path`, split as the service splits it for the URL: on `/` and
 * `\`, empty segments dropped. Joined with `/`, they are the path the vault is
 * asked for.
 */
export function pathSegments(path: string): string[] {
  return path.split(/[/\\]/).filter((segment) => segment.length > 0);
}

/** True when `path` has a `.` or `..` segment, on either separator. */
export function hasTraversalSegment(path: string): boolean {
  return pathSegments(path).some((segment) => segment === '.' || segment === '..');
}

/** `path` without the dots and spaces it ends in. */
export function trimDotsAndSpaces(path: string): string {
  let end = path.length;
  while (end > 0 && (path[end - 1] === '.' || path[end - 1] === ' ')) end--;
  return path.slice(0, end);
}

/**
 * True when some name in `path` starts with a dot. Obsidian leaves such files
 * and folders out of its index, so no listing, search, or note-JSON read shows
 * them; a raw read, which goes to disk, does.
 */
export function isUnindexedPath(path: string): boolean {
  return pathSegments(path).some((segment) => segment.startsWith('.'));
}

/** What may follow the last dot of a name as an extension: `3gp` is the one Obsidian registers that starts with a digit. */
const EXTENSION = /^(?:[a-z][a-z0-9_-]*|3gp)$/i;

/**
 * The extension of the file `path` names, as spelled and without its dot, or
 * `undefined` when it has none. An extension starts with an ASCII letter and
 * holds only ASCII letters, digits, `-`, and `_`, or is `3gp`; anything else after the last
 * dot belongs to the title (`v1.2`, `10.30am`, `Acme Inc.`, `Plan.🚀`), and so
 * does a name's leading dot (`.gitignore`).
 */
export function extensionOf(path: string): string | undefined {
  const name = pathSegments(path).at(-1) ?? '';
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return;
  const extension = name.slice(dot + 1);
  return EXTENSION.test(extension) ? extension : undefined;
}

/**
 * The `.md` path of the note `path` most likely means: `path` plus `.md`, or
 * `path` itself when it already ends in `.md`, less any dots and spaces after
 * it. Slashes come back in the vault's form (`pathSegments`).
 */
export function notePathFor(path: string): string {
  const sent = pathSegments(path).join('/');
  const trimmed = trimDotsAndSpaces(sent);
  return isMdPath(trimmed) ? trimmed : `${sent}.md`;
}
