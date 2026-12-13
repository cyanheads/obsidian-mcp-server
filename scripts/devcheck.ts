#!/usr/bin/env bun
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import * as path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

/**
 * @fileoverview Self-contained development script for quality, packaging, and security checks.
 * @module scripts/devcheck
 * @description
 *   Runs local quality gates (TODOs, secrets, MCP definition linting, packaging,
 *   formatting, type checking, dependency hygiene, security audit, outdated deps).
 *   Auto-fixing checks run first, followed by read-only checks in parallel.
 *   Pre-commit hooks (`--husky-hook`) scope file-level checks to staged files.
 *
 * @example
 * // Run all checks (auto-fixing enabled):
 * // bun run scripts/devcheck.ts
 *
 * // Run in read-only mode:
 * // bun run scripts/devcheck.ts --no-fix
 *
 * // Fast mode (skip network-bound / slow checks):
 * // bun run scripts/devcheck.ts --fast
 *
 * // Skip specific checks or enable optional checks:
 * // bun run scripts/devcheck.ts --no-lint --no-audit --test
 *
 * // Run only matching checks (case-insensitive substring, optional checks included):
 * // bun run scripts/devcheck.ts --only biome
 */

// =============================================================================
// Embedded Colors (picocolors — MIT License)
// =============================================================================

function isColorEnabled(): boolean {
  return (
    !process.env.NO_COLOR &&
    ((!!process.env.FORCE_COLOR && process.env.FORCE_COLOR !== '0') || !!process.stdout.isTTY)
  );
}

const escapeRe = (code: string): RegExp =>
  new RegExp(code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');

const makeStyler = (
  enabled: boolean,
  open: string,
  close: string,
  closeRe: RegExp,
): ((str: string | number) => string) => {
  if (!enabled) return (str) => `${str}`;
  return (str) => open + `${str}`.replace(closeRe, close + open) + close;
};

/** ANSI styling helpers used by check tips and terminal formatters. */
export interface Colors {
  blue: (str: string | number) => string;
  bold: (str: string | number) => string;
  cyan: (str: string | number) => string;
  dim: (str: string | number) => string;
  green: (str: string | number) => string;
  magenta: (str: string | number) => string;
  red: (str: string | number) => string;
  yellow: (str: string | number) => string;
}

const CLOSE_RE = {
  boldDim: escapeRe('\x1b[22m'),
  fg: escapeRe('\x1b[39m'),
};

/** Creates a colorizer set, either emitting ANSI escapes or passing text through plain. */
export function createColors(enabled: boolean): Colors {
  return {
    bold: makeStyler(enabled, '\x1b[1m', '\x1b[22m', CLOSE_RE.boldDim),
    dim: makeStyler(enabled, '\x1b[2m', '\x1b[22m', CLOSE_RE.boldDim),
    red: makeStyler(enabled, '\x1b[31m', '\x1b[39m', CLOSE_RE.fg),
    green: makeStyler(enabled, '\x1b[32m', '\x1b[39m', CLOSE_RE.fg),
    yellow: makeStyler(enabled, '\x1b[33m', '\x1b[39m', CLOSE_RE.fg),
    blue: makeStyler(enabled, '\x1b[34m', '\x1b[39m', CLOSE_RE.fg),
    magenta: makeStyler(enabled, '\x1b[35m', '\x1b[39m', CLOSE_RE.fg),
    cyan: makeStyler(enabled, '\x1b[36m', '\x1b[39m', CLOSE_RE.fg),
  };
}

const defaultColors = (): Colors => createColors(isColorEnabled());

// =============================================================================
// Types & Interfaces
// =============================================================================

export type RunMode = 'check' | 'fix';
export type UIMode = 'Checking' | 'Fixing';
export type CheckStatus = 'fail' | 'pass' | 'skip' | 'warn';
export type DependencyGroup = 'dev' | 'optional' | 'peer' | 'prod';

export interface CheckOutcome {
  status: 'fail' | 'pass' | 'warn';
  warning?: string;
}

export interface EvaluatedOutcome {
  exitCode: number;
  status: 'fail' | 'pass' | 'warn';
  warning?: string;
}

export interface ShellResult {
  exitCode: number;
  stderr: string;
  stdout: string;
}

export interface CommandResult {
  checkName: string;
  duration: number;
  exitCode: number;
  /** Buffered log lines captured during parallel execution. */
  logLines: string[];
  status: CheckStatus;
  stderr: string;
  stdout: string;
  /** Warning detail displayed when status is 'warn'. */
  warning?: string;
}

export interface DevcheckConfig {
  depcheck?: {
    ignorePatterns?: string[];
    ignores?: string[];
  };
  outdated?: {
    allowlist?: string[];
  };
  skillsSync?: {
    ignore?: string[];
  };
  skillVersions?: {
    ignore?: string[];
  };
  /** Pathspecs the TODOs/FIXMEs step excludes, read by {@link todosIgnoreExcludes}. */
  todos?: {
    ignore?: string[];
  };
}

/**
 * One `package.json` dependency entry resolved through any `npm:` alias.
 * `bun outdated` before 1.4.5 reported rows under the resolved target name;
 * `bun audit` also reports under the registry target name. Carrying both key
 * and target lets attribution and root-copy inspection work across aliases.
 */
export interface DeclaredDependency {
  group: DependencyGroup;
  /** The `package.json` key. */
  key: string;
  /** Version range with any `npm:<target>@` alias prefix stripped. */
  range: string;
  /** Registry package name the key resolves to; equals `key` when not aliased. */
  target: string;
}

export interface AppContext {
  config: DevcheckConfig;
  declaredDeps: readonly DeclaredDependency[];
  fastMode: boolean;
  flags: Set<string>;
  isGitRepo: boolean;
  isHuskyHook: boolean;
  noFix: boolean;
  /**
   * When set, run only the checks whose name contains it (case-insensitive),
   * optional checks included. Validated to match at least one check.
   */
  onlyCheck: string | null;
  rootDir: string;
  /** List of staged ACMR files, populated only if isHuskyHook is true. */
  stagedFiles: string[];
}

export interface Check {
  /** Indicates if the check supports auto-fixing. */
  canFix: boolean;
  /** Optional environment overrides merged onto `process.env` for child execution. */
  env?: Record<string, string>;
  /**
   * Optional outcome evaluator for tools with non-standard exit codes or
   * warning demotions. Defaults to `exitCode === 0 ? pass : fail`.
   */
  evaluate?: (result: ShellResult, ctx: AppContext, mode: RunMode) => CheckOutcome;
  /** The flag to skip (or enable, when `requiresFlag` is true) this check. */
  flag: string;
  /** Returns the command array for the context and mode, or null to skip. */
  getCommand: (ctx: AppContext, mode: RunMode) => string[] | null;
  name: string;
  /** Optional cleanup applied to raw stdout/stderr before evaluation and display. */
  normalizeOutput?: (result: ShellResult) => ShellResult;
  /** If true, check is off by default — only runs when its flag or `--only` selects it. */
  requiresFlag?: boolean;
  /** If true, this check is skipped in fast mode (network-bound or slow). */
  slowCheck?: boolean;
  tip?: (c: Colors) => string;
  /**
   * Optional rewrite of stdout shown in the summary, applied after `evaluate`
   * has inspected the tool's own output.
   */
  transformOutput?: (result: ShellResult, ctx: AppContext) => string;
}

/** One parsed `bun outdated` table row, resolved back to what package.json declares. */
export interface OutdatedRow {
  /** Declared keys the row could belong to, in declaration order. */
  candidates: string[];
  current: string;
  /** The declared key when attribution is unambiguous, else null. */
  declaredKey: string | null;
  /** The block the row belongs to; `bun outdated` leaves `prod` rows unmarked. */
  group: DependencyGroup;
  /** The row verbatim, used to key the rendered rewrite back to its line. */
  line: string;
  /** First cell as printed, marker included. */
  rawName: string;
  /** Resolved registry package name. */
  target: string;
  update: string;
}

export interface AuditClassification {
  direct: string[];
  upstream: string[];
}

// =============================================================================
// Process Lifecycle & Shell Operations
// =============================================================================

/** Track active child processes for clean shutdown on SIGINT/SIGTERM. */
const activeProcs = new Set<ChildProcess>();

function installSignalHandlers(): void {
  const signalExits: ReadonlyArray<readonly [NodeJS.Signals, number]> = [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ];
  for (const [signal, code] of signalExits) {
    process.on(signal, () => {
      for (const proc of activeProcs) {
        proc.kill(signal);
      }
      process.exit(code);
    });
  }
}

const Shell = {
  /** Executes a command via `child_process.spawn` and returns buffered output and exit code. */
  exec(
    cmd: string[],
    options: { cwd: string; env?: Record<string, string> },
  ): Promise<ShellResult> {
    const [command = '', ...args] = cmd;
    return new Promise((resolve, reject) => {
      const proc = spawn(command, args, {
        cwd: options.cwd,
        ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      activeProcs.add(proc);

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      proc.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
      proc.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
      proc.once('error', (error) => {
        activeProcs.delete(proc);
        reject(error);
      });
      proc.once('close', (code, signal) => {
        activeProcs.delete(proc);
        // A killed process has no verdict. Git grep, for example, uses 1 for a clean scan.
        if (code === null || signal) {
          reject(new Error(`${command} terminated by ${signal}`));
          return;
        }
        resolve({
          exitCode: code,
          stdout: Buffer.concat(stdoutChunks).toString('utf-8').trimEnd(),
          stderr: Buffer.concat(stderrChunks).toString('utf-8').trim(),
        });
      });
    });
  },

  /**
   * Returns true when the git index contains any staged change (adds, edits,
   * renames, or deletions). Throws when git cannot inspect the index.
   */
  async hasStagedChanges(rootDir: string): Promise<boolean> {
    const { exitCode, stderr } = await Shell.exec(['git', 'diff', '--cached', '--quiet'], {
      cwd: rootDir,
    });
    if (exitCode === 0) return false;
    if (exitCode === 1) return true;
    throw new Error(`Could not retrieve staged files (git diff exited ${exitCode}).\n${stderr}`);
  },

  /** Retrieves the list of currently staged files, excluding deletions. */
  async getStagedFiles(rootDir: string): Promise<string[]> {
    // ACMR = Added, Copied, Modified, Renamed. We exclude D (Deleted).
    const { stdout, exitCode, stderr } = await Shell.exec(
      ['git', 'diff', '--name-only', '-z', '--cached', '--diff-filter=ACMR'],
      { cwd: rootDir },
    );

    if (exitCode !== 0) {
      throw new Error(`Could not retrieve staged files (git diff exited ${exitCode}).\n${stderr}`);
    }

    return stdout.split('\0').filter(Boolean);
  },
};

// =============================================================================
// Project Configuration & Dependency Manifest
// =============================================================================

const DEFAULT_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const DEPENDENCY_GROUPS: ReadonlyArray<readonly [DependencyGroup, string]> = [
  ['prod', 'dependencies'],
  ['dev', 'devDependencies'],
  ['peer', 'peerDependencies'],
  ['optional', 'optionalDependencies'],
];

/** Loads `devcheck.config.json` from `rootDir`, returning `{}` when absent. */
export function loadDevcheckConfig(rootDir: string): DevcheckConfig {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(path.join(rootDir, 'devcheck.config.json'), 'utf-8'),
    );
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Top-level config value must be a JSON object.');
    }
    return parsed as DevcheckConfig;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error('Cannot read devcheck.config.json. Check file permissions and JSON syntax.', {
      cause: error,
    });
  }
}

