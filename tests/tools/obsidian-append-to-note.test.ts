/**
 * @fileoverview Handler tests for obsidian_append_to_note. Covers the response
 * surface — `created` flagged when the whole-file POST silently upserted a new
 * file, `previousSizeInBytes` / `currentSizeInBytes` read from upstream around
 * the write, and a file already at the path kept whatever its spelling.
 * @module tests/tools/obsidian-append-to-note.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { obsidianAppendToNote } from '@/mcp-server/tools/definitions/obsidian-append-to-note.tool.js';
import {
  documentMapV2,
  instructionOf,
  markdownText,
  noteJson,
  repeatKey,
  servePluginVersion,
  setupHarness,
} from '../helpers.js';
import { installNoteVault } from '../note-vault.js';

const harness = setupHarness();

const cl = (n: number) => ({ headers: { 'content-length': String(n) } });

/** Recorded request headers keep the casing the service sent; read them by lower-cased key. */
const lowerKeys = (headers: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));

describe('obsidian_append_to_note (whole file)', () => {
  it('reports created:true with both sizes when the note did not exist', async () => {
    const pool = harness.current().pool;
    let seenMethod = '';
    let seenBody = '';

    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(404, '');
    pool.intercept({ path: '/vault/Note.md', method: 'POST' }).reply((opts) => {
      seenMethod = opts.method as string;
      seenBody = String(opts.body ?? '');
      return { statusCode: 200, data: '' };
    });
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(4));

    const out = await obsidianAppendToNote.handler(
      obsidianAppendToNote.input.parse({
        target: { type: 'path', path: 'Note.md' },
        content: 'tail',
      }),
      createMockContext({ errors: obsidianAppendToNote.errors }),
    );

    expect(seenMethod).toBe('POST');
    expect(seenBody).toBe('tail');
    expect(out).toEqual({
      path: 'Note.md',
      sectionTargeted: false,
      created: true,
      previousSizeInBytes: 0,
      currentSizeInBytes: 4,
    });
  });

  it('reports created:false with byte deltas when the note already existed', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(100));
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '');
    pool.intercept({ path: '/vault/Note.md', method: 'POST' }).reply(200, '');
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(150));

    const out = await obsidianAppendToNote.handler(
      obsidianAppendToNote.input.parse({
        target: { type: 'path', path: 'Note.md' },
        content: 'B'.repeat(50),
      }),
      createMockContext({ errors: obsidianAppendToNote.errors }),
    );

    expect(out).toEqual({
      path: 'Note.md',
      sectionTargeted: false,
      created: false,
      previousSizeInBytes: 100,
      currentSizeInBytes: 150,
    });
  });

  it.each([
    ['an existing exact-case note', { 'Notes/a.md': 'old' }, ['GET', 'HEAD', 'POST', 'HEAD']],
  ])('lists no folder for %s', async (_label, files, sent) => {
    const vault = installNoteVault(files);
    await runToolContract(obsidianAppendToNote, {
      target: { type: 'path', path: 'Notes/a.md' },
      content: 'tail',
    });
    expect(vault.log).toEqual(sent.map((method) => `${method} /vault/Notes/a.md`));
  });
});

/**
 * `Notes/case.md` exists; the caller appends to `Notes/Case.md`. On a
 * case-insensitive filesystem the raw read answers 200 for the folded spelling,
 * and the note-JSON HEAD, which asks the index, 404. The real name comes from
 * the parent listing.
 */
