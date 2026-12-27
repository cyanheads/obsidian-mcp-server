/**
 * @fileoverview obsidian_list_notes — recursive vault listing with bounded depth,
 * caller-sized pages, and resumable DFS cursors.
 * Walks the vault tree DFS up to `depth` levels (default 2 — top-level + their
 * immediate children, the structural-overview sweet spot), applying optional
 * extension and nameRegex filters across the walk, and renders both a flat
 * `entries[]` array (for programmatic consumption) and a box-drawing tree view
 * in `format()` (for LLM consumption — tree views are easier to scan than flat
 * paths). Pages are bounded by `limit` (default 200, max 10,000) and by the
 * shared Local REST API call budget (pausing early when ≤5 s remain or a later
 * subdirectory listing times out), emitting an opaque `nextCursor` carrying the
 * active DFS ancestor stack so callers can continue cleanly with zero duplicates
 * or skips. Per-directory `truncated: true` flags stay dedicated to depth
 * cut-offs.
 *
 * Under OBSIDIAN_READ_PATHS or OBSIDIAN_DENY_PATHS, `ObsidianService.listFiles`
 * returns only readable entries and the folders on the way to the scope, so
 * cursors only ever carry `PathPolicy`-filtered paths and totals count returned
 * entries only.
 *
 * Named `_notes` rather than `_files` to disambiguate from agents' generic
 * file-system tools (Read, Glob, LS) — a `_files` tool surface tempts agents
 * to fish for non-vault paths through it.
 * @module mcp-server/tools/definitions/obsidian-list-notes.tool
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  decodeCursor,
  encodeCursor,
  escapeMarkdownInline,
  isRecord,
  markdown,
} from '@cyanheads/mcp-ts-core/utils';
import {
  getObsidianService,
  type ObsidianService,
  trimSlashes,
} from '@/services/obsidian/obsidian-service.js';
import { composeNotices, invalidCursorError, limitSchema, resolveLimit } from './_shared/limit.js';
import { inlineCode } from './_shared/markdown.js';
import { hasTraversalSegment } from './_shared/note-path.js';
import { nameRegexSafetyIssue } from './_shared/regex-safety.js';

const DEFAULT_DEPTH = 2;
const MAX_DEPTH = 20;
const DEFAULT_LIST_NOTES_LIMIT = 200;
const MAX_LIST_NOTES_LIMIT = 10_000;
/** Stop before starting another folder fetch once this much of the call budget remains. */
const CALL_BUDGET_RESERVE_MS = 5_000;

interface Entry {
  path: string;
  truncated?: boolean | undefined;
  type: 'file' | 'directory';
}

interface WalkOpts {
  depth: number;
  ext: string | undefined;
  regex: RegExp | undefined;
}

/**
 * Compact DFS frame serialized inside `nextCursor` — O(1) per tree level:
 * - `d`: vault-relative directory path (`''` for vault root)
 * - `dp`: 1-based depth of entries inside `d` (`1 <= dp <= depth`)
 * - `i` / `after`: 1-based next entry index and the raw entry name emitted
 *   immediately before it once `d` has been listed; omitted when `d` is queued
 *   to fetch next.
 */
type SerializedWalkFrame =
  { d: string; dp: number } | { after: string; d: string; dp: number; i: number };

/**
 * In-memory DFS stack frame while `walkVaultPage` runs. `a` holds the hydrated
 * `PathPolicy`- and filter-checked listing for `d` once loaded from the walk
 * cache or fetched upstream.
 */
interface WalkFrame {
  a?: readonly string[] | undefined;
  after?: string | undefined;
  d: string;
  dp: number;
  i?: number | undefined;
}

interface ListNotesCursorState {
  frames: WalkFrame[];
  limit: number;
  offset: number;
  walk?: string | undefined;
}

const INVALID_EXTENSION = Symbol('invalid_extension');

/**
 * Normalize an optional `extension` filter in linear time. `undefined` and
 * exact `""` stay unset; non-empty values trim surrounding whitespace and
 * strip leading `.` characters, lowercasing with a single leading `.`. Values
 * containing only whitespace and dots return `INVALID_EXTENSION`.
 */
function normalizeExtension(
  raw: string | undefined,
): string | undefined | typeof INVALID_EXTENSION {
  if (raw === undefined || raw === '') return undefined;
  const trimmed = raw.trim();
  let start = 0;
  while (start < trimmed.length && trimmed.charCodeAt(start) === 46 /* '.' */) {
    start++;
  }
  const body = trimmed.slice(start);
  if (body.length === 0 || !/[^\s.]/.test(body)) return INVALID_EXTENSION;
  return `.${body.toLowerCase()}`;
}

type StopReason = 'call_budget' | 'entry_cap' | undefined;

const EntrySchema = z
  .object({
    path: z.string().describe('Vault-relative path of this entry.'),
    type: z
      .enum(['file', 'directory'])
      .describe('Whether this entry is a regular file or a subdirectory.'),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'On directory entries: true when the depth limit prevented walking into this directory. Pass a deeper `depth` to expand.',
      ),
  })
  .describe('A single entry in the listing.');