/**
 * Validates `devcheck.config.json` `todos.ignore` and maps entries to git
 * pathspec excludes. Throws when invalid: an empty entry becomes `:!`, which
 * excludes every file.
 */
function todosIgnoreExcludes(config: DevcheckConfig): string[] {
  const ignore: unknown = config.todos?.ignore ?? [];
  if (
    !Array.isArray(ignore) ||
    !ignore.every((entry) => typeof entry === 'string' && entry !== '')
  ) {
    throw new Error(
      'devcheck.config.json todos.ignore must be an array of non-empty pathspec strings.',
    );
  }
  return ignore.map((entry) => `:!${entry}`);
}

/** Splits an `npm:<target>@<range>` alias spec; returns null for a plain range. */
export function parseAliasSpec(spec: string): { range: string; target: string } | null {
  if (!spec.startsWith('npm:')) return null;
  const rest = spec.slice(4);
  // Scoped targets lead with `@`, so only a later `@` separates the range.
  const separator = rest.lastIndexOf('@');
  if (separator <= 0) return { range: '*', target: rest };
  return { range: rest.slice(separator + 1), target: rest.slice(0, separator) };
}

function loadDeclaredDependencies(rootDir: string): DeclaredDependency[] {
  try {
    const pkg = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf-8')) as Record<
      string,
      unknown
    >;
    const declared: DeclaredDependency[] = [];
    for (const [group, block] of DEPENDENCY_GROUPS) {
      const entries = pkg[block];
      if (!entries || typeof entries !== 'object') continue;
      for (const [key, spec] of Object.entries(entries as Record<string, unknown>)) {
        if (typeof spec !== 'string') continue;
        const alias = parseAliasSpec(spec);
        declared.push({ group, key, range: alias?.range ?? spec, target: alias?.target ?? key });
      }
    }
    return declared;
  } catch {
    return [];
  }
}

/** Reads the installed version of `pkgKey` from `node_modules/<pkgKey>/package.json`. */
function readInstalledRootVersion(rootDir: string, pkgKey: string): string | null {
  try {
    const manifest = JSON.parse(
      readFileSync(path.join(rootDir, 'node_modules', pkgKey, 'package.json'), 'utf-8'),
    ) as { version?: unknown };
    return typeof manifest.version === 'string' ? manifest.version : null;
  } catch {
    return null;
  }
}

// =============================================================================
// Minimal Semver Range Matching (Alias Attribution & Advisory Ranges)
// =============================================================================

type PrereleaseId = bigint | string;
type VersionTriple = readonly [number, number, number];

interface SemverVersion {
  prerelease: readonly PrereleaseId[];
  triple: VersionTriple;
}

interface ParsedVersion extends SemverVersion {
  /** Number of concrete numeric segments: 0 (`*`/`x`), 1 (`1`/`1.x`), 2 (`1.2`/`1.2.x`), or 3 (`1.2.3`). */
  segments: 0 | 1 | 2 | 3;
}

const MIN_PRERELEASE: readonly PrereleaseId[] = [0n];

const isWildcardPart = (part: string | undefined): boolean =>
  part === undefined || part === '*' || part === 'x' || part === 'X';

/** Parses dot-separated prerelease identifiers (numeric tokens as `BigInt`, others as strings). */
function parsePrerelease(raw: string | undefined): readonly PrereleaseId[] | null {
  if (raw === undefined) return [];
  const ids: PrereleaseId[] = [];
  for (const part of raw.split('.')) {
    if (part === '') return null;
    ids.push(/^\d+$/.test(part) ? BigInt(part) : part);
  }
  return ids;
}

/** Parses a version token (`6`, `0.12`, `1.x`, `1.2.*`, `1.2.3-rc.1`) plus its precision. */
function parseVersionParts(value: string): ParsedVersion | null {
  const cleaned = value.trim().replace(/^[v=\s]+/, '');
  if (cleaned === '' || cleaned === 'latest') {
    return { prerelease: [], segments: 0, triple: [0, 0, 0] };
  }
  // Strip `+build` metadata before splitting prerelease so hyphens in build metadata stay ignored.
  const plusIndex = cleaned.indexOf('+');
  const withoutBuild = plusIndex === -1 ? cleaned : cleaned.slice(0, plusIndex);
  const match = /^(\d+|x|X|\*)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?(?:-(.+))?$/.exec(withoutBuild);
  if (!match) return null;

  const [, rawMajor, rawMinor, rawPatch, rawPrerelease] = match;
  const prerelease = parsePrerelease(rawPrerelease);
  if (!prerelease) return null;
  if (isWildcardPart(rawMajor)) {
    return { prerelease: [], segments: 0, triple: [0, 0, 0] };
  }
  const major = Number(rawMajor);
  if (isWildcardPart(rawMinor)) {
    return { prerelease: [], segments: 1, triple: [major, 0, 0] };
  }
  const minor = Number(rawMinor);
  if (isWildcardPart(rawPatch)) {
    return { prerelease: [], segments: 2, triple: [major, minor, 0] };
  }
  return { prerelease, segments: 3, triple: [major, minor, Number(rawPatch)] };
}

