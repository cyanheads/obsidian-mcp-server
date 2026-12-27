/**
 * @fileoverview `ObsidianService.moveNote` (issue #210): the requests a move
 * makes, the path and link count it reports, and how each way the plugin can
 * refuse, fail, or not answer is told apart. The vault behind it is
 * `tests/note-vault.ts`; a hook on it stands in for a dialog that keeps the
 * request open, a lost connection, or an answer the vault doesn't model.
 *
 * @module tests/services/obsidian-service-move.test
 */

import { JsonRpcErrorCode, type McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setObsidianService } from '@/services/obsidian/obsidian-service.js';
import { mockResponse, rejectionOf } from '../helpers.js';
import { installNoteVault, type NoteVault, type VaultRequest } from '../note-vault.js';

const at = (path: string) => ({ type: 'path' as const, path });

const move = (vault: NoteVault, from: string, to: string, ctx = createMockContext()) =>
  vault.service.moveNote(ctx, at(from), to);

const moveFails = (vault: NoteVault, from: string, to: string) =>
  rejectionOf(move(vault, from, to));

const moves = (vault: NoteVault) => vault.requests.filter((r) => r.method === 'MOVE');

/** `hook` for the `MOVE` alone. */
const onMove = (hook: (request: VaultRequest) => unknown) => (request: VaultRequest) =>
  request.method === 'MOVE' ? hook(request) : undefined;

/** Pending until the request is given up, as behind an open dialog. */
const noAnswer = (request: VaultRequest) =>
  new Promise((_, reject) => {
    request.signal?.addEventListener('abort', () => reject(request.signal?.reason), { once: true });
  });

