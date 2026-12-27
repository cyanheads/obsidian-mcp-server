/**
 * @fileoverview Tests for obsidian_move_note: which destinations it refuses and
 * what it sends for the rest, how each outcome of `ObsidianService.moveNote`
 * reaches the caller, and which configurations disable the tool. The move
 * itself, its timeouts, and the link count are tested at the service.
 * @module tests/tools/obsidian-move-note.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '@/config/server-config.js';
import {
  buildMoveNoteTool,
  obsidianMoveNote,
} from '@/mcp-server/tools/definitions/obsidian-move-note.tool.js';
import { setObsidianService } from '@/services/obsidian/obsidian-service.js';
import type { NoteTarget } from '@/services/obsidian/types.js';
import { type ContractError, markdownText, mockResponse } from '../helpers.js';
import { installNoteVault, type NoteVault } from '../note-vault.js';

afterEach(() => {
  setObsidianService(undefined);
});

/** One call through the production pipeline: its structured result and the text beside it. */
async function move(target: string | NoteTarget, destination: string) {
  const res = await runToolContract(obsidianMoveNote, {
    target: typeof target === 'string' ? { type: 'path', path: target } : target,
    destination,
  });
  const text = res.content.map((block) => (block as { text?: string }).text ?? '').join('\n');
  return { isError: res.isError === true, structured: res.structuredContent, text };
}

async function moved(target: string | NoteTarget, destination: string) {
  const { isError, structured, text } = await move(target, destination);
  expect(isError, text).toBe(false);
  return { result: structured as Record<string, unknown>, text };
}

async function refusal(target: string | NoteTarget, destination: string) {
  const { isError, structured, text } = await move(target, destination);
  expect(isError, JSON.stringify(structured)).toBe(true);
  const { error } = structured as { error: ContractError };
  return {
    ...error,
    hint: (error.data.recovery as { hint: string } | undefined)?.hint ?? '',
    reason: error.data.reason,
    text,
  };
}

const moves = (vault: NoteVault) =>
  vault.requests
    .filter(({ method }) => method === 'MOVE')
    .map(({ headers, route }) => [route, headers.get('destination')]);

/** The recovery the contract declares for `reason`. */
const declared = (reason: string) =>
  obsidianMoveNote.errors?.find((entry) => entry.reason === reason)?.recovery;

describe('obsidian_move_note / a move', () => {
  it('renames the file, updates the link to it, and reports both paths and the count', async () => {
    const vault = installNoteVault({
      'Inbox/Note.md': 'text\n',
      'Log.md': 'see [[Inbox/Note.md]]\n',
      'Archive/Old.md': '',
    });

    const { result, text } = await moved('Inbox/Note.md', 'Archive/2026/Plan *draft*.md');

    expect(result).toEqual({
      path: 'Archive/2026/Plan *draft*.md',
      previousPath: 'Inbox/Note.md',
      linkingNoteCount: 1,
    });
    expect(markdownText(text)).toBe(
      'Moved Inbox/Note.md → Archive/2026/Plan *draft*.md\nNotes that linked to it before the move: 1',
    );
    expect(vault.text('Archive/2026/Plan *draft*.md')).toBe('text\n');
    expect(vault.text('Log.md')).toBe('see [[Archive/2026/Plan *draft*.md]]\n');
    expect(moves(vault)).toEqual([['/vault/Inbox/Note.md', 'Archive/2026/Plan%20*draft*.md']]);
  });

  it.each([
    ['Archive/', 'Archive/Note.md'],
    ['Archive\\', 'Archive/Note.md'],
    ['/Archive//2026/', 'Archive/2026/Note.md'],
    ['/', 'Note.md'],
    ['Archive\\Plan.md', 'Archive/Plan.md'],
    ['/Plan.MD', 'Plan.MD'],
    ['Release v1.5.md', 'Release v1.5.md'],
    ['100% a#b?.md', '100% a#b?.md'],
    ['Réunions 😀/日本.md', 'Réunions 😀/日本.md'],
    // Obsidian stores a no-break space as a plain one, and accents composed.
    ['Réunions/a\u00a0b.md'.normalize('NFD'), 'Réunions/a b.md'],
  ])('reads the destination %j as %j', async (destination, path) => {
    const vault = installNoteVault({ 'Inbox/Note.md': 'text\n', 'Archive/Old.md': '' });
    expect((await moved('Inbox/Note.md', destination)).result.path).toBe(path);
    expect(vault.text(path)).toBe('text\n');
    expect(vault.text('Inbox/Note.md')).toBeUndefined();
  });

  it.each(['photo.png', 'paper.pdf', 'board.canvas', 'LICENSE', 'clip.3gp'])(
    'moves %s into a folder without reading its content',
    async (name) => {
      const vault = installNoteVault({ [name]: 'content', 'Files/a.md': '' });
      expect((await moved(name, 'Files/')).result.path).toBe(`Files/${name}`);
      expect(vault.log).not.toContain(`GET /vault/${name}`);
    },
  );

  it('moves the open file, whose name the caller need not know', async () => {
    installNoteVault({ 'Inbox/Today.md': '', 'Archive/a.md': '' }, { active: 'Inbox/Today.md' });
    expect((await moved({ type: 'active' }, 'Archive/')).result).toMatchObject({
      path: 'Archive/Today.md',
      previousPath: 'Inbox/Today.md',
    });
  });

  it('leaves a file where it is when the destination is its own path', async () => {
    const vault = installNoteVault({ 'Archive/Note.md': 'text\n' });
    expect((await moved('Archive/Note.md', 'Archive/')).result).toEqual({
      path: 'Archive/Note.md',
      previousPath: 'Archive/Note.md',
      linkingNoteCount: 0,
    });
    expect(vault.text('Archive/Note.md')).toBe('text\n');
  });
});