/** Compares two SemVer 2.0.0 versions per §11 (major/minor/patch, then prerelease precedence). */
function compareVersions(a: SemverVersion, b: SemverVersion): number {
  for (let index = 0; index < 3; index++) {
    const difference = (a.triple[index] ?? 0) - (b.triple[index] ?? 0);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }

  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const shared = Math.min(aPre.length, bPre.length);
  for (let index = 0; index < shared; index++) {
    const aId = aPre[index];
    const bId = bPre[index];
    if (aId === bId || aId === undefined || bId === undefined) continue;
    const aNumeric = typeof aId === 'bigint';
    const bNumeric = typeof bId === 'bigint';
    if (aNumeric && bNumeric) return aId < bId ? -1 : 1;
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return aId < bId ? -1 : 1;
  }

  if (aPre.length === bPre.length) return 0;
  return aPre.length < bPre.length ? -1 : 1;
}

/** Exclusive upper bound (`<X.Y.Z-0`) that also excludes prereleases of the next increment. */
function exclusiveCeiling(triple: VersionTriple): SemverVersion {
  return { prerelease: MIN_PRERELEASE, triple };
}

/** Exclusive upper bound of a partial version (`1` -> `2.0.0`, `1.2` -> `1.3.0`). */
function nextPartial(bound: VersionTriple, segments: 1 | 2): VersionTriple {
  return segments === 1 ? [bound[0] + 1, 0, 0] : [bound[0], bound[1] + 1, 0];
}

/** Exclusive upper bound of a caret range, honoring 0.x and partial versions. */
function caretCeiling(bound: VersionTriple, segments: 1 | 2 | 3): VersionTriple {
  if (bound[0] > 0) return [bound[0] + 1, 0, 0];
  if (segments === 1) return [1, 0, 0];
  if (bound[1] > 0) return [0, bound[1] + 1, 0];
  if (segments === 2) return [0, 1, 0];
  return [0, 0, bound[2] + 1];
}

/**
 * Whether `version` satisfies a single normalized comparator (`^`, `~`, exact,
 * x-range, partial, or inequality). Unrecognized tokens stay unconstrained so
 * exotic specs never exclude a candidate during attribution or audit checks.
 */
function comparatorAdmits(comparator: string, version: SemverVersion): boolean {
  const token = comparator.trim();
  if (token === '' || token === '*' || token === 'x' || token === 'X' || token === 'latest') {
    return true;
  }
  const match = /^(\^|~|>=|<=|>|<|=)?\s*(.+)$/.exec(token);
  const parsed = parseVersionParts(match?.[2] ?? '');
  if (!parsed) return true;
  if (parsed.segments === 0) return true;

  const order = compareVersions(version, parsed);
  switch (match?.[1] ?? '=') {
    case '>':
      return parsed.segments === 3
        ? order > 0
        : compareVersions(version, {
            prerelease: [],
            triple: nextPartial(parsed.triple, parsed.segments),
          }) >= 0;
    case '>=':
      return order >= 0;
    case '<':
      return order < 0;
    case '<=':
      return parsed.segments === 3
        ? order <= 0
        : compareVersions(version, exclusiveCeiling(nextPartial(parsed.triple, parsed.segments))) <
            0;
    case '~': {
      const ceiling: VersionTriple =
        parsed.segments === 1
          ? [parsed.triple[0] + 1, 0, 0]
          : [parsed.triple[0], parsed.triple[1] + 1, 0];
      return order >= 0 && compareVersions(version, exclusiveCeiling(ceiling)) < 0;
    }
    case '^':
      return (
        order >= 0 &&
        compareVersions(version, exclusiveCeiling(caretCeiling(parsed.triple, parsed.segments))) < 0
      );
    default:
      return parsed.segments === 3
        ? order === 0
        : order >= 0 &&
            compareVersions(
              version,
              exclusiveCeiling(nextPartial(parsed.triple, parsed.segments)),
            ) < 0;
  }
}

/**
 * Whether an installed version falls inside a semver range.
 * Supports `||` unions, whitespace intersections, operator spaces (`>= 2.0.0`),
 * hyphen ranges (`1.0.0 - 2.3.4`), x-ranges (`1.x`, `1.*`), partial bounds (`1.2`, `<=1.2`),
 * and SemVer 2.0.0 prerelease precedence.
 */
export function rangeAdmits(range: string, version: string): boolean {
  const parsed = parseVersionParts(version);
  if (!parsed || parsed.segments === 0) return true;
  return range.split('||').some((alternative) => {
    const trimmed = alternative.trim();
    if (trimmed === '') return true;
    // Expand hyphen ranges (`A - B` -> `>=A <=B`) before compacting operator spaces.
    const expanded = trimmed.replace(/(\S+)\s+-\s+(\S+)/g, '>=$1 <=$2');
    const compacted = expanded.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1');
    return compacted.split(/\s+/).every((comparator) => comparatorAdmits(comparator, parsed));
  });
}

// =============================================================================
// `bun outdated` Row Attribution & Rendering
// =============================================================================

/** Trailing workspace-type marker `bun outdated` appends to the package cell. */
const OUTDATED_GROUP_MARKER = /\s*\((dev|peer|prod|optional)\)$/;

/**
 * Maps a pre-1.4.5 bare-target `bun outdated` row back to declared `package.json` keys.
 * When multiple declarations share a target, narrows by declared range; if ambiguity
 * remains, leaves `declaredKey: null` so an alias allowlist never hides another dep.
 */
function attributeOutdatedRow(
  target: string,
  group: DependencyGroup,
  current: string,
  declaredDeps: readonly DeclaredDependency[],
): Pick<OutdatedRow, 'candidates' | 'declaredKey'> {
  const matches = declaredDeps.filter(
    (declared) => declared.target === target && declared.group === group,
  );
  const candidates = matches.map((declared) => declared.key);
  if (candidates.length <= 1) return { candidates, declaredKey: candidates[0] ?? null };

  const admitting = matches.filter((declared) => rangeAdmits(declared.range, current));
  return { candidates, declaredKey: admitting.length === 1 ? (admitting[0]?.key ?? null) : null };
}

/** Parses the package rows out of a `bun outdated` table, skipping table chrome. */
export function parseOutdatedRows(
  output: string,
  declaredDeps: readonly DeclaredDependency[] = [],
): OutdatedRow[] {
  const rows: OutdatedRow[] = [];
  // `bun outdated` emits markdown-style rows (`| col1 | col2 | ... |`), so
  // split('|') yields an empty leading cell — package data starts at index [1].
  for (const line of output.split(/\r?\n/)) {
    if (!line.includes('|')) continue;
    const cells = line.split('|').map((cell) => cell.trim());
    const rawName = cells[1] ?? '';
    // Skip table chrome: header row and separator (e.g., "---")
    if (!rawName || rawName === 'Package' || /^-+$/.test(rawName)) continue;

    const group = (OUTDATED_GROUP_MARKER.exec(rawName)?.[1] ?? 'prod') as DependencyGroup;
    const rawTarget = rawName.replace(OUTDATED_GROUP_MARKER, '');
    const current = cells[2] ?? '';
    const update = (cells[3] ?? '').replace(/\*/g, '').trim();

    // Bun >=1.4.5 prints aliased rows as `alias@npm:target [(group)]`.
    const aliasIdx = rawTarget.indexOf('@npm:');
    if (aliasIdx > 0) {
      const declaredKey = rawTarget.slice(0, aliasIdx);
      const target = rawTarget.slice(aliasIdx + 5);
      rows.push({
        candidates: [declaredKey],
        current,
        declaredKey,
        group,
        line,
        rawName,
        target,
        update,
      });
    } else {
      rows.push({
        ...attributeOutdatedRow(rawTarget, group, current, declaredDeps),
        current,
        group,
        line,
        rawName,
        target: rawTarget,
        update,
      });
    }
  }
  return rows;
}