const refusal = (status: number, errorCode: number, message: string) =>
  mockResponse(JSON.stringify({ errorCode, message }), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const failedMove = (message: string) =>
  refusal(
    500,
    50020,
    `File operation failed. Check the error message for details.\nFailed to move file: ${message}`,
  );

const connectionReset = () => {
  throw new TypeError('fetch failed', {
    cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
  });
};

/** Everything a caller is sent of an error. */
const wireOf = (err: McpError) => JSON.stringify([err.message, err.data]);

const CHECK =
  'Look for the file with obsidian_list_notes, and repeat the call only if it has not moved.';
const DIALOG_HINT = `Obsidian may be showing an "Update links" dialog that someone has to answer first: ask the user to look. ${CHECK}`;
const CAN_STILL_HAPPEN = 'The move may be waiting behind an earlier one, and can still happen.';

afterEach(() => {
  vi.useRealTimers();
  setObsidianService(undefined);
});

describe('moveNote — a move the plugin answers', () => {
  it('lists the source, counts the notes linking to it, moves it once, and counts again', async () => {
    const vault = installNoteVault({
      'Inbox/Note.md': 'n\n',
      'A.md': '[[Inbox/Note.md]] and [[Inbox/Note.md]]\n',
      'B.md': '[[Inbox/Note.md]]\n',
      'C.md': 'no link\n',
    });

    expect(await move(vault, 'Inbox/Note.md', 'Archive/2026/Plan.md')).toEqual({
      path: 'Archive/2026/Plan.md',
      previousPath: 'Inbox/Note.md',
      linkingNoteCount: 2,
      links: { state: 'updated' },
    });
    expect(vault.log).toEqual([
      'GET /vault/Inbox/',
      'POST /search/',
      'MOVE /vault/Inbox/Note.md',
      'POST /search/',
    ]);
    expect(vault.requests.filter((r) => r.route === '/search/').map((r) => r.body)).toEqual([
      '{"in":["Inbox/Note.md",{"var":"links"}]}',
      '{"in":["Archive/2026/Plan.md",{"var":"links"}]}',
    ]);
    const [sent] = moves(vault);
    expect(sent?.headers.get('destination')).toBe('Archive/2026/Plan.md');
    expect(sent?.headers.has('allow-overwrite')).toBe(false);
    expect(vault.text('Inbox/Note.md')).toBeUndefined();
    expect(vault.text('Archive/2026/Plan.md')).toBe('n\n');
    expect(vault.text('B.md')).toBe('[[Archive/2026/Plan.md]]\n');
  });

  it('leaves a link the file has to itself out of the count, and asks nothing more when no other note links to it', async () => {
    const vault = installNoteVault({ 'Note.md': 'see [[Note.md]]\n' });
    expect(await move(vault, 'Note.md', 'Plan.md')).toEqual({
      path: 'Plan.md',
      previousPath: 'Note.md',
      linkingNoteCount: 0,
      links: { state: 'updated' },
    });
    expect(vault.log).toEqual(['GET /vault/', 'POST /search/', 'MOVE /vault/Note.md']);
  });

  it.each([
    ['a file without an extension', 'x/LICENSE', 'y/LICENSE'],
    ['an attachment', 'x/scan 1.pdf', 'y/scan 1.pdf'],
    ['a canvas', 'x/Board.canvas', 'Board.canvas'],
  ])('moves %s', async (_what, from, to) => {
    const vault = installNoteVault({ [from]: 'bytes' });
    expect(await move(vault, from, to)).toMatchObject({ path: to, previousPath: from });
    expect(vault.text(to)).toBe('bytes');
  });

  it.each([
    ['100% #1?.md', '100%25%20%231%3F.md'],
    ['a%20b.md', 'a%2520b.md'],
    ['日本 é.md', '%E6%97%A5%E6%9C%AC%20%C3%A9.md'],
    ['😀 [x]|y.md', '%F0%9F%98%80%20%5Bx%5D%7Cy.md'],
    [' lead  two .md', '%20lead%20%20two%20.md'],
    ['wide\u3000zero\u200b.md', 'wide%E3%80%80zero%E2%80%8B.md'],
  ])('sends the name %j encoded, so it arrives as typed', async (name, encoded) => {
    const vault = installNoteVault({ 'Note.md': 'n\n' });
    expect((await move(vault, 'Note.md', `To do/${name}`)).path).toBe(`To do/${name}`);
    expect(moves(vault)[0]?.headers.get('destination')).toBe(`To%20do/${encoded}`);
    expect(vault.text(`To do/${name}`)).toBe('n\n');
  });

  it.each([
    ['a no-break space', 'a\u00a0b.md', 'a b.md'],
    ['a narrow no-break space', 'a\u202fb.md', 'a b.md'],
    ['a decomposed accent', 'e\u0301.md', '\u00e9.md'],
  ])('reports the name Obsidian gives a file for %s', async (_what, typed, given) => {
    const vault = installNoteVault({ 'Note.md': 'n\n' });
    expect((await move(vault, 'Note.md', `x/${typed}`)).path).toBe(`x/${given}`);
    expect(vault.text(`x/${given}`)).toBe('n\n');
  });

  it('finds a name taken that only a no-break space sets apart from the one typed', async () => {
    const vault = installNoteVault({ 'Note.md': 'n\n', 'a b.md': 'other\n' });
    const err = await moveFails(vault, 'Note.md', 'a\u00a0b.md');
    expect(err.data).toEqual({ path: 'a b.md', reason: 'file_exists' });
    expect(vault.text('a b.md')).toBe('other\n');
  });

  it('reads a path the plugin answers with `#` and `?` left as they are', async () => {
    const vault = installNoteVault({ 'Note.md': 'n\n' }, { plugin: '5.0.0' });
    vault.after = onMove(() =>
      mockResponse(null, { status: 204, headers: { 'content-location': 'x/a#b?%20100%25.md' } }),
    );
    expect((await move(vault, 'Note.md', 'x/a#b? 100%.md')).path).toBe('x/a#b? 100%.md');
  });

  it('reads backslashes and extra slashes in either path as the vault does', async () => {
    const vault = installNoteVault({ 'Inbox/Note.md': 'n\n', 'A.md': '[[Inbox/Note.md]]' });
    expect(await move(vault, '/Inbox\\Note.md', 'Archive//Old\\Note.md')).toEqual({
      path: 'Archive/Old/Note.md',
      previousPath: 'Inbox/Note.md',
      linkingNoteCount: 1,
      links: { state: 'updated' },
    });
  });
});

describe('moveNote — the links after the move', () => {
  const linked = () =>
    installNoteVault(
      { 'Note.md': 'n\n', 'A.md': '[[Note.md]]', 'B.md': '[[Note.md]]' },
      { config: { requestTimeoutMs: 30_000 } },
    );

  it('waits for an index that shows the new links a moment later', async () => {
    vi.useFakeTimers();
    const vault = linked();
    vault.rewritesLinks = false;
    let counts = 0;
    vault.before = (request) => {
      if (request.route !== '/search/' || ++counts < 2) return;
      if (counts === 3) vault.outside('A.md', '[[Plan.md]]');
      if (counts === 4) vault.outside('B.md', '[[Plan.md]]');
    };
    const done = move(vault, 'Note.md', 'Plan.md');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await done).toMatchObject({ linkingNoteCount: 2, links: { state: 'updated' } });
    expect(counts).toBe(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives up after 2 s and says how many notes link to the new path', async () => {
    vi.useFakeTimers();
    const vault = linked();
    vault.rewritesLinks = false;
    vault.after = onMove(() => vault.outside('A.md', '[[Plan.md]]'));
    let settled = false;
    const done = move(vault, 'Note.md', 'Plan.md').finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await done).toEqual({
      path: 'Plan.md',
      previousPath: 'Note.md',
      linkingNoteCount: 2,
      links: { state: 'incomplete', noteCount: 1 },
    });
  });

  it('counts once more when the count that began right after the move took longer than that', async () => {
    vi.useFakeTimers();
    const vault = linked();
    vault.rewritesLinks = false;
    vault.after = (request) => {
      if (request.route !== '/search/') return;
      return new Promise((resolve) => setTimeout(resolve, 5_000));
    };
    const done = move(vault, 'Note.md', 'Plan.md');
    await vi.advanceTimersByTimeAsync(6_000);
    vault.outside('A.md', '[[Plan.md]]');
    vault.outside('B.md', '[[Plan.md]]');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await done).toMatchObject({ linkingNoteCount: 2, links: { state: 'updated' } });
    expect(vault.log.filter((line) => line === 'POST /search/')).toHaveLength(3);
  });

  it('a count that fails after the move is an answer, not an error', async () => {
    const vault = linked();
    vault.before = (request) =>
      request.route === '/search/' && moves(vault).length > 0
        ? refusal(500, 50000, 'Error')
        : undefined;
    expect(await move(vault, 'Note.md', 'Plan.md')).toMatchObject({
      path: 'Plan.md',
      linkingNoteCount: 2,
      links: { state: 'unknown' },
    });
    expect(vault.text('Plan.md')).toBe('n\n');
  });

  const REPEAT = 'Repeat the call as it is. If it keeps failing, check that Obsidian responds.';

  it.each([
    ['the count', 'fails', '/search/', 500, REPEAT],
    ['the count', 'loses its connection', '/search/', undefined, 'then repeat the call as it is.'],
    ['the listing of its folder', 'fails', '/vault/', 501, REPEAT],
  ])(
    'when %s %s before the move, the error says that nothing was moved',
    async (_what, _how, route, status, hint) => {
      const vault = linked();
      vault.before = (request) => {
        if (request.route !== route) return;
        return status === undefined ? connectionReset() : refusal(status, 50000, 'Error');
      };

      const err = await moveFails(vault, 'Note.md', 'Plan.md');

      expect(err.message).toMatch(/ The move was not sent, and 'Note\.md' is unchanged\.$/);
      expect(err.data).toMatchObject({
        path: 'Note.md',
        recovery: { hint: expect.stringContaining(hint) },
        ...(status ? { status } : {}),
      });
      expect(moves(vault)).toHaveLength(0);
      expect(vault.text('Note.md')).toBeDefined();
    },
  );

  it('a count that hangs before the move says so too, with no word of a write to look for', async () => {
    vi.useFakeTimers();
    const vault = linked();
    vault.before = (request) => (request.route === '/search/' ? noAnswer(request) : undefined);

    const pending = moveFails(vault, 'Note.md', 'Plan.md');
    await vi.runAllTimersAsync();
    const err = await pending;

    expect(err.code).toBe(JsonRpcErrorCode.Timeout);
    expect(err.message).toMatch(/ The move was not sent, and 'Note\.md' is unchanged\.$/);
    expect(err.data).toEqual({
      path: 'Note.md',
      reason: 'obsidian_timeout',
      recovery: { hint: REPEAT },
    });
    expect(moves(vault)).toHaveLength(0);
  });
});

