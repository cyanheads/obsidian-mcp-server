/**
 * @fileoverview obsidian_list_tags — the most-used tags in the vault, with usage counts.
 * Wraps `ObsidianService.listTags` — the plugin's `/tags/` endpoint, or under
 * OBSIDIAN_READ_PATHS or OBSIDIAN_DENY_PATHS the tags of readable notes only, counted
 * per note — then shapes it for an LLM caller: `nameRegex` and `minCount` narrow the
 * candidate set, the survivors are ordered by usage, and `limit` + opaque `cursor`
 * pagination keep exploratory calls bounded while allowing full traversal. The
 * `obsidian://tags` resource wraps the same service call but keeps snapshot semantics —
 * unsorted, uncapped — so the two surfaces differ by design.
 * @module mcp-server/tools/definitions/obsidian-list-tags.tool
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { decodeCursor, encodeCursor } from '@cyanheads/mcp-ts-core/utils';
import { getObsidianService } from '@/services/obsidian/obsidian-service.js';
import { composeNotices, invalidCursorError, limitSchema, resolveLimit } from './_shared/limit.js';
import { inlineCode } from './_shared/markdown.js';
import { nameRegexSafetyIssue } from './_shared/regex-safety.js';

/** Bounded so the first exploratory call cannot return the whole tag distribution. */
const DEFAULT_TAG_LIMIT = 200;
/**
 * Set far above any plausible vault's tag cardinality so "give me everything" is
 * reachable by asking for a number, with no `0`-means-uncapped sentinel — to a
 * model reading the schema, `0` reads as "return none".
 */
const MAX_TAG_LIMIT = 10_000;

interface ListTagsCursorState {
  limit: number;
  offset: number;
}

/**
 * Build the `obsidian_list_tags` tool. `clampLimits` mirrors
 * `OBSIDIAN_CLAMP_LIMITS` (default `true`): values above `MAX_TAG_LIMIT` clamp
 * to the cap with a notice when true, or fail schema validation when false.
 */