/**
 * Reprints a `bun outdated` table with each row named by its declared `package.json`
 * key (e.g. `typescript-v6 (dev)`). Ambiguous rows keep their printed name and are
 * noted beneath the table.
 */
export function renderOutdatedTable(
  output: string,
  declaredDeps: readonly DeclaredDependency[] = [],
): string {
  if (!output.includes('|')) return output;
  const attributed = new Map(parseOutdatedRows(output, declaredDeps).map((row) => [row.line, row]));

  const lines = output.split(/\r?\n/).map((line) => {
    const cell = line.split('|')[1];
    if (cell === undefined || /^-+$/.test(cell.trim())) return { line, display: null };
    const row = attributed.get(line);
    let display = cell.trim();
    if (row?.declaredKey && (row.declaredKey !== row.target || row.rawName.includes('@npm:'))) {
      display = row.group === 'prod' ? row.declaredKey : `${row.declaredKey} (${row.group})`;
    }
    return { line, display };
  });

  // Keep bun's own column width unless a declared key needs more room; grow rules by the same delta.
  const headerCell = lines.find(({ display }) => display === 'Package')?.line.split('|')[1];
  const baseWidth = Math.max((headerCell?.length ?? 2) - 2, 0);
  const width = Math.max(baseWidth, ...lines.map(({ display }) => display?.length ?? 0));
  const delta = width - baseWidth;
  const rendered = lines.map(({ line, display }) => {
    if (display === null) {
      return delta > 0 && line.includes('|')
        ? line.replace(/-+/, (run) => run.padEnd(run.length + delta, '-'))
        : line;
    }
    return `| ${display.padEnd(width)} ${line.slice(line.indexOf('|', line.indexOf('|') + 1))}`;
  });

  const ambiguous = [...attributed.values()].filter(
    (row) => row.candidates.length > 1 && row.declaredKey === null,
  );
  if (ambiguous.length === 0) return rendered.join('\n');
  return [
    ...rendered,
    '',
    ...ambiguous.map(
      (row) =>
        `! ${row.rawName} matches ${row.candidates.join(' and ')} — attribution is ambiguous, so no allowlist entry applies.`,
    ),
  ].join('\n');
}

// =============================================================================
// Security Audit Classification
// =============================================================================

/** Trailing vulnerable range of an advisory line: `high: … (>=2.0.0 <2.4.0) - https://…`. */
const ADVISORY_RANGE = /\(([^()]+)\)(?:\s+-\s+\S+)?\s*$/;

/** Matches actual high/critical severity labels or counts without tripping on advisory prose. */
const HIGH_OR_CRITICAL_RE = /^\s*(?:critical|high):|\b[1-9]\d*\s+(?:critical|high)\b/im;

/**
 * Parses `bun audit` output and classifies high/critical vulnerabilities as
 * direct (in `package.json`) or upstream (transitive dependency).
 *
 * Accepts both Bun <1.4 (`<pkg>  <range>`, `›`) and Bun >=1.4 (`<pkg>@<ver>`, `>`,
 * `(direct dependency)`). When a direct and transitive copy share a block, inspects
 * `node_modules/<key>/package.json` for every declared prod/dev entry targeting the
 * package (falling back to the package name); any unreadable or vulnerable root copy
 * keeps the block classified as direct.
 *
 * Returns null if parsing yields no findings (caller fails conservatively).
 */
export function classifyAuditVulns(
  output: string,
  options: {
    declaredDeps?: readonly DeclaredDependency[];
    readInstalledVersion?: (pkgKey: string) => string | null;
  } = {},
): AuditClassification | null {
  const { declaredDeps = [], readInstalledVersion = () => null } = options;
  try {
    const lines = output.split(/\r?\n/);
    const direct: string[] = [];
    const upstream: string[] = [];
    let i = 0;

    while (i < lines.length) {
      // Package header: non-indented `name  range` (2+ spaces, Bun <1.4) or
      // `name@version` (Bun >=1.4). Scoped names lead with `@`, so only a later `@` splits.
      const pkgMatch = lines[i]?.match(/^(@?\w[\w./-]*)(?:\s{2,}|@)(\S.*)$/);
      if (!pkgMatch) {
        i++;
        continue;
      }

      const [, pkg, versionRange] = pkgMatch;
      i++;

      const highCriticalRanges: (string | null)[] = [];
      const paths: string[] = [];

      while (i < lines.length && (lines[i]?.startsWith('  ') ?? false)) {
        const trimmed = (lines[i] ?? '').trim();
        if (/^(critical|high):/i.test(trimmed)) {
          highCriticalRanges.push(ADVISORY_RANGE.exec(trimmed)?.[1] ?? null);
        } else if (trimmed && !/^(moderate|low):/i.test(trimmed)) {
          paths.push(trimmed);
        }
        i++;
      }

      if (highCriticalRanges.length === 0) continue;

      const pkgName = pkg ?? '';
      const directKeys = declaredDeps
        .filter((d) => (d.group === 'prod' || d.group === 'dev') && d.target === pkgName)
        .map((d) => d.key);
      const transitivePaths = paths.filter((p) => /[\u203a>]/.test(p));

      let isDirect =
        directKeys.length > 0 ||
        transitivePaths.length === 0 ||
        transitivePaths.length < paths.length;
      if (isDirect && transitivePaths.length > 0) {
        const keysToCheck = directKeys.length > 0 ? directKeys : [pkgName];
        isDirect = keysToCheck.some((key) => {
          const rootVersion = readInstalledVersion(key);
          return (
            rootVersion === null ||
            highCriticalRanges.some((range) => range === null || rangeAdmits(range, rootVersion))
          );
        });
      }

      if (isDirect) {
        direct.push(`${pkgName} ${versionRange}`);
      } else {
        const via = transitivePaths[0]?.split(/\s*[\u203a>]\s*/)[0] ?? 'unknown';
        upstream.push(`${pkgName} ${versionRange} (via ${via})`);
      }
    }

    if (direct.length === 0 && upstream.length === 0) return null;
    return { direct, upstream };
  } catch {
    return null;
  }
}

// =============================================================================
// Check Definitions
// =============================================================================

/** File extensions checked by Biome in staged-file mode. */
const LINT_EXTS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.jsonc',
]);

/** Child env override that disables color and Unicode box-drawing in parsed tool output. */
const PLAIN_CHILD_ENV: Record<string, string> = {
  FORCE_COLOR: '0',
  NO_COLOR: '1',
};

function stagedLintFiles(ctx: AppContext): string[] {
  return ctx.stagedFiles.filter((file) => LINT_EXTS.has(path.extname(file)));
}

/**
 * The framework keeps its tsconfigs in config/ and scaffolds keep them at the root.
 * Each program owns its ambient types and incremental build cache.
 */
function typecheckProject(ctx: AppContext, lane: 'scripts' | 'worker'): string[] | null {
  const file = `tsconfig.${lane}.json`;
  const project = [`config/${file}`, file].find((candidate) =>
    existsSync(path.join(ctx.rootDir, candidate)),
  );
  if (!project) return null;
  return [path.join(ctx.rootDir, 'node_modules', '.bin', 'tsc'), '--project', project, '--noEmit'];
}

/**
 * Demotes clean drift exits (exit 1, non-empty stdout, empty stderr) to a warning.
 * Missing scripts, runtime crashes, stderr output, or other exit codes fail hard.
 */
function demoteCleanDrift(result: ShellResult): CheckOutcome {
  if (result.exitCode === 0) return { status: 'pass' };
  if (result.exitCode === 1 && result.stdout.trim() !== '' && result.stderr === '') {
    const firstLine = result.stdout.trim().split(/\r?\n/)[0]?.trim() ?? '';
    return { status: 'warn', warning: firstLine };
  }
  return { status: 'fail' };
}