describe('moveNote — a folder without files', () => {
  it('that has the name of the destination fails file_exists', async () => {
    const vault = installNoteVault({ 'Inbox/Archive': 'x\n' }, { folders: ['Archive'] });
    const err = await moveFails(vault, 'Inbox/Archive', 'Archive');
    expect(err.message).toBe("'Archive' already exists.");
    expect(err.data).toEqual({ path: 'Archive', reason: 'file_exists' });
    expect(vault.text('Inbox/Archive')).toBe('x\n');
  });

  it('leaves the refusal of a taken name as it is when looking into it fails', async () => {
    const vault = installNoteVault({ 'a.md': 'a', 'b.md': 'b' });
    vault.after = onMove(() => {
      vault.before = () => refusal(501, 50000, 'Error');
    });
    expect((await moveFails(vault, 'a.md', 'b.md')).data).toEqual({
      path: 'b.md',
      reason: 'file_exists',
    });
  });

  it('spelled another way still counts as the destination of a move that got no answer', async () => {
    vi.useFakeTimers();
    const vault = installNoteVault({ 'Note.md': 'n\n' }, { folders: ['Archive/Sub'] });
    vault.after = onMove(noAnswer);
    const pending = move(vault, 'Note.md', 'archive/sub/Note.md');
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ links: { state: 'pending' } });
    expect(vault.files()).toEqual(['Archive/Sub/Note.md']);
  });
});

