/**
 * @fileoverview Handler tests for obsidian_append_to_note. Covers the response
 * surface — `created` flagged when the whole-file POST silently upserted a new
 * file, and `previousSizeInBytes` / `currentSizeInBytes` read from upstream
 * HEADs around the write.
 * @module tests/tools/obsidian-append-to-note.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { obsidianAppendToNote } from '@/mcp-server/tools/definitions/obsidian-append-to-note.tool.js';
import {
  type DispatchOpts,
  type DynamicReply,
  documentMapV2,
  instructionOf,
  markdownText,
  noteJson,
  repeatKey,
  servePluginVersion,
  setupHarness,
} from '../helpers.js';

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

    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(404, '');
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
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(100));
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

  /** The case-variant listing runs only on a refused append; a catch-all records anything else. */
  it.each([
    ['a new path', 404],
    ['an existing exact-case note', 200],
  ])('sends HEAD, POST, HEAD and nothing else for %s', async (_label, headStatus) => {
    const pool = harness.current().pool;
    const seen: string[] = [];
    const record = (opts: DispatchOpts, statusCode: number): DynamicReply => {
      seen.push(`${opts.method} ${opts.path}`);
      return { statusCode, data: '', responseOptions: { headers: { 'content-length': '4' } } };
    };
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply((o) => record(o, headStatus));
    pool.intercept({ path: '/vault/Note.md', method: 'POST' }).reply((o) => record(o, 200));
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply((o) => record(o, 200));
    pool.intercept({ path: () => true }).reply((o) => record(o, 500));

    await obsidianAppendToNote.handler(
      obsidianAppendToNote.input.parse({
        target: { type: 'path', path: 'Note.md' },
        content: 'tail',
      }),
      createMockContext({ errors: obsidianAppendToNote.errors }),
    );

    expect(seen).toEqual(['HEAD /vault/Note.md', 'POST /vault/Note.md', 'HEAD /vault/Note.md']);
  });
});

/**
 * `Notes/case.md` exists; the caller appends to `Notes/Case.md`. On a
 * case-insensitive filesystem the HEAD answers 200 for the folded spelling and
 * Obsidian's `Vault.create` refuses the whole-file POST with HTTP 500 "File
 * already exists." (Local REST API 5.2.0). The real name comes from the
 * parent listing.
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
   * HEAD 200, the refused POST, then the parent listing — its files, or a
   * reply function for a listing that throws; returns the POST count.
   */
  function serve(listing: string[] | (() => never)): () => number {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Notes/Case.md', method: 'HEAD' }).reply(200, '', cl(7));
    let posts = 0;
    pool.intercept({ path: '/vault/Notes/Case.md', method: 'POST' }).reply(() => {
      posts++;
      return {
        statusCode: 500,
        data: { message: 'Internal Server Error\nFile already exists.', errorCode: 50000 },
      };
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
    expect(posts()).toBe(1);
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

    expect(posts()).toBe(1);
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

describe('obsidian_append_to_note (section)', () => {
  it('PATCHes a 2.0 append instruction on plugin v5.x and reports both sizes', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(200));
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
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(200));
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
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(200));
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
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(30));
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
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(200));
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
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(60));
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
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(200));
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

  it('throws note_missing when the pre-write HEAD shows the file does not exist', async () => {
    /** PATCH requires the file to exist — `getSize` enforces that up front
     * so we don't issue a doomed PATCH and surface a confusing upstream 404. */
    harness.current().pool.intercept({ path: '/vault/Gone.md', method: 'HEAD' }).reply(404, '');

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
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(40));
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
    pool.intercept({ path: '/vault/BrokenYaml.md', method: 'HEAD' }).reply(200, '', cl(40));
    servePluginVersion(pool, '5.6.0');
    pool.intercept({ path: '/vault/BrokenYaml.md', method: 'PATCH' }).reply(400, {
      errorCode: 40005,
      message: 'Document frontmatter could not be parsed.',
    });

    const res = await runToolContract(obsidianAppendToNote, {
      target: { type: 'path', path: 'BrokenYaml.md' },
      section: { type: 'frontmatter', target: 'tags' },
      content: '["x"]',
      contentType: 'json',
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
