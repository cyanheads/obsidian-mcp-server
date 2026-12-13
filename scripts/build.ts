/**
 * @fileoverview Build script with progress feedback and output stats.
 * @module scripts/build
 *
 * Wraps tsc + tsc-alias with timing, file counts, and size reporting.
 * Exits non-zero on failure with captured compiler output.
 *
 * @example
 * // Standard build:
 * // bun run scripts/build.ts
 *
 * // With a specific tsconfig:
 * // bun run scripts/build.ts --project tsconfig.custom.json
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = join(ROOT_DIR, 'dist');
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;

/** Where `bunx @cyanheads/mcp-ts-core init` writes the build tsconfig. */
const SCAFFOLD_BUILD_PROJECT = 'tsconfig.build.json';

/**
 * Build tsconfig locations, in precedence order. A project may keep its project
 * tsconfigs in `config/` or at the root, and this script ships to both
 * verbatim, so the default is probed rather than hardcoded.
 */
const BUILD_PROJECT_CANDIDATES = ['config/tsconfig.build.json', SCAFFOLD_BUILD_PROJECT];

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return safeRealpath(resolve(entry)) === safeRealpath(fileURLToPath(import.meta.url));
}

/**
 * The tsconfig to build: an explicit `--project <path>`, `--project=<path>`,
 * `-p <path>`, or `-p=<path>` verbatim — a missing file still reaches the
 * compiler and fails there, while a flag without a value fails immediately —
 * otherwise the first candidate location present. With neither present the
 * scaffold's layout is named, so the compiler error points at the file the
 * project should have.
 */
function resolveProject(argv: string[]): string {
  const args = argv.slice(2);
  let explicit: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;

    if (arg === '--project' || arg === '-p') {
      const next = args[i + 1];
      if (!next || next.trim() === '' || next.startsWith('-')) {
        throw new Error(`Missing tsconfig path after ${arg}.`);
      }
      explicit = next;
      i++;
      continue;
    }

    if (arg.startsWith('--project=')) {
      const value = arg.slice('--project='.length);
      if (value.trim() === '' || value.startsWith('-')) {
        throw new Error('Missing tsconfig path after --project=.');
      }
      explicit = value;
      continue;
    }

    if (arg.startsWith('-p=')) {
      const value = arg.slice('-p='.length);
      if (value.trim() === '' || value.startsWith('-')) {
        throw new Error('Missing tsconfig path after -p=.');
      }
      explicit = value;
    }
  }

  if (explicit !== undefined) return explicit;
  return (
    BUILD_PROJECT_CANDIDATES.find((candidate) => existsSync(join(ROOT_DIR, candidate))) ??
    SCAFFOLD_BUILD_PROJECT
  );
}

async function exec(
  cmd: string[],
  label: string,
): Promise<{ ok: boolean; stdout: string; stderr: string; ms: number }> {
  const start = performance.now();
  const [bin, ...args] = cmd;

  const { stdout, stderr, exitCode, errorMessage, alwaysShowError } = await new Promise<{
    stdout: string;
    stderr: string;
    exitCode: number;
    errorMessage: string;
    alwaysShowError: boolean;
  }>((resolvePromise) => {
    execFile(
      bin ?? '',
      args,
      { cwd: ROOT_DIR, maxBuffer: MAX_BUFFER_BYTES },
      (error, stdout, stderr) => {
        const exitCode = error
          ? typeof error.code === 'number' && error.code !== 0
            ? error.code
            : 1
          : 0;
        const errorMessage = error
          ? error.signal
            ? `terminated by signal ${error.signal}`
            : error.message
          : '';
        const alwaysShowError = Boolean(error && (error.signal || typeof error.code !== 'number'));
        resolvePromise({
          stdout: (stdout ?? '').trim(),
          stderr: (stderr ?? '').trim(),
          exitCode,
          errorMessage,
          alwaysShowError,
        });
      },
    );
  });

  const ms = Math.round(performance.now() - start);

  if (exitCode !== 0) {
    console.error(`  \x1b[31m✗ ${label} failed (${ms}ms)\x1b[0m`);
    if (stdout) console.error(stdout);
    if (stderr) console.error(stderr);
    if (errorMessage && (alwaysShowError || (!stdout && !stderr))) console.error(errorMessage);
  } else {
    console.log(`  \x1b[32m✓\x1b[0m ${label} \x1b[2m(${ms}ms)\x1b[0m`);
  }

  return { ok: exitCode === 0, stdout, stderr, ms };
}