describe('obsidian_append_to_note (case variant on a case-insensitive filesystem)', () => {
  const textOf = (res: Awaited<ReturnType<typeof runToolContract>>) =>
    res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
  const errorOf = (res: Awaited<ReturnType<typeof runToolContract>>) =>
    (res.structuredContent as { error: { code: number; data: Record<string, unknown> } }).error;
  const contractRecovery = obsidianAppendToNote.errors?.find(
    (e) => e.reason === 'case_variant_exists',
  )?.recovery;

  const input = { target: { type: 'path' as const, path: 'Notes/Case.md' }, content: 'y' };

  /**
   * The raw read, the index's 404, the parent listing (its files, or a reply
   * function for one that throws), and a POST that would write; returns the
   * POST count.
   */
  function serve(listing: string[] | (() => never)): () => number {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Notes/Case.md', method: 'GET' }).reply(200, 'x'.repeat(7));
    pool.intercept({ path: '/vault/Notes/Case.md', method: 'HEAD' }).reply(404, '');
    let posts = 0;
    pool.intercept({ path: '/vault/Notes/Case.md', method: 'POST' }).reply(() => {
      posts++;
      return { statusCode: 204, data: '' };
    });
    const list = pool.intercept({ path: '/vault/Notes/', method: 'GET' });
    if (Array.isArray(listing)) list.reply(200, { files: listing });
    else list.reply(listing);
    return () => posts;
  }

  it('names the existing note on both surfaces', async () => {
    const posts = serve(['case.md', 'Other.md']);

    const res = await runToolContract(obsidianAppendToNote, input);

    expect(res.isError).toBe(true);
    expect(posts()).toBe(0);
    const error = errorOf(res);
    expect(error.code).toBe(JsonRpcErrorCode.Conflict);
    expect(error.data).toMatchObject({
      reason: 'case_variant_exists',
      path: 'Notes/Case.md',
      existingPath: 'Notes/case.md',
      recovery: { hint: contractRecovery },
    });
    const text = markdownText(textOf(res));
    expect(text).toContain("Note 'Notes/case.md' already exists");
    expect(text).toContain(contractRecovery);
    expect(text).not.toContain('Internal Server Error');
  });

  it('omits existingPath when no listed file matches ignoring case', async () => {
    const posts = serve(['Other.md']);

    const res = await runToolContract(obsidianAppendToNote, input);

    expect(posts()).toBe(0);
    const { data } = errorOf(res);
    expect(data).toMatchObject({ reason: 'case_variant_exists', path: 'Notes/Case.md' });
    expect(Object.hasOwn(data, 'existingPath')).toBe(false);
  });

  it('propagates a cancellation during the folder listing', async () => {
    const controller = new AbortController();
    const cancelled = Object.assign(new Error('aborted'), { name: 'AbortError' });
    serve(() => {
      controller.abort();
      throw cancelled;
    });

    const call = obsidianAppendToNote.handler(
      obsidianAppendToNote.input.parse(input),
      createMockContext({ signal: controller.signal, errors: obsidianAppendToNote.errors }),
    );

    await expect(call).rejects.toBe(cancelled);
  });
});

describe.each(['5.6.0', '5.4.0', '5.0.0'] as const)(
  'obsidian_append_to_note / a file already at the path — plugin %s',
  (plugin) => {
    const append = (path: string, content = 'added') =>
      runToolContract(obsidianAppendToNote, { target: { type: 'path', path }, content });
    const writes = (vault: ReturnType<typeof installNoteVault>) =>
      vault.requests.filter(({ method }) => method !== 'GET' && method !== 'HEAD');

    it.each([
      ['the file name', 'Notes/Plan.md', 'Notes/plan.md'],
      ['a folder name', 'Notes/Plan.md', 'notes/Plan.md'],
      ['a name without a media type', 'Notes/LICENSE', 'Notes/license'],
      ['its accent encoding', 'Notes/Zo\u00eb.md', 'Notes/Zoe\u0308.md'],
      ['a no-break space', 'Notes/To do.md', 'Notes/To\u00a0do.md'],
    ])(
      'refuses another spelling of the file, by %s, before sending anything',
      async (_by, held, asked) => {
        const vault = installNoteVault({ [held]: 'first\n' }, { plugin });
        const res = await append(asked);
        expect(res.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.Conflict,
            data: { reason: 'case_variant_exists', path: asked, existingPath: held },
          },
        });
        expect(JSON.stringify(res.content)).toContain(held);
        expect(writes(vault)).toEqual([]);
        expect(vault.text(held)).toBe('first\n');
      },
    );

    it('refuses a file no listing shows under a matching name, and names none', async () => {
      const vault = installNoteVault({ 'Notes/Stra\u00dfe.md': 'first\n' }, { plugin });
      const res = await append('Notes/STRASSE.md');
      const { data } = (res.structuredContent as { error: { data: Record<string, unknown> } })
        .error;
      expect(data).toMatchObject({ reason: 'case_variant_exists', path: 'Notes/STRASSE.md' });
      expect(Object.hasOwn(data, 'existingPath')).toBe(false);
      expect(writes(vault)).toEqual([]);
    });

    it.each([
      ['Notes/.hidden.md', 'first\n', 'first\nadded'],
      ['.claude/CLAUDE.md', 'first', 'first\nadded'],
      ['.gitignore', '\ufefffirst\n', '\ufefffirst\nadded'],
    ])('adds to %s, which Obsidian does not index', async (path, held, text) => {
      const vault = installNoteVault({ [path]: held }, { plugin });
      const res = await append(path);
      expect(vault.text(path)).toBe(text);
      expect(res.structuredContent).toMatchObject({
        path,
        created: false,
        previousSizeInBytes: Buffer.byteLength(held),
        currentSizeInBytes: Buffer.byteLength(text),
      });
    });
  },
);

