<div align="center">
  <h1>obsidian-mcp-server</h1>
  <p><b>Read, write, search, and surgically edit Obsidian vault notes, tags, and frontmatter via MCP. STDIO or Streamable HTTP.</b>
  <div>15 Tools • 3 Resources</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-3.11.0-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/obsidian-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/obsidian-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/obsidian-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.4.4%2B-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/obsidian-mcp-server/releases/latest/download/obsidian-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22obsidian-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22obsidian-mcp-server%22%5D%2C%22env%22%3A%7B%22OBSIDIAN_API_KEY%22%3A%22your-api-key%22%7D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

---

## Overview

Your Obsidian vault, through the Local REST API plugin. Read, search, write, and move notes, edit a single heading, block, or frontmatter field in place, and manage tags, with folder-scoped read/write permissions built in.

### Tools

| Tool | Description |
|:---|:---|
| `obsidian_get_note` | Read a note as raw content, full structured form, document map, or a single section |
| `obsidian_list_notes` | List notes and folders under a vault path, recursively, with extension and name filters |
| `obsidian_list_tags` | List vault tags with usage counts, most-used first |
| `obsidian_search_notes` | Search by text, JSONLogic, or BM25-ranked Omnisearch when that plugin is reachable and reads are unscoped |
| `obsidian_write_note` | Create a note, replace one section, or overwrite a whole file with `overwrite: true` |
| `obsidian_append_to_note` | Append to a note (creating it if missing) or to one heading, block, or frontmatter field |
| `obsidian_patch_note` | Append to, prepend to, replace, rename, or delete one heading or block reference; append to, prepend to, or replace one frontmatter field |
| `obsidian_replace_in_note` | Literal or regex search-replace inside one note, body-only by default |
| `obsidian_manage_frontmatter` | Get, set, delete, or rename one frontmatter property |
| `obsidian_manage_tags` | Add, remove, or list a note's tags in frontmatter, inline, or both |
| `obsidian_move_note` | Move or rename a note or any other file, with Obsidian updating the links to it |
| `obsidian_delete_note` | Permanently delete a note, optionally after the user confirms (`OBSIDIAN_DELETE_ELICITATION`) |
| `obsidian_open_in_ui` | Open a file in the Obsidian app, optionally in a new pane |
| `obsidian_list_commands` | List command-palette commands (opt-in via `OBSIDIAN_ENABLE_COMMANDS`) |
| `obsidian_execute_command` | Run a command-palette command by ID (opt-in via `OBSIDIAN_ENABLE_COMMANDS`) |

### Resources

| Resource | Description |
|:---|:---|
| `obsidian://vault/{+path}` | A note's content, frontmatter, tags, and file metadata |
| `obsidian://tags` | Every vault tag with its usage count, as an uncapped snapshot |
| `obsidian://status` | Plugin reachability, auth status, versions, and registered API extensions |

Note and tag data are also reachable through tools (`obsidian_get_note`, `obsidian_list_tags`); `obsidian://status` has no tool equivalent.

The [`obsidian-guide`](./skills/obsidian-guide/SKILL.md) skill, loaded by plugin installs and served over MCP as `skill://obsidian-guide/SKILL.md`, carries the gates and multi-call workflows no single tool describes: pinning `active` and `periodic` targets, round-tripping heading sections, paging a search before editing its hits, exact tag matching, and repeating a write after a timeout or a dropped connection.

## Capability reference

### `obsidian_get_note` <sub>tool</sub>

- `target` is a vault `path`, the `active` file, or a `periodic` note (`daily` through `yearly`, optional `date`); `format` is `content`, `full`, `document-map`, or `section`, and `full` takes `includeLinks: true` for vault-internal outgoing links and `backlinks`, the files that link to the note (left out with a notice under `OBSIDIAN_READ_PATHS` or `OBSIDIAN_DENY_PATHS`)
- When the YAML block doesn't parse, `full` says so in a `notice`, and `document-map` and a frontmatter `section` read fail with `frontmatter_invalid`
- `result.format` discriminates the payload; a `section` read that matches several headings targets a top-level heading when one matches, otherwise the first match in document order, and lists every full path in `candidates`
- A `path` with no exact match reads the one file that matches it when letter case and accent encoding are ignored, folder names included: `result.path` is the real name, `requestedPath` the one sent, and a `notice` names both
- A file whose name, or a folder in its path, starts with a dot is read by `content` only, with a `notice` that its letter case wasn't checked