const ExcludedSchema = z
  .discriminatedUnion('reason', [
    z
      .object({
        reason: z
          .literal('entry_cap')
          .describe('`entry_cap`: walk paused because this page reached `limit` entries.'),
        cap: z.number().describe('The `limit` value at which this page stopped.'),
        hint: z.string().describe('Suggestion for continuing or narrowing the listing.'),
      })
      .describe('Walk paused at the page entry limit.'),
    z
      .object({
        reason: z
          .literal('call_budget')
          .describe(
            '`call_budget`: walk paused before exhausting the shared Local REST API call budget.',
          ),
        budgetMs: z.number().describe('The call budget in milliseconds.'),
        hint: z.string().describe('Suggestion for continuing or narrowing the listing.'),
      })
      .describe('Walk paused before exhausting the call budget.'),
  ])
  .optional()
  .describe('Present when the walk stopped early on `limit` or the call budget.');

/**
 * Build the `obsidian_list_notes` tool. `clampLimits` mirrors
 * `OBSIDIAN_CLAMP_LIMITS` (default `true`): values above `MAX_LIST_NOTES_LIMIT`
 * clamp to the cap with a notice when true, or fail schema validation when false.
 */
export function buildListNotesTool({ clampLimits = true }: { clampLimits?: boolean } = {}) {
  return tool('obsidian_list_notes', {
    description: `List notes and subdirectories at a vault path. Defaults to the vault root when \`path\` is omitted. Tune recursion with \`depth\`, filter the walk with \`extension\` / \`nameRegex\`, and size pages with \`limit\` (default ${DEFAULT_LIST_NOTES_LIMIT}, max ${MAX_LIST_NOTES_LIMIT}). When a page hits \`limit\` or the shared call budget runs low, walking pauses with \`excluded\` and an opaque \`nextCursor\` — pass \`nextCursor\` as \`cursor\` with the same filters to continue without duplicates or skips.`,
    annotations: { readOnlyHint: true, idempotentHint: true },
    input: z.object({
      path: z
        .string()
        .optional()
        .describe('Vault-relative directory path. Omit for the vault root.'),
      extension: z
        .string()
        .optional()
        .describe(
          'Only include files matching this extension, with or without leading dot. Applies to files only — directories are returned regardless.',
        ),
      nameRegex: z
        .string()
        .optional()
        .describe(
          'Optional ECMAScript regex (no flags, ≤256 chars, no nested quantifiers like `(a+)+`) applied to entry names. Matches both files and directories; directories that fail the regex are skipped without recursing into them.',
        ),
      depth: z
        .number()
        .int()
        .min(1)
        .max(MAX_DEPTH)
        .default(DEFAULT_DEPTH)
        .describe(
          `How many directory levels to walk. \`1\` = target directory only (no recursion); \`${DEFAULT_DEPTH}\` = target plus its immediate children — a structural overview; bump higher to drill in. Prefer narrowing \`path\` to a subdirectory over a high \`depth\` on the vault root.`,
        ),
      limit: limitSchema({
        defaultLimit: DEFAULT_LIST_NOTES_LIMIT,
        cap: MAX_LIST_NOTES_LIMIT,
        clampLimits,
        description: `Maximum entries to return per page (default ${DEFAULT_LIST_NOTES_LIMIT}, max ${MAX_LIST_NOTES_LIMIT}). Omit on continuation calls to inherit the cursor's page size, or pass a new value to override it.${clampLimits ? ` Values above ${MAX_LIST_NOTES_LIMIT} clamp to ${MAX_LIST_NOTES_LIMIT} with a notice.` : ''}`,
      }),
      cursor: z
        .string()
        .optional()
        .describe(
          'Opaque cursor from a prior response to resume a paused walk. Must be paired with the same `path`, `depth`, `extension`, and `nameRegex`; omit `limit` to keep the previous page size or pass a new `limit` to override it.',
        ),
    }),
    output: z.object({
      path: z.string().describe('The directory listed (empty string for vault root).'),
      entries: z
        .array(EntrySchema)
        .describe('Entries in DFS order — top-level first, then descendants.'),
      totals: z
        .object({
          entries: z.number().describe('Total entries returned on this page.'),
          files: z.number().describe('Number of file entries on this page.'),
          directories: z.number().describe('Number of directory entries on this page.'),
        })
        .describe('Counts across the entries returned on this page.'),
      appliedFilters: z
        .object({
          extension: z
            .string()
            .optional()
            .describe('Extension filter applied, normalized with leading dot.'),
          nameRegex: z.string().optional().describe('nameRegex filter applied to this listing.'),
          depth: z.number().describe('Recursion depth used to produce this listing.'),
          limit: z.number().describe('Page size applied to this listing.'),
        })
        .describe('Active filters, recursion depth, and page size that produced this listing.'),
      nextCursor: z
        .string()
        .optional()
        .describe(
          'Opaque cursor to resume the walk from the next entry. Omitted when the walk completed.',
        ),
      excluded: ExcludedSchema,
    }),
    enrichment: {
      notice: z
        .string()
        .optional()
        .describe(
          'Guidance when the walk paused at `limit` or the call budget, when `limit` was clamped, when no entries matched, or when `nameRegex` skipped folders.',
        ),
    },
    auth: ['tool:obsidian_list_notes:read'],
    errors: [
      {
        reason: 'invalid_extension',
        code: JsonRpcErrorCode.ValidationError,
        when: 'The supplied `extension` contains only whitespace or dots after trimming.',
        recovery:
          'Pass a file extension such as "md" or ".md", or omit extension (or pass an empty string) to include all files.',
      },
      {
        reason: 'regex_invalid',
        code: JsonRpcErrorCode.ValidationError,
        when: 'The supplied `nameRegex` is not a valid ECMAScript regex.',
        recovery:
          'Use a valid ECMAScript regex (e.g. `^Project`), or omit nameRegex to disable filtering.',
      },
      {
        reason: 'regex_unsafe',
        code: JsonRpcErrorCode.ValidationError,
        when: 'The supplied `nameRegex` is well-formed but exceeds the 256-character limit or contains nested quantifiers known to cause catastrophic backtracking.',
        recovery:
          'Avoid nested quantifiers like `(a+)+` or `(.*)*`. Use a simpler pattern (e.g. `^Project`), or omit nameRegex to disable filtering.',
      },
      {
        reason: 'invalid_cursor',
        thrownBy: 'service',
        code: JsonRpcErrorCode.InvalidParams,
        when: 'The supplied `cursor` is malformed, tampered, belongs to a different tool, violates the active path policy, or does not match the current `path`, `depth`, `extension`, or `nameRegex`.',
        recovery:
          'Omit cursor to start from the first page, or pass the next-page cursor from the previous response unchanged with the same path and filters.',
      },
      {
        reason: 'path_forbidden',
        thrownBy: 'service',
        code: JsonRpcErrorCode.Forbidden,
        when: 'The supplied `path` is outside OBSIDIAN_READ_PATHS and is not a folder on the way to it, or is inside OBSIDIAN_DENY_PATHS. The vault root and the folders leading to a scoped path always list, showing only in-scope entries.',
        recovery:
          'List a directory inside the configured read scope, or omit `path` to list from the vault root. The error data echoes the active scope; a `denied_path` denial carries none, since the operator withholds that path.',
      },
      {
        reason: 'directory_missing',
        thrownBy: 'service',
        code: JsonRpcErrorCode.NotFound,
        when: 'No listable directory at the supplied `path` — either it does not exist, or it exists and currently holds no files. Sub-directories that disappear mid-walk are silently skipped, so only the root path surfaces this error.',
        recovery:
          'List the parent directory to check the spelling and casing. A folder that exists but holds no files reports the same way, since the Local REST API omits empty folders from its listings — add a file to it, or confirm from the parent that the folder is there.',
      },
      {
        reason: 'path_is_file',
        thrownBy: 'service',
        code: JsonRpcErrorCode.ValidationError,
        when: 'The supplied `path` names a file rather than a directory.',
        recovery:
          'Read the file with obsidian_get_note instead, or list its parent directory to browse alongside it.',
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
      const depth = input.depth;
      const nameRegex = input.nameRegex || undefined;

      let regex: RegExp | undefined;
      if (nameRegex) {
        const safetyIssue = nameRegexSafetyIssue(nameRegex);
        if (safetyIssue) {
          throw ctx.fail('regex_unsafe', `Unsafe nameRegex: ${safetyIssue}`, {
            nameRegex,
          });
        }
        try {
          regex = new RegExp(nameRegex);
        } catch (err) {
          throw ctx.fail(
            'regex_invalid',
            `Invalid nameRegex: ${(err as Error).message}`,
            { nameRegex },
            { cause: err },
          );
        }
      }

      const ext = normalizeExtension(input.extension);
      if (ext === INVALID_EXTENSION) {
        throw ctx.fail(
          'invalid_extension',
          'Invalid extension filter: value contains only whitespace or dots.',
          { extension: input.extension },
        );
      }

      const rootDir = trimSlashes(input.path ?? '');
      const opts: WalkOpts = { depth, regex, ext };

      /** Decode and validate cursor strictly against current filters and PathPolicy before any upstream call. */
      const cursorState = decodeListNotesCursor(
        input.cursor,
        { root: rootDir, depth, ext, rx: nameRegex, regex },
        svc,
        ctx,
      );

      const startOffset = cursorState?.offset ?? 0;
      const { applied: limit, notice: clampNotice } = resolveLimit({
        requested: input.limit,
        cursorLimit: cursorState?.limit,
        defaultLimit: DEFAULT_LIST_NOTES_LIMIT,
        cap: MAX_LIST_NOTES_LIMIT,
        toolName: 'obsidian_list_notes',
        ctx,
      });

      const walkKey = JSON.stringify([rootDir, depth, ext ?? null, nameRegex ?? null]);
      const cachedWalk =
        cursorState?.walk !== undefined ? svc.getListWalk(cursorState.walk, walkKey) : undefined;

      const frames: WalkFrame[] = cursorState ? cursorState.frames : [{ d: rootDir, dp: 1 }];
      const walk = await walkVaultPage(svc, ctx, frames, limit, opts, cachedWalk);

      let nextCursor: string | undefined;
      if (walk.remainingFrames.length === 0) {
        if (cursorState?.walk !== undefined) {
          svc.deleteListWalk(cursorState.walk, walkKey);
        }
      } else {
        const nextListings = new Map<string, readonly string[]>();
        for (const frame of walk.remainingFrames) {
          if (!('i' in frame)) continue;
          const entriesForDir = walk.pageListings.get(frame.d) ?? cachedWalk?.get(frame.d);
          if (entriesForDir !== undefined) {
            nextListings.set(frame.d, entriesForDir);
          }
        }
        let walkId: string | undefined;
        if (nextListings.size > 0 && !ctx.signal.aborted) {
          walkId = svc.saveListWalk(cursorState?.walk, walkKey, nextListings);
        } else if (cursorState?.walk !== undefined) {
          svc.deleteListWalk(cursorState.walk, walkKey);
        }
        nextCursor = encodeCursor({
          offset: startOffset + walk.entries.length,
          limit,
          tool: 'list_notes',
          root: rootDir,
          depth,
          ...(ext ? { ext } : {}),
          ...(nameRegex ? { rx: nameRegex } : {}),
          ...(walkId !== undefined ? { walk: walkId } : {}),
          frames: walk.remainingFrames,
        });
      }

      const excluded = buildExcluded(walk.stopReason, limit, svc.callBudgetMs);

      const appliedFilters = {
        ...(ext ? { extension: ext } : {}),
        ...(nameRegex ? { nameRegex } : {}),
        depth,
        limit,
      };

      const bodyNotice = excluded
        ? excluded.hint
        : walk.entries.length === 0
          ? startOffset > 0
            ? 'No more entries matched on this page.'
            : 'The directory is empty or no entries matched the active filters.'
          : undefined;
      const notice = composeNotices(
        clampNotice,
        bodyNotice,
        skippedFoldersNotice(walk.skippedFolders, ext),
      );
      if (notice) ctx.enrich.notice(notice);

      return {
        path: input.path ?? '',
        entries: walk.entries,
        totals: {
          entries: walk.entries.length,
          files: walk.totalFiles,
          directories: walk.totalDirs,
        },
        appliedFilters,
        ...(nextCursor !== undefined ? { nextCursor } : {}),
        ...(excluded !== undefined ? { excluded } : {}),
      };
    },

    format: (result) => {
      const headerName = result.path === '' ? '(vault root)' : escapeMarkdownInline(result.path);
      const meta = [
        `${result.totals.entries} entries`,
        `${result.totals.files} files, ${result.totals.directories} directories`,
        `depth=${result.appliedFilters.depth}`,
        `limit=${result.appliedFilters.limit}`,
      ];
      const filterParts: string[] = [];
      if (result.appliedFilters.extension)
        filterParts.push(`extension=${inlineCode(result.appliedFilters.extension)}`);
      if (result.appliedFilters.nameRegex)
        filterParts.push(`nameRegex=${inlineCode(result.appliedFilters.nameRegex)}`);
      if (filterParts.length) meta.push(`filters: ${filterParts.join(', ')}`);

      const lines = [`**${headerName}** — ${meta.join(' · ')}`];

      if (result.entries.length === 0) {
        lines.push('', '_(empty)_');
      } else {
        // Sized past any backtick run in an entry name, so no name can close the block.
        lines.push(
          '',
          TYPE_LEGEND,
          markdown()
            .codeBlock(renderTree(result.entries, trimSlashes(result.path)).join('\n'))
            .build(),
        );
      }

      if (result.excluded) {
        lines.push(
          '',
          result.excluded.reason === 'entry_cap'
            ? `_Excluded: ${result.excluded.reason} (cap=${result.excluded.cap}). ${result.excluded.hint}_`
            : `_Excluded: ${result.excluded.reason} (budgetMs=${result.excluded.budgetMs}). ${result.excluded.hint}_`,
        );
      }

      if (result.nextCursor) {
        lines.push('', `_Next page cursor: ${inlineCode(result.nextCursor)}_`);
      }

      return [{ type: 'text', text: lines.join('\n') }];
    },
  });
}

/**
 * Static specimen for the MCP definition linter and direct unit tests (built
 * with default `clampLimits: true`). `src/index.ts` constructs the live tool
 * via `buildListNotesTool({ clampLimits: config.clampLimits })`.
 */
export const obsidianListNotes = buildListNotesTool();

function buildExcluded(
  stopReason: StopReason,
  limit: number,
  budgetMs: number,
):
  | { cap: number; hint: string; reason: 'entry_cap' }
  | { budgetMs: number; hint: string; reason: 'call_budget' }
  | undefined {
  if (stopReason === 'entry_cap') {
    const hint =
      limit < MAX_LIST_NOTES_LIMIT
        ? `Walk paused at \`limit\` (${limit}) entries. Pass \`nextCursor\` for the next page, raise \`limit\` (max ${MAX_LIST_NOTES_LIMIT}), narrow with \`path\` / \`extension\` / \`nameRegex\`, or lower \`depth\`.`
        : `Walk paused at the maximum \`limit\` (${limit}) entries. Pass \`nextCursor\` for the next page, narrow with \`path\` / \`extension\` / \`nameRegex\`, or lower \`depth\`.`;
    return { reason: 'entry_cap', cap: limit, hint };
  }
  if (stopReason === 'call_budget') {
    const budgetSec = budgetMs / 1000;
    const hint = `Walk paused before the ${budgetSec} s call budget ran out. Pass \`nextCursor\` to resume where it stopped, narrow \`path\` / \`nameRegex\`, or lower \`depth\`.`;
    return { reason: 'call_budget', budgetMs, hint };
  }
  return undefined;
}

/**
 * Notice for the folders `nameRegex` kept the walk out of, `undefined` when there
 * were none. The search it offers finds notes only, so a listing of files with
 * another extension isn't sent there.
 */
function skippedFoldersNotice(count: number, ext: string | undefined): string | undefined {
  if (count === 0) return undefined;
  const notes = ext === undefined || ext === '.md';
  const files = notes ? 'notes' : 'files';
  const skipped =
    count === 1
      ? `1 folder on this page whose own name doesn't match it, so ${files} inside it aren't listed`
      : `${count} folders on this page whose own names don't match it, so ${files} inside them aren't listed`;
  if (!notes) {
    return `\`nameRegex\` skipped ${skipped}. To reach them, list those folders by \`path\`, or use a \`nameRegex\` that matches their names too.`;
  }
  return `\`nameRegex\` skipped ${skipped}. To match notes by name at any depth across the whole vault, use \`obsidian_search_notes\` in \`jsonlogic\` mode: \`{"regexp": ["(^|/)Meeting[^/]*\\\\.md$", {"var": "path"}]}\` as \`logic\` finds notes whose names start with \`Meeting\`.`;
}

function matchesWalkFilters(raw: string, opts: WalkOpts): boolean {
  const isDir = raw.endsWith('/');
  const name = isDir ? raw.slice(0, -1) : raw;
  if (opts.regex && !opts.regex.test(name)) return false;
  if (!isDir && opts.ext && !name.toLowerCase().endsWith(opts.ext)) return false;
  return true;
}

/**
 * Locate the index of the first entry in `filtered` not yet returned, given
 * that `after` was the last one returned. Fast-paths O(1) when the listing is
 * unchanged (`filtered[index - 1] === after`) and scans for `after` when
 * earlier entries shifted. When `after` is gone, the first name greater than it
 * is the resume point: the Local REST API lists a folder in JavaScript's
 * default sort order, folder names with their trailing `/`, so raw names
 * compare with `>` (never `localeCompare`) and every returned name is `<= after`.
 */
function resolveResumeIndex(filtered: readonly string[], index: number, after: string): number {
  if (index >= 1 && index <= filtered.length && filtered[index - 1] === after) {
    return index;
  }
  const found = filtered.indexOf(after);
  if (found >= 0) return found + 1;
  const next = filtered.findIndex((raw) => raw > after);
  return next < 0 ? filtered.length : next;
}

/**
 * Pop finished hydrated frames so an exact page boundary emits no `nextCursor`
 * or `excluded`. Never fetches or looks up unhydrated frames (`a === undefined`).
 */
function pruneExhaustedFrames(frames: WalkFrame[]): void {
  while (frames.length > 0) {
    const top = frames.at(-1);
    if (!top || top.a === undefined) return;
    if ((top.i ?? 0) < top.a.length) return;
    frames.pop();
  }
}

/**
 * Compact remaining frames for cursor storage: drop exhausted hydrated frames
 * and emit only O(1) position markers (`{ d, dp }` or `{ d, dp, i, after }`)
 * per active DFS level.
 */
function serializeFrames(frames: WalkFrame[]): SerializedWalkFrame[] {
  const out: SerializedWalkFrame[] = [];
  for (const frame of frames) {
    if (frame.a === undefined) {
      if (frame.i !== undefined && frame.after !== undefined) {
        out.push({ d: frame.d, dp: frame.dp, i: frame.i, after: frame.after });
      } else {
        out.push({ d: frame.d, dp: frame.dp });
      }
      continue;
    }
    if (frame.i !== undefined && frame.after !== undefined && frame.i < frame.a.length) {
      out.push({ d: frame.d, dp: frame.dp, i: frame.i, after: frame.after });
    }
  }
  return out;
}

/**
 * Iterative DFS walk over `frames`, bounded by `limit` and the shared call
 * budget. Produces the exact DFS order of the recursive walk while allowing
 * clean pause-and-resume at any entry or subdirectory boundary. Hydrates
 * previously-listed frames from `cachedWalk` with zero upstream calls on cache
 * hit, and falls back to re-listing via `svc.listFiles` on cache miss.
 * Sub-directory 404s (`dp > 1`) are swallowed because the vault can shift
 * mid-walk; a 404 at `dp === 1` propagates as `directory_missing`. After at
 * least one completed listing, either remaining budget `<= CALL_BUDGET_RESERVE_MS`
 * or a subsequent `obsidian_timeout` (without caller abort) pauses the walk with
 * `stopReason: 'call_budget'`; zero completed listings still throw
 * `obsidian_timeout`. `skippedFolders` counts, over the listings this page
 * fetched, the folders `opts.regex` rejected that `opts.depth` left room to
 * enter; a listing hydrated from `cachedWalk` was counted by the page that
 * fetched it.
 */
async function walkVaultPage(
  svc: ObsidianService,
  ctx: Context,
  frames: WalkFrame[],
  limit: number,
  opts: WalkOpts,
  cachedWalk: ReadonlyMap<string, readonly string[]> | undefined,
): Promise<{
  entries: Entry[];
  pageListings: Map<string, readonly string[]>;
  remainingFrames: SerializedWalkFrame[];
  skippedFolders: number;
  stopReason: StopReason;
  totalDirs: number;
  totalFiles: number;
}> {
  const entries: Entry[] = [];
  const pageListings = new Map<string, readonly string[]>();
  let totalFiles = 0;
  let totalDirs = 0;
  let completedListings = 0;
  let skippedFolders = 0;
  let stopReason: StopReason;

  while (frames.length > 0) {
    pruneExhaustedFrames(frames);
    if (frames.length === 0) break;

    if (entries.length >= limit) {
      stopReason = 'entry_cap';
      break;
    }

    const top = frames.at(-1);
    if (!top) break;

    if (top.a === undefined) {
      const resumed =
        top.i !== undefined && top.after !== undefined ? { i: top.i, after: top.after } : undefined;
      let listed = resumed ? cachedWalk?.get(top.d) : undefined;
      if (listed === undefined) {
        if (completedListings >= 1 && svc.callRemainingMs(ctx) <= CALL_BUDGET_RESERVE_MS) {
          stopReason = 'call_budget';
          break;
        }

        let listing: { files: string[] };
        try {
          listing = await svc.listFiles(ctx, top.d);
        } catch (err) {
          if (top.dp > 1 && err instanceof McpError && err.code === JsonRpcErrorCode.NotFound) {
            ctx.log.warning('Subdirectory disappeared during walk; skipping', { dir: top.d });
            frames.pop();
            continue;
          }
          if (
            completedListings >= 1 &&
            !ctx.signal.aborted &&
            err instanceof McpError &&
            err.data?.reason === 'obsidian_timeout'
          ) {
            stopReason = 'call_budget';
            break;
          }
          throw err;
        }

        completedListings++;
        const canEnterFolders = top.dp < opts.depth;
        listed = listing.files.filter((raw) => {
          if (matchesWalkFilters(raw, opts)) return true;
          // `opts.regex` is the only filter a folder can fail.
          if (canEnterFolders && raw.endsWith('/')) skippedFolders++;
          return false;
        });
      }

      const nextIdx = resumed ? resolveResumeIndex(listed, resumed.i, resumed.after) : 0;
      if (nextIdx >= listed.length) {
        frames.pop();
        continue;
      }
      top.a = listed;
      top.i = nextIdx;
      pageListings.set(top.d, listed);
    }

    const idx = top.i ?? 0;
    const raw = top.a[idx];
    if (raw === undefined) {
      frames.pop();
      continue;
    }
    top.i = idx + 1;
    top.after = raw;

    const isDir = raw.endsWith('/');
    const name = isDir ? raw.slice(0, -1) : raw;
    const fullPath = top.d ? `${top.d}/${name}` : name;
    const entry: Entry = { path: fullPath, type: isDir ? 'directory' : 'file' };
    if (isDir && top.dp >= opts.depth) entry.truncated = true;

    entries.push(entry);
    if (isDir) totalDirs++;
    else totalFiles++;

    if (isDir && top.dp < opts.depth) {
      frames.push({ d: fullPath, dp: top.dp + 1 });
    }
  }

  const remainingFrames = serializeFrames(frames);
  if (remainingFrames.length === 0) {
    stopReason = undefined;
  }

  return {
    entries,
    pageListings,
    totalFiles,
    totalDirs,
    remainingFrames,
    skippedFolders,
    stopReason,
  };
}

/** Validate a relative descendant path beneath `root` stored in a cursor frame (`dp > 1`). */
function isValidRelativeFrameDir(rel: string): boolean {
  if (rel.startsWith('/') || rel.endsWith('/') || hasTraversalSegment(rel)) return false;
  const segments = rel.split('/');
  return segments.every((s) => s.length > 0);
}

/** Validate a single-segment child entry name stored in a cursor frame's `after` field. */
function isValidRawEntry(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length === 0) return false;
  const name = raw.endsWith('/') ? raw.slice(0, -1) : raw;
  return name.length > 0 && !name.includes('/') && !hasTraversalSegment(name);
}