describe('obsidian_append_to_note / a file the append creates', () => {
  it('is reported as the vault spells its folder when that had no file to be listed by', async () => {
    const vault = installNoteVault({}, { folders: ['Archive/Sub'] });
    const res = await append('archive/sub/b.md');
    expect(res.structuredContent).toMatchObject({ path: 'Archive/Sub/b.md', created: true });
    expect(noticeOf(res)).toMatch(
      /^The path `archive\/sub\/b\.md` became `Archive\/Sub\/b\.md`.+it also keeps the file as `archive\/sub\/b\.md`/,
    );
    expect(vault.files()).toEqual(['Archive/Sub/b.md']);
  });

  it('goes in the folder as the vault spells it, and says so', async () => {
    const vault = installNoteVault({ 'Archive/a.md': 'x' });
    const res = await append('archive/b.md');
    expect(res.structuredContent).toMatchObject({
      path: 'Archive/b.md',
      created: true,
      currentSizeInBytes: 1,
    });
    expect(noticeOf(res)).toContain('The path `archive/b.md` became `Archive/b.md`');
    expect(JSON.stringify(res.content)).toContain('became `Archive/b.md`');
    expect(vault.log).toContain('POST /vault/Archive/b.md');
  });

  const append = (path: string, content = 'x') =>
    runToolContract(obsidianAppendToNote, { target: { type: 'path', path }, content });
  const noticeOf = (res: Awaited<ReturnType<typeof append>>) =>
    (res.structuredContent as { notice?: string }).notice;

  it('names the .md path on both surfaces when the name has no extension', async () => {
    installNoteVault({ 'Ideas/Roadmap.md': 'theirs' });
    const res = await append('Ideas/Release v1.2');
    expect(res.structuredContent).toMatchObject({ path: 'Ideas/Release v1.2', created: true });
    expect(noticeOf(res)).toContain('write it to `Ideas/Release v1.2.md`');
    expect(JSON.stringify(res.content)).toContain('write it to `Ideas/Release v1.2.md`');
  });

  it('gives no notice for a file that was already there, or for a name with an extension', async () => {
    const vault = installNoteVault({ LICENSE: 'MIT' });
    expect(noticeOf(await append('LICENSE'))).toBeUndefined();
    expect(noticeOf(await append('data.csv'))).toBeUndefined();
    expect(vault.log.filter((line) => line.endsWith('/'))).toEqual([]);
  });

  it.each(['5.6.0', '5.4.0', '5.0.0'] as const)(
    'is found again under the path it reports — plugin %s',
    async (plugin) => {
      const vault = installNoteVault({}, { plugin });
      const res = await append('Notes/9.41\u202fAM.md', 'one');
      expect(res.structuredContent).toMatchObject({
        path: 'Notes/9.41 AM.md',
        created: true,
        currentSizeInBytes: 3,
      });
      await append('Notes/9.41 AM.md', 'two');
      expect(vault.text('Notes/9.41 AM.md')).toBe('one\ntwo');
    },
  );
});

describe('obsidian_append_to_note / a new file under a name the plugin reads as a section', () => {
  const append = (path: string) =>
    runToolContract(obsidianAppendToNote, { target: { type: 'path', path }, content: 'x' });
  const recovery = obsidianAppendToNote.errors?.find((e) => e.reason === 'reserved_name')?.recovery;

  it('is refused, naming the folder at fault', async () => {
    installNoteVault();
    const res = await append('Docs/block/a.md');
    expect(res.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        message: expect.stringContaining("'block'"),
        data: { path: 'Docs/block/a.md', reason: 'reserved_name', recovery: { hint: recovery } },
      },
    });
    expect(recovery).toContain('obsidian_open_in_ui');
    expect(markdownText((res.content[0] as { text: string }).text)).toContain(recovery);
  });

  it('is appended to once it exists, as the recovery says', async () => {
    const vault = installNoteVault({ 'Docs/block/a.md': '' });
    expect((await append('Docs/block/a.md')).isError).toBeFalsy();
    expect(vault.text('Docs/block/a.md')).toContain('x');
  });
});

describe('obsidian_append_to_note / a create that meets another writer', () => {
  it.each(['5.6.0', '5.4.0'] as const)(
    'names a note that appears under another spelling after the check, and keeps it — plugin %s',
    async (plugin) => {
      const vault = installNoteVault({}, { plugin });
      vault.before = ({ method }) => {
        if (method === 'POST') vault.outside('Notes/A.md', 'theirs');
      };
      const res = await runToolContract(obsidianAppendToNote, {
        target: { type: 'path', path: 'Notes/a.md' },
        content: 'mine',
      });
      expect(res.structuredContent).toMatchObject({
        error: { data: { reason: 'case_variant_exists', existingPath: 'Notes/A.md' } },
      });
      expect(vault.text('Notes/A.md')).toBe('theirs');
    },
  );
});

