#!/usr/bin/env node
/**
 * @fileoverview Verifies that `framework-skills/` (canonical) has been propagated to the
 * local mirrors `.agents/skills/` and `.claude/skills/`. The maintenance skill
 * updates `framework-skills/` for downstream servers; the mirrors are what local agent
 * toolchains actually read, and silent drift means agents run on stale guidance.
 *
 * Propagation is one-way (`framework-skills/` → mirrors), so missing or content-drifted
 * files are reported. A skill that exists *only* in a mirror is left alone when
 * it's externally sourced (globally installed, other tools), but flagged as
 * stale when its `SKILL.md` carries `metadata.audience: external` — a framework
 * skill removed from `framework-skills/` upstream that the mirror never had pruned.
 *
 * Behavior:
 *   • In sync                          → pass
 *   • Mirrors missing entirely         → skip (no mirrors to sync)
 *   • Drift (missing or changed files) → exit 1 with details (devcheck demotes to warning)
 *   • Stale framework skill in mirror  → exit 1 (mirror-only dir with audience: external)
 *   • Unmigrated pre-0.13 `skills/`    → exit 1 with the `git mv` step
 *   • Leftover pre-0.13 `skills/`      → exit 1 with the removal step (both trees present)
 *
 * Ignore specific skills or files via `devcheck.config.json`:
 *
 *   {
 *     "skillsSync": {
 *       "ignore": ["some-skill", "other-skill/SKILL.md"]
 *     }
 *   }
 *
 * Patterns match relative paths under `framework-skills/`. A bare name like `add-tool`
 * ignores the whole directory; `add-tool/SKILL.md` ignores a single file.
 * `.DS_Store` and other OS cruft are ignored by default.
 *
 * Runs as a devcheck step and standalone: `bun run scripts/check-skills-sync.ts`.
 *
 * @module scripts/check-skills-sync
 */

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = resolve('.');
const SKILLS_DIR = resolve(ROOT, 'framework-skills');
/**
 * Where the tree lived before 0.13. Claude Code and Codex auto-load a plugin's
 * root `skills/`, so a server shipping a plugin manifest handed its development
 * skills to every installing agent — hence the move.
 */
const LEGACY_SKILLS_DIR = resolve(ROOT, 'skills');
const MIRRORS: { label: string; path: string }[] = [
  { label: '.agents/skills', path: resolve(ROOT, '.agents/skills') },
  { label: '.claude/skills', path: resolve(ROOT, '.claude/skills') },
];

interface DevcheckConfig {
  skillsSync?: { ignore?: string[] };
}

/** OS/editor noise we never want to flag as drift, matched at any depth by basename. */
const DEFAULT_IGNORES = new Set(['.DS_Store', 'Thumbs.db']);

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

function loadIgnorePatterns(): string[] {
  try {
    const cfg = JSON.parse(
      readFileSync(resolve(ROOT, 'devcheck.config.json'), 'utf-8'),
    ) as DevcheckConfig;
    return (cfg.skillsSync?.ignore ?? [])
      .map((p) => p.replace(/\/+$/, ''))
      .filter((p) => p.length > 0);
  } catch {
    return [];
  }
}

function isIgnored(relPath: string, userPatterns: string[]): boolean {
  const basename = relPath.split('/').pop() ?? relPath;
  if (DEFAULT_IGNORES.has(basename)) return true;
  return userPatterns.some((p) => p === relPath || relPath.startsWith(`${p}/`));
}

function walkFiles(root: string): string[] {
  const files: string[] = [];
  const visitedDirs = new Set<string>([safeRealpath(root)]);

  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = resolve(dir, entry.name);
      let lst: ReturnType<typeof lstatSync>;
      try {
        lst = lstatSync(full);
      } catch {
        continue;
      }

      if (lst.isDirectory()) {
        const canonical = safeRealpath(full);
        if (!visitedDirs.has(canonical)) {
          visitedDirs.add(canonical);
          try {
            walk(full);
          } finally {
            visitedDirs.delete(canonical);
          }
        }
      } else if (lst.isFile()) {
        files.push(relative(root, full).split(sep).join('/'));
      } else if (lst.isSymbolicLink()) {
        try {
          const target = statSync(full);
          if (target.isDirectory()) {
            const canonical = safeRealpath(full);
            if (!visitedDirs.has(canonical)) {
              visitedDirs.add(canonical);
              try {
                walk(full);
              } finally {
                visitedDirs.delete(canonical);
              }
            }
          } else {
            files.push(relative(root, full).split(sep).join('/'));
          }
        } catch {
          // Broken symlink — still report its path so mirrors can flag it rather than crashing.
          files.push(relative(root, full).split(sep).join('/'));
        }
      }
    }
  };
  walk(root);
  return files;
}