/** Recursively count files and total size under a directory. */
async function dirStats(dir: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    await Promise.all(
      entries.map(async (entry) => {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          const sub = await dirStats(full);
          files += sub.files;
          bytes += sub.bytes;
        } else {
          files++;
          const s = await stat(full);
          bytes += s.size;
        }
      }),
    );
  } catch {
    // dist doesn't exist yet — fine
  }
  return { files, bytes };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

/**
 * Resolve the effective `outDir` for `project` via `tsc --showConfig`, falling
 * back to `DIST_DIR` when `--showConfig` fails, emits invalid JSON, or omits
 * `compilerOptions.outDir`.
 */
async function resolveOutDir(project: string): Promise<string> {
  const tscBin = join(ROOT_DIR, 'node_modules', '.bin', 'tsc');
  const stdout = await new Promise<string | null>((resolvePromise) => {
    execFile(
      tscBin,
      ['-p', project, '--showConfig'],
      { cwd: ROOT_DIR, maxBuffer: MAX_BUFFER_BYTES },
      (error, out) => {
        resolvePromise(error ? null : (out ?? ''));
      },
    );
  });
  if (!stdout) return DIST_DIR;
  try {
    const parsed = JSON.parse(stdout) as { compilerOptions?: { outDir?: unknown } };
    const rawOutDir = parsed.compilerOptions?.outDir;
    if (typeof rawOutDir !== 'string' || rawOutDir.trim() === '') return DIST_DIR;
    const projectPath = resolve(ROOT_DIR, project);
    let configDir = dirname(projectPath);
    try {
      if (statSync(projectPath).isDirectory()) configDir = projectPath;
    } catch {
      // Non-existent path or unreadable entry — dirname(projectPath) is the fallback.
    }
    return resolve(configDir, rawOutDir);
  } catch {
    return DIST_DIR;
  }
}

async function main() {
  // Read package info
  const pkg = JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf-8'));
  const project = resolveProject(process.argv);

  console.log(`\x1b[1mBuilding ${pkg.name}@${pkg.version}\x1b[0m`);
  console.log(`\x1b[2m  tsconfig: ${project}\x1b[0m`);

  const totalStart = performance.now();

  // Step 1: tsc
  const tsc = await exec([join(ROOT_DIR, 'node_modules', '.bin', 'tsc'), '-p', project], 'tsc');
  if (!tsc.ok) process.exit(1);

  // Step 2: tsc-alias
  const alias = await exec(
    [join(ROOT_DIR, 'node_modules', '.bin', 'tsc-alias'), '-p', project],
    'tsc-alias',
  );
  if (!alias.ok) process.exit(1);

  const totalMs = Math.round(performance.now() - totalStart);

  // Output stats — an empty or missing outDir indicates emit did not happen.
  const outDir = await resolveOutDir(project);
  const stats = await dirStats(outDir);
  if (!existsSync(outDir) || stats.files === 0) {
    console.error(
      `\x1b[31mBuild failed:\x1b[0m no output files emitted in ${outDir} (check tsconfig outDir, noEmit, or include).`,
    );
    process.exit(1);
  }

  console.log(
    `\n\x1b[32m\x1b[1mBuild complete\x1b[0m \x1b[2m— ${stats.files} files, ${formatBytes(stats.bytes)}, ${totalMs}ms\x1b[0m`,
  );
}

if (isDirectRun()) {
  main().catch((err) => {
    console.error('\x1b[31mBuild script failed:\x1b[0m', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