---

### `obsidian_list_notes` <sub>tool</sub>

- Walks from `path` (default vault root) to `depth` 1–20 (default 2), filtered by `extension` and `nameRegex` (≤256 chars); a folder that fails `nameRegex` is not walked, and a `notice` counts the folders skipped that way
- Returns `entries[]` (`file` / `directory`), `totals`, `appliedFilters`, and `nextCursor`; caller-sized pages take `limit` (default 200, max 10,000, clamped with a notice by default) and resume via `cursor`. Early stops set `excluded` (`reason: "entry_cap"` with `cap` when a page fills, or `reason: "call_budget"` with `budgetMs` when the call budget runs low mid-walk) alongside `nextCursor`; folders stopped by `depth` carry `truncated: true`
- With `OBSIDIAN_READ_PATHS` or `OBSIDIAN_DENY_PATHS` set, a listing holds only readable entries and the folders leading to the scope; those folders are walked and accepted as `path`, and a denied folder is absent at every depth

---

### `obsidian_list_tags` <sub>tool</sub>

- `nameRegex` (≤256 chars) and `minCount` narrow the set, then tags are ranked by count and paged with `limit` (default 200, max 10,000, clamped with a notice by default) and `cursor`; hierarchical parents count (`work/tasks` adds to `work`)
- Returns `totalCount` and `nextCursor`; when more tags follow the page, `enrichment` carries `truncated`, `shown`, and `cap`
- With `OBSIDIAN_READ_PATHS` or `OBSIDIAN_DENY_PATHS` set, only tags from readable notes are listed, and `count` is the number of readable notes carrying the tag or a tag nested under it

---

### `obsidian_search_notes` <sub>tool</sub>

- `mode: "text"` requires every space-separated token of `query` as a case-insensitive substring of the filename or body (quotes are literal), shaped by `contextLength` (default 100), `pathPrefix` (a string prefix, ignoring letter case and slash style; `Projects/` limits it to that folder), and `maxMatchesPerHit` (default 10); `mode: "jsonlogic"` evaluates a `logic` tree over `path`, `content`, `frontmatter.<key>`, `tags`, and `stat` (plus `links`, `backlinks`, and `unresolvedLinks` on plugin versions that provide them, and not under `OBSIDIAN_READ_PATHS` or `OBSIDIAN_DENY_PATHS`), with `glob` / `regexp` taking `[PATTERN, VALUE]`
- `result.mode` discriminates the payload; every mode reports `totalCount`, `limit` (default 50, max 500, clamped with a notice by default), and pages via `cursor` / `nextCursor`, and a text hit clipped to `maxMatchesPerHit` carries `truncated` and `totalMatches`
- `mode: "omnisearch"` (BM25 ranking, typo tolerance, PDF/OCR via Text Extractor, quoted phrases, `-exclusion`, `path:` / `ext:` filters) is offered only when the Omnisearch plugin answered at startup and neither `OBSIDIAN_READ_PATHS` nor `OBSIDIAN_DENY_PATHS` is set. It keeps its top 50 hits; `path:`, `ext:`, and plain terms apply before that cap, quoted phrases and `-exclusion` after it. `truncated: true` marks a result the cap may have cut, with `truncatedReason` `cap_reached` or `filtered_after_cap`. Omnisearch locates `matches` for its first 10 hits only, and a note it adds because it embeds a hit has `score` 0

---

### `obsidian_write_note` <sub>tool</sub>

- `target` and `content`, with optional `section` and `contentType` (`markdown` / `json`); a whole-file write to an existing note fails with `file_exists` unless `overwrite: true`
- On a case-insensitive filesystem (macOS, Windows), a whole-file write, `overwrite: true` included, to a path that differs from an existing note only in letter case or accent encoding, in a folder name or the file name, fails with `case_variant_exists` and writes nothing; `existingPath` names that note when the folder listings show exactly one match
- A new file goes into an existing folder under the vault's own spelling: `path` returns the real path, and `notice` names both when they differ. If that folder held no file yet, Obsidian also keeps the file under the spelling sent until it restarts, and `notice` says so. A new name without an extension gets a `notice` naming the `.md` path
- With `section`, replaces only that heading, block, or frontmatter field and keeps the heading line; output reports `created`, `sectionTargeted`, and the resolved `sectionTarget`

---

### `obsidian_append_to_note` <sub>tool</sub>

