/**
 * @fileoverview Vault path resolution helpers. Three behaviors:
 *
 * 1. **Case-insensitive fallback.** If a path lookup 404s, find the path in
 *    the folder listings with letter case and accent encoding ignored, folder
 *    by folder and then the file name. If exactly one file matches, retry
 *    against the vault's own spelling and report the path that was asked for
 *    as `requestedPath`, so the caller can disclose the substitution. The
 *    fallback is reachable on every host: the plugin's `note+json` and
 *    document-map reads resolve through Obsidian's case-sensitive vault index
 *    even on a case-insensitive filesystem (macOS, Windows).
 *    `obsidian_get_note` routes `.md` `content` reads through `note+json` for
 *    the same guarantee; only other raw reads still use `text/markdown` (which
 *    case-folds there and is cross-checked via `findCaseVariants`).
 *
 * 2. **"Did you mean" suggestions.** When no case match exists but the folder
 *    has near matches (the name plus `.md`, or the name under another
 *    extension), re-throw NotFound enriched with the candidates in the message
 *    and `error.data.suggestions[]`.
 *
 * 3. **Case-variant naming on writes.** A whole-file write never substitutes
 *    a path, but on a case-insensitive filesystem a write to a case variant of
 *    an existing note is refused (`case_variant_exists`); the same lookup
 *    names the note it collided with as `existingPath`.
 *
 * `obsidian_get_note` and `obsidian_open_in_ui` wrap their service calls with
 * `withCaseFallback`; writes and deletes match the exact path. A path with a
 * dot-name (`isUnindexedPath`) is never looked up, since no listing shows it.
 * @module mcp-server/tools/definitions/_shared/suggest-paths
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { conflict, JsonRpcErrorCode, McpError, notFound } from '@cyanheads/mcp-ts-core/errors';
import type { ObsidianService } from '@/services/obsidian/obsidian-service.js';
import type { NoteTarget } from '@/services/obsidian/types.js';
import { inlineCode } from './markdown.js';
import { extensionOf, isUnindexedPath, notePathFor, pathSegments } from './note-path.js';

const MAX_SUGGESTIONS = 5;

interface ProbeResult {
  /** Files whose path equals the one asked for, letter case and accent encoding ignored (full vault paths). */
  caseMatches: string[];
  /** Files beside them under a near name: the one asked for plus `.md` first, then other extensions (full vault paths). */
  nearMatches: string[];
}
/** Outcome of {@link withCaseFallback}; `requestedPath` is present only when another path was read. */
export type CaseFallback<T> =
  | { result: T; resolvedPath: string | undefined; requestedPath?: never }
  | { result: T; resolvedPath: string; requestedPath: string };

/**
 * Wrap a service call with case-insensitive path fallback and "did you mean"
 * enrichment. Non-path targets pass through — their paths are resolved
 * upstream, so neither layer applies.
 *
 * For path targets:
 *   - **Exact match** → returns `{ result, resolvedPath: target.path }`.
 *   - **Single case match**, in its folder names, its file name, or both →
 *     retries with the canonical path and returns
 *     `{ result, resolvedPath: <canonical>, requestedPath: target.path }`.
 *   - **Multiple case matches** → throws `Conflict` with the candidates so the
 *     agent can disambiguate.
 *   - **No case match, near matches** → throws `NotFound` enriched with a "did
 *     you mean" hint and `suggestions[]`.
 *   - **No matches at all** → re-throws the original NotFound unchanged.
 *
 * `resolvedPath` is `undefined` for non-path targets — callers derive the
 * canonical path from the result itself (typically `NoteJson.path`).
 * `requestedPath` is present only on the single-case-match branch.
 */