export function buildListTagsTool({ clampLimits = true }: { clampLimits?: boolean } = {}) {
  return tool('obsidian_list_tags', {
    description: `List the vault's tags with usage counts, ordered by count descending and paged by \`limit\` (default ${DEFAULT_TAG_LIMIT}, max ${MAX_TAG_LIMIT}) with opaque \`cursor\` / \`nextCursor\` continuation — the response says so when more tags remain. Includes hierarchical parents: \`work/tasks\` contributes to both \`work\` and \`work/tasks\`. Narrow with \`nameRegex\` for a known prefix or \`minCount\` to drop the single-use tail. To find notes by tag, use \`obsidian_search_notes\` in jsonlogic mode, where a note's \`tags\` hold only its own tags as written: \`{"in": ["work", {"var": "tags"}]}\` matches \`work\` exactly, and \`{"some": [{"var": "tags"}, {"regexp": ["^work(/|$)", {"var": ""}]}]}\` adds its nested tags.`,
    annotations: { readOnlyHint: true, idempotentHint: true },
    input: z.object({
      nameRegex: z
        .string()
        .optional()
        .describe(
          'Optional ECMAScript regex (no flags, ≤256 chars, no nested quantifiers like `(a+)+`) matched against the bare tag name (no leading `#`). Hierarchical tags like `work/tasks` are matched as the full string. Use character classes (`[Mm]cp`) for case-insensitivity.',
        ),
      minCount: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          'Keep only tags used at least this many times. Omit (or pass 0) for no filter. On a vault with a long single-use tail this drops it in one argument.',
        ),
      limit: limitSchema({
        defaultLimit: DEFAULT_TAG_LIMIT,
        cap: MAX_TAG_LIMIT,
        clampLimits,
        description: `Maximum tags to return per page, applied after \`nameRegex\` and \`minCount\` and after ordering by count descending (default ${DEFAULT_TAG_LIMIT}, max ${MAX_TAG_LIMIT}). Omit on continuation calls to inherit the cursor's page size, or pass a new value to override it.${clampLimits ? ` Values above ${MAX_TAG_LIMIT} clamp to ${MAX_TAG_LIMIT} with a notice.` : ''} When more tags remain, the response reports \`truncated\`, \`shown\`, \`cap\`, and \`nextCursor\`.`,
      }),
      cursor: z
        .string()
        .optional()
        .describe(
          'Opaque cursor from a prior response. Omit for the first page. Must be paired with the same `nameRegex` and `minCount` filters; continuation calls inherit the previous page size unless `limit` is explicitly supplied.',
        ),
    }),
    output: z.object({
      tags: z
        .array(
          z
            .object({
              name: z.string().describe('Tag name without the leading `#`.'),
              count: z
                .number()
                .describe(
                  'Times the tag, or a tag nested under it, occurs across the vault. When OBSIDIAN_READ_PATHS or OBSIDIAN_DENY_PATHS is set: the number of readable notes carrying the tag or a tag nested under it.',
                ),
            })
            .describe('A tag with its usage count.'),
        )
        .describe(
          'Matching tags ordered by `count` descending, ties broken by name ascending, truncated to `appliedFilters.limit`.',
        ),
      totalCount: z
        .number()
        .describe('Total matching tags after `nameRegex` and `minCount`, across all pages.'),
      nextCursor: z
        .string()
        .optional()
        .describe(
          'Opaque cursor for the next page. Omitted on the last page (do not treat absent as null).',
        ),
      appliedFilters: z
        .object({
          nameRegex: z.string().optional().describe('nameRegex filter applied to this listing.'),
          minCount: z
            .number()
            .optional()
            .describe('minCount filter applied to this listing. Absent when none was supplied.'),
          limit: z.number().describe('Page size applied to this listing.'),
        })
        .describe('Filters and page size that produced this listing.'),
    }),
    enrichment: {
      notice: z
        .string()
        .optional()
        .describe(
          'Guidance when no tags matched the applied filters, when the vault has no tags, when `limit` was clamped, or — since `ctx.enrich.truncated` routes its guidance here — when more tags remain past this page.',
        ),
      truncated: z
        .boolean()
        .optional()
        .describe('True when more matching tags remain past this page.'),
      shown: z.number().optional().describe('Number of tags returned on this page.'),
      cap: z.number().optional().describe('The `limit` that was applied.'),
    },
    auth: ['tool:obsidian_list_tags:read'],
    errors: [
      {
        reason: 'regex_invalid',
        code: JsonRpcErrorCode.ValidationError,
        when: 'The supplied `nameRegex` is not a valid ECMAScript regex.',
        recovery:
          'Use a valid ECMAScript regex (e.g. `^mcp/.*`), or omit nameRegex to disable filtering.',
      },
      {
        reason: 'regex_unsafe',
        code: JsonRpcErrorCode.ValidationError,
        when: 'The supplied `nameRegex` is well-formed but exceeds the 256-character limit or contains nested quantifiers known to cause catastrophic backtracking.',
        recovery:
          'Avoid nested quantifiers like `(a+)+` or `(.*)*`. Use a simpler pattern (e.g. `^mcp/.*`), or omit nameRegex to disable filtering.',
      },
      {
        reason: 'invalid_cursor',
        thrownBy: 'service',
        code: JsonRpcErrorCode.InvalidParams,
        when: 'The supplied `cursor` is malformed, tampered, belongs to a different tool, or does not match the current `nameRegex` / `minCount` filters.',
        recovery:
          'Omit cursor to start from the first page, or pass the next-page cursor from the previous response unchanged with the same filters.',
      },
    ],

    async handler(input, ctx) {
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

      const minCount = input.minCount ?? 0;
      const normMinCount = minCount > 0 ? minCount : undefined;

      /** Decode and validate cursor against active filters before any upstream call. */
      const cursorState = decodeListTagsCursor(
        input.cursor,
        { nameRegex, minCount: normMinCount },
        ctx,
      );
      const offset = cursorState?.offset ?? 0;
      const { applied: limit, notice: clampNotice } = resolveLimit({
        requested: input.limit,
        cursorLimit: cursorState?.limit,
        defaultLimit: DEFAULT_TAG_LIMIT,
        cap: MAX_TAG_LIMIT,
        toolName: 'obsidian_list_tags',
        ctx,
      });

      const svc = getObsidianService();

      /**
       * Order is load-bearing: narrow, then rank, then slice. Truncation and
       * `totalCount` are measured against the post-filter candidate count —
       * reporting the raw vault total would describe tags `minCount` had
       * already excluded as things the page size withheld.
       */
      const candidates = (await svc.listTags(ctx))
        .filter((t) => (regex ? regex.test(t.name) : true))
        .filter((t) => t.count >= minCount)
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

      const totalCount = candidates.length;
      const tags =
        offset >= totalCount
          ? []
          : candidates.slice(offset, offset + limit).map((t) => ({ name: t.name, count: t.count }));
      const hasMore = offset + limit < totalCount;
      const nextCursor = hasMore
        ? encodeCursor({
            offset: offset + limit,
            limit,
            tool: 'list_tags',
            ...(nameRegex ? { nameRegex } : {}),
            ...(normMinCount !== undefined ? { minCount: normMinCount } : {}),
          })
        : undefined;

      const appliedFilters = {
        ...(nameRegex ? { nameRegex } : {}),
        ...(normMinCount !== undefined ? { minCount: normMinCount } : {}),
        limit,
      };

      if (totalCount === 0) {
        /**
         * Keyed on the narrowing filters only. `limit` is always present and
         * never causes an empty result, so folding it in here would make the
         * "this vault has no tags at all" case unreachable.
         */
        const narrowing = describeFilters({ ...appliedFilters, limit: undefined });
        const emptyNotice = narrowing
          ? `No tags matched ${narrowing}. Loosen or drop the filters to widen the listing.`
          : svc.policy.restrictsReads
            ? 'No tags found in the notes the path policy makes readable.'
            : 'No tags found. The vault may have no tagged notes.';
        const notice = composeNotices(clampNotice, emptyNotice);
        if (notice) ctx.enrich.notice(notice);
      } else if (offset >= totalCount) {
        const pastEndNotice = `No tags on this page (offset ${offset} is at or past the ${totalCount} matching tags). Omit \`cursor\` to start from the first page.`;
        const notice = composeNotices(clampNotice, pastEndNotice);
        if (notice) ctx.enrich.notice(notice);
      } else if (hasMore) {
        const raiseHint = limit < MAX_TAG_LIMIT ? `, raise \`limit\` (max ${MAX_TAG_LIMIT})` : '';
        const lead =
          offset === 0
            ? `Showing the ${tags.length} most-used of ${totalCount} matching tags.`
            : `Showing ${tags.length} of ${totalCount} matching tags (offset ${offset}).`;
        const guidance = `${lead} Pass \`nextCursor\` for the next page${raiseHint}, or narrow with \`nameRegex\` / \`minCount\`.`;
        ctx.enrich.truncated({
          shown: tags.length,
          cap: limit,
          guidance: composeNotices(clampNotice, guidance) ?? guidance,
        });
      } else if (clampNotice) {
        ctx.enrich.notice(clampNotice);
      }

      return {
        tags,
        totalCount,
        ...(nextCursor !== undefined ? { nextCursor } : {}),
        appliedFilters,
      };
    },

    format: (result) => {
      const suffix = describeFilters(result.appliedFilters);
      const lines = [
        `**${result.tags.length} of ${result.totalCount} tags**${suffix ? ` · ${suffix}` : ''}`,
      ];
      if (result.nextCursor) {
        lines.push(`_Next page cursor: ${inlineCode(result.nextCursor)}_`);
      }
      if (result.tags.length > 0) {
        lines.push('');
        for (const t of result.tags) lines.push(`- ${inlineCode(`#${t.name}`)} (${t.count})`);
      }
      return [{ type: 'text', text: lines.join('\n') }];
    },
  });
}