describe('obsidian_append_to_note / a file written back whole', () => {
  it('fails conflict, on both surfaces, when another program keeps changing it', async () => {
    const vault = installNoteVault({ '.gitignore': 'a\n' });
    let n = 0;
    vault.before = ({ method }) => {
      if (method === 'PUT') vault.outside('.gitignore', `theirs ${n++}\n`);
    };
    const res = await runToolContract(obsidianAppendToNote, {
      target: { type: 'path', path: '.gitignore' },
      content: 'dist',
    });
    const declared = obsidianAppendToNote.errors?.find((e) => e.reason === 'conflict');
    expect(declared).toBeDefined();
    expect(res.structuredContent).toMatchObject({
      error: { data: { reason: 'conflict', recovery: { hint: declared?.recovery } } },
    });
    expect(JSON.stringify(res.content)).toContain('nothing was written');
    expect(vault.text('.gitignore')).toMatch(/^theirs \d\n$/);
  });

  it('keeps the byte-order mark of a file that is not a note', async () => {
    const vault = installNoteVault({ 'data.csv': '\ufeffa,b\n' });
    const res = await runToolContract(obsidianAppendToNote, {
      target: { type: 'path', path: 'data.csv' },
      content: '1,2',
    });
    expect(vault.text('data.csv')).toBe('\ufeffa,b\n1,2');
    expect(res.structuredContent).toMatchObject({ previousSizeInBytes: 7, currentSizeInBytes: 10 });
  });
});