export async function withCaseFallback<T>(
  ctx: Context,
  svc: ObsidianService,
  target: NoteTarget,
  fn: (target: NoteTarget) => Promise<T>,
): Promise<CaseFallback<T>> {
  if (target.type !== 'path') {
    return { result: await fn(target), resolvedPath: undefined };
  }
  try {
    return { result: await fn(target), resolvedPath: target.path };
  } catch (err) {
    if (!(err instanceof McpError) || err.code !== JsonRpcErrorCode.NotFound) {
      throw err;
    }
    const probe = await probeVault(ctx, svc, target.path);
    const sole = probe.caseMatches.length === 1 ? probe.caseMatches[0] : undefined;
    if (sole !== undefined) {
      const result = await fn({ type: 'path', path: sole });
      return { result, resolvedPath: sole, requestedPath: target.path };
    }
    if (probe.caseMatches.length > 1) {
      const list = probe.caseMatches.map((m) => `"${m}"`).join(', ');
      throw conflict(
        `Ambiguous case-insensitive matches for '${target.path}': ${list}.`,
        {
          path: target.path,
          reason: 'ambiguous_path',
          matches: probe.caseMatches,
        },
        { cause: err, literals: probe.caseMatches },
      );
    }
    if (probe.nearMatches.length === 0) throw err;
    const suggestions = probe.nearMatches.slice(0, MAX_SUGGESTIONS);
    throw notFound(
      didYouMean(err.message, suggestions),
      { ...(err.data ?? {}), suggestions },
      { cause: err, literals: suggestions },
    );
  }
}

/**
 * A not-found `message` with `suggestions` appended as a "did you mean"
 * question. The message's trailing whitespace, and one `.`, `!`, or `?` before
 * it, are dropped first: what `/[.!?]?\s*$/` drops, in time linear in the
 * message, where the regex retries at every whitespace run inside it.
 */
export function didYouMean(message: string, suggestions: readonly string[]): string {
  const list = suggestions.map((s) => `"${s}"`).join(', ');
  return `${message.trimEnd().replace(/[.!?]$/, '')}. Did you mean: ${list}?`;
}

/**
 * Disclose a `withCaseFallback` substitution on the caller's enrichment: the
 * `requestedPath` field plus a one-line notice naming both paths. `action` is
 * what the tool did with the canonical file. Returns the notice — `notice` is
 * last-wins, so a caller that sets another one must fold this text into it —
 * or `undefined` when nothing was substituted.
 */
export function discloseCaseSubstitution(
  ctx: Context,
  fallback: CaseFallback<unknown>,
  action: 'read' | 'opened',
): string | undefined {
  if (fallback.requestedPath === undefined) return;
  const { requestedPath, resolvedPath } = fallback;
  const resolved = inlineCode(resolvedPath);
  const notice = `${inlineCode(requestedPath)} has no exact match; ${action} ${resolved}, which matches it when letter case and accent encoding are ignored. Write and delete tools match paths exactly — pass them ${resolved}.`;
  ctx.enrich({ requestedPath });
  ctx.enrich.notice(notice);
  return notice;
}

/**
 * Up to {@link MAX_SUGGESTIONS} files `path` may have meant, from the folder
 * listings: files whose path equals it ignoring letter case and accent
 * encoding, folder names included, then its name plus `.md`, then its name
 * under another extension. Returns `[]` on listing failure or an empty path.
 * Used by callers that need suggestions without substituting a match (e.g.,
 * `obsidian_delete_note`'s exact-case miss, which names the candidates but
 * never deletes one in place of the requested path).
 */
export async function findSimilarPaths(
  ctx: Context,
  svc: ObsidianService,
  path: string,
): Promise<string[]> {
  const probe = await probeVault(ctx, svc, path);
  return [...probe.caseMatches, ...probe.nearMatches].slice(0, MAX_SUGGESTIONS);
}

/** What the folder listings show about the spelling of a path. */
export interface CaseVariants {
  /** The path itself is listed under exactly that name. */
  exact: boolean;
  /**
   * Listed files whose path equals the one asked for ignoring letter case and
   * accent encoding, but not exactly (full vault paths). Empty when `exact`.
   */
  variants: string[];
}

/** Ceiling on all the listings of one best-effort walk. */
const BEST_EFFORT_LIST_TIMEOUT_MS = 2_000;

/**
 * The limits for each listing of one walk, the clock starting now: none, or
 * with `bestEffort` one try each, all under one short ceiling.
 */
