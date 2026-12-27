# obsidian-mcp-server - Directory Structure

Generated on: 2026-12-27 03:28:16

```text
obsidian-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 3.0.x/
│   ├── 3.1.x/
│   ├── 3.10.x/
│   ├── 3.11.x/
│   ├── 3.2.x/
│   ├── 3.3.x/
│   ├── 3.4.x/
│   ├── 3.5.x/
│   ├── 3.6.x/
│   ├── 3.7.x/
│   ├── 3.8.x/
│   ├── 3.9.x/
│   └── template.md
├── docs/
│   └── openapi.yaml
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── prune-musl-packages.ts
│   ├── release-github.ts
│   ├── split-changelog.ts
│   └── tree.ts
├── skills/
│   └── obsidian-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   │       └── index.ts
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── index.ts
│   │   │       ├── obsidian-status.resource.ts
│   │   │       ├── obsidian-tags.resource.ts
│   │   │       └── obsidian-vault-note.resource.ts
│   │   └── tools/
│   │       └── definitions/
│   │           ├── _shared/
│   │           │   ├── folder-spelling.ts
│   │           │   ├── frontmatter-notices.ts
│   │           │   ├── limit.ts
│   │           │   ├── look-again.ts
│   │           │   ├── markdown.ts
│   │           │   ├── note-path.ts
│   │           │   ├── open-new-file.ts
│   │           │   ├── open-path.ts
│   │           │   ├── regex-safety.ts
│   │           │   ├── replace-match.ts
│   │           │   ├── require-note.ts
│   │           │   ├── schemas.ts
│   │           │   ├── section-notices.ts
│   │           │   ├── suggest-paths.ts
│   │           │   └── whole-file-write.ts
│   │           ├── index.ts
│   │           ├── obsidian-append-to-note.tool.ts
│   │           ├── obsidian-delete-note.tool.ts
│   │           ├── obsidian-execute-command.tool.ts
│   │           ├── obsidian-get-note.tool.ts
│   │           ├── obsidian-list-commands.tool.ts
│   │           ├── obsidian-list-notes.tool.ts
│   │           ├── obsidian-list-tags.tool.ts
│   │           ├── obsidian-manage-frontmatter.tool.ts
│   │           ├── obsidian-manage-tags.tool.ts
│   │           ├── obsidian-move-note.tool.ts
│   │           ├── obsidian-open-in-ui.tool.ts
│   │           ├── obsidian-patch-note.tool.ts
│   │           ├── obsidian-replace-in-note.tool.ts
│   │           ├── obsidian-search-notes.tool.ts
│   │           └── obsidian-write-note.tool.ts
│   ├── services/
│   │   └── obsidian/
│   │       ├── block-reference.ts
│   │       ├── body-scan.ts
│   │       ├── file-text.ts
│   │       ├── frontmatter-editor.ts
│   │       ├── frontmatter-ops.ts
│   │       ├── jsonlogic-deps.d.ts
│   │       ├── jsonlogic-evaluator.ts
│   │       ├── jsonlogic-worker.ts
│   │       ├── markdown-blocks.ts
│   │       ├── note-turns.ts
│   │       ├── obsidian-service.ts
│   │       ├── patch-instruction.ts
│   │       ├── path-policy.ts
│   │       ├── section-change.ts
│   │       ├── section-extractor.ts
│   │       ├── simple-search.ts
│   │       └── types.ts
│   ├── index.ts
│   └── instructions.ts
├── tests/
│   ├── config/
│   │   └── server-config.test.ts
│   ├── fixtures/
│   │   └── simple-search/
│   │       ├── adjacent.json
│   │       ├── dup-token.json
│   │       ├── far.json
│   │       ├── keyrename.json
│   │       ├── medium.json
│   │       ├── overlap.json
│   │       ├── probe-body.md
│   │       ├── repeated.json
│   │       ├── rule-captures.json
│   │       ├── simulate.ts
│   │       ├── surrogate.json
│   │       └── three-word.json
│   ├── integration/
│   │   ├── delete-note-confirmation.test.ts
│   │   ├── list-commands-entrypoint.test.ts
│   │   ├── omnisearch-read-scope.test.ts
│   │   ├── published-skills.test.ts
│   │   └── usage-reporting.test.ts
│   ├── resources/
│   │   ├── obsidian-status.test.ts
│   │   ├── obsidian-tags.test.ts
│   │   └── obsidian-vault-note.test.ts
│   ├── services/
│   │   ├── block-reference.test.ts
│   │   ├── file-text.test.ts
│   │   ├── frontmatter-editor.test.ts
│   │   ├── frontmatter-ops.test.ts
│   │   ├── jsonlogic-evaluator.test.ts
│   │   ├── note-turns.test.ts
│   │   ├── obsidian-service-base-url.test.ts
│   │   ├── obsidian-service-close.test.ts
│   │   ├── obsidian-service-edits.test.ts
│   │   ├── obsidian-service-error-containment.test.ts
│   │   ├── obsidian-service-move.test.ts
│   │   ├── obsidian-service-patch-format.test.ts
│   │   ├── obsidian-service-path-policy.test.ts
│   │   ├── obsidian-service-timeout.test.ts
│   │   ├── obsidian-service-tls.test.ts
│   │   ├── obsidian-service-unreachable.test.ts
│   │   ├── obsidian-service.test.ts
│   │   ├── patch-instruction.test.ts
│   │   ├── path-policy.test.ts
│   │   ├── section-change.test.ts
│   │   ├── section-extractor.test.ts
│   │   └── simple-search-simulator.test.ts
│   ├── tools/
│   │   ├── _shared/
│   │   │   ├── folder-spelling.test.ts
│   │   │   ├── limit.test.ts
│   │   │   ├── note-path.test.ts
│   │   │   ├── open-path.test.ts
│   │   │   ├── replace-match.test.ts
│   │   │   └── whole-file-write.test.ts
│   │   ├── obsidian-append-to-note.test.ts
│   │   ├── obsidian-delete-note.test.ts
│   │   ├── obsidian-execute-command.test.ts
│   │   ├── obsidian-get-note.test.ts
│   │   ├── obsidian-list-commands.test.ts
│   │   ├── obsidian-list-notes.test.ts
│   │   ├── obsidian-list-tags.test.ts
│   │   ├── obsidian-manage-frontmatter.test.ts
│   │   ├── obsidian-manage-tags.test.ts
│   │   ├── obsidian-move-note.test.ts
│   │   ├── obsidian-open-in-ui.test.ts
│   │   ├── obsidian-patch-note.test.ts
│   │   ├── obsidian-replace-in-note.test.ts
│   │   ├── obsidian-search-notes-locations.test.ts
│   │   ├── obsidian-search-notes.test.ts
│   │   ├── obsidian-write-note.test.ts
│   │   ├── path-error-contracts.test.ts
│   │   ├── periodic-error-contracts.test.ts
│   │   └── suggest-paths.test.ts
│   ├── file-samples.ts
│   ├── helpers.test.ts
│   ├── helpers.ts
│   ├── instructions.test.ts
│   └── note-vault.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
