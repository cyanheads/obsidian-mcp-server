/**
 * @fileoverview obsidian_list_commands — list Obsidian command-palette commands.
 * Gated behind `OBSIDIAN_ENABLE_COMMANDS=true` alongside `obsidian_execute_command`.
 * Optional `nameRegex` narrows the upstream payload, results sort deterministically
 * by `id` ascending, and `limit` + opaque `cursor` pagination keep exploratory
 * calls bounded while allowing full traversal on plugin-heavy vaults.
 * @module mcp-server/tools/definitions/obsidian-list-commands.tool
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { decodeCursor, encodeCursor, escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { getObsidianService } from '@/services/obsidian/obsidian-service.js';
import { composeNotices, invalidCursorError, limitSchema, resolveLimit } from './_shared/limit.js';
import { inlineCode } from './_shared/markdown.js';
import { nameRegexSafetyIssue } from './_shared/regex-safety.js';

/** Bounded so an exploratory listing on a plugin-heavy vault does not dump hundreds of commands at once. */
const DEFAULT_COMMAND_LIMIT = 200;
const MAX_COMMAND_LIMIT = 1_000;

interface ListCommandsCursorState {
  limit: number;
  offset: number;
}

/**
 * Build the `obsidian_list_commands` tool. `clampLimits` mirrors
 * `OBSIDIAN_CLAMP_LIMITS` (default `true`): values above `MAX_COMMAND_LIMIT`
 * clamp to the cap with a notice when true, or fail schema validation when
 * false.
 */