- Without `section`, appends to the file or creates it (`created: true`); with `section`, appends to that heading, block, or frontmatter field of an existing note, and `createTargetIfMissing: true` creates the section
- A heading or block append whose content is already at the target fails with `content_preexists` (a repeated append to a property adds the entry again); block targets add no separator, so start `content` with a newline if you want one
- On a case-insensitive filesystem, a whole-file append to a path that differs from an existing note only in letter case or accent encoding, in a folder name or the file name, fails with `case_variant_exists`, with `existingPath` naming that note when the folder listings show exactly one match
- A new file is placed and reported as `obsidian_write_note` does it, with the same `notice`

---

### `obsidian_patch_note` <sub>tool</sub>

- `operation: "append" | "prepend" | "replace" | "rename" | "delete"` against one `section` of an existing note. `content` is required for every operation but `delete`, which takes none. `patchOptions` takes `createTargetIfMissing`, `applyIfContentPreexists`, and `trimTargetWhitespace` (plugin v4.x only)
- `rename` changes a heading's text or a block's ID and returns the new locator in `section`; `delete` removes a heading with its whole section, or a block with its ID. Both take a heading by its full path only, and links to the old name aren't updated. A frontmatter field fails with `operation_unsupported` (use `obsidian_manage_frontmatter`), and a block that shares its lines with other text can't be deleted (`nested_block`)
- Echoes the resolved `section` and `operation`; a repeat of content already at a heading or block fails with `content_preexists` unless `applyIfContentPreexists: true` (a repeated append to a property adds the entry again)
- When the note has a block ID more than once, letter case ignored, an append, prepend, or replace here, or a write with `section` in the two tools above, goes to the block a read returns, and a `notice` says when a link to the ID opens another one; `rename` and `delete` fail with `ambiguous_section`

---

### `obsidian_replace_in_note` <sub>tool</sub>

- `replacements[]` run in order, each over the previous one's output; each takes `useRegex` (≤1024 chars), `caseSensitive` (default `true`), `wholeWord`, `flexibleWhitespace` (literal mode only), and `replaceAll` (default `true`)
- `wholeWord` rejects a match that cuts a word in two, in any script: `Jos` misses `José`, and `C++` matches. Chinese, Japanese, Korean, Thai, Lao, Khmer, and Burmese text isn't split into words, so `東京` misses `東京都`
- Returns `totalReplacements` and `perReplacement[]` with `bodyCount` / `frontmatterCount`; a replacement that matched nothing gets a line in `notice`: what would have matched, with its match count, or the checks that found nothing
- `scope: "body"` (default) leaves frontmatter byte-identical; `"frontmatter"` and `"both"` re-parse the YAML afterward and write nothing if it breaks (`frontmatter_invalid`)

---

### `obsidian_manage_frontmatter` <sub>tool</sub>

- `operation: "get" | "set" | "delete" | "rename"` on one `key`; `set` requires a JSON-typed `value`, `rename` a `newKey`
- A write changes that property alone, and every other line keeps its text, comments included; `rename` keeps the value, its place, and its comment
- `get` returns `exists` and `value` (`null` when absent); the others return the full `frontmatter` after the change
- When the YAML doesn't parse, every operation fails with `frontmatter_invalid`, as does a write that would change how another property reads; nothing is written

---

### `obsidian_manage_tags` <sub>tool</sub>

- `operation: "add" | "remove" | "list"` with `tags`; `location: "frontmatter"` (default, the `tags` property, its name in any letter case), `"inline"` (body `#tag`; `add` appends at end of file), or `"both"`
- Tags match exactly, letter case included; `notice` names a tag the note has only in another letter case, and says when the YAML block doesn't parse
- `add` / `remove` report `applied`, `skipped`, and the resulting `tags`; `add` validates tags against Obsidian's tag grammar and rejects invalid tags (such as all-digit tokens or whitespace) with `invalid_tag` before writing, while `remove` stays lenient; `list` returns `frontmatter`, `inline`, and `all`
- Inline detection follows Obsidian's tag grammar: code, wikilinks, images, link destinations, HTML, and math are skipped, and `%% … %%` comments are read

---

### `obsidian_move_note` <sub>tool</sub>

