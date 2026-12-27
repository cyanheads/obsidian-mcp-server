/**
 * @fileoverview What Obsidian makes of a path it is asked to open. The plugin's
 * `POST /open/{path}` reads the path as a wiki link: Obsidian drops everything
 * from a `#` on, looks the name up, and creates a file when it finds none. So
 * the file that opens can have another path than the one sent, and the request
 * reports neither. These rules say which file it is, from the path alone.
 * Read off Obsidian 1.16.2 (`openLinkText`, `getLinkpathDest`, `createNewNote`).
 * @module mcp-server/tools/definitions/_shared/open-path
 */

import { asObsidianNames } from '@/services/obsidian/obsidian-service.js';
import { extensionOf, isUnindexedPath, pathSegments } from './note-path.js';

/** The extensions Obsidian creates a file under. */
const CREATED_EXTENSIONS: ReadonlySet<string> = new Set(['md', 'canvas', 'base']);

/**
 * The path of the file Obsidian creates when it is asked to open `path` and
 * nothing is there: `.md`, `.canvas`, and `.base` are kept, in lower case, and
 * any other name gets `.md` added. Whitespace at either end of the path is
 * dropped, no-break spaces become plain ones, and accents are composed. The
 * result is what to look for, open, and report: sent in its place, it is
 * created as it stands.
 */
export function createdPathFor(path: string): string {
  const name = asObsidianNames(pathSegments(trimEnds(path)).join('/'));
  const dot = name.lastIndexOf('.');
  const extension = name.slice(dot + 1).toLowerCase();
  return dot > 0 && CREATED_EXTENSIONS.has(extension)
    ? `${name.slice(0, dot)}.${extension}`
    : `${name}.md`;
}

/** A link to a place in a file, as `[[Plan.md#Goals]]` is written: the file's path, and the rest from the `#` on. */
export interface PlaceLink {
  file: string;
  place: string;
}

/**
 * `path` read as a link to a heading or block of a file, or `undefined` when it
 * holds no `#` or reads as the name of a file. A name can hold a `#` of its own
 * (`C#.md`, `F# notes`, `Issue #12`), so without the file's extension before it,
 * the `#` starts a link only between two characters that are no space, and only
 * when no extension or further name follows.
 */
export function placeLinkIn(path: string): PlaceLink | undefined {
  const at = path.indexOf('#');
  if (at < 1) return;
  const link = { file: path.slice(0, at), place: path.slice(at) };
  if (/[/\\]$/.test(link.file)) return;
  if (extensionOf(link.file) !== undefined) return link;
  const isTitle =
    /\s$/.test(link.file) || !/^#[^\s/\\][^/\\]*$/.test(link.place) || extensionOf(path);
  return isTitle ? undefined : link;
}

/**
 * The paths of the file `link` can mean, the first the likeliest: as written,
 * and as Obsidian names a note, with `.md` added.
 */
export function linkedPaths({ file }: PlaceLink): [string, ...string[]] {
  const written = pathSegments(file).join('/');
  const note = createdPathFor(file);
  return extensionOf(file) === undefined || written === note ? [note] : [written, note];
}

/**
 * For a path that names a file with a `#` but may have been meant as a link: the
 * same link with the note's extension before the `#`, which can only be a link.
 * `undefined` when nothing after the `#` could be a heading or block.
 */
export function explicitLink(path: string): string | undefined {
  const at = path.indexOf('#');
  if (at < 1 || !/^#\s*[^\s./\\]/.test(path.slice(at)) || /[/\\]$/.test(path.slice(0, at))) return;
  return `${createdPathFor(path.slice(0, at))}${path.slice(at)}`;
}

/**
 * Why Obsidian cannot open a file at exactly `path`, as the end of a sentence
 * that starts "Obsidian cannot open it: …", or `undefined` when it can. Sent
 * anyway, such a path opens or creates a different file.
 */
export function whyUnopenable(path: string): string | undefined {
  if (path.includes('#')) {
    return 'it reads a `#` in the path as the start of a link to a heading';
  }
  if (isUnindexedPath(path)) return 'it does not index names that start with a dot';
  if (!pathSegments(path).at(-1)?.includes('.')) {
    return 'it takes a name without an extension for a `.md` note';
  }
  return;
}

/** `path` without the whitespace and slashes at its ends, in time linear in its length. */
function trimEnds(path: string): string {
  const isEdge = (index: number) => /[\s/\\]/.test(path.charAt(index));
  let start = 0;
  let end = path.length;
  while (start < end && isEdge(start)) start++;
  while (end > start && isEdge(end - 1)) end--;
  return path.slice(start, end);
}