export function walkListLimits(
  bestEffort: boolean | undefined,
): () => { retry: false; timeoutMs: number } | undefined {
  const deadline = Date.now() + BEST_EFFORT_LIST_TIMEOUT_MS;
  return () => (bestEffort ? { retry: false, timeoutMs: deadline - Date.now() } : undefined);
}

/**
 * Read the folder listings for files that differ from `path` only in letter
 * case or accent encoding, in a folder name or the file name. A listing that
 * fails, or that the read scope withholds, reads as empty, so no path outside
 * the read scope is ever named; the caller's cancellation propagates as
 * itself. Pass `{ bestEffort: true }` after an already-succeeded read so the
 * optional lookup lists each folder once under one short limit and never
 * retries or stalls the primary answer.
 */
export async function findCaseVariants(
  ctx: Context,
  svc: ObsidianService,
  path: string,
  opts?: { bestEffort?: boolean },
): Promise<CaseVariants> {
  const { caseMatches } = await probeVault(ctx, svc, path, opts);
  const asked = pathSegments(path).join('/');
  return {
    exact: caseMatches.includes(asked),
    variants: caseMatches.filter((match) => match !== asked),
  };
}

/**
 * Message, error data, and `literals` for a `case_variant_exists` refusal.
 * `existingPath` is set only when exactly one variant is listed — never picked
 * from several, and never inferred when none is: a file the listings do not
 * show yet, or show under a name no fold here matches (`Straße.md` for
 * `STRASSE.md`), is refused the same way. It is the path the caller sends back,
 * so it is the one literal.
 */
export function caseVariantError(
  path: string,
  variants: readonly string[],
): { data: { path: string; existingPath?: string }; literals: string[]; message: string } {
  const existingPath = variants.length === 1 ? variants[0] : undefined;
  if (existingPath === undefined) {
    return {
      message: `'${path}' reaches a file already on disk that the vault does not list under exactly that name, so nothing was written. It may be a note spelled with other letter case or accent encoding, in a folder name or the file name, or a file added a moment ago.`,
      data: { path },
      literals: [],
    };
  }
  return {
    message: `Note '${existingPath}' already exists, and this vault treats '${path}' as the same file.`,
    data: { path, existingPath },
    literals: [existingPath],
  };
}

/**
 * Run a whole-file write to `path`, and when the service refuses it as
 * `case_variant_exists`, rethrow it naming the existing note from the folder
 * listings. They are read only on that failure, so a write that succeeds costs
 * no extra request.
 */
export async function withCaseVariantNamed<T>(
  ctx: Context,
  svc: ObsidianService,
  path: string,
  write: () => Promise<T>,
): Promise<T> {
  try {
    return await write();
  } catch (err) {
    if (!(err instanceof McpError) || err.data?.reason !== 'case_variant_exists') throw err;
    const { variants } = await findCaseVariants(ctx, svc, path);
    const { message, data, literals } = caseVariantError(path, variants);
    throw conflict(message, { ...data, reason: 'case_variant_exists' }, { cause: err, literals });
  }
}

/** A folder of the vault as its listing shows it. */
interface Folder {
  files: string[];
  /** Full vault path, `''` for the root. */
  path: string;
  subfolders: string[];
}

/**
 * Look `path` up in the folder listings. Every folder {@link findFolders}
 * finds for it is searched for its file name. A listing that fails for any
 * reason but a missing folder leaves the answer unknown, so nothing is
 * reported: one match among folders that could not all be read may not be the
 * only one.
 */
