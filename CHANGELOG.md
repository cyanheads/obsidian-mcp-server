# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [3.11.0](changelog/3.11.x/3.11.0.md) — 2026-12-26 · ⚠️ Breaking · 🛡️ Security

New obsidian_move_note tool, backlinks, and rename and delete for headings, blocks, and properties. Parallel edits to one note all land, property edits touch only their own lines, binary and non-UTF-8 files are refused instead of damaged, and deny paths match across letter case, accent encoding, and no-break spaces.

## [3.10.1](changelog/3.10.x/3.10.1.md) — 2026-12-15

Compact list_notes cursors, paginated obsidian_list_commands, pre-read write gating, 40005 frontmatter error classification, and tag, block-read, and filter fixes.

## [3.10.0](changelog/3.10.x/3.10.0.md) — 2026-12-13 · ⚠️ Breaking

Caller-sized pagination and cursors for list and search tools, repeated-ancestor heading write fixes, aligned bare-heading reads, compact frontmatter edits, and opt-in usage reports.

## [3.9.0](changelog/3.9.x/3.9.0.md) — 2026-11-11 · ⚠️ Breaking · 🛡️ Security

Request timeouts are enforced on Bun and Node, Omnisearch is withheld under a read scope, and heading writes below a repeated link definition are refused before any PATCH. Scoped text searches evaluate once per walk, and the server publishes its first skill, obsidian-guide.

## [3.8.0](changelog/3.8.x/3.8.0.md) — 2026-10-30 · ⚠️ Breaking · 🛡️ Security

OBSIDIAN_DENY_PATHS withholds paths from reads and writes. Under a read scope, text and JSONLogic searches now read only readable notes, so out-of-scope notes no longer change their errors or results; a scoped JSONLogic tree naming link fields by a fixed var, missing, or missing_some key is rejected. Fixes the .mcpb bundle failing to boot.

## [3.7.2](changelog/3.7.x/3.7.2.md) — 2026-10-25

Vault text in content[] (paths, tags, headings, frontmatter keys and values, command names, search terms) reads back as written under a CommonMark parse. Adopts mcp-ts-core ^0.13.18, which escapes error text and renders enrichment trailer strings as code spans.

## [3.7.1](changelog/3.7.x/3.7.1.md) — 2026-10-24 · 🛡️ Security

Read-scope fixes: under OBSIDIAN_READ_PATHS, JSONLogic search runs in the server over readable notes only, active and periodic denials name the target rather than the resolved note, read-then-write tools write to the note they read, and instructions state the effective scope. A case-variant write fails as case_variant_exists.

## [3.7.0](changelog/3.7.x/3.7.0.md) — 2026-10-05 · 🛡️ Security

obsidian_delete_note now deletes on the first call unless OBSIDIAN_DELETE_ELICITATION=true, and obsidian_list_tags and obsidian_list_notes no longer expose tag names or folder and note names outside OBSIDIAN_READ_PATHS.

## [3.6.1](changelog/3.6.x/3.6.1.md) — 2026-10-05 · ⚠️ Breaking · 🛡️ Security

obsidian_delete_note now deletes only on a round that redeems a server-stored consent record, HTTP startup requires a stateful session, and the server moves to mcp-ts-core 0.13.12, whose tool errors carry a request ID and whose argument hints lead with the field path.

## [3.6.0](changelog/3.6.x/3.6.0.md) — 2026-09-23

obsidian_patch_note, obsidian_append_to_note, obsidian_write_note, and the document map now speak markdown-patch 2.0 on Local REST API v5.x, required before plugin v6.0 removes the 1.x format they used to pin.

## [3.5.5](changelog/3.5.x/3.5.5.md) — 2026-09-22

TLS certificate rejection and an unreachable Local REST API now surface as typed, actionable errors instead of a hintless InternalError, multi-word text search and inline tag matching are fixed, and a section write to a repeated heading path is rejected instead of landing on the wrong occurrence.

## [3.5.4](changelog/3.5.x/3.5.4.md) — 2026-09-19 · 🛡️ Security

TLS certificate verification is now scoped to each Obsidian request instead of relaxed process-wide on Bun, frontmatter/tag edits refuse to write rather than destroy content on unsafe YAML, and mcp-ts-core moves to ^0.13.6.

## [3.5.3](changelog/3.5.x/3.5.3.md) — 2026-09-13

The .mcpb bundle now passes install-time settings instead of literal ${OBSIDIAN_*} text, and plugin installs no longer blank out exported OBSIDIAN_* vars; empty or placeholder ${...} env values read as unset; dev skills move to framework-skills/ so plugin installs stop loading them; Bun floor rises to >=1.4.0.

## [3.5.2](changelog/3.5.x/3.5.2.md) — 2026-09-09

