/**
 * @fileoverview Server-specific config for obsidian-mcp-server.
 * Loads OBSIDIAN_* env vars used by the Obsidian Local REST API service layer.
 * @module config/server-config
 */

import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';
import { normalizeNames } from '@/services/obsidian/path-policy.js';

/**
 * Boolean env flag parser. Accepts true/false/1/0/yes/no/on/off (case-insensitive);
 * rejects unrecognized values at startup rather than silently coercing.
 * Schema fields call `.default(false)` on top of this.
 */
const envBoolean = z.union([z.boolean(), z.stringbool()]);

/**
 * Comma-separated path-list preprocessor, shared by OBSIDIAN_READ_PATHS,
 * OBSIDIAN_WRITE_PATHS, and OBSIDIAN_DENY_PATHS. Semantics (see issues #40, #76):
 * - undefined / `''` / whitespace-only → undefined (treat as unset)
 * - `,` / `,,,` (separators only, no path content) → throw ZodError → ConfigurationError
 * - mixed empties (`a,,b`) → drop empties → `['a', 'b']`
 * - absolute path / `..` traversal / an entry naming the vault root (`.`, `./`) → throw
 * - valid: `\` → `/`, empty and `.` segments dropped, lower-case, NFC, dedupe
 *   (preserves first occurrence order)
 *
 * The stored form is `PathPolicy.normalize()`'s — the form a vault path
 * reaches the plugin in — so a prefix and a candidate compare directly. The
 * deny list is compared by the wider `pathIdentity`, which `PathPolicy` derives
 * from this form. A prefix kept as written (`foo\bar`, `./private`,
 * `journal//therapy`) would match no vault path: a refusal for an allowlist,
 * and a deny entry that silently denies nothing.
 */
const envPathList = z
  .preprocess(
    (val) => {
      if (val === undefined || val === null) return;
      if (Array.isArray(val)) return val;
      if (typeof val !== 'string') return val;
      if (val.trim() === '') return;
      const parts = val
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      return parts;
    },
    z
      .array(z.string())
      .optional()
      .transform((parts, ctx) => {
        if (parts === undefined) return;
        if (parts.length === 0) {
          ctx.addIssue({
            code: 'custom',
            message: 'contained separators but no valid paths after trimming',
          });
          return z.NEVER;
        }
        const seen = new Set<string>();
        const out: string[] = [];
        for (const raw of parts) {
          if (raw.startsWith('/') || raw.startsWith('\\')) {
            ctx.addIssue({
              code: 'custom',
              message: `must be vault-relative; got absolute path '${raw}'`,
            });
            return z.NEVER;
          }
          const segments = raw.split(/[\\/]/).filter((s) => s !== '' && s !== '.');
          if (segments.includes('..')) {
            ctx.addIssue({
              code: 'custom',
              message: `must not contain '..' traversal; got '${raw}'`,
            });
            return z.NEVER;
          }
          if (segments.length === 0) {
            ctx.addIssue({
              code: 'custom',
              message: `must name a folder or note, not the vault root; got '${raw}'`,
            });
            return z.NEVER;
          }
          const normalized = normalizeNames(segments.join('/').toLowerCase(), 'NFC');
          if (seen.has(normalized)) continue;
          seen.add(normalized);
          out.push(normalized);
        }
        return out.length > 0 ? out : undefined;
      }),
  )
  .describe(
    'Comma-separated list of vault-relative folder prefixes. Empty/whitespace falls back to unset.',
  );

