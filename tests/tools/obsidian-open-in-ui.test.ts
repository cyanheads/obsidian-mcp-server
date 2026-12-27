/**
 * @fileoverview Handler tests for obsidian_open_in_ui: the failIfMissing /
 * createdIfMissing matrix, the file an open really creates, the paths Obsidian
 * cannot open, the path-policy gate on the create-capable branch, and newLeaf
 * forwarding.
 * @module tests/tools/obsidian-open-in-ui.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { obsidianOpenInUi } from '@/mcp-server/tools/definitions/obsidian-open-in-ui.tool.js';
import { setObsidianService } from '@/services/obsidian/obsidian-service.js';
import {
  type ContractError,
  contractErrorOf,
  markdownText,
  mockResponse,
  rejectionOf,
} from '../helpers.js';
import { installNoteVault, type NoteVault, type VaultRequest } from '../note-vault.js';

/** The recovery hint the tool's own contract declares, so the test cannot drift from it. */
function declaredRecovery(reason: string): string {
  const entry = obsidianOpenInUi.errors?.find((e) => e.reason === reason);
  if (!entry) throw new Error(`obsidian_open_in_ui declares no '${reason}' contract entry`);
  return entry.recovery;
}

/** A vault of empty files, whose content no open looks at. */
const installOpenVault = (
  files: readonly string[] = [],
  opts?: Parameters<typeof installNoteVault>[1],
) => installNoteVault(Object.fromEntries(files.map((file) => [file, ''])), opts);

/** What Obsidian was asked to open: each path, decoded, with the query string. */
const opens = (vault: NoteVault) =>
  vault.requests
    .filter(({ route }) => route.startsWith('/open/'))
    .map(({ route, search }) => `${route.slice('/open/'.length)}${search}`);

const textOf = (res: Awaited<ReturnType<typeof runToolContract>>) =>
  res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

/**
 * `content[]` ends with the `requestedPath` and `notice` that `structuredContent`
 * carries. The notice is authored Markdown, so its code spans read as their text.
 */
function expectDisclosed(
  res: Awaited<ReturnType<typeof runToolContract>>,
  requestedPath: string,
  notice: string,
): void {
  expect(markdownText((res.content.at(-1) as { text: string }).text)).toBe(
    `requestedPath: ${requestedPath}\n${notice.replaceAll('`', '')}`,
  );
}

afterEach(() => {
  setObsidianService(undefined);
});