Frontmatter boundary, inline tag detection, and section reads now share one consistent boundary and resolution logic; list_notes reports directory_missing/path_is_file instead of a generic note_missing; periodic-note targets get a periodic_unsupported error naming the missing plugin extension instead of a bare 404.

## [3.5.1](changelog/3.5.x/3.5.1.md) — 2026-09-04 · ⚠️ Breaking

Upstream 500/501 now classify as ServiceUnavailable instead of InternalError, so a 500 on a retry-safe call is retried automatically; MCP_SESSION_MODE is pinned to stateful so obsidian_delete_note's confirmation round-trip actually works under Docker.

## [3.5.0](changelog/3.5.x/3.5.0.md) — 2026-08-22 · ⚠️ Breaking

obsidian_manage_tags inline removal and obsidian_replace_in_note no longer corrupt notes — whitespace collapse and frontmatter overwrite are both fixed.

## [3.4.0](changelog/3.4.x/3.4.0.md) — 2026-08-22 · ⚠️ Breaking · 🛡️ Security

obsidian_list_tags now sorts by count and caps at limit by default; JSONLogic glob/regexp docs and text-search offsets are fixed; upstream error text no longer reaches clients.

## [3.3.1](changelog/3.3.x/3.3.1.md) — 2026-08-21

The Dockerfile build stage runs on the native build platform, fixing the linux/amd64 half of the multi-arch image build.

## [3.3.0](changelog/3.3.x/3.3.0.md) — 2026-08-21 · ⚠️ Breaking

mcp-ts-core ^0.12.3 brings the MCP SDK v2 wire surface: tool schemas advertise JSON Schema 2020-12 and declare the error envelope, tool inputs are strict at the root, and obsidian_delete_note always requires a confirmation round-trip.

## [3.2.12](changelog/3.2.x/3.2.12.md) — 2026-08-02

Frontmatter rewrites keep the note body byte-for-byte, and obsidian_search_notes renders match context in full instead of clipping content[] to 240 characters

## [3.2.11](changelog/3.2.x/3.2.11.md) — 2026-08-02 · 🛡️ Security

obsidian_open_in_ui can no longer create a file under OBSIDIAN_READ_ONLY or outside OBSIDIAN_WRITE_PATHS, and a path naming a folder is rejected as path_is_directory instead of being read back as note content or recursively deleted

## [3.2.10](changelog/3.2.x/3.2.10.md) — 2026-08-02 · 🛡️ Security