/**
 * Static specimen for the MCP definition linter and direct unit tests (built
 * with default `clampLimits: true`). `src/index.ts` constructs the live tool
 * via `buildListTagsTool({ clampLimits: config.clampLimits })`.
 */
export const obsidianListTags = buildListTagsTool();

/**
 * Decode and validate an `obsidian_list_tags` cursor against the active
 * `nameRegex` and `minCount` filters. Rejects malformed, cross-tool, tampered,
 * or filter-mismatched cursors as `InvalidParams` (`reason: 'invalid_cursor'`).
 */
function decodeListTagsCursor(
  cursor: string | undefined,
  expected: { minCount: number | undefined; nameRegex: string | undefined },
  ctx: Context,
): ListTagsCursorState | undefined {
  if (cursor === undefined) return undefined;
  const decoded = decodeCursor(cursor, ctx);
  if (decoded.tool !== 'list_tags') {
    throw invalidCursorError(cursor, 'cursor belongs to a different tool.');
  }
  if (decoded.nameRegex !== undefined && typeof decoded.nameRegex !== 'string') {
    throw invalidCursorError(cursor, 'malformed nameRegex in cursor.');
  }
  if (
    decoded.minCount !== undefined &&
    (typeof decoded.minCount !== 'number' ||
      !Number.isSafeInteger(decoded.minCount) ||
      decoded.minCount <= 0)
  ) {
    throw invalidCursorError(cursor, 'malformed minCount in cursor.');
  }
  if (decoded.nameRegex !== expected.nameRegex || decoded.minCount !== expected.minCount) {
    throw invalidCursorError(
      cursor,
      'cursor filters do not match the current `nameRegex` / `minCount`.',
    );
  }
  return { offset: decoded.offset, limit: decoded.limit };
}

/** Human-readable echo of the filters and page size behind a listing. */
function describeFilters(filters: {
  limit?: number | undefined;
  minCount?: number | undefined;
  nameRegex?: string | undefined;
}): string {
  const parts: string[] = [];
  if (filters.nameRegex) parts.push(`nameRegex=${inlineCode(filters.nameRegex)}`);
  if (filters.minCount !== undefined) parts.push(`minCount=${filters.minCount}`);
  if (filters.limit !== undefined) parts.push(`limit=${filters.limit}`);
  return parts.join(' · ');
}