describe('obsidian_open_in_ui', () => {
  it.each([true, false])(
    'opens an existing file without downloading it, with failIfMissing=%s',
    async (failIfMissing) => {
      const vault = installOpenVault(['N.md']);

      const res = await runToolContract(obsidianOpenInUi, { path: 'N.md', failIfMissing });

      expect(res.isError).toBeFalsy();
      // No query string: `newLeaf` defaults to false and is sent only when true.
      expect(vault.log).toEqual(['HEAD /vault/N.md', 'POST /open/N.md']);
      expect(opens(vault)).toEqual(['N.md']);
      // No requestedPath or notice: the exact path was there.
      expect(res.structuredContent).toEqual({
        path: 'N.md',
        opened: true,
        createdIfMissing: false,
      });
      expect(textOf(res)).toBe(
        ['**Opened N.md**', '*Opened:* true', '*Created if missing:* false'].join('\n'),
      );
    },
  );

  it('forwards newLeaf=true as a query parameter', async () => {
    const vault = installOpenVault(['N.md']);
    await runToolContract(obsidianOpenInUi, { path: 'N.md', newLeaf: true });
    expect(opens(vault)).toEqual(['N.md?newLeaf=true']);
  });

  it('fails note_missing when the file does not exist and failIfMissing is true', async () => {
    const vault = installOpenVault(['totally-different.md']);

    const error = await contractErrorOf(obsidianOpenInUi, { path: 'N.md' });

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: "Cannot open 'N.md' — file does not exist.",
      data: {
        path: 'N.md',
        reason: 'note_missing',
        recovery: {
          hint: 'Verify the path with obsidian_list_notes or obsidian_search_notes — or, if creation is intended, retry with failIfMissing: false.',
        },
      },
    });
    expect(error.data).not.toHaveProperty('suggestions');
    expect(opens(vault)).toEqual([]);
  });

  it('leads the note_missing hint with `did you mean`, its path rendered as code, where escaping would alter the copy', async () => {
    installOpenVault(['_inbox/Draft.md']);

    const res = await runToolContract(obsidianOpenInUi, { path: '_inbox/Draft' });

    expect(res.isError).toBe(true);
    expect((res.structuredContent as { error: unknown }).error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: "Cannot open '_inbox/Draft' — file does not exist.",
      data: {
        reason: 'note_missing',
        suggestions: ['_inbox/Draft.md'],
        recovery: { hint: expect.stringMatching(/^Did you mean: "_inbox\/Draft\.md"\? Verify/) },
      },
    });
    expect(textOf(res)).toContain('Did you mean: "`_inbox/Draft.md`"?');
  });

  it('creates a missing file under its own name, and says so', async () => {
    const vault = installOpenVault(['unrelated.md']);

    const res = await runToolContract(obsidianOpenInUi, { path: 'N.md', failIfMissing: false });

    expect(res.structuredContent).toEqual({ path: 'N.md', opened: true, createdIfMissing: true });
    expect(vault.files()).toEqual(['N.md', 'unrelated.md']);
    expect(vault.opened).toBe('N.md');
  });

  it.each([
    ['its file name', 'Projects/ROADMAP.md', true],
    ['its file name', 'Projects/ROADMAP.md', false],
    ['a folder name', 'projects/Roadmap.md', true],
    ['a folder name', 'projects/Roadmap.md', false],
  ])(
    'opens the one file that differs in the letter case of %s, disclosed on both surfaces: %s, failIfMissing=%s',
    async (_label, path, failIfMissing) => {
      const vault = installOpenVault(['Projects/Roadmap.md']);

      const res = await runToolContract(obsidianOpenInUi, { path, failIfMissing });

      expect(opens(vault)).toEqual(['Projects/Roadmap.md']);
      expect(vault.files()).toEqual(['Projects/Roadmap.md']);
      const notice = `\`${path}\` has no exact match; opened \`Projects/Roadmap.md\`, which matches it when letter case and accent encoding are ignored. Write and delete tools match paths exactly — pass them \`Projects/Roadmap.md\`.`;
      expect(res.structuredContent).toEqual({
        path: 'Projects/Roadmap.md',
        opened: true,
        createdIfMissing: false,
        requestedPath: path,
        notice,
      });
      expectDisclosed(res, path, notice);
    },
  );

  /**
   * Two files whose names differ only in case leave the fallback with no single
   * canonical target. Handing the literal path to Obsidian would open one of
   * them unnamed, or a third file beside the two.
   */
  it('refuses an ambiguous case match rather than creating a third file, with failIfMissing=false', async () => {
    const vault = installOpenVault(['MyNote.md', 'MYNOTE.md'], { caseSensitive: true });

    expect(
      await contractErrorOf(obsidianOpenInUi, { path: 'mynote.md', failIfMissing: false }),
    ).toMatchObject({
      code: JsonRpcErrorCode.Conflict,
      data: {
        reason: 'ambiguous_path',
        matches: ['MyNote.md', 'MYNOTE.md'],
        recovery: { hint: declaredRecovery('ambiguous_path') },
      },
    });
    expect(opens(vault)).toEqual([]);
  });

  it.each([true, false])(
    'rejects a path that names a folder, with failIfMissing=%s',
    async (failIfMissing) => {
      const vault = installOpenVault(['Inbox/a.md']);

      expect(
        await contractErrorOf(obsidianOpenInUi, { path: 'Inbox', failIfMissing }),
      ).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'path_is_directory', path: 'Inbox' },
      });
      expect(opens(vault)).toEqual([]);
    },
  );

  it.each([true, false])(
    'rejects a dot-segment path with path_traversal, with failIfMissing=%s',
    async (failIfMissing) => {
      const vault = installOpenVault();

      expect(
        await contractErrorOf(obsidianOpenInUi, { path: '../escape.md', failIfMissing }),
      ).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'path_traversal', recovery: { hint: expect.stringContaining('..') } },
      });
      expect(vault.log).toEqual([]);
    },
  );
});