describe('obsidian_move_note / invalid_destination', () => {
  /** [source, destination, what the message names, what the hint offers] */
  it.each([
    ['Inbox/Note.md', 'Archive', "'.md'", "'Archive.md'", "'Archive/'"],
    ['Inbox/Note.md', 'Release v1.5', "'.md'", "'Release v1.5.md'", "'Release v1.5/'"],
    ['Inbox/Note.md', 'Acme Inc.', "'.md'", "'Acme Inc..md'", "'Acme Inc./'"],
    ['Inbox/photo.JPG', 'Beach', "'.JPG'", "'Beach.JPG'", "'Beach/'"],
    ['Inbox/Note.md', 'Plan.md.', "'.md'", "destination 'Plan.md'"],
    ['Inbox/Note.md', 'Plan.md ', "'.md'", "destination 'Plan.md'"],
    ['Inbox/Note.md', 'Dr.Smith', "'.Smith'", "in '.md'"],
    ['Inbox/Note.md', 'Plan.txt', "'.txt'", "in '.md'"],
    ['Inbox/Note', 'Archive/Note.md', 'has no extension', "'Inbox/Note.md'"],
    ['Inbox/Note.md', '.trash/Note.md', 'starts with a dot', 'obsidian_delete_note'],
    ['Inbox/Note.md', 'Archive/.Note.md', 'starts with a dot', 'starts with a dot'],
    ['Inbox/Note.md', 'Archive/.hidden/', 'starts with a dot', 'starts with a dot'],
    ['Inbox/Note.md', 'Call 10:30.md', 'colon', 'in place of each colon'],
    ['Inbox/Note.md', 'C:\\Vault\\', 'colon', 'in place of each colon'],
  ])('%s to %j sends nothing', async (source, destination, named, ...offered) => {
    const vault = installNoteVault({ [source]: 'text\n' });

    const { code, data, hint, message, reason, text } = await refusal(source, destination);

    expect({ code, reason, path: data.path }).toEqual({
      code: JsonRpcErrorCode.ValidationError,
      reason: 'invalid_destination',
      path: destination,
    });
    expect(message).toContain(named);
    for (const part of offered) expect(hint).toContain(part);
    expect(markdownText(text)).toContain(hint);
    expect(vault.log).toEqual([]);
  });

  /** Each path the hint of a missing extension offers, sent back as it stands. */
  it.each([
    ['Release v1.5', 'Release v1.5.md', 'Release v1.5.md'],
    ['Release v1.5', 'Release v1.5/', 'Release v1.5/Note.md'],
    ['Plan.md.', 'Plan.md', 'Plan.md'],
  ])('%j is fixed by the %j its hint offers', async (destination, offered, path) => {
    installNoteVault({ 'Note.md': '' });
    expect((await refusal('Note.md', destination)).hint).toContain(`'${offered}'`);
    expect((await moved('Note.md', offered)).result.path).toBe(path);
  });

  it('checks the extension of the open file once its path is known', async () => {
    const vault = installNoteVault({ 'Inbox/Today.md': '' }, { active: 'Inbox/Today.md' });
    expect(await refusal({ type: 'active' }, 'Archive')).toMatchObject({
      reason: 'invalid_destination',
      hint: "To give the file that name, use 'Archive.md'. To move it into a folder of that name, use 'Archive/'.",
    });
    expect(vault.log).toEqual(['GET /active/']);
  });

  /** The plugin answers a listing below a file with the file, or reads the rest as the name of a section. */
  it.each([
    ['Log.md/Note.md', 200],
    ['Log.md/sub/Note.md', 400],
  ])('%s goes through a file (listing answered %i)', async (destination, status) => {
    const vault = installNoteVault({ 'Inbox/Note.md': '', 'Log.md': 'log\n' });
    vault.before = ({ route }) =>
      route.startsWith('/vault/Log.md/')
        ? mockResponse(status === 200 ? 'log\n' : '{"errorCode":40054,"message":"Bad target"}', {
            status,
            headers: { 'content-disposition': 'attachment', 'content-type': 'text/markdown' },
          })
        : undefined;
    expect(await refusal('Inbox/Note.md', destination)).toMatchObject({
      reason: 'invalid_destination',
      message: `'Log.md' is a file, so '${destination}' cannot be a path inside it.`,
    });
    expect(moves(vault)).toEqual([]);
  });

  it('covers a name the plugin refuses', async () => {
    const vault = installNoteVault({ 'a.md': '' });
    vault.before = ({ method }) =>
      method === 'MOVE'
        ? mockResponse('{"errorCode":40021,"message":"Path traversal is not allowed."}', {
            status: 400,
          })
        : undefined;
    expect(await refusal('a.md', 'b*.md')).toMatchObject({
      reason: 'invalid_destination',
      data: { path: 'b*.md' },
      hint: declared('invalid_destination'),
    });
  });

  it('refuses a `..` in the destination as path_traversal', async () => {
    const vault = installNoteVault({ 'Inbox/Note.md': '' });
    expect(await refusal('Inbox/Note.md', '../Note.md')).toMatchObject({
      reason: 'path_traversal',
      data: { path: '../Note.md' },
    });
    expect(vault.log).toEqual([]);
  });
});