export const ALL_CHECKS: readonly Check[] = [
  // Fast checks first (local operations, no network)
  {
    name: 'TODOs/FIXMEs',
    flag: '--no-todos',
    canFix: false,
    getCommand: (ctx) => {
      if (!ctx.isGitRepo) return null; // no repo to grep — fresh scaffold before `git init`
      if (ctx.isHuskyHook && ctx.stagedFiles.length === 0) return null; // delete-only commit
      // -w is git's own whole-word test: macOS's regex library reads `\b` in an
      // extended regex as a literal `b`. Case-sensitive, so lowercase `todo` is ignored.
      const pattern = ['-nwE', '(TODO|FIXME)'];
      const excludes = [
        ':!CHANGELOG.md',
        ':!changelog/',
        ':!*.lock',
        ':!scripts/devcheck.ts',
        ':!tests/',
        ':!framework-skills/',
        ':!.claude/skills/',
        ':!.agents/skills/',
        ':!.codex/skills/',
        ':!.cursor/skills/',
        ':!.windsurf/skills/',
        ...todosIgnoreExcludes(ctx.config),
      ];
      if (ctx.isHuskyHook) {
        // Read the index even if the working copy has since been edited.
        const staged = ctx.stagedFiles.map((file) => `:(literal)${file}`);
        return ['git', 'grep', '--cached', ...pattern, '--', ...excludes, ...staged];
      }
      // Check tracked files plus unignored untracked files so new files fail before staging.
      return ['git', 'grep', '--untracked', ...pattern, '--', ...excludes];
    },
    // git grep: exit 0 = matches found (fail), exit 1 = no matches (pass), exit 2+ = error (fail).
    evaluate: (result) => ({ status: result.exitCode === 1 ? 'pass' : 'fail' }),
    tip: (c) =>
      `Resolve ${c.bold('TODO')} or ${c.bold('FIXME')} comments before committing; list paths that hold the words as data in ${c.bold('devcheck.config.json')} ${c.bold('todos.ignore')}.`,
  },
  {
    name: 'Tracked Secrets',
    flag: '--no-secrets',
    canFix: false,
    getCommand: (ctx) => {
      if (!ctx.isGitRepo) return null; // no repo — `git ls-files` would exit 128
      const sensitive = [
        '**/*.env*',
        '**/*.env*/**',
        '**/.npmrc',
        '**/.netrc',
        '**/credentials.json',
        '**/*.pem',
        '**/*.key',
        '**/secret*',
        '**/secret*/**',
        '**/.htpasswd',
      ];
      const sourceExtensions = ['ts', 'mts', 'cts', 'tsx', 'js', 'mjs', 'cjs', 'jsx', 'md', 'snap'];
      const envTemplates = ['.env.example', '.env.template', '.env.sample'];
      return [
        'git',
        'ls-files',
        '--cached',
        '--others',
        '--exclude-standard',
        ...sensitive.map((shape) => `:(glob,icase)${shape}`),
        ...sourceExtensions.map((ext) => `:(exclude,glob,icase)**/*.${ext}`),
        ...envTemplates.map((suffix) => `:(exclude,glob,icase)**/*${suffix}`),
        ':(exclude,literal).github/secret_scanning.yml',
      ];
    },
    evaluate: (result) => ({
      status: result.exitCode === 0 && result.stdout === '' ? 'pass' : 'fail',
    }),
    tip: (c) =>
      `Add sensitive files to ${c.bold('.gitignore')}, and run ${c.bold('git rm --cached <file>')} for any already tracked.`,
  },
  {
    name: 'MCP Definitions',
    flag: '--no-mcp-lint',
    canFix: false,
    getCommand: () => ['bun', 'run', 'scripts/lint-mcp.ts'],
    tip: (c) =>
      `Fix definition errors above — each diagnostic links to its rule in ${c.bold('framework-skills/api-linter/SKILL.md')}.`,
  },
  {
    name: 'Packaging',
    flag: '--no-packaging',
    canFix: false,
    // Skipped cleanly on HTTP-only projects carrying only package.json.
    getCommand: (ctx) => {
      const inputs = [
        'manifest.json',
        '.claude-plugin/plugin.json',
        '.codex-plugin/plugin.json',
        '.codex-plugin/mcp.json',
        'plugin.json',
        'mcp.json',
        '.mcpbignore',
        'README.md',
        'Dockerfile',
        'server.json',
        'skills',
      ];
      if (!inputs.some((input) => existsSync(path.join(ctx.rootDir, input)))) return null;
      return ['bun', 'run', 'scripts/lint-packaging.ts'];
    },
    tip: (c) =>
      `Each ${c.bold('✗')} line above names the file and the change that fixes it; ${c.bold('scripts/lint-packaging.ts')} documents every check.`,
  },
  {
    name: 'Framework Antipatterns',
    flag: '--no-framework-antipatterns',
    canFix: false,
    getCommand: (ctx) => {
      if (!ctx.isGitRepo) return null;
      return ['bun', 'run', 'scripts/check-framework-antipatterns.ts'];
    },
    tip: (c) =>
      `Remove the flagged SDK-coupling shortcut. See ${c.bold('scripts/check-framework-antipatterns.ts')} for rule rationale.`,
  },
  {
    name: 'Dependency Specifiers',
    flag: '--no-dep-specifiers',
    canFix: false,
    getCommand: () => ['bun', 'run', 'scripts/check-dependency-specifiers.ts'],
    tip: (c) =>
      `Pin the flagged dep to a concrete range; after ${c.bold('bun update --latest')} run a plain ${c.bold('bun install')} to reconcile ${c.bold('bun.lock')}.`,
  },
  {
    name: 'Open-Indexed Interfaces',
    flag: '--no-open-index',
    canFix: false,
    // Framework-only AST check; existence guard skips it in consumer projects.
    getCommand: (ctx) => {
      if (!existsSync(path.join(ctx.rootDir, 'scripts/audit-open-index-signatures.ts'))) {
        return null;
      }
      return ['bun', 'run', 'scripts/audit-open-index-signatures.ts'];
    },
    tip: (c) =>
      `Add ${c.bold('// allow open-indexed-named: <rationale>')} above the index signature, or use explicit fields. See ${c.bold('scripts/audit-open-index-signatures.ts')}.`,
  },
  {
    name: 'Docs Sync',
    flag: '--no-docs-sync',
    canFix: false,
    getCommand: () => ['bun', 'run', 'scripts/check-docs-sync.ts'],
    tip: (c) =>
      `Edit both files together, or run ${c.bold('cp CLAUDE.md AGENTS.md')} (or reverse) to resync.`,
  },
  {
    name: 'Skills Sync',
    flag: '--no-skills-sync',
    canFix: false,
    getCommand: (ctx) => {
      const hasSkills = existsSync(path.join(ctx.rootDir, 'framework-skills'));
      const hasLegacySkills = existsSync(path.join(ctx.rootDir, 'skills'));
      const hasMirrors =
        existsSync(path.join(ctx.rootDir, '.agents/skills')) ||
        existsSync(path.join(ctx.rootDir, '.claude/skills'));
      if (!hasLegacySkills && (!hasSkills || !hasMirrors)) return null;
      return ['bun', 'run', 'scripts/check-skills-sync.ts'];
    },
    evaluate: demoteCleanDrift,
    tip: (c) =>
      `Propagate ${c.bold('framework-skills/')} to ${c.bold('.agents/skills/')} and ${c.bold('.claude/skills/')}, or add entries to ${c.bold('devcheck.config.json')} ${c.bold('skillsSync.ignore')}.`,
  },
  {
    name: 'Skill Versions',
    flag: '--no-skill-versions',
    canFix: false,
    getCommand: (ctx) => {
      if (!existsSync(path.join(ctx.rootDir, 'framework-skills'))) return null;
      return ['bun', 'run', 'scripts/check-skill-versions.ts'];
    },
    evaluate: demoteCleanDrift,
    tip: (c) =>
      `Bump ${c.bold('metadata.version')} once per release in the changed ${c.bold('SKILL.md')}, or add it to ${c.bold('devcheck.config.json')} ${c.bold('skillVersions.ignore')}.`,
  },
  {
    name: 'Changelog Sync',
    flag: '--no-changelog-sync',
    canFix: false,
    getCommand: (ctx) => {
      if (!existsSync(path.join(ctx.rootDir, 'changelog'))) return null;
      return ['bun', 'run', 'scripts/build-changelog.ts', '--check'];
    },
    tip: (c) =>
      `Edit the per-version file in ${c.bold('changelog/')} and run ${c.bold('bun run changelog:build')} to regenerate ${c.bold('CHANGELOG.md')}.`,
  },
  {
    name: 'Biome',
    flag: '--no-lint',
    canFix: true,
    getCommand: (ctx, mode) => {
      const command = [path.join(ctx.rootDir, 'node_modules', '.bin', 'biome'), 'check'];
      if (mode === 'fix') {
        command.push('--write');
      }
      if (ctx.isHuskyHook) {
        if (ctx.stagedFiles.length === 0) return null; // delete-only commit
        const relevant = stagedLintFiles(ctx);
        if (relevant.length === 0) return null;
        command.push('--no-errors-on-unmatched', ...relevant.map((file) => `./${file}`));
      }
      return command;
    },
    tip: (c) => `Run without ${c.bold('--no-fix')} to automatically fix issues.`,
  },
  {
    name: 'TypeScript',
    flag: '--no-types',
    canFix: false,
    getCommand: (ctx) => [path.join(ctx.rootDir, 'node_modules', '.bin', 'tsc'), '--noEmit'],
    tip: () => 'Check TypeScript errors in your IDE or the console output.',
  },
  {
    name: 'TypeScript (Scripts)',
    flag: '--no-types-scripts',
    canFix: false,
    getCommand: (ctx) => typecheckProject(ctx, 'scripts'),
    tip: (c) =>
      `Fix TypeScript errors under ${c.bold('scripts/')} — re-run with ${c.bold('bun run devcheck --only scripts')}.`,
  },
  {
    name: 'TypeScript (Worker)',
    flag: '--no-types-worker',
    canFix: false,
    getCommand: (ctx) => {
      if (!existsSync(path.join(ctx.rootDir, 'dist'))) return null;
      return typecheckProject(ctx, 'worker');
    },
    tip: (c) =>
      `Build first (${c.bold('bun run build')}), then ${c.bold('bun run typecheck:worker')}.`,
  },
  {
    name: 'Tests',
    flag: '--test',
    canFix: false,
    requiresFlag: true,
    getCommand: (ctx) => [path.join(ctx.rootDir, 'node_modules', '.bin', 'vitest'), 'run'],
    tip: () => 'Fix failing tests before committing.',
  },
  {
    name: 'Unused Dependencies',
    flag: '--no-depcheck',
    canFix: false,
    slowCheck: true,
    getCommand: (ctx) => {
      const cmd = [path.join(ctx.rootDir, 'node_modules', '.bin', 'depcheck')];
      const ignores = ctx.config.depcheck?.ignores ?? ['@types/*'];
      if (ignores.length > 0) cmd.push(`--ignores=${ignores.join(',')}`);
      const patterns = ctx.config.depcheck?.ignorePatterns ?? [];
      if (patterns.length > 0) cmd.push(`--ignore-patterns=${patterns.join(',')}`);
      return cmd;
    },
    // Bun's node-shim emits cosmetic registry URL errors for `cloudflare:*` virtual specifiers.
    normalizeOutput: (result) => {
      if (!result.stderr) return result;
      return {
        ...result,
        stderr: result.stderr
          .replace(
            /error: Registry URL must be http:\/\/ or https:\/\/\nReceived: "cloudflare:[^"]*"\n?/g,
            '',
          )
          .trim(),
      };
    },
    tip: (c) =>
      `Remove unused packages with ${c.bold('bun remove <pkg>')} or add to ${c.bold('devcheck.config.json')} ignores.`,
  },
  // Slow checks last (network-bound operations)
  {
    name: 'Security Audit',
    flag: '--no-audit',
    canFix: false,
    slowCheck: true,
    env: PLAIN_CHILD_ENV,
    getCommand: () => ['bun', 'audit'],
    evaluate: (result, ctx) => {
      if (result.exitCode === 0) return { status: 'pass' };

      const output = [result.stdout, result.stderr].filter(Boolean).join('\n');

      // Warn rather than silently passing when the output does not look like an audit report.
      if (!/vulnerabilit|severity|advisori/i.test(output)) {
        return {
          status: 'warn',
          warning: `Audit command failed (exit ${result.exitCode}) — could not reach registry. Output: ${output.slice(0, 200).trim() || '(empty)'}`,
        };
      }

      // Pass when only low/moderate advisories are present.
      if (!HIGH_OR_CRITICAL_RE.test(output)) return { status: 'pass' };

      const classified = classifyAuditVulns(output, {
        declaredDeps: ctx.declaredDeps,
        readInstalledVersion: (pkgKey) => readInstalledRootVersion(ctx.rootDir, pkgKey),
      });

      // Conservative fallback when high/critical output could not be attributed.
      if (!classified || classified.direct.length > 0) return { status: 'fail' };

      if (classified.upstream.length > 0) {
        const n = classified.upstream.length;
        return {
          status: 'warn',
          warning: [
            `${n} transitive package${n === 1 ? '' : 's'} with high/critical advisories:`,
            ...classified.upstream.map((v) => `  - ${v}`),
          ].join('\n'),
        };
      }

      return { status: 'pass' };
    },
    tip: (c) =>
      `Direct dependency vulnerabilities found. Run ${c.bold('bun audit fix')} or ${c.bold('bun update <pkg>')} to resolve.`,
  },
  {
    name: 'Dependencies (Outdated)',
    flag: '--no-deps',
    canFix: false,
    slowCheck: true,
    env: PLAIN_CHILD_ENV,
    getCommand: () => ['bun', 'outdated'],
    evaluate: (result, ctx) => {
      if (result.exitCode === 0 && result.stdout.trim() === '') return { status: 'pass' };

      const output = result.stdout.trim();
      // Non-zero exit without tabular output signals a network/lockfile error — fail hard.
      if (result.exitCode !== 0 && !output.includes('|')) return { status: 'fail' };

      const allowlist = new Set(ctx.config.outdated?.allowlist ?? []);
      const unexpected = parseOutdatedRows(output, ctx.declaredDeps).filter((row) => {
        const ambiguous = row.candidates.length > 1 && row.declaredKey === null;
        if (!ambiguous && allowlist.has(row.declaredKey ?? row.target)) return false;

        // Peer ranges declare the minimum supported version; devDependencies gate currency.
        if (row.group === 'peer') return false;

        // Update === Current means nothing is adoptable in range (range cap or minimumReleaseAge).
        return !(row.current !== '' && row.update === row.current);
      });

      return { status: unexpected.length === 0 ? 'pass' : 'fail' };
    },
    transformOutput: (result, ctx) => renderOutdatedTable(result.stdout, ctx.declaredDeps),
    tip: (c) =>
      `Run ${c.bold('bun update')} to upgrade; the ${c.bold('maintenance')} skill then investigates changelogs and adopts upstream changes. Configure allowlist in ${c.bold('devcheck.config.json')}.`,
  },
];