describe('obsidian_open_in_ui — the file a missing path stands for, with failIfMissing=false', () => {
  it('reports the file Obsidian creates when it adds `.md`, on both surfaces', async () => {
    const vault = installOpenVault(['Ideas/other.md']);

    const res = await runToolContract(obsidianOpenInUi, {
      path: 'Ideas/Release v1.2',
      failIfMissing: false,
    });

    expect(vault.files()).toEqual(['Ideas/Release v1.2.md', 'Ideas/other.md']);
    const notice =
      '`Ideas/Release v1.2` was created as `Ideas/Release v1.2.md`, the name Obsidian gives a new file: it keeps only the extensions `.md`, `.canvas`, and `.base`, in lower case, adds `.md` to any other name, and normalizes spaces and accents. Pass `Ideas/Release v1.2.md` to other tools.';
    expect(res.structuredContent).toEqual({
      path: 'Ideas/Release v1.2.md',
      opened: true,
      createdIfMissing: true,
      requestedPath: 'Ideas/Release v1.2',
      notice,
    });
    expect(textOf(res)).toContain('**Opened Ideas/Release v1.2.md**');
    expectDisclosed(res, 'Ideas/Release v1.2', notice);
  });

  it.each([
    ['an extension in upper case', 'Ideas/Board.CANVAS', 'Ideas/Board.canvas'],
    ['a trailing space', 'Ideas/Road.md ', 'Ideas/Road.md'],
    ['decomposed accents', 'Ideas/Zoe\u0308.md', 'Ideas/Zo\u00EB.md'],
  ])('reports the file created for %s', async (_label, path, created) => {
    const vault = installOpenVault();

    const res = await runToolContract(obsidianOpenInUi, { path, failIfMissing: false });

    expect(vault.files()).toEqual([created]);
    expect(res.structuredContent).toMatchObject({
      path: created,
      createdIfMissing: true,
      requestedPath: path,
    });
  });

  it('does not call a path with extra slashes another name', async () => {
    const vault = installOpenVault();

    const res = await runToolContract(obsidianOpenInUi, {
      path: '/Ideas//a.md',
      failIfMissing: false,
    });

    expect(vault.files()).toEqual(['Ideas/a.md']);
    expect(res.structuredContent).toEqual({
      path: 'Ideas/a.md',
      opened: true,
      createdIfMissing: true,
    });
  });

  it.each([
    ['the exact note', 'Daily/2026.12.26', 'Daily/2026.12.26.md'],
    ['the note in another letter case', 'daily/2026.12.26', 'Daily/2026.12.26.md'],
    // Obsidian stores a plain space, so the note is not found under a no-break one.
    ['the note with a plain space', 'Daily/10\u202FAM.md', 'Daily/10 AM.md'],
  ])('opens %s when it exists, and creates nothing', async (_label, path, note) => {
    // The first file makes Obsidian miss the note: it stops looking at the name as sent.
    const vault = installOpenVault(['Archive/2026.12.26', note]);

    const res = await runToolContract(obsidianOpenInUi, { path, failIfMissing: false });

    expect(vault.files()).toEqual(['Archive/2026.12.26', note]);
    expect(vault.opened).toBe(note);
    const notice = `\`${path}\` is not in the vault; opened \`${note}\`, the file Obsidian keeps under that name. Write and delete tools match paths exactly — pass them \`${note}\`.`;
    expect(res.structuredContent).toEqual({
      path: note,
      opened: true,
      createdIfMissing: false,
      requestedPath: path,
      notice,
    });
    expectDisclosed(res, path, notice);
  });

  it('still fails note_missing by default, with that note suggested', async () => {
    const vault = installOpenVault(['Daily/2026.12.26.md']);

    expect(await contractErrorOf(obsidianOpenInUi, { path: 'Daily/2026.12.26' })).toMatchObject({
      data: { reason: 'note_missing', suggestions: ['Daily/2026.12.26.md'] },
    });
    expect(opens(vault)).toEqual([]);
  });

  it.each([
    ['n/new.md', 'N/new.md'],
    ['n/sub/new.md', 'N/sub/new.md'],
    ['n/Deep/new.md', 'N/deep/new.md'],
    ['STRASSE/new.md', 'Straße/new.md'],
    // No listing shows these two before the file is there.
    ['archive/new.md', 'Archive/new.md'],
    ['Archive/sub/new.md', 'Archive/Sub/new.md'],
  ])('creates %j in the folder the vault has, as %j', async (path, created) => {
    const vault = installOpenVault(['N/a.md', 'N/deep/b.md', 'Straße/c.md'], {
      folders: ['Archive/Sub'],
    });

    const res = await runToolContract(obsidianOpenInUi, { path, failIfMissing: false });

    const notice = `The path \`${path}\` became \`${created}\`: the vault already has that folder under this spelling, and its filesystem treats the two as one. Use \`${created}\` from here on.`;
    expect(res.structuredContent).toEqual({
      path: created,
      opened: true,
      createdIfMissing: true,
      requestedPath: path,
      notice,
    });
    expect(markdownText(textOf(res))).toContain(notice.replaceAll('`', ''));
    expect(vault.opened).toBe(created);
    expect(vault.files()).toContain(created);
    expect(vault.files()).toHaveLength(4);
  });

  it('says both when the folder and the name of a new file come out differently', async () => {
    installOpenVault(['N/a.md']);

    const res = await runToolContract(obsidianOpenInUi, {
      path: 'n/Release v1.2',
      failIfMissing: false,
    });

    expect(res.structuredContent).toMatchObject({
      path: 'N/Release v1.2.md',
      requestedPath: 'n/Release v1.2',
      notice: expect.stringMatching(
        /^`n\/Release v1\.2` was created as `N\/Release v1\.2\.md`.+The path `n\/Release v1\.2\.md` became `N\/Release v1\.2\.md`/,
      ),
    });
  });

  it('opens the file already in that folder rather than creating one', async () => {
    const vault = installOpenVault(['Straße/new.md']);

    const res = await runToolContract(obsidianOpenInUi, {
      path: 'STRASSE/new.md',
      failIfMissing: false,
    });

    expect(res.structuredContent).toMatchObject({
      path: 'Straße/new.md',
      createdIfMissing: false,
      requestedPath: 'STRASSE/new.md',
    });
    expect(vault.files()).toEqual(['Straße/new.md']);
  });

  it('takes two spellings for two folders on a disk that keeps them apart', async () => {
    const vault = installOpenVault(['N/a.md'], { caseSensitive: true });

    const res = await runToolContract(obsidianOpenInUi, { path: 'n/new.md', failIfMissing: false });

    expect(res.structuredContent).toEqual({
      path: 'n/new.md',
      opened: true,
      createdIfMissing: true,
    });
    expect(vault.files()).toEqual(['N/a.md', 'n/new.md']);
  });
});