- Moves one file, not a folder: `target` is a vault `path`, the `active` file, or a `periodic` note, and `destination` is the full path with the file's own extension, or a folder ending in `/` to keep the filename. Missing folders are created, and an existing one keeps the vault's own spelling, named in `notice`
- Never overwrites: a taken destination fails with `file_exists` or `case_variant_exists`. To change only the letter case of a filename, move it to a temporary name first
- Returns `path`, `previousPath`, and `linkingNoteCount`, with a `notice` when links may still use the old name. Links in canvases are updated too, but not counted
- Needs Local REST API 4.1.0 or later and Obsidian's automatic link updating (see [Prerequisites](#prerequisites)); disabled under any path list or `OBSIDIAN_READ_ONLY`

---

### `obsidian_delete_note` <sub>tool</sub>

- Takes a `target` (path, active file, or periodic note) and checks it against the write scope first; a folder path fails with `path_is_directory`. There is no API-level undo, only Obsidian's local trash
- The path must match exactly, letter case included, even on a case-insensitive filesystem. A different-case or extension-less spelling fails `note_missing` before anything is deleted, naming the near matches in `suggestions`
- Files whose path holds a name starting with a dot are refused, since Obsidian doesn't index them
- By default the note is deleted on the first call, with no confirmation; `OBSIDIAN_WRITE_PATHS`, `OBSIDIAN_DENY_PATHS`, and `OBSIDIAN_READ_ONLY` bound what it can reach
- With `OBSIDIAN_DELETE_ELICITATION=true`, the first call answers with a confirmation request naming the path and byte size, and the note is deleted only after the user accepts. Declining fails with `cancelled`, and a client without elicitation support cannot delete
- In that mode an answer counts only against the single-use consent record stored when the prompt was shown, bound to the caller, the path, and the note's content then. A pre-supplied or replayed answer, or one given after the note changed, gets a fresh prompt instead
- Consent records live in the server's storage provider (`STORAGE_PROVIDER_TYPE`, default `in-memory`, process-local). That works for stdio or a single HTTP instance; several instances behind one endpoint need a shared provider (`filesystem`, `supabase`, or `cloudflare-d1`, never `cloudflare-kv`)

---

### `obsidian_open_in_ui` <sub>tool</sub>

- `path`, `failIfMissing` (default `true`), and `newLeaf` (open in a split pane); with `failIfMissing: false` a missing file is created, which needs write access
- `createdIfMissing` reports which branch ran
- A `path` with no exact match opens the one file that matches it when letter case and accent encoding are ignored, folder names included, reported with `requestedPath` and a `notice`
- Obsidian creates only `.md`, `.canvas`, and `.base` files, so any other missing path stands for that path plus `.md`
- A `path` can end in a link to a heading or block, with the extension before the `#`: `Plan.md#Goals` or `Plan.md#^id` opens `Plan.md` at that place. Obsidian doesn't say whether it found the place, and no file is created from such a path
- An existing file with a `#` in its name or a folder's, or without an extension, fails with `unopenable_path`, as does creating one with a `#` or a dot-name. By default a dot-name fails with `note_missing`, since Obsidian doesn't index it. A create that puts no file at the path fails with `not_created`

---

### `obsidian_list_commands` <sub>tool</sub>

- Optional `nameRegex` (≤256 chars) matched against each command's display name; matching commands are sorted by `id` ascending and paged with `limit` (default 200, max 1,000, clamped with a notice by default) and `cursor`
- Returns `commands[]` (`id` and `name`, where `id` feeds `obsidian_execute_command`), `totalCount`, `appliedFilters`, and `nextCursor`; when more commands follow the page, `enrichment` carries `truncated`, `shown`, and `cap`
- Listed only when `OBSIDIAN_ENABLE_COMMANDS=true` and `OBSIDIAN_READ_ONLY` is off

---

### `obsidian_execute_command` <sub>tool</sub>

- `commandId` from `obsidian_list_commands`; returns `executed: true`, or fails with `command_unknown` for an unregistered ID
- Runs with the authority of a keyboard shortcut, so some commands are destructive (delete file, close vault); gated like `obsidian_list_commands`

---

### `obsidian://vault/{+path}` <sub>resource</sub>

- `{+path}` captures everything after `/vault/`, slashes included; literal and percent-encoded paths resolve to the same note
- Returns `path`, `content`, `frontmatter`, `tags`, and `stat`, the same shape as `obsidian_get_note` with `format: "full"`; failures are `path_forbidden`, `note_missing`, `path_is_directory`, `path_traversal`, or `not_text`
- `notice` says when the YAML block doesn't parse

---

### `obsidian://tags` <sub>resource</sub>

