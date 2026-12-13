/**
 * @fileoverview Utility script to clean build artifacts and temporary directories.
 * @module scripts/clean
 *   By default, it removes the 'dist' and 'logs' directories plus every
 *   TypeScript build-info file the project's tsconfigs write — in the root and
 *   in 'config/', where a tsconfig kept there resolves its relative
 *   `tsBuildInfoFile` against itself.
 *   Custom directories can be specified as command-line arguments, which
 *   replace the default set entirely.
 *   Works on all platforms using Node.js path normalization.
 *
 * @example
 * // Default targets (dist, logs, build info):
 * // bun run scripts/clean.ts
 *
 * // Custom directories:
 * // bun run scripts/clean.ts temp coverage
 */
import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { basename, dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

interface CleanResult {
  dir: string;
  reason?: string;
  status: 'cleaned' | 'skipped' | 'error';
}

type PlannedTarget = { dir: string; dirPath: string } | { dir: string; error: string };

/**
 * A TypeScript build-info file: the plain `.tsbuildinfo`, a `<name>.tsbuildinfo`,
 * and the lane-suffixed `.tsbuildinfo.<lane>` forms a multi-tsconfig project
 * writes (`tsBuildInfoFile: ".tsbuildinfo.worker"`).
 */
const BUILD_INFO_FILE = /\.tsbuildinfo(\.[^.]*)?$/;

/**
 * Directories a tsconfig may write its build info into. A `tsBuildInfoFile` is
 * resolved against the tsconfig that declares it, so a project keeping its
 * tsconfigs in `config/` leaves build info there rather than at the root.
 */
const BUILD_INFO_DIRS = ['.', 'config'];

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

/** Every build-info file under the scanned directories, as root-relative paths. */
async function findBuildInfoFiles(root: string): Promise<string[]> {
  const found = await Promise.all(
    BUILD_INFO_DIRS.map(async (dir) => {
      let entries: string[];
      try {
        entries = await readdir(resolve(root, dir));
      } catch {
        return []; // directory absent — nothing to clean there
      }
      return entries
        .filter((entry) => BUILD_INFO_FILE.test(entry))
        .map((entry) => (dir === '.' ? entry : `${dir}/${entry}`));
    }),
  );
  return found.flat();
}

/**
 * Resolves `resolved` against symlinks by walking up to the nearest existing
 * ancestor, canonicalizing it with `realpathSync`, and rejoining the remaining
 * segments. When the target itself is a symlink, only its parent chain is
 * canonicalized so `rm` can unlink the symlink itself without following it,
 * while traversal through an escaping symlink (`link/sub`) is rejected.
 */
function canonicalizeWithinRoot(
  resolved: string,
  canonicalRoot: string,
  rootPrefix: string,
  rawDir: string,
): string {
  let targetIsSymlink = false;
  try {
    targetIsSymlink = lstatSync(resolved).isSymbolicLink();
  } catch {
    // Target does not exist or an ancestor is not a directory; check ancestors below.
  }

  const startPath = targetIsSymlink ? dirname(resolved) : resolved;
  const trailing: string[] = [];
  let cursor = startPath;

  while (true) {
    try {
      const canonicalAncestor = realpathSync(cursor);
      const canonical =
        trailing.length > 0 ? resolve(canonicalAncestor, ...trailing) : canonicalAncestor;
      if (targetIsSymlink) {
        if (canonical !== canonicalRoot && !canonical.startsWith(rootPrefix)) {
          throw new Error(`Path escapes project root: ${rawDir}`);
        }
        return resolve(canonical, basename(resolved));
      }
      if (!canonical.startsWith(rootPrefix)) {
        throw new Error(`Path escapes project root: ${rawDir}`);
      }
      return canonical;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw error;
      }
      // Reject traversal through a dangling symlink whose target escapes root.
      try {
        if (lstatSync(cursor).isSymbolicLink()) {
          const linkTarget = resolve(safeRealpath(dirname(cursor)), readlinkSync(cursor));
          if (linkTarget !== canonicalRoot && !linkTarget.startsWith(rootPrefix)) {
            throw new Error(`Path escapes project root: ${rawDir}`);
          }
        }
      } catch (lstatError) {
        const lstatCode = (lstatError as NodeJS.ErrnoException).code;
        if (lstatCode !== 'ENOENT' && lstatCode !== 'ENOTDIR') {
          throw lstatError;
        }
      }
      const parent = dirname(cursor);
      if (parent === cursor) {
        throw new Error(`Path escapes project root: ${rawDir}`);
      }
      trailing.unshift(basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * Validates that a resolved path stays within the project root.
 * Rejects absolute paths, '..' traversal, and paths (including symlink chains)
 * that escape the canonical root.
 */
function validatePath(dir: string, root: string): string {
  if (!dir || dir.trim() === '') {
    throw new Error('Empty directory name not allowed');
  }
  if (/^[a-zA-Z]:/.test(dir) || dir.startsWith('/') || dir.startsWith('\\')) {
    throw new Error(`Absolute paths not allowed: ${dir}`);
  }
  if (dir.split(/[/\\]/).includes('..')) {
    throw new Error(`Path traversal not allowed: ${dir}`);
  }
  const canonicalRoot = realpathSync(root);
  const rootPrefix = canonicalRoot.endsWith(sep) ? canonicalRoot : canonicalRoot + sep;
  const resolved = resolve(canonicalRoot, dir);
  if (!resolved.startsWith(rootPrefix)) {
    throw new Error(`Path escapes project root: ${dir}`);
  }
  return canonicalizeWithinRoot(resolved, canonicalRoot, rootPrefix, dir);
}

const clean = async (): Promise<void> => {
  try {
    const root = process.cwd();
    const args = process.argv.slice(2);
    const rawTargets = [
      ...new Set(args.length > 0 ? args : ['dist', 'logs', ...(await findBuildInfoFiles(root))]),
    ];

    const seenPaths = new Set<string>();
    const plan: PlannedTarget[] = [];
    for (const dir of rawTargets) {
      try {
        const dirPath = validatePath(dir, root);
        if (seenPaths.has(dirPath)) continue;
        seenPaths.add(dirPath);
        plan.push({ dir, dirPath });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        plan.push({ dir, error: message });
      }
    }

    console.log(`Cleaning directories: ${plan.map((item) => item.dir).join(', ')}`);

    const results: CleanResult[] = [];
    for (const item of plan) {
      if ('error' in item) {
        results.push({ dir: item.dir, status: 'error', reason: item.error });
        continue;
      }
      try {
        await rm(item.dirPath, { recursive: true, force: false });
        results.push({ dir: item.dir, status: 'cleaned' });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          results.push({ dir: item.dir, status: 'skipped', reason: 'does not exist' });
          continue;
        }
        const message = error instanceof Error ? error.message : String(error);
        results.push({ dir: item.dir, status: 'error', reason: message });
      }
    }

    let hasErrors = false;
    for (const { dir, status, reason } of results) {
      if (status === 'cleaned') {
        console.log(`  ✓ ${dir}`);
      } else if (status === 'skipped') {
        console.log(`  - ${dir} (${reason})`);
      } else {
        console.error(`  ✗ ${dir}: ${reason}`);
        hasErrors = true;
      }
    }

    if (hasErrors) {
      process.exit(1);
    }
  } catch (error: unknown) {
    console.error('Clean script failed:', error instanceof Error ? error.message : error);
    process.exit(1);
  }
};

if (isDirectRun()) {
  void clean();
}