describe('obsidian_move_note / the folders of the destination', () => {
  it('asks nothing about them when the file stays in its folder', async () => {
    const vault = installNoteVault({ 'Inbox/a.md': '', 'Archive/x.md': '' });
    await moved('Inbox/a.md', 'Inbox/b.md');
    expect(vault.log.filter((request) => request !== 'GET /vault/Inbox/')).toEqual([
      'POST /search/',
      'MOVE /vault/Inbox/a.md',
    ]);
  });

  it('lists a folder that exists once', async () => {
    const vault = installNoteVault({ 'Inbox/a.md': '', 'Archive/2026/x.md': '' });
    await moved('Inbox/a.md', 'Archive/2026/');
    expect(vault.log).toEqual([
      'GET /vault/Archive/2026/',
      'GET /vault/Inbox/',
      'POST /search/',
      'MOVE /vault/Inbox/a.md',
    ]);
  });

  it.each([
    ['archive/', 'Archive', 'Archive/Note.md'],
    ['ARCHIVE/2027/New.md', 'Archive', 'Archive/2027/New.md'],
    ['archive/Sub/deep/', 'Archive/sub/Deep', 'Archive/sub/Deep/Note.md'],
    ['STRASSE/', 'Straße', 'Straße/Note.md'],
  ])(
    'moves to %j under the vault’s own spelling of the folder, %j, and says so',
    async (destination, _folder, path) => {
      const vault = installNoteVault({
        'Inbox/Note.md': '',
        'Archive/sub/Deep/x.md': '',
        'Straße/x.md': '',
      });
      const { result, text } = await moved('Inbox/Note.md', destination);
      expect(result.path).toBe(path);
      expect(moves(vault)).toEqual([
        ['/vault/Inbox/Note.md', path.split('/').map(encodeURIComponent).join('/')],
      ]);
      expect(result.notice).toContain(`became \`${path}\``);
      expect(markdownText(text)).toContain(`became ${path}`);
    },
  );

  it('gives the folder notice together with the one about links, on both surfaces', async () => {
    vi.useFakeTimers();
    try {
      const vault = installNoteVault({
        'Inbox/Note.md': '',
        'Archive/x.md': '',
        'a.md': '[[Inbox/Note.md]]',
      });
      vault.rewritesLinks = false;
      const call = moved('Inbox/Note.md', 'archive/');
      await vi.advanceTimersByTimeAsync(3_000);
      const { result, text } = await call;
      const links = '1 note linked to the file before the move, and 0 do now';
      expect(result.notice).toContain('became `Archive/Note.md`');
      expect(result.notice).toContain(links);
      expect(markdownText(text)).toContain('became Archive/Note.md');
      expect(markdownText(text)).toContain(links);
    } finally {
      vi.useRealTimers();
    }
  });

  it('names the note already there under another spelling of its folder', async () => {
    const vault = installNoteVault({ 'Inbox/Note.md': 'new', 'Archive/note.md': 'old' });
    expect(await refusal('Inbox/Note.md', 'archive/')).toMatchObject({
      reason: 'case_variant_exists',
      data: { path: 'archive/Note.md', existingPath: 'Archive/note.md' },
      hint: declared('case_variant_exists'),
    });
    expect([vault.text('Inbox/Note.md'), vault.text('Archive/note.md')]).toEqual(['new', 'old']);
  });

  it('says that a move does not rename the folder of the file', async () => {
    const vault = installNoteVault({ 'Inbox/Note.md': '' });
    expect(await refusal('Inbox/Note.md', 'inbox/Note.md')).toMatchObject({
      reason: 'case_variant_exists',
      data: { path: 'inbox/Note.md', existingPath: 'Inbox/Note.md' },
      hint: expect.stringContaining('ask the user to rename it in Obsidian'),
    });
    expect(moves(vault)).toEqual([]);
  });

  it('takes two spellings for two folders on a disk that keeps them apart', async () => {
    const vault = installNoteVault(
      { 'Inbox/Note.md': 'text', 'Archive/x.md': '' },
      { caseSensitive: true },
    );
    expect((await moved('Inbox/Note.md', 'archive/')).result.path).toBe('archive/Note.md');
    expect(vault.text('archive/Note.md')).toBe('text');
  });

  it('fails, moving nothing, when a folder cannot be looked up', async () => {
    const vault = installNoteVault({ 'Inbox/Note.md': '', 'Archive/x.md': '' });
    vault.before = ({ route }) =>
      route === '/vault/Archive/' ? mockResponse('{}', { status: 501 }) : undefined;
    expect(await refusal('Inbox/Note.md', 'Archive/')).toMatchObject({
      message:
        "Obsidian Local REST API returned HTTP 501. The move was not sent, and 'Inbox/Note.md' is unchanged.",
      reason: undefined,
    });
    expect(moves(vault)).toEqual([]);
  });
});

