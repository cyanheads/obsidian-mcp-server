#!/usr/bin/env node
/**
 * @fileoverview obsidian-mcp-server entry point. Initializes the Obsidian
 * Local REST API service at module load so Omnisearch availability is decided
 * before tools are constructed — `obsidian_search_notes` is built via a
 * factory that takes it as input, so the `omnisearch` mode appears in the tool
 * schema only with reads unscoped and the plugin actually reachable.
 * @module index
 */

import { createApp, disabledTool } from '@cyanheads/mcp-ts-core';
import { requestContextService } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { buildInstructions } from '@/instructions.js';
import { allPromptDefinitions } from '@/mcp-server/prompts/definitions/index.js';
import { allResourceDefinitions } from '@/mcp-server/resources/definitions/index.js';
import {
  buildDeleteNoteTool,
  buildListCommandsTool,
  buildListNotesTool,
  buildListTagsTool,
  buildMoveNoteTool,
  buildSearchNotesTool,
  commandToolDefinitions,
  type OmnisearchAvailability,
  omnisearchAvailability,
  readToolDefinitions,
  writeToolDefinitions,
} from '@/mcp-server/tools/definitions/index.js';
import { getObsidianService, initObsidianService } from '@/services/obsidian/obsidian-service.js';
import { PathPolicy } from '@/services/obsidian/path-policy.js';

const config = getServerConfig();
const policy = new PathPolicy(config);

/**
 * Init the service at module load (rather than inside `setup()`) so
 * Omnisearch availability — the probe, or `withheld` under a read scope with
 * no probe — is known before tool construction. `setup()` runs after tools
 * are passed into `createApp()`, which is too late to influence the
 * search-notes schema.
 */
initObsidianService(config);
const obsidian = getObsidianService();
const omnisearch = await omnisearchAvailability(obsidian);

const listNotesTool = buildListNotesTool({ clampLimits: config.clampLimits });
const listTagsTool = buildListTagsTool({ clampLimits: config.clampLimits });
const searchNotesTool = buildSearchNotesTool({
  omnisearch,
  clampLimits: config.clampLimits,
});

const writeToolSet = [
  ...writeToolDefinitions,
  buildDeleteNoteTool({ elicitation: config.deleteElicitation }),
];

/**
 * The delete confirmation can run only when `obsidian_delete_note` is
 * registered: `OBSIDIAN_READ_ONLY=true` disables it below, so the gate — and
 * the session it needs — exists only with elicitation on and writes allowed.
 */
const deleteGateActive = config.deleteElicitation && !config.readOnly;

const writeTools = config.readOnly
  ? writeToolSet.map((def) =>
      disabledTool(def, {
        reason: 'Disabled by OBSIDIAN_READ_ONLY=true.',
        hint: 'Unset OBSIDIAN_READ_ONLY (or set it to false) to enable write tools.',
      }),
    )
  : writeToolSet;

const commandToolSet = [
  buildListCommandsTool({ clampLimits: config.clampLimits }),
  ...commandToolDefinitions,
];

const commandTools =
  config.enableCommands && !config.readOnly
    ? commandToolSet
    : commandToolSet.map((def) =>
        disabledTool(def, {
          reason: config.readOnly
            ? 'Disabled by OBSIDIAN_READ_ONLY=true (commands can mutate).'
            : 'Disabled by default — Obsidian commands are opaque and can be destructive.',
          hint: config.readOnly
            ? 'Unset OBSIDIAN_READ_ONLY to allow commands; OBSIDIAN_ENABLE_COMMANDS=true is also required.'
            : 'Set OBSIDIAN_ENABLE_COMMANDS=true to enable obsidian_list_commands and obsidian_execute_command.',
        }),
      );

const tools = [
  ...readToolDefinitions,
  listNotesTool,
  listTagsTool,
  searchNotesTool,
  ...writeTools,
  buildMoveNoteTool(config),
  ...commandTools,
];