// =============================================================================
// Outcome Evaluation & UI Formatting
// =============================================================================

/** Normalizes a check outcome and raw exit code into a canonical exit code and status. */
export function evaluateOutcome(outcome: CheckOutcome, rawExitCode: number): EvaluatedOutcome {
  if (outcome.status === 'fail') {
    return {
      exitCode: rawExitCode === 0 ? 1 : rawExitCode,
      status: 'fail',
      ...(outcome.warning !== undefined ? { warning: outcome.warning } : {}),
    };
  }
  if (outcome.status === 'warn') {
    return {
      exitCode: 0,
      status: 'warn',
      ...(outcome.warning !== undefined ? { warning: outcome.warning } : {}),
    };
  }
  return { exitCode: 0, status: 'pass' };
}

/**
 * Formats the running-log line for a finished step. Uses the explicit `status`
 * shared with `printSummary`, so both surfaces always agree on pass/warn/fail
 * (even if a failed outcome also carries a warning string).
 */
export function formatCheckResult(
  result: Pick<CommandResult, 'checkName' | 'duration' | 'exitCode' | 'status' | 'warning'>,
  colors: Colors = defaultColors(),
): string {
  const { checkName, duration, exitCode, status, warning } = result;
  if (status === 'warn') {
    const header = `${colors.bold(colors.yellow('⚠️'))} ${colors.yellow(checkName)} ${colors.yellow(`finished with a warning in ${duration}ms.`)}`;
    return warning ? `${header}\n${colors.yellow(warning.replace(/^/gm, '   | '))}` : header;
  }
  if (status === 'pass') {
    return `${colors.bold(colors.green('✅'))} ${colors.yellow(checkName)} ${colors.green(`finished successfully in ${duration}ms.`)}`;
  }
  return `${colors.bold(colors.red('❌'))} ${colors.yellow(checkName)} ${colors.red(`failed (Code ${exitCode}) in ${duration}ms.`)}`;
}