describe('obsidian_open_in_ui — a link to a heading or block', () => {
  const FILES = ['C.md', 'N/Plan.md', 'N/Dr.Smith.md', 'N/v1.2.md', 'N/paper.pdf'];

  const LINKS: ReadonlyArray<readonly [string, string, string]> = [
    ['N/Plan.md#Two', 'N/Plan.md', '#Two'],
    ['N/Plan#Two', 'N/Plan.md', '#Two'],
    ['N/Plan.md#^id', 'N/Plan.md', '#^id'],
    ['N/Plan#^id', 'N/Plan.md', '#^id'],
    ['N/Plan.md#One#Two', 'N/Plan.md', '#One#Two'],
    ['N/Plan#Release v1.2', 'N/Plan.md', '#Release v1.2'],
    // With the extension before the `#`, whatever follows it is the link.
    ['N/Plan.md#Node.js', 'N/Plan.md', '#Node.js'],
    ['N/Plan.md#A/B test.md', 'N/Plan.md', '#A/B test.md'],
    ['N/Plan.md# Two', 'N/Plan.md', '# Two'],
    ['N/Plan.md#', 'N/Plan.md', '#'],
    ['N/paper.pdf#page=2', 'N/paper.pdf', '#page=2'],
    // The title of a note can look like a name with an extension.
    ['N/v1.2#Two', 'N/v1.2.md', '#Two'],
    ['N/Dr.Smith#Two', 'N/Dr.Smith.md', '#Two'],
    ['n/PLAN.md#Two', 'N/Plan.md', '#Two'],
    ['/N//plan#Two', 'N/Plan.md', '#Two'],
  ];

  it.each(
    LINKS.flatMap((link) =>
      [true, false].map((failIfMissing) => [...link, failIfMissing] as const),
    ),
  )('%j opens %j at %j, with failIfMissing=%s', async (path, file, place, failIfMissing) => {
    const vault = installOpenVault(FILES);

    const res = await runToolContract(obsidianOpenInUi, { path, failIfMissing });

    expect(opens(vault)).toEqual([`${file}${place}`]);
    expect(vault.opened).toBe(file);
    expect(vault.files()).toEqual(FILES.toSorted());
    const notice = `\`${path}\` links to a place in \`${file}\`, which was opened. Obsidian goes to \`${place}\` when the file has it, and does not say whether it did. Pass \`${file}\` to other tools.`;
    expect(res.structuredContent).toEqual({
      path: file,
      opened: true,
      createdIfMissing: false,
      requestedPath: path,
      notice,
    });
    expectDisclosed(res, path, notice);
  });

  /** Each reads as the name of a file: `C.md` is not what was asked for. */
  it.each(['C#.md', 'C#', 'C# tips', 'C#/x.md', 'C#/x', 'C #1', 'C#.pdf'])(
    '%j is a name with a `#`, and does not open C.md',
    async (path) => {
      const vault = installOpenVault(FILES);
      expect(
        (await contractErrorOf(obsidianOpenInUi, { path, failIfMissing: false })).data,
      ).toMatchObject({ reason: 'unopenable_path' });
      expect((await contractErrorOf(obsidianOpenInUi, { path })).data.reason).toBe('note_missing');
      expect(opens(vault)).toEqual([]);
    },
  );

  it.each([true, false])(
    'the hint for a name that could be a link gives the path that opens it, with failIfMissing=%s',
    async (failIfMissing) => {
      const vault = installOpenVault(FILES);
      const { data } = await contractErrorOf(obsidianOpenInUi, {
        path: 'N/Plan#Node.js',
        failIfMissing,
      });
      const { hint } = data.recovery as { hint: string };
      expect(hint).toContain("extension before the `#`: 'N/Plan.md#Node.js'");
      await runToolContract(obsidianOpenInUi, { path: 'N/Plan.md#Node.js', failIfMissing });
      expect(opens(vault)).toEqual(['N/Plan.md#Node.js']);
    },
  );

  it('leaves a file whose own name holds the `#` to the tools that can read it', async () => {
    const vault = installOpenVault([...FILES, 'N/Plan#Two.md']);
    for (const path of ['N/Plan#Two', 'N/Plan#Two.md']) {
      expect(
        (await contractErrorOf(obsidianOpenInUi, { path, failIfMissing: false })).data,
      ).toMatchObject({ reason: 'unopenable_path', path: 'N/Plan#Two.md' });
    }
    expect(opens(vault)).toEqual([]);
  });

  it.each([
    ['N/nope.md#Two', 'N/nope.md', true],
    ['N/nope.md#Two', 'N/nope.md', false],
    ['N/nope#^id', 'N/nope.md', false],
  ])(
    '%j creates nothing when its note is missing, and names %j, with failIfMissing=%s',
    async (path, note, failIfMissing) => {
      const vault = installOpenVault(FILES);

      const { code, data, message } = await contractErrorOf(obsidianOpenInUi, {
        path,
        failIfMissing,
      });

      expect({ code, reason: data.reason, path: data.path }).toEqual({
        code: JsonRpcErrorCode.NotFound,
        reason: 'note_missing',
        path: note,
      });
      expect(message).toBe(
        `Cannot open '${path}' — it links to a place in '${note}', which does not exist.`,
      );
      const { hint } = data.recovery as { hint: string };
      expect(hint).toBe(
        `Verify the path with obsidian_list_notes or obsidian_search_notes — or, if creation is intended, call again with the path '${note}' and failIfMissing: false.`,
      );
      expect(opens(vault)).toEqual([]);
      expect(vault.files()).toEqual(FILES.toSorted());
    },
  );

  it('suggests the file a link with another extension may have meant', async () => {
    installOpenVault(FILES);
    const { data } = await contractErrorOf(obsidianOpenInUi, { path: 'N/Plan.txt#Two' });
    expect(data).toMatchObject({ path: 'N/Plan.txt', suggestions: ['N/Plan.md'] });
    expect((data.recovery as { hint: string }).hint).toMatch(/^Did you mean: "N\/Plan\.md"\?/);
  });

  it('checks the read scope on the file, not on the link', async () => {
    const vault = installOpenVault(FILES, { config: { readPaths: ['n/plan.md'] } });
    const res = await runToolContract(obsidianOpenInUi, { path: 'N/Plan.md#Two' });
    expect(res.structuredContent).toMatchObject({ path: 'N/Plan.md', opened: true });
    expect(
      (await contractErrorOf(obsidianOpenInUi, { path: 'N/v1.2.md#Two', failIfMissing: false }))
        .data,
    ).toMatchObject({ reason: 'path_forbidden', path: 'N/v1.2.md' });
    expect(opens(vault)).toEqual(['N/Plan.md#Two']);
  });

  it('refuses a link into a denied file alike whether the file is there or not', async () => {
    const answers = [];
    for (const files of [['N/Plan.md', 'N/a.md'], ['N/a.md']]) {
      const vault = installOpenVault(files, { config: { denyPaths: ['n/plan.md'] } });
      answers.push(await contractErrorOf(obsidianOpenInUi, { path: 'N/Plan#Two' }));
      expect(opens(vault)).toEqual([]);
    }
    expect(answers[0]).toMatchObject({ data: { reason: 'path_forbidden', path: 'N/Plan.md' } });
    expect(answers[1]).toEqual(answers[0]);
  });
});