/**
 * Decode and strictly validate an `obsidian_list_notes` cursor against active
 * filters (`root`, `depth`, `ext`, `rx`), DFS stack invariants, and
 * `PathPolicy`. Rejects malformed, cross-tool, tampered, filter-mismatched, or
 * out-of-scope cursors as `InvalidParams` (`reason: 'invalid_cursor'`).
 */
function decodeListNotesCursor(
  cursor: string | undefined,
  expected: {
    depth: number;
    ext: string | undefined;
    regex: RegExp | undefined;
    root: string;
    rx: string | undefined;
  },
  svc: ObsidianService,
  ctx: Context,
): ListNotesCursorState | undefined {
  if (cursor === undefined || cursor === '') return undefined;
  const decoded = decodeCursor(cursor, ctx);
  if (decoded.tool !== 'list_notes') {
    throw invalidCursorError(cursor, 'cursor belongs to a different tool.');
  }
  if (decoded.offset > Number.MAX_SAFE_INTEGER - MAX_LIST_NOTES_LIMIT) {
    throw invalidCursorError(cursor, 'cursor offset is out of range.');
  }
  if (typeof decoded.root !== 'string' || decoded.root !== expected.root) {
    throw invalidCursorError(cursor, 'cursor path does not match the current `path`.');
  }
  if (hasTraversalSegment(expected.root)) {
    throw invalidCursorError(cursor, 'invalid directory path in cursor frame.');
  }
  if (typeof decoded.depth !== 'number' || decoded.depth !== expected.depth) {
    throw invalidCursorError(cursor, 'cursor depth does not match the current `depth`.');
  }
  if (decoded.ext !== undefined && typeof decoded.ext !== 'string') {
    throw invalidCursorError(cursor, 'malformed extension filter in cursor.');
  }
  if (decoded.rx !== undefined && typeof decoded.rx !== 'string') {
    throw invalidCursorError(cursor, 'malformed nameRegex filter in cursor.');
  }
  if (decoded.ext !== expected.ext || decoded.rx !== expected.rx) {
    throw invalidCursorError(
      cursor,
      'cursor filters do not match the current `extension` / `nameRegex`.',
    );
  }
  if (
    decoded.walk !== undefined &&
    (typeof decoded.walk !== 'string' || decoded.walk.length === 0)
  ) {
    throw invalidCursorError(cursor, 'cursor walk reference must be a non-empty string.');
  }
  if (
    !Array.isArray(decoded.frames) ||
    decoded.frames.length === 0 ||
    decoded.frames.length > expected.depth
  ) {
    throw invalidCursorError(cursor, 'malformed walk frames in cursor.');
  }

  const policy = svc.policy;
  const frames: WalkFrame[] = [];
  let prev: WalkFrame | undefined;

  for (let idx = 0; idx < decoded.frames.length; idx++) {
    const rawFrame: unknown = decoded.frames[idx];
    if (!isRecord(rawFrame)) {
      throw invalidCursorError(cursor, 'malformed walk frame in cursor.');
    }
    const { d, dp, i, after } = rawFrame;
    if (typeof d !== 'string') {
      throw invalidCursorError(cursor, 'invalid directory path in cursor frame.');
    }
    if (typeof dp !== 'number' || !Number.isSafeInteger(dp) || dp < 1 || dp > expected.depth) {
      throw invalidCursorError(cursor, 'invalid depth in cursor frame.');
    }

    // Verify `d` is anchored beneath `expected.root` at depth `dp - 1`.
    if (dp === 1) {
      if (d !== expected.root) {
        throw invalidCursorError(cursor, 'root frame does not match current `path`.');
      }
    } else {
      const rel =
        expected.root === ''
          ? d
          : d.startsWith(`${expected.root}/`)
            ? d.slice(expected.root.length + 1)
            : undefined;
      if (!rel) {
        throw invalidCursorError(cursor, 'cursor frame escapes current `path`.');
      }
      if (!isValidRelativeFrameDir(rel)) {
        throw invalidCursorError(cursor, 'invalid directory path in cursor frame.');
      }
      const segments = rel.split('/');
      if (segments.length !== dp - 1) {
        throw invalidCursorError(cursor, 'cursor frame depth does not match its path.');
      }
      const { regex } = expected;
      if (regex && !segments.every((seg) => regex.test(seg))) {
        throw invalidCursorError(cursor, 'cursor frame does not match current `nameRegex`.');
      }
    }

    // Verify strictly increasing depth and ancestor-descendant containment across the stack.
    if (prev) {
      if (dp <= prev.dp) {
        throw invalidCursorError(cursor, 'cursor frames are not strictly nested.');
      }
      if (prev.d !== '' && !d.startsWith(`${prev.d}/`)) {
        throw invalidCursorError(cursor, 'cursor frame is not nested under its parent frame.');
      }
    }

    // Enforce PathPolicy on the frame directory itself.
    if (d !== '' && policy.restrictsReads && !policy.isReadable(d) && !policy.isScopeAncestor(d)) {
      throw invalidCursorError(cursor, 'cursor frame is outside the active path policy.');
    }

    const isTop = idx === decoded.frames.length - 1;
    if (i === undefined && after === undefined) {
      if (!isTop) {
        throw invalidCursorError(cursor, 'only the top cursor frame may be unvisited.');
      }
      const frame: WalkFrame = { d, dp };
      frames.push(frame);
      prev = frame;
      continue;
    }

    if (typeof i !== 'number' || !Number.isSafeInteger(i) || i < 1 || !isValidRawEntry(after)) {
      throw invalidCursorError(cursor, 'invalid frame listing state in cursor.');
    }

    if (policy.restrictsReads) {
      const isDir = after.endsWith('/');
      const name = isDir ? after.slice(0, -1) : after;
      const fullPath = d ? `${d}/${name}` : name;
      if (!policy.isReadable(fullPath) && !(isDir && policy.isScopeAncestor(fullPath))) {
        throw invalidCursorError(cursor, 'cursor entry is outside the active path policy.');
      }
    }

    const frame: WalkFrame = { d, dp, i, after };
    frames.push(frame);
    prev = frame;
  }

  return {
    offset: decoded.offset,
    limit: decoded.limit,
    frames,
    ...(decoded.walk !== undefined ? { walk: decoded.walk } : {}),
  };
}