describe('moveNote — a source it cannot move', () => {
  it.each([
    ['a file that is not there', 'Inbox/Gone.md'],
    ['a file in a folder that is not there', 'Nowhere/Note.md'],
    ['another letter case of the file name', 'Inbox/note.md'],
    ['another letter case of the folder', 'inbox/Note.md'],
    ['another letter case of a name without an extension', 'Inbox/license'],
    ['a name that starts with a dot', 'Inbox/.hidden.md'],
    ['a file in a folder that starts with a dot', '.trash/Note.md'],
    ['a path under a file', 'Inbox/Note.md/Sub.md'],
  ])('fails note_missing for %s, sending no MOVE', async (_what, path) => {
    const vault = installNoteVault({
      'Inbox/Note.md': 'n\n',
      'Inbox/LICENSE': 'l\n',
      'Inbox/.hidden.md': 'h\n',
      '.trash/Note.md': 't\n',
    });
    const err = await moveFails(vault, path, 'Archive/Note.md');
    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.message).toBe(
      `Obsidian lists no file at exactly '${path}'. Letter case counts, and names that start with a dot are left out.`,
    );
    expect(err.data).toEqual({ path, reason: 'note_missing' });
    expect(moves(vault)).toHaveLength(0);
  });

  it.each(['Inbox', 'Inbox/Sub/'])('fails path_is_directory for the folder %s', async (path) => {
    const vault = installNoteVault({ 'Inbox/Sub/Note.md': 'n\n' });
    const err = await moveFails(vault, path, 'Archive/Note.md');
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toEqual({ path: path.replace(/\/$/, ''), reason: 'path_is_directory' });
    expect(moves(vault)).toHaveLength(0);
  });

  it.each([
    ['source', '../Note.md', 'Plan.md'],
    ['destination', 'Note.md', 'x/../../Plan.md'],
  ])(
    'fails path_traversal for a %s outside the vault, before any request',
    async (_which, from, to) => {
      const vault = installNoteVault({ 'Note.md': 'n\n' });
      expect((await moveFails(vault, from, to)).data?.reason).toBe('path_traversal');
      expect(vault.log).toEqual([]);
    },
  );

  it('refuses either path outside the write scope before any request, naming a resolved source by its label', async () => {
    const vault = installNoteVault(
      { 'Work/Note.md': 'n\n', 'Private/Note.md': 'p\n' },
      { config: { writePaths: ['work'] } },
    );
    const outside = await moveFails(vault, 'Work/Note.md', 'Private/New.md');
    expect(outside.data).toMatchObject({ reason: 'path_forbidden', path: 'Private/New.md' });
    const labelled = await rejectionOf(
      vault.service.moveNote(
        createMockContext(),
        { ...at('Private/Note.md'), resolvedFrom: '(active file)' },
        'Work/New.md',
      ),
    );
    expect(labelled.data).toMatchObject({ reason: 'path_forbidden', path: '(active file)' });
    expect(vault.log).toEqual([]);
  });

  it('a plugin before 4.1.0 fails move_unsupported, and the file stays', async () => {
    const vault = installNoteVault({ 'Note.md': 'n\n' }, { plugin: '4.0.3' });
    const err = await moveFails(vault, 'Note.md', 'Plan.md');
    expect(err.code).toBe(JsonRpcErrorCode.ConfigurationError);
    expect(err.message).toBe(
      "This vault's Local REST API plugin cannot move files: version 4.1.0 added that. Note.md is unchanged.",
    );
    expect(err.data).toEqual({ path: 'Note.md', reason: 'move_unsupported' });
    expect(moves(vault)).toHaveLength(1);
    expect(vault.text('Note.md')).toBe('n\n');
  });

  it.each([
    ['a newer plugin', undefined],
    ['a plugin whose version cannot be read', refusal(500, 50000, 'Error')],
  ])('a file that went away before the MOVE fails note_missing on %s', async (_what, report) => {
    const vault = installNoteVault({ 'Note.md': 'n\n' });
    vault.before = (request) => {
      if (request.method === 'MOVE') vault.remove('Note.md');
      return request.route === '/' ? report : undefined;
    };
    expect((await moveFails(vault, 'Note.md', 'Plan.md')).data).toEqual({
      path: 'Note.md',
      reason: 'note_missing',
    });
  });
});