describe('obsidian_open_in_ui — an open Obsidian answers with another file', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** The error of a create that Obsidian answered some other way, once the wait for the file is over. */
  async function notCreated(path: string): Promise<ContractError> {
    const pending = contractErrorOf(obsidianOpenInUi, { path, failIfMissing: false });
    await vi.runAllTimersAsync();
    return await pending;
  }

  it.each([
    ['a file of the same name in another folder', ['Archive/new.md'], undefined, []],
    ['the default location for new notes', [], 'Landing', ['Landing/new.md']],
  ])(
    'fails not_created when the open went to %s',
    async (_label, files, newNoteFolder, created) => {
      const vault = installOpenVault(files, newNoteFolder ? { newNoteFolder } : {});

      expect(await notCreated('new.md')).toEqual({
        code: JsonRpcErrorCode.Conflict,
        message:
          "No file appeared at 'new.md'. Obsidian looks a name up across the whole vault, so it may have opened a file of that name in another folder. It also creates a path without a folder in its default location for new notes, and refuses some characters, such as a colon.",
        data: {
          path: 'new.md',
          reason: 'not_created',
          recovery: { hint: declaredRecovery('not_created') },
        },
      });
      expect(vault.files()).toEqual([...files, ...created]);
    },
  );

  it('waits for a file that takes a moment to appear', async () => {
    const vault = installOpenVault([], { openDelayMs: 1_500 });

    const pending = runToolContract(obsidianOpenInUi, {
      path: 'Inbox/new.md',
      failIfMissing: false,
    });
    await vi.runAllTimersAsync();

    expect((await pending).structuredContent).toEqual({
      path: 'Inbox/new.md',
      opened: true,
      createdIfMissing: true,
    });
    expect(vault.files()).toEqual(['Inbox/new.md']);
  });

  it('stops waiting when the caller cancels', async () => {
    installOpenVault([], { openDelayMs: 60_000 });
    const caller = new AbortController();
    const reason = new Error('caller gave up');
    const pending = rejectionOf<Error>(
      (async () =>
        obsidianOpenInUi.handler(
          obsidianOpenInUi.input.parse({ path: 'Inbox/new.md', failIfMissing: false }),
          createMockContext({ errors: obsidianOpenInUi.errors, signal: caller.signal }),
        ))(),
    );
    await vi.advanceTimersByTimeAsync(300);
    caller.abort(reason);
    expect(await pending).toBe(reason);
  });

  /** Once the open is sent, `answer` stands in for every look at the new file. */
  const looksFor = (vault: NoteVault, answer: (request: VaultRequest) => unknown) => {
    vault.before = (request) =>
      request.method === 'HEAD' && opens(vault).length > 0 ? answer(request) : undefined;
  };
  const failing = () => mockResponse(null, { status: 500 });
  const hanging = ({ signal }: VaultRequest) =>
    new Promise((_, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });

  it.each([
    ['fail', failing],
    ['hang', hanging],
  ])(
    'answers within 2 s when the looks for the new file %s, and says so',
    async (_label, answer) => {
      const vault = installOpenVault();
      looksFor(vault, answer);

      let done = false;
      const pending = runToolContract(obsidianOpenInUi, {
        path: 'Inbox/new.md',
        failIfMissing: false,
      });
      void pending.finally(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(done).toBe(true);

      const res = await pending;
      const notice =
        'Obsidian was asked to create and open `Inbox/new.md`, but the check for the new file failed, so `createdIfMissing` is what was asked for, not what was seen. Look for the file with obsidian_list_notes before relying on it.';
      expect(res.structuredContent).toEqual({
        path: 'Inbox/new.md',
        opened: true,
        createdIfMissing: true,
        notice,
      });
      expect(markdownText(textOf(res))).toContain(notice.replaceAll('`', ''));
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('gets over a look that fails when a later one finds the file', async () => {
    const vault = installOpenVault();
    let looks = 0;
    looksFor(vault, () => (++looks === 1 ? failing() : undefined));

    const pending = runToolContract(obsidianOpenInUi, {
      path: 'Inbox/new.md',
      failIfMissing: false,
    });
    await vi.runAllTimersAsync();

    expect((await pending).structuredContent).toEqual({
      path: 'Inbox/new.md',
      opened: true,
      createdIfMissing: true,
    });
  });

  it('is still not_created when a look fails and the last one finds no file', async () => {
    const vault = installOpenVault(['Archive/new.md']);
    let looks = 0;
    looksFor(vault, () => (++looks === 1 ? failing() : undefined));
    expect((await notCreated('new.md')).data.reason).toBe('not_created');
  });

  it('passes on the caller’s cancellation while a look hangs', async () => {
    const vault = installOpenVault();
    looksFor(vault, hanging);
    const caller = new AbortController();
    const reason = new Error('caller gave up');
    const pending = rejectionOf<Error>(
      (async () =>
        obsidianOpenInUi.handler(
          obsidianOpenInUi.input.parse({ path: 'Inbox/new.md', failIfMissing: false }),
          createMockContext({ errors: obsidianOpenInUi.errors, signal: caller.signal }),
        ))(),
    );
    await vi.advanceTimersByTimeAsync(300);
    caller.abort(reason);
    expect(await pending).toBe(reason);
  });
});

describe('obsidian_open_in_ui — paths Obsidian cannot open', () => {
  it.each([
    ['an existing file with `#` in its name', 'Lang/C#.md', ['Lang/C#.md'], '`#`'],
    ['an existing file under a folder with `#`', 'C# notes/x.md', ['C# notes/x.md'], '`#`'],
    ['a missing file with `#`', 'Lang/F#.md', ['Lang/C#.md'], '`#`'],
    ['a dot-file', 'Lang/.hidden.md', ['Lang/C#.md'], 'dot'],
    ['a missing file in a dot-folder', '.claude/x', ['Lang/C#.md'], 'dot'],
    ['an existing file without an extension', 'LICENSE', ['LICENSE'], 'extension'],
    ['one that has a `.md` twin', 'LICENSE', ['LICENSE', 'LICENSE.md'], 'extension'],
    ['one sent in another letter case', 'license', ['LICENSE'], 'extension'],
  ])('refuses %s before any open: %s', async (_label, path, files, named) => {
    const vault = installOpenVault(files, { config: { readOnly: true } });

    const error = await contractErrorOf(obsidianOpenInUi, { path, failIfMissing: false });

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'unopenable_path',
        recovery: { hint: declaredRecovery('unopenable_path') },
      },
    });
    expect(error.message).toMatch(/^Obsidian cannot open '/);
    expect(error.message).toContain(named);
    expect(opens(vault)).toEqual([]);
    expect(vault.files()).toEqual(files);
  });

  it('refuses an existing one with failIfMissing=true as well', async () => {
    const vault = installOpenVault(['Lang/C#.md']);
    expect((await contractErrorOf(obsidianOpenInUi, { path: 'Lang/C#.md' })).data).toMatchObject({
      reason: 'unopenable_path',
      path: 'Lang/C#.md',
    });
    expect(opens(vault)).toEqual([]);
  });

  it.each([
    ['Lang/F#.md', '`#`'],
    ['.claude/x.md', 'dot'],
  ])(
    'a missing %s is note_missing by default, with no advice to create it by opening',
    async (path, named) => {
      installOpenVault(['Lang/C.md']);
      const { data } = await contractErrorOf(obsidianOpenInUi, { path });
      expect(data.reason).toBe('note_missing');
      const { hint } = data.recovery as { hint: string };
      expect(hint).toContain(named);
      expect(hint).not.toContain('failIfMissing');
    },
  );
});