describe('obsidian_move_note / a folder without files', () => {
  it('spelled another way is reported as the vault spells it, with both entries named', async () => {
    const vault = installNoteVault({ 'Inbox/Note.md': 'n' }, { folders: ['Archive'] });

    const { result, text } = await moved('Inbox/Note.md', 'archive/');

    expect(result.path).toBe('Archive/Note.md');
    expect(result.notice).toBe(
      'The path `archive/Note.md` became `Archive/Note.md`: the vault already has that folder under this spelling, and its filesystem treats the two as one. Use `Archive/Note.md` from here on. Until Obsidian restarts, it also keeps the file as `archive/Note.md` and counts the links to it there, so the backlinks of `Archive/Note.md` can come back empty.',
    );
    expect(markdownText(text)).toContain('became Archive/Note.md');
    expect(vault.files()).toEqual(['Archive/Note.md']);
  });

  it('of the same spelling, or a new one, is left as typed after one more listing', async () => {
    for (const folders of [['Archive'], []]) {
      const vault = installNoteVault({ 'Inbox/Note.md': 'n' }, { folders });
      expect((await moved('Inbox/Note.md', 'Archive/')).result).toEqual({
        path: 'Archive/Note.md',
        previousPath: 'Inbox/Note.md',
        linkingNoteCount: 0,
      });
      const sent = vault.log.indexOf('MOVE /vault/Inbox/Note.md');
      expect(vault.log.slice(sent + 1)).toEqual(['GET /vault/']);
    }
  });
});

