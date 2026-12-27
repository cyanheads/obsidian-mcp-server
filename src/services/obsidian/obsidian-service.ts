/**
 * @fileoverview Obsidian Local REST API service. Wraps every upstream HTTP
 * endpoint we use, builds the right URL/headers/body for the consolidated
 * `target` discriminator, and classifies errors for the framework.
 * @module services/obsidian/obsidian-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import {
  configurationError,
  conflict,
  forbidden,
  JsonRpcErrorCode,
  McpError,
  notFound,
  serviceUnavailable,
  timeout,
  unauthorized,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import {
  createPacer,
  httpStatusToErrorCode,
  type RetryAttempt,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import { Agent, type Dispatcher, type RequestInit, Response, fetch as undiciFetch } from 'undici';
import { getServerConfig, type ServerConfig } from '@/config/server-config.js';
import {
  blockContent,
  blockHolds,
  editBlock,
  findBlock,
  isBlockAsRead,
} from './block-reference.js';
import {
  assertTakesMarkdown,
  byteTraits,
  type FileText,
  isMdPath,
  notTextError,
  refusesEdit,
  refusesRead,
  type TextTraits,
  takesMarkdown,
  textTraits,
} from './file-text.js';
import {
  describeSpellings,
  editProperty,
  type PropertyEdit,
  propertiesIn,
} from './frontmatter-editor.js';
import { listTagsFromContent } from './frontmatter-ops.js';
import {
  assertNoLinkFields,
  assertTreeDepth,
  createJsonLogicEvaluation,
  readsContent,
} from './jsonlogic-evaluator.js';
import type { NoteContext } from './jsonlogic-worker.js';
import { NoteTurns } from './note-turns.js';
import {
  canonicalContent,
  flattenDocumentMap,
  flattenHeadingTreeEntries,
  hasIntegerKey,
  inNoteOrder,
  isIntegerKey,
  type PatchFormat,
  parseJsonContent,
  patchFormatFor,
  type RawDocumentMapV2,
  relativeHeadingLevels,
  type V2Instruction,
  v1HeadingBody,
  v1PatchHeaders,
  v2Instruction,
  type Within,
} from './patch-instruction.js';
import { caseFoldedPattern, normalizeNames, PathPolicy, pathIdentity } from './path-policy.js';
import {
  type ChangeableSection,
  changeSection,
  type SectionChange,
  type SectionRefusal,
} from './section-change.js';
import {
  atxHeadingMarkers,
  blockKinds,
  deepestAncestor,
  droppedDefinitionInReach,
  isIsolatedBlockId,
  listHeadingPaths,
  sectionBody,
  sectionLevel,
} from './section-extractor.js';
import {
  isHighSurrogate,
  isLowSurrogate,
  SimpleSearch,
  simpleSearchTokens,
} from './simple-search.js';
import type {
  ApiExtension,
  DocumentMap,
  FileListing,
  NoteJson,
  NoteTarget,
  ObsidianCommand,
  ObsidianTag,
  OmnisearchHit,
  PatchInstruction,
  PathTarget,
  StructuredSearchHit,
  TextSearchHit,
  VaultStatus,
} from './types.js';

type UndiciResponse = Awaited<ReturnType<typeof undiciFetch>>;

/**
 * The HTTP fetch contract this service depends on. Defaults to undici's
 * `fetch`; tests inject a stub here instead of mocking the `undici` module
 * (Bun's runtime treats `undici` as a builtin, so `vi.mock('undici')` has no
 * effect under `bunx vitest`).
 *
 * `tls` is Bun's per-request TLS option. It is absent from undici's own
 * `RequestInit`, and declared here because the two runtimes read the
 * relaxation off different places — see `#tlsInit`.
 */
export type ObsidianFetch = (
  url: string,
  init: RequestInit & {
    dispatcher?: Dispatcher;
    signal?: AbortSignal;
    tls?: { rejectUnauthorized: boolean };
  },
) => Promise<UndiciResponse>;

interface UpstreamErrorBody {
  errorCode?: number;
  message?: string;
  [k: string]: unknown;
}

/**
 * Upstream "list files" payload. The plugin returns a flat `files` array where
 * directory entries end with `/`. Callers split into files vs. directories.
 */
interface RawFileListing {
  files: string[];
}

/**
 * Upstream `GET /` payload. `apiExtensions` is the authenticated-only list of
 * registered API-extension manifests — each entry is a full `PluginManifest`
 * spread plus `routes`/`mcpTools`, of which only the identity trio is kept. It
 * is absent from the plugin's OpenAPI spec, so its entries are typed loosely
 * and checked at runtime; the documented fields are trusted as declared.
 */
interface RawVaultStatus {
  apiExtensions?: Array<{ id?: unknown; name?: unknown; version?: unknown }>;
  authenticated?: boolean;
  manifest?: { id: string; name: string; version: string };
  service: string;
  status: string;
  versions?: { obsidian?: string; self?: string };
}

interface RawTagsListing {
  tags: ObsidianTag[];
  totalDirectTags?: number;
  totalFileTags?: number;
}

/**
 * Upstream `POST /search/simple/` payload. `match.source` names the subject a
 * span indexes; plugin 5.0.3 and later send it, older builds omit it.
 */
interface RawSimpleSearchHit {
  filename: string;
  matches: RawSimpleSearchMatch[];
  score?: number;
}

interface RawSimpleSearchMatch {
  context: string;
  match: { start: number; end: number; source?: 'filename' | 'content' };
}

/** A text-search span with its `context` offsets resolved and its subject known. */
interface ResolvedSpan {
  context: string;
  match: { start: number; end: number; contextStart: number; contextEnd: number };
  subject: 'body' | 'filename';
}

interface RawStructuredSearchHit {
  filename: string;
  result: unknown;
}

/**
 * A hit of the scoped context fetch: the plugin's per-note JSONLogic context
 * (`getFileMetadataObject`, plugin 5.x), as far as it is read. `path` is not
 * read — the gated `filename` stands in for it — and neither are `links`,
 * `backlinks`, and `unresolvedLinks`, which follow Obsidian's link resolution
 * across the whole vault (`assertNoLinkFields`).
 */
interface RawNoteContextHit {
  filename: string;
  result: {
    content: string;
    frontmatter: Record<string, unknown>;
    stat: { ctime: number; mtime: number; size: number };
    tags: string[];
  };
}

/** A readable note's context, as a scoped JSONLogic search evaluates it. */
type ScopedNote = NoteContext & Pick<RawNoteContextHit['result'], 'stat' | 'tags'>;

/**
 * Most note-body bytes (by `stat.size`) a scoped JSONLogic search holds and
 * evaluates at once, so a broad scope never holds every readable body. Each
 * body is its own `GET /vault/{path}`, so the batch size sets memory, not the
 * number of upstream reads.
 */
const CONTENT_BATCH_BYTES = 32 * 1024 * 1024;

/**
 * Most note-body reads in flight at once, across every search the service
 * runs, so concurrent searches share the bound rather than each taking it.
 * The plugin serves every read from Obsidian's own event loop, so each request
 * in flight queues there; 32 keeps a whole-vault read well inside
 * {@link SCOPED_SEARCH_DEADLINE_MS} without queuing more than that.
 */
const BODY_READ_CONCURRENCY = 32;

/**
 * Wall-clock ceiling on one scoped text or JSONLogic search: its upstream
 * search, every body read with its retries, and the matching or evaluation.
 * One deadline for the whole search, not one per request, so a search over a
 * broad scope answers or fails inside the 60 s an MCP client waits for a
 * response by default.
 */
const SCOPED_SEARCH_DEADLINE_MS = 45_000;

/**
 * Most characters the plugin's `/search/simple/` response may take for the
 * hits of a scoped text search: V8's longest string (2^29 − 24 on 64-bit),
 * where the plugin's `res.json` fails serializing it. `SimpleSearch` counts
 * that response as the plugin writes it, each match's offsets, escaped window,
 * and framing with every hit's filename and score, so a scoped search fails
 * with `context_length_too_large` where the plugin would fail over the
 * readable notes alone, and never holds more matches than such a response.
 */
const SCOPED_TEXT_RESPONSE_CHARS = 2 ** 29 - 24;

/**
 * Run a scoped search under {@link SCOPED_SEARCH_DEADLINE_MS}: `run` gets a
 * signal that aborts with `ctx.signal` or at the deadline, and a failure
 * caused by the deadline alone is replaced by `tooCostly(cause)`.
 */
async function withScopedDeadline<T>(
  ctx: Context,
  tooCostly: (cause: unknown) => Error,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  // A timer rather than `AbortSignal.timeout`, which can fail on a realm mismatch under Bun's stdio transport.
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new DOMException('Scoped search deadline', 'TimeoutError')),
    SCOPED_SEARCH_DEADLINE_MS,
  );
  try {
    return await run(AbortSignal.any([ctx.signal, deadline.signal]));
  } catch (err) {
    if (!deadline.signal.aborted || ctx.signal.aborted) throw err;
    throw tooCostly(err);
  } finally {
    clearTimeout(timer);
  }
}

/** Split `notes`, in order, into runs whose bodies total at most {@link CONTENT_BATCH_BYTES}; a larger note gets a run of its own. */
function contentBatches<T extends { stat: { size: number } }>(notes: readonly T[]): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let bytes = 0;
  for (const note of notes) {
    if (current.length > 0 && bytes + note.stat.size > CONTENT_BATCH_BYTES) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(note);
    bytes += note.stat.size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * How long a stored scoped walk outlives its last read. A scoped text or
 * JSONLogic search reads every readable candidate note, so a walk's later
 * pages are served from the hit list its first page stored rather than
 * searched again.
 */
const WALK_TTL_MS = 5 * 60_000;

/**
 * Most characters all stored walks of both modes hold together, each its key
 * plus its serialized hits; the least recently read goes first.
 */
const WALK_STORE_CHARS = 32 * 1024 * 1024;

/** A text hit with its match locations capped at `maxMatchesPerHit`; a capped hit carries `truncated` and `totalMatches`. */
type ClippedTextHit = TextSearchHit & { totalMatches?: number; truncated?: boolean };

/** A stored walk's payload, by the mode that produced it. */
type WalkHits =
  | { hits: StructuredSearchHit[]; mode: 'jsonlogic' }
  | { hits: ClippedTextHit[]; mode: 'text' }
  | { listings: Map<string, readonly string[]>; mode: 'list' };

/**
 * A scoped walk's full hit list, kept under `id` for the pages after its
 * first. `key` serializes every input besides the mode that the hits depend
 * on; a later page must send the same mode and key.
 */
type StoredWalk = WalkHits & { chars: number; expiresAt: number; id: string; key: string };

/** True when `walk` was stored by a search in `mode`. */
function isWalkOf<M extends WalkHits['mode']>(
  walk: StoredWalk | undefined,
  mode: M,
): walk is StoredWalk & { mode: M } {
  return walk?.mode === mode;
}

/** Size of a JSONLogic walk: its key plus its serialized hits, counted until it passes `limit`. */
function walkChars(key: string, hits: readonly StructuredSearchHit[], limit: number): number {
  let total = key.length;
  for (const hit of hits) {
    if (total > limit) break;
    total += hit.filename.length + JSON.stringify(hit.result).length;
  }
  return total;
}

/**
 * A text walk's hits as it is stored, with its size (its key plus each hit
 * serialized), or `undefined` once the size passes `limit`. Each hit is
 * serialized and parsed back, so a stored context window is a string of its
 * own: the window `SimpleSearch` cuts is a slice of its note body, and on V8
 * and JSC alike a slice keeps the whole body reachable, which the character
 * count would not see. JSONLogic hits need no copy: they arrive from the
 * evaluation worker as copies already.
 */
function storedTextHits(
  key: string,
  hits: readonly ClippedTextHit[],
  limit: number,
): { chars: number; hits: ClippedTextHit[] } | undefined {
  let chars = key.length;
  const copies: ClippedTextHit[] = [];
  for (const hit of hits) {
    const json = JSON.stringify(hit);
    chars += json.length;
    if (chars > limit) return;
    copies.push(JSON.parse(json));
  }
  return { chars, hits: copies };
}

/**
 * A list-notes walk's active folder listings as stored, with its retained
 * character count (key plus every folder path and entry name), or `undefined`
 * once the size passes `limit`. Copies each folder's array so cached snapshots
 * stay immutable.
 */
function storedListWalk(
  key: string,
  listings: ReadonlyMap<string, readonly string[]>,
  limit: number,
): { chars: number; listings: Map<string, readonly string[]> } | undefined {
  let chars = key.length;
  if (chars > limit) return;
  const copy = new Map<string, readonly string[]>();
  for (const [dir, files] of listings) {
    chars += dir.length + 1;
    if (chars > limit) return;
    const entries: string[] = [];
    for (const file of files) {
      chars += file.length + 1;
      if (chars > limit) return;
      entries.push(file);
    }
    copy.set(dir, entries);
  }
  return { chars, listings: copy };
}

/** `hit` with its match locations capped at `cap`. */
function clipMatches(hit: TextSearchHit, cap: number): ClippedTextHit {
  if (hit.matches.length <= cap) return hit;
  return {
    ...hit,
    matches: hit.matches.slice(0, cap),
    truncated: true,
    totalMatches: hit.matches.length,
  };
}

/**
 * The form `pathPrefix` and a hit's filename are compared in: forward slashes
 * with no empty segment and no leading slash, NFC, lower case, a trailing
 * slash kept since it limits the prefix to one folder. Two choices keep every
 * prefix a filename literally starts with a match: NFC runs before the
 * lower-casing, after which a letter could compose with a mark it stands apart
 * from, and `ς` reads as `σ`, since lower-casing a capital sigma picks one by
 * what follows it, which a prefix cuts off. It filters hits the path policy
 * has already passed, and has no part in a scope check.
 */
function prefixForm(path: string): string {
  const slashed = path.replace(/[/\\]+/g, '/').replace(/^\//, '');
  return normalizeNames(slashed, 'NFC').toLowerCase().replaceAll('ς', 'σ');
}

/**
 * Upstream Omnisearch payload. The plugin returns one of these per file; we
 * rename `path` to `filename` on the way out so `PathPolicy.filterReadable`
 * can match the shape, and drop `vault` since this server is single-vault.
 */
interface RawOmnisearchHit {
  basename: string;
  excerpt: string;
  foundWords: string[];
  matches: Array<{ match: string; offset: number }>;
  path: string;
  score: number;
  vault?: string;
}

/** Per-call timeout for the startup probe — covers the 4-tuple TCP handshake + a tiny GET. */
const OMNISEARCH_PROBE_TIMEOUT_MS = 500;

/**
 * Ceiling on the capability probe. It runs only *after* an upstream error has
 * already come back, so it delays a response the caller is waiting on — a
 * diagnostic is not worth another full request timeout.
 */
const CAPABILITY_PROBE_TIMEOUT_MS = 2_000;

/** Holds one read below the limits every request has: `#request` retries it and times it out otherwise. */
export interface RequestLimits {
  /** `false` for a single attempt. */
  retry?: boolean;
  /** Ceiling on each attempt, in ms. */
  timeoutMs?: number;
}

/** Manifest id of the extension that re-adds `/periodic/` on plugin v5.0.2+. */
const PERIODIC_EXTENSION_ID = 'local-rest-api-periodic-notes';

/** First Local REST API version that ships without the built-in `/periodic/` routes. */
const PERIODIC_ROUTES_REMOVED_IN = [5, 0, 2] as const;

const OMNISEARCH_DEFAULT_PORT = '51361';

const NOTE_JSON_ACCEPT = 'application/vnd.olrapi.note+json';
const DOCUMENT_MAP_ACCEPT = 'application/vnd.olrapi.document-map+json';
const JSONLOGIC_CT = 'application/vnd.olrapi.jsonlogic+json';

/**
 * The header naming the markdown-patch format a request speaks, sent on every
 * request whose shape depends on it: section-targeted PATCHes and the document
 * map. Which value goes out is negotiated per plugin install
 * (`#markdownPatchFormat`), and stating it rather than inheriting the plugin's
 * default keeps a future default flip from moving the format underneath this
 * client. Plugin v4.x predates the header and ignores it.
 */
const MARKDOWN_PATCH_VERSION_HEADER = 'Markdown-Patch-Version';

/** Content type of a markdown-patch 2.0 JSON instruction body. */
const PATCH_INSTRUCTION_CT = 'application/vnd.olrapi.patch-instruction+json';

/** Delimiter joining ancestor headings into a single PATCH heading target. */
const HEADING_DELIMITER = '::';

/**
 * Methods safe to retry on transient errors. POST/PATCH are excluded — a
 * successful upstream write with a lost response would double-apply on retry
 * (duplicate `append`, re-run Obsidian command). So is MOVE: with no answer, the
 * first one can still be waiting in Obsidian.
 */
const RETRY_SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'PUT', 'DELETE']);

/**
 * Wall-clock budget every Local REST API request one tool or resource call
 * makes shares: each attempt, each backoff, and each request the call chains
 * (a write's size reads, a patch's note reads, a folder walk). The budget is
 * this or `OBSIDIAN_REQUEST_TIMEOUT_MS`, whichever is longer, so a call against
 * a stalled or slow plugin settles inside the 60 s an MCP client waits by
 * default, and a timeout an operator raised past it is never undercut.
 */
const CALL_DEADLINE_MS = 45_000;

/** The recovery hint every `obsidian_timeout` carries inline, for the reason `classifyFetchRejection` gives. */
const TIMEOUT_HINT = `Obsidian may be busy or not responding. Retry a read as it is; a write may have been applied, or may still be once Obsidian answers again, so read the note before repeating one, and again if it is unchanged. If it keeps timing out, check that Obsidian responds, or raise OBSIDIAN_REQUEST_TIMEOUT_MS (a value above ${CALL_DEADLINE_MS / 1000} s also extends the ${CALL_DEADLINE_MS / 1000} s budget the requests of one call share).`;

/** The recovery hint of an `obsidian_timeout` that ended a wait for a note's turn. */
const TURN_TIMEOUT_HINT =
  'Repeat the call as it is. If it keeps waiting, an earlier edit of this note is stuck: check that Obsidian responds, and send fewer edits of one note at a time.';

/**
 * How many times an edit is re-applied to the file as it stands after the
 * plugin refuses its `PUT` because the file changed since it was read. A note
 * another program writes more often than that fails `conflict`.
 */
const MAX_REAPPLIES = 3;

/**
 * What a whole-file `PUT` requires of the file before it writes: `create`,
 * that nothing is there (`If-None-Match: *`); `etag`, that the file is still
 * the one with this entity tag (`If-Match`, quotes included). Plugins before
 * 5.5.0 ignore both headers and write.
 */
type PutPrecondition = { create: true } | { etag: string };

/** An edit `editNote` finished with: what the attempt it reports did, and to what. */
export interface AppliedEdit<E> {
  /**
   * The file opens with a byte-order mark, and still does after the write. The
   * edit was not given it and note JSON leaves it out, so a size computed from
   * either is {@link BYTE_ORDER_MARK_BYTES} short.
   */
  byteOrderMark: boolean;
  /** What the edit function returned for the attempt that was written, or that had nothing to change. */
  edit: E;
  /**
   * The note JSON of the text that was edited. Absent when the edit was applied
   * to a later read of the file, which leaves that copy's frontmatter and tags
   * stale: read the note again for them.
   */
  note?: NoteJson;
  /** Byte size of the note that attempt edited. */
  previousSizeInBytes: number;
  /** False when the edit changed nothing, so nothing was sent. */
  written: boolean;
}

/** A section write that went through. */
export interface SectionWrite {
  currentSizeInBytes: number;
  /** A link to the ID of the block written opens another place in Obsidian (`BlockReference`). False for every other section. */
  linkedElsewhere: boolean;
  /** The note's names that differ only in letter case from the property the write created. Empty for every other write. */
  otherSpellings: string[];
  previousSizeInBytes: number;
  /** The section written: the full `Parent::Child` path of a heading sent as a bare leaf name, the new locator after a rename, otherwise the locator as sent. */
  sectionTarget: string;
}

/** A file `moveNote` moved. Both paths are in the vault's own spelling. */
export interface MovedNote {
  /** Other notes that linked to the file before the move. Links in canvases are not counted. */
  linkingNoteCount: number;
  links: MovedLinks;
  /** Where Obsidian put the file. */
  path: string;
  previousPath: string;
}

/**
 * What is known about the links to a file after its move: `updated`, as many
 * notes link to the new path as linked to the old one; `incomplete`, only
 * `noteCount` of them do; `unknown`, the count failed; `pending`, the file
 * moved but the request got no successful answer, so Obsidian may still be
 * asking whether to update them.
 */
export type MovedLinks =
  | { state: 'updated' }
  | { state: 'incomplete'; noteCount: number }
  | { state: 'unknown' }
  | { state: 'pending' };

/** Part of a call's budget a `MOVE` leaves unused, so the call can still find out where the file is when it gets no answer. */
const MOVE_CHECK_RESERVE_MS = 5_000;

/** How long after a move its linking notes are counted again. Obsidian indexes the rewritten links a moment later. */
const LINK_RECOUNT_MS = 2_000;

/** First Local REST API version with the `MOVE` method. */
const MOVE_ADDED_IN = [4, 1, 0] as const;

/** One read of a file an edit is applied to, with the note JSON when it holds the same text. */
interface EditableText extends FileText {
  note?: NoteJson;
}

/** What a write the plugin applies needs of the file it changes, past being text. */
interface WriteNeeds {
  /** Fail `note_missing` when there is no file, rather than leave the write to create it. */
  mustExist?: boolean;
}

/** A byte-order mark as one character of text, and its size on disk. */
const BYTE_ORDER_MARK = '\ufeff';
export const BYTE_ORDER_MARK_BYTES = 3;

/**
 * Codes a TLS stack reports when it refuses the server's certificate. Both
 * runtimes use OpenSSL's names. The first four were each produced on Bun 1.4.0
 * and Node 26.5.0 (a self-signed leaf, an untrusted issuer, a SAN mismatch, an
 * expired leaf); the rest are the same verifier's documented neighbours.
 */
const CERTIFICATE_REJECTION_CODES: ReadonlySet<string> = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
]);

/**
 * Codes for a connection that failed before any response. Node reports errno
 * names plus undici's own (`UND_ERR_SOCKET` is a socket closed with no bytes);
 * Bun reports a refused connection as the non-errno `ConnectionRefused` and the
 * others by errno name. Refused, host-not-found, and reset were produced on
 * both runtimes; the unreachable-network and connect-timeout codes are the same
 * failure reached over a route that drops packets instead of refusing them.
 */
const CONNECTION_FAILURE_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ConnectionRefused',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNRESET',
  'UND_ERR_SOCKET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/**
 * Route prefixes that address a note. An error on one of these echoes the
 * caller's note under `data.path`; no other route carries a vault path.
 */
const NOTE_ROUTE_PREFIXES = ['/vault/', '/open/', '/active/', '/periodic/'] as const;

