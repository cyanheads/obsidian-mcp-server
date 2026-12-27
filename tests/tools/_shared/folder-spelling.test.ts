/**
 * @fileoverview Unit tests for the look at a folder that no listing showed before
 * a file was sent to it: what it finds, what it costs, and that it never fails a
 * write that is done. How the walk before the write spells folders is covered
 * through `creationPath` in `whole-file-write.test.ts`.
 * @module tests/tools/_shared/folder-spelling.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  settledPath,
  spellFolders,
} from '@/mcp-server/tools/definitions/_shared/folder-spelling.js';
import { mockResponse } from '../../helpers.js';
import { installNoteVault, type NoteVault, type VaultRequest } from '../../note-vault.js';

afterEach(() => {
  vi.useRealTimers();
});

/** Spell the folders of `path`, write a file there, and return the settling call with the requests it made. */
async function settle(vault: NoteVault, path: string, before?: (request: VaultRequest) => unknown) {
  const ctx = createMockContext();
  const sent = await spellFolders(ctx, vault.service, path);
  if ('file' in sent) throw new Error(`${path} goes through a file`);
  await vault.service.writeNote(ctx, { type: 'path', path: sent.path }, 'x');
  const from = vault.log.length;
  if (before) vault.before = before;
  return { settled: settledPath(ctx, vault.service, sent), asked: () => vault.log.slice(from) };
}

describe('settledPath', () => {
  it.each([
    ['a folder without files', 'archive/a.md', 'Archive/a.md', ['GET /vault/']],
    [
      'one inside another',
      'ARCHIVE/sub/a.md',
      'Archive/Sub/a.md',
      ['GET /vault/', 'GET /vault/Archive/'],
    ],
    [
      'a new folder in one without files',
      'archive/new/a.md',
      'Archive/new/a.md',
      ['GET /vault/', 'GET /vault/Archive/'],
    ],
    ['one in a folder that has files', 'full/empty/a.md', 'Full/Empty/a.md', ['GET /vault/Full/']],
    ['a new folder', 'New/a.md', 'New/a.md', ['GET /vault/']],
    ['a folder that has files', 'full/a.md', 'Full/a.md', []],
    ['no folder', 'a.md', 'a.md', []],
  ])('finds %s: %j as %j', async (_what, path, own, requests) => {
    const vault = installNoteVault({ 'Full/b.md': '' }, { folders: ['Archive/Sub', 'Full/Empty'] });
    const { settled, asked } = await settle(vault, path);
    expect(await settled).toBe(own);
    expect(asked()).toEqual(requests);
    expect(vault.files()).toContain(own);
  });

  it('is not misled by a folder that was there before, on a disk that keeps letter case apart', async () => {
    const vault = installNoteVault({ 'Archive/b.md': '' }, { caseSensitive: true });
    const { settled } = await settle(vault, 'archive/a.md');
    expect(await settled).toBe('archive/a.md');
  });

  it('looks again until the index shows the folder', async () => {
    vi.useFakeTimers();
    const vault = installNoteVault({ 'b.md': '' }, { folders: ['Archive'] });
    let looks = 0;
    const { settled } = await settle(vault, 'archive/a.md', () =>
      ++looks < 3 ? mockResponse('{"files":["b.md"]}', { status: 200 }) : undefined,
    );
    await vi.runAllTimersAsync();
    expect(await settled).toBe('Archive/a.md');
    expect(looks).toBe(3);
  });

  it.each([
    ['fail', () => mockResponse('{}', { status: 500 })],
    ['show nothing', () => mockResponse('{"files":["b.md"]}', { status: 200 })],
    [
      'hang',
      ({ signal }: VaultRequest) =>
        new Promise((_, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    ],
  ])('leaves the path as sent within a second when the listings %s', async (_how, answer) => {
    vi.useFakeTimers();
    const vault = installNoteVault({ 'b.md': '' }, { folders: ['Archive'] });
    const { settled } = await settle(vault, 'archive/a.md', answer);
    let path: string | undefined;
    void settled.then((own) => {
      path = own;
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(path).toBe('archive/a.md');
    expect(vi.getTimerCount()).toBe(0);
  });
});
