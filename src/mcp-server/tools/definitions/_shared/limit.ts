/**
 * @fileoverview Shared `limit` schema builder, over-cap clamping, notice
 * composition, and cursor-rejection helper for paged list/search tools
 * (`obsidian_search_notes`, `obsidian_list_notes`, `obsidian_list_tags`,
 * `obsidian_list_commands`).
 * @module mcp-server/tools/definitions/_shared/limit
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { invalidParams, type McpError } from '@cyanheads/mcp-ts-core/errors';
import { ATTR_MCP_TOOL_NAME, createCounter } from '@cyanheads/mcp-ts-core/utils';

/** OTel counter name emitted whenever a caller-requested `limit` is clamped to a tool's cap. */
export const LIMIT_CLAMPED_METRIC = 'obsidian.limit.clamped';

/** Counter incremented once per clamped tool call, attributed by `mcp.tool.name` only. */
export const limitClampedCounter = createCounter(
  LIMIT_CLAMPED_METRIC,
  'Number of tool calls whose requested limit exceeded the tool cap and was clamped.',
  '{calls}',
);

/**
 * Build the `limit` input schema for a paged tool.
 *
 * Uses `.optional().meta({ default })` instead of `.default(defaultLimit)` so
 * omitted `limit` stays `undefined` in parsed handler input — letting
 * continuation calls distinguish "omitted (inherit cursor's limit)" from an
 * explicit override matching the default — while still advertising `"default"`
 * in the emitted JSON Schema.
 *
 * Under `clampLimits: true` (default, `OBSIDIAN_CLAMP_LIMITS=true`), no `.max()`
 * is attached so values above `cap` reach the handler and clamp cleanly with a
 * notice. Under `clampLimits: false`, `.max(cap)` restores strict rejection.
 */
export function limitSchema(opts: {
  cap: number;
  clampLimits: boolean;
  defaultLimit: number;
  description: string;
}) {
  const base = opts.clampLimits ? z.number().int().min(1) : z.number().int().min(1).max(opts.cap);
  return base.optional().meta({ default: opts.defaultLimit }).describe(opts.description);
}

/** Resolved page size after applying continuation precedence and cap clamping. */
export interface ResolvedLimit {
  /** Effective page size applied to this call (`<= cap`). */
  applied: number;
  /** Whether `requested` exceeded `cap` and was clamped down to `applied`. */
  clamped: boolean;
  /** Human-readable clamp disclosure for `ctx.enrich.notice`, present only when clamped. */
  notice: string | undefined;
  /** Effective requested limit before clamping (`input.limit ?? cursorLimit ?? defaultLimit`). */
  requested: number;
}

/**
 * Resolve the page size for a call using continuation precedence:
 * `input.limit ?? cursorLimit ?? defaultLimit`, clamped to `cap`.
 *
 * When clamped, logs once via `ctx.log.info`, increments
 * `obsidian.limit.clamped` with `{ 'mcp.tool.name': toolName }`, and returns a
 * notice string naming both requested and applied values so callers compose it
 * with any empty/truncation/stop notice.
 */
export function resolveLimit(opts: {
  cap: number;
  ctx: Context;
  cursorLimit?: number | undefined;
  defaultLimit: number;
  requested?: number | undefined;
  toolName: string;
}): ResolvedLimit {
  const requested = opts.requested ?? opts.cursorLimit ?? opts.defaultLimit;
  if (requested <= opts.cap) {
    return { requested, applied: requested, clamped: false, notice: undefined };
  }

  const applied = opts.cap;
  opts.ctx.log.info('Clamped requested limit to tool maximum', {
    toolName: opts.toolName,
    requested,
    applied,
    cap: opts.cap,
  });
  limitClampedCounter.add(1, { [ATTR_MCP_TOOL_NAME]: opts.toolName });
  return {
    requested,
    applied,
    clamped: true,
    notice: `Requested \`limit\` (${requested}) exceeds the ${opts.cap} maximum; clamped to ${applied}.`,
  };
}

/**
 * Join one or more non-empty notice fragments into a single string for
 * `ctx.enrich.notice` / `ctx.enrich.truncated({ guidance })`, which are
 * last-wins. Returns `undefined` when every fragment is absent or empty.
 */
export function composeNotices(...parts: ReadonlyArray<string | undefined>): string | undefined {
  const filtered = parts.filter((part): part is string => Boolean(part));
  return filtered.length > 0 ? filtered.join(' ') : undefined;
}

const CURSOR_ECHO_CAP = 50;

/** Truncate a rejected cursor at 50 code units without splitting a surrogate pair. */
function echoCursor(cursor: string): string {
  if (cursor.length <= CURSOR_ECHO_CAP) return cursor;
  const last = cursor.charCodeAt(CURSOR_ECHO_CAP - 1);
  const cut = last >= 0xd800 && last <= 0xdbff ? CURSOR_ECHO_CAP - 1 : CURSOR_ECHO_CAP;
  return `${cursor.slice(0, cut)}...`;
}

/**
 * Build an `InvalidParams` (`reason: 'invalid_cursor'`) error matching
 * `decodeCursor`'s wire contract (truncated `cursor` echo, `literals: ['cursor']`,
 * and actionable `recovery.hint`).
 */
export function invalidCursorError(cursor: string, detail?: string): McpError {
  const message = detail
    ? `Invalid pagination cursor: ${detail}`
    : 'Invalid pagination cursor. The cursor may be expired, corrupted, or from a different request.';
  return invalidParams(
    message,
    {
      cursor: echoCursor(cursor),
      reason: 'invalid_cursor',
      recovery: {
        hint: 'Omit cursor to start from the first page, or pass the next-page cursor from the previous response unchanged.',
      },
    },
    { literals: ['cursor'] },
  );
}