describe('obsidian_move_note / refusals of the move', () => {
  it('file_exists leaves both files as they were', async () => {
    const vault = installNoteVault({ 'a.md': 'a', 'b.md': 'b' });
    expect(await refusal('a.md', 'b.md')).toMatchObject({
      code: JsonRpcErrorCode.Conflict,
      reason: 'file_exists',
      data: { path: 'b.md' },
      hint: declared('file_exists'),
    });
    expect([vault.text('a.md'), vault.text('b.md')]).toEqual(['a', 'b']);
    expect(vault.requests.some(({ headers }) => headers.has('allow-overwrite'))).toBe(false);
  });

  it('case_variant_exists names another note the destination would land on', async () => {
    const vault = installNoteVault({ 'a.md': 'a', 'Notes/Plan.md': 'plan' });
    expect(await refusal('a.md', 'Notes/plan.md')).toMatchObject({
      code: JsonRpcErrorCode.Conflict,
      reason: 'case_variant_exists',
      data: { path: 'Notes/plan.md', existingPath: 'Notes/Plan.md' },
      hint: declared('case_variant_exists'),
    });
    expect([vault.text('a.md'), vault.text('Notes/Plan.md')]).toEqual(['a', 'plan']);
  });

  it('changes the letter case of a name in the two moves the hint gives', async () => {
    const vault = installNoteVault({ 'note.md': 'n', 'Log.md': '[[note.md]]' });
    const { data, hint, reason } = await refusal('note.md', 'Note.md');
    expect([reason, data.existingPath]).toEqual(['case_variant_exists', 'note.md']);

    const temporary = /name such as '([^']+)'/.exec(hint)?.[1] ?? '';
    await moved('note.md', temporary);
    expect((await moved(temporary, 'Note.md')).result).toEqual({
      path: 'Note.md',
      previousPath: temporary,
      linkingNoteCount: 1,
    });
    expect(vault.text('Log.md')).toBe('[[Note.md]]');
  });

  it.each([
    ['Notes/Plan', 'Archive/'],
    ['notes/plan.md', 'Archive/'],
  ])('note_missing offers the file %s may have meant', async (source, destination) => {
    const vault = installNoteVault({ 'Notes/Plan.md': '', 'Archive/x.md': '' });
    const { data, hint, reason, text } = await refusal(source, destination);
    expect([reason, data.suggestions, hint]).toEqual([
      'note_missing',
      ['Notes/Plan.md'],
      declared('note_missing'),
    ]);
    expect(text).toContain('`Notes/Plan.md`');
    expect(moves(vault)).toEqual([]);
  });

  it('note_missing carries no suggestions when nothing is near', async () => {
    installNoteVault({ 'Notes/Plan.md': '' });
    const { data, reason } = await refusal('Notes/Other.md', 'Notes/New.md');
    expect(reason).toBe('note_missing');
    expect(data).not.toHaveProperty('suggestions');
  });

  it.each(['Notes', 'Notes/'])('path_is_directory for the folder %s', async (source) => {
    const vault = installNoteVault({ 'Notes/Plan.md': '' });
    expect(await refusal(source, 'Archive/')).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      reason: 'path_is_directory',
      hint: declared('path_is_directory'),
    });
    expect(moves(vault)).toEqual([]);
  });

  it('move_unsupported on a plugin without the method', async () => {
    const vault = installNoteVault({ 'a.md': 'a' }, { plugin: '4.0.3' });
    expect(await refusal('a.md', 'b.md')).toMatchObject({
      code: JsonRpcErrorCode.ConfigurationError,
      reason: 'move_unsupported',
      hint: declared('move_unsupported'),
    });
    expect(vault.text('a.md')).toBe('a');
  });
});