describe('obsidian_append_to_note (section)', () => {
  it('PATCHes a 2.0 append instruction on plugin v5.x and reports both sizes', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(200));
    servePluginVersion(pool, '5.2.0');
    pool
      .intercept({ path: '/vault/Note.md', method: 'GET' })
      .reply(200, documentMapV2({ Daily: {} }));
    pool
      .intercept({ path: '/vault/Note.md', method: 'GET' })
      .reply(200, noteJson('Note.md', '# Daily\nNotes for today.\n'));

    let instruction: Record<string, unknown> = {};
    pool.intercept({ path: '/vault/Note.md', method: 'PATCH' }).reply((opts) => {
      instruction = instructionOf(opts);
      return { statusCode: 200, data: '' };
    });
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(218));

    const out = await obsidianAppendToNote.handler(
      obsidianAppendToNote.input.parse({
        target: { type: 'path', path: 'Note.md' },
        section: { type: 'heading', target: 'Daily' },
        content: '- new task',
        createTargetIfMissing: true,
      }),
      createMockContext({ errors: obsidianAppendToNote.errors }),
    );

    expect(instruction).toEqual({
      targetType: 'heading',
      target: ['Daily'],
      operation: 'append',
      content: '- new task',
      createTargetIfMissing: true,
      rejectIfContentPreexists: true,
    });
    expect(out).toEqual({
      path: 'Note.md',
      sectionTargeted: true,
      sectionTarget: 'Daily',
      created: false,
      previousSizeInBytes: 200,
      currentSizeInBytes: 218,
    });
  });

  it('PATCHes with 1.x headers on plugin v4.x', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(200));
    servePluginVersion(pool, '4.2.0');
    pool
      .intercept({ path: '/vault/Note.md', method: 'GET' })
      .reply(200, { headings: ['Daily'], blocks: [], frontmatterFields: [] });
    pool
      .intercept({ path: '/vault/Note.md', method: 'GET' })
      .reply(200, noteJson('Note.md', '# Daily\n- monday\n'));

    let seenHeaders: Record<string, string> = {};
    let seenBody = '';
    pool.intercept({ path: '/vault/Note.md', method: 'PATCH' }).reply((opts) => {
      seenHeaders = lowerKeys(opts.headers);
      seenBody = opts.body ?? '';
      return { statusCode: 200, data: '' };
    });
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(218));

    const out = await obsidianAppendToNote.handler(
      obsidianAppendToNote.input.parse({
        target: { type: 'path', path: 'Note.md' },
        section: { type: 'heading', target: 'Daily' },
        content: '- new task',
        createTargetIfMissing: true,
      }),
      createMockContext({ errors: obsidianAppendToNote.errors }),
    );

    expect(seenHeaders.operation).toBe('append');
    expect(seenHeaders['create-target-if-missing']).toBe('true');
    expect(seenHeaders['reject-if-content-preexists']).toBe('true');
    expect(seenBody).toBe('- new task\n');
    expect(out).toEqual({
      path: 'Note.md',
      sectionTargeted: true,
      sectionTarget: 'Daily',
      created: false,
      previousSizeInBytes: 200,
      currentSizeInBytes: 218,
    });
  });

  /**
   * Regression for the read/write locator asymmetry: a bare leaf that reads
   * fine through `format: "section"` must reach the same heading on a write,
   * and the response must say which locator the append actually landed on.
   */
  it('expands a bare heading leaf to its full path and reports the resolved target', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(200));
    servePluginVersion(pool, '5.2.0');
    pool
      .intercept({ path: '/vault/Note.md', method: 'GET' })
      .reply(200, documentMapV2({ Sandbox: { 'Section A': {} } }));
    pool
      .intercept({ path: '/vault/Note.md', method: 'GET' })
      .reply(200, noteJson('Note.md', '# Sandbox\n## Section A\n- old task\n'));

    let seenTarget: unknown;
    pool.intercept({ path: '/vault/Note.md', method: 'PATCH' }).reply((opts) => {
      seenTarget = instructionOf(opts).target;
      return { statusCode: 200, data: '' };
    });
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(212));

    const out = await obsidianAppendToNote.handler(
      obsidianAppendToNote.input.parse({
        target: { type: 'path', path: 'Note.md' },
        section: { type: 'heading', target: 'Section A' },
        content: '- new task',
      }),
      createMockContext({ errors: obsidianAppendToNote.errors }),
    );

    expect(seenTarget).toEqual(['Sandbox', 'Section A']);
    expect(out.sectionTarget).toBe('Sandbox::Section A');
  });

  /**
   * Plugin v5.x separates a plain heading append from the section's content by
   * a blank line; a list item appended to a section ending in a list goes out
   * as a `within` splice on that list instead, so the list stays tight.
   */
  it('continues the list a section ends with, on both surfaces (plugin v5.x)', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(30));
    servePluginVersion(pool, '5.2.0');
    pool
      .intercept({ path: '/vault/Note.md', method: 'GET' })
      .reply(200, documentMapV2({ Log: { Today: {} } }));
    pool
      .intercept({ path: '/vault/Note.md', method: 'GET' })
      .reply(200, noteJson('Note.md', '# Log\n## Today\n- one\n- two\n'));
    let instruction: Record<string, unknown> = {};
    pool.intercept({ path: '/vault/Note.md', method: 'PATCH' }).reply((opts) => {
      instruction = instructionOf(opts);
      return { statusCode: 200, data: '' };
    });
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(38));

    const res = await runToolContract(obsidianAppendToNote, {
      target: { type: 'path', path: 'Note.md' },
      section: { type: 'heading', target: 'Today' },
      content: '- three\n',
      createTargetIfMissing: true,
    });

    expect(instruction).toEqual({
      targetType: 'heading',
      target: ['Log', 'Today'],
      operation: 'append',
      scope: 'content',
      within: -1,
      content: '\n- three',
      rejectIfContentPreexists: true,
    });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toEqual({
      path: 'Note.md',
      sectionTargeted: true,
      sectionTarget: 'Log::Today',
      created: false,
      previousSizeInBytes: 30,
      currentSizeInBytes: 38,
    });
    const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('Section targeted:* true → Log::Today');
    expect(text).toMatch(/Size:\*?\s*30 → 38 bytes/);
  });

  it('rejects a root-level heading that repeats in the note without appending', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(200));
    // # Daily / - monday / # Daily / - tuesday
    servePluginVersion(pool, '5.2.0');
    pool
      .intercept({ path: '/vault/Note.md', method: 'GET' })
      .reply(200, documentMapV2({ Daily: {}, [repeatKey('Daily', 1)]: {} }));
    // No PATCH intercept — a write here would surface "No mock intercept".

    await expect(
      obsidianAppendToNote.handler(
        obsidianAppendToNote.input.parse({
          target: { type: 'path', path: 'Note.md' },
          section: { type: 'heading', target: 'Daily' },
          content: '- new task',
        }),
        createMockContext({ errors: obsidianAppendToNote.errors }),
      ),
    ).rejects.toMatchObject({
      data: { reason: 'ambiguous_section', candidates: ['Daily', 'Daily'] },
    });
  });

  it('refuses a section append below a repeated link definition, on both surfaces, before any PATCH', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(60));
    servePluginVersion(pool, '5.2.0');
    pool
      .intercept({ path: '/vault/Note.md', method: 'GET' })
      .reply(200, documentMapV2({ Daily: {}, Next: {} }));
    pool
      .intercept({ path: '/vault/Note.md', method: 'GET' })
      .reply(200, noteJson('Note.md', '- [ref_1]: /a\n\n[REF_1]: /b\n\n# Daily\n- a\n# Next\n'));
    // No PATCH intercept — a write here would surface "No mock intercept".

    const res = await runToolContract(obsidianAppendToNote, {
      target: { type: 'path', path: 'Note.md' },
      section: { type: 'heading', target: 'Daily' },
      content: '- b',
    });

    expect(res.isError).toBe(true);
    const { error } = res.structuredContent as {
      error: { code: number; data: Record<string, unknown> };
    };
    expect(error.code).toBe(JsonRpcErrorCode.Conflict);
    expect(error.data).toMatchObject({
      reason: 'repeated_link_definition',
      path: 'Note.md',
      label: 'REF_1',
      line: 3,
      recovery: { hint: expect.stringContaining('obsidian_replace_in_note') },
    });
    const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('defines the link label `[REF_1]` a second time');
    expect(text).toContain('reason repeated_link_definition');
  });

  it('rejects a heading that would leave the section as heading_outside_section on both surfaces (plugin v5.x)', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(200));
    servePluginVersion(pool, '5.2.0');
    pool
      .intercept({ path: '/vault/Note.md', method: 'GET' })
      .reply(200, documentMapV2({ Daily: { Tasks: {} } }));
    pool
      .intercept({ path: '/vault/Note.md', method: 'GET' })
      .reply(200, noteJson('Note.md', '# Daily\n## Tasks\n- a\n'));
    // No PATCH intercept — a write here would surface "No mock intercept".

    const res = await runToolContract(obsidianAppendToNote, {
      target: { type: 'path', path: 'Note.md' },
      section: { type: 'heading', target: 'Daily::Tasks' },
      content: '## Notes\ntext',
    });

    expect(res.isError).toBe(true);
    const { error } = res.structuredContent as {
      error: { code: number; data: { reason: string; recovery: { hint: string } } };
    };
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data.reason).toBe('heading_outside_section');
    expect(error.data.recovery.hint).toContain("obsidian_append_to_note with `section: 'Daily'`");
    const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain("Heading '## Notes' in the content is level 2");
    expect(text).toContain('heading_outside_section');
  });

  it('throws note_missing when the first read shows the file does not exist', async () => {
    /** PATCH requires the file to exist — `readForWrite` enforces that up front
     * so we don't issue a doomed PATCH and surface a confusing upstream 404. */
    harness.current().pool.intercept({ path: '/vault/Gone.md', method: 'GET' }).reply(404, '');

    await expect(
      obsidianAppendToNote.handler(
        obsidianAppendToNote.input.parse({
          target: { type: 'path', path: 'Gone.md' },
          section: { type: 'heading', target: 'Daily' },
          content: 'x',
        }),
        createMockContext({ errors: obsidianAppendToNote.errors }),
      ),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ reason: 'note_missing' }),
    });
  });

  it('refuses createTargetIfMissing under a repeated ancestor on both surfaces before any PATCH', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(40));
    servePluginVersion(pool, '5.2.0');
    pool
      .intercept({ path: '/vault/Note.md', method: 'GET' })
      .reply(200, documentMapV2({ H: {}, [repeatKey('H', 1)]: {} }));

    const res = await runToolContract(obsidianAppendToNote, {
      target: { type: 'path', path: 'Note.md' },
      section: { type: 'heading', target: 'H::New' },
      content: 'y',
      createTargetIfMissing: true,
    });

    expect(res.isError).toBe(true);
    const { error } = res.structuredContent as {
      error: { code: number; data: { candidates: string[]; path: string; reason: string } };
    };
    expect(error.code).toBe(JsonRpcErrorCode.Conflict);
    expect(error.data).toMatchObject({
      path: 'Note.md',
      reason: 'ambiguous_section',
      candidates: ['H', 'H'],
    });
    const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('reason ambiguous_section');
    expect(text).not.toContain('\u{FC750}');
  });
});