- Every tag with its `count`, uncapped and unsorted, hierarchical parents included
- With `OBSIDIAN_READ_PATHS` or `OBSIDIAN_DENY_PATHS` set, only tags from readable notes, counted the same way as `obsidian_list_tags`
- No ranking or filters; `obsidian_list_tags` gives the count-ranked, capped view

---

### `obsidian://status` <sub>resource</sub>

- `status`, `service`, `authenticated`, `versions`, `manifest`, and `apiExtensions[]`; still answers with a wrong API key, reporting `authenticated: false`
- On plugin v5.0.2 and later, check `apiExtensions` for `local-rest-api-periodic-notes` before using `periodic` targets

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

Obsidian-specific:

- Typed client for the [Obsidian Local REST API](https://github.com/coddingtonbear/obsidian-local-rest-api) plugin; heading and block writes use markdown-patch 2.0 on plugin v5.0 and later and 1.x on v4.x, chosen from the reported plugin version, while the server itself makes property edits, renames, deletes, and the block edits the plugin would misplace, such as on a nested list item
- Heading targets take a full `Parent::Child` path or a bare leaf name; both reads and writes prefer a top-level heading when one matches, while writes reject ambiguous bare leaves, repeated full paths, and `createTargetIfMissing` under a repeated deepest existing ancestor with `ambiguous_section` and its `candidates`; `rename` and `delete` take the full path only. On plugin v5.0 and later, content added to a heading is set off by a blank line (a list item continues an adjacent list), and a heading inside it must sit below the section's level (`heading_outside_section`). A heading append, prepend, or replace is refused with `repeated_link_definition` when a link reference definition that repeats an earlier label sits above where its section ends (for the last section, above its heading), since the plugin's parser drops it and misplaces every heading below it
- Folder-scoped read/write permissions, a deny list that withholds paths from both, a read-only switch, and an opt-in command-palette pair (see [Path policy](#path-policy)); server-level `instructions` on `initialize` report the active policy
- `obsidian_get_note` and `obsidian_open_in_ui` retry a path with no exact match against the vault's own spelling, folder names included, disclosed as `requestedPath` plus a `notice`, and add `Did you mean` suggestions to a miss; writes, moves, and deletes never substitute one file for another
- Edits to one note run one at a time, so parallel calls keep every change; edits to different notes run in parallel. On Local REST API 5.5.0 and later, an edit that meets a change from another program is re-applied to the changed note or fails with `conflict`
- Edits need UTF-8 text: PDFs, images, other binary files, and text in other encodings fail with `not_text` and are left unchanged, as does a read of a file that holds no text. Delete, move, and whole-file overwrite take any file
- Regex inputs are capped (`nameRegex` at 256 chars, `useRegex` at 1024) and rejected with `regex_unsafe` when they nest quantifiers
- `obsidian_get_note` with `format: "full"` and `includeLinks: true` lists the links into and out of one note. Under `OBSIDIAN_READ_PATHS` or `OBSIDIAN_DENY_PATHS`, where backlinks are left out, `obsidian_search_notes` finds wikilinks by body text with the `regexp` in its `link_fields_unavailable` recovery

Agent-friendly output:

- Recovery-guided errors: every declared failure carries a `reason`, a JSON-RPC code, and a `recovery.hint` written for that case
- Size deltas: every tool that edits or deletes a note returns `previousSizeInBytes` / `currentSizeInBytes`, so a caller can spot an accidental clobber without a follow-up read
- Ambiguity surfaced as data: shared heading names return `candidates`, tag operations report `applied` vs. `skipped`, and a property or tag the note has only in another letter case is named in a `notice` or in the error
- Discriminated output contracts: `format` on `obsidian_get_note`, `mode` on `obsidian_search_notes`, `operation` on `obsidian_manage_frontmatter` and `obsidian_manage_tags`

## Getting started

Add it to Claude Code:

```sh
claude mcp add obsidian-mcp-server -e OBSIDIAN_API_KEY=your-api-key -- npx -y obsidian-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "obsidian-mcp-server": {
      "command": "npx",
      "args": ["-y", "obsidian-mcp-server"],
      "env": { "OBSIDIAN_API_KEY": "your-api-key" }
    }
  }
}
```

Generate the key in Obsidian under **Settings → Community Plugins → Local REST API**, with the plugin set up as [Prerequisites](#prerequisites) describes. For Docker or a source build, see [Running the server](#running-the-server).

### Prerequisites

- The [Obsidian Local REST API](https://github.com/coddingtonbear/obsidian-local-rest-api) plugin, v4.0.0 or later, enabled in your vault. Its API key is `OBSIDIAN_API_KEY`.
- The server defaults to `http://127.0.0.1:27123`, so enable **"Non-encrypted (HTTP) Server"** in the plugin settings, or set `OBSIDIAN_BASE_URL=https://127.0.0.1:27124` for the always-on HTTPS port (its self-signed cert is accepted while `OBSIDIAN_VERIFY_SSL=false`, the default).
- Periodic-note targets work natively on plugin v5.0.1 and earlier. From v5.0.2 they need the [periodic-notes API extension](https://github.com/coddingtonbear/obsidian-local-rest-api-periodic-notes); without it they fail with `periodic_unsupported`.
- On plugin v4.x, appends, prepends, and replaces of a heading section in a note with CRLF (Windows) line endings land mid-line: the plugin's markdown-patch 1.x engine misplaces them, and the server can't correct it. Plugin v5.0 and later handle CRLF notes.
- Plugin v6.0 drops markdown-patch 1.x, which two table-row writes (`contentType: "json"`) still use: rows under a heading, and rows through a block ID on its own line below the table. On v6.0, target the table by an ID on its last row.
- `obsidian_move_note` needs plugin v4.1.0 or later, and Obsidian's **Settings → Files and links → Automatically update internal links** turned on. With it off, a move that affects links opens a dialog in Obsidian, and links keep the old name until someone answers it.
- With `OBSIDIAN_DELETE_ELICITATION=true`, an MCP client that supports elicitation and renders its form, to use `obsidian_delete_note`. Every other tool, and the default delete, works without it.

## Configuration

| Variable | Description | Default |
|:---------|:------------|:--------|
| `OBSIDIAN_API_KEY` | **Required.** Bearer token for the Local REST API plugin. | — |
| `OBSIDIAN_BASE_URL` | Local REST API base URL; `https://127.0.0.1:27124` is the always-on HTTPS port. A trailing slash is stripped. When nothing answers, calls fail with `obsidian_unreachable`. | `http://127.0.0.1:27123` |
| `OBSIDIAN_VERIFY_SSL` | Verify the plugin's TLS certificate. Off by default for its self-signed cert; the relaxation applies only to an `https:` `OBSIDIAN_BASE_URL`. With `true`, an untrusted cert fails calls with `certificate_rejected`. | `false` |
| `OBSIDIAN_REQUEST_TIMEOUT_MS` | Milliseconds (at most 2147483647) one request attempt, headers and body, may take. `GET`, `HEAD`, `PUT`, and `DELETE` requests retry a timed-out attempt; all the requests of one tool call share a 45 s budget (or this value, when longer), so at the default a stalled Obsidian fails the call with `obsidian_timeout` before a typical MCP client's 60 s request timeout. | `30000` |
| `OBSIDIAN_ENABLE_COMMANDS` | Enable `obsidian_list_commands` and `obsidian_execute_command`. Commands are opaque and can be destructive. | `false` |
| `OBSIDIAN_READ_PATHS` | Comma-separated folder allowlist for reads. See [Path policy](#path-policy). | unset (full vault) |
| `OBSIDIAN_WRITE_PATHS` | Comma-separated folder allowlist for writes. See [Path policy](#path-policy). | unset (the read scope, or the full vault without one) |
| `OBSIDIAN_DENY_PATHS` | Comma-separated paths withheld from reads and writes alike, overriding both allowlists. See [Path policy](#path-policy). | unset (nothing denied) |
| `OBSIDIAN_READ_ONLY` | Deny every write and disable the command-palette pair. | `false` |
| `OBSIDIAN_DELETE_ELICITATION` | Ask the user to confirm each `obsidian_delete_note` call through an elicitation form before deleting. Needs a client that renders elicitation, and a stateful session over HTTP (not required when `OBSIDIAN_READ_ONLY=true` disables the tool). Off, the delete runs on the first call. | `false` |
| `OBSIDIAN_OMNISEARCH_URL` | [Omnisearch](https://github.com/scambier/obsidian-omnisearch) HTTP server URL. Unset derives from the `OBSIDIAN_BASE_URL` host on port `51361`. Probed once at startup; the `omnisearch` search mode appears only if it answers. Under `OBSIDIAN_READ_PATHS` or `OBSIDIAN_DENY_PATHS` it is never probed or called and the mode is withheld (see [Path policy](#path-policy)). | derived |
| `OBSIDIAN_CLAMP_LIMITS` | Clamp oversized `limit` values on `obsidian_search_notes`, `obsidian_list_notes`, `obsidian_list_tags`, and `obsidian_list_commands` to each tool's cap with a notice instead of failing validation. Set to `false` to restore strict schema maximum validation. | `true` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateful`, `stateless`, or `auto`. With `OBSIDIAN_DELETE_ELICITATION=true` and `OBSIDIAN_READ_ONLY` off, the server requires a stateful session, because the confirmation needs one on 2025-era clients, so `stateless` fails startup over HTTP. No effect on stdio. | `stateful` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (RFC 5424). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). | `<project-root>/logs` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

### Path policy

Four optional env vars limit which vault paths the tools can touch. Unset, reads and writes cover the full vault.

| Goal | Config |
|:---|:---|
| Read everywhere, write only in `projects/` and `scratch/` | `OBSIDIAN_WRITE_PATHS=projects/,scratch/` |
| Read only `public/`, write only `public/inbox/` | `OBSIDIAN_READ_PATHS=public/`, `OBSIDIAN_WRITE_PATHS=public/inbox/` |
| Read and write everywhere except `private/` | `OBSIDIAN_DENY_PATHS=private/` |
| Read and write only `projects/`, except `projects/secret/` | `OBSIDIAN_READ_PATHS=projects/`, `OBSIDIAN_DENY_PATHS=projects/secret/` |
| No writes anywhere | `OBSIDIAN_READ_ONLY=true` |

- Matching is by prefix, recursive, and case-insensitive. Entries are normalized the way a path reaches the plugin: `\` becomes `/`, repeated and trailing slashes collapse, `.` segments drop, and names are compared in Unicode NFC, so `journal//therapy` and `./private` cover the folders they name. Request paths get the same slash, case, and NFC folding, so `notes//private/x.md` or an NFD spelling of a denied name is refused like the plain one. An entry naming the vault root (`.`, `./`) fails startup. Write paths are also readable.
- `OBSIDIAN_DENY_PATHS` wins over both allowlists, write-implies-read included: a denied path is neither readable nor writable, and it is left out of listings, search hits, and tag counts. An allow entry inside a deny entry grants nothing, and the startup log warns about it. An entry also covers the same name in another letter case, by full Unicode case folding (`Strasse` also denies `Straße`), with composed or decomposed accents, and with a no-break space for a space. Names that match this way are denied together even where the filesystem keeps them as two folders.
- `obsidian_move_note` is disabled when any path list is set, or under `OBSIDIAN_READ_ONLY`, because Obsidian rewrites links in any note of the vault.
- `OBSIDIAN_READ_ONLY=true` removes every write tool and the command-palette pair from `tools/list`, including `obsidian_manage_frontmatter` and `obsidian_manage_tags` (so their `get` / `list` go too). `obsidian_open_in_ui` still opens existing files but won't create one.
- A denial fails with `path_forbidden`, echoing the active scope in `data.activeScope` and the recovery hint. A path the deny list withholds fails with subreason `denied_path` instead, which carries no `activeScope` and names `OBSIDIAN_DENY_PATHS` but none of its entries; a path outside an allowlist reports `outside_read_paths` or `outside_write_paths` even when it is also denied. A denial on an `active` or `periodic` target names the target (`(active file)`, `daily note for 2026-10-01`), not the note it resolved to. `obsidian_list_notes` lists only readable entries plus the folders leading to the scope, so a nested scope can be browsed to from the root; a denied folder never appears, even on the way to an allow entry.
- Under `OBSIDIAN_READ_PATHS` or `OBSIDIAN_DENY_PATHS`, searches return readable notes only. With neither set, a JSONLogic tree goes to the plugin unchanged; with either:
  - JSONLogic: the server evaluates the tree over the readable notes, so it never reads a note outside the scope. Notes carry no `links`, `backlinks`, or `unresolvedLinks`, since Obsidian resolves a link across the whole vault: a tree naming one by a fixed `var`, `missing`, or `missing_some` key fails with `link_fields_unavailable`, and a computed key reads `null`. Match link text in `content` instead. A tree that names `content` reads each readable note with one request per note, at most 32 in flight across the server.
  - Evaluation is bounded (1,000 levels of nesting, a work budget per note and per search, 10 s of evaluation, 45 s for the whole search); a tree past a bound fails with `logic_too_costly`. A readable note nested too deep for the evaluator (about 3,500 levels under Node) fails the search with `note_too_deep`.
  - Text: the server never calls the plugin's text search. It asks the plugin which readable notes may hold every token, reads each candidate note, and applies Obsidian's search rule itself, so hits and context windows match the unscoped search. Past 45 s it fails with `text_search_too_costly`, and `context_length_too_large` fails where the plugin's response for the readable matches alone would pass its size ceiling.
  - Paging: a scoped text or JSONLogic search reads the notes on its first page only. Its later pages come from the hits that page kept, for 5 minutes past the last page read and within 32 Mi characters across searches, so they show the vault as the first page found it; a cursor whose hits are gone, or sent with a different `query`, `contextLength`, `maxMatchesPerHit`, or tree, searches again.
  - Omnisearch: the `omnisearch` mode is withheld and the plugin is never called. Omnisearch ranks and selects its results over the whole vault, so they depend on notes outside the scope. Ranking, typo tolerance, and PDF/OCR coverage are not available under a scope.
- Tag listings (`obsidian_list_tags`, `obsidian://tags`) under `OBSIDIAN_READ_PATHS` or `OBSIDIAN_DENY_PATHS` cover readable notes only, counting notes rather than occurrences. Write paths and read-only alone leave them vault-wide.
- The server `instructions` state the effective scope: readable is the read paths plus the write paths, and writable is the write paths, or the read scope when only reads are restricted. With a deny list set, each scope reads "…, except paths the operator withholds", naming none of them, and an empty scope reads `none`. The startup log prints the configured lists, the deny list included.

## Running the server

### Local development

Requires [Bun v1.4.4](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/obsidian-mcp-server.git
  cd obsidian-mcp-server && bun install
  cp .env.example .env   # set OBSIDIAN_API_KEY
  ```

- **Build and run the production version:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or, listening at http://127.0.0.1:3010/mcp
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security, changelog sync
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker run --rm -e OBSIDIAN_API_KEY=your-key -p 3010:3010 ghcr.io/cyanheads/obsidian-mcp-server:latest
```

The image defaults to HTTP transport on `0.0.0.0`, stateful sessions, and logs in `/var/log/obsidian-mcp-server`. Inside a container, the default `OBSIDIAN_BASE_URL` (`http://127.0.0.1:27123`) is the container's own loopback: point it at `http://host.docker.internal:27123` (Docker Desktop) or use `--network host` (Linux) to reach the plugin on your host. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "-e", "OBSIDIAN_API_KEY=your-key", "-e", "OBSIDIAN_BASE_URL=http://host.docker.internal:27123", "ghcr.io/cyanheads/obsidian-mcp-server:latest"]`. To build locally, `docker build -t obsidian-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

If the port is reachable from other machines, set `MCP_AUTH_MODE=jwt` (with `MCP_AUTH_SECRET_KEY`) or `oauth`. With the default `none`, every caller acts on your vault with your `OBSIDIAN_API_KEY`.

## Project structure

| Directory | Purpose |
|:----------|:--------|
| `src/index.ts` | `createApp()` entry point: registers tools and resources, probes Omnisearch, applies the read-only and command gates. |
| `src/config` | Server-specific environment variable parsing (`OBSIDIAN_*`) with Zod. |
| `src/services/obsidian` | Local REST API client, path policy, markdown-patch format handling, frontmatter/section/tag parsing, domain types. |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`) and shared schemas and helpers. |
| `src/mcp-server/resources` | Resource definitions (`*.resource.ts`). |
| `src/mcp-server/prompts` | Prompt definitions (none registered). |
| `skills/` | The `obsidian-guide` skill published to agents that install the server. |
| `tests/` | Vitest tests for tools, resources, services, and config. |
| `docs/` | Local REST API OpenAPI spec and the generated `tree.md`. |
| `changelog/` | Per-version release notes; `CHANGELOG.md` is the regenerated rollup. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging; route every Local REST API call through `getObsidianService()`
- Register new tools and resources via the barrels in `src/mcp-server/*/definitions/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Bugs, feature requests, and documentation gaps belong in an issue; see [CONTRIBUTING.md](.github/CONTRIBUTING.md) for what makes one actionable and [CODE_OF_CONDUCT.md](.github/CODE_OF_CONDUCT.md) for how we work together. Security reports go through [SECURITY.md](.github/SECURITY.md), never a public issue.

Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](LICENSE) for details.
