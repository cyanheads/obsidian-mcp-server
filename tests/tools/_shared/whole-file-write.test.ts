/**
 * @fileoverview Unit tests for what a whole-file write does around the write:
 * where a new file goes, the spelling of a file already there, and the notice
 * for a new file without an extension.
 * @module tests/tools/_shared/whole-file-write.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import {
  creationPath,
  extensionlessNotice,
  fileSpelling,
} from '@/mcp-server/tools/definitions/_shared/whole-file-write.js';
import { asObsidianNames } from '@/services/obsidian/obsidian-service.js';
import { installNoteVault } from '../../note-vault.js';

describe('creationPath', () => {
  const FILES = { 'Archive/sub/Deep/x.md': '', 'Straße/x.md': '', 'root.md': '' };
  const pathFor = async (path: string, opts?: { caseSensitive?: boolean }) => {
    const vault = installNoteVault(FILES, opts);
    const created = await creationPath(createMockContext(), vault.service, path);
    return { path: created.path, log: vault.log };
  };

  it.each([
    ['archive/New.md', 'Archive/New.md'],
    ['archive/SUB/2027/New.md', 'Archive/sub/2027/New.md'],
    ['ARCHIVE\\Sub//deep/New.md', 'Archive/sub/Deep/New.md'],
    ['STRASSE/New.md', 'Straße/New.md'],
  ])('spells the folders of %j as the vault does', async (asked, path) => {
    expect((await pathFor(asked)).path).toBe(path);
  });

  it.each([
    ['New.md', 0],
    ['.claude/New.md', 0],
    ['Archive/.hidden.md', 0],
    ['Archive/sub/Deep/New.md', 1],
    ['Archive\\sub//Deep/New.md', 1],
    ['Fresh/New.md', 2],
    ['Archive/fresh/New.md', 3],
    ['root.md/New.md', 2],
  ])('leaves %j as sent, after %i listings', async (asked, listings) => {
    const { log, path } = await pathFor(asked);
    expect(path).toBe(asked);
    expect(log).toHaveLength(listings);
  });

  it('takes two spellings for two folders on a disk that keeps them apart', async () => {
    expect((await pathFor('archive/New.md', { caseSensitive: true })).path).toBe('archive/New.md');
  });

  it('leaves the path as sent when a listing fails, tried once', async () => {
    const vault = installNoteVault(FILES);
    vault.before = () => {
      throw Object.assign(new TypeError('closed'), { code: 'ECONNRESET' });
    };
    expect(await creationPath(createMockContext(), vault.service, 'archive/New.md')).toEqual({
      path: 'archive/New.md',
    });
    expect(vault.log).toHaveLength(1);
  });

  it('passes on the caller’s cancellation', async () => {
    const controller = new AbortController();
    const vault = installNoteVault(FILES);
    vault.before = () => controller.abort(new Error('stop'));
    const ctx = createMockContext({ signal: controller.signal });
    await expect(creationPath(ctx, vault.service, 'archive/New.md')).rejects.toThrow();
  });
});

describe('fileSpelling', () => {
  const spelling = async (held: string | string[], asked: string) => {
    const vault = installNoteVault(Object.fromEntries([held].flat().map((path) => [path, 'x'])));
    const target = { type: 'path', path: asObsidianNames(asked) } as const;
    const found = await fileSpelling(createMockContext(), vault.service, asked, target);
    return { found, log: vault.log };
  };

  it.each(['Notes/Plan.md', 'LICENSE', 'Notes//Plan.md'])(
    'confirms the exact path %j with one request',
    async (asked) => {
      const { found, log } = await spelling(['Notes/Plan.md', 'LICENSE'], asked);
      expect(found).toEqual({ exact: true, variants: [] });
      expect(log).toHaveLength(1);
      expect(log[0]).toMatch(/^HEAD /);
    },
  );

  it.each([
    ['Notes/Plan.md', 'Notes/plan.MD'],
    ['Notes/Sub/Plan.md', 'NOTES/sub/Plan.md'],
    ['Notes/Zo\u00eb.md', 'Notes/Zoe\u0308.md'],
    ['Notes/Zo\u00eb.md', 'notes/ZOE\u0308.md'],
    ['Notes/To do.md', 'Notes/To\u00a0do.md'],
    ['Notes/To do.md', 'notes/to\u202fdo.md'],
    ['Board.canvas', 'board.canvas'],
    ['.trash/To do.md', '.trash/To\u00a0do.md'],
  ])('finds %j behind %j', async (held, asked) => {
    const { found } = await spelling(held, asked);
    expect(found).toEqual({ exact: false, variants: [held] });
  });

  it('knows nothing of a file no listing shows under a matching name', async () => {
    const { found } = await spelling('Stra\u00dfe.md', 'STRASSE.md');
    expect(found).toEqual({ exact: false, variants: [] });
  });

  it('takes a path the index leaves out at its word, asking nothing', async () => {
    const { found, log } = await spelling('.claude/CLAUDE.md', '.claude/CLAUDE.md');
    expect(found).toEqual({ exact: true, variants: [] });
    expect(log).toEqual([]);
  });

  it('accepts a file the index picks up between the two questions', async () => {
    const vault = installNoteVault();
    vault.after = ({ method }) => {
      if (method === 'HEAD') vault.outside('Notes/a.md', 'theirs');
    };
    const target = { type: 'path', path: 'Notes/a.md' } as const;
    expect(await fileSpelling(createMockContext(), vault.service, target.path, target)).toEqual({
      exact: true,
      variants: [],
    });
  });
});

describe('extensionlessNotice', () => {
  const noticeFor = (vault: ReturnType<typeof installNoteVault>, path: string) =>
    extensionlessNotice(createMockContext(), vault.service, path);

  it.each([
    ['Ideas/Roadmap', 'Ideas/Roadmap.md'],
    ['LICENSE', 'LICENSE.md'],
    ['Release v1.2', 'Release v1.2.md'],
    ['Acme Inc.', 'Acme Inc..md'],
    ['Plan.\ud83d\ude80', 'Plan.\ud83d\ude80.md'],
    ['Roadmap.md.', 'Roadmap.md'],
  ])('names the .md path for %j', async (path, notePath) => {
    const vault = installNoteVault({ [path]: 'x' });
    expect(await noticeFor(vault, path)).toBe(
      `Created \`${path}\`, whose name does not end in a file extension, so Obsidian does not treat it as a note: it does not open in the app, and searches leave it out. If you meant a note, write it to \`${notePath}\` and delete this file.`,
    );
  });

  it.each([
    'Roadmap.md',
    'Roadmap.MD',
    'board.canvas',
    'my.code-workspace',
    'Node.js',
    '.gitignore',
    '.claude/commands/fix',
  ])('says nothing for %j, and asks nothing', async (path) => {
    const vault = installNoteVault({ [path]: 'x' });
    expect(await noticeFor(vault, path)).toBeUndefined();
    expect(vault.log).toEqual([]);
  });

  it.each([
    ['Ideas/Roadmap', 'Ideas/Roadmap.md'],
    ['Ideas/roadmap', 'Ideas/Roadmap.md'],
  ])('says so when the note is there: %j beside %j', async (path, note) => {
    const vault = installNoteVault({ [path]: 'x', [note]: 'theirs' });
    expect(await noticeFor(vault, path)).toContain(
      `The note \`${note}\` already exists and was not changed; if you meant that one, write to it and delete this file.`,
    );
  });

  it('tells a denied note from a missing one by nothing at all', async () => {
    const config = { denyPaths: ['ideas/roadmap.md'] };
    const missing = await noticeFor(installNoteVault({ 'Ideas/Roadmap': 'x' }), 'Ideas/Roadmap');
    const denied = installNoteVault(
      { 'Ideas/Roadmap': 'x', 'Ideas/Roadmap.md': 'theirs' },
      { config },
    );
    expect(await noticeFor(denied, 'Ideas/Roadmap')).toBe(missing);
  });

  it('survives a listing that fails, tried once', async () => {
    const vault = installNoteVault({ 'Ideas/Roadmap': 'x', 'Ideas/Roadmap.md': 'theirs' });
    vault.before = () => {
      throw Object.assign(new TypeError('closed'), { code: 'ECONNRESET' });
    };
    expect(await noticeFor(vault, 'Ideas/Roadmap')).toContain('If you meant a note');
    expect(vault.log).toEqual(['GET /vault/Ideas/']);
  });
});