describe('obsidian_open_in_ui — path policy on the create-capable branch', () => {
  it.each([
    ['read-only mode', { readOnly: true }, 'Notes/ghost.md', 'read_only_mode'],
    [
      'a path outside OBSIDIAN_WRITE_PATHS',
      { writePaths: ['inbox'] },
      'Notes/ghost.md',
      'outside_write_paths',
    ],
    // The scope is one file, which the path as sent is and the created one is not.
    [
      'a created name outside OBSIDIAN_WRITE_PATHS',
      { writePaths: ['notes/ghost'] },
      'Notes/ghost',
      'outside_write_paths',
    ],
  ])('%s refuses the create and never issues the open', async (_label, config, path, subreason) => {
    const vault = installOpenVault(['Notes/other.md'], { config });

    expect(await contractErrorOf(obsidianOpenInUi, { path, failIfMissing: false })).toMatchObject({
      code: JsonRpcErrorCode.Forbidden,
      data: { reason: 'path_forbidden', subreason, op: 'write' },
    });
    expect(opens(vault)).toEqual([]);
  });

  it.each([[['Notes/secret.md']], [[]]])(
    'a path that stands for a denied note is refused, with %j in the vault',
    async (files) => {
      const vault = installOpenVault(files, { config: { denyPaths: ['notes/secret.md'] } });

      expect(
        await contractErrorOf(obsidianOpenInUi, { path: 'Notes/secret', failIfMissing: false }),
      ).toMatchObject({ data: { reason: 'path_forbidden' } });
      expect(opens(vault)).toEqual([]);
    },
  );

  it('read-only mode still opens a file that already exists', async () => {
    const vault = installOpenVault(['Notes/real.md'], { config: { readOnly: true } });

    const res = await runToolContract(obsidianOpenInUi, {
      path: 'Notes/real.md',
      failIfMissing: false,
    });

    expect(res.structuredContent).toEqual({
      path: 'Notes/real.md',
      opened: true,
      createdIfMissing: false,
    });
    expect(opens(vault)).toEqual(['Notes/real.md']);
  });

  it('creates inside OBSIDIAN_WRITE_PATHS', async () => {
    const vault = installOpenVault([], { config: { writePaths: ['inbox'] } });

    const res = await runToolContract(obsidianOpenInUi, {
      path: 'Inbox/new.md',
      failIfMissing: false,
    });

    expect(res.structuredContent).toMatchObject({ createdIfMissing: true });
    expect(vault.files()).toEqual(['Inbox/new.md']);
  });
});