async function probeVault(
  ctx: Context,
  svc: ObsidianService,
  path: string,
  opts?: { bestEffort?: boolean },
): Promise<ProbeResult> {
  const found: ProbeResult = { caseMatches: [], nearMatches: [] };
  const names = pathSegments(path);
  const name = names.pop();
  if (name === undefined || isUnindexedPath(path)) return found;

  const limits = walkListLimits(opts?.bestEffort);
  const list = async (dir: string): Promise<Folder | undefined> => {
    try {
      const { files: entries } = await svc.listFiles(ctx, dir, limits());
      return {
        path: dir,
        files: entries.filter((entry) => !entry.endsWith('/')),
        subfolders: entries
          .filter((entry) => entry.endsWith('/'))
          .map((entry) => entry.slice(0, -1)),
      };
    } catch (err) {
      if (err instanceof McpError && err.code === JsonRpcErrorCode.NotFound) return;
      throw err;
    }
  };

  let folders: Folder[];
  try {
    folders = await findFolders(list, names);
  } catch (err) {
    // The caller's cancellation is not a listing that came back empty.
    if (ctx.signal?.aborted) throw err;
    return found;
  }

  const isNote = sameNameAs(notePathFor(name));
  const isSibling = sameNameAs(stemOf(name));
  const notes: string[] = [];
  const siblings: string[] = [];
  for (const { path: dir, files } of folders) {
    const matches = matchingNames(files, name);
    found.caseMatches.push(...matches.map((file) => qualify(dir, file)));
    for (const file of files) {
      if (matches.includes(file)) continue;
      if (isNote(file)) notes.push(qualify(dir, file));
      else if (isSibling(stemOf(file))) siblings.push(qualify(dir, file));
    }
  }
  found.nearMatches.push(...notes, ...siblings);
  return found;
}

/**
 * The folders `names` can mean. The folder is listed as typed first, since a
 * listing answers only for the vault's own spelling. When there is none, the
 * walk goes down from the root one name at a time, so a path under `d` folders
 * costs at most `d + 2` listings, plus one for each further folder whose name
 * differs from another only in case, which a case-sensitive disk can hold. It
 * ends at the first name nothing matches.
 */
async function findFolders(
  list: (dir: string) => Promise<Folder | undefined>,
  names: readonly string[],
): Promise<Folder[]> {
  const typed = await list(names.join('/'));
  if (typed) return [typed];
  if (names.length === 0) return [];
  const root = await list('');
  let level = root ? [root] : [];
  for (const name of names) {
    const next: Folder[] = [];
    for (const parent of level) {
      for (const match of matchingNames(parent.subfolders, name)) {
        const folder = await list(qualify(parent.path, match));
        if (folder) next.push(folder);
      }
    }
    level = next;
  }
  return level;
}

/** The entries of `listed` that `name` can mean: itself when listed, else every one equal to it by {@link sameNameAs}. */
function matchingNames(listed: readonly string[], name: string): string[] {
  return listed.includes(name) ? [name] : listed.filter(sameNameAs(name));
}

/**
 * The most a name can grow, in UTF-16 units, from one spelling to another that
 * {@link foldName} makes equal: four, for a Greek letter with three marks.
 */
const MAX_SPELLING_GROWTH = 4;

/**
 * Whether a listed name equals `name`, letter case and accent encoding
 * ignored. `name` is folded once, and only for a listed name long enough to be
 * equal: folding is the one step whose cost can outgrow the length of a name,
 * and a disk caps how long a listed one is.
 */
function sameNameAs(name: string): (listed: string) => boolean {
  let folded: string | undefined;
  return (listed) => {
    if (name.length > listed.length * MAX_SPELLING_GROWTH) return false;
    folded ??= foldName(name);
    return foldName(listed) === folded;
  };
}

/**
 * Lower case and NFC, the form Obsidian indexes a name in whatever form the
 * disk holds. `ς` counts as `σ`: both are the lower case of `Σ`, and
 * `toLowerCase` picks one by its place in the word, so `ΟΔΟΣ.md` and
 * `οδος.md` would differ. Nothing wider: `ı` and `i`, or `ß` and `ss`, are
 * different names.
 */
function foldName(name: string): string {
  return name.toLowerCase().replaceAll('ς', 'σ').normalize('NFC');
}

/** `name` without its extension, as `extensionOf` reads one. */
function stemOf(name: string): string {
  const extension = extensionOf(name);
  return extension === undefined ? name : name.slice(0, -(extension.length + 1));
}

function qualify(dir: string, base: string): string {
  return dir ? `${dir}/${base}` : base;
}