describe('obsidian_append_to_note / format()', () => {
  it('renders Created banner, size delta, and divergence hint when created:true', () => {
    const blocks = obsidianAppendToNote.format!({
      path: 'New.md',
      sectionTargeted: false,
      created: true,
      previousSizeInBytes: 0,
      currentSizeInBytes: 12,
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('**Created New.md**');
    expect(text).toContain('did not exist before');
    expect(text).toMatch(/Size:\*?\s*0 → 12 bytes/);
    expect(text).toMatch(/Created:\*?\s*true/);
    expect(text).toMatch(/Section targeted:\*?\s*false/);
  });

  it('renders Appended banner and size delta when created:false', () => {
    const blocks = obsidianAppendToNote.format!({
      path: 'Existing.md',
      sectionTargeted: false,
      created: false,
      previousSizeInBytes: 100,
      currentSizeInBytes: 151,
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('**Appended to Existing.md**');
    expect(text).not.toContain('did not exist before');
    expect(text).toMatch(/Size:\*?\s*100 → 151 bytes/);
    expect(text).toMatch(/Created:\*?\s*false/);
  });

  it('renders the section branch with the resolved section target and real sizes', () => {
    const blocks = obsidianAppendToNote.format!({
      path: 'Daily.md',
      sectionTargeted: true,
      sectionTarget: 'Sandbox::Section A',
      created: false,
      previousSizeInBytes: 200,
      currentSizeInBytes: 218,
    });
    expect((blocks[0] as { text: string }).text).toBe(
      [
        '**Appended to Daily.md**',
        '*Size:* 200 → 218 bytes',
        '*Created:* false',
        '*Section targeted:* true → Sandbox::Section A',
      ].join('\n'),
    );
  });
});

describe('obsidian_append_to_note / frontmatter_invalid on upstream HTTP 400 errorCode 40005 (#195)', () => {
  it('surfaces frontmatter_invalid with declared recovery on section append', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/BrokenYaml.md', method: 'GET' }).reply(200, 'x'.repeat(40));
    servePluginVersion(pool, '5.6.0');
    pool
      .intercept({ path: '/vault/BrokenYaml.md', method: 'GET' })
      .reply(200, noteJson('BrokenYaml.md', '---\na: [\n---\na block ^b\n'));
    pool.intercept({ path: '/vault/BrokenYaml.md', method: 'PATCH' }).reply(400, {
      errorCode: 40005,
      message: 'Document frontmatter could not be parsed.',
    });

    const res = await runToolContract(obsidianAppendToNote, {
      target: { type: 'path', path: 'BrokenYaml.md' },
      section: { type: 'block', target: 'b' },
      content: 'x',
    });

    expect(res.isError).toBe(true);
    const declared = obsidianAppendToNote.errors?.find((e) => e.reason === 'frontmatter_invalid');
    expect(declared).toBeDefined();
    const { error } = res.structuredContent as {
      error: { code: number; message: string; data: Record<string, unknown> };
    };
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data).toMatchObject({
      path: 'BrokenYaml.md',
      reason: 'frontmatter_invalid',
      recovery: { hint: declared!.recovery },
    });
    const text = markdownText(
      res.content.map((b) => (b as { text?: string }).text ?? '').join('\n'),
    );
    expect(text).toContain(declared!.recovery);
    expect(text).not.toContain('Document frontmatter could not be parsed.');
  });
});

describe.each(['5.6.0', '5.4.0'] as const)(
  'obsidian_append_to_note / calls sharing a note — plugin %s',
  (plugin) => {
    it('two appends that both find no file create it once, and the second adds to it', async () => {
      const vault = installNoteVault({}, { plugin });
      const results = await Promise.all(
        ['one\n', 'two\n'].map((content) =>
          runToolContract(obsidianAppendToNote, {
            target: { type: 'path', path: 'N.md' },
            content,
          }),
        ),
      );
      expect(results.map((r) => r.structuredContent)).toMatchObject([
        { created: true, previousSizeInBytes: 0, currentSizeInBytes: 4 },
        { created: false, previousSizeInBytes: 4, currentSizeInBytes: 8 },
      ]);
      expect(vault.text('N.md')).toBe('one\ntwo\n');
    });

    it('two section appends report sizes that follow on from each other', async () => {
      installNoteVault({ 'N.md': '---\nz: 0\n---\n' }, { plugin });
      const results = await Promise.all(
        ['a', 'b'].map((key) =>
          runToolContract(obsidianAppendToNote, {
            target: { type: 'path', path: 'N.md' },
            section: { type: 'frontmatter', target: key },
            content: '"1"',
            contentType: 'json',
            createTargetIfMissing: true,
          }),
        ),
      );
      expect(results.map((r) => r.structuredContent)).toMatchObject([
        { previousSizeInBytes: 13, currentSizeInBytes: 20 },
        { previousSizeInBytes: 20, currentSizeInBytes: 27 },
      ]);
    });
  },
);

describe('obsidian_append_to_note / a frontmatter section', () => {
  const NOTE = '---\n# by hand\nzip: 02134\nstatus: [007, x] # two\n---\nbody\n';
  const append = (target: string, createTargetIfMissing = false) =>
    runToolContract(obsidianAppendToNote, {
      target: { type: 'path', path: 'N.md' },
      section: { type: 'frontmatter', target },
      content: '["y"]',
      contentType: 'json',
      createTargetIfMissing,
    });

  it('adds the entry again on a repeat, and leaves every other byte alone', async () => {
    const vault = installNoteVault({ 'N.md': NOTE });
    await append('status');
    const res = await append('status');
    expect(vault.text('N.md')).toBe(NOTE.replace('x]', 'x, y, y]'));
    expect(res.structuredContent).toEqual({
      path: 'N.md',
      sectionTargeted: true,
      sectionTarget: 'status',
      created: false,
      previousSizeInBytes: 60,
      currentSizeInBytes: 63,
    });
    expect(vault.log.some((line) => line.startsWith('PATCH'))).toBe(false);
  });

  it('notes a name that differs only in letter case beside the property it created', async () => {
    installNoteVault({ 'N.md': NOTE });
    const res = await append('Status', true);
    const notice =
      'The note also has `status`, which differs only in letter case. Names match exactly, so `Status` is a separate property. If one was meant, delete the other with `obsidian_manage_frontmatter`.';
    expect(res.structuredContent).toMatchObject({ sectionTarget: 'Status', notice });
    expect(res.content.map((b) => (b as { text?: string }).text ?? '').join('\n')).toContain(
      notice,
    );
  });

  it.each([
    ['section_target_missing', 'Status', "it has 'status', which differs only in letter case."],
    ['patch_rejected', 'zip', 'The value cannot be merged'],
    ['conflict', 'status', 'Another program kept changing N.md'],
  ])('fails %s with its declared recovery, and writes nothing', async (reason, key, message) => {
    const vault = installNoteVault({ 'N.md': NOTE });
    let n = 0;
    if (reason === 'conflict') {
      vault.before = ({ method }) => {
        if (method === 'PUT') vault.outside('N.md', `---\nstatus: [${++n}]\n---\n`);
      };
    }
    const res = await append(key);
    const { error } = res.structuredContent as {
      error: { message: string; data: Record<string, unknown> };
    };
    const hint = obsidianAppendToNote.errors?.find((e) => e.reason === reason)?.recovery;
    expect(error.data).toEqual({ path: 'N.md', reason, recovery: { hint } });
    expect(error.message).toContain(message);
    expect(vault.text('N.md')).toBe(reason === 'conflict' ? '---\nstatus: [4]\n---\n' : NOTE);
  });
});

describe('obsidian_append_to_note / a block whose ID the note has in another letter case', () => {
  it('says that a link to the ID opens the other block', async () => {
    const vault = installNoteVault({ 'N.md': '- a\n  - b ^x\n\nc ^X\n' });
    const res = await runToolContract(obsidianAppendToNote, {
      target: { type: 'path', path: 'N.md' },
      section: { type: 'block', target: 'x' },
      content: ' d',
    });
    const notice = expect.stringContaining('while a link to the ID opens the last one');
    expect(vault.text('N.md')).toMatch(/^- a\n {2}- b[\s\S]*d[\s\S]*\n\nc \^X\n$/);
    expect(res.structuredContent).toEqual({
      path: 'N.md',
      sectionTargeted: true,
      sectionTarget: 'x',
      created: false,
      previousSizeInBytes: 19,
      currentSizeInBytes: vault.text('N.md')?.length,
      notice,
    });
    expect(res.content.map((b) => (b as { text?: string }).text ?? '').join('\n')).toEqual(notice);
  });
});

describe('obsidian_append_to_note / `contentType: "json"` with content that is not JSON', () => {
  it('fails `json_invalid`, saying how to write the value', async () => {
    const vault = installNoteVault({ 'N.md': '---\nstatus: a\n---\n' });
    const res = await runToolContract(obsidianAppendToNote, {
      target: { type: 'path', path: 'N.md' },
      content: 'draft',
      contentType: 'json',
    });
    const hint = obsidianAppendToNote.errors?.find((e) => e.reason === 'json_invalid')?.recovery;
    expect(hint).toContain('`"\\"draft\\""`');
    expect(res.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        message: '`content` is not valid JSON, so nothing was written.',
        data: { path: 'N.md', reason: 'json_invalid', recovery: { hint } },
      },
    });
    expect(vault.text('N.md')).toBe('---\nstatus: a\n---\n');
  });
});