const ServerConfigSchema = z.object({
  apiKey: z
    .string()
    .min(1)
    .describe(
      'Bearer token for the Obsidian Local REST API plugin (Settings → Community Plugins → Local REST API).',
    ),
  baseUrl: z
    .string()
    .url()
    .default('http://127.0.0.1:27123')
    .describe(
      'Base URL of the Obsidian Local REST API. Defaults to http://127.0.0.1:27123 — enable "Non-encrypted (HTTP) Server" in the plugin settings to match. Use https://127.0.0.1:27124 to hit the always-on HTTPS port (self-signed cert; pair with OBSIDIAN_VERIFY_SSL=false). A trailing slash is stripped — writing one is natural and every request path already starts with `/`, so leaving it would double the separator and 404 every endpoint.',
    )
    /**
     * Normalized here rather than at each `${baseUrl}${path}` join: the schema
     * is the one place that runs before anything reads the value, so a single
     * transform covers `#request` (the HEAD size probe included), the
     * capability probe, and `deriveOmnisearchUrl` alike (issue #121).
     */
    .transform((url) => url.replace(/\/+$/, '')),
  verifySsl: envBoolean
    .default(false)
    .describe(
      "Whether to verify the TLS certificate on the Obsidian endpoint. Defaults to false because the plugin uses a self-signed cert. The relaxation is scoped to this server's own requests to an `https:` OBSIDIAN_BASE_URL — nothing else the process talks to is affected, and a plain-HTTP base URL is unaffected either way.",
    ),
  requestTimeoutMs: z.coerce
    .number()
    .int()
    .positive()
    // The longest delay a timer takes; past it both runtimes fire after 1 ms.
    .max(2_147_483_647)
    .default(30_000)
    .describe(
      'Milliseconds (at most 2147483647) one attempt at a Local REST API request — headers and body — may take before it fails with `obsidian_timeout`; an Omnisearch query past it fails with `omnisearch_unreachable`. GET, HEAD, PUT, and DELETE retry a timed-out attempt, and every Local REST API request one tool or resource call makes shares a budget of 45 s, or of this value when it is longer.',
    ),
  enableCommands: envBoolean
    .default(false)
    .describe(
      'Opt-in flag for the command-palette pair (`obsidian_list_commands` + `obsidian_execute_command`). Off by default — Obsidian commands are opaque and can be destructive.',
    ),
  readPaths: envPathList.describe(
    'Optional vault-relative folder allowlist for read operations. Comma-separated; prefix-based with implicit recursion; case-insensitive; backslashes read as slashes, repeated and trailing slashes and `.` segments dropped, and names normalized to Unicode NFC; an entry naming the vault root (`.`) is rejected at startup. Unset = full vault. Setting it disables obsidian_move_note.',
  ),
  writePaths: envPathList.describe(
    'Optional vault-relative folder allowlist for write operations. Same syntax as OBSIDIAN_READ_PATHS. Write paths are implicitly readable. Unset = full vault, or the read scope when reads are restricted; paths in OBSIDIAN_DENY_PATHS stay denied. Setting it disables obsidian_move_note.',
  ),
  denyPaths: envPathList.describe(
    'Optional vault-relative blocklist for reads and writes alike. Same syntax as OBSIDIAN_READ_PATHS. Wins over both allowlists: a denied path is unreadable and unwritable, and absent from listings, search results, and tag counts. An entry covers every spelling the filesystem can treat as the same name: letter case, full Unicode case folding (`Strasse` also denies `Straße`), composed and decomposed accents, and a no-break space for a space. Names that match this way are denied together even where the filesystem keeps them as two folders (`ı` and `i`, or `Straße` and `Strasse` on a case-sensitive one). Unset = nothing denied. Setting it disables obsidian_move_note.',
  ),
  readOnly: envBoolean
    .default(false)
    .describe(
      'Global kill switch. When true, denies every write regardless of OBSIDIAN_WRITE_PATHS, and suppresses the OBSIDIAN_ENABLE_COMMANDS pair (commands can mutate). Defaults to false.',
    ),
  deleteElicitation: envBoolean
    .default(false)
    .describe(
      'When true, `obsidian_delete_note` asks the user to confirm each delete through an elicitation round, and HTTP startup requires a stateful session (MCP_SESSION_MODE=stateless is refused) unless OBSIDIAN_READ_ONLY=true, which disables the tool. Defaults to false: the delete runs on the first call, bounded by OBSIDIAN_WRITE_PATHS, OBSIDIAN_DENY_PATHS, and OBSIDIAN_READ_ONLY.',
    ),
  clampLimits: envBoolean
    .default(true)
    .describe(
      'When true (default), `limit` values above a tool cap on `obsidian_search_notes`, `obsidian_list_notes`, `obsidian_list_tags`, and `obsidian_list_commands` are clamped to the cap with an `enrichment.notice` rather than rejected at schema validation. Set to false to restore strict `.max(cap)` rejection.',
    ),
  omnisearchUrl: z
    .string()
    .url()
    .optional()
    .describe(
      'Override URL for the Omnisearch plugin HTTP server. When unset, derives from OBSIDIAN_BASE_URL host with port 51361 (falling back to http://localhost:51361). Used to enable the optional `omnisearch` mode on `obsidian_search_notes`; if the URL is unreachable at startup, the mode is omitted from the tool schema. Under OBSIDIAN_READ_PATHS or OBSIDIAN_DENY_PATHS the mode is withheld and the URL is never called: Omnisearch ranks and selects its results over the whole vault, so they depend on notes outside the scope.',
    ),
});

export type ServerConfig = z.infer<typeof ServerConfigSchema>;

let _config: ServerConfig | undefined;

export function getServerConfig(): ServerConfig {
  _config ??= parseEnvConfig(ServerConfigSchema, {
    apiKey: 'OBSIDIAN_API_KEY',
    baseUrl: 'OBSIDIAN_BASE_URL',
    verifySsl: 'OBSIDIAN_VERIFY_SSL',
    requestTimeoutMs: 'OBSIDIAN_REQUEST_TIMEOUT_MS',
    enableCommands: 'OBSIDIAN_ENABLE_COMMANDS',
    readPaths: 'OBSIDIAN_READ_PATHS',
    writePaths: 'OBSIDIAN_WRITE_PATHS',
    denyPaths: 'OBSIDIAN_DENY_PATHS',
    readOnly: 'OBSIDIAN_READ_ONLY',
    deleteElicitation: 'OBSIDIAN_DELETE_ELICITATION',
    clampLimits: 'OBSIDIAN_CLAMP_LIMITS',
    omnisearchUrl: 'OBSIDIAN_OMNISEARCH_URL',
  });
  return _config;
}

/** Test hook to reset the cached config. Not used at runtime. */
export function resetServerConfig(): void {
  _config = undefined;
}