Markdown-Patch-Version: 1 pinned on every PATCH and document-map fetch, restoring section-targeted writes against Local REST API v5.x (#94); bare heading leaves resolve to a unique full path or reject as ambiguous_section (#75); bunfig.toml gains a 3-day release-age guard and Socket scanner; mcp-ts-core ^0.11.1

## [3.2.9](changelog/3.2.x/3.2.9.md) — 2026-06-30 · 🛡️ Security

ReDoS guards reject catastrophic-backtracking regex on obsidian_list_notes and obsidian_replace_in_note (#88); obsidian_manage_frontmatter / obsidian_manage_tags edits preserve comments, quoting, and plain dates (#89); tool description polish (#86); mcp-ts-core ^0.10.10

## [3.2.8](changelog/3.2.x/3.2.8.md) — 2026-06-20

Unscoped Cursor/VS Code install deeplinks (scoped args 404 for this unscoped package), normalized package descriptions, mcp-ts-core ^0.10.9 adoption (dep-specifier + plugin-manifest devcheck guards)

## [3.2.7](changelog/3.2.x/3.2.7.md) — 2026-06-11

mcp-ts-core ^0.10.6: post-pack bundle cleaner, packaging linter checks 8-9 (bundle content + identity), skill sync

## [3.2.6](changelog/3.2.x/3.2.6.md) — 2026-06-11

Explicit server title on createApp() so MCP clients display obsidian-mcp-server in initialize serverInfo

## [3.2.5](changelog/3.2.x/3.2.5.md) — 2026-06-11

mcp-ts-core ^0.9.21 → ^0.10.5 (strict env-boolean parsing, server identity fields, .mcpbignore anchoring, OBSIDIAN_OMNISEARCH_URL in manifest/server.json, empty-string guards on URL fields)

## [3.2.4](changelog/3.2.x/3.2.4.md) — 2026-06-02

mcp-ts-core ^0.9.16 → ^0.9.21 (per-request log context, retryable auto-population, query-string redaction, devcheck gates); plugin marketplace support (.claude-plugin, .codex-plugin); MCP config key renamed to obsidian-mcp-server

## [3.2.3](changelog/3.2.x/3.2.3.md) — 2026-05-29

Enrichment block on search/list tools, mcp-ts-core ^0.9.6 → ^0.9.16, skill sync, format script safe-by-default

## [3.2.2](changelog/3.2.x/3.2.2.md) — 2026-05-23

mcp-ts-core ^0.9.1 → ^0.9.6; format-parity fixes on search_notes and get_note; manifest.json + .mcpbignore scaffolded for MCPB bundle support; install badges added to README.

## [3.2.1](changelog/3.2.x/3.2.1.md) — 2026-05-21 · ⚠️ Breaking

Typed error contracts catch up to wire reality on `obsidian_get_note`, `obsidian_patch_note`, and `obsidian_append_to_note`; `obsidian_manage_tags` default `location` flips from `both` to `frontmatter`; `obsidian_search_notes` drops the opaque text-mode `score` field.

## [3.2.0](changelog/3.2.x/3.2.0.md) — 2026-05-17 · ⚠️ Breaking

`obsidian_search_notes` gains BM25-ranked Omnisearch mode (auto-detected) and MCP-spec cursor pagination across all branches; `obsidian_list_commands` gains a `nameRegex` filter; PATCH headers track markdown-patch 1.0 from Local REST API v4.0.0+.

## [3.1.11](changelog/3.1.x/3.1.11.md) — 2026-05-16 · 🛡️ Security

Path-traversal hardening on the URL boundary + Windows-style separator parity across `PathPolicy` and `envPathList`. `obsidian_list_tags` gains an optional `nameRegex` filter with ReDoS guards.

## [3.1.10](changelog/3.1.x/3.1.10.md) — 2026-05-16

Server-level `instructions` on `initialize` surfaces deployment-specific orientation (path policy, read-only mode, command-palette toggle) to spec-compliant clients. Framework bump to `@cyanheads/mcp-ts-core ^0.9.1`.

## [3.1.9](changelog/3.1.x/3.1.9.md) — 2026-05-11

Section extractor and outgoing-link parser respect fenced code blocks and inline code — markdown-about-markdown notes stop yielding false-positive headings, block refs, and links. Adds `ambiguous_path` to the typed-error contract.

## [3.1.8](changelog/3.1.x/3.1.8.md) — 2026-05-11

POST/PATCH bypass `withRetry` — prevents double-apply when a successful upstream write loses its response. Adds a 13-test regression suite covering the retry policy across every method.

## [3.1.7](changelog/3.1.x/3.1.7.md) — 2026-05-10

Every mutating tool now reports `previousSizeInBytes` + `currentSizeInBytes`; `obsidian_append_to_note` gains the `created` upsert flag. Resolves [#48](https://github.com/cyanheads/obsidian-mcp-server/issues/48).

## [3.1.6](changelog/3.1.x/3.1.6.md) — 2026-05-09

Pick up `mcp_tool_scopes` claim + `MCP_AUTH_DISABLE_SCOPE_CHECKS` bypass from `@cyanheads/mcp-ts-core` 0.8.20 — resolves [#47](https://github.com/cyanheads/obsidian-mcp-server/issues/47) for OIDC providers that can't override `scope`.

## [3.1.5](changelog/3.1.x/3.1.5.md) — 2026-05-06

Bump @cyanheads/mcp-ts-core ^0.8.15 → ^0.8.18 and document the auth requirement for HTTP deployments beyond loopback.

## [3.1.4](changelog/3.1.x/3.1.4.md) — 2026-05-05

Error contracts catch up to wire reality — obsidian://vault, obsidian_append_to_note, obsidian_write_note declare failure reasons (path_forbidden, note_missing, no_active_file, periodic_*, section_target_missing) the service already throws.

## [3.1.3](changelog/3.1.x/3.1.3.md) — 2026-05-04

obsidian_get_note grows an opt-in includeLinks flag that surfaces the note's outgoing wikilinks and markdown links; tool descriptions, schema defaults, and recovery hints tightened across the surface.

## [3.1.2](changelog/3.1.x/3.1.2.md) — 2026-05-03

Folder-scoped read/write permissions and a global read-only kill switch — three opt-in env vars (OBSIDIAN_READ_PATHS, OBSIDIAN_WRITE_PATHS, OBSIDIAN_READ_ONLY) gate every path-taking tool and resource, with a new path_forbidden error reason.

## [3.1.1](changelog/3.1.x/3.1.1.md) — 2026-04-29

Adopt the mcp-ts-core 0.8.6 recovery-hint contract — every error declares a recovery, ObsidianService threads it onto the wire, and a new periodic_disabled reason distinguishes a disabled period from a missing periodic note.

## [3.1.0](changelog/3.1.x/3.1.0.md) — 2026-04-29

obsidian_write_note refuses to clobber existing notes by default — opt in with overwrite:true; obsidian_list_commands moves behind OBSIDIAN_ENABLE_COMMANDS alongside obsidian_execute_command.

## [3.0.0](changelog/3.0.x/3.0.0.md) — 2026-04-28 · ⚠️ Breaking

Full rewrite on @cyanheads/mcp-ts-core. 14 tools and 3 resources expose the Obsidian Local REST API as a typed, declarative MCP surface — section-aware editing, three-mode search, and tag reconciliation.