describe('moveNote — a destination that is refused', () => {
  it.each([
    ['a note', 'Archive/Note.md'],
    ['a file without an extension', 'Archive/LICENSE'],
  ])('fails file_exists for %s that is there, and changes neither file', async (_what, to) => {
    const vault = installNoteVault({ 'Inbox/Note.md': 'n\n', [to]: 'other\n' });
    const err = await moveFails(vault, 'Inbox/Note.md', to);
    expect(err.code).toBe(JsonRpcErrorCode.Conflict);
    expect(err.message).toBe(`'${to}' already exists.`);
    expect(err.data).toEqual({ path: to, reason: 'file_exists' });
    expect(moves(vault)).toHaveLength(1);
    expect([vault.text('Inbox/Note.md'), vault.text(to)]).toEqual(['n\n', 'other\n']);
  });

  it('fails file_exists for a folder of that name, and for one taken while Obsidian was renaming', async () => {
    const vault = installNoteVault({ 'Note.md': 'n\n', 'Old.md/inside.md': 'i\n', 'Plan.md': '' });
    vault.before = onMove(() => refusal(409, 40920, 'Destination file already exists.'));
    expect((await moveFails(vault, 'Note.md', 'Old.md')).data?.reason).toBe('file_exists');
    vault.before = onMove(() => failedMove('Destination file already exists!'));
    expect((await moveFails(vault, 'Note.md', 'Plan.md')).data).toEqual({
      path: 'Plan.md',
      reason: 'file_exists',
    });
  });

  it("fails case_variant_exists for another note's name in other letters, leaving the note to the caller to name", async () => {
    const vault = installNoteVault({ 'Inbox/Note.md': 'n\n', 'Archive/Plan.md': 'other\n' });
    const err = await moveFails(vault, 'Inbox/Note.md', 'Archive/plan.md');
    expect(err.code).toBe(JsonRpcErrorCode.Conflict);
    expect(err.message).toBe(
      "'Archive/plan.md' collides with a file already on disk: one whose name differs only in letter case, or one Obsidian does not list.",
    );
    expect(err.data).toEqual({ path: 'Archive/plan.md', reason: 'case_variant_exists' });
    expect(vault.text('Inbox/Note.md')).toBe('n\n');
    expect(vault.text('Archive/Plan.md')).toBe('other\n');
  });

  it("gives the two moves that change a note's own letter case, and they work", async () => {
    const vault = installNoteVault({ 'Inbox/note.md': 'n\n', 'A.md': '[[Inbox/note.md]]' });
    const err = await moveFails(vault, 'Inbox/note.md', 'Inbox/Note.md');
    expect(err.message).toBe(
      "'Inbox/note.md' and 'Inbox/Note.md' name the same file on this vault's filesystem, so it cannot be renamed from one to the other directly.",
    );
    expect(err.data).toEqual({
      path: 'Inbox/Note.md',
      existingPath: 'Inbox/note.md',
      reason: 'case_variant_exists',
      recovery: {
        hint: "Rename it in two moves: 'Inbox/note.md' to a temporary name such as 'Inbox/tmp-note.md', then that to 'Inbox/Note.md'.",
      },
    });
    await move(vault, 'Inbox/note.md', 'Inbox/tmp-note.md');
    expect((await move(vault, 'Inbox/tmp-note.md', 'Inbox/Note.md')).links).toEqual({
      state: 'updated',
    });
    expect(vault.text('A.md')).toBe('[[Inbox/Note.md]]');
  });

  it('gives no two-move advice when the folder is what differs, since a move never renames one', async () => {
    const vault = installNoteVault({ 'Inbox/Note.md': 'n\n' });
    expect((await moveFails(vault, 'Inbox/Note.md', 'inbox/Note.md')).data).toEqual({
      path: 'inbox/Note.md',
      reason: 'case_variant_exists',
    });
  });

  it('on a disk that keeps letter case apart, renames directly, and finds a real second file there', async () => {
    const vault = installNoteVault({ 'note.md': 'n\n' }, { caseSensitive: true });
    expect((await move(vault, 'note.md', 'Note.md')).path).toBe('Note.md');
    vault.outside('note.md', 'second\n');
    expect((await moveFails(vault, 'Note.md', 'note.md')).data).toEqual({
      path: 'note.md',
      reason: 'file_exists',
    });
  });

  it.each([
    ['a character the plugin refuses', refusal(400, 40021, 'Path traversal is not allowed.')],
    ['a header it cannot decode', refusal(400, 40022, 'Invalid Destination header.')],
    [
      'a name so long that the plugin cannot rule out its configuration folder',
      refusal(403, 40321, 'Access to the Obsidian configuration directory is not allowed.'),
    ],
    [
      'a character Obsidian refuses',
      failedMove('File name cannot contain any of the following characters: \\\u00a0/\u00a0:'),
    ],
    ['an ending Windows drops', failedMove('File names cannot end with a dot or a space.')],
    ['a name Windows reserves', failedMove('File name is forbidden: CON')],
    [
      'a name that is too long',
      failedMove("ENAMETOOLONG: name too long, rename '/Users/owner/vault/Note.md'"),
    ],
  ])('fails invalid_destination for %s', async (_what, answer) => {
    const vault = installNoteVault({ 'Note.md': 'n\n' });
    vault.before = onMove(() => answer);
    const err = await moveFails(vault, 'Note.md', 'x/Plan.md');
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.message).toBe(
      "Obsidian does not accept 'x/Plan.md' as a file path: a name in it is too long, reserved, or holds a character this vault's system does not allow, such as ':'.",
    );
    expect(err.data).toEqual({ path: 'x/Plan.md', reason: 'invalid_destination' });
    expect(moves(vault)).toHaveLength(1);
  });
});