describe('obsidian_open_in_ui — a new file under OBSIDIAN_READ_PATHS or OBSIDIAN_DENY_PATHS', () => {
  const DENY = { denyPaths: ['hidden'] };
  const READ = { readPaths: ['open', 'lonely.md', 'journal'] };
  const HIDDEN = ['Hidden/lonely.md', 'Hidden/Journal/2026.md'];

  /** The answer of one open with and without the hidden files, which have to be the same. */
  async function answers(path: string, config: object, opts?: { newNoteFolder?: string }) {
    const seen = [];
    for (const files of [['Open/a.md', ...HIDDEN], ['Open/a.md']]) {
      const vault = installOpenVault(files, { config, ...opts });
      const res = await runToolContract(obsidianOpenInUi, { path, failIfMissing: false });
      const answer = JSON.stringify([res.isError, res.structuredContent, res.content]);
      seen.push({
        res,
        vault,
        answer: answer.replaceAll(/request [\w-]+|"requestId":"[^"]+"/g, ''),
      });
    }
    const [present, absent] = seen as [(typeof seen)[0], (typeof seen)[0]];
    expect(present.answer).toBe(absent.answer);
    expect(present.vault.opened).toBe(absent.vault.opened);
    return present;
  }

  it.each([
    ['lonely.md', DENY, 'lonely.md'],
    ['lonely', DENY, 'lonely.md'],
    ['Journal/2026.md', DENY, 'Journal/2026.md'],
    ['Open/lonely.md', DENY, 'Open/lonely.md'],
    ['lonely.md', READ, 'lonely.md'],
    ['Journal/2026', READ, 'Journal/2026.md'],
    ['Open/Board.CANVAS', READ, 'Open/Board.canvas'],
    ['Open/View.base', DENY, 'Open/View.base'],
  ])('creates %j where the path says and opens it: %j', async (path, config, created) => {
    const { res, vault } = await answers(path, config, { newNoteFolder: 'Landing' });

    expect(res.structuredContent).toMatchObject({
      path: created,
      opened: true,
      createdIfMissing: true,
    });
    expect(vault.opened).toBe(created);
    expect(vault.text(created)).toBe('');
    expect(vault.files()).toEqual(['Open/a.md', ...HIDDEN, created].sort());
  });

  it('uses the folder the vault has, one without files included', async () => {
    for (const [path, created] of [
      ['open/new.md', 'Open/new.md'],
      ['archive/new.md', 'Archive/new.md'],
    ] as const) {
      const vault = installOpenVault(['Open/a.md'], { config: DENY, folders: ['Archive'] });
      const res = await runToolContract(obsidianOpenInUi, { path, failIfMissing: false });
      expect(res.structuredContent).toMatchObject({ path: created, createdIfMissing: true });
      expect(vault.opened).toBe(created);
      expect(vault.files()).toEqual(['Open/a.md', created].sort());
    }
  });

  it('never replaces a file that is on the disk under a name no listing shows', async () => {
    vi.useFakeTimers();
    try {
      const vault = installNoteVault(
        { 'Open/Straße.md': 'mine\n' },
        { config: DENY, plugin: '5.0.0' },
      );
      const pending = contractErrorOf(obsidianOpenInUi, {
        path: 'Open/STRASSE.md',
        failIfMissing: false,
      });
      await vi.runAllTimersAsync();
      expect(await pending).toMatchObject({
        message:
          "The disk already has a file that 'Open/STRASSE.md' reaches, and Obsidian does not list it under that name, so nothing was created or opened.",
        data: { reason: 'not_created', path: 'Open/STRASSE.md' },
      });
      expect(vault.text('Open/Straße.md')).toBe('mine\n');
      expect(opens(vault)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens a file another program created at the path in the meantime, and does not claim it', async () => {
    const vault = installOpenVault(['Open/a.md'], { config: DENY });
    vault.before = ({ method }) => {
      if (method === 'PUT') vault.outside('Open/new.md', 'theirs\n');
    };
    const res = await runToolContract(obsidianOpenInUi, {
      path: 'Open/new.md',
      failIfMissing: false,
    });
    expect(res.structuredContent).toEqual({
      path: 'Open/new.md',
      opened: true,
      createdIfMissing: false,
    });
    expect(vault.text('Open/new.md')).toBe('theirs\n');
  });

  it.each(['Open/block/x.md', 'heading/x.md', 'Open/frontmatter/x'])(
    'refuses %j as reserved_name, with advice that leads to neither write tool',
    async (path) => {
      const vault = installOpenVault(['Open/a.md'], { config: DENY });
      const { data } = await contractErrorOf(obsidianOpenInUi, { path, failIfMissing: false });
      expect(data.reason).toBe('reserved_name');
      const { hint } = data.recovery as { hint: string };
      expect(hint).toBe(declaredRecovery('reserved_name'));
      expect(hint).not.toMatch(/obsidian_(?:write|append|open)/);
      expect(opens(vault)).toEqual([]);
      expect(vault.files()).toEqual(['Open/a.md']);
    },
  );

  it('opens a file that is already there under such a name', async () => {
    const vault = installOpenVault(['Open/block/x.md'], { config: DENY });
    await runToolContract(obsidianOpenInUi, { path: 'Open/block/x.md', failIfMissing: false });
    expect(vault.opened).toBe('Open/block/x.md');
  });

  it('without a path list, Obsidian creates the file, a reserved name included', async () => {
    const vault = installOpenVault([], { config: { writePaths: ['open'] } });
    const res = await runToolContract(obsidianOpenInUi, {
      path: 'Open/block/x.md',
      failIfMissing: false,
    });
    expect(res.structuredContent).toMatchObject({
      path: 'Open/block/x.md',
      createdIfMissing: true,
    });
    expect(vault.log.some((request) => request.startsWith('PUT'))).toBe(false);
  });

  it.each([
    [
      'the open fails',
      ({ route }: VaultRequest) =>
        route.startsWith('/open/') ? mockResponse(null, { status: 503 }) : undefined,
    ],
    [
      'the look for it fails',
      ({ headers, method }: VaultRequest, vault: NoteVault) =>
        method === 'HEAD' && headers.has('accept') && vault.files().includes('Open/new.md')
          ? mockResponse(null, { status: 500 })
          : undefined,
    ],
  ])('says that the file was created when %s', async (_label, answer) => {
    vi.useFakeTimers();
    try {
      const vault = installOpenVault(['Open/a.md'], { config: DENY });
      vault.before = (request) => answer(request, vault);
      const pending = runToolContract(obsidianOpenInUi, {
        path: 'Open/new.md',
        failIfMissing: false,
      });
      await vi.runAllTimersAsync();
      const res = await pending;
      const notice =
        'Created `Open/new.md`, an empty file, but did not open it: the request to Obsidian failed, or Obsidian had not indexed the new file in time. Repeat the call to open it.';
      expect(res.structuredContent).toEqual({
        path: 'Open/new.md',
        opened: false,
        createdIfMissing: true,
        notice,
      });
      expect(markdownText(textOf(res))).toContain(notice.replaceAll('`', ''));
      expect(textOf(res)).toContain('**Created Open/new.md, not opened**');
      expect(vault.opened).toBeUndefined();

      vault.before = () => {};
      const again = await runToolContract(obsidianOpenInUi, {
        path: 'Open/new.md',
        failIfMissing: false,
      });
      expect(again.structuredContent).toMatchObject({ opened: true, createdIfMissing: false });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('obsidian_open_in_ui / the turn', () => {
  it('two opens that may create one file report one creation', async () => {
    installNoteVault();
    const results = await Promise.all(
      ['Inbox/new.md', 'Inbox/new'].map((path) =>
        runToolContract(obsidianOpenInUi, { path, failIfMissing: false }),
      ),
    );
    expect(
      results.map((r) => obsidianOpenInUi.output.parse(r.structuredContent).createdIfMissing),
    ).toEqual([true, false]);
  });

  it('an open that may create a file waits for a write to the file it would create', async () => {
    const vault = installNoteVault();
    const gate = Promise.withResolvers<void>();
    const held = vault.service.withTurn(createMockContext(), ['Inbox/new.md'], () => gate.promise);
    const pending = runToolContract(obsidianOpenInUi, { path: 'Inbox/new', failIfMissing: false });
    await new Promise((resolve) => setImmediate(resolve));
    expect(vault.log).toEqual([]);
    gate.resolve();
    await held;
    expect((await pending).structuredContent).toMatchObject({ path: 'Inbox/new.md' });
  });

  it('an open that never creates does not wait for a write to the note', async () => {
    const vault = installNoteVault({ 'N.md': 'x' });
    const gate = Promise.withResolvers<void>();
    const held = vault.service.withTurn(createMockContext(), ['N.md'], () => gate.promise);
    const res = await runToolContract(obsidianOpenInUi, { path: 'N.md' });
    expect(res.structuredContent).toMatchObject({ opened: true });
    gate.resolve();
    await held;
  });
});
