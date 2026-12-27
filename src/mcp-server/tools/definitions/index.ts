/**
 * @fileoverview Tool registration barrel. Tools are split into read-only and
 * write groups so the entry point can wrap the write set with `disabledTool()`
 * when `OBSIDIAN_READ_ONLY=true`. The command-palette pair is exported
 * separately so the entry point wraps it with `disabledTool()` when either
 * `OBSIDIAN_ENABLE_COMMANDS=false` or `OBSIDIAN_READ_ONLY=true` — keeping this
 * module free of eager config reads. `obsidian_search_notes` is exposed as a
 * factory (`buildSearchNotesTool`) because its mode enum follows
 * `omnisearchAvailability` and its `limit` schema follows `OBSIDIAN_CLAMP_LIMITS`,
 * which the entry point decides at startup: the `omnisearch` mode is withheld
 * under a read scope and otherwise offered only when the startup probe reaches
 * the plugin. `obsidian_list_notes`, `obsidian_list_tags`, and
 * `obsidian_list_commands` are likewise exposed as factories
 * (`buildListNotesTool`, `buildListTagsTool`, `buildListCommandsTool`) for
 * `OBSIDIAN_CLAMP_LIMITS`.
 * `obsidian_delete_note` is exposed as a factory (`buildDeleteNoteTool`)
 * because its description and confirmation round follow
 * `OBSIDIAN_DELETE_ELICITATION`, which the entry point reads.
 * `obsidian_move_note` is exposed as a factory (`buildMoveNoteTool`) because
 * it is disabled under a path list as well as under `OBSIDIAN_READ_ONLY`.
 * @module mcp-server/tools/definitions/index
 */

import { obsidianAppendToNote } from './obsidian-append-to-note.tool.js';
import { obsidianExecuteCommand } from './obsidian-execute-command.tool.js';
import { obsidianGetNote } from './obsidian-get-note.tool.js';
import { obsidianManageFrontmatter } from './obsidian-manage-frontmatter.tool.js';
import { obsidianManageTags } from './obsidian-manage-tags.tool.js';
import { obsidianOpenInUi } from './obsidian-open-in-ui.tool.js';
import { obsidianPatchNote } from './obsidian-patch-note.tool.js';
import { obsidianReplaceInNote } from './obsidian-replace-in-note.tool.js';
import { obsidianWriteNote } from './obsidian-write-note.tool.js';

export { buildDeleteNoteTool } from './obsidian-delete-note.tool.js';
export { buildListCommandsTool } from './obsidian-list-commands.tool.js';
export { buildListNotesTool } from './obsidian-list-notes.tool.js';
export { buildListTagsTool } from './obsidian-list-tags.tool.js';
export { buildMoveNoteTool } from './obsidian-move-note.tool.js';
export {
  buildSearchNotesTool,
  type OmnisearchAvailability,
  omnisearchAvailability,
} from './obsidian-search-notes.tool.js';

/**
 * Tools that don't depend on runtime probes or config factories — always
 * registered, even with `OBSIDIAN_READ_ONLY=true`. `obsidian_list_notes`,
 * `obsidian_list_tags`, and `obsidian_search_notes` are constructed in the
 * entry point via their factories so they reflect `OBSIDIAN_CLAMP_LIMITS` (and
 * Omnisearch availability for search).
 *
 * `obsidian_open_in_ui` stays here rather than in the write bucket so that
 * opening a note that already exists keeps working on a read-only vault, which
 * is both useful and side-effect-free. Its one create-capable branch — an open
 * against a missing path with `failIfMissing: false`, which Obsidian would
 * materialize — is gated as a write inside `ObsidianService.openInUi`, so
 * read-only mode and `OBSIDIAN_WRITE_PATHS` still bind it.
 */
export const readToolDefinitions = [obsidianGetNote, obsidianOpenInUi];

/**
 * Write tools — wrapped with `disabledTool()` when `OBSIDIAN_READ_ONLY=true`.
 * `obsidian_delete_note` joins this set in the entry point, built via
 * `buildDeleteNoteTool`. `obsidian_move_note` is registered beside it:
 * `buildMoveNoteTool` settles for itself when it is disabled.
 */
export const writeToolDefinitions = [
  obsidianWriteNote,
  obsidianAppendToNote,
  obsidianPatchNote,
  obsidianReplaceInNote,
  obsidianManageFrontmatter,
  obsidianManageTags,
];

/**
 * Command-palette tools that don't depend on config factories — opt-in via
 * `OBSIDIAN_ENABLE_COMMANDS=true`; suppressed by `OBSIDIAN_READ_ONLY=true`.
 * `obsidian_list_commands` joins this set in the entry point, built via
 * `buildListCommandsTool`.
 */
export const commandToolDefinitions = [obsidianExecuteCommand];