describe('moveNote — a failure that does not say whether the file moved', () => {
  it('a 500 with the file still in place is that failure, not a timeout, without the text of the plugin', async () => {
    const vault = installNoteVault({ 'Inbox/Note.md': 'n\n', 'T.md': 't\n' });
    const err = await moveFails(vault, 'Inbox/Note.md', 'T.md/Note.md');
    expect(err.message).toBe(
      "Obsidian Local REST API returned HTTP 500. The file is still at 'Inbox/Note.md'.",
    );
    expect(err.data).toEqual({
      path: 'Inbox/Note.md',
      status: 500,
      recovery: {
        hint: `${CHECK} A name used as a folder in the destination may be a file: if so, choose another destination.`,
      },
    });
    expect(wireOf(err)).not.toMatch(/ENOTDIR|owner/);
    expect(moves(vault)).toHaveLength(1);
    expect(vault.text('Inbox/Note.md')).toBe('n\n');
  });

  it.each([
    ['a 500', () => failedMove('EACCES: permission denied')],
    ['a connection lost before the answer', connectionReset],
  ])(
    '%s with the file at its destination is a move, with its links pending',
    async (_what, answer) => {
      const vault = installNoteVault({ 'Inbox/Note.md': 'n\n', 'A.md': '[[Inbox/Note.md]]' });
      vault.after = onMove(answer);
      expect(await move(vault, 'Inbox/Note.md', 'Archive/Note.md')).toEqual({
        path: 'Archive/Note.md',
        previousPath: 'Inbox/Note.md',
        linkingNoteCount: 1,
        links: { state: 'pending' },
      });
      expect(vault.log.slice(2)).toEqual([
        'MOVE /vault/Inbox/Note.md',
        'GET /vault/Inbox/',
        'GET /vault/Archive/',
      ]);
    },
  );

  it('a lost connection with the file still in place says that, and that it can still move', async () => {
    const vault = installNoteVault({ 'Note.md': 'n\n' });
    vault.before = onMove(connectionReset);
    const err = await moveFails(vault, 'Note.md', 'Plan.md');
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.message).toBe(
      `Could not connect to the Obsidian Local REST API. The file is still at 'Note.md'. ${CAN_STILL_HAPPEN}`,
    );
    expect(err.data).toEqual({
      path: 'Note.md',
      reason: 'obsidian_unreachable',
      recovery: {
        hint: `Confirm Obsidian is running with the Local REST API plugin enabled, and that OBSIDIAN_BASE_URL names the host and port the plugin listens on. ${CHECK}`,
      },
    });
    expect(moves(vault)).toHaveLength(1);
  });

  it('a 504 from a proxy before the plugin says the move can still happen', async () => {
    const vault = installNoteVault({ 'Note.md': 'n\n' });
    vault.before = onMove(() => mockResponse('Gateway Timeout', { status: 504 }));
    const err = await moveFails(vault, 'Note.md', 'Plan.md');
    expect(err.message).toBe(
      `Obsidian Local REST API returned HTTP 504. The file is still at 'Note.md'. ${CAN_STILL_HAPPEN}`,
    );
    expect(err.data?.recovery).toEqual({ hint: DIALOG_HINT });
  });

  it('says so when the file is at neither path', async () => {
    const vault = installNoteVault({ 'Note.md': 'n\n' });
    vault.before = onMove(() => {
      vault.remove('Note.md');
      return failedMove('ENOENT: no such file or directory');
    });
    expect((await moveFails(vault, 'Note.md', 'Plan.md')).message).toBe(
      "Obsidian Local REST API returned HTTP 500. Obsidian now lists it at neither 'Note.md' nor 'Plan.md'.",
    );
  });

  it('says that it is unknown when looking for the file fails too', async () => {
    vi.useFakeTimers();
    const vault = installNoteVault({ 'Note.md': 'n\n' });
    vault.before = () => (moves(vault).length > 0 ? connectionReset() : undefined);
    const failed = moveFails(vault, 'Note.md', 'Plan.md');
    await vi.advanceTimersByTimeAsync(10_000);
    const err = await failed;
    expect(err.message).toBe(
      `Could not connect to the Obsidian Local REST API. Checking where the file is failed too, so it may be at 'Note.md' or at 'Plan.md'. ${CAN_STILL_HAPPEN}`,
    );
    expect(err.data?.reason).toBe('obsidian_unreachable');
    expect(moves(vault)).toHaveLength(1);
  });

  it.each([401, 403])('a %i is a refusal, and nothing is looked up', async (status) => {
    const vault = installNoteVault({ 'Note.md': 'n\n' });
    vault.before = onMove(() => refusal(status, status * 100, 'No'));
    await moveFails(vault, 'Note.md', 'Plan.md');
    expect(vault.log.at(-1)).toBe('MOVE /vault/Note.md');
  });
});

