#!/usr/bin/env node
/**
 * @fileoverview Post-pack MCPB bundle cleaner. Runs after `mcpb pack` (wired
 * into the `bundle` package script) to remove bundle content the pack step
 * cannot exclude:
 *
 *   1. `mcpb clean <bundle>` — official dev-dependency prune + manifest
 *      validation (a measured real-world bundle dropped 61 MB → 12.9 MB).
 *   2. Exact-name strip of five entry classes nested under `node_modules/`,
 *      which root-anchored `.mcpbignore` patterns cannot reach by design
 *      (cyanheads/mcp-ts-core#146, cyanheads/mcp-ts-core#207):
 *        a. Dependency-shipped agent docs at an installed package's root —
 *           `framework-skills/`, `skills/`, `.claude/`, `.agents/` trees and
 *           `AGENTS.md`/`CLAUDE.md` — plus `SKILL.md` files anywhere
 *           (cyanheads/mcp-ts-core#230, cyanheads/mcp-ts-core#794,
 *           cyanheads/mcp-ts-core#820). A `skills/` below a package root is
 *           runtime code.
 *        b. Platform-specific native bindings, which would otherwise lock the
 *           bundle to the build host's platform and push it past the 25 MB cap
 *           registries enforce (cyanheads/mcp-ts-core#274).
 *        c. node-gyp build output beside a `binding.gyp` — generator files,
 *           intermediate trees, and link inputs, which record the packing
 *           host's paths; compiled `*.node` addons stay
 *           (cyanheads/mcp-ts-core#783).
 *        d. Build-only package files — mcp-ts-core's `changelog/`, `config/`,
 *           `scripts/`, `templates/`, `biome.json`, and `vitest.config.base.mjs`,
 *           and better-sqlite3's `deps/` and `src/` C sources
 *           (cyanheads/mcp-ts-core#791).
 *        e. Dependency test suites — a `test/`, `tests/`, or `__tests__/`
 *           directory at an installed package's root, and `*.test.*` and
 *           `*.spec.*` JavaScript and TypeScript files anywhere
 *           (cyanheads/mcp-ts-core#849). A `tests/` below a package root can
 *           be runtime code.
 *   3. Re-list and assert zero matching entries remain.
 *
 * Entry names are passed to `zip -d` with `-nw` (no-wildcard) so they match
 * literally — bracketed runtime filenames like `pages/[slug].js` exist in
 * real packages and must not glob. Bundles are unsigned in this flow; if
 * `mcpb sign` is ever adopted, this script must run before signing.
 *
 * Usage: `bun run scripts/clean-mcpb.ts dist/<name>.mcpb`
 *
 * @module scripts/clean-mcpb
 */
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Agent-doc entries under `node_modules/` that must not ship in a bundle: a
 * `framework-skills/`, `skills/`, `.claude/`, or `.agents/` directory, or an
 * `AGENTS.md` or `CLAUDE.md` file, at the root of an installed package
 * (`node_modules/<name>/` or `node_modules/@scope/<name>/`, at any nesting
 * depth), and a `SKILL.md` anywhere under `node_modules/`. Matching is
 * positional: a `skills/` directory below a package root is runtime code (the
 * MCP SDK's `dist/ext/skills/`, which the framework imports at startup), and a
 * segment starting with `@` always opens a two-segment scoped name, so
 * `@scope/skills` is a package, not a skills directory.
 * KEEP IN SYNC with `AGENT_DOC_ENTRY` in `scripts/lint-packaging.ts`
 * (post-bundle content check) — edit both literals together. The assertion that
 * they match lives in the mcp-ts-core repository's own test suite; `tests/` is
 * not part of the published package, so nothing enforces the pair in a server
 * these scripts were copied into.
 */
export const AGENT_DOC_ENTRY =
  /^node_modules\/(?:.+\/node_modules\/)?(?:@[^/]+\/[^/]+|[^@/][^/]*)\/(?:(?:framework-skills|skills|\.claude|\.agents)\/|(?:AGENTS|CLAUDE)\.md$)|^node_modules\/.*\/SKILL\.md$/;

/**
 * Platform-specific native binding packages, which must not ship in a bundle.
 * KEEP IN SYNC with `NATIVE_BINDING_ENTRY` in `scripts/lint-packaging.ts`
 * (post-bundle content check) — edit both literals together. The assertion that
 * they match lives in the mcp-ts-core repository's own test suite; `tests/` is
 * not part of the published package, so nothing enforces the pair in a server
 * these scripts were copied into.
 *
 * `mcpb pack` archives the whole project directory, so a native dependency
 * contributes the build host's platform slice and nothing else — for
 * `@duckdb/node-api` that is a ~108 MB `libduckdb` shared library. The bundle
 * then runs only on the platform it was packed on, contradicting the
 * cross-platform "Install in Claude Desktop" badge, and blows past the 25 MB
 * cap registries enforce. Stripping them keeps the bundle portable and small;
 * DuckDB is an optional peer loaded through `lazyImport`, so a server whose
 * canvas is disabled (`CANVAS_PROVIDER_TYPE=none`, the default) is unaffected
 * and one that enables it gets the helper's actionable install hint.
 */
export const NATIVE_BINDING_ENTRY =
  /^node_modules\/(?:.+\/node_modules\/)?@duckdb\/node-bindings-[^/]+\//;

/**
 * node-gyp output, matched against an entry's path below a `build/` directory
 * that has a sibling `binding.gyp` (see `filterNodeGypBuildEntries`).
 * KEEP IN SYNC with `NODE_GYP_OUTPUT` and `filterNodeGypBuildEntries` in
 * `scripts/lint-packaging.ts` (post-bundle content check) — edit both together.
 * The assertion that they select the same entries lives in the mcp-ts-core
 * repository's own test suite; `tests/` is not part of the published package,
 * so nothing enforces the pair in a server these scripts were copied into.
 *
 * Generator files (`config.gypi` records the packing host's node-gyp cache as
 * `nodedir`; `Makefile` records the checkout path), MSBuild projects,
 * `gyp-*-tool`, the `obj.target/`, `obj/`, `.deps/`, and `node_gyp_bins/`
 * intermediate trees, and link inputs and debug symbols. None is loaded at
 * runtime. Everything else under `build/` ships, so a compiled `*.node` addon
 * (loaders search `build/`, `build/Debug/`, and `build/Release/`) and any
 * shared library beside it survive.
 */
export const NODE_GYP_OUTPUT =
  /(?:^|\/)(?:(?:obj\.target|obj|\.deps|node_gyp_bins)\/|(?:config\.gypi|Makefile|gyp-mac-tool|gyp-flock-tool|[^/]+\.(?:Makefile|mk|sln|vcxproj|vcxproj\.filters|a|o|lib|obj|exp|pdb|ilk|iobj|ipdb))$)/;

/**
 * Build-only package files that must not ship in a bundle.
 * KEEP IN SYNC with `BUILD_ONLY_ENTRY` in `scripts/lint-packaging.ts`
 * (post-bundle content check) — edit both literals together. The assertion that
 * they match lives in the mcp-ts-core repository's own test suite; `tests/` is
 * not part of the published package, so nothing enforces the pair in a server
 * these scripts were copied into.
 *
 * mcp-ts-core publishes `changelog/`, `scripts/`, and `templates/` for `init`
 * and maintenance, and the config bases a server's own tooling extends —
 * `biome.json`, `vitest.config.base.mjs`, and `config/tsconfig.base.json`, the
 * only file in `config/`. The running server reads none of them (its
 * `framework-skills/`, `CLAUDE.md`, and `AGENTS.md` are agent-doc entries, so
 * no entry falls in both classes). better-sqlite3 publishes its `deps/` and
 * `src/` C sources for a source build; at runtime it loads a prebuilt or
 * compiled addon.
 */
export const BUILD_ONLY_ENTRY =
  /^node_modules\/(?:.+\/node_modules\/)?(?:@cyanheads\/mcp-ts-core\/(?:(?:changelog|config|scripts|templates)\/|(?:biome\.json|vitest\.config\.base\.mjs)$)|better-sqlite3\/(?:deps|src)\/)/;

/**
 * Dependency test suites that must not ship in a bundle: a `test/`, `tests/`,
 * or `__tests__/` directory at the root of an installed package
 * (`node_modules/<name>/` or `node_modules/@scope/<name>/`, at any nesting
 * depth), and a file named `*.test.<ext>` or `*.spec.<ext>` for a JavaScript or
 * TypeScript `<ext>` anywhere under `node_modules/`.
 * KEEP IN SYNC with `TEST_SUITE_ENTRY` in `scripts/lint-packaging.ts`
 * (post-bundle content check) — edit both literals together. The assertion that
 * they match lives in the mcp-ts-core repository's own test suite; `tests/` is
 * not part of the published package, so nothing enforces the pair in a server
 * these scripts were copied into.
 *
 * Matching is positional, as for `AGENT_DOC_ENTRY`: a `tests/` directory below
 * a package root can be runtime code (the `cloudflare` SDK requires
 * `resources/zero-trust/dex/tests/` when it loads), and a package named `test`
 * or `tests` is a package, not a test directory. `spec/` directories and data
 * files such as `*.test.json` are left alone. mcp-ts-core's own
 * `templates/tests/` falls in this class and the build-only one; the strip
 * names each entry once.
 */
export const TEST_SUITE_ENTRY =
  /^node_modules\/(?:.+\/node_modules\/)?(?:@[^/]+\/[^/]+|[^@/][^/]*)\/(?:test|tests|__tests__)\/|^node_modules\/.*\.(?:test|spec)\.[cm]?[jt]sx?$/;

/** Filter a bundle entry listing down to the agent-doc entries to strip. */
export function filterAgentDocEntries(entries: string[]): string[] {
  return entries.filter((entry) => AGENT_DOC_ENTRY.test(entry));
}

/** Filter a bundle entry listing down to the native-binding entries to strip. */
export function filterNativeBindingEntries(entries: string[]): string[] {
  return entries.filter((entry) => NATIVE_BINDING_ENTRY.test(entry));
}

/**
 * Filter a bundle entry listing down to the node-gyp output to strip: entries
 * under `<dir>/build/` matching `NODE_GYP_OUTPUT`, for each `<dir>/binding.gyp`
 * in the listing. A `build/` with no sibling `binding.gyp` is never touched —
 * `@opentelemetry/semantic-conventions/build/src/` is a runtime entry.
 * KEEP IN SYNC with `filterNodeGypBuildEntries` in `scripts/lint-packaging.ts`.
 */
export function filterNodeGypBuildEntries(entries: string[]): string[] {
  const buildDirs = entries
    .filter((entry) => /(?:^|\/)binding\.gyp$/.test(entry))
    .map((entry) => `${entry.slice(0, -'binding.gyp'.length)}build/`);
  return entries.filter((entry) =>
    buildDirs.some((dir) => entry.startsWith(dir) && NODE_GYP_OUTPUT.test(entry.slice(dir.length))),
  );
}

/** Filter a bundle entry listing down to the build-only package files to strip. */
export function filterBuildOnlyEntries(entries: string[]): string[] {
  return entries.filter((entry) => BUILD_ONLY_ENTRY.test(entry));
}

/** Filter a bundle entry listing down to the dependency test-suite entries to strip. */
export function filterTestSuiteEntries(entries: string[]): string[] {
  return entries.filter((entry) => TEST_SUITE_ENTRY.test(entry));
}

/** Listing a 12k-entry bundle exceeds execFileSync's 1 MB default buffer. */
const MAX_LIST_BUFFER = 64 * 1024 * 1024;

/** `zip -d` argv batch size — stays clear of ARG_MAX with long entry names. */
const DELETE_BATCH = 200;

function listEntries(bundle: string): string[] {
  return execFileSync('unzip', ['-Z1', bundle], { encoding: 'utf-8', maxBuffer: MAX_LIST_BUFFER })
    .split(/\r?\n/)
    .filter((line) => line.length > 0);
}

function run(cmd: string, args: string[]): void {
  execFileSync(cmd, args, { stdio: 'inherit' });
}

function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function main(): void {
  const bundleArg = process.argv[2];
  if (!bundleArg) {
    console.error('Usage: clean-mcpb.ts <bundle.mcpb> — run after `mcpb pack`.');
    process.exit(1);
  }
  const bundle = resolve(bundleArg);
  if (!existsSync(bundle)) {
    console.error(`No bundle at ${bundle} — run \`mcpb pack\` first (see the \`bundle\` script).`);
    process.exit(1);
  }

  const sizeBefore = statSync(bundle).size;

  // 1. Official prune: removes dev dependencies, validates the manifest.
  const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  try {
    run(npxBin, ['-y', '@anthropic-ai/mcpb', 'clean', bundle]);
  } catch {
    console.error('✗ `mcpb clean` failed — bundle left as packed.');
    process.exit(1);
  }

  // 2. Exact-name strip of agent docs, platform natives, node-gyp output, build-only files, and test suites.
  let agentDocs: string[] = [];
  let natives: string[] = [];
  let nodeGyp: string[] = [];
  let buildOnly: string[] = [];
  let testSuites: string[] = [];
  try {
    const entries = listEntries(bundle);
    agentDocs = filterAgentDocEntries(entries);
    natives = filterNativeBindingEntries(entries);
    nodeGyp = filterNodeGypBuildEntries(entries);
    buildOnly = filterBuildOnlyEntries(entries);
    testSuites = filterTestSuiteEntries(entries);
    // An entry in two classes is named once: a `zip -d` batch naming only deleted entries exits 12.
    const doomed = [
      ...new Set([...agentDocs, ...natives, ...nodeGyp, ...buildOnly, ...testSuites]),
    ];
    for (let i = 0; i < doomed.length; i += DELETE_BATCH) {
      run('zip', ['-q', '-d', '-nw', bundle, ...doomed.slice(i, i + DELETE_BATCH)]);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      console.error('✗ Info-ZIP `zip`/`unzip` not found on PATH — required for the strip step.');
    } else {
      console.error(`✗ Bundle strip failed: ${err instanceof Error ? err.message : err}`);
    }
    process.exit(1);
  }

  // 3. Verify: zero matching entries remain in any class.
  const remainingEntries = listEntries(bundle);
  const remaining = [
    ...filterAgentDocEntries(remainingEntries),
    ...filterNativeBindingEntries(remainingEntries),
    ...filterNodeGypBuildEntries(remainingEntries),
    ...filterBuildOnlyEntries(remainingEntries),
    ...filterTestSuiteEntries(remainingEntries),
  ];
  if (remaining.length > 0) {
    console.error(`✗ ${remaining.length} entries still present after strip, e.g.:`);
    for (const entry of remaining.slice(0, 5)) console.error(`    ${entry}`);
    process.exit(1);
  }

  const sizeAfter = statSync(bundle).size;
  console.log(
    `Bundle cleaned: ${mb(sizeBefore)} → ${mb(sizeAfter)} (${agentDocs.length} agent-doc, ${natives.length} native-binding, ${nodeGyp.length} node-gyp build, ${buildOnly.length} build-only, ${testSuites.length} test-suite entries stripped).`,
  );
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

if (
  process.argv[1] &&
  safeRealpath(process.argv[1]) === safeRealpath(fileURLToPath(import.meta.url))
) {
  main();
}