const UI = {
  log: console.log,

  formatCheckStart(check: Check, command: string[], mode: UIMode, c: Colors): string {
    let commandStr = command.join(' ');
    if (commandStr.length > 150) {
      commandStr = `${commandStr.substring(0, 147)}... (truncated)`;
    }
    return [
      `${c.bold(c.blue('🔷'))} ${mode} ${c.yellow(check.name)}${c.blue('...')} `,
      c.dim(`   $ ${commandStr}`),
    ].join('\n');
  },

  formatSkipped(check: Check, reason: string, c: Colors): string {
    return `${c.bold(c.yellow(`🔶 Skipping ${check.name}...`))}${c.dim(` (${reason})`)}`;
  },

  flushCheckLog(result: CommandResult) {
    for (const line of result.logLines) {
      UI.log(line);
    }
  },

  printHeader(ctx: AppContext, c: Colors) {
    let modeMessage: string;
    if (ctx.isHuskyHook) {
      const fileCount = ctx.stagedFiles.length;
      const mode = ctx.noFix ? 'Read-only' : 'Auto-fixing';
      const scope =
        fileCount === 0
          ? 'deletions only'
          : `${fileCount} file${fileCount === 1 ? '' : 's'} staged`;
      modeMessage = c.magenta(`(Husky Hook: ${mode} - ${scope})`);
    } else {
      const fixMode = ctx.noFix ? 'Read-only' : 'Auto-fixing';
      const speedMode = ctx.fastMode ? ' - Fast mode' : '';
      modeMessage = ctx.noFix
        ? c.dim(`(${fixMode} mode${speedMode})`)
        : c.magenta(`(${fixMode} mode${speedMode})`);
    }

    UI.log(`${c.bold('🚀 DevCheck: Kicking off comprehensive checks...')} ${modeMessage}\n`);
  },

  printSummary(results: CommandResult[], ctx: AppContext, c: Colors): boolean {
    UI.log(`\n${c.bold('📊 Checkup Summary:')}`);
    UI.log('------------------------------------------------');

    let overallSuccess = true;
    const failedChecks: Check[] = [];

    for (const result of results) {
      let badge: string;
      switch (result.status) {
        case 'skip':
          badge = c.yellow('⚪ SKIPPED');
          break;
        case 'warn':
          badge = c.yellow('⚠️  WARNING');
          break;
        case 'pass':
          badge = c.green('✅ PASSED');
          break;
        case 'fail': {
          badge = c.red('❌ FAILED');
          overallSuccess = false;
          const foundCheck = ALL_CHECKS.find((check) => check.name === result.checkName);
          if (foundCheck) failedChecks.push(foundCheck);
          break;
        }
      }

      const durationStr = result.status === 'skip' ? '' : c.dim(`(${result.duration}ms)`);
      UI.log(`${c.bold(result.checkName.padEnd(25))} ${badge} ${durationStr}`);

      if (result.status === 'warn' && result.warning) {
        UI.log(c.yellow(result.warning.replace(/^/gm, '   | ')));
        UI.log('');
      }

      if (result.status !== 'skip' && (result.stdout || result.stderr)) {
        if (result.stdout) UI.log(c.dim(result.stdout.replace(/^/gm, '   | ')));
        if (result.stderr) {
          UI.log(
            result.status === 'fail'
              ? c.red(result.stderr.replace(/^/gm, '   | '))
              : c.dim(result.stderr.replace(/^/gm, '   | ')),
          );
        }
        UI.log('');
      }
    }

    UI.log('\n------------------------------------------------');

    if (!overallSuccess) {
      if (ctx.noFix || failedChecks.some((check) => !check.canFix)) {
        UI.log(`\n${c.bold(c.cyan('💡 Tips & Actions:'))}`);
        for (const check of failedChecks) {
          if (check.tip) {
            UI.log(`   - ${c.bold(check.name)}: ${c.dim(check.tip(c))}`);
          }
        }
      }
      if (!ctx.noFix) {
        UI.log(
          `\n${c.yellow('⚠️ Note: Some issues may have been fixed automatically, but others require manual intervention.')}`,
        );
      }
    }

    return overallSuccess;
  },

  printFooter(success: boolean, totalDuration: number, c: Colors) {
    const timeStr = c.dim(`(total: ${totalDuration}ms)`);
    if (success) {
      UI.log(`\n${c.bold(c.green('🎉 All checks passed! Ship it!'))} ${timeStr}`);
    } else {
      UI.log(`\n${c.bold(c.red('🛑 Found issues. Please review the output above.'))} ${timeStr}`);
    }
  },

  printError(error: unknown, c: Colors) {
    console.error(`${c.red('\nAn unexpected error occurred in the check script:')}`, error);
  },
};

// =============================================================================
// CLI Parsing & Runner
// =============================================================================

function printHelp(c: Colors, log: (line: string) => void = UI.log): void {
  log(`${c.bold('Usage:')} bun run devcheck [options]\n`);
  log(`${c.bold('Options:')}`);
  log(`  ${c.yellow('--no-fix')}        Run in read-only mode (no auto-fixing)`);
  log(`  ${c.yellow('--fast')}          Skip audit, outdated and unused dependency checks`);
  log(`  ${c.yellow('--husky-hook')}    Run in pre-commit hook mode (analyze staged files only)`);
  log(
    `  ${c.yellow('--only <name>')}   Run only the checks the name matches (case-insensitive partial match), optional checks included`,
  );
  log(`  ${c.yellow('--help')}          Show this help message\n`);

  const optOutChecks = ALL_CHECKS.filter((ch) => !ch.requiresFlag);
  const optInChecks = ALL_CHECKS.filter((ch) => ch.requiresFlag);

  log(`${c.bold('Skip individual checks:')}`);
  for (const check of optOutChecks) {
    const slow = check.slowCheck ? c.dim(' (slow)') : '';
    log(`  ${c.yellow(check.flag.padEnd(18))} Skip ${check.name}${slow}`);
  }

  if (optInChecks.length > 0) {
    log(`\n${c.bold('Enable optional checks (off by default):')}`);
    for (const check of optInChecks) {
      log(`  ${c.yellow(check.flag.padEnd(18))} Run ${check.name}`);
    }
  }
  log('');
}

/** Whether `--only <name>` selects `check`: a case-insensitive substring of its name. */
function matchesOnly(check: Check, only: string): boolean {
  return check.name.toLowerCase().includes(only.toLowerCase());
}

/** Prints a usage error to stderr, followed by `detail` (usage by default), and exits 1. */
function exitWithUsageError(
  message: string,
  c: Colors,
  detail: () => void = () => printHelp(c, console.error),
): never {
  console.error(c.red(`Error: ${message}\n`));
  detail();
  process.exit(1);
}

/** A check's flag as a `parseArgs` option name: `--no-lint` -> `no-lint`. */
const optionName = (check: Check): string => check.flag.slice('--'.length);

type CliOptions = Pick<AppContext, 'fastMode' | 'flags' | 'isHuskyHook' | 'noFix' | 'onlyCheck'>;