export class ObsidianService {
  readonly #config: ServerConfig;
  readonly #dispatcher: Dispatcher;
  readonly #fetch: ObsidianFetch;
  readonly #policy: PathPolicy;
  readonly #omnisearchUrl: string;

  /**
   * Memoized capability probe, consulted only when an error response is
   * ambiguous without it. Holds the in-flight promise so concurrent failures
   * share one request; a failed probe is evicted so a later failure can try
   * again rather than inheriting a transient outage forever.
   */
  #capabilities: Promise<VaultStatus | undefined> | undefined;

  /**
   * The markdown-patch format the installed plugin speaks, read once from its
   * capability report. Holds the in-flight promise, with the call it runs
   * under, so concurrent writes share one read; a failed read is evicted so
   * the next write tries again.
   */
  #patchFormat: { format: Promise<PatchFormat>; owner: Context } | undefined;

  /** Stored scoped text, JSONLogic, and list-notes walks by id, least recently read first. */
  readonly #walks = new Map<string, StoredWalk>();
  #walkChars = 0;

  /**
   * The queue every note-body read of a scoped text or JSONLogic search waits
   * in, so {@link BODY_READ_CONCURRENCY} bounds the reads in flight across
   * concurrent searches rather than per search.
   */
  readonly #bodyReads = createPacer({
    name: 'obsidian-note-bodies',
    maxConcurrent: BODY_READ_CONCURRENCY,
  });

  /**
   * When each call's request budget ({@link CALL_DEADLINE_MS}) runs out, as an
   * epoch time, keyed by the call's `Context` — the one object every handler
   * hands each service method it calls. Armed by the call's first request, or
   * its first wait for a turn; the entry goes with the context.
   */
  readonly #callDeadlines = new WeakMap<Context, number>();

  /**
   * One writing call at a time per note, across every session this service
   * serves (`withTurn`). A wait counts against the call's budget.
   */
  readonly #turns = new NoteTurns({
    expired: () => this.#turnTimeoutError(),
    remainingMs: (ctx) => this.#callRemainingMs(ctx),
  });

  /**
   * @param config - Validated server config (api key, base URL, TLS, timeouts).
   * @param fetchImpl - Optional fetch override for tests. Defaults to undici's
   *   `fetch`, which honors the constructed TLS dispatcher in production.
   */
  constructor(config: ServerConfig, fetchImpl?: ObsidianFetch) {
    this.#config = config;
    this.#policy = new PathPolicy(config);
    this.#omnisearchUrl = deriveOmnisearchUrl(config);
    /**
     * Node honors this dispatcher option and ignores the per-request `tls` one;
     * Bun's `fetch` does the reverse. Both are sent on every request (see
     * `#tlsInit`), so one code path covers both runtimes with no runtime sniff.
     *
     * The dispatcher's own `headersTimeout` / `bodyTimeout` are off (`0`): Bun
     * ignores both, and on Node they would race the request timer
     * (`withRequestTimer`), the one clock either runtime honors, with an untyped
     * error of their own — undici's 300 s defaults included, under a timeout an
     * operator raised past them.
     */
    this.#dispatcher = new Agent({
      connect: { rejectUnauthorized: config.verifySsl },
      headersTimeout: 0,
      bodyTimeout: 0,
    });
    this.#fetch = fetchImpl ?? (undiciFetch as ObsidianFetch);
  }

  /** Path-policy accessor for tools that filter results or check scope themselves. */
  get policy(): PathPolicy {
    return this.#policy;
  }

  /** Resolved Omnisearch URL (derived from baseUrl or OBSIDIAN_OMNISEARCH_URL override). */
  get omnisearchUrl(): string {
    return this.#omnisearchUrl;
  }

  /**
   * Close the undici dispatcher, releasing its keep-alive sockets to the Local
   * REST API and Omnisearch, after rejecting the note-body reads still queued
   * and the writing calls still waiting for a note's turn.
   * Wired through `createApp({ teardown })`; waits for in-flight requests to
   * settle rather than aborting them.
   *
   * Bun resolves `undici` to a built-in shim whose `Agent` is an inert object
   * with no `close` — Bun's `fetch` pools sockets itself and ignores the
   * dispatcher — so there is nothing to release there.
   */
  async close(): Promise<void> {
    this.#bodyReads.dispose();
    this.#turns.dispose();
    this.#walks.clear();
    this.#walkChars = 0;
    const dispatcher: Partial<Pick<Dispatcher, 'close'>> = this.#dispatcher;
    await dispatcher.close?.();
  }

  // ── Status ───────────────────────────────────────────────────────────────

  /**
   * The plugin's root capability report: reachability, versions, manifest, and
   * the registered API extensions.
   *
   * Sent authenticated. `GET /` never 401s — it answers `200` either way and
   * self-reports `authenticated`, which is a direct string comparison against
   * the configured key upstream — so the misconfigured-key case still returns
   * the full reachability payload with `authenticated: false` rather than
   * throwing. `apiExtensions` appears only on the authenticated response,
   * which is why the request carries the key at all.
   */
  async getStatus(ctx: Context): Promise<VaultStatus> {
    const res = await this.#request(ctx, '/', { method: 'GET' });
    return normalizeVaultStatus((await res.json()) as RawVaultStatus);
  }

  // ── Notes ────────────────────────────────────────────────────────────────

  async getNoteContent(ctx: Context, target: NoteTarget): Promise<string> {
    if (target.type === 'path') {
      this.#policy.assertReadable(target.path, target.resolvedFrom);
      const url = this.#targetToPath(target);
      const res = await this.#request(ctx, url, {
        method: 'GET',
        headers: { Accept: 'text/markdown' },
        noteRead: true,
      });
      return await res.text();
    }
    /**
     * Non-path target with restrictions: route via JSON to learn the resolved
     * path, gate it, then return the content. Costs a single JSON fetch
     * instead of the markdown one — only paid by users who configured a path
     * scope.
     */
    if (!this.#policy.isUnrestricted) {
      const note = await this.getNoteJson(ctx, target);
      return note.content;
    }
    const url = this.#targetToPath(target);
    const res = await this.#request(ctx, url, {
      method: 'GET',
      headers: { Accept: 'text/markdown' },
    });
    return await res.text();
  }

  async getNoteJson(ctx: Context, target: NoteTarget): Promise<NoteJson> {
    if (target.type === 'path') {
      this.#policy.assertReadable(target.path, target.resolvedFrom);
    }
    const note = await this.#rawGetNoteJson(ctx, target);
    if (target.type !== 'path') {
      const pinned = this.pinTarget(target, note.path);
      this.#policy.assertReadable(pinned.path, pinned.resolvedFrom);
    }
    return withOwnMetadata(note);
  }

  /**
   * `getNoteJson` for a caller that returns the note's text, or anything read
   * out of it. Fails `not_text` for a file that isn't text, after one download:
   * a file outside `.md` is read as bytes first, since its JSON is over twice
   * the size. An `active` or `periodic` target is judged by the JSON that
   * resolves it.
   */
  async getTextNote(ctx: Context, target: NoteTarget): Promise<NoteJson> {
    if (target.type === 'path') {
      await this.#assertShowsText(ctx, target);
      return await this.getNoteJson(ctx, target);
    }
    const note = await this.getNoteJson(ctx, target);
    const traits = textTraits(note.content);
    if (refusesRead(note.path, traits)) throw notTextError(note.path, traits, 'read');
    return note;
  }

  /**
   * A file's text straight from disk, `not_text` when it isn't text. Bytes that
   * don't decode come back as U+FFFD. The one read that answers for a file
   * Obsidian does not index.
   */
  async getTextContent(ctx: Context, target: NoteTarget): Promise<string> {
    if (target.type !== 'path') return (await this.getTextNote(ctx, target)).content;
    this.#policy.assertReadable(target.path, target.resolvedFrom);
    const { bytes, traits } = await this.#readBytes(ctx, target);
    if (refusesRead(target.path, traits)) throw notTextError(target.path, traits, 'read');
    return decodeText(bytes);
  }

  /** Gate a path for reading, and fail `not_text` when its bytes aren't text. A `.md` file is not asked about. */
  async #assertShowsText(ctx: Context, target: PathTarget): Promise<void> {
    this.#policy.assertReadable(target.path, target.resolvedFrom);
    if (isMdPath(target.path)) return;
    const { traits } = await this.#readBytes(ctx, target);
    if (refusesRead(target.path, traits)) throw notTextError(target.path, traits, 'read');
  }

  /**
   * Pin `target` to the note it names right now. A path target comes back as
   * sent; an `active` or `periodic` target is resolved upstream (read-gated)
   * and comes back as a path target for that note, so every later call acts on
   * the same file however the target moves in between.
   */
  async resolveTarget(ctx: Context, target: NoteTarget): Promise<PathTarget> {
    if (target.type === 'path') return target;
    return this.pinTarget(target, (await this.getNoteJson(ctx, target)).path);
  }

  /**
   * Pin `target` and gate write scope before any pre-read. A path target is
   * gated with zero upstream calls; an `active` or `periodic` target resolves
   * once (read-gated) and is write-gated under its `resolvedFrom` label so a
   * denial never leaks the resolved path. When that one read already shows a
   * file no edit can take, the target carries it as `binary`.
   */
  async resolveWritableTarget(ctx: Context, target: NoteTarget): Promise<PathTarget> {
    if (target.type === 'path') {
      this.#policy.assertWritable(target.path, target.resolvedFrom);
      return target;
    }
    const note = await this.getNoteJson(ctx, target);
    const pinned = this.pinTarget(target, note.path);
    this.#policy.assertWritable(pinned.path, pinned.resolvedFrom);
    // Only the NUL is sure here: a U+FFFD in the text may have been written there.
    const { nul } = textTraits(note.content);
    return refusesEdit(note.path, { nul, validUtf8: true }) ? { ...pinned, binary: true } : pinned;
  }

  /**
   * `target` as a path target for `path`, the note a read of `target` returned.
   * A path target already names its note and comes back as sent. A pinned
   * `active` / `periodic` target carries the target's label as `resolvedFrom`,
   * the identifier `no_active_file` and `periodic_not_found` use, so a
   * `path_forbidden` denial on it names the target rather than the note.
   */
  pinTarget(target: NoteTarget, path: string): PathTarget {
    if (target.type === 'path') return target;
    return { type: 'path', path, resolvedFrom: displayPath(this.#targetToPath(target)) };
  }

  /**
   * The note's headings, block ids, and frontmatter field names. An `active` /
   * `periodic` target is resolved once (read-gated, a denial named by the
   * target's label) and the map read from the resolved `/vault/` path, which
   * the plugin's `/active/` and `/periodic/…` routes delegate to anyway, so the
   * map describes the note the resolution returned even if the target moves.
   * Fails `not_text` for a file that isn't text, before the plugin parses it.
   */
  async getDocumentMap(ctx: Context, target: NoteTarget): Promise<DocumentMap> {
    if (target.type !== 'path') {
      const { path } = await this.getTextNote(ctx, target);
      return this.#rawGetDocumentMap(ctx, this.pinTarget(target, path));
    }
    await this.#assertShowsText(ctx, target);
    return this.#rawGetDocumentMap(ctx, target);
  }

  // ── Writes ───────────────────────────────────────────────────────────────

  /**
   * Run `work` as the only writing call on the notes at `paths`, after the ones
   * ahead of it. A tool wraps everything from the read its write is based on to
   * its last read, size checks included; pin an `active` or `periodic` target
   * first (`resolveWritableTarget`), so the turn has a path. Pass every path the
   * call writes at once.
   *
   * The write methods below take the turn themselves, and run in the one `ctx`
   * already holds when a tool took it. Waiting spends the call's budget: a call
   * whose budget ends first fails `obsidian_timeout` with nothing sent, and a
   * cancelled one rejects at once.
   */
  withTurn<T>(ctx: Context, paths: readonly string[], work: () => Promise<T>): Promise<T> {
    return this.#turns.run(ctx, paths, work);
  }

  /**
   * Change a note's text: take its turn, read it, apply `edit`, and `PUT` the
   * result, which the plugin (5.5.0 and later) accepts only while the file is
   * still the one that was read. When it is not, the file is read again and
   * `edit` applied to that text, up to {@link MAX_REAPPLIES} times, then the
   * call fails `conflict`.
   *
   * `edit` is pure: it may run several times, and the call reports the attempt
   * that was written. Its `content` equal to the text it was given means there
   * is nothing to write, and nothing is sent. What it throws ends the call with
   * nothing written by that attempt.
   */
  async editNote<E extends { content: string }>(
    ctx: Context,
    target: PathTarget,
    edit: (text: string) => E,
  ): Promise<AppliedEdit<E>> {
    this.#policy.assertWritable(target.path, target.resolvedFrom);
    return await this.withTurn(ctx, [target.path], async () =>
      this.#writeEdit(ctx, target, await this.#readForEdit(ctx, target), edit),
    );
  }

  /**
   * `editNote` from its first read on, for a caller that holds the turn and has
   * made that read. A byte-order mark goes back in front of what is written: a
   * text body gets it twice, since the plugin's body parser drops the first.
   * Pass `unindexed` for a file Obsidian's index leaves out.
   */
  async #writeEdit<E extends { content: string }>(
    ctx: Context,
    target: PathTarget,
    first: EditableText,
    edit: (text: string) => E,
    opts: { unindexed?: boolean } = {},
  ): Promise<AppliedEdit<E>> {
    const unindexed = opts.unindexed === true;
    let read = first;
    for (let reapplies = 0; ; reapplies++) {
      const applied = edit(read.text);
      const result = {
        byteOrderMark: read.byteOrderMark,
        edit: applied,
        ...(read.note ? { note: read.note } : {}),
        previousSizeInBytes: read.sizeInBytes,
      };
      if (applied.content === read.text) return { ...result, written: false };
      const mark = read.byteOrderMark ? BYTE_ORDER_MARK.repeat(unindexed ? 1 : 2) : '';
      const written = await this.#putNote(ctx, target, mark + applied.content, {
        unindexed,
        ...(read.etag !== undefined ? { precondition: { etag: read.etag } } : {}),
      });
      if (written) return { ...result, written: true };
      if (reapplies === MAX_REAPPLIES) throw this.#editConflict(target.path);
      read = await this.#rereadForEdit(ctx, target);
    }
  }

  /**
   * Run a write the plugin applies to the file as it stands (an append, a
   * section write) in the note's turn, after `#readForWrite` and before a read of
   * the size it left. `write` is given that first read, `null` when there was no
   * file. With `mustExist`, no file fails `note_missing` before anything is
   * written.
   */
  async measureWrite<T>(
    ctx: Context,
    target: PathTarget,
    write: (before: FileText) => Promise<T>,
    needs: WriteNeeds & { mustExist: true },
  ): Promise<{ currentSizeInBytes: number; previousSizeInBytes: number; result: T }>;
  async measureWrite<T>(
    ctx: Context,
    target: PathTarget,
    write: (before: FileText | null) => Promise<T>,
  ): Promise<{ currentSizeInBytes: number; previousSizeInBytes: number | null; result: T }>;
  async measureWrite<T>(
    ctx: Context,
    target: PathTarget,
    write: (before: FileText) => Promise<T>,
    needs?: WriteNeeds,
  ): Promise<{ currentSizeInBytes: number; previousSizeInBytes: number | null; result: T }> {
    this.#policy.assertWritable(target.path, target.resolvedFrom);
    return await this.withTurn(ctx, [target.path], async () => {
      const before = await this.#readForWrite(ctx, target, needs);
      const result = await write(before as FileText);
      return {
        result,
        previousSizeInBytes: before?.sizeInBytes ?? null,
        currentSizeInBytes: await this.getSize(ctx, target),
      };
    });
  }

  /*
   * The first read inside a turn: `#readForWrite` ahead of a write the plugin
   * applies, `#readForEdit` ahead of an edit this server writes back. Both read
   * the file's bytes where its text can't settle whether an edit may touch it,
   * and refuse it (`not_text`) before anything is written. So does the read
   * after a refused `PUT` (`#rereadForEdit`).
   */

  /**
   * The file a write the plugin applies is about to change, read from disk, or
   * `null` when there is none. The plugin decodes the file as UTF-8 and writes
   * all of it back, `.md` or not, so this comes before any such write, in the
   * turn the write runs in. Throws `not_text` for a file that would not survive
   * it.
   *
   * Read from disk, so on a case-insensitive filesystem it finds the file under
   * any spelling of its name.
   */
  async #readForWrite(
    ctx: Context,
    target: PathTarget,
    needs: WriteNeeds = {},
  ): Promise<FileText | null> {
    try {
      return await this.#readEditable(ctx, target);
    } catch (err) {
      if (needs.mustExist || !isNoteMissing(err)) throw err;
      return null;
    }
  }

  /**
   * The text `editNote` starts from. The note JSON is read either way: it alone
   * answers by exact path, letter case included. For `.md` it comes first and
   * is all there is to read, unless its text holds a U+FFFD, which only the
   * bytes can tell from a byte that did not decode. For any other file the bytes
   * come first, so a large binary file is never asked for as JSON.
   */
  async #readForEdit(ctx: Context, target: PathTarget): Promise<EditableText> {
    if (!isMdPath(target.path)) {
      const file = await this.#readEditable(ctx, target);
      return withSameNote(file, await this.getNoteJson(ctx, target));
    }
    const note = await this.getNoteJson(ctx, target);
    if (!textTraits(note.content).validUtf8) {
      return withSameNote(await this.#readEditable(ctx, target), note);
    }
    return {
      byteOrderMark: false,
      note,
      text: note.content,
      sizeInBytes: Buffer.byteLength(note.content, 'utf8'),
      ...(note.version !== undefined ? { etag: `"${note.version}"` } : {}),
    };
  }

  /**
   * The file as it stands on disk after a refused `PUT`, with the entity tag of
   * those bytes. Not the note JSON: it serves Obsidian's cached text, which lags
   * a write from outside, and its `version` hashes that text, while `If-Match`
   * is checked against the bytes, so on a file with a byte-order mark it never
   * matches. An answer without a tag fails `conflict`, since a `PUT` without one
   * would overwrite whatever changed the file.
   */
  async #rereadForEdit(ctx: Context, target: PathTarget): Promise<EditableText> {
    const file = await this.#readEditable(ctx, target);
    if (file.etag === undefined) throw this.#editConflict(target.path);
    return file;
  }

  /** The file on disk as text an edit can write back; `not_text` when it can't. */
  async #readEditable(ctx: Context, target: PathTarget): Promise<FileText> {
    if (target.binary) {
      throw notTextError(target.path, { nul: true, validUtf8: true }, 'edit');
    }
    const { bytes, etag, traits } = await this.#readBytes(ctx, target);
    if (refusesEdit(target.path, traits)) throw notTextError(target.path, traits, 'edit');
    return {
      byteOrderMark: traits.byteOrderMark && !isMdPath(target.path),
      sizeInBytes: bytes.byteLength,
      text: decodeText(bytes),
      ...(etag?.startsWith('"') ? { etag } : {}),
    };
  }

  /** The file's bytes as they are on disk, what they say about it, and their entity tag as sent. */
  async #readBytes(
    ctx: Context,
    target: PathTarget,
  ): Promise<{
    bytes: Uint8Array;
    etag: string | null;
    traits: TextTraits & { byteOrderMark: boolean };
  }> {
    const res = await this.#request(ctx, this.#targetToPath(target), {
      method: 'GET',
      headers: { Accept: 'text/markdown' },
      noteRead: true,
    });
    const bytes = new Uint8Array(await res.arrayBuffer());
    return { bytes, etag: res.headers.get('etag'), traits: byteTraits(bytes) };
  }

  /**
   * One whole-file `PUT`, retries included. `false` when the plugin refused it
   * because `precondition` does not hold, with nothing written.
   *
   * A refusal of a retry is ambiguous: an earlier attempt that got no answer may
   * have written the file, which then fails the precondition it was built on.
   * The file decides. Holding exactly this content, the write is done; holding
   * anything else, it fails `conflict` saying the write may have applied, and is
   * never sent again, since repeating an edit that did apply doubles it.
   *
   * `unindexed` is for a file on disk that Obsidian's index leaves out. A text
   * body goes through the index, so 5.4.0 and later refuse one there; a binary
   * body goes to the disk on every version, and holds the content byte for byte.
   */
  async #putNote(
    ctx: Context,
    target: PathTarget,
    content: string,
    opts: { precondition?: PutPrecondition; unindexed?: boolean } = {},
  ): Promise<boolean> {
    const { precondition } = opts;
    let attempts = 0;
    const res = await this.#request(ctx, this.#targetToPath(target), {
      method: 'PUT',
      headers: {
        'Content-Type': opts.unindexed ? 'application/octet-stream' : 'text/markdown',
        ...(precondition === undefined
          ? {}
          : 'create' in precondition
            ? { 'If-None-Match': '*' }
            : { 'If-Match': precondition.etag }),
      },
      body: content,
      onAttempt: () => {
        attempts++;
      },
      ...(precondition ? { preconditionOk: true } : {}),
    });
    if (res.status !== 412) return true;
    if (attempts === 1) return false;
    if (await this.#holds(ctx, target, storedText(content))) return true;
    throw conflict(
      `An earlier attempt at this write of ${target.path} failed without saying whether it applied, and the file now holds something else. The edit may already have been applied.`,
      { path: target.path, reason: 'conflict' },
    );
  }

  /**
   * True when the file at `target` holds exactly `text`, a leading byte-order
   * mark on either left out of it; a file that is gone holds nothing.
   */
  async #holds(ctx: Context, target: PathTarget, text: string): Promise<boolean> {
    try {
      const { bytes } = await this.#readBytes(ctx, target);
      return decodeText(bytes) === (text.startsWith(BYTE_ORDER_MARK) ? text.slice(1) : text);
    } catch (err) {
      if (isNoteMissing(err)) return false;
      throw err;
    }
  }

  /** The failure of an edit the file kept changing under. Nothing of it was written. */
  #editConflict(path: string): McpError {
    return conflict(
      `Another program kept changing ${path} while this edit was being applied, so nothing was written.`,
      { path, reason: 'conflict' },
    );
  }

  /**
   * Write a whole note, creating it when it is absent. With `create`, the write
   * is refused with `file_exists` when a file turned up at the path since the
   * caller looked; plugins before 5.5.0 cannot check, and overwrite it. Pass
   * `unindexed` to overwrite a file on disk that Obsidian's index leaves out.
   * Fails `reserved_name` for a new file the plugin cannot create.
   */
  async writeNote(
    ctx: Context,
    target: NoteTarget,
    content: string,
    contentType: 'markdown' | 'json' = 'markdown',
    opts?: { create?: boolean; unindexed?: boolean },
  ): Promise<void> {
    const safe = await this.#gateAsWrite(ctx, target);
    const text = contentType === 'json' ? textOfJson(content, safe.path) : content;
    await this.withTurn(ctx, [safe.path], async () => {
      const written = await namingReservedName(safe.path, this.#policy, () =>
        this.#putNote(ctx, safe, text, {
          unindexed: opts?.unindexed === true,
          ...(opts?.create ? { precondition: { create: true } } : {}),
        }),
      );
      if (!written) {
        throw conflict(`Note '${safe.path}' already exists.`, {
          path: safe.path,
          reason: 'file_exists',
        });
      }
    });
  }

  /**
   * Append to the end of a note, creating it when it is absent. The content
   * goes on a line of its own: a file that does not end in a line break gets one.
   *
   * The plugin appends to the file its index holds. Where the index holds none,
   * 5.0.0 and earlier replace the one on disk with the content alone, and every
   * version drops a byte-order mark. So a caller that has read the file passes
   * it as `before`, with `unindexed` when Obsidian's index leaves it out, and in
   * those two cases the whole file is written back with the content added.
   * Fails `reserved_name` for a new file the plugin cannot create.
   */
  async appendToNote(
    ctx: Context,
    target: NoteTarget,
    content: string,
    contentType: 'markdown' | 'json' = 'markdown',
    opts?: { before: FileText | null; unindexed: boolean },
  ): Promise<void> {
    const safe = await this.#gateAsWrite(ctx, target);
    const text = contentType === 'json' ? textOfJson(content, safe.path) : content;
    await this.withTurn(ctx, [safe.path], async () => {
      if (opts?.before && (opts.unindexed || opts.before.byteOrderMark)) {
        const added = storedText(text);
        const append = (held: string) => ({
          content: `${held}${held.endsWith('\n') ? '' : '\n'}${added}`,
        });
        await this.#writeEdit(ctx, safe, opts.before, append, { unindexed: opts.unindexed });
        return;
      }
      await namingReservedName(safe.path, this.#policy, () =>
        this.#request(ctx, this.#targetToPath(safe), {
          method: 'POST',
          headers: { 'Content-Type': 'text/markdown' },
          body: text,
        }),
      );
    });
  }

  /**
   * Write one section of a note that exists, and report the note's size on
   * either side. The plugin applies a heading or block write (`patchNote`). A
   * property is changed here (`editProperty`) and the note written back, since
   * the plugin rewrites the whole YAML block for one, as is a block the plugin
   * would edit wrongly (`#patchBlock`), so those writes can also fail `conflict`.
   */
  async writeSection(
    ctx: Context,
    target: PathTarget,
    content: string,
    instruction: PatchInstruction,
  ): Promise<SectionWrite> {
    if (instruction.targetType === 'frontmatter') {
      return await this.#writeProperty(ctx, target, content, instruction);
    }
    const { result, ...sizes } = await this.measureWrite(
      ctx,
      target,
      () => this.#patchPinned(ctx, target, content, instruction),
      { mustExist: true },
    );
    return { ...result, otherSpellings: [], ...sizes };
  }

  /** `writeSection` on a property. */
  async #writeProperty(
    ctx: Context,
    target: PathTarget,
    content: string,
    instruction: PatchInstruction,
  ): Promise<SectionWrite> {
    const { operation, target: key } = instruction;
    const create = instruction.createTargetIfMissing === true;
    const value =
      instruction.contentType === 'json' ? parseJsonContent(content, target.path) : content;
    const { edit, previousSizeInBytes, currentSizeInBytes } = await this.measureEdit(
      ctx,
      target,
      (text) => {
        if (create) assertTakesMarkdown(target.path, text);
        const op = operation === 'replace' ? 'set' : operation;
        const edited = editProperty(text, key, { op, value, create });
        if (edited.ok) return edited;
        throw propertyError(target.path, instruction, edited);
      },
    );
    const { otherSpellings } = edit;
    return {
      sectionTarget: key,
      otherSpellings,
      linkedElsewhere: false,
      previousSizeInBytes,
      currentSizeInBytes,
    };
  }

  /**
   * Rename or delete a heading or a block of a note that exists. Every plugin
   * version gets the same edit of the note's text (`changeSection`), written
   * back, so this can also fail `conflict`. `joined` and `cutsComment` are what
   * a delete did to the text around the section (`ChangedSection`).
   */
  async changeSection(
    ctx: Context,
    target: PathTarget,
    section: ChangeableSection,
    change: SectionChange,
  ): Promise<SectionWrite & { cutsComment: boolean; joined: boolean }> {
    const { edit, previousSizeInBytes, currentSizeInBytes } = await this.measureEdit(
      ctx,
      target,
      (text) => {
        const changed = changeSection(text, section, change);
        if (changed.ok) return changed;
        throw sectionRefused(target.path, section, change, changed);
      },
    );
    const { cutsComment, joined, target: sectionTarget } = edit;
    return {
      sectionTarget,
      otherSpellings: [],
      linkedElsewhere: false,
      cutsComment,
      joined,
      previousSizeInBytes,
      currentSizeInBytes,
    };
  }

  /**
   * `editNote` and the note's size after it, in one turn, so both sizes are this
   * edit's own. Nothing is asked about the size of a note left as it was.
   */
  async measureEdit<E extends { content: string }>(
    ctx: Context,
    target: PathTarget,
    edit: (text: string) => E,
  ): Promise<AppliedEdit<E> & { currentSizeInBytes: number }> {
    return await this.withTurn(ctx, [target.path], async () => {
      const applied = await this.editNote(ctx, target, edit);
      return {
        ...applied,
        currentSizeInBytes: applied.written
          ? await this.getSize(ctx, target)
          : applied.previousSizeInBytes,
      };
    });
  }

  /**
   * Apply a section-targeted PATCH in the markdown-patch format the plugin
   * speaks: a 2.0 JSON instruction on Local REST API 5.x and later, 1.x
   * request headers on 4.x and for the table-row writes 2.0 cannot express
   * (`#wireFormat`). Returns the section locator the edit was actually
   * applied to — identical to `instruction.target` unless a bare heading leaf
   * was expanded to its full `Parent::Child` path (see `#resolveHeadingTarget`),
   * which callers echo back so an agent can see where the write landed.
   *
   * A property is written to the note's text (`#writeProperty`), and so is a
   * block the plugin would edit wrongly (`#patchBlock`).
   *
   * A heading write placed by a heading the note has is checked against the
   * note's link definitions first (`#refuseDroppedDefinition`). Every step
   * that needs the note's text shares one read of it: the one
   * `#headingIndex` made, or else one made on first need.
   */
  async patchNote(
    ctx: Context,
    target: NoteTarget,
    content: string,
    instruction: PatchInstruction,
  ): Promise<string> {
    const safe = await this.#gateAsWrite(ctx, target);
    if (instruction.targetType === 'frontmatter') {
      return (await this.#writeProperty(ctx, safe, content, instruction)).sectionTarget;
    }
    const { sectionTarget } = await this.withTurn(ctx, [safe.path], () =>
      this.#patchPinned(ctx, safe, content, instruction),
    );
    return sectionTarget;
  }

  /** A heading or block write on a gated target whose turn is held. */
  async #patchPinned(
    ctx: Context,
    safe: PathTarget,
    content: string,
    instruction: PatchInstruction,
  ): Promise<Pick<SectionWrite, 'linkedElsewhere' | 'sectionTarget'>> {
    if (instruction.targetType === 'block' && instruction.contentType !== 'json') {
      const linkedElsewhere = await this.#patchBlock(ctx, safe, content, instruction);
      return { sectionTarget: instruction.target, linkedElsewhere };
    }
    const url = this.#targetToPath(safe);
    const format = await this.#wireFormat(ctx, safe, instruction);
    const {
      target: resolvedTarget,
      wireTarget,
      note,
      anchored,
    } = await this.#resolveHeadingTarget(ctx, safe, instruction, format);
    const resolved = { ...instruction, target: resolvedTarget };
    let read: Promise<string> | undefined;
    const readNote = (): Promise<string> => {
      read ??=
        note === undefined
          ? this.#rawGetNoteJson(ctx, safe).then((json) => json.content)
          : Promise.resolve(note);
      return read;
    };
    if (format === '1') {
      if (anchored) this.#refuseDroppedDefinition(safe, resolved, await readNote());
      await this.#request(ctx, url, {
        method: 'PATCH',
        headers: v1PatchHeaders(resolved),
        body:
          note === undefined || resolved.contentType === 'json'
            ? content
            : v1HeadingBody(resolved, content, note),
      });
      return { sectionTarget: resolvedTarget, linkedElsewhere: false };
    }
    const continuation = await this.#listContinuation(resolved, content, readNote);
    if (anchored) {
      this.#refuseDroppedDefinition(safe, resolved, await readNote(), continuation?.within);
    }
    const body = continuation
      ? v2Instruction(resolved, continuation.content, continuation.within, wireTarget)
      : v2Instruction(
          resolved,
          await this.#sectionRelativeContent(safe, resolved, content, readNote),
          undefined,
          wireTarget,
        );
    await this.#sendInstruction(ctx, safe, body);
    return { sectionTarget: resolvedTarget, linkedElsewhere: false };
  }

  async #sendInstruction(ctx: Context, target: PathTarget, body: V2Instruction): Promise<void> {
    await this.#request(ctx, this.#targetToPath(target), {
      method: 'PATCH',
      headers: { 'Content-Type': PATCH_INSTRUCTION_CT, [MARKDOWN_PATCH_VERSION_HEADER]: '2' },
      body: JSON.stringify(body),
    });
  }

  /**
   * Write Markdown to a block by its ID, in the turn the caller holds. The
   * plugin applies it wherever it takes the same text for the block that a read
   * returns (`BlockReference.plugin`). Elsewhere, on a nested list item above
   * all, where it would replace the items around it too, and for an ID the note
   * has twice, the edit is made to the note's text and written back. A
   * `replace` with exactly what a read returned changes nothing, and sends
   * nothing. Returns the block's `linkedElsewhere`.
   */
  async #patchBlock(
    ctx: Context,
    target: PathTarget,
    content: string,
    instruction: PatchInstruction,
  ): Promise<boolean> {
    const { operation, target: id } = instruction;
    const url = this.#targetToPath(target);
    const format = await this.#markdownPatchFormat(ctx);
    const first = await this.#readForEdit(ctx, target);
    const block = findBlock(first.text, id);
    const found = block?.named ? block : undefined;
    if (!found && !instruction.createTargetIfMissing) throw sectionTargetMissing(url);
    const linkedElsewhere = found?.linkedElsewhere ?? false;
    if (found && (found.repeated || !found.plugin.includes(format))) {
      await this.#writeEdit(ctx, target, first, (text) => {
        const current = findBlock(text, id);
        if (!current?.named) throw sectionTargetMissing(url);
        if (operation === 'replace' && isBlockAsRead(text, current, content)) {
          return { content: text };
        }
        const refused = operation !== 'replace' && !instruction.applyIfContentPreexists;
        if (refused && blockHolds(text, current, content)) throw contentPreexists(url);
        const added = blockContent(current, id, operation, content);
        return { content: editBlock(text, current, operation, added) };
      });
      return linkedElsewhere;
    }
    if (found && operation === 'replace' && isBlockAsRead(first.text, found, content)) {
      return linkedElsewhere;
    }
    const body = found ? blockContent(found, id, operation, content) : content;
    if (format === '2') {
      await this.#sendInstruction(ctx, target, v2Instruction(instruction, body));
      return linkedElsewhere;
    }
    await this.#request(ctx, url, { method: 'PATCH', headers: v1PatchHeaders(instruction), body });
    return linkedElsewhere;
  }

  async deleteNote(ctx: Context, target: NoteTarget): Promise<void> {
    const safe = await this.#gateAsWrite(ctx, target);
    await this.withTurn(ctx, [safe.path], () =>
      this.#request(ctx, this.#targetToPath(safe), { method: 'DELETE' }),
    );
  }

  /**
   * Move or rename one file, holding the turn of both paths. `destination` is
   * the file's full vault path: a folder there would name a file. Obsidian does
   * the rename, so with *Automatically update internal links* on it also
   * rewrites the links to the file, in any note of the vault. Offer this only
   * where every path may be written.
   *
   * One `MOVE`, never retried, and never with `Allow-Overwrite`: the plugin
   * deletes the destination before it renames, which on a case-insensitive disk
   * can be the file being moved.
   *
   * With that setting off, Obsidian renames the file and then asks in a dialog
   * whether to update the links. The request stays open until someone answers,
   * and every later move waits behind it. So a `MOVE` that gets no answer, or a
   * `5xx`, is settled by where the file is: at the destination the move is done,
   * with its links `pending`; anywhere else the call fails, saying what is known.
   */
  async moveNote(ctx: Context, source: PathTarget, destination: string): Promise<MovedNote> {
    this.#policy.assertWritable(source.path, source.resolvedFrom);
    this.#policy.assertWritable(destination);
    const from = vaultPath(source.path);
    const to = asObsidianNames(vaultPath(destination));
    return await this.withTurn(ctx, [from, to], async () => {
      this.#moveTimeoutMs(ctx, from); // The wait for the turn may have used up the time a move needs.
      let linkingNoteCount: number;
      try {
        await this.#assertMovable(ctx, from);
        linkingNoteCount = await this.#countLinkingNotes(ctx, from);
      } catch (err) {
        throw ctx.signal.aborted ? err : unsentMove(err, from);
      }
      const moved = { previousPath: from, linkingNoteCount };

      let res: UndiciResponse;
      try {
        res = await this.#request(ctx, `/vault/${encodeVaultPath(from)}`, {
          method: 'MOVE',
          destination: to,
          timeoutMs: this.#moveTimeoutMs(ctx, from),
        });
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        if (err instanceof McpError && err.data?.reason === 'file_exists') {
          throw await this.#destinationTaken(ctx, from, to, err);
        }
        if (!mayHaveMoved(err)) throw err;
        await this.#assertMoved(ctx, from, to, err);
        return { ...moved, path: to, links: { state: 'pending' } };
      }

      const path = decodeURIComponent(res.headers.get('content-location') ?? encodeVaultPath(to));
      return { ...moved, path, links: await this.#linksAfterMove(ctx, path, linkingNoteCount) };
    });
  }

  /** How long a `MOVE` sent now may take. Throws `obsidian_timeout` when the call has no time left for one. */
  #moveTimeoutMs(ctx: Context, from: string): number {
    const remainingMs = this.#callRemainingMs(ctx) - MOVE_CHECK_RESERVE_MS;
    if (remainingMs > 0) return remainingMs;
    throw timeout(
      `Too little of this call's ${this.callBudgetMs / 1000} s budget was left to move '${from}', so the move was not sent and the file is unchanged.`,
      {
        reason: 'obsidian_timeout',
        recovery: {
          hint: 'Repeat the call as it is. If it keeps running out of time, check that Obsidian responds.',
        },
      },
      { literals: [from] },
    );
  }

  /** Throws unless Obsidian lists a file at exactly `path`: the one lookup a `MOVE` makes of its source. */
  async #assertMovable(ctx: Context, path: string): Promise<void> {
    const listed = await this.#listedAs(ctx, path);
    if (listed === 'folder') {
      throw validationError(`'${path}' is a folder, not a file.`, {
        path,
        reason: 'path_is_directory',
      });
    }
    if (listed === undefined) {
      throw notFound(
        `Obsidian lists no file at exactly '${path}'. Letter case counts, and names that start with a dot are left out.`,
        { path, reason: 'note_missing' },
      );
    }
  }

  /**
   * What Obsidian lists at exactly `path`, read from the listing of its folder.
   * A `HEAD` of the file itself makes the plugin load the whole file, which for
   * a large attachment outlasts {@link MOVE_CHECK_RESERVE_MS}, and by its raw
   * route also answers for another spelling of the name.
   */
  async #listedAs(ctx: Context, path: string): Promise<'file' | 'folder' | undefined> {
    const { folder, name } = splitPath(path);
    let files: string[];
    try {
      ({ files } = await this.listFiles(ctx, folder));
    } catch (err) {
      const reason = err instanceof McpError ? err.data?.reason : undefined;
      if (reason === 'directory_missing' || reason === 'path_is_file') return;
      throw err;
    }
    if (files.includes(name)) return 'file';
    return files.includes(`${name}/`) ? 'folder' : undefined;
  }

  /**
   * How many other notes link to the file at `path`, from one search over the
   * notes' resolved links. The file itself is never read, so its type and size
   * don't matter.
   */
  async #countLinkingNotes(ctx: Context, path: string): Promise<number> {
    const hits = await this.searchJsonLogic(ctx, { in: [path, { var: 'links' }] });
    return hits.filter((hit) => hit.filename !== path).length;
  }

  /**
   * Count the notes linking to a file just moved to `path` until there are
   * `expected`, for up to {@link LINK_RECOUNT_MS}. A count is short only when it
   * began that long after the move, since a search over a large vault can take
   * longer than that and still have read the first notes too early. The move is
   * done, so a count that fails is an answer here and never an error.
   */
  async #linksAfterMove(ctx: Context, path: string, expected: number): Promise<MovedLinks> {
    if (expected === 0) return { state: 'updated' };
    const deadline = Date.now() + LINK_RECOUNT_MS;
    for (let waitMs = 50; ; waitMs *= 2) {
      const last = Date.now() >= deadline;
      let noteCount: number;
      try {
        noteCount = await this.#countLinkingNotes(ctx, path);
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        return { state: 'unknown' };
      }
      if (noteCount >= expected) return { state: 'updated' };
      if (last) return { state: 'incomplete', noteCount };
      await sleep(Math.min(waitMs, Math.max(0, deadline - Date.now())), ctx.signal);
    }
  }

  /**
   * The error for a destination the plugin refused as taken: `file_exists` when
   * Obsidian lists something under exactly that name, or no file answers to it,
   * which leaves a folder, since one without files is in no listing. Otherwise
   * `case_variant_exists`. When the file in the way is the one being moved,
   * `existingPath` names it and the hint gives the rename in two steps. The
   * refusal stands as `file_exists` when looking into it fails.
   */
  async #destinationTaken(
    ctx: Context,
    from: string,
    to: string,
    cause: McpError,
  ): Promise<McpError> {
    const isItself = pathIdentity(from) === pathIdentity(to);
    try {
      if ((await this.#listedAs(ctx, to)) !== undefined) return cause;
      if (!isItself && (await this.tryGetSize(ctx, { type: 'path', path: to })) === null) {
        return cause;
      }
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      return cause;
    }
    const data = { path: to, reason: 'case_variant_exists' };
    const { folder, name } = splitPath(from);
    if (!isItself || folder !== splitPath(to).folder) {
      return conflict(
        `'${to}' collides with a file already on disk: one whose name differs only in letter case, or one Obsidian does not list.`,
        data,
        { cause },
      );
    }
    const temporary = `${folder && `${folder}/`}tmp-${name}`;
    return conflict(
      `'${from}' and '${to}' name the same file on this vault's filesystem, so it cannot be renamed from one to the other directly.`,
      {
        ...data,
        existingPath: from,
        recovery: {
          hint: `Rename it in two moves: '${from}' to a temporary name such as '${temporary}', then that to '${to}'.`,
        },
      },
      { cause, literals: [from, temporary, to] },
    );
  }

  /**
   * After a `MOVE` that ended in `failure` without saying whether it applied,
   * return when the file is at `to`, and throw what is known otherwise. The
   * source is looked at first: a file no longer there has been renamed, so no
   * move can land between the two reads.
   */
  async #assertMoved(ctx: Context, from: string, to: string, failure: unknown): Promise<void> {
    let whereabouts: 'neither' | 'source' | 'unknown';
    try {
      if ((await this.#listedAs(ctx, from)) !== undefined) whereabouts = 'source';
      else if ((await this.#listedAs(ctx, to)) !== undefined) return;
      else if (await this.#listedInOwnFolders(ctx, to)) return;
      else whereabouts = 'neither';
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      whereabouts = 'unknown';
    }
    throw moveFailure(failure, from, to, whereabouts);
  }

  /**
   * Whether the file moved to `path` is listed under the vault's own spelling of
   * its folders. A folder that held no file was in no listing before the move, so
   * another spelling of it can have been sent.
   */
  async #listedInOwnFolders(ctx: Context, path: string): Promise<boolean> {
    const { folder, name } = splitPath(path);
    let found = '';
    for (const asked of folder.split('/')) {
      const { files } = await this.listFiles(ctx, found);
      const identity = pathIdentity(asked);
      const own = files.find((entry) => entry.endsWith('/') && pathIdentity(entry) === identity);
      if (own === undefined) return false;
      found += own;
    }
    return (await this.#listedAs(ctx, `${found}${name}`)) !== undefined;
  }

  /**
   * Byte size of a note at `target`, derived from the HEAD `Content-Length`
   * header. Returns `null` on 404 — distinct from a 0-byte file.
   *
   * Source-of-truth rule for note byte sizes across mutating tools:
   *   1. HEAD `Content-Length` (this method)       — when no GET is in flight.
   *   2. `Buffer.byteLength(deliveredContent)`     — when a GET happens anyway (free).
   *   3. `note.stat.size` from the JSON envelope   — REJECTED: shares the upstream
   *      `getAbstractFileByPath` cache path with the rest of the envelope, so it
   *      can't act as an independent cross-check (cache-desync scenario in
   *      coddingtonbear/obsidian-local-rest-api#237). Always prefer delivered
   *      bytes or HEAD over the metadata field.
   *
   * A transient failure is retried like that of any read, since a write waits on
   * this one; a look that is only best-effort passes `limits`. A 404 is the
   * answer. Gates readable on path targets before issuing the HEAD.
   */
  async tryGetSize(
    ctx: Context,
    target: NoteTarget,
    limits?: RequestLimits,
  ): Promise<number | null> {
    if (target.type === 'path') {
      this.#policy.assertReadable(target.path, target.resolvedFrom);
    }
    const url = this.#targetToPath(target);
    const res = await this.#request(ctx, url, {
      method: 'HEAD',
      noteRead: true,
      missingOk: true,
      retry: true,
      ...limits,
    });
    if (res.status === 404) return null;
    return parseContentLength(res, url);
  }

  /**
   * Like `tryGetSize`, but throws `note_missing` on 404 — for verification
   * reads that come *after* a write where the file is expected to exist.
   */
  async getSize(ctx: Context, target: NoteTarget): Promise<number> {
    const size = await this.tryGetSize(ctx, target);
    if (size === null) {
      const display = target.type === 'path' ? target.path : '(target)';
      throw notFound(`Note not found: ${display}`, {
        path: display,
        reason: 'note_missing',
      });
    }
    return size;
  }

  /**
   * True when Obsidian's index holds a file at exactly this path, letter case
   * included. `tryGetSize` asks the disk, which on macOS and Windows also
   * answers for another spelling of the name. False for what the index leaves
   * out: a path with a name that starts with a dot, and a file created a moment
   * ago. No body is transferred, and a transient failure is retried. Throws
   * `path_is_directory` for a folder.
   *
   * The plugin answers 404 for a file it finds only on the disk, or 500 when it
   * knows no media type for the name (`license` for `LICENSE`). It knows one for
   * `.md`, so a 500 there is a failure like any other.
   */
  async noteExists(ctx: Context, target: PathTarget, limits?: RequestLimits): Promise<boolean> {
    this.#policy.assertReadable(target.path, target.resolvedFrom);
    const res = await this.#request(ctx, this.#targetToPath(target), {
      method: 'HEAD',
      headers: { Accept: NOTE_JSON_ACCEPT },
      noteRead: true,
      missingOk: true,
      retry: true,
      unindexedOk: !isMdPath(target.path),
      ...limits,
    });
    return res.ok;
  }

  // ── Listings ─────────────────────────────────────────────────────────────

  async listFiles(
    ctx: Context,
    dirPath?: string,
    opts?: { retry?: boolean; timeoutMs?: number },
  ): Promise<FileListing> {
    let url = '/vault/';
    let normalized = '';
    if (dirPath) {
      normalized = trimSlashes(dirPath);
      if (normalized) url = `/vault/${encodeVaultPath(normalized)}/`;
    }
    /**
     * The root and folders on the way to the read scope list so a nested scope
     * can be browsed to; any other out-of-scope folder is refused before the
     * upstream call. Entries are filtered here rather than in callers, so every
     * consumer of a listing — the `obsidian_list_notes` walk and the
     * case-fallback probe alike — sees only readable entries and ancestors.
     */
    if (normalized) {
      this.#policy.assertListable(normalized);
    }
    const res = await this.#request(ctx, url, {
      method: 'GET',
      listRead: true,
      ...(opts?.retry !== undefined ? { retry: opts.retry } : {}),
      ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    });
    const listing = (await res.json()) as RawFileListing;
    if (!this.#policy.restrictsReads) return listing;
    return { files: this.#policy.filterListing(normalized, listing.files) };
  }

  /**
   * Vault tags with usage counts, hierarchical parents included. Unscoped, the
   * plugin's `/tags/` with its occurrence counts. That payload carries no
   * per-note attribution, so under OBSIDIAN_READ_PATHS or OBSIDIAN_DENY_PATHS
   * the tags are read from the readable notes' contexts instead (one upstream
   * search, no bodies), and each one counts the readable notes carrying it or a
   * tag nested under it.
   */
  async listTags(ctx: Context): Promise<ObsidianTag[]> {
    if (this.#policy.restrictsReads) {
      return countTagsPerNote(await this.#readableNoteContexts(ctx));
    }
    const res = await this.#request(ctx, '/tags/', { method: 'GET' });
    const body = (await res.json()) as RawTagsListing;
    return body.tags ?? [];
  }

  async listCommands(ctx: Context): Promise<ObsidianCommand[]> {
    const res = await this.#request(ctx, '/commands/', { method: 'GET' });
    const body = (await res.json()) as { commands: ObsidianCommand[] };
    return body.commands ?? [];
  }

  // ── Search ───────────────────────────────────────────────────────────────

  /**
   * Text search. Each upstream span gets its `context` offsets resolved
   * (`contextRelativeSpan`), then a multi-token query's spans are merged into
   * match locations (`mergeIntoLocations`).
   *
   * The upstream serializes every match in the vault, its context window and
   * about 150 characters of offsets and framing, into one response, so a
   * broad query exhausts V8's string capacity, even at a small
   * `contextLength`, and comes back as an opaque 500 — caught
   * here and re-thrown typed, the way `searchOmnisearch` re-throws its own
   * reachability failure. Under OBSIDIAN_READ_PATHS or OBSIDIAN_DENY_PATHS
   * that would make the outcome depend on notes outside the scope, so the
   * search runs here instead (`#searchTextScoped`).
   */
  async searchText(ctx: Context, query: string, contextLength = 100): Promise<TextSearchHit[]> {
    if (this.#policy.restrictsReads) return await this.#searchTextScoped(ctx, query, contextLength);
    const params = new URLSearchParams({ query, contextLength: String(contextLength) });
    let res: UndiciResponse;
    try {
      res = await this.#request(ctx, `/search/simple/?${params}`, { method: 'POST' });
    } catch (err) {
      if (!isStringCapacityOverflow(err)) throw err;
      /**
       * Built fresh rather than decorated: `contextLength` is the actionable
       * fact and only this frame knows it. `cause` keeps the caught error —
       * and through it the upstream body `#throwForStatus` attached — on the
       * server side for the log record.
       */
      throw validationError(
        `The Local REST API ran out of string capacity serializing the matches for this search (contextLength ${contextLength}). Each match costs its context window plus about 150 characters of offsets and framing, so the total tracks the number of matches as well as contextLength.`,
        {
          reason: 'context_length_too_large',
          contextLength,
        },
        { cause: err },
      );
    }
    const raw = (await res.json()) as RawSimpleSearchHit[];
    const tokens = simpleSearchTokens(query);
    // Upstream's `score` orders the hits but is not a relevance measure — drop
    // it on the way out so consumers don't mistake it for one. Omnisearch is
    // the source of real BM25 ranking.
    return raw.map((h) => ({
      filename: h.filename,
      matches: mergeIntoLocations(
        h.matches.map((m) => contextRelativeSpan(m, h.filename, contextLength, tokens)),
        tokens.length,
        contextLength,
      ),
    }));
  }

  /**
   * Text search under a read scope, with no `/search/simple/` request: one
   * `/search/` guarded by the read scope and, per token, a case-folded
   * `regexp` on `path` or `content` (`#textCandidates`) names the readable
   * notes that may hold every token, their bodies are read one GET each
   * (`#bodyBatches`), and `SimpleSearch` matches them the way the plugin
   * does, in the plugin's order. `context_length_too_large` then counts the
   * plugin's response over the readable notes alone, against
   * `SCOPED_TEXT_RESPONSE_CHARS`. Every request shares `ctx.signal` and one
   * deadline, `SCOPED_SEARCH_DEADLINE_MS`; past it the search fails with
   * `text_search_too_costly`.
   */
  async #searchTextScoped(
    ctx: Context,
    query: string,
    contextLength: number,
  ): Promise<TextSearchHit[]> {
    const search = new SimpleSearch(query, contextLength, SCOPED_TEXT_RESPONSE_CHARS);
    await withScopedDeadline(
      ctx,
      (cause) =>
        validationError(
          `The scoped text search ran past ${SCOPED_SEARCH_DEADLINE_MS / 1000} s reading and matching the readable notes.`,
          { reason: 'text_search_too_costly' },
          { cause },
        ),
      async (signal) => {
        const notes = await this.#textCandidates(ctx, search.tokens, signal);
        // With no token every note matches with no span, and no body can change that.
        if (search.tokens.length === 0) for (const note of notes) search.add(note.path, '');
        else {
          for await (const batch of this.#bodyBatches(ctx, notes, signal)) {
            for (const note of batch) search.add(note.path, note.content);
          }
        }
      },
    );
    return search.hits().map((h) => ({
      filename: h.filename,
      matches: mergeIntoLocations(
        h.matches.map(({ context, contextStart, match }) => ({
          context,
          match: {
            start: match.start,
            end: match.end,
            contextStart,
            contextEnd: contextStart + match.end - match.start,
          },
          subject: match.source === 'filename' ? 'filename' : 'body',
        })),
        search.tokens.length,
        contextLength,
      ),
    }));
  }

  /**
   * The readable notes that may hold every token of a scoped text search, in
   * vault order, from one upstream search: the read-scope guard
   * (`PathPolicy.readScopePattern`) and, per token, a case-folded `regexp`
   * (`caseFoldedPattern`) on `path` or `content`, the two places the plugin's
   * search looks. A token with a character the folding cannot express, or a
   * line break that could span the basename and the body the plugin joins,
   * sends no `regexp`, so the notes returned always include every readable
   * match; `filterReadable` decides what is kept. With no `regexp` at all the
   * tree never names `content`, so the plugin reads no bodies.
   */
  async #textCandidates(
    ctx: Context,
    tokens: readonly string[],
    signal: AbortSignal,
  ): Promise<Array<{ path: string; stat: { size: number } }>> {
    const clauses: unknown[] = [{ regexp: [this.#policy.readScopePattern(), { var: 'path' }] }];
    for (const token of tokens) {
      const pattern = token.includes('\n') ? undefined : caseFoldedPattern(token);
      if (pattern === undefined) continue;
      clauses.push({
        or: [{ regexp: [pattern, { var: 'path' }] }, { regexp: [pattern, { var: 'content' }] }],
      });
    }
    const guard = { if: [{ and: clauses }, { var: 'stat' }, null] };
    const res = await this.#postJsonLogic(ctx, guard, signal);
    const hits = (await res.json()) as Array<{ filename: string; result: { size: number } }>;
    return this.#policy
      .filterReadable(hits)
      .map(({ filename, result }) => ({ path: filename, stat: result }));
  }

  /**
   * JSONLogic search. Unscoped, the tree goes to the plugin unchanged. Under
   * OBSIDIAN_READ_PATHS or OBSIDIAN_DENY_PATHS (`restrictsReads`) the plugin
   * would evaluate it against every note in the vault, denied ones included,
   * so the tree stays here instead: the readable notes' contexts
   * are fetched and the tree is evaluated over those alone
   * (`createJsonLogicEvaluation`), the way the plugin evaluates it. No hit,
   * result, or error then reads a note outside the read scope. The contexts
   * carry no `links`, `backlinks`, or `unresolvedLinks`, since which note a
   * link resolves to depends on notes outside the scope; a tree that names
   * one fails before any request (`assertNoLinkFields`).
   *
   * The plugin hands a tree note bodies only when its JSON holds the string
   * `"content"` (`readsContent`); such a tree gets them here too, one read
   * per readable note, evaluated in batches of at most `CONTENT_BATCH_BYTES`
   * so a broad scope never holds every readable body at once. Every request
   * the search makes shares `ctx.signal` and one deadline,
   * `SCOPED_SEARCH_DEADLINE_MS`; past it the search fails with
   * `logic_too_costly`.
   */
  async searchJsonLogic(
    ctx: Context,
    logic: Record<string, unknown>,
  ): Promise<StructuredSearchHit[]> {
    if (!this.#policy.restrictsReads) {
      const res = await this.#postJsonLogic(ctx, logic);
      return (await res.json()) as RawStructuredSearchHit[];
    }
    assertTreeDepth(logic);
    assertNoLinkFields(logic);
    return await withScopedDeadline(
      ctx,
      (cause) =>
        validationError(
          `The scoped JSONLogic search ran past ${SCOPED_SEARCH_DEADLINE_MS / 1000} s reading and evaluating the readable notes.`,
          {
            reason: 'logic_too_costly',
            recovery: {
              hint: 'A tree that names `content` reads the body of every readable note. Test `path`, `tags`, `frontmatter`, or `stat` instead where they can answer, or ask the operator to narrow OBSIDIAN_READ_PATHS or extend OBSIDIAN_DENY_PATHS.',
            },
          },
          { cause },
        ),
      async (signal) => {
        const evaluation = createJsonLogicEvaluation(logic, { signal });
        try {
          const notes = await this.#readableNoteContexts(ctx, signal);
          if (!readsContent(logic)) return await evaluation.evaluate(notes);
          const hits: StructuredSearchHit[] = [];
          for await (const batch of this.#bodyBatches(ctx, notes, signal)) {
            hits.push(...(await evaluation.evaluate(batch)));
          }
          return hits;
        } finally {
          await evaluation.close();
        }
      },
    );
  }

  /**
   * A JSONLogic search for a caller paging through its hits, whose page this
   * call serves ends at index `pageEnd`. Unscoped, it is `searchJsonLogic`.
   * Under a read scope a call without `walk` evaluates fresh and, when the
   * hits run past `pageEnd`, so a later page will read them, stores the full
   * ordered hit list under a new walk id, returned as `walk`;
   * a call naming that id with the same tree is served from the stored list
   * without evaluating. The store belongs to this service, whose read scope
   * is fixed at construction, so a list is only read under the scope that
   * produced it. Anything else — an expired, evicted, or unknown id, a text
   * walk's id, or a different tree — evaluates fresh, and a call cancelled
   * before it answers stores nothing.
   */
  async pageJsonLogic(
    ctx: Context,
    logic: Record<string, unknown>,
    walk: string | undefined,
    pageEnd: number,
  ): Promise<{ hits: StructuredSearchHit[]; walk?: string }> {
    if (!this.#policy.restrictsReads) return { hits: await this.searchJsonLogic(ctx, logic) };
    // Before serializing it: a tree deep enough overflows `JSON.stringify`'s stack under Bun.
    assertTreeDepth(logic);
    const key = JSON.stringify(logic);
    const stored = this.#readWalk(walk, 'jsonlogic', key);
    if (stored) return { hits: stored.hits, walk: stored.id };
    const hits = await this.searchJsonLogic(ctx, logic);
    if (hits.length <= pageEnd || ctx.signal.aborted) return { hits };
    const id = this.#storeWalk({
      mode: 'jsonlogic',
      key,
      hits,
      chars: walkChars(key, hits, WALK_STORE_CHARS),
    });
    return id === undefined ? { hits } : { hits, walk: id };
  }

  /**
   * A text search for a caller paging through its hits, whose page this call
   * serves ends at index `pageEnd`: each hit's match locations capped at
   * `maxMatchesPerHit`, and only the hits whose filename starts with
   * `pathPrefix`, compared as `prefixForm` writes both, when one is given;
   * `outsidePrefix` counts the hits it leaves out, readable ones all.
   * Unscoped, every page runs `searchText`.
   * Under a read scope a call without `walk` searches fresh and, when the
   * prefixed hits run past `pageEnd`, so a later page will read them, stores
   * the capped hits, unprefixed, under a new walk id, returned as
   * `walk`. A call naming that id with the same `query`, `contextLength`, and
   * `maxMatchesPerHit` is served from the stored hits with no request, its own
   * `pathPrefix` applied to them; the scope is fixed for this service, so it
   * is no part of the key. Anything else — an expired, evicted, or unknown
   * id, a JSONLogic walk's id, or a changed input — searches fresh, and a
   * call cancelled before it answers stores nothing.
   */
  async pageText(
    ctx: Context,
    search: {
      contextLength: number;
      maxMatchesPerHit: number;
      pathPrefix?: string | undefined;
      query: string;
    },
    walk: string | undefined,
    pageEnd: number,
  ): Promise<{ hits: ClippedTextHit[]; outsidePrefix: number; walk?: string }> {
    const { contextLength, maxMatchesPerHit, pathPrefix, query } = search;
    const prefix = prefixForm(pathPrefix ?? '');
    const prefixed = (all: ClippedTextHit[]) => {
      const hits = prefix ? all.filter((hit) => prefixForm(hit.filename).startsWith(prefix)) : all;
      return { hits, outsidePrefix: all.length - hits.length };
    };
    const searchFresh = async () =>
      (await this.searchText(ctx, query, contextLength)).map((hit) =>
        clipMatches(hit, maxMatchesPerHit),
      );
    if (!this.#policy.restrictsReads) return prefixed(await searchFresh());
    const key = JSON.stringify([query, contextLength, maxMatchesPerHit]);
    const stored = this.#readWalk(walk, 'text', key);
    if (stored) return { ...prefixed(stored.hits), walk: stored.id };
    const hits = await searchFresh();
    const page = prefixed(hits);
    if (page.hits.length <= pageEnd || ctx.signal.aborted) return page;
    const copies = storedTextHits(key, hits, WALK_STORE_CHARS);
    const id = copies && this.#storeWalk({ mode: 'text', key, ...copies });
    return id === undefined ? page : { ...page, walk: id };
  }

  /**
   * Read a stored list-notes walk's cached folder listings when `walk` names a
   * live list walk under `key`, refreshing its TTL and LRU position; otherwise
   * `undefined`.
   */
  getListWalk(
    walk: string | undefined,
    key: string,
  ): ReadonlyMap<string, readonly string[]> | undefined {
    return this.#readWalk(walk, 'list', key)?.listings;
  }

  /**
   * Store or update a list-notes walk's active folder listings under the shared
   * TTL/LRU budget ({@link WALK_TTL_MS} / {@link WALK_STORE_CHARS}). Reuses
   * `walk` when it names a live list walk for the same `key`, or mints a fresh
   * id otherwise. Returns `undefined` (dropping any prior entry for `walk`
   * under `key`) when the walk exceeds the store budget.
   */
  saveListWalk(
    walk: string | undefined,
    key: string,
    listings: ReadonlyMap<string, readonly string[]>,
  ): string | undefined {
    const existing = walk === undefined ? undefined : this.#walks.get(walk);
    const now = Date.now();
    const reusable =
      isWalkOf(existing, 'list') && existing.key === key && existing.expiresAt > now
        ? existing
        : undefined;
    if (reusable) {
      this.#walks.delete(reusable.id);
      this.#walkChars -= reusable.chars;
    }
    const stored = storedListWalk(key, listings, WALK_STORE_CHARS);
    if (!stored) return;
    return this.#storeWalk({ mode: 'list', key, ...stored }, reusable?.id);
  }

  /**
   * Release a completed list-notes walk's cached folder listings when `walk`
   * names a list walk for `key`.
   */
  deleteListWalk(walk: string | undefined, key: string): void {
    const stored = walk === undefined ? undefined : this.#walks.get(walk);
    if (!isWalkOf(stored, 'list') || stored.key !== key) return;
    this.#walks.delete(stored.id);
    this.#walkChars -= stored.chars;
  }

  /**
   * The walk `walk` names when it was stored in `mode` under `key` and has not
   * expired, re-inserted with its lifetime restarted so the map stays in
   * last-read order; otherwise `undefined`.
   */
  #readWalk<M extends WalkHits['mode']>(
    walk: string | undefined,
    mode: M,
    key: string,
  ): (StoredWalk & { mode: M }) | undefined {
    const stored = walk === undefined ? undefined : this.#walks.get(walk);
    if (!stored) return;
    const now = Date.now();
    if (stored.expiresAt <= now) {
      this.#walks.delete(stored.id);
      this.#walkChars -= stored.chars;
      return;
    }
    if (!isWalkOf(stored, mode) || stored.key !== key) return;
    this.#walks.delete(stored.id);
    stored.expiresAt = now + WALK_TTL_MS;
    this.#walks.set(stored.id, stored);
    return stored;
  }

  /**
   * Store a walk under `preferredId` (or a fresh id), first dropping expired
   * walks and, while the store would pass {@link WALK_STORE_CHARS}, the least
   * recently read. A walk larger than the whole store is not kept.
   */
  #storeWalk(
    walk: WalkHits & { chars: number; key: string },
    preferredId?: string,
  ): string | undefined {
    if (walk.chars > WALK_STORE_CHARS) return;
    const now = Date.now();
    // Every walk lives WALK_TTL_MS past its last read, so expired walks lead the last-read order.
    for (const [id, old] of this.#walks) {
      if (old.expiresAt > now && this.#walkChars + walk.chars <= WALK_STORE_CHARS) break;
      this.#walks.delete(id);
      this.#walkChars -= old.chars;
    }
    const id = preferredId ?? crypto.randomUUID();
    this.#walks.set(id, { ...walk, id, expiresAt: now + WALK_TTL_MS });
    this.#walkChars += walk.chars;
    return id;
  }

  /** One upstream JSONLogic search: `tree` posted to `/search/`. */
  #postJsonLogic(
    ctx: Context,
    tree: unknown,
    signal: AbortSignal = ctx.signal,
  ): Promise<UndiciResponse> {
    return this.#request(ctx, '/search/', {
      method: 'POST',
      headers: { 'Content-Type': JSONLOGIC_CT },
      body: JSON.stringify(tree),
      signal,
    });
  }

  /**
   * The readable notes' JSONLogic contexts, bodies left empty as the plugin
   * leaves them, in vault order, from one upstream search whose tree is the
   * server's own: a `regexp` guard on the path (`PathPolicy.readScopePattern`)
   * narrows what the plugin returns, and `filterReadable` decides what is
   * kept. Each context carries only the fields the plugin documents, less the
   * link fields (`RawNoteContextHit`).
   */
  async #readableNoteContexts(
    ctx: Context,
    signal: AbortSignal = ctx.signal,
  ): Promise<ScopedNote[]> {
    const guard = {
      if: [{ regexp: [this.#policy.readScopePattern(), { var: 'path' }] }, { var: '' }, null],
    };
    const res = await this.#postJsonLogic(ctx, guard, signal);
    const hits = (await res.json()) as RawNoteContextHit[];
    return this.#policy.filterReadable(hits).map(({ filename, result }) => ({
      tags: result.tags,
      frontmatter: result.frontmatter,
      stat: result.stat,
      path: filename,
      content: result.content,
    }));
  }

  /**
   * The bodies of `notes` — readable notes, already gated — in their order,
   * as runs whose `stat.size` totals at most `CONTENT_BATCH_BYTES` (a larger
   * note gets a run of its own). Each body is one `GET /vault/{path}`, which
   * reads that file alone, where a JSONLogic search naming `content` would
   * read every vault note's body. Reads wait in the service's queue, at most
   * `BODY_READ_CONCURRENCY` in flight. A run is read only when the caller
   * asks for the next one, so one run is held at a time. A note gone by the
   * time it is read has an empty body, as the plugin's search gives it; any
   * other failure stops the run's remaining reads, waits for the ones in
   * flight to settle, and is thrown. Every request carries `signal`.
   */
  async *#bodyBatches<T extends { path: string; stat: { size: number } }>(
    ctx: Context,
    notes: readonly T[],
    signal: AbortSignal,
  ): AsyncGenerator<Array<T & { content: string }>> {
    for (const run of contentBatches(notes)) {
      const stop = new AbortController();
      const reads = AbortSignal.any([signal, stop.signal]);
      const queue = run.entries();
      const withBodies: Array<T & { content: string }> = [];
      let failure: { error: unknown } | undefined;
      const lane = async () => {
        while (failure === undefined) {
          const next = queue.next();
          if (next.done) return;
          const [index, note] = next.value;
          try {
            const content = await this.#bodyReads.run(
              (granted) => this.#noteBody(ctx, note.path, granted),
              { signal: reads },
            );
            withBodies[index] = { ...note, content };
          } catch (error) {
            failure ??= { error };
            stop.abort();
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(BODY_READ_CONCURRENCY, run.length) }, lane));
      if (failure) throw failure.error;
      yield withBodies;
    }
  }

  /** One note's body, read raw as UTF-8 the way the plugin's search reads it; `""` once the note is gone. */
  async #noteBody(ctx: Context, path: string, signal: AbortSignal): Promise<string> {
    const res = await this.#request(ctx, `/vault/${encodeVaultPath(path)}`, {
      method: 'GET',
      headers: { Accept: 'text/markdown' },
      noteRead: true,
      missingOk: true,
      signal,
    });
    const body = await res.text();
    return res.status === 404 ? '' : body;
  }

  /**
   * One-shot startup probe for the Omnisearch plugin's HTTP endpoint. Returns
   * `true` only when the response is `HTTP 200`, declares `application/json`,
   * and the body parses as a JSON array — unrouted paths on the Omnisearch
   * server also return `200` with an empty body, so status alone is
   * insufficient. `omnisearchAvailability` calls it, and only when reads are
   * unscoped, to decide between the `offered` and `unreachable` states of the
   * `omnisearch` mode.
   */
  async probeOmnisearch(signal?: AbortSignal): Promise<boolean> {
    const probeSignal = signal ?? AbortSignal.timeout(OMNISEARCH_PROBE_TIMEOUT_MS);
    const url = `${this.#omnisearchUrl}/search?q=`;
    try {
      const res = await this.#fetch(url, {
        method: 'GET',
        dispatcher: this.#dispatcher,
        ...this.#tlsInit(url),
        signal: probeSignal,
      });
      if (!res.ok) return false;
      const contentType = res.headers.get('content-type') ?? '';
      if (!contentType.toLowerCase().includes('application/json')) return false;
      const body = await res.json().catch(() => undefined);
      return Array.isArray(body);
    } catch {
      return false;
    }
  }

  /**
   * Query the Omnisearch HTTP endpoint. Normalizes the response on the way
   * out: decodes HTML entities + `<br>` → `\n` in `excerpt`, renames `path`
   * to `filename`, and drops `vault`. Throws `omnisearch_unreachable`
   * (ServiceUnavailable) on network failures, on a query that outlasts
   * `OBSIDIAN_REQUEST_TIMEOUT_MS`, and on non-2xx responses — the plugin can
   * shut down mid-session (Obsidian quits, plugin disabled), and the tool
   * needs a distinct signal from the upstream's success cases. One attempt,
   * the body read under the same timer as the fetch.
   */
  async searchOmnisearch(ctx: Context, query: string): Promise<OmnisearchHit[]> {
    const url = `${this.#omnisearchUrl}/search?q=${encodeURIComponent(query)}`;
    let res: UndiciResponse;
    try {
      res = await withRequestTimer(
        ctx.signal,
        this.#config.requestTimeoutMs,
        async (signal) =>
          await buffered(
            await this.#fetch(url, {
              method: 'GET',
              dispatcher: this.#dispatcher,
              ...this.#tlsInit(url),
              signal,
            }),
          ),
        (expiry) => expiry,
      );
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      throw serviceUnavailable(
        `Omnisearch did not answer at ${this.#omnisearchUrl}. The plugin may have stopped (Obsidian quit, plugin disabled, or mobile session), or the query took longer than ${this.#config.requestTimeoutMs / 1000} s.`,
        {
          reason: 'omnisearch_unreachable',
          url: this.#omnisearchUrl,
        },
        { cause: err },
      );
    }
    if (!res.ok) {
      throw serviceUnavailable(
        `Omnisearch returned HTTP ${res.status} at ${this.#omnisearchUrl}.`,
        {
          reason: 'omnisearch_unreachable',
          url: this.#omnisearchUrl,
          status: res.status,
        },
      );
    }
    const body = (await res.json()) as RawOmnisearchHit[];
    return body.map(normalizeOmnisearchHit);
  }

  // ── UI / commands ────────────────────────────────────────────────────────

  async executeCommand(ctx: Context, commandId: string): Promise<void> {
    await this.#request(ctx, `/commands/${encodeURIComponent(commandId)}/`, { method: 'POST' });
  }

  /**
   * Open a file in the Obsidian UI.
   *
   * Obsidian materializes the file when the path does not exist, so the call
   * is only a read when the caller has established that the file is already
   * there. `createIfMissing` marks the create-capable variant and gates it as
   * a write, which is what makes `OBSIDIAN_READ_ONLY` and
   * `OBSIDIAN_WRITE_PATHS` constrain it — the creation happens inside Obsidian
   * and never passes through any other write check. The create-capable variant
   * takes the path's turn like any other write; an open of an existing file
   * takes none.
   *
   * The plugin answers before Obsidian has acted and never says what it did.
   * Obsidian reads the path as a link: it opens a file of that name in another
   * folder when there is one, and puts a path without a folder in its default
   * location for new notes. So a caller that has a file created looks for it
   * afterwards.
   *
   * `place` is a heading or block to go to, as a link names it from its `#` on.
   * The path is gated without it.
   */
  async openInUi(
    ctx: Context,
    path: string,
    opts?: { createIfMissing?: boolean; newLeaf?: boolean; place?: string },
  ): Promise<void> {
    if (opts?.createIfMissing) {
      this.#policy.assertWritable(path);
    } else {
      this.#policy.assertReadable(path);
    }
    const params = new URLSearchParams();
    if (opts?.newLeaf) params.set('newLeaf', 'true');
    const qs = params.toString();
    const link = `${encodeVaultPath(path)}${encodeURIComponent(opts?.place ?? '')}`;
    const open = async (): Promise<void> => {
      await this.#request(ctx, `/open/${link}${qs ? `?${qs}` : ''}`, { method: 'POST' });
    };
    await (opts?.createIfMissing ? this.withTurn(ctx, [path], open) : open());
  }

  // ── Internals ────────────────────────────────────────────────────────────

  /**
   * Resolve a write target to a gated path target. For path inputs, gates
   * `target.path` as a write before any upstream call. For non-path inputs
   * (`active` / `periodic`) a JSON resolution fetch happens first (without
   * gating, since the user has write authority on the resolved path or fails
   * here), then the resolved path is gated: a write needs a path to take the
   * turn of.
   */
  async #gateAsWrite(ctx: Context, target: NoteTarget): Promise<PathTarget> {
    if (target.type === 'path') {
      this.#policy.assertWritable(target.path, target.resolvedFrom);
      return target;
    }
    const pinned = this.pinTarget(target, (await this.#rawGetNoteJson(ctx, target)).path);
    this.#policy.assertWritable(pinned.path, pinned.resolvedFrom);
    return pinned;
  }

  /** Raw NoteJson fetch — bypasses path-policy. Used by gate helpers to learn the resolved path. */
  async #rawGetNoteJson(ctx: Context, target: NoteTarget): Promise<NoteJson> {
    const url = this.#targetToPath(target);
    const res = await this.#request(ctx, url, {
      method: 'GET',
      headers: { Accept: NOTE_JSON_ACCEPT },
      noteRead: true,
    });
    return (await res.json()) as NoteJson;
  }

  /**
   * Raw document-map fetch — bypasses path-policy. Caller must gate. On 2.0 the
   * nested map is flattened to the 1.x shape this server has always returned.
   *
   * Headings are listed in note order. Both formats build their headings from
   * object keys, so JavaScript lists an integer-like name (`2025`) ahead of its
   * siblings — the 2.0 tree at every depth, the 1.x map at the top level. Only
   * then is the note read, and its heading scan (`listHeadingPaths`, the same
   * parse the map uses) supplies the order.
   */
  async #rawGetDocumentMap(ctx: Context, target: NoteTarget): Promise<DocumentMap> {
    const url = this.#targetToPath(target);
    const format = await this.#markdownPatchFormat(ctx);
    if (format === '1') {
      const map = await this.#fetchDocumentMap<DocumentMap>(ctx, url, format);
      if (!map.headings.some(isIntegerKey)) return map;
      return { ...map, headings: await this.#inNoteOrder(ctx, target, map.headings) };
    }
    const raw = await this.#fetchDocumentMap<RawDocumentMapV2>(ctx, url, format);
    const map = flattenDocumentMap(raw);
    if (!hasIntegerKey(raw.headings)) return map;
    return { ...map, headings: await this.#inNoteOrder(ctx, target, map.headings) };
  }

  /** `paths` in the order the note's own headings run, read from the note. */
  async #inNoteOrder(ctx: Context, target: NoteTarget, paths: string[]): Promise<string[]> {
    const { content } = await this.#rawGetNoteJson(ctx, target);
    return inNoteOrder(paths, listHeadingPaths(content));
  }

  /** The document map in `format`'s own shape: flat `::`-joined paths for 1.x, the nested tree for 2.0. */
  async #fetchDocumentMap<T extends DocumentMap | RawDocumentMapV2>(
    ctx: Context,
    url: string,
    format: PatchFormat,
  ): Promise<T> {
    const res = await this.#request(ctx, url, {
      method: 'GET',
      headers: { Accept: DOCUMENT_MAP_ACCEPT, [MARKDOWN_PATCH_VERSION_HEADER]: format },
      noteRead: true,
    });
    return (await res.json()) as T;
  }

  /**
   * The markdown-patch format the installed plugin speaks, from `versions.self`
   * in its `GET /` capability report: 2.0 from Local REST API 5.0 on, 1.x
   * before. Read once per service. A report that cannot be read fails the
   * calling write with its classified error — the format is never guessed.
   *
   * The report is shared with `#vaultCapabilities`: whichever reads it first
   * serves the other.
   *
   * Concurrent calls share one in-flight read, which runs under the call that
   * started it. When that call is cancelled, the read ends for every call
   * waiting on it, so a waiting call whose own signal is live reads the
   * report again itself rather than failing with another caller's
   * cancellation.
   */
  async #markdownPatchFormat(ctx: Context): Promise<PatchFormat> {
    for (;;) {
      this.#patchFormat ??= { owner: ctx, format: this.#negotiatePatchFormat(ctx) };
      const pending = this.#patchFormat;
      try {
        return await pending.format;
      } catch (err) {
        if (this.#patchFormat === pending) this.#patchFormat = undefined;
        if (pending.owner === ctx || !pending.owner.signal.aborted || ctx.signal.aborted) throw err;
      }
    }
  }

  /**
   * The format one PATCH goes out in: the plugin's (`#markdownPatchFormat`),
   * except for two table-row writes that 2.0 cannot express, which go out as
   * 1.x — plugin 5.x still accepts it.
   *
   * - Rows under a heading. 2.0 takes table rows only through a block target
   *   (a heading write carries its payload in `content`, never `value`); the
   *   1.x engine appends them to a table that opens the section on the line
   *   right after the heading line, and refuses a section that starts any
   *   other way, a blank line included.
   * - Rows through an isolated block id — `^id` on its own line after a blank
   *   line, the way Obsidian places a table's id. 2.0 resolves the id to that
   *   marker line's own paragraph rather than the table above it, so the write
   *   fails upstream with "block … is not a table" (markdown-patch 2.0.0,
   *   `patchTableRows`); the 1.x engine resolves it to the table. Telling the
   *   shapes apart needs the note, so a block row write on 2.0 reads it once.
   */
  async #wireFormat(
    ctx: Context,
    target: NoteTarget,
    instruction: PatchInstruction,
  ): Promise<PatchFormat> {
    const format = await this.#markdownPatchFormat(ctx);
    if (format === '1' || instruction.contentType !== 'json') return format;
    if (instruction.targetType === 'heading') return '1';
    const { content } = await this.#rawGetNoteJson(ctx, target);
    return isIsolatedBlockId(content, instruction.target) ? '1' : format;
  }

  async #negotiatePatchFormat(ctx: Context): Promise<PatchFormat> {
    const status = (await this.#capabilities) ?? (await this.getStatus(ctx));
    this.#capabilities ??= Promise.resolve(status);
    return patchFormatFor(status.versions?.self);
  }

  /**
   * The body block a 2.0 heading append or prepend continues, with the content
   * reduced for a literal splice — or `undefined` for every other write, which
   * goes out as a plain content write.
   *
   * 2.0 separates a plain heading append from the section's last block with a
   * blank line (a prepend from its first), which turns a tight list loose when
   * the content is one more item (issue #145). When the content opens with a
   * list item and the section's own body ends (prepend: opens) with a list,
   * the write addresses that list `within` the section, and 2.0 splices the
   * item flush against it, as 1.x placed it. The write stays plain when:
   *
   * - a prepend's content ends in anything but a list — its last block meets
   *   the section's list, and flush against it a paragraph or HTML block would
   *   take that list in;
   * - the content carries an ATX heading, which a literal splice would neither
   *   re-level nor check against the section (`#sectionRelativeContent`);
   * - an append's section has sub-headings, below which a plain append lands;
   * - the section already holds the content and duplicates are refused — a
   *   `within` write searches only the list, the plain one the whole section.
   *
   * The note (`readNote`, the write's shared read) is read only once the
   * content qualifies.
   */
  async #listContinuation(
    instruction: PatchInstruction,
    content: string,
    readNote: () => Promise<string>,
  ): Promise<{ content: string; within: Within } | undefined> {
    const { operation } = instruction;
    if (instruction.targetType !== 'heading' || instruction.contentType === 'json') return;
    if (operation === 'replace') return;
    const reduced = canonicalContent(content);
    const blocks = blockKinds(reduced);
    if (blocks[0] !== 'list' || (operation === 'prepend' && blocks.at(-1) !== 'list')) return;
    if (atxHeadingMarkers(reduced).markers.length > 0) return;

    const body = sectionBody(await readNote(), instruction.target);
    if (!body || (operation === 'append' && body.subsections)) return;
    if ((operation === 'append' ? body.blocks.at(-1) : body.blocks[0]) !== 'list') return;
    if (!instruction.applyIfContentPreexists && body.content.includes(reduced.trim())) return;
    return { content: reduced, within: operation === 'append' ? -1 : 0 };
  }

  /**
   * Heading content with its `#` levels rewritten to the section-relative ones
   * markdown-patch 2.0 reads (see `relativeHeadingLevels`), so the note gets
   * the levels the caller wrote, as it did under 1.x. The section's level comes
   * from the note itself (`readNote`, the write's shared read), read only when
   * the content carries an ATX heading. Every other payload passes through as
   * written, and so does content for a section the note lacks and the write
   * will not create, which the plugin then reports missing.
   */
  async #sectionRelativeContent(
    target: NoteTarget,
    instruction: PatchInstruction,
    content: string,
    readNote: () => Promise<string>,
  ): Promise<string> {
    if (instruction.targetType !== 'heading' || instruction.contentType === 'json') return content;
    const fragment = atxHeadingMarkers(content);
    if (fragment.markers.length === 0) return content;

    const level = sectionLevel(
      await readNote(),
      instruction.target,
      instruction.createTargetIfMissing === true,
    );
    if (level === undefined) return content;
    const relative = relativeHeadingLevels(fragment, level);
    if (relative.ok) return relative.content;

    /**
     * The recovery names the calls that do work, so it is built here: the
     * parent section and the target's level are only known from this note.
     */
    const display = displayPath(this.#targetToPath(target));
    const parent = instruction.target.split(HEADING_DELIMITER).slice(0, -1).join(HEADING_DELIMITER);
    const elsewhere = parent
      ? `Append it to the parent section with obsidian_append_to_note with \`section: '${parent}'\`, or to the end of the note with obsidian_append_to_note without \`section\``
      : 'Append it to the end of the note with obsidian_append_to_note without `section`';
    throw validationError(
      `Heading '${relative.heading}' in the content is level ${relative.level}, so it cannot sit inside section '${instruction.target}' (level ${level}) of ${display}: a section write keeps its content inside the section.`,
      {
        path: display,
        reason: 'heading_outside_section',
        recovery: {
          hint: `${elsewhere}; to keep it inside '${instruction.target}', write it at level ${level + 1} or deeper.`,
        },
      },
    );
  }

  /**
   * Resolve a heading PATCH target against the note's document map so a bare
   * leaf name reaches the same section on writes that it already reaches on
   * reads. `extractSection` matches a heading at any depth, so an agent that
   * read `## Sibling` by its bare name carries that name to a write, where
   * upstream targeting wants the whole `Parent::Child` chain. Locators that
   * already carry the delimiter pass through unexpanded; non-heading targets
   * skip resolution entirely.
   *
   * The resolved path must then name exactly one heading (or, for a
   * `createTargetIfMissing` write to a missing heading, have at most one
   * occurrence of its deepest existing ancestor). The 1.x map keys headings by
   * full path (last occurrence wins), while 2.0 matches each segment by exact
   * tree key (where later siblings carry `U+FC750` suffixes). A write to a
   * repeated path — or a create under a repeated deepest existing ancestor —
   * is rejected as `ambiguous_section` before any PATCH. For a unique heading
   * or a create under a unique deepest existing ancestor on 2.0, `wireTarget`
   * carries the map's disambiguated wire-key segments (plus any missing tail
   * segments) while `target` stays the plain `::` locator returned to callers.
   * The count comes from the plugin's own parse (`#headingIndex`) wherever the
   * plugin serves one, so the map the PATCH resolves against is also the one
   * that counts its repeats. A note read for that parse comes back as `note`,
   * for `v1HeadingBody` and the rest of the write.
   *
   * `anchored` is whether the map places the write by a heading the note has:
   * the resolved heading itself, or, for a write that creates it, an existing
   * ancestor. The plugin reads those headings' offsets from the note, so
   * `patchNote` checks the note's link definitions for these writes alone; a
   * missing heading the write does not create, or creates at the end of the
   * note with no ancestor, needs no link-definition check.
   */
  async #resolveHeadingTarget(
    ctx: Context,
    target: NoteTarget,
    instruction: PatchInstruction,
    format: PatchFormat,
  ): Promise<{
    anchored: boolean;
    note: string | undefined;
    target: string;
    wireTarget: string[] | undefined;
  }> {
    if (instruction.targetType !== 'heading') {
      return {
        target: instruction.target,
        note: undefined,
        anchored: false,
        wireTarget: undefined,
      };
    }
    const { headings, occurrences, note, rawByPath } = await this.#headingIndex(
      ctx,
      target,
      format,
    );
    const resolved = instruction.target.includes(HEADING_DELIMITER)
      ? instruction.target
      : this.#expandHeadingLeaf(target, instruction.target, headings);

    const repeats = occurrences.filter((p) => p === resolved);
    if (repeats.length === 1) {
      return { target: resolved, note, anchored: true, wireTarget: rawByPath?.get(resolved) };
    }
    if (repeats.length > 1) {
      const named =
        resolved === instruction.target ? `'${resolved}'` : `'${instruction.target}' (${resolved})`;
      throw repeatedHeading(displayPath(this.#targetToPath(target)), named, repeats);
    }

    if (instruction.createTargetIfMissing !== true) {
      return { target: resolved, note, anchored: false, wireTarget: undefined };
    }
    const ancestor = deepestAncestor(occurrences, resolved);
    if (ancestor === undefined) {
      return { target: resolved, note, anchored: false, wireTarget: undefined };
    }
    const ancestorPath = occurrences[ancestor.index] as string;
    const ancestorRepeats = occurrences.filter((p) => p === ancestorPath);
    if (ancestorRepeats.length > 1) {
      const display = displayPath(this.#targetToPath(target));
      const ancestorLabel = ancestorPath === '' ? '(untitled)' : `'${ancestorPath}'`;
      throw conflict(
        `Cannot create heading '${resolved}' in ${display}: its deepest existing ancestor ${ancestorLabel} occurs ${ancestorRepeats.length} times, so a section write cannot tell which one to place it under.`,
        {
          path: display,
          reason: 'ambiguous_section',
          candidates: ancestorRepeats,
          recovery: {
            hint: `Every heading in \`candidates\` has the same full path, so no section locator picks which parent to create under. Rename all but one of them so each path is unique — obsidian_replace_in_note can rewrite a heading line — then retry.`,
          },
        },
      );
    }
    const ancestorRaw = rawByPath?.get(ancestorPath);
    const tail = resolved
      .slice(ancestorPath.length + HEADING_DELIMITER.length)
      .split(HEADING_DELIMITER);
    return {
      target: resolved,
      note,
      anchored: true,
      wireTarget: ancestorRaw ? [...ancestorRaw, ...tail] : undefined,
    };
  }

  /**
   * The note's heading paths as the plugin parses them, in one request:
   * `headings` lists each distinct path the way the 1.x document map does
   * (what a leaf expands against), `occurrences` lists every heading, repeats
   * included (what the repeat count reads), and on 2.0 `rawByPath` maps each
   * path to its raw wire-key segments (carrying any `U+FC750` occurrence
   * suffixes on repeated ancestors).
   *
   * On 2.0 all three come from the document map, whose tree keeps a key per
   * repeat; flattened with the repeat suffixes stripped and collapsed, it is
   * the 1.x `headings` array exactly, since both formats read the same parser's
   * top-level heading tokens. Plugin v4.x serves only the 1.x array, which
   * cannot count repeats, so there the note body is fetched and scanned
   * locally (`listHeadingPaths`), which finds headings with the same `marked`
   * lexing the map does. That note text comes back as `note`.
   *
   * Both lists run in note order, as `#rawGetDocumentMap` explains, so the
   * `candidates` an ambiguity error names, and the first one its hint offers,
   * follow the note. On 2.0 the note read that order takes comes back as
   * `note` too.
   */
  async #headingIndex(
    ctx: Context,
    target: NoteTarget,
    format: PatchFormat,
  ): Promise<{
    headings: string[];
    note?: string;
    occurrences: string[];
    rawByPath?: Map<string, string[]>;
  }> {
    const url = this.#targetToPath(target);
    if (format === '1') {
      const map = await this.#fetchDocumentMap<DocumentMap>(ctx, url, format);
      const { content } = await this.#rawGetNoteJson(ctx, target);
      const occurrences = listHeadingPaths(content);
      return { headings: inNoteOrder(map.headings, occurrences), note: content, occurrences };
    }
    const map = await this.#fetchDocumentMap<RawDocumentMapV2>(ctx, url, format);
    const entries = flattenHeadingTreeEntries(map.headings);
    const flat = entries.map((e) => e.path);
    const rawByPath = new Map<string, string[]>();
    for (const { path, raw } of entries) {
      if (!rawByPath.has(path)) rawByPath.set(path, raw);
    }
    const distinct = (paths: string[]) => [...new Set(paths)].filter(Boolean);
    if (!hasIntegerKey(map.headings)) {
      return { headings: distinct(flat), occurrences: flat, rawByPath };
    }
    const { content } = await this.#rawGetNoteJson(ctx, target);
    const occurrences = inNoteOrder(flat, listHeadingPaths(content));
    return { headings: distinct(occurrences), note: content, occurrences, rawByPath };
  }

  /**
   * Refuse a heading write that a link reference definition the plugin's
   * `marked` drops would misplace (`droppedDefinitionInReach`): both
   * markdown-patch engines place headings by offsets that fall short below
   * such a definition, and neither wire format carries a position this
   * server could correct. `within` is the 2.0 list continuation the write
   * goes out as, when it does.
   */
  #refuseDroppedDefinition(
    target: NoteTarget,
    instruction: PatchInstruction,
    note: string,
    within?: Within,
  ): void {
    const dropped = droppedDefinitionInReach(note, {
      path: instruction.target,
      create: instruction.createTargetIfMissing === true,
      within,
    });
    if (!dropped) return;
    const display = displayPath(this.#targetToPath(target));
    throw conflict(
      `Line ${dropped.line} of ${display} defines the link label [${dropped.label}] a second time. The Local REST API's markdown parser drops a repeated definition and misplaces every heading below it, so this write to section '${instruction.target}' would land outside that section.`,
      {
        path: display,
        reason: 'repeated_link_definition',
        label: dropped.label,
        line: dropped.line,
      },
      { literals: [`[${dropped.label}]`] },
    );
  }

  /**
   * Expand a bare heading leaf against the note's heading paths. Resolution
   * order: an exact entry wins (preserving upstream's own interpretation),
   * then a unique leaf match is expanded, then several leaf matches are
   * rejected as ambiguous rather than silently writing to the first. A leaf
   * absent from the paths passes through untouched so `Create-Target-If-Missing`
   * still creates it and the upstream's own target-miss error still surfaces.
   */
  #expandHeadingLeaf(target: NoteTarget, leaf: string, headings: string[]): string {
    if (headings.includes(leaf)) return leaf;

    const matches = headings.filter((h) => h.split(HEADING_DELIMITER).pop() === leaf);
    const [first] = matches;
    if (first === undefined) return leaf;
    if (matches.length === 1) return first;

    const display = displayPath(this.#targetToPath(target));
    throw conflict(
      `Heading '${leaf}' is ambiguous in ${display} — ${matches.length} headings share that name: ${matches.join(', ')}.`,
      {
        path: display,
        reason: 'ambiguous_section',
        candidates: matches,
        recovery: {
          hint: `Re-issue the call with one of the full heading paths in \`candidates\` as \`section.target\` (e.g. "${first}"). obsidian_get_note with format "document-map" lists every heading path in this note.`,
        },
      },
    );
  }

  #targetToPath(target: NoteTarget): string {
    switch (target.type) {
      case 'path':
        return `/vault/${encodeVaultPath(target.path)}`;
      case 'active':
        return '/active/';
      case 'periodic': {
        if (target.date) {
          const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(target.date);
          if (!m) {
            throw validationError(`Invalid date '${target.date}', expected YYYY-MM-DD.`);
          }
          const [, y, mo, d] = m;
          return `/periodic/${target.period}/${y}/${mo}/${d}/`;
        }
        return `/periodic/${target.period}/`;
      }
    }
  }

  /**
   * The TLS relaxation for one request, scoped to that request.
   *
   * `OBSIDIAN_VERIFY_SSL=false` exists because the Local REST API's always-on
   * HTTPS port ships a self-signed certificate, so the relaxation belongs on
   * the requests that reach it and nowhere else — a process-wide
   * `NODE_TLS_REJECT_UNAUTHORIZED=0` would also disable verification for every
   * unrelated HTTPS call the process makes (a JWKS fetch, say). Issue #131.
   *
   * Verified on Bun 1.4.0: Bun's `fetch` honors this per-request `tls` option
   * and ignores the dispatcher, while Node's undici honors the dispatcher's
   * `connect.rejectUnauthorized` and ignores `tls`. Sending both unconditionally
   * is therefore correct on both, with no runtime sniffing. A plain-HTTP URL
   * gets neither — there is no certificate to relax, and the Omnisearch leg is
   * plain HTTP even when the vault endpoint is not.
   *
   * The scheme is matched case-insensitively because that is what it is: a URL
   * schema accepts `HTTPS://…` and keeps the caller's spelling, so an exact
   * `startsWith` reads a configured `HTTPS://` base URL as plain HTTP and
   * withholds the relaxation the operator asked for.
   */
  #tlsInit(url: string): { tls?: { rejectUnauthorized: boolean } } {
    if (this.#config.verifySsl || !/^https:/i.test(url)) return {};
    return { tls: { rejectUnauthorized: false } };
  }

  /**
   * One attempt at a Local REST API request — what `#request` runs once, or
   * hands to `withRetry` — with the dispatcher, the scoped TLS relaxation, and
   * the attempt's signal attached. The body is read here too, into memory
   * (`buffered`), so the signal that bounds the fetch bounds the transfer: a
   * body that stalls fails the attempt the way stalled headers do.
   *
   * A rejection is classified here, inside the attempt, because the attempt is
   * where the retry decision is made: a certificate rejection comes back as a
   * non-transient `ConfigurationError` and `withRetry` rethrows it on the spot,
   * while an unreachable plugin, or a connection dropped mid-body, comes back as
   * a transient `ServiceUnavailable` and keeps its retries (issues #133 and
   * #136). A rejection that is neither passes through untouched, and so does
   * anything thrown after the attempt's signal aborted — `ctx.signal`, a
   * search's deadline, the retry deadline, or the request timer — since none of
   * those is a network fault; `#request` tells them apart.
   */
  async #send(
    ctx: Context,
    url: string,
    init: { method: string; headers: Record<string, string>; body?: string },
    signal: AbortSignal = ctx.signal,
  ): Promise<UndiciResponse> {
    let res: UndiciResponse;
    try {
      res = await this.#fetch(url, {
        ...init,
        dispatcher: this.#dispatcher,
        ...this.#tlsInit(url),
        signal,
      });
    } catch (err) {
      if (signal.aborted) throw err;
      throw classifyFetchRejection(err, 'request') ?? err;
    }
    try {
      return await buffered(res);
    } catch (err) {
      if (signal.aborted) throw err;
      throw classifyFetchRejection(err, 'body') ?? err;
    }
  }

  /**
   * One Local REST API request, status-checked, its body already read: each
   * attempt (`#send`) runs under a timer of `OBSIDIAN_REQUEST_TIMEOUT_MS`, the
   * methods in `RETRY_SAFE_METHODS` retry it, and every attempt and backoff
   * fits in what is left of the call's budget (`#callRemainingMs`). Whichever
   * clock ends the request — the timer on an attempt, the budget across them,
   * or a budget already spent before it starts — it fails as `obsidian_timeout`.
   * A caller's cancellation passes through as thrown, never retried.
   */
  async #request(
    ctx: Context,
    pathAndQuery: string,
    init: {
      method: string;
      headers?: Record<string, string>;
      body?: string;
      /** Set on requests that expect a single note back — enables the directory guard. */
      noteRead?: boolean;
      /**
       * Set on requests that expect a folder listing back — enables the file
       * guard, and picks the folder-oriented 404 reason. Carried as an explicit
       * flag rather than sniffed from the URL's trailing slash: which builder
       * issued the request is a fact this file already has, and inferring it
       * from the wire shape would re-derive it one layer too late.
       */
      listRead?: boolean;
      /** Set on note reads that answer a missing note themselves: a 404 comes back as the response rather than `note_missing`. */
      missingOk?: boolean;
      /** Set by `noteExists`: a 500 that names the file it read, in `Content-Disposition`, comes back as the response. */
      unindexedOk?: boolean;
      /** Called as each attempt goes out, so a caller can tell a first answer from one a retry got. */
      onAttempt?: () => void;
      /** Set on writes that answer a refused precondition themselves: a 412 comes back as the response. */
      preconditionOk?: boolean;
      /** The request's cancellation, when it is narrower than `ctx.signal` (a search's deadline). */
      signal?: AbortSignal;
      /** Overrides `RETRY_SAFE_METHODS`: `false` for best-effort side-reads, `true` for a `HEAD` a call depends on. */
      retry?: boolean;
      /** Per-attempt timeout ceiling in ms (capped by `OBSIDIAN_REQUEST_TIMEOUT_MS`). */
      timeoutMs?: number;
      /** The path a `MOVE` puts the file at, sent as its `Destination`. */
      destination?: string;
    },
  ): Promise<UndiciResponse> {
    const url = `${this.#config.baseUrl}${pathAndQuery}`;
    const headers: Record<string, string> = {
      ...(init.headers ?? {}),
      // The plugin decodes this header, so it takes the encoding a URL path does.
      ...(init.destination !== undefined ? { Destination: encodeVaultPath(init.destination) } : {}),
      Authorization: `Bearer ${this.#config.apiKey}`,
    };
    const signal = init.signal ?? ctx.signal;
    const timeoutMs =
      init.timeoutMs !== undefined
        ? Math.min(this.#config.requestTimeoutMs, init.timeoutMs)
        : this.#config.requestTimeoutMs;
    /**
     * A scoped search hands its requests a signal of its own carrying the
     * search's deadline (`withScopedDeadline`): 45 s from the search's start,
     * which bounds every request it makes. Those leave the call budget alone,
     * since two clocks ending at the same instant would race, and the budget
     * winning would relabel the search's own `*_too_costly` as a timeout.
     */
    const budgetMs = signal === ctx.signal ? this.#callRemainingMs(ctx) : Number.POSITIVE_INFINITY;
    if (budgetMs <= 0) throw this.#timeoutError('call');

    const exec = async ({
      signal: attempt,
      remainingMs,
    }: RetryAttempt): Promise<UndiciResponse> => {
      const boundMs = Math.min(timeoutMs, remainingMs);
      init.onAttempt?.();
      const res = await withRequestTimer(
        attempt,
        boundMs,
        (timed) =>
          this.#send(
            ctx,
            url,
            {
              method: init.method,
              headers,
              ...(init.body !== undefined ? { body: init.body } : {}),
            },
            timed,
          ),
        (expiry) =>
          this.#timeoutError(boundMs < timeoutMs ? 'call' : 'request', expiry, { timeoutMs }),
      );
      if (res.status === 404 && init.missingOk) return res;
      if (res.status === 500 && init.unindexedOk && res.headers.has('content-disposition')) {
        return res;
      }
      if (res.status === 412 && init.preconditionOk) return res;
      if (!res.ok) {
        await this.#throwForStatus(res, pathAndQuery, ctx, {
          method: init.method,
          listRead: init.listRead,
          destination: init.destination,
          requestedUrl: url,
        });
      }
      if (init.noteRead) {
        this.#assertNotDirectory(res, pathAndQuery);
      }
      if (init.listRead) {
        this.#assertNotFile(res, pathAndQuery);
      }
      return res;
    };

    if (!(init.retry ?? RETRY_SAFE_METHODS.has(init.method.toUpperCase()))) {
      return await exec({ signal, remainingMs: budgetMs });
    }

    try {
      return await withRetry(exec, {
        operation: `obsidian.${init.method} ${pathAndQuery}`,
        context: {
          requestId: ctx.requestId,
          timestamp: ctx.timestamp,
          ...(ctx.tenantId !== undefined ? { tenantId: ctx.tenantId } : {}),
          ...(ctx.traceId !== undefined ? { traceId: ctx.traceId } : {}),
          ...(ctx.spanId !== undefined ? { spanId: ctx.spanId } : {}),
        },
        baseDelayMs: 200,
        maxRetries: 3,
        signal,
        ...(Number.isFinite(budgetMs) ? { deadlineMs: budgetMs } : {}),
      });
    } catch (err) {
      /**
       * `withRetry`'s expiry (`retry_deadline_exceeded`) is the call budget
       * running out mid-attempt or mid-backoff, so it fails as this service's
       * own `obsidian_timeout`, attempt count kept. The exception is an attempt
       * that failed some other typed way (an unreachable plugin, a 5xx) with no
       * time left to retry it: that failure says more than the clock does.
       */
      if (!(err instanceof McpError) || err.data?.reason !== 'retry_deadline_exceeded') throw err;
      const last = err.cause;
      if (last instanceof McpError && last.data?.reason !== 'obsidian_timeout') throw last;
      const attempts = err.data.retryAttempts;
      throw this.#timeoutError(
        'call',
        err,
        typeof attempts === 'number' ? { retryAttempts: attempts } : undefined,
      );
    }
  }

  /** The budget one call's requests share: {@link CALL_DEADLINE_MS}, or the request timeout when that is longer. */
  get callBudgetMs(): number {
    return Math.max(CALL_DEADLINE_MS, this.#config.requestTimeoutMs);
  }

  /**
   * What is left of `ctx`'s call budget, in ms, without arming the clock when
   * no upstream request has started for `ctx` yet.
   */
  callRemainingMs(ctx: Context): number {
    const deadline = this.#callDeadlines.get(ctx);
    return deadline === undefined ? this.callBudgetMs : deadline - Date.now();
  }

  /** What is left of `ctx`'s call budget, in ms, arming it on the call's first request or wait for a turn. */
  #callRemainingMs(ctx: Context): number {
    let deadline = this.#callDeadlines.get(ctx);
    if (deadline === undefined) {
      deadline = Date.now() + this.callBudgetMs;
      this.#callDeadlines.set(ctx, deadline);
    }
    return deadline - Date.now();
  }

  /**
   * `obsidian_timeout`, bounded by the request timer on one attempt
   * (`request`) or by the budget a call's requests share (`call`). Authored
   * here with the hint inline, like `obsidian_unreachable`: it reaches every
   * tool and the resources that declare no `errors[]`, and its fix is the
   * operator's. The timer's reason and the retry expiry ride as `cause`.
   */
  #timeoutError(
    bound: 'call' | 'request',
    cause?: unknown,
    opts?: { retryAttempts?: number; timeoutMs?: number },
  ): McpError {
    const requestMs = opts?.timeoutMs ?? this.#config.requestTimeoutMs;
    const message =
      bound === 'request'
        ? `The Obsidian Local REST API did not respond within ${requestMs / 1000} s.`
        : `This call's requests to the Obsidian Local REST API did not finish within its ${this.callBudgetMs / 1000} s budget.`;
    return timeout(
      message,
      {
        reason: 'obsidian_timeout',
        ...(opts?.retryAttempts !== undefined ? { retryAttempts: opts.retryAttempts } : {}),
        recovery: { hint: TIMEOUT_HINT },
      },
      cause === undefined ? undefined : { cause },
    );
  }

  /**
   * `obsidian_timeout` for a call whose budget ended while it waited for a
   * note's turn. Its write never went out, so it can be repeated as it is,
   * unlike the timeouts above.
   */
  #turnTimeoutError(): McpError {
    return timeout(
      `This call's ${this.callBudgetMs / 1000} s budget ended while it waited for an earlier edit of the same note, so nothing was sent and the note is unchanged by this call.`,
      { reason: 'obsidian_timeout', recovery: { hint: TURN_TIMEOUT_HINT } },
    );
  }

  /**
   * Reject a `2xx` note read that actually served a folder listing. The Local
   * REST API answers `GET`/`HEAD /vault/<dir>` with `200` and a JSON listing
   * for every `Accept` type, so status never distinguishes a directory from a
   * note and each read projection fails differently downstream — the markdown
   * one silently returns the listing as note body, the JSON ones fail schema
   * validation with no reason attached.
   *
   * The discriminator is a pair of response headers, verified against Local
   * REST API v5.0.3: a file read always carries `Content-Disposition:
   * attachment; filename="…"` (whatever its own media type — a vault `.json`
   * file reports `application/json` too, which is why content type alone can't
   * decide it), while the folder listing carries no such header and is always
   * `application/json`. Scoped to `/vault/` because that is the only route
   * where a path can name a directory; `/active/` and `/periodic/` always
   * resolve to one file.
   */
  #assertNotDirectory(res: UndiciResponse, path: string): void {
    if (!path.startsWith('/vault/')) return;
    if (res.headers.get('content-disposition') !== null) return;
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.includes('application/json')) return;
    const display = displayPath(path);
    throw validationError(`${display} is a directory, not a note.`, {
      path: display,
      reason: 'path_is_directory',
    });
  }

  /**
   * Reject a `2xx` folder listing that actually served a file. The inverse of
   * `#assertNotDirectory`, read off the same header: a trailing slash is a
   * no-op upstream, so `GET /vault/<file>/` answers `200`
   * with the file's own body and `Content-Disposition: attachment`. Without
   * this guard the body reaches `res.json()`, which throws an untyped
   * `SyntaxError` on markdown and — worse — succeeds on a vault `.json` file,
   * handing the walk a listing with no `files` array.
   */
  #assertNotFile(res: UndiciResponse, path: string): void {
    if (!path.startsWith('/vault/')) return;
    if (res.headers.get('content-disposition') === null) return;
    const display = displayPath(path);
    throw validationError(`${display} is a file, not a directory.`, {
      path: display,
      reason: 'path_is_file',
    });
  }

  /**
   * The plugin's capability report, fetched at most once per service instance
   * and only when a failure is ambiguous without it — never as a startup probe.
   *
   * Deliberately not routed through `#request`: this runs while a caller is
   * already waiting on a failed request, so it takes neither the retry budget
   * nor the full request timeout. Every failure resolves to `undefined`, which
   * callers must read as "unknown" and fall back on — a diagnostic must never
   * sink the response it was issued to diagnose.
   *
   * The cache never expires, and does not need to: it is read only to word an
   * error on a call that already failed. Installing the missing extension
   * mid-session makes the route resolve, so no 404 arrives to be classified.
   * A report the markdown-patch negotiation already read (`#markdownPatchFormat`)
   * seeds it, so the two share one `GET /`.
   */
  async #vaultCapabilities(ctx: Context): Promise<VaultStatus | undefined> {
    this.#capabilities ??= this.#probeCapabilities(ctx);
    const capabilities = await this.#capabilities;
    if (!capabilities) this.#capabilities = undefined;
    return capabilities;
  }

  async #probeCapabilities(ctx: Context): Promise<VaultStatus | undefined> {
    const deadline = AbortSignal.timeout(CAPABILITY_PROBE_TIMEOUT_MS);
    try {
      const url = `${this.#config.baseUrl}/`;
      const res = await this.#fetch(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${this.#config.apiKey}` },
        dispatcher: this.#dispatcher,
        ...this.#tlsInit(url),
        signal: ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline,
      });
      if (!res.ok) return;
      return normalizeVaultStatus((await res.json()) as RawVaultStatus);
    } catch {
      return;
    }
  }

  /**
   * Classify an upstream error response and throw.
   *
   * **Containment invariant.** Four things leave this method on the wire and
   * nothing else: a message authored in this file, the caller's own identifier
   * (`data.path` on a note route, `data.commandId` on a command, neither on a
   * route that carries no caller input — see `callerIdentifier`), the HTTP
   * status (`data.status`, default branch), and the calling tool's own
   * contract `reason` (whose `recovery` the framework fills at the handler
   * boundary). The upstream's response body never
   * crosses, in any branch, under any key.
   *
   * That is stricter than redaction, deliberately. The Local REST API
   * interleaves genuine diagnostics with vault data in one string: a rejected
   * JSONLogic tree names the note the plugin was evaluating when it gave up
   * (`(while processing <path>)`) and, when `regexp`'s operands are reversed,
   * quotes that note's body back as the pattern it failed to compile; 5xx
   * bodies relay Node `fs` errors carrying the vault's absolute on-disk
   * location. `PathPolicy` gates the success path only, so none of that is
   * scoped to what the caller may read. The two halves cannot be separated
   * reliably — the pattern echo is delimited by characters the note body may
   * itself contain, so any parse that keeps "the diagnostic half" fails open
   * on exactly the input a caller controls, and failing open is the wrong
   * direction for a containment control. So containment wins: the upstream
   * text is read here only to *classify*, and what the caller receives is this
   * file's own account of the failure. A misclassification therefore costs
   * accuracy, never containment.
   *
   * The body is not discarded. It rides as `cause`, which the framework's
   * error handler walks into the log record and neither client surface
   * serializes — `ErrorOptions` makes `cause` non-enumerable, the tool error
   * envelope is built from `code`/`message`/`data` alone, and so is the
   * JSON-RPC error object the SDK emits for resources.
   *
   * `opts.requestedUrl` — the absolute URL actually fetched — rides the same
   * channel for the same reason. `path` stays the vault route both call sites
   * supply: the branches below classify on its prefix and `displayPath()`
   * renders it as the caller wrote it, while the base URL is deployment detail
   * that has no place on the wire. It does belong in the log, though, since a
   * malformed `OBSIDIAN_BASE_URL` is otherwise invisible behind a clean-looking
   * 404 (issue #122).
   *
   * `opts.method` is classification input only: the same upstream status and
   * wording mean different things on a whole-file write than elsewhere. So is
   * `opts.destination`, set on a `MOVE` alone; an error about that path carries
   * it as `data.path`, being the caller's own input too.
   *
   * Issues #104, #116, #122, and #159.
   */
  async #throwForStatus(
    res: UndiciResponse,
    path: string,
    ctx: Context,
    opts: {
      destination?: string | undefined;
      listRead?: boolean | undefined;
      method: string;
      requestedUrl: string;
    },
  ): Promise<never> {
    // Read inside the attempt (`#send`), so this is the body already in memory.
    const text = await res.text();
    const body = parseJsonObject(text);
    const display = displayPath(path);
    /** Classification input and log payload only — never a wire value. */
    const upstreamMsg = typeof body?.message === 'string' ? body.message : text.trim();
    const cause = new UpstreamErrorText(upstreamMsg, opts.requestedUrl);
    const data = (reason?: string) => ({
      ...callerIdentifier(path),
      ...(reason !== undefined ? { reason } : {}),
    });

    switch (res.status) {
      case 401:
        throw unauthorized(
          'Obsidian Local REST API rejected the API key. Verify OBSIDIAN_API_KEY matches the value in Obsidian → Settings → Local REST API.',
          data(),
          { cause },
        );
      case 403:
        // Sent for the configuration folder, and for a name too long to look up, which the plugin takes for it.
        if (opts.destination !== undefined && body?.errorCode === 40321) {
          throw destinationRefused(opts.destination, cause);
        }
        throw forbidden(
          'Obsidian Local REST API forbids this request. Check the plugin permissions.',
          data(),
          { cause },
        );
      case 404: {
        /**
         * A markdown-patch 2.0 PATCH whose section is not in the note answers
         * 404 like a missing note, told apart only by the engine's wording —
         * as does a `within` write whose body block the note no longer has.
         * The 1.x format reports the same miss as a 400 (below).
         */
        if (
          /\bcould not resolve (?:heading|block) target\b|`within` index -?\d+ is out of range\b/i.test(
            upstreamMsg,
          )
        ) {
          throw sectionTargetMissing(path, cause);
        }
        if (path.startsWith('/active/')) {
          throw notFound(
            'No file is currently active in Obsidian — open a file in the app first.',
            data('no_active_file'),
            { cause },
          );
        }
        if (path.startsWith('/periodic/')) {
          /**
           * Two different failures answer identically here. Local REST API
           * v5.0.2 removed the built-in `/periodic/` routes — a request against
           * a version past that, with no companion extension registered to
           * re-add them, gets Express's route-miss 404, byte-identical to the
           * plugin's own "that note does not exist". Only the capability report
           * separates them, and an unreadable one keeps the older, weaker
           * reading rather than asserting a cause it cannot see.
           */
          if (periodicRoutesAbsent(await this.#vaultCapabilities(ctx))) {
            throw notFound(
              `This vault's Local REST API serves no /periodic/ routes: plugin v5.0.2 removed them, and the companion extension that restores them (${PERIODIC_EXTENSION_ID}) is not registered here.`,
              data('periodic_unsupported'),
              { cause },
            );
          }
          const dateMatch = /\/(\d{4})\/(\d{2})\/(\d{2})\/?$/.exec(path);
          const suffix = dateMatch ? ` for ${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}` : '';
          throw notFound(
            `No ${periodOf(path)} note found${suffix}. Check that the Periodic Notes plugin is enabled and the note exists.`,
            data('periodic_not_found'),
            { cause },
          );
        }
        if (path.startsWith('/commands/')) {
          throw notFound(
            `Unknown Obsidian command: ${display}. Use \`obsidian_list_commands\` to discover valid command IDs.`,
            data('command_unknown'),
            { cause },
          );
        }
        /**
         * A plugin without the `MOVE` method answers as it does for a missing
         * file, body included. Only the version it reports tells them apart.
         */
        if (opts.destination !== undefined && moveUnsupported(await this.#vaultCapabilities(ctx))) {
          throw configurationError(
            `This vault's Local REST API plugin cannot move files: version ${MOVE_ADDED_IN.join('.')} added that. ${display} is unchanged.`,
            data('move_unsupported'),
            { cause },
          );
        }
        /**
         * A folder listing 404s for two reasons the upstream does not
         * separate: the folder is not there, or it is there and holds no
         * files — the plugin computes the listing from loaded vault files, so
         * an empty folder never reports. The recovery names both; the reason
         * at least keeps the object right, where `note_missing` sent a caller
         * who just listed a folder off to look for a note.
         */
        if (opts.listRead) {
          throw notFound(`Directory not found: ${display}`, data('directory_missing'), { cause });
        }
        throw notFound(`Not found: ${display}`, data('note_missing'), { cause });
      }
      case 405:
        throw validationError(
          `${display} cannot accept this method (often: the path is a directory, not a file).`,
          data('path_is_directory'),
          { cause },
        );
      case 400: {
        /**
         * A malformed JSONLogic tree is rejected by the plugin's query parser
         * with a bare 400. Keyed on the exact route rather than the message,
         * because the upstream wording varies with which parse stage failed
         * and `/search/simple/` (text mode) shares the `/search/` prefix
         * without sharing the cause.
         *
         * The uncompilable-`regexp` case is named separately: it is the
         * ordinary failure of a hand-written backlink query, and it is also
         * the one whose upstream text quotes a note body. Classifying it here
         * keeps the diagnostic a caller needs without relaying the pattern
         * that carries it. The `logic_invalid` contract recovery supplies the
         * operand order, and the framework mirrors it onto both surfaces.
         */
        if (routeOf(path) === '/search/') {
          throw validationError(
            /invalid regular expression/i.test(upstreamMsg)
              ? 'The Local REST API could not compile a `regexp` operand in the JSONLogic tree. `regexp` takes `[PATTERN, VALUE]` — with the operands reversed, the note field is compiled as the pattern.'
              : 'The Local REST API could not evaluate the JSONLogic tree.',
            data('logic_invalid'),
            { cause },
          );
        }
        if (
          opts.destination !== undefined &&
          (body?.errorCode === 40021 || body?.errorCode === 40022)
        ) {
          throw destinationRefused(opts.destination, cause);
        }
        // Content-preexists is a more specific case nested inside the broader
        // "could not be applied" family — branch on it first so retries with
        // identical content surface the right reason and recovery (toggle
        // `applyIfContentPreexists`) instead of the general patch-rejection copy.
        if (/content-already-preexists-in-target/i.test(upstreamMsg)) {
          throw contentPreexists(path, cause);
        }
        // The 1.x engine names a section the note lacks with the `invalid-target`
        // reason token; 2.0 answers the same miss with a 404 (above).
        if (/\binvalid-target\b/i.test(upstreamMsg)) {
          throw sectionTargetMissing(path, cause);
        }
        // Local REST API returns 400 with errorCode 40005 when the target note's
        // existing YAML frontmatter cannot be parsed (on PATCH or document-map
        // reads). Match on numeric errorCode alone, ahead of patchRejection, so
        // upstream wording never shifts the classification.
        if (body?.errorCode === 40005) {
          throw validationError(
            `The Local REST API could not parse the YAML frontmatter of ${display}.`,
            data('frontmatter_invalid'),
            { cause },
          );
        }
        /**
         * Every other patch refusal: the content does not fit a target that
         * exists. Each shape gets this file's own sentence, picked from the 1.x
         * reason token or the 2.0 engine's wording; the upstream text itself is
         * read only to choose, per the containment invariant above.
         */
        const rejection = patchRejection(upstreamMsg, body?.errorCode);
        if (rejection !== undefined) {
          throw validationError(
            `The Local REST API could not apply the patch to ${display}${rejection ? `: ${rejection}` : ''}.`,
            data('patch_rejected'),
            { cause },
          );
        }
        // Periodic Notes plugin returns 400 with "Specified period is not enabled"
        // when the requested period (daily/weekly/monthly/...) is disabled in the
        // user's plugin settings. Distinct from periodic_not_found (404) — caller
        // can enable it or fall back to an explicit path target.
        if (path.startsWith('/periodic/') && /\bnot enabled\b/i.test(upstreamMsg)) {
          throw validationError(
            `The ${periodOf(path)} period is not enabled in Obsidian's Periodic Notes plugin settings. Enable it there, or address the note by an explicit vault path instead.`,
            data('periodic_disabled'),
            { cause },
          );
        }
        throw validationError(
          `Obsidian Local REST API rejected the request to ${display} as malformed (HTTP 400).`,
          data(),
          { cause },
        );
      }
      default: {
        // markdown-patch 2.0 refuses duplicate content with a 409; 1.x with the 400 above.
        if (res.status === 409 && /\balready contains the content\b/i.test(upstreamMsg)) {
          throw contentPreexists(path, cause);
        }
        /**
         * A `MOVE` refused over its destination, with the file still in place.
         * The plugin looks for a file there itself (409) and passes on what
         * Obsidian's rename and the disk refuse after that as a 500: a name that
         * was taken in between, one with a character the system forbids, a
         * reserved or badly ended one on Windows, one that is too long.
         */
        if (opts.destination !== undefined) {
          const refusal = /\bFailed to move file: (.{0,40})/i.exec(upstreamMsg)?.[1] ?? '';
          if (body?.errorCode === 40920 || /^Destination file already exists/i.test(refusal)) {
            throw conflict(
              `'${opts.destination}' already exists.`,
              { path: opts.destination, reason: 'file_exists' },
              { cause },
            );
          }
          if (/^(?:File names? (?:cannot|is forbidden)|ENAMETOOLONG)\b/i.test(refusal)) {
            throw destinationRefused(opts.destination, cause);
          }
        }
        /**
         * A whole-file `PUT` or `POST` creates the note through Obsidian's
         * `Vault.create` whenever the vault index, which is case-sensitive,
         * holds no file under that exact name — and `Vault.create` throws
         * "File already exists." when the disk does. On a case-insensitive
         * filesystem that is a note whose name differs only in letter case;
         * a file Obsidian does not index (a dot-file) refuses the same way.
         * The plugin relays it as a 500 whose message ends in that sentence
         * on a line of its own; the phrase inside other text (a filesystem
         * `EEXIST` naming another path) is a different failure. A `Conflict`
         * keeps it out of the retry loop: the next attempt meets the same
         * file. The tools name the existing note from the folder listing.
         */
        if (
          res.status === 500 &&
          (opts.method === 'PUT' || opts.method === 'POST') &&
          path.startsWith('/vault/') &&
          /(?:^|\n)[ \t]*file already exists\.?\s*$/i.test(upstreamMsg)
        ) {
          throw conflict(
            `Obsidian refused to create ${display}: a file already exists on disk at that path under different letter case, or one Obsidian does not index.`,
            data('case_variant_exists'),
            { cause },
          );
        }
        /**
         * Unhandled 4xx and all 5xx. `httpStatusToErrorCode` supplies the same
         * canonical mapping `httpErrorFromResponse` would (the whole 5xx range
         * except 504 → ServiceUnavailable, 504 → Timeout) without that
         * helper's response-derived extras: its message ends in the upstream's
         * reason phrase and `data.statusText` repeats it, upstream-authored
         * text the containment invariant above keeps off the wire. The body
         * it captures stays server-side by default, but this method has read
         * the body already to classify it, and keeps it on `cause`.
         *
         * Two `data` fields are re-attached by hand because both steer
         * `withRetry` and neither carries vault content:
         *
         * - `retryAfter` is a duration the backoff paces itself against, so
         *   dropping it with the rest would quietly change retry timing.
         * - `retryable: false` on a 501 is the in-band opt-out. 501 shares
         *   ServiceUnavailable's transient code, so without the flag a method
         *   the plugin does not implement would burn the full retry budget on
         *   a result that cannot change.
         */
        const retryAfter = res.headers.get('retry-after');
        throw new McpError(
          httpStatusToErrorCode(res.status) ?? JsonRpcErrorCode.InternalError,
          `Obsidian Local REST API returned HTTP ${res.status}.`,
          {
            ...data(),
            status: res.status,
            ...(retryAfter !== null ? { retryAfter } : {}),
            ...(res.status === 501 ? { retryable: false } : {}),
          },
          { cause },
        );
      }
    }
  }
}

/**
 * Count, per tag, the notes carrying it or a tag nested under it. Each note's
 * `tags` is the plugin's per-note tag list — strings, deduplicated, `#`
 * stripped, not parent-expanded — so one note carrying `work/a` and `work/b`
 * adds 1 to `work`, and an untagged note adds nothing. Tags come back in
 * order of first appearance.
 */
function countTagsPerNote(notes: readonly Pick<ScopedNote, 'tags'>[]): ObsidianTag[] {
  const counts = new Map<string, number>();
  for (const { tags } of notes) {
    const noteTags = new Set<string>();
    for (const tag of tags) {
      const parts = tag.split('/');
      for (let depth = 1; depth <= parts.length; depth++) {
        noteTags.add(parts.slice(0, depth).join('/'));
      }
    }
    for (const name of noteTags) {
      if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  return Array.from(counts, ([name, count]) => ({ name, count }));
}

/**
 * `path` less its leading and trailing `/` runs, as `/^\/+|\/+$/g` leaves it,
 * found by scanning in from each end: the regex retries at every `/` of a run
 * inside the path, in time quadratic in the run.
 */
export function trimSlashes(path: string): string {
  let start = 0;
  let end = path.length;
  while (start < end && path[start] === '/') start++;
  while (end > start && path[end - 1] === '/') end--;
  return path.slice(start, end);
}

/**
 * The text a whole file given as JSON holds: a string's own characters, any
 * other value serialized without spaces. The server does this because the plugin
 * can't be relied on to: 5.5.0 and later write a value that isn't a string and
 * then answer 500, and every version refuses to append one.
 */
function textOfJson(content: string, path: string): string {
  const value = parseJsonContent(content.replace(/^\uFEFF/, ''), path);
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** A file's bytes as text: a leading byte-order mark left out, U+FFFD for each byte that doesn't decode. */
function decodeText(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/** `file` with `note` when both hold the same text, so nothing parsed from an older text goes with a newer one. */
function withSameNote(file: FileText, note: NoteJson): EditableText {
  return note.content === file.text ? { ...file, note } : file;
}

/**
 * `note` with the properties and tags its text holds. Obsidian reads them from
 * `.md` files alone, so the plugin reports none for any other Markdown file.
 */
function withOwnMetadata(note: NoteJson): NoteJson {
  if (isMdPath(note.path) || !takesMarkdown(note.path, note.content)) return note;
  const frontmatter = propertiesIn(note.content);
  const tags = listTagsFromContent(note.content, frontmatter);
  return { ...note, frontmatter, tags: [...new Set([...tags.frontmatter, ...tags.inline])] };
}

/** The failure of a property write that `editProperty` refused, with nothing written. */
function propertyError(
  path: string,
  { operation, target: key }: PatchInstruction,
  refused: Extract<PropertyEdit, { ok: false }>,
): McpError {
  const spellings = refused.otherSpellings;
  const literals = [key, ...spellings];
  if (refused.reason === 'missing') {
    const hint =
      spellings.length > 0
        ? `, but it has ${describeSpellings(spellings)}.`
        : '. Names match exactly, letter case included.';
    return validationError(
      `${path} has no property named '${key}'${hint}`,
      { path, reason: 'section_target_missing' },
      { literals },
    );
  }
  const verb = operation === 'replace' ? 'set' : `${operation} to`;
  return validationError(
    `Cannot ${verb} the property '${key}' in ${path}: ${refused.problem}`,
    {
      path,
      reason: refused.reason === 'type_mismatch' ? 'patch_rejected' : 'frontmatter_invalid',
    },
    { literals },
  );
}

/** True for the failure of a request on a note path that holds no file. */
function isNoteMissing(err: unknown): boolean {
  return err instanceof McpError && err.data?.reason === 'note_missing';
}

/** The names that start a section address in the plugin's URLs, as in `/vault/Note.md/heading/Plan`. */
const RESERVED_NAMES: ReadonlySet<string> = new Set(['block', 'heading', 'frontmatter']);

/** What to do about a `reserved_name` under a path list, where no tool can create the file. */
const RESERVED_NAME_SCOPED_HINT =
  'Choose a path without that name, or ask the user to create the file in Obsidian: once it is there, it can be read, written, and opened.';

/**
 * Run a whole-file write to `path`, and rethrow its 404 as `reserved_name` when
 * the path holds one of {@link RESERVED_NAMES}. The plugin looks for a file at
 * the path before it takes such a name for a section address, so only a file
 * that is not there yet is out of reach, percent-encoded or not.
 *
 * With `restrictsReads` no tool creates a file there, since
 * `obsidian_open_in_ui` then goes through this API too. The hint says so in
 * place of the one the write tools declare, which sends the caller to that tool.
 */
async function namingReservedName<T>(
  path: string,
  { restrictsReads }: PathPolicy,
  write: () => Promise<T>,
): Promise<T> {
  try {
    return await write();
  } catch (err) {
    const name = path.split(/[/\\]/).find((segment) => RESERVED_NAMES.has(segment));
    if (name === undefined || !isNoteMissing(err)) throw err;
    throw validationError(
      `The Local REST API cannot create ${path}: it reads the name '${name}' in a path as the start of a section address. Nothing was written.`,
      {
        path,
        reason: 'reserved_name',
        ...(restrictsReads ? { recovery: { hint: RESERVED_NAME_SCOPED_HINT } } : {}),
      },
      { cause: err },
    );
  }
}

/**
 * `content` as the note reads back once the plugin has written it: without a
 * leading byte-order mark, which its body parser drops, and lone surrogates
 * replaced as UTF-8 encoding replaces them.
 */
function storedText(content: string): string {
  return content.toWellFormed().replace(/^\uFEFF/, '');
}

/**
 * Encode a vault-relative path for the URL. Splits on `/` and `\` (so
 * Windows-style separators are honored), URL-encodes each segment, and
 * rejoins with `/` since the Local REST API plugin expects forward slashes.
 *
 * Rejects `.` and `..` segments here rather than relying on the upstream Local
 * REST API plugin to normalize them — with `OBSIDIAN_READ_PATHS` unset,
 * `PathPolicy` allows every path no deny prefix covers, and `..` is
 * unreserved per RFC 3986 so
 * `encodeURIComponent` leaves it intact. This is the single chokepoint before
 * URL construction, so guard vault escape here. Backslash is treated as a
 * separator so `..\..\etc` traverses identically to `../../etc` and can't
 * sneak past as a single opaque segment.
 */
export function encodeVaultPath(path: string): string {
  const segments = path.split(/[/\\]/).filter((seg) => seg.length > 0);
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      /**
       * Recovery is written inline rather than left solely to the framework's
       * contract fill so direct service callers outside tool/resource handlers
       * still receive the same static guidance every path-taking contract
       * declares for `path_traversal`.
       */
      throw validationError(`Path traversal not allowed: '${path}'`, {
        path,
        reason: 'path_traversal',
        recovery: {
          hint: 'Supply a vault-relative path with no `.` or `..` segments, e.g. "Projects/Note.md". Use obsidian_list_notes to browse the vault.',
        },
      });
    }
  }
  return segments.map((seg) => encodeURIComponent(seg)).join('/');
}

/** `path` as the vault writes one: names joined by single slashes, none leading. Throws `path_traversal` as `encodeVaultPath` does. */
function vaultPath(path: string): string {
  return decodeURIComponent(encodeVaultPath(path));
}

/**
 * `path` as Obsidian names a file it creates or renames: a no-break space
 * becomes a plain one, and accents are composed. The plugin compares the
 * spelling it is sent with what is on the disk, so one Obsidian would change
 * has to be changed before that: sent as typed, a name that is taken, or a
 * folder that is there, comes back as an unexplained `500`.
 */
export function asObsidianNames(path: string): string {
  return normalizeNames(path.replace(/[\u00a0\u202f]/g, ' '), 'NFC');
}

/** The folder part of a vault path, `''` at the root, and the name after it. */
function splitPath(path: string): { folder: string; name: string } {
  const at = path.lastIndexOf('/');
  return { folder: path.slice(0, Math.max(0, at)), name: path.slice(at + 1) };
}

/**
 * Locate the match span inside the `context` window the upstream ships with
 * it, and name the subject its `start`/`end` index.
 *
 * There are two subjects. For a **body match** the subject is the note text
 * and the window is `body.slice(max(0, start - contextLength), end + contextLength)`,
 * so the span sits `min(start, contextLength)` characters into `context`. For a
 * **filename match** the subject is the note's basename and the plugin returns
 * that basename whole as `context`, so the span sits at `start` — which runs
 * past `min(start, contextLength)` as soon as the name is longer than the
 * window. A single hit's `matches[]` can carry both kinds.
 *
 * `match.source` (`"filename"` / `"content"`, plugin 5.0.3+) names the subject
 * outright. Without it, `context === basename` is the cheap separator, but it
 * is not decisive: a body window whose left edge is trimmed can coincide with
 * the basename (a note whose own name is quoted in its body), and then the two
 * readings disagree. Where they do, the text settles it — the correct reading
 * reproduces the match — and an inconclusive check keeps the filename reading.
 *
 * Plugin 5.1.0+ widens a body window by one code unit rather than split a
 * surrogate pair (`widenToCodePointBoundaries`), so the window can start one
 * character before `start - contextLength` — see `bodyWindowOffset`.
 */
function contextRelativeSpan(
  m: RawSimpleSearchMatch,
  filename: string,
  contextLength: number,
  tokens: string[],
): ResolvedSpan {
  const { start, end, source } = m.match;
  const span = end - start;
  const at = (subject: ResolvedSpan['subject'], i: number): ResolvedSpan => ({
    context: m.context,
    match: { start, end, contextStart: i, contextEnd: i + span },
    subject,
  });
  /**
   * The matched text is a run of coalesced token occurrences, so it opens with
   * one token and closes with one. A reading shifted by a character fails
   * that: upstream reports every occurrence, so a token beginning one
   * character early, or ending one character late, would have been coalesced
   * into this span already.
   */
  const reproduces = (i: number) => {
    const slice = m.context.slice(i, i + span).toLowerCase();
    return (
      slice.length === span &&
      tokens.some((t) => slice.startsWith(t)) &&
      tokens.some((t) => slice.endsWith(t))
    );
  };
  if (source === 'filename') return at('filename', start);
  const bodyStart = bodyWindowOffset(m, contextLength, reproduces);
  if (source === 'content') return at('body', bodyStart);

  const basename = (filename.split('/').pop() ?? filename).replace(/\.[^./]+$/, '');
  if (m.context !== basename) return at('body', bodyStart);
  if (start === bodyStart) return at('filename', start);
  return reproduces(start) || !reproduces(bodyStart)
    ? at('filename', start)
    : at('body', bodyStart);
}

/**
 * Where a body match sits in its window: `min(start, contextLength)`, or one
 * further when upstream widened the left edge to keep a surrogate pair whole.
 *
 * The widening happens only when the window is not clipped at the note start
 * and its unwidened edge fell on a low surrogate, and it leaves a window that
 * opens on a whole pair. A window that simply begins on a pair looks the same
 * from `context` alone, so between the two candidate offsets the one that
 * reproduces the match wins; a tie keeps the unwidened reading, which is also
 * correct for plugins that predate the widening.
 */
function bodyWindowOffset(
  m: RawSimpleSearchMatch,
  contextLength: number,
  reproduces: (i: number) => boolean,
): number {
  const base = Math.min(m.match.start, contextLength);
  if (m.match.start <= contextLength) return base;
  if (!isHighSurrogate(m.context.charCodeAt(0)) || !isLowSurrogate(m.context.charCodeAt(1))) {
    return base;
  }
  return !reproduces(base) && reproduces(base + 1) ? base + 1 : base;
}

/**
 * Merge a hit's spans into the match locations `TextSearchHit` carries.
 * `prepareSimpleSearch` coalesces only token occurrences that overlap or
 * touch, so each word of a phrase arrives as its own span with a
 * near-identical window.
 *
 * Walking the spans in upstream order, a location takes the next span when all
 * of these hold:
 *
 * - Same subject. Body and basename offsets have different origins.
 * - `next.start - location.end ≤ 2 × contextLength`, which is when the two
 *   windows overlap or abut. The union window is then contiguous and no longer
 *   than the two it replaces, so a merge never grows the response.
 * - The location does not already hold that span's case-folded text. Without
 *   this bound a common token chains transitively across a whole note into a
 *   single unbounded window that counts once against `maxMatchesPerHit`.
 * - The windows agree on the text they share. The stitch is computed from
 *   each window's real extent, so it follows edge clipping and surrogate
 *   widening; a disagreement means the offsets are wrong, and refusing beats
 *   fabricating note text.
 *
 * A query with a single distinct token is left alone, so single-word results
 * keep one match per occurrence.
 */
function mergeIntoLocations(
  spans: ResolvedSpan[],
  distinctTokens: number,
  contextLength: number,
): TextSearchHit['matches'] {
  if (distinctTokens < 2) return spans.map(({ context, match }) => ({ context, match }));
  const locations: ResolvedSpan[] = [];
  let current: { location: ResolvedSpan; texts: Set<string> } | undefined;
  for (const span of spans) {
    const text = matchedText(span);
    if (current && !current.texts.has(text)) {
      const joined = joinLocation(current.location, span, contextLength);
      if (joined) {
        current.location = joined;
        current.texts.add(text);
        continue;
      }
    }
    if (current) locations.push(current.location);
    current = { location: span, texts: new Set([text]) };
  }
  if (current) locations.push(current.location);
  return locations.map(({ context, match }) => ({ context, match }));
}

function matchedText(span: ResolvedSpan): string {
  return span.context.slice(span.match.contextStart, span.match.contextEnd).toLowerCase();
}

/** `location` extended through `next`, or `undefined` when the two may not merge. */
function joinLocation(
  location: ResolvedSpan,
  next: ResolvedSpan,
  contextLength: number,
): ResolvedSpan | undefined {
  if (next.subject !== location.subject) return;
  const gap = next.match.start - location.match.end;
  if (gap < 0 || gap > 2 * contextLength) return;
  /** Subject offsets of each window's first character. */
  const left = location.match.start - location.match.contextStart;
  const nextLeft = next.match.start - next.match.contextStart;
  const offset = nextLeft - left;
  const shared = location.context.length - offset;
  if (offset < 0 || shared < 0) return;
  const head = next.context.slice(0, shared);
  if (location.context.slice(offset, offset + head.length) !== head) return;
  return {
    context: location.context + next.context.slice(shared),
    match: {
      start: location.match.start,
      end: next.match.end,
      contextStart: location.match.contextStart,
      contextEnd: next.match.end - left,
    },
    subject: location.subject,
  };
}

/**
 * The upstream error body and the URL it answered, carried as the `cause` of
 * everything `#throwForStatus` throws.
 *
 * `cause` is the one channel that reaches the server's logs without reaching
 * the client, which is what lets the containment invariant hold while the
 * text stays available for debugging and for the classifiers below. Both facts
 * go in the `Error` message so the framework's cause-chain extractor records
 * them. Each is also kept as its own field: the classifiers match on `text`
 * alone, so a request URL can never satisfy a pattern meant for the body.
 */
class UpstreamErrorText extends Error {
  constructor(
    readonly text: string,
    readonly requestedUrl: string,
  ) {
    super([text, `[requested: ${requestedUrl}]`].filter(Boolean).join(' '));
    this.name = 'UpstreamErrorText';
  }
}

/**
 * The upstream body behind an error, when `#throwForStatus` raised it. Walks
 * the `cause` chain rather than reading one level: `withRetry` re-wraps an
 * exhausted error, so on a retry-safe method the carrier sits a level deeper
 * than the throw site left it.
 */
function upstreamTextOf(err: unknown): string | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < 4; depth++) {
    if (current instanceof UpstreamErrorText) return current.text;
    if (!(current instanceof Error)) return;
    current = current.cause;
  }
  return;
}

/**
 * True for the V8 `RangeError: Invalid string length` the Local REST API
 * surfaces (as an opaque HTTP 500) when it cannot concatenate the response.
 * Read off the `cause` carrier: since the containment invariant on
 * `#throwForStatus`, the upstream text appears on neither the message nor
 * `data`, and this is the only place it survives.
 */
function isStringCapacityOverflow(err: unknown): boolean {
  return /invalid string length/i.test(upstreamTextOf(err) ?? '');
}

/**
 * Normalize the upstream `GET /` payload. `apiExtensions` entries arrive as a
 * whole `PluginManifest` spread plus the extension's `routes` and `mcpTools`;
 * only the identity trio is kept, since that is all either the capability
 * check or a calling agent reads.
 */
function normalizeVaultStatus(raw: RawVaultStatus): VaultStatus {
  const extensions = raw.apiExtensions?.flatMap((e): ApiExtension[] =>
    typeof e.id === 'string'
      ? [
          {
            id: e.id,
            ...(typeof e.name === 'string' ? { name: e.name } : {}),
            ...(typeof e.version === 'string' ? { version: e.version } : {}),
          },
        ]
      : [],
  );
  return {
    /** Absent means the plugin did not accept the key, which is not authenticated. */
    authenticated: raw.authenticated === true,
    service: raw.service,
    status: raw.status,
    ...(raw.versions ? { versions: raw.versions } : {}),
    ...(raw.manifest ? { manifest: raw.manifest } : {}),
    ...(extensions ? { apiExtensions: extensions } : {}),
  };
}

/**
 * True when this plugin build cannot serve `/periodic/` at all: version past
 * the removal, and the companion extension absent from a capability report
 * that actually listed its extensions.
 *
 * The version is the deciding factor, not extension presence — `apiExtensions`
 * predates the removal and reads empty on older builds that still route
 * `/periodic/` natively. A missing `apiExtensions` key means the report was
 * unauthenticated (the plugin omits it there) and so says nothing either way.
 */
function periodicRoutesAbsent(capabilities: VaultStatus | undefined): boolean {
  const extensions = capabilities?.apiExtensions;
  if (!extensions) return false;
  if (!atLeastVersion(capabilities.versions?.self, PERIODIC_ROUTES_REMOVED_IN)) return false;
  return !extensions.some((e) => e.id === PERIODIC_EXTENSION_ID);
}

/** Dotted-version comparison against a numeric floor. Unparseable reads as "below". */
function atLeastVersion(version: string | undefined, floor: readonly number[]): boolean {
  if (!version) return false;
  const parts = version.split('.').map((p) => Number.parseInt(p, 10));
  for (const [i, bound] of floor.entries()) {
    const part = parts[i];
    if (part === undefined || Number.isNaN(part)) return false;
    if (part !== bound) return part > bound;
  }
  return true;
}

/** True when the plugin reports a version from before `MOVE`. A report that could not be read says nothing. */
function moveUnsupported(capabilities: VaultStatus | undefined): boolean {
  const version = capabilities?.versions?.self;
  return version !== undefined && !atLeastVersion(version, MOVE_ADDED_IN);
}

/** `invalid_destination` for a path Obsidian, or the disk under it, does not take. */
function destinationRefused(destination: string, cause: Error): McpError {
  return validationError(
    `Obsidian does not accept '${destination}' as a file path: a name in it is too long, reserved, or holds a character this vault's system does not allow, such as ':'.`,
    { path: destination, reason: 'invalid_destination' },
    { cause },
  );
}

/** Whether a `MOVE` that failed with `err` can have been carried out: it got no answer, or a `5xx`. */
function mayHaveMoved(err: unknown): boolean {
  if (!(err instanceof McpError)) return true;
  const { reason, status } = err.data ?? {};
  return (
    reason === 'obsidian_timeout' ||
    reason === 'obsidian_unreachable' ||
    (typeof status === 'number' && status >= 500)
  );
}

/**
 * `failure`, a `MOVE`'s, with where the file was found afterwards: its message
 * goes on with that, and its hint says how to go on. A move that got no answer
 * can still be waiting in Obsidian, which is why repeating it blindly is never
 * the advice.
 */
function moveFailure(
  failure: unknown,
  from: string,
  to: string,
  whereabouts: 'neither' | 'source' | 'unknown',
): unknown {
  if (!(failure instanceof McpError)) return failure;
  // The plugin answers 500. A 502 to 504 comes from a proxy before it, and the move can still be going on.
  const answered = failure.data?.status === 500;
  const pending = answered
    ? ''
    : ' The move may be waiting behind an earlier one, and can still happen.';
  const found = {
    neither: `Obsidian now lists it at neither '${from}' nor '${to}'.`,
    source: `The file is still at '${from}'.${pending}`,
    unknown: `Checking where the file is failed too, so it may be at '${from}' or at '${to}'.${pending}`,
  }[whereabouts];
  const check =
    'Look for the file with obsidian_list_notes, and repeat the call only if it has not moved.';
  const { hint } = (failure.data?.recovery ?? {}) as { hint?: string };
  return new McpError(
    failure.code,
    `${failure.message} ${found}`,
    {
      ...failure.data,
      path: from,
      recovery: {
        hint: answered
          ? `${check} A name used as a folder in the destination may be a file: if so, choose another destination.`
          : failure.data?.reason === 'obsidian_unreachable'
            ? `${hint} ${check}`
            : `Obsidian may be showing an "Update links" dialog that someone has to answer first: ask the user to look. ${check}`,
      },
    },
    { cause: failure, literals: [from, to] },
  );
}

/**
 * `failure`, of a request a move makes before its `MOVE`, saying that nothing
 * was moved, with a hint that fits a call that can simply be repeated. What such
 * a request finds out about the source is an answer and comes back as it is.
 */
export function unsentMove(failure: unknown, from: string): unknown {
  if (!(failure instanceof McpError)) return failure;
  const { reason, recovery } = failure.data ?? {};
  if (reason === 'note_missing' || reason === 'path_is_directory') return failure;
  const own = (recovery as { hint?: string } | undefined)?.hint;
  const hint =
    reason === 'obsidian_unreachable'
      ? 'Confirm Obsidian is running with the Local REST API plugin enabled, then repeat the call as it is.'
      : own === undefined || reason === 'obsidian_timeout'
        ? 'Repeat the call as it is. If it keeps failing, check that Obsidian responds.'
        : own;
  return new McpError(
    failure.code,
    `${failure.message} The move was not sent, and '${from}' is unchanged.`,
    { ...failure.data, path: from, recovery: { hint } },
    { cause: failure, literals: [from] },
  );
}

/** The period segment of a `/periodic/…` request path, for message copy. */
function periodOf(urlPath: string): string {
  return /^\/periodic\/(daily|weekly|monthly|quarterly|yearly)\//.exec(urlPath)?.[1] ?? 'periodic';
}

/**
 * Why the plugin refused a patch, in this file's words: `''` for a refusal it
 * cannot place more precisely, `undefined` when the response is not a patch
 * refusal at all. A refusal is the plugin's `PatchFailed` (40080, both
 * formats) or 2.0's `InvalidPatchInstruction` (40081), recognized by code or by
 * `PatchFailed`'s fixed wording. The detail is chosen from the 1.x engine's
 * reason token or the 2.0 engine's message; neither is ever returned.
 */
function patchRejection(upstreamMsg: string, errorCode: unknown): string | undefined {
  const refused =
    errorCode === 40080 || errorCode === 40081 || /\bcould not be applied\b/i.test(upstreamMsg);
  if (!refused) return;
  if (/\bis not a table\b/i.test(upstreamMsg)) {
    return 'the target is not a table, so it cannot take table rows';
  }
  /**
   * The 1.x engine reports a row whose cell count does not match the table
   * under this same token — its table writer rethrows every failure as "not a
   * table" — so the sentence names both.
   */
  if (/content-type-invalid-for-target/i.test(upstreamMsg)) {
    return "the target is not a table, or a row's cell count does not match the table's column count";
  }
  if (/table-content-incorrect-column-count|\bcell\(s\);.*\bcolumn\(s\)/i.test(upstreamMsg)) {
    return "a row's cell count does not match the table's column count";
  }
  if (errorCode === 40081 || /\bcontent-type-invalid\b/i.test(upstreamMsg)) {
    return 'the content does not have the shape this target takes';
  }
  return '';
}

/** The request path with its query string dropped — the route alone. */
function routeOf(urlPath: string): string {
  return urlPath.split('?')[0] ?? urlPath;
}

/**
 * The caller's identifier for an error on `urlPath`, keyed by the input it
 * echoes — the same convention `nameRegex` and `contextLength` follow. A note
 * route carries the note as `path`; `/commands/<id>/` carries the ID as
 * `commandId`, which is what `obsidian_execute_command` calls it. Every other
 * route (`/`, `/tags/`, `/commands/`, `/search/`, `/search/simple/`) carries
 * no caller identifier, so it gets no key — `path` there used to hold the
 * route string itself, which names no note (issue #130).
 */
function callerIdentifier(
  urlPath: string,
): { path: string } | { commandId: string } | Record<string, never> {
  if (NOTE_ROUTE_PREFIXES.some((prefix) => urlPath.startsWith(prefix))) {
    return { path: displayPath(urlPath) };
  }
  if (/^\/commands\/[^/]+\/?$/.test(routeOf(urlPath))) {
    return { commandId: displayPath(urlPath) };
  }
  return {};
}

/** The section a write names is not in the note at `urlPath`. */
function sectionTargetMissing(urlPath: string, cause?: unknown): McpError {
  return validationError(
    `Section target not found in ${displayPath(urlPath)}. Use \`obsidian_get_note\` with \`format: "document-map"\` to list available headings, blocks, and frontmatter fields, then retry with one of those locators.`,
    { ...callerIdentifier(urlPath), reason: 'section_target_missing' },
    { cause },
  );
}

/** A write to a heading whose full path several headings of the note at `path` have. `named` is the heading, quoted. */
function repeatedHeading(path: string, named: string, candidates: string[]): McpError {
  return conflict(
    `Heading ${named} occurs ${candidates.length} times in ${path}, so a section write cannot tell which one to edit.`,
    {
      path,
      reason: 'ambiguous_section',
      candidates,
      recovery: {
        hint: `Every heading in \`candidates\` has the same full path, so no section locator picks one. Rename all but one of them so each path is unique — obsidian_replace_in_note can rewrite a heading line — then retry. obsidian_get_note with format "section" reads the first occurrence.`,
      },
    },
  );
}

/** The failure of a rename or a delete that `changeSection` refused, with nothing written. */
function sectionRefused(
  path: string,
  { target, type }: ChangeableSection,
  { operation }: SectionChange,
  refused: SectionRefusal,
): McpError {
  const { reason } = refused;
  const named = type === 'heading' ? `'${target}'` : `'^${target}'`;
  switch (reason) {
    case 'section_target_missing': {
      const { candidates } = refused;
      if (candidates.length === 0) return sectionTargetMissing(`/vault/${encodeVaultPath(path)}`);
      return validationError(
        `${path} has no heading with the full path ${named}. A ${operation} takes a heading only by its full path, and these end in that name: ${candidates.join(', ')}.`,
        {
          path,
          reason,
          candidates,
          recovery: {
            hint: `If this repeats a call that may already have applied, read the note's document map before anything else: once the section is gone or renamed, nothing is left to do. Otherwise retry with the path in \`candidates\` that you mean as \`section.target\`.`,
          },
        },
        { literals: candidates },
      );
    }
    case 'ambiguous_section':
      if (type === 'heading') return repeatedHeading(path, named, refused.candidates);
      return conflict(
        `The block ID ${named} occurs more than once in ${path}, so a ${operation} cannot tell which block it means.`,
        {
          path,
          reason,
          recovery: {
            hint: 'Change the ID on all but one of the blocks with obsidian_replace_in_note, matching the text around it, then retry.',
          },
        },
      );
    case 'invalid_name':
      return validationError(
        `Cannot rename ${type} ${named} in ${path} to the name in \`content\`: ${refused.problem}. Nothing was written.`,
        { path, reason },
      );
    case 'nested_block':
      return validationError(
        `Cannot delete ${type} ${named} in ${path}: ${refused.problem}. Nothing was written.`,
        { path, reason },
      );
  }
}

/** An append or a prepend whose content the section in the note at `urlPath` already holds. */
function contentPreexists(urlPath: string, cause?: unknown): McpError {
  return validationError(
    `The supplied content already appears at the target in ${displayPath(urlPath)}. Pass \`applyIfContentPreexists: true\` to force-apply, or change the content.`,
    { ...callerIdentifier(urlPath), reason: 'content_preexists' },
    { cause },
  );
}

/**
 * Classify a rejected `fetch` (`phase: 'request'`, no response at all) or a
 * rejected body read after the headers arrived (`phase: 'body'`), or return
 * `undefined` to leave it as thrown.
 *
 * The two runtimes put the code in different places: Bun on the thrown error
 * itself, Node's undici one level down on `cause` under a bare `TypeError:
 * fetch failed` (or `terminated`, mid-body). Both levels are read, and the
 * result is built from the code alone, so a Bun and a Node rejection produce
 * the same message and `data`. Neither the runtime's own text nor the URL it
 * names reaches the wire; the rejection rides as `cause`, the channel
 * `#throwForStatus` uses for the same reason. A connection that fails mid-body
 * is the same `obsidian_unreachable`, worded for a plugin that answered and
 * then went away rather than one never reached.
 *
 * The recovery hint is written inline, as `encodeVaultPath` writes
 * `path_traversal`'s: both failures are the operator's to fix and reachable
 * from every tool and resource — including the two resources that declare no
 * `errors[]` for the framework's contract fill to resolve against.
 */
function classifyFetchRejection(err: unknown, phase: 'body' | 'request'): McpError | undefined {
  const codes = [err, err instanceof Error ? err.cause : undefined].flatMap((e) => {
    const code = (e as { code?: unknown } | null | undefined)?.code;
    return typeof code === 'string' ? [code] : [];
  });

  const certificate = codes.find((code) => CERTIFICATE_REJECTION_CODES.has(code));
  if (certificate !== undefined) {
    return configurationError(
      `The Obsidian Local REST API's TLS certificate failed verification (${certificate}).`,
      {
        reason: 'certificate_rejected',
        recovery: {
          hint: "OBSIDIAN_VERIFY_SSL=true accepts only a certificate this runtime trusts, and the Local REST API's HTTPS port serves a self-signed one by default. Set OBSIDIAN_VERIFY_SSL=false, or point OBSIDIAN_BASE_URL at the plugin's plain-HTTP port (27123 by default).",
        },
      },
      { cause: err },
    );
  }
  if (codes.some((code) => CONNECTION_FAILURE_CODES.has(code))) {
    return phase === 'request'
      ? serviceUnavailable(
          'Could not connect to the Obsidian Local REST API.',
          {
            reason: 'obsidian_unreachable',
            recovery: {
              hint: 'Confirm Obsidian is running with the Local REST API plugin enabled, and that OBSIDIAN_BASE_URL names the host and port the plugin listens on.',
            },
          },
          { cause: err },
        )
      : serviceUnavailable(
          'The Obsidian Local REST API closed the connection before its response finished.',
          {
            reason: 'obsidian_unreachable',
            recovery: {
              hint: 'Obsidian may have quit, or reloaded the Local REST API plugin, while answering. Confirm it is running with the plugin enabled; a write it was answering may already have applied, so read the note before repeating one.',
            },
          },
          { cause: err },
        );
  }
  return;
}

/** Resolves after `ms`, or rejects with the reason of `signal` as soon as it aborts. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Run one request attempt — its fetch and its body read — under a timer of
 * `timeoutMs` joined to `signal`. The timer aborts with a reason held here,
 * and both runtimes reject the pending fetch or body read with that very
 * instance, so its expiry is told from every other abort by identity, never
 * by the `TimeoutError` name a caller's cancellation or a scoped search's
 * deadline can carry too: `onExpiry` replaces only that rejection. The timer
 * is cleared however the attempt ends. A timer rather than
 * `AbortSignal.timeout`, for the reason `withScopedDeadline` gives.
 */
async function withRequestTimer<T>(
  signal: AbortSignal,
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
  onExpiry: (expiry: DOMException) => unknown,
): Promise<T> {
  const timer = new AbortController();
  const expiry = new DOMException(`Request timer of ${timeoutMs} ms expired`, 'TimeoutError');
  const id = setTimeout(() => timer.abort(expiry), timeoutMs);
  try {
    return await run(AbortSignal.any([signal, timer.signal]));
  } catch (err) {
    throw err === expiry ? onExpiry(expiry) : err;
  } finally {
    clearTimeout(id);
  }
}

/**
 * `res` with its body read into memory, as an equivalent response a caller
 * reads with no I/O left. Called inside the attempt, so the signal that bounds
 * the fetch bounds the transfer too: the request timer, a caller's
 * cancellation, and a dropped connection all land while the attempt can still
 * classify and retry them, rather than in a caller's `res.json()` afterwards.
 * Parsing stays with the caller, outside the retry loop, since a body that
 * does not parse reads the same on every attempt.
 */
async function buffered(res: UndiciResponse): Promise<UndiciResponse> {
  const bytes = await res.arrayBuffer();
  // A null-body status (204, 304) refuses any body, an empty one included.
  return new Response(bytes.byteLength > 0 ? bytes : null, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

/**
 * Convert an internal URL path (e.g. `/vault/Projects/My%20Note.md`) to the
 * vault-relative form a caller would recognize. Used in error messages so the
 * user sees the same path they sent in.
 */
function displayPath(urlPath: string): string {
  if (urlPath.startsWith('/active/')) return '(active file)';
  const noQuery = routeOf(urlPath);
  let decoded: string;
  try {
    decoded = decodeURIComponent(noQuery);
  } catch {
    decoded = noQuery;
  }
  const periodic =
    /^\/periodic\/(daily|weekly|monthly|quarterly|yearly)\/(?:(\d{4})\/(\d{2})\/(\d{2})\/?)?$/.exec(
      decoded,
    );
  if (periodic) {
    const [, period, y, mo, d] = periodic;
    return y && mo && d
      ? `${period} note for ${y}-${mo}-${d}`
      : `${period} note for the current period`;
  }
  for (const prefix of ['/vault/', '/open/', '/commands/']) {
    if (decoded.startsWith(prefix)) {
      return decoded.slice(prefix.length).replace(/\/+$/, '') || decoded;
    }
  }
  return decoded;
}

/**
 * Read the `Content-Length` header from a HEAD response and parse it as a
 * non-negative integer byte count. Throws when the upstream omits the header
 * or returns a non-numeric value — the size helpers don't fall back to GET.
 */
function parseContentLength(res: UndiciResponse, url: string): number {
  const raw = res.headers.get('content-length');
  if (raw === null) {
    throw new Error(
      `Obsidian Local REST API HEAD response missing Content-Length header for ${url}.`,
    );
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`Obsidian Local REST API returned invalid Content-Length '${raw}' for ${url}.`);
  }
  return n;
}

/**
 * Resolve the Omnisearch URL. Override wins. Otherwise: take the host from
 * `OBSIDIAN_BASE_URL`, force `http:` (Omnisearch is HTTP-only), swap port
 * `27123/27124` → `51361`. `127.0.0.1` is mapped to `localhost` because
 * Omnisearch (1.31.0) listens on host `localhost` by default, which binds the
 * one address `localhost` resolves to first — `::1` on a macOS host, so a
 * literal `127.0.0.1` would be refused there — and requesting `localhost`
 * reaches whichever address that is. Falls back to `http://localhost:51361`
 * on any URL parse failure (config validation catches malformed `baseUrl`, so
 * this is belt-and-suspenders).
 */
function deriveOmnisearchUrl(config: ServerConfig): string {
  if (config.omnisearchUrl) return config.omnisearchUrl.replace(/\/+$/, '');
  try {
    const u = new URL(config.baseUrl);
    const host = u.hostname === '127.0.0.1' ? 'localhost' : u.hostname;
    return `http://${host}:${OMNISEARCH_DEFAULT_PORT}`;
  } catch {
    return `http://localhost:${OMNISEARCH_DEFAULT_PORT}`;
  }
}

function normalizeOmnisearchHit(raw: RawOmnisearchHit): OmnisearchHit {
  return {
    basename: raw.basename,
    excerpt: cleanExcerpt(raw.excerpt),
    filename: raw.path,
    foundWords: raw.foundWords,
    matches: raw.matches,
    score: raw.score,
  };
}

/**
 * Normalize Omnisearch's excerpt HTML: `<br>` → `\n`, decode the entities
 * the upstream actually emits (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&#039;`,
 * `&apos;`, plus numeric `&#NNN;` / `&#xNN;`). Omnisearch's HTTP API adds no
 * highlight markup; it marks matches only in its own UI.
 */
function cleanExcerpt(excerpt: string): string {
  return excerpt
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => safeCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n) => safeCodePoint(Number(n)))
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function safeCodePoint(cp: number): string {
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff) return '';
  return String.fromCodePoint(cp);
}

function parseJsonObject(text: string): UpstreamErrorBody | undefined {
  if (!text) return;
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' ? (v as UpstreamErrorBody) : undefined;
  } catch {
    return;
  }
}

let _service: ObsidianService | undefined;

export function initObsidianService(
  config: ServerConfig = getServerConfig(),
  fetchImpl?: ObsidianFetch,
): void {
  _service = new ObsidianService(config, fetchImpl);
}

/** Test-only: directly install an instance (e.g., one backed by a stub fetch). */
export function setObsidianService(service: ObsidianService | undefined): void {
  _service = service;
}

export function getObsidianService(): ObsidianService {
  if (!_service) {
    throw new Error('ObsidianService not initialized — call initObsidianService() in setup().');
  }
  return _service;
}