/** Top-level skill directory names under a path (empty when the path is absent). */
function skillDirNames(root: string): string[] {
  if (!existsSync(root)) return [];
  const names: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = resolve(root, entry.name);
    try {
      const lst = lstatSync(full);
      if (lst.isDirectory()) {
        names.push(entry.name);
      } else if (lst.isSymbolicLink() && statSync(full).isDirectory()) {
        names.push(entry.name);
      }
    } catch {
      // Broken symlink or unreadable entry — skip
    }
  }
  return names;
}

/**
 * True when a skill is framework-managed — its SKILL.md frontmatter carries
 * `audience: external` (bare or quoted, with optional trailing comment). The
 * body is never read: a published skill may quote that line in prose without
 * becoming a framework skill.
 */
function isFrameworkManaged(skillMdPath: string): boolean {
  try {
    if (!statSync(skillMdPath).isFile()) return false;
  } catch {
    return false;
  }
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(
    readFileSync(skillMdPath, 'utf-8'),
  )?.[1];
  return (
    frontmatter !== undefined &&
    /^\s*audience:[ \t]*(?:external|"external"|'external')[ \t]*(?:#.*)?$/m.test(frontmatter)
  );
}

/** Skill directories under `root` whose `SKILL.md` carries `audience: external`. */
function frameworkManagedDirs(root: string): string[] {
  return skillDirNames(root).filter((name) => isFrameworkManaged(resolve(root, name, 'SKILL.md')));
}

function main(): void {
  if (!existsSync(SKILLS_DIR)) {
    const unmigrated = frameworkManagedDirs(LEGACY_SKILLS_DIR).length > 0;
    if (unmigrated) {
      console.log(
        [
          'skills/ still holds framework-managed skills and framework-skills/ is absent.',
          'The framework moved its skill tree in 0.13.0: plugin hosts auto-load a root skills/,',
          'which surfaced these development skills to every agent that installed the server.',
          '',
          'Fix: git mv skills framework-skills',
          '     then update the path in CLAUDE.md/AGENTS.md, .mcpbignore (/framework-skills/),',
          '     and .github/CONTRIBUTING.md, and regenerate docs/tree.md.',
        ].join('\n'),
      );
      process.exit(1);
    }
    console.log('Skipped: no framework-skills/ directory.');
    process.exit(0);
  }

  // Both trees present. `init` run in place never overwrites an existing file, so an
  // upgrade creates `framework-skills/` and leaves the old copies where a plugin host
  // still auto-loads them. Only a name carried by both trees is a leftover — a `skills/`
  // name of its own is the reserved server-published kind.
  const canonicalDirs = new Set(skillDirNames(SKILLS_DIR));
  const leftover = frameworkManagedDirs(LEGACY_SKILLS_DIR).filter((name) =>
    canonicalDirs.has(name),
  );
  if (leftover.length > 0) {
    console.log(
      [
        `skills/ still holds ${leftover.length} framework skill(s) that framework-skills/ also carries.`,
        'Plugin hosts auto-load a root skills/, so those development skills still reach every',
        'agent that installs the server.',
        '',
        `Fix: rm -rf ${leftover.map((name) => `skills/${name}`).join(' ')}`,
        '     Keep skills/ for skills the server publishes to the agents that use it.',
      ].join('\n'),
    );
    process.exit(1);
  }

  const presentMirrors = MIRRORS.filter((m) => existsSync(m.path));
  if (presentMirrors.length === 0) {
    console.log('Skipped: no skill mirrors (.agents/skills, .claude/skills) present.');
    process.exit(0);
  }

  const ignore = loadIgnorePatterns();
  const canonical = walkFiles(SKILLS_DIR).filter((f) => !isIgnored(f, ignore));
  const canonicalSet = new Set(canonical);

  const missing: Record<string, string[]> = {};
  const drifted: Record<string, string[]> = {};

  for (const mirror of presentMirrors) {
    const missingHere: string[] = [];
    const driftedHere: string[] = [];
    for (const file of canonical) {
      const mirrorFile = resolve(mirror.path, file);
      let mirrorStat: ReturnType<typeof lstatSync> | null = null;
      try {
        mirrorStat = lstatSync(mirrorFile);
      } catch {
        // missing or non-directory ancestor
      }
      if (!mirrorStat) {
        missingHere.push(file);
        continue;
      }

      if (mirrorStat.isSymbolicLink()) {
        try {
          if (!statSync(mirrorFile).isFile()) {
            driftedHere.push(file);
            continue;
          }
        } catch {
          // Broken symlink where canonical has a file
          driftedHere.push(file);
          continue;
        }
      } else if (!mirrorStat.isFile()) {
        // Directory or other non-regular entry where canonical has a file
        driftedHere.push(file);
        continue;
      }

      const canonicalFile = resolve(SKILLS_DIR, file);
      let a: Buffer;
      try {
        if (!statSync(canonicalFile).isFile()) {
          driftedHere.push(file);
          continue;
        }
        a = readFileSync(canonicalFile);
      } catch {
        // Broken symlink or unreadable entry in canonical framework-skills/
        driftedHere.push(file);
        continue;
      }
      const b = readFileSync(mirrorFile);
      if (!a.equals(b)) driftedHere.push(file);
    }

    if (missingHere.length) missing[mirror.label] = missingHere.sort();
    if (driftedHere.length) drifted[mirror.label] = driftedHere.sort();
  }

  // Stale framework skills and stale sub-files inside mirrored canonical skills:
  // a mirror-only skill dir is fine when externally sourced, but stale when it carries
  // `audience: external`; inside a mirrored canonical skill dir, any non-ignored file
  // absent from canonical framework-skills/<skill>/ is stale.
  const stale: Record<string, string[]> = {};
  for (const mirror of presentMirrors) {
    const staleHere: string[] = [];
    for (const name of skillDirNames(mirror.path)) {
      if (isIgnored(name, ignore)) continue;
      if (!canonicalDirs.has(name)) {
        if (isFrameworkManaged(resolve(mirror.path, name, 'SKILL.md'))) {
          staleHere.push(name);
        }
        continue;
      }
      const skillMirrorDir = resolve(mirror.path, name);
      for (const subFile of walkFiles(skillMirrorDir)) {
        const relPath = `${name}/${subFile}`;
        if (isIgnored(relPath, ignore)) continue;
        if (!canonicalSet.has(relPath)) {
          staleHere.push(relPath);
        }
      }
    }
    if (staleHere.length) stale[mirror.label] = staleHere.sort();
  }

  const totals = {
    missing: Object.values(missing).reduce((n, arr) => n + arr.length, 0),
    drifted: Object.values(drifted).reduce((n, arr) => n + arr.length, 0),
    stale: Object.values(stale).reduce((n, arr) => n + arr.length, 0),
  };
  const driftCount = totals.missing + totals.drifted + totals.stale;

  if (driftCount === 0) {
    console.log(
      `framework-skills/ is in sync with ${presentMirrors.map((m) => m.label).join(' and ')}.`,
    );
    process.exit(0);
  }

  const lines: string[] = [];
  lines.push(
    `framework-skills/ has drifted from ${presentMirrors.length > 1 ? 'mirrors' : 'its mirror'} ` +
      `(${totals.missing} missing, ${totals.drifted} changed, ${totals.stale} stale).`,
  );

  const renderSection = (title: string, groups: Record<string, string[]>) => {
    for (const [label, files] of Object.entries(groups)) {
      lines.push('');
      lines.push(`${title} ${label}/:`);
      for (const file of files) lines.push(`  - ${file}`);
    }
  };

  renderSection('Missing in', missing);
  renderSection('Content differs in', drifted);
  renderSection('Stale framework skill (deleted upstream) in', stale);

  lines.push('');
  lines.push(
    'Fix: propagate framework-skills/ to the mirror(s) and delete stale framework skills from them,',
  );
  lines.push(
    '     or add entries to devcheck.config.json `skillsSync.ignore` to silence specific paths.',
  );

  console.log(lines.join('\n'));
  process.exit(1);
}

if (isDirectRun()) {
  main();
}