/**
 * Parses and validates CLI options before any config is loaded or check runs.
 * `--help` prints usage and exits 0 even if `devcheck.config.json` is malformed.
 */
function readCliOptions(args: string[], c: Colors): CliOptions {
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        'no-fix': { type: 'boolean' },
        fast: { type: 'boolean' },
        'husky-hook': { type: 'boolean' },
        help: { type: 'boolean' },
        only: { type: 'string' },
        ...Object.fromEntries(
          ALL_CHECKS.map((check) => [optionName(check), { type: 'boolean' } as const]),
        ),
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!code?.startsWith('ERR_PARSE_ARGS_')) throw error;
    exitWithUsageError((error as Error).message, c);
  }

  if (values.help) {
    printHelp(c);
    process.exit(0);
  }

  const only = typeof values.only === 'string' ? values.only : null;
  if (only !== null && only.trim() === '') {
    exitWithUsageError('--only needs a check name.', c);
  }
  if (only !== null && !ALL_CHECKS.some((check) => matchesOnly(check, only))) {
    exitWithUsageError(`--only "${only}" matches no check.`, c, () => {
      console.error('Available checks:');
      for (const check of ALL_CHECKS) console.error(`  - ${check.name}`);
    });
  }

  return {
    flags: new Set(
      ALL_CHECKS.filter((check) => values[optionName(check)] === true).map((check) => check.flag),
    ),
    noFix: values['no-fix'] === true,
    isHuskyHook:
      values['husky-hook'] === true || process.env.HUSKY === '1' || !!process.env.GIT_PARAMS,
    fastMode: values.fast === true,
    onlyCheck: only,
  };
}

/** Restage only Biome's own edits. Never fold unstaged work into the index. */
async function fixStagedFiles(
  command: string[],
  ctx: AppContext,
  env?: Record<string, string>,
): Promise<ShellResult> {
  const options = { cwd: ctx.rootDir };
  const diff = [
    'git',
    '--literal-pathspecs',
    'diff',
    '--name-only',
    '-z',
    '--',
    ...stagedLintFiles(ctx),
  ];
  const before = await Shell.exec(diff, options);
  if (before.exitCode !== 0) return before;
  if (before.stdout) {
    throw new Error('Staged files also have unstaged edits. Use --no-fix to keep them separate.');
  }
  const result = await Shell.exec(command, { cwd: ctx.rootDir, ...(env ? { env } : {}) });
  if (result.exitCode !== 0) return result;
  const after = await Shell.exec(diff, options);
  if (after.exitCode !== 0) return after;
  if (!after.stdout) return result;

  const changed = after.stdout.split('\0').filter(Boolean);
  const added = await Shell.exec(['git', '--literal-pathspecs', 'add', '--', ...changed], options);
  return added.exitCode === 0 ? result : added;
}

async function runCheck(check: Check, ctx: AppContext, c: Colors): Promise<CommandResult> {
  const log: string[] = [];
  const skip = (reason: string): CommandResult => {
    log.push(UI.formatSkipped(check, reason, c));
    return {
      checkName: check.name,
      duration: 0,
      exitCode: 0,
      logLines: log,
      status: 'skip',
      stderr: '',
      stdout: '',
    };
  };

  if (ctx.onlyCheck !== null && !matchesOnly(check, ctx.onlyCheck)) {
    return skip(`--only ${ctx.onlyCheck}`);
  }

  if (check.requiresFlag) {
    if (!ctx.flags.has(check.flag) && ctx.onlyCheck === null) {
      return skip(`Pass ${check.flag} to enable`);
    }
  } else if (ctx.flags.has(check.flag)) {
    return skip(`Flag ${check.flag} provided`);
  }

  if (ctx.fastMode && check.slowCheck) {
    return skip('Skipped in fast mode');
  }

  const useFixCommand = !ctx.noFix && check.canFix;
  const runMode: RunMode = useFixCommand ? 'fix' : 'check';
  const uiMode: UIMode = useFixCommand ? 'Fixing' : 'Checking';

  const command = check.getCommand(ctx, runMode);
  if (!command || command.length === 0) {
    return skip('No relevant files to check');
  }

  log.push(UI.formatCheckStart(check, command, uiMode, c));

  const startTime = performance.now();
  const rawResult =
    useFixCommand && ctx.isHuskyHook
      ? await fixStagedFiles(command, ctx, check.env)
      : await Shell.exec(command, { cwd: ctx.rootDir, ...(check.env ? { env: check.env } : {}) });
  const duration = Math.round(performance.now() - startTime);

  const normalized = check.normalizeOutput ? check.normalizeOutput(rawResult) : rawResult;
  const rawOutcome: CheckOutcome = check.evaluate
    ? check.evaluate(normalized, ctx, runMode)
    : { status: normalized.exitCode === 0 ? 'pass' : 'fail' };
  const evaluated = evaluateOutcome(rawOutcome, normalized.exitCode);

  const stdout = check.transformOutput ? check.transformOutput(normalized, ctx) : normalized.stdout;
  const finalResult: CommandResult = {
    checkName: check.name,
    duration,
    exitCode: evaluated.exitCode,
    logLines: log,
    status: evaluated.status,
    stderr: normalized.stderr,
    stdout,
    ...(evaluated.warning !== undefined ? { warning: evaluated.warning } : {}),
  };

  log.push(formatCheckResult(finalResult, c));
  return finalResult;
}

async function main(rootDir: string = DEFAULT_ROOT_DIR): Promise<void> {
  const c = defaultColors();
  installSignalHandlers();

  // Validate CLI arguments first so `--help` and usage errors work even on broken config.
  const cli = readCliOptions(process.argv.slice(2), c);
  const config = loadDevcheckConfig(rootDir);
  const declaredDeps = loadDeclaredDependencies(rootDir);

  let stagedFiles: string[] = [];
  if (cli.isHuskyHook) {
    const hasChanges = await Shell.hasStagedChanges(rootDir);
    if (!hasChanges) {
      UI.log(c.green('\nNo files staged. Skipping pre-commit checks.'));
      process.exit(0);
    }
    stagedFiles = await Shell.getStagedFiles(rootDir);
  }

  const appContext: AppContext = {
    ...cli,
    config,
    declaredDeps,
    isGitRepo: existsSync(path.join(rootDir, '.git')),
    rootDir,
    stagedFiles,
  };

  UI.printHeader(appContext, c);

  // Run auto-fixing checks to completion before read-only checks inspect the tree.
  const totalStart = performance.now();
  const fixes = new Map<Check, Promise<CommandResult>>();
  if (!appContext.noFix) {
    for (const check of ALL_CHECKS) {
      if (check.canFix) fixes.set(check, runCheck(check, appContext, c));
    }
    await Promise.allSettled(fixes.values());
  }
  const checkPromises = ALL_CHECKS.map(
    (check) => fixes.get(check) ?? runCheck(check, appContext, c),
  );
  const settledResults = await Promise.allSettled(checkPromises);
  const totalDuration = Math.round(performance.now() - totalStart);

  const results: CommandResult[] = settledResults.map((res, index) => {
    if (res.status === 'fulfilled') return res.value;
    const checkName = ALL_CHECKS[index]?.name ?? 'Unknown';
    return {
      checkName,
      duration: 0,
      exitCode: 1,
      logLines: [`${c.bold(c.red('❌'))} ${c.yellow(checkName)} ${c.red('runner crashed')}`],
      status: 'fail',
      stderr: `Check runner failed: ${String(res.reason)}`,
      stdout: '',
    };
  });

  for (const result of results) {
    UI.flushCheckLog(result);
  }

  const overallSuccess = UI.printSummary(results, appContext, c);
  UI.printFooter(overallSuccess, totalDuration, c);
  process.exit(overallSuccess ? 0 : 1);
}

/** Symlink-safe check for direct CLI execution (handles macOS `/tmp` and `/var/folders`). */
function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(entry) === fileURLToPath(import.meta.url);
  }
}

if (isDirectRun()) {
  main().catch((error) => {
    UI.printError(error, defaultColors());
    process.exit(1);
  });
}
