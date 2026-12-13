#!/usr/bin/env node
/**
 * @fileoverview Enforces the skill-versioning policy (cyanheads/mcp-ts-core#98 →
 * cyanheads/mcp-ts-core#99): a change to a `framework-skills/<name>/SKILL.md`
 * body must bump `metadata.version` in the same edit.
 * Documenting the policy made the expectation visible; this check makes it stick.
 * The triggering incident was 7 missed bumps across 2 consecutive releases — the
 * kind of low-salience checklist item that needs tooling, not vigilance.
 *
 * For each `framework-skills/<name>/SKILL.md` that differs from `HEAD` (working tree, staged
 * or not), it compares the frontmatter `metadata.version` and the body across
 * `HEAD` → working tree. A changed body with an unchanged version is a violation.
 * Whitespace-only body edits never trigger it (the policy's typo/whitespace
 * carve-out); a genuine typo fix opts out via `devcheck.config.json`:
 *
 *   {
 *     "skillVersions": {
 *       "ignore": ["add-tool", "api-linter/SKILL.md"]
 *     }
 *   }
 *
 * A bare name (`add-tool`) and the file path (`add-tool/SKILL.md`) both match.
 *
 * In the framework repo, a skill whose version already moved since the last `v*`
 * release tag — or that is new since it — is covered: a later body edit in the
 * same cycle shares that bump instead of needing another.
 *
 * The inverse also holds: a skill moves at most one step per release. In the
 * framework repo itself, each skill's version is compared with its version at the
 * last `v*` release tag, and anything past the next minor (`1.4` → `1.5`) or the
 * next major (`1.4` → `2.0`) is a violation — repeated edits in one cycle share a
 * single bump. Consumer repos skip this: a skill sync can legitimately jump
 * several framework releases at once.
 *
 * Severity mirrors `check-skills-sync.ts` — exits 1, demoted to a warning by
 * devcheck. New skills (no prior version) and non-git trees are skipped.
 *
 * Runs standalone (`bun run scripts/check-skill-versions.ts`) and as a devcheck step.
 *
 * @module scripts/check-skill-versions
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = resolve('.');
const SKILL_ENTRY_RE = /^framework-skills\/([^/]+)\/(.+)$/;
const SKILL_MD_RE = /^framework-skills\/[^/]+\/SKILL\.md$/;
const SKILL_VERSION_RE = /^\d+\.\d+$/;
const DEFAULT_IGNORE_BASENAMES = new Set(['.DS_Store', 'Thumbs.db']);
const FRAMEWORK_PACKAGE = '@cyanheads/mcp-ts-core';

interface DevcheckConfig {
  skillVersions?: { ignore?: string[] };
}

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
    return (cfg.skillVersions?.ignore ?? [])
      .map((p) => p.replace(/\/+$/, ''))
      .filter((p) => p.length > 0);
  } catch {
    return [];
  }
}

/** Match check-skills-sync semantics: full path, `<name>/<subpath>`, or bare `<name>`. */
function isIgnored(relPath: string, patterns: string[]): boolean {
  const base = relPath.split('/').pop() ?? relPath;
  if (DEFAULT_IGNORE_BASENAMES.has(base)) return true;
  const subPath = relPath.replace(/^framework-skills\//, '');
  const name = subPath.split('/')[0];
  return patterns.some(
    (p) =>
      p === relPath ||
      p === subPath ||
      p === name ||
      relPath.startsWith(`${p}/`) ||
      subPath.startsWith(`${p}/`),
  );
}

/** Files under `framework-skills/<name>/*` that differ from `ref` (committed, staged, unstaged, or untracked). */
function changedSkillTreeFiles(ref: string): string[] {
  const found = new Set<string>();

  const diff = spawnSync('git', ['diff', '--name-only', ref, '--'], { encoding: 'utf-8' });
  if (diff.status === 0) {
    for (const line of diff.stdout.split(/\r?\n/)) {
      if (SKILL_ENTRY_RE.test(line)) found.add(line);
    }
  }

  const untracked = spawnSync(
    'git',
    ['ls-files', '--others', '--exclude-standard', '--', 'framework-skills'],
    { encoding: 'utf-8' },
  );
  if (untracked.status === 0) {
    for (const line of untracked.stdout.split(/\r?\n/)) {
      if (SKILL_ENTRY_RE.test(line)) found.add(line);
    }
  }

  return [...found].sort();
}

/** Skill `SKILL.md` files that differ from `ref` in the working tree (staged + unstaged). */
function changedSkillFiles(ref: string): string[] {
  const result = spawnSync('git', ['diff', '--name-only', ref, '--'], { encoding: 'utf-8' });
  if (result.status !== 0) return []; // not a git repo / no such ref
  return result.stdout
    .trim()
    .split(/\r?\n/)
    .filter((p) => SKILL_MD_RE.test(p));
}

/**
 * Content of a path at `ref`, or null when it didn't exist there (new file).
 * A tree renamed from the pre-0.13 `skills/` reads its old copy from the old
 * path, so the release that carries the rename still checks every body edit.
 */
function contentAt(ref: string, relPath: string): string | null {
  const show = (p: string) => spawnSync('git', ['show', `${ref}:${p}`], { encoding: 'utf-8' });
  const result = show(relPath);
  if (result.status === 0) return result.stdout;
  const legacy = show(relPath.replace(/^framework-skills\//, 'skills/'));
  return legacy.status === 0 ? legacy.stdout : null;
}

/** True when this tree is the framework itself, where skill versions are authored. */
function isFrameworkRepo(): boolean {
  try {
    const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf-8')) as {
      name?: string;
    };
    return pkg.name === FRAMEWORK_PACKAGE;
  } catch {
    return false;
  }
}

/** The latest `v*` release tag reachable from `HEAD`, or null when there is none. */
function lastReleaseTag(): string | null {
  const result = spawnSync('git', ['describe', '--tags', '--abbrev=0', '--match', 'v*'], {
    encoding: 'utf-8',
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** True when `to` is `from`, its next minor, or its next major at `.0` (exact `X.Y`). */
function withinOneStep(from: string, to: string): boolean {
  if (!SKILL_VERSION_RE.test(from)) return true; // prior version not `X.Y` — out of scope
  if (!SKILL_VERSION_RE.test(to)) return false;
  if (from === to) return true;
  const [fromMajor, fromMinor] = from.split('.').map(Number) as [number, number];
  const [toMajor, toMinor] = to.split('.').map(Number) as [number, number];
  if (toMajor === fromMajor) return toMinor === fromMinor + 1;
  return toMajor === fromMajor + 1 && toMinor === 0;
}

/** `metadata.version` from skill frontmatter, or null when absent/unparseable. */
function extractVersion(content: string): string | null {
  const normalized = content.replace(/\r\n?/g, '\n');
  const block = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/)?.[1];
  if (!block) return null;

  let inMetadata = false;
  let metadataIndent: number | null = null;

  for (const line of block.split('\n')) {
    if (/^\s*(?:#.*)?$/.test(line)) continue;

    if (!inMetadata) {
      if (/^metadata:[ \t]*(?:#.*)?$/.test(line)) {
        inMetadata = true;
      }
      continue;
    }

    const indentMatch = /^(\s+)/.exec(line);
    if (!indentMatch) break; // exited metadata block
    const indent = (indentMatch[1] as string).length;
    if (metadataIndent === null) metadataIndent = indent;
    if (indent !== metadataIndent) continue;

    const verMatch = /^\s+version:[ \t]*(.*)$/.exec(line);
    if (!verMatch) continue;

    const raw = (verMatch[1] ?? '').trim();
    let value: string;
    if (raw.startsWith('"')) {
      const end = raw.indexOf('"', 1);
      if (end === -1) return null;
      value = raw.slice(1, end);
    } else if (raw.startsWith("'")) {
      const end = raw.indexOf("'", 1);
      if (end === -1) return null;
      value = raw.slice(1, end);
    } else {
      value = raw.replace(/(?:^|\s)#.*$/, '').trim();
    }
    return value.length > 0 ? value : null;
  }

  return null;
}

/** Body = everything after the frontmatter block. */
function extractBody(content: string): string {
  const normalized = content.replace(/\r\n?/g, '\n');
  const fm = normalized.match(/^---\n[\s\S]*?\n---(?:\n|$)/)?.[0];
  return fm ? normalized.slice(fm.length) : normalized;
}

/** Whitespace-insensitive comparison (`git diff -w` style). */
function bodiesDiffer(a: string, b: string): boolean {
  return a.replace(/\s+/g, '') !== b.replace(/\s+/g, '');
}

/** True when `abs` exists and resolves to a regular file (false for directories, missing paths, or broken symlinks). */
function isRegularFile(abs: string): boolean {
  try {
    return statSync(abs).isFile();
  } catch {
    return false;
  }
}

/** True when a non-SKILL.md sibling file under `framework-skills/<name>/` has a non-whitespace change. */
function siblingFileChanged(baseRef: string, relPath: string): boolean {
  const abs = resolve(ROOT, relPath);
  const oldContent = contentAt(baseRef, relPath);
  const isFileNow = isRegularFile(abs);
  if (oldContent === null) return isFileNow;
  if (!isFileNow) return true;
  return bodiesDiffer(oldContent, readFileSync(abs, 'utf-8'));
}

function main(): void {
  if (!existsSync(resolve(ROOT, 'framework-skills'))) {
    console.log('Skipped: no framework-skills/ directory.');
    process.exit(0);
  }

  const ignore = loadIgnorePatterns();
  const tag = isFrameworkRepo() ? lastReleaseTag() : null;
  const baseRef = tag ?? 'HEAD';

  // Group non-ignored changed files under framework-skills/<name>/ by skill name.
  const changedBySkill = new Map<string, string[]>();
  for (const relPath of changedSkillTreeFiles(baseRef)) {
    if (isIgnored(relPath, ignore)) continue;
    const match = SKILL_ENTRY_RE.exec(relPath);
    if (!match) continue;
    const skillName = match[1] as string;
    const list = changedBySkill.get(skillName) ?? [];
    list.push(relPath);
    changedBySkill.set(skillName, list);
  }

  const missing: { file: string; removed?: boolean; version: string }[] = [];
  for (const [skillName, changedPaths] of changedBySkill) {
    const skillMd = `framework-skills/${skillName}/SKILL.md`;
    if (isIgnored(skillMd, ignore)) continue;
    const oldSkillMd = contentAt(baseRef, skillMd);
    if (oldSkillMd === null) continue; // new skill — no prior version to compare
    const skillMdAbs = resolve(ROOT, skillMd);
    if (!isRegularFile(skillMdAbs)) continue; // deleted or replaced by non-file in worktree — no body to compare
    const newSkillMd = readFileSync(skillMdAbs, 'utf-8');

    const oldVersion = extractVersion(oldSkillMd);
    const newVersion = extractVersion(newSkillMd);

    if (oldVersion !== null && newVersion === null) {
      missing.push({ file: skillMd, version: oldVersion, removed: true });
      continue;
    }

    const skillBodyChanged =
      changedPaths.includes(skillMd) &&
      bodiesDiffer(extractBody(oldSkillMd), extractBody(newSkillMd));
    const siblingChanged = changedPaths.some(
      (p) => p !== skillMd && siblingFileChanged(baseRef, p),
    );
    if (!skillBodyChanged && !siblingChanged) continue; // whitespace-only

    if (oldVersion !== null && oldVersion === newVersion) {
      missing.push({ file: skillMd, version: oldVersion });
    }
  }

  const overshot: { file: string; released: string; tag: string; version: string }[] = [];
  if (tag !== null) {
    for (const file of changedSkillFiles(tag)) {
      const released = contentAt(tag, file);
      const fileAbs = resolve(ROOT, file);
      if (released === null || !isRegularFile(fileAbs)) continue;
      const releasedVersion = extractVersion(released);
      const version = extractVersion(readFileSync(fileAbs, 'utf-8'));
      if (releasedVersion === null || version === null) continue;
      if (!withinOneStep(releasedVersion, version)) {
        overshot.push({ file, tag, released: releasedVersion, version });
      }
    }
  }

  const count = missing.length + overshot.length;
  if (count === 0) {
    console.log('Skill versions are in step with body changes.');
    process.exit(0);
  }

  const lines = [
    `${count} skill${count === 1 ? '' : 's'} out of step with the versioning policy:`,
    '',
  ];
  for (const v of missing) {
    if (v.removed) {
      lines.push(`  - ${v.file} had metadata.version "${v.version}" removed`);
    } else {
      lines.push(`  - ${v.file} body changed but metadata.version is still "${v.version}"`);
    }
  }
  for (const v of overshot) {
    lines.push(
      `  - ${v.file} is "${v.version}", more than one step past "${v.released}" at ${v.tag}`,
    );
  }
  lines.push('');
  if (missing.length > 0) {
    lines.push('Fix: bump metadata.version in the SKILL.md frontmatter, or add the skill to');
    lines.push(
      '     devcheck.config.json `skillVersions.ignore` for the typo/whitespace carve-out.',
    );
  }
  if (overshot.length > 0) {
    lines.push('Fix: set metadata.version to one step past the release tag — edits in one');
    lines.push('     release cycle share a single bump.');
  }
  console.log(lines.join('\n'));
  process.exit(1);
}

if (isDirectRun()) {
  main();
}