const { services } = await createApp({
  name: 'obsidian-mcp-server',
  title: 'obsidian-mcp-server',
  tools,
  resources: allResourceDefinitions,
  prompts: allPromptDefinitions,
  instructions: buildInstructions({
    enableCommands: config.enableCommands,
    omnisearch,
    policy,
    readOnly: config.readOnly,
  }),
  /** Root `skills/`, served as `skill://<name>/SKILL.md` to clients without the plugin. */
  skills: 'skills',
  /**
   * Opt-in usage reports — off unless the user sets `MCP_USAGE_REPORTING=true`
   * (and respects `DO_NOT_TRACK`). Sends daily/shutdown counts, failure types,
   * and latency buckets only — never argument values, results, or error messages.
   */
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  /**
   * With `OBSIDIAN_DELETE_ELICITATION=true` (and writes allowed),
   * `obsidian_delete_note` confirms through `ctx.requestInput`, which a
   * 2025-era HTTP client can only answer on a stateful session — under
   * stateless HTTP the tool would be unusable for them. Required, not just
   * defaulted, in that mode: over HTTP, a resolved `stateless` mode (an
   * explicit `MCP_SESSION_MODE=stateless`) fails startup with a
   * `ConfigurationError`. With the confirmation off, or the tool disabled by
   * `OBSIDIAN_READ_ONLY=true`, nothing needs a session and `stateful` is only
   * the default. stdio is never refused; `MCP_SESSION_MODE` has no effect there.
   */
  sessionMode: deleteGateActive
    ? { default: 'stateful', require: 'stateful' }
    : { default: 'stateful' },
  teardown: () => obsidian.close(),
});

/**
 * Startup banner — emitted after createApp() returns so the framework's
 * `logger.initialize()` has run; calls inside `setup()` happen pre-init and
 * are dropped. Operators check this against their config to verify the
 * configured path lists and whether `obsidian_delete_note` asks before deleting
 * (`deleteElicitation`, false under read-only like `enableCommands`, since
 * the tool is disabled there). The server `instructions` and the active scope
 * on `path_forbidden` errors state the effective scope instead (write paths
 * are readable; a write needs read access), so the LLM (or operator) can
 * self-correct without scrolling the log. The deny list (`denyPaths`, present
 * when set) appears only here: the agent-facing surfaces say paths are
 * withheld without naming them. `omnisearch` is the startup
 * `omnisearchAvailability`; under a read scope it is `withheld` and the
 * plugin was never probed.
 */
const bannerCtx = requestContextService.createRequestContext({
  operation: 'startup',
  additionalContext: {
    ...policy.describe(),
    enableCommands: config.enableCommands && !config.readOnly,
    deleteElicitation: deleteGateActive,
    clampLimits: config.clampLimits,
    omnisearchUrl: obsidian.omnisearchUrl,
    omnisearch,
  },
});
services.logger.info('Path policy', bannerCtx);
services.logger.info(
  (
    {
      offered: `Omnisearch reachable at ${obsidian.omnisearchUrl} — \`omnisearch\` mode enabled on \`obsidian_search_notes\`.`,
      unreachable: `Omnisearch not reachable at ${obsidian.omnisearchUrl} — \`omnisearch\` mode omitted from \`obsidian_search_notes\`. Set OBSIDIAN_OMNISEARCH_URL or enable the Omnisearch plugin's HTTP server to use it.`,
      withheld:
        'Omnisearch not probed — `omnisearch` mode withheld from `obsidian_search_notes` because OBSIDIAN_READ_PATHS or OBSIDIAN_DENY_PATHS scopes reads. Omnisearch ranks and selects its results over the whole vault, so they depend on notes outside the scope; `text` and `jsonlogic` modes search the readable notes alone.',
    } satisfies Record<OmnisearchAvailability, string>
  )[omnisearch],
  bannerCtx,
);
if (policy.readOnlyShadowsWritePaths) {
  services.logger.warning(
    'OBSIDIAN_WRITE_PATHS is set but ignored because OBSIDIAN_READ_ONLY=true. Unset one of the two to remove the conflict.',
    bannerCtx,
  );
}
for (const { variable, prefix } of policy.denyShadowedPaths) {
  services.logger.warning(
    `${variable} entry '${prefix}' lies inside OBSIDIAN_DENY_PATHS and grants nothing. Remove it, or narrow the deny entry that covers it.`,
    bannerCtx,
  );
}