export function buildListCommandsTool({ clampLimits = true }: { clampLimits?: boolean } = {}) {
  return tool('obsidian_list_commands', {
    description: `List the Obsidian command-palette commands available in the active vault with their IDs and display names, ordered by \`id\` ascending and paged by \`limit\` (default ${DEFAULT_COMMAND_LIMIT}, max ${MAX_COMMAND_LIMIT}) with opaque \`cursor\` / \`nextCursor\` continuation — the response says so when more commands remain. Filter to a subset with the optional \`nameRegex\` matched against the display name.`,
    annotations: { readOnlyHint: true, idempotentHint: true },
    input: z.object({
      nameRegex: z
        .string()
        .optional()
        .describe(
          'Optional ECMAScript regex (no flags, ≤256 chars, no nested quantifiers like `(a+)+`) matched against the command display name (not the slug-shaped `id`). Use character classes (`[Tt]emplater`) for case-insensitivity.',
        ),
      limit: limitSchema({
        defaultLimit: DEFAULT_COMMAND_LIMIT,
        cap: MAX_COMMAND_LIMIT,
        clampLimits,
        description: `Maximum commands to return per page, applied after \`nameRegex\` and after ordering by \`id\` ascending (default ${DEFAULT_COMMAND_LIMIT}, max ${MAX_COMMAND_LIMIT}). Omit on continuation calls to inherit the cursor's page size, or pass a new value to override it.${clampLimits ? ` Values above ${MAX_COMMAND_LIMIT} clamp to ${MAX_COMMAND_LIMIT} with a notice.` : ''} When more commands remain, the response reports \`truncated\`, \`shown\`, \`cap\`, and \`nextCursor\`.`,
      }),
      cursor: z
        .string()
        .optional()
        .describe(
          'Opaque cursor from a prior response. Omit for the first page. Must be paired with the same `nameRegex` filter; continuation calls inherit the previous page size unless `limit` is explicitly supplied.',
        ),
    }),
    output: z.object({
      commands: z
        .array(
          z
            .object({
              id: z.string().describe('Command ID — the slug used to invoke the command.'),
              name: z.string().describe('Display name of the command.'),
            })
            .describe('An Obsidian command-palette entry.'),
        )
        .describe(
          'Matching commands ordered by `id` ascending, truncated to `appliedFilters.limit`.',
        ),
      totalCount: z
        .number()
        .describe('Total matching commands after `nameRegex`, across all pages.'),
      nextCursor: z
        .string()
        .optional()
        .describe(
          'Opaque cursor for the next page. Omitted on the last page (do not treat absent as null).',
        ),
      appliedFilters: z
        .object({
          nameRegex: z.string().optional().describe('nameRegex filter applied to this listing.'),
          limit: z.number().describe('Page size applied to this listing.'),
        })
        .describe('Filters and page size that produced this listing.'),
    }),
    enrichment: {
      notice: z
        .string()
        .optional()
        .describe(
          'Guidance when no commands matched, when `cursor` is past the last command, when `limit` was clamped, or when more commands remain past this page.',
        ),
      truncated: z
        .boolean()
        .optional()
        .describe('True when more matching commands remain past this page.'),
      shown: z.number().optional().describe('Number of commands returned on this page.'),
      cap: z.number().optional().describe('The `limit` that was applied.'),
    },
    auth: ['tool:obsidian_list_commands:read'],
    errors: [
      {
        reason: 'regex_invalid',
        code: JsonRpcErrorCode.ValidationError,
        when: 'The supplied `nameRegex` is not a valid ECMAScript regex.',
        recovery:
          'Use a valid ECMAScript regex (e.g. `^Templater`), or omit nameRegex to disable filtering.',
      },
      {
        reason: 'regex_unsafe',
        code: JsonRpcErrorCode.ValidationError,
        when: 'The supplied `nameRegex` is well-formed but exceeds the 256-character limit or contains nested quantifiers known to cause catastrophic backtracking.',
        recovery:
          'Avoid nested quantifiers like `(a+)+` or `(.*)*`. Use a simpler pattern (e.g. `^Templater`), or omit nameRegex to disable filtering.',
      },
      {
        reason: 'invalid_cursor',
        thrownBy: 'service',
        code: JsonRpcErrorCode.InvalidParams,
        when: 'The supplied `cursor` is malformed, tampered, belongs to a different tool, or does not match the current `nameRegex` filter.',
        recovery:
          'Omit cursor to start from the first page, or pass the next-page cursor from the previous response unchanged with the same filter.',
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

      /** Decode and validate cursor against active filter before any upstream call. */
      const cursorState = decodeListCommandsCursor(input.cursor, { nameRegex }, ctx);
      const offset = cursorState?.offset ?? 0;
      const { applied: limit, notice: clampNotice } = resolveLimit({
        requested: input.limit,
        cursorLimit: cursorState?.limit,
        defaultLimit: DEFAULT_COMMAND_LIMIT,
        cap: MAX_COMMAND_LIMIT,
        toolName: 'obsidian_list_commands',
        ctx,
      });

      const svc = getObsidianService();
      const candidates = (await svc.listCommands(ctx))
        .filter((c) => (regex ? regex.test(c.name) : true))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

      const totalCount = candidates.length;
      const commands = offset >= totalCount ? [] : candidates.slice(offset, offset + limit);
      const hasMore = offset + limit < totalCount;
      const nextCursor = hasMore
        ? encodeCursor({
            offset: offset + limit,
            limit,
            tool: 'list_commands',
            ...(nameRegex ? { nameRegex } : {}),
          })
        : undefined;

      const appliedFilters = {
        ...(nameRegex ? { nameRegex } : {}),
        limit,
      };

      if (totalCount === 0) {
        const emptyNotice = nameRegex
          ? `No commands matched nameRegex=${inlineCode(nameRegex)}. Loosen or drop the filter to widen the listing.`
          : 'No commands available in the active Obsidian instance.';
        const notice = composeNotices(clampNotice, emptyNotice);
        if (notice) ctx.enrich.notice(notice);
      } else if (offset >= totalCount) {
        const pastEndNotice = `No commands on this page (offset ${offset} is at or past the ${totalCount} matching ${totalCount === 1 ? 'command' : 'commands'}). Omit \`cursor\` to start from the first page.`;
        const notice = composeNotices(clampNotice, pastEndNotice);
        if (notice) ctx.enrich.notice(notice);
      } else if (hasMore) {
        const raiseHint =
          limit < MAX_COMMAND_LIMIT ? `, raise \`limit\` (max ${MAX_COMMAND_LIMIT})` : '';
        const lead =
          offset === 0
            ? `Showing ${commands.length} of ${totalCount} matching commands.`
            : `Showing ${commands.length} of ${totalCount} matching commands (offset ${offset}).`;
        const guidance = `${lead} Pass \`nextCursor\` for the next page${raiseHint}, or narrow with \`nameRegex\`.`;
        ctx.enrich.truncated({
          shown: commands.length,
          cap: limit,
          guidance: composeNotices(clampNotice, guidance) ?? guidance,
        });
      } else if (clampNotice) {
        ctx.enrich.notice(clampNotice);
      }

      return {
        commands,
        totalCount,
        ...(nextCursor !== undefined ? { nextCursor } : {}),
        appliedFilters,
      };
    },

    format: (result) => {
      const suffix = describeFilters(result.appliedFilters);
      const lines = [
        `**${result.commands.length} of ${result.totalCount} commands**${suffix ? ` · ${suffix}` : ''}`,
      ];
      if (result.nextCursor) {
        lines.push(`_Next page cursor: ${inlineCode(result.nextCursor)}_`);
      }
      if (result.commands.length > 0) {
        lines.push('');
        for (const c of result.commands) {
          lines.push(`- ${inlineCode(c.id)} — ${escapeMarkdownInline(c.name)}`);
        }
      }
      return [{ type: 'text', text: lines.join('\n') }];
    },
  });
}

/**
 * Static specimen for the MCP definition linter and direct unit tests (built
 * with default `clampLimits: true`). `src/index.ts` constructs the live tool
 * via `buildListCommandsTool({ clampLimits: config.clampLimits })`.
 */
export const obsidianListCommands = buildListCommandsTool();

/**
 * Decode and validate an `obsidian_list_commands` cursor against the active
 * `nameRegex` filter. Rejects malformed, cross-tool, tampered, or
 * filter-mismatched cursors as `InvalidParams` (`reason: 'invalid_cursor'`).
 */
function decodeListCommandsCursor(
  cursor: string | undefined,
  expected: { nameRegex: string | undefined },
  ctx: Context,
): ListCommandsCursorState | undefined {
  if (cursor === undefined || cursor === '') return undefined;
  const decoded = decodeCursor(cursor, ctx);
  if (decoded.tool !== 'list_commands') {
    throw invalidCursorError(cursor, 'cursor belongs to a different tool.');
  }
  if (decoded.nameRegex !== undefined && typeof decoded.nameRegex !== 'string') {
    throw invalidCursorError(cursor, 'malformed nameRegex in cursor.');
  }
  if (decoded.nameRegex !== expected.nameRegex) {
    throw invalidCursorError(cursor, 'cursor filters do not match the current `nameRegex`.');
  }
  return { offset: decoded.offset, limit: decoded.limit };
}

/** Human-readable echo of the filters and page size behind a command listing. */
function describeFilters(filters: {
  limit?: number | undefined;
  nameRegex?: string | undefined;
}): string {
  const parts: string[] = [];
  if (filters.nameRegex) parts.push(`nameRegex=${inlineCode(filters.nameRegex)}`);
  if (filters.limit !== undefined) parts.push(`limit=${filters.limit}`);
  return parts.join(' · ');
}