/**
 * Each entry's `type` is carried symbolically by the trailing slash rather than
 * repeated on every line — a vault listing runs to hundreds of entries, and a
 * per-line `[file]` tag is pure redundancy in the payload a model reads. The
 * legend states the encoding once so `type` stays recoverable from `content[]`.
 */
const TYPE_LEGEND =
  'Entry `type`: a trailing `/` marks a `directory`; every other line is a `file`.';

/**
 * Render entries (in DFS order) as a box-drawing tree. Builds a parent→children
 * map keyed by each entry's parent vault path, then emits each top-level group
 * (parents that aren't themselves entries) as the roots of the rendered tree.
 * On continuation pages (`page 2+`), orphan groups whose parent sits below
 * `rootDir` (their parent directory entry appeared on an earlier page) get a
 * `<parent>/ (continued)` header so `content[]` preserves full directory paths.
 */
function renderTree(entries: Entry[], rootDir = ''): string[] {
  const childrenByParent = new Map<string, Entry[]>();
  const entryPaths = new Set<string>();
  for (const e of entries) entryPaths.add(e.path);
  for (const e of entries) {
    const slash = e.path.lastIndexOf('/');
    const parent = slash >= 0 ? e.path.slice(0, slash) : '';
    let list = childrenByParent.get(parent);
    if (!list) {
      list = [];
      childrenByParent.set(parent, list);
    }
    list.push(e);
  }

  const lines: string[] = [];

  function emit(entry: Entry, prefix: string, isLast: boolean): void {
    const branch = isLast ? '└── ' : '├── ';
    const slashIdx = entry.path.lastIndexOf('/');
    const name = slashIdx >= 0 ? entry.path.slice(slashIdx + 1) : entry.path;
    const trailing = entry.type === 'directory' ? '/' : '';
    const truncMarker = entry.truncated ? ' [truncated — pass deeper `depth` to expand]' : '';
    lines.push(`${prefix}${branch}${name}${trailing}${truncMarker}`);
    if (entry.type === 'directory' && !entry.truncated) {
      const childPrefix = prefix + (isLast ? '    ' : '│   ');
      const children = childrenByParent.get(entry.path) ?? [];
      for (let i = 0; i < children.length; i++) {
        const c = children[i];
        if (c) emit(c, childPrefix, i === children.length - 1);
      }
    }
  }

  let prevWasContinued = false;
  for (const [parent, children] of childrenByParent) {
    if (entryPaths.has(parent)) continue;
    const isContinued = parent !== '' && parent !== rootDir;
    if (isContinued) {
      if (lines.length > 0) lines.push('');
      lines.push(`${parent}/ (continued)`);
    } else if (prevWasContinued) {
      lines.push('');
    }
    for (let i = 0; i < children.length; i++) {
      const c = children[i];
      if (c) emit(c, '', i === children.length - 1);
    }
    prevWasContinued = isContinued;
  }
  return lines;
}