describe('moveNote — time', () => {
  it('a move that gets no answer because the dialog is open succeeds at the request timeout', async () => {
    vi.useFakeTimers();
    const vault = installNoteVault(
      { 'Note.md': 'n\n', 'A.md': '[[Note.md]]' },
      { config: { requestTimeoutMs: 30_000 } },
    );
    vault.rewritesLinks = false;
    vault.after = onMove(noAnswer);
    let settled = false;
    const done = move(vault, 'Note.md', 'Plan.md').finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await done).toEqual({
      path: 'Plan.md',
      previousPath: 'Note.md',
      linkingNoteCount: 1,
      links: { state: 'pending' },
    });
    expect(moves(vault)).toHaveLength(1);
  });

  it('a move waiting behind another fails obsidian_timeout after one MOVE, saying that it can still happen', async () => {
    vi.useFakeTimers();
    const vault = installNoteVault({ 'Note.md': 'n\n' }, { config: { requestTimeoutMs: 30_000 } });
    vault.before = onMove(noAnswer);
    const failed = moveFails(vault, 'Note.md', 'Plan.md');
    await vi.advanceTimersByTimeAsync(30_000);
    const err = await failed;
    expect(err.code).toBe(JsonRpcErrorCode.Timeout);
    expect(err.message).toBe(
      `The Obsidian Local REST API did not respond within 30 s. The file is still at 'Note.md'. ${CAN_STILL_HAPPEN}`,
    );
    expect(err.data).toEqual({
      path: 'Note.md',
      reason: 'obsidian_timeout',
      recovery: { hint: DIALOG_HINT },
    });
    expect(vault.log).toEqual([
      'GET /vault/',
      'POST /search/',
      'MOVE /vault/Note.md',
      'GET /vault/',
    ]);
  });

  it('keeps 5 s of the budget to look for the file, however long a request may take', async () => {
    vi.useFakeTimers();
    const vault = installNoteVault({ 'Note.md': 'n\n' }, { config: { requestTimeoutMs: 60_000 } });
    vault.after = onMove(noAnswer);
    vault.before = (request) =>
      moves(vault).length > 0 && request.method === 'GET'
        ? new Promise((resolve) => setTimeout(resolve, 2_000))
        : undefined;
    let settled = false;
    const done = move(vault, 'Note.md', 'x/Plan.md').finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(54_999);
    expect(moves(vault)[0]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(moves(vault)[0]?.signal?.aborted).toBe(true);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(4_000);
    expect((await done).links).toEqual({ state: 'pending' });
  });

  it('sends nothing when less than 5 s is left once its turn comes', async () => {
    vi.useFakeTimers();
    const vault = installNoteVault({ 'Note.md': 'n\n' });
    const held = vault.service.withTurn(
      createMockContext(),
      ['plan.md'],
      () => new Promise((resolve) => setTimeout(resolve, 40_000)),
    );
    const failed = moveFails(vault, 'Note.md', 'Plan.md');
    await vi.advanceTimersByTimeAsync(40_000);
    await held;
    const err = await failed;
    expect(err.code).toBe(JsonRpcErrorCode.Timeout);
    expect(err.message).toBe(
      "Too little of this call's 45 s budget was left to move 'Note.md', so the move was not sent and the file is unchanged.",
    );
    expect(err.data).toEqual({
      reason: 'obsidian_timeout',
      recovery: {
        hint: 'Repeat the call as it is. If it keeps running out of time, check that Obsidian responds.',
      },
    });
    expect(vault.log).toEqual([]);
  });

  it.each([
    [39_999, 1],
    [40_000, 0],
  ])('after %i ms spent counting links, sends the MOVE %i times', async (spentMs, sent) => {
    vi.useFakeTimers();
    const vault = installNoteVault({ 'Note.md': 'n\n' }, { config: { requestTimeoutMs: 45_000 } });
    vault.before = (request) =>
      request.route === '/search/'
        ? new Promise((resolve) => setTimeout(resolve, spentMs))
        : undefined;
    const settled = move(vault, 'Note.md', 'Plan.md').then(
      (moved) => moved.path,
      (err: McpError) => err.data?.reason,
    );
    await vi.advanceTimersByTimeAsync(spentMs);
    expect(await settled).toBe(sent ? 'Plan.md' : 'obsidian_timeout');
    expect(moves(vault)).toHaveLength(sent);
  });

  it('a cancelled call rejects with its own reason, and looks nothing up', async () => {
    const vault = installNoteVault({ 'Note.md': 'n\n' });
    const caller = new AbortController();
    const reason = new Error('the client went away');
    vault.after = onMove((request) => {
      queueMicrotask(() => caller.abort(reason));
      return noAnswer(request);
    });
    const ctx = createMockContext({ signal: caller.signal });
    expect(await rejectionOf(move(vault, 'Note.md', 'Plan.md', ctx))).toBe(reason);
    expect(vault.log.at(-1)).toBe('MOVE /vault/Note.md');
  });
});

describe('moveNote — the turn', () => {
  it('two moves between the same two paths in opposite directions both finish', async () => {
    const vault = installNoteVault({ 'A.md': 'a\n' });
    const [there, back] = await Promise.all([
      move(vault, 'A.md', 'B.md'),
      move(vault, 'B.md', 'A.md'),
    ]);
    expect([there.path, back.path]).toEqual(['B.md', 'A.md']);
    expect(vault.text('A.md')).toBe('a\n');
  });

  it.each(['Note.md', 'Plan.md'])('holds back a write to %s until it is done', async (path) => {
    const vault = installNoteVault({ 'Note.md': 'n\n' });
    const release = Promise.withResolvers<void>();
    vault.before = onMove(() => release.promise);
    const moving = move(vault, 'Note.md', 'Plan.md');
    await vi.waitFor(() => expect(moves(vault)).toHaveLength(1));
    const writing = vault.service.writeNote(createMockContext(), at(path), 'later\n');
    await new Promise((resolve) => setImmediate(resolve));
    expect(vault.log).not.toContain(`PUT /vault/${path}`);
    release.resolve();
    await Promise.all([moving, writing]);
    expect(vault.log.at(-1)).toBe(`PUT /vault/${path}`);
  });
});