describe('obsidian_move_note / the notice about links', () => {
  /** The service's answer, whose four states its own tests bring about. */
  async function withLinks(links: object, linkingNoteCount: number) {
    const { service } = installNoteVault({ 'a.md': '' });
    vi.spyOn(service, 'moveNote').mockResolvedValue({
      path: 'b.md',
      previousPath: 'a.md',
      linkingNoteCount,
      links: links as never,
    });
    return await moved('a.md', 'b.md');
  }

  it('is absent when as many notes link to the file as before', async () => {
    const { result } = await withLinks({ state: 'updated' }, 3);
    expect(result).toEqual({ path: 'b.md', previousPath: 'a.md', linkingNoteCount: 3 });
  });

  it.each([
    [
      { state: 'pending' },
      2,
      ['may be showing its "Update links" dialog', '2 notes linked', 'later moves and writes'],
    ],
    [
      { state: 'incomplete', noteCount: 1 },
      2,
      ['2 notes linked to the file before the move, and 1 does now', 'may keep the old name'],
    ],
    [
      { state: 'incomplete', noteCount: 0 },
      1,
      ['1 note linked to the file before the move, and 0 do now', 'may keep the old name'],
    ],
    [
      { state: 'unknown' },
      1,
      ['the check of its links afterwards failed', '1 note linked', 'may keep the old name'],
    ],
  ])('says what %j leaves open, on both surfaces', async (links, count, parts) => {
    const { result, text } = await withLinks(links, count);
    expect(result).toMatchObject({ path: 'b.md', previousPath: 'a.md', linkingNoteCount: count });
    for (const part of parts) expect(result.notice).toContain(part);
    expect(markdownText(text)).toContain(result.notice);
    expect(result).not.toHaveProperty('links');
  });

  it('comes from the count the vault gives, when no link was updated', async () => {
    vi.useFakeTimers();
    try {
      const vault = installNoteVault({ 'a.md': '', 'L.md': '[[a.md]]', 'M.md': '[[a.md]]' });
      vault.rewritesLinks = false;
      const call = moved('a.md', 'b.md');
      await vi.advanceTimersByTimeAsync(3_000);
      expect((await call).result).toMatchObject({
        linkingNoteCount: 2,
        notice: expect.stringContaining('2 notes linked to the file before the move, and 0 do now'),
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('buildMoveNoteTool', () => {
  const OPEN = {
    readOnly: false,
    readPaths: undefined,
    writePaths: undefined,
    denyPaths: undefined,
  };
  /** What `disabledTool` leaves on a definition for the landing page, under the framework's own key. */
  const disabledBy = (config: Partial<ServerConfig>) =>
    Object.getOwnPropertyDescriptor(buildMoveNoteTool({ ...OPEN, ...config }), '__mcpDisabled')
      ?.value as { hint: string; reason: string } | undefined;

  it('leaves the tool on without a path policy', () => {
    expect(disabledBy({})).toBeUndefined();
  });

  it.each([
    [{ readOnly: true }, 'OBSIDIAN_READ_ONLY=true'],
    [{ readPaths: ['work'] }, 'OBSIDIAN_READ_PATHS'],
    [{ writePaths: ['work'] }, 'OBSIDIAN_WRITE_PATHS'],
    [{ denyPaths: ['private'] }, 'OBSIDIAN_DENY_PATHS'],
    [{ readOnly: true, denyPaths: ['private'] }, 'OBSIDIAN_READ_ONLY=true, OBSIDIAN_DENY_PATHS'],
  ])('%j disables it, naming %s and no path', (config, variables) => {
    const disabled = disabledBy(config);
    expect(disabled?.reason).toMatch(new RegExp(`^Disabled by ${variables}\\. `));
    expect(disabled?.hint).toBe(`Unset ${variables} to enable obsidian_move_note.`);
    expect(JSON.stringify(disabled)).not.toMatch(/work|private/);
  });
});
