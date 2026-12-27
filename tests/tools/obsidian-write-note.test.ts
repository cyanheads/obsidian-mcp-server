/**
 * @fileoverview Handler tests for obsidian_write_note (whole-file PUT and
 * section-targeted PATCH). Covers the response surface — `created` derived
 * from the pre-write HEAD, `previousSizeInBytes` and `currentSizeInBytes`
 * read from upstream HEADs around the write.
 * @module tests/tools/obsidian-write-note.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { obsidianAppendToNote } from '@/mcp-server/tools/definitions/obsidian-append-to-note.tool.js';
import { obsidianWriteNote } from '@/mcp-server/tools/definitions/obsidian-write-note.tool.js';
import {
  documentMapV2,
  type HeadingTree,
  instructionOf,
  markdownText,
  mockResponse,
  noteJson,
  repeatKey,
  servePluginVersion,
  setupHarness,
} from '../helpers.js';
import { installNoteVault } from '../note-vault.js';

const harness = setupHarness();

const cl = (n: number) => ({ headers: { 'content-length': String(n) } });

/**
 * Recorded request headers keep the casing the service sent, so lower-case
 * every key before reading one — an absent-header assertion against a single
 * spelling would pass whatever casing the header actually went out in.
 */
const lowerKeys = (headers: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));

/** `tree` as ATX heading lines, one level per nesting depth, repeat suffixes dropped. */
function noteFor(tree: HeadingTree, depth = 1): string {
  return Object.entries(tree)
    .map(([key, children]) => {
      const text = key.replace(/\u{FC750}[\u{F6440}-\u{F644F}]+$/u, '');
      return `${'#'.repeat(depth)} ${text}\nbody\n${noteFor(children, depth + 1)}`;
    })
    .join('');
}

/** `tree` as the flat 1.x map's `::`-joined paths, repeats listed once. */
function flatPaths(tree: HeadingTree, parent?: string): string[] {
  const paths = Object.entries(tree).flatMap(([key, children]) => {
    const text = key.replace(/\u{FC750}[\u{F6440}-\u{F644F}]+$/u, '');
    const path = parent === undefined ? text : `${parent}::${text}`;
    return [path, ...flatPaths(children, path)];
  });
  return [...new Set(paths)];
}

/**
 * Answer the reads a heading-targeted write makes on plugin v4.x before its
 * 1.x PATCH: the version report, the flat map, and the note it counts repeats in.
 */
function serveMap(headings: HeadingTree): void {
  const pool = harness.current().pool;
  servePluginVersion(pool, '4.2.0');
  pool
    .intercept({ path: '/vault/Note.md', method: 'GET' })
    .reply(200, { headings: flatPaths(headings), blocks: [], frontmatterFields: [] });
  pool
    .intercept({ path: '/vault/Note.md', method: 'GET' })
    .reply(200, noteJson('Note.md', noteFor(headings)));
}

describe('obsidian_write_note (whole file)', () => {
  it('PUTs the body with text/markdown when the note does not exist', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(404, '');

    let seenMethod = '';
    let seenBody = '';
    let seenContentType = '';
    pool.intercept({ path: '/vault/Note.md', method: 'PUT' }).reply((opts) => {
      seenMethod = opts.method as string;
      seenBody = String(opts.body ?? '');
      seenContentType = lowerKeys(opts.headers)['content-type'] ?? '';
      return { statusCode: 200, data: '' };
    });
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(10));

    const out = await obsidianWriteNote.handler(
      obsidianWriteNote.input.parse({
        target: { type: 'path', path: 'Note.md' },
        content: 'fresh body',
      }),
      createMockContext({ errors: obsidianWriteNote.errors }),
    );

    expect(seenMethod).toBe('PUT');
    expect(seenBody).toBe('fresh body');
    expect(seenContentType).toBe('text/markdown');
    expect(out).toEqual({
      path: 'Note.md',
      sectionTargeted: false,
      created: true,
      previousSizeInBytes: 0,
      currentSizeInBytes: 10,
    });
  });

  it('refuses to clobber an existing note when overwrite is false', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(500));
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '');

    let putCalled = false;
    pool.intercept({ path: '/vault/Note.md', method: 'PUT' }).reply(() => {
      putCalled = true;
      return { statusCode: 200, data: '' };
    });

    await expect(
      obsidianWriteNote.handler(
        obsidianWriteNote.input.parse({
          target: { type: 'path', path: 'Note.md' },
          content: 'replacement',
        }),
        createMockContext({ errors: obsidianWriteNote.errors }),
      ),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ reason: 'file_exists', path: 'Note.md' }),
    });

    expect(putCalled).toBe(false);
  });

  it('overwrites an existing note when overwrite is true and reports both sizes', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(5000));
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '');

    let seenBody = '';
    pool.intercept({ path: '/vault/Note.md', method: 'PUT' }).reply((opts) => {
      seenBody = String(opts.body ?? '');
      return { statusCode: 200, data: '' };
    });
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(11));

    const out = await obsidianWriteNote.handler(
      obsidianWriteNote.input.parse({
        target: { type: 'path', path: 'Note.md' },
        content: 'replacement',
        overwrite: true,
      }),
      createMockContext({ errors: obsidianWriteNote.errors }),
    );

    expect(seenBody).toBe('replacement');
    expect(out).toEqual({
      path: 'Note.md',
      sectionTargeted: false,
      created: false,
      previousSizeInBytes: 5000,
      currentSizeInBytes: 11,
    });
  });

  it.each([
    [
      'an exact-case overwrite',
      { 'Notes/a.md': 'old' },
      true,
      ['HEAD', 'HEAD note+json', 'PUT', 'HEAD'],
    ],
    [
      'an exact-case file it may not overwrite',
      { 'Notes/a.md': 'old' },
      false,
      ['HEAD', 'HEAD note+json'],
    ],
  ])('lists no folder for %s', async (_label, files, overwrite, sent) => {
    const vault = installNoteVault(files);
    await runToolContract(obsidianWriteNote, {
      target: { type: 'path', path: 'Notes/a.md' },
      content: 'body',
      overwrite,
    });
    expect(
      vault.requests.map(({ method, headers }) =>
        headers.get('accept')?.includes('note+json') ? `${method} note+json` : method,
      ),
    ).toEqual(sent);
  });
});

/**
 * `Notes/case.md` exists; the caller writes `Notes/Case.md`. On a
 * case-insensitive filesystem the size HEAD answers 200 for the folded
 * spelling, and the note-JSON HEAD, which asks the index, 404. The real name
 * comes from the parent listing.
 */
describe('obsidian_write_note (case variant on a case-insensitive filesystem)', () => {
  const textOf = (res: Awaited<ReturnType<typeof runToolContract>>) =>
    res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
  const errorOf = (res: Awaited<ReturnType<typeof runToolContract>>) =>
    (res.structuredContent as { error: { code: number; data: Record<string, unknown> } }).error;
  const contractRecovery = obsidianWriteNote.errors?.find(
    (e) => e.reason === 'case_variant_exists',
  )?.recovery;
  const input = (overwrite: boolean) => ({
    target: { type: 'path' as const, path: 'Notes/Case.md' },
    content: 'x',
    overwrite,
  });

  /** The size HEAD, the index's 404, and a PUT that would write; returns the PUT count. */
  function servePut(): () => number {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Notes/Case.md', method: 'HEAD' }).reply(200, '', cl(7));
    pool.intercept({ path: '/vault/Notes/Case.md', method: 'HEAD' }).reply(404, '');
    let puts = 0;
    pool.intercept({ path: '/vault/Notes/Case.md', method: 'PUT' }).reply(() => {
      puts++;
      return { statusCode: 204, data: '' };
    });
    return () => puts;
  }

  /** The parent folder's listing: its files, or a 404 for a listing that fails. */
  function serveListing(files: string[] | 'fails'): void {
    const listing = harness.current().pool.intercept({ path: '/vault/Notes/', method: 'GET' });
    if (files === 'fails') listing.reply(404, {});
    else listing.reply(200, { files });
  }

  it.each([true, false])(
    'names the existing note on both surfaces, overwrite: %s',
    async (overwrite) => {
      const puts = servePut();
      serveListing(['Other.md', 'case.md']);

      const res = await runToolContract(obsidianWriteNote, input(overwrite));

      expect(res.isError).toBe(true);
      expect(puts()).toBe(0);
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
    },
  );

  it.each([
    ['the exact name is listed', ['Case.md', 'case-notes.md']],
    ['nothing in the folder matches', ['Other.md']],
  ])('keeps file_exists when overwrite is false and %s', async (_label, files) => {
    const puts = servePut();
    serveListing(files);

    const res = await runToolContract(obsidianWriteNote, input(false));

    expect(res.isError).toBe(true);
    expect(puts()).toBe(0);
    const { data } = errorOf(res);
    expect(data).toMatchObject({ reason: 'file_exists', path: 'Notes/Case.md' });
    expect(Object.hasOwn(data, 'existingPath')).toBe(false);
  });

  it.each([
    ['no listed file matches ignoring case', ['Other.md']],
    ['more than one listed file matches ignoring case', ['case.md', 'CASE.md']],
    ['the folder listing itself fails', 'fails'],
  ] as Array<[string, string[] | 'fails']>)('omits existingPath when %s', async (_label, files) => {
    const puts = servePut();
    serveListing(files);

    const res = await runToolContract(obsidianWriteNote, input(true));

    expect(puts()).toBe(0);
    const { data } = errorOf(res);
    expect(data).toMatchObject({ reason: 'case_variant_exists', path: 'Notes/Case.md' });
    expect(Object.hasOwn(data, 'existingPath')).toBe(false);
    expect(textOf(res)).toContain('Notes/Case.md');
  });

  it.each([true, false])(
    'propagates a cancellation during the folder listing, overwrite: %s',
    async (overwrite) => {
      servePut();
      const controller = new AbortController();
      const cancelled = Object.assign(new Error('aborted'), { name: 'AbortError' });
      harness
        .current()
        .pool.intercept({ path: '/vault/Notes/', method: 'GET' })
        .reply(() => {
          controller.abort();
          throw cancelled;
        });

      const call = obsidianWriteNote.handler(
        obsidianWriteNote.input.parse(input(overwrite)),
        createMockContext({ signal: controller.signal, errors: obsidianWriteNote.errors }),
      );

      await expect(call).rejects.toBe(cancelled);
    },
  );
});

describe('obsidian_write_note (section)', () => {
  it('PATCHes with replace + heading delimiter (force-apply: no Reject header)', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(300));
    serveMap({ Top: { Sub: {} } });

    let seenHeaders: Record<string, string> = {};
    pool.intercept({ path: '/vault/Note.md', method: 'PATCH' }).reply((opts) => {
      seenHeaders = lowerKeys(opts.headers);
      return { statusCode: 200, data: '' };
    });
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(312));

    const out = await obsidianWriteNote.handler(
      obsidianWriteNote.input.parse({
        target: { type: 'path', path: 'Note.md' },
        section: { type: 'heading', target: 'Top::Sub' },
        content: 'replacement',
      }),
      createMockContext({ errors: obsidianWriteNote.errors }),
    );

    expect(seenHeaders.operation).toBe('replace');
    expect(seenHeaders['target-type']).toBe('heading');
    expect(seenHeaders['target-delimiter']).toBe('::');
    // write-note's section replace hardcodes applyIfContentPreexists: true → no Reject header.
    // (Replace is exempt at the plugin layer anyway; this just keeps intent explicit.)
    expect(seenHeaders).not.toHaveProperty('reject-if-content-preexists');
    expect(out).toEqual({
      path: 'Note.md',
      sectionTargeted: true,
      sectionTarget: 'Top::Sub',
      created: false,
      previousSizeInBytes: 300,
      currentSizeInBytes: 312,
    });
  });

  it('strips a leading duplicate heading line from content when targeting a heading', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(300));
    serveMap({ Top: { 'Section A': {} } });

    let seenBody = '';
    pool.intercept({ path: '/vault/Note.md', method: 'PATCH' }).reply((opts) => {
      seenBody = String(opts.body ?? '');
      return { statusCode: 200, data: '' };
    });
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(300));

    await obsidianWriteNote.handler(
      obsidianWriteNote.input.parse({
        target: { type: 'path', path: 'Note.md' },
        section: { type: 'heading', target: 'Top::Section A' },
        content: '## Section A\n\nbody line 1\nbody line 2',
      }),
      createMockContext({ errors: obsidianWriteNote.errors }),
    );

    expect(seenBody).toBe('body line 1\nbody line 2\n');
  });

  it('preserves content unchanged when the leading heading does not match the target', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(300));
    serveMap({ Top: { 'Section A': {} } });

    let seenBody = '';
    pool.intercept({ path: '/vault/Note.md', method: 'PATCH' }).reply((opts) => {
      seenBody = String(opts.body ?? '');
      return { statusCode: 200, data: '' };
    });
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(300));

    await obsidianWriteNote.handler(
      obsidianWriteNote.input.parse({
        target: { type: 'path', path: 'Note.md' },
        section: { type: 'heading', target: 'Top::Section A' },
        content: '## Different Heading\n\nbody',
      }),
      createMockContext({ errors: obsidianWriteNote.errors }),
    );

    expect(seenBody).toBe('## Different Heading\n\nbody\n');
  });

  /**
   * Captures the PATCH body of a heading-section write of `content` to `target`
   * on plugin v4.x, whose markdown-patch 1.x engine splices content in as
   * given — the service closes it with a line break so it keeps off the next
   * heading.
   */
  async function writtenBody(
    target: string,
    headings: HeadingTree,
    content: string,
  ): Promise<string> {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(300));
    serveMap(headings);
    let seenBody = '';
    pool.intercept({ path: '/vault/Note.md', method: 'PATCH' }).reply((opts) => {
      seenBody = String(opts.body ?? '');
      return { statusCode: 200, data: '' };
    });
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(300));

    await obsidianWriteNote.handler(
      obsidianWriteNote.input.parse({
        target: { type: 'path', path: 'Note.md' },
        section: { type: 'heading', target },
        content,
      }),
      createMockContext({ errors: obsidianWriteNote.errors }),
    );
    return seenBody;
  }

  it('strips a CRLF leading heading line and the blank line after it', async () => {
    const body = await writtenBody(
      'Top::Section A',
      { Top: { 'Section A': {} } },
      '## Section A\r\n\r\nbody',
    );
    expect(body).toBe('body\n');
  });

  it('strips a leading heading written with a closing sequence', async () => {
    const body = await writtenBody('T::Closed', { T: { Closed: {} } }, '## Closed ##\n\nnew body');
    expect(body).toBe('new body\n');
  });

  it.each([
    ['indented', '   ## Section A\n\nbody', 'body\n'],
    ['carrying trailing spaces', '## Section A   \n\nbody', 'body\n'],
    ['with no body after it', '## Section A', ''],
    ['followed by two blank lines, only one of which goes', '## Section A\n\n\nbody', '\nbody\n'],
  ])('strips a leading heading line %s', async (_label, content, expected) => {
    const body = await writtenBody('Top::Section A', { Top: { 'Section A': {} } }, content);
    expect(body).toBe(expected);
  });

  it.each([
    ['below frontmatter', '---\na: 1\n---\n## Section A\nbody'],
    ['on the second line', 'intro\n## Section A\nbody'],
    ['inside a fence', '```\n## Section A\n```\nbody'],
  ])('leaves a heading line that names the target %s', async (_label, content) => {
    const body = await writtenBody('Top::Section A', { Top: { 'Section A': {} } }, content);
    expect(body).toBe(`${content}\n`);
  });

  it('strips a leading setext heading that names the target', async () => {
    const body = await writtenBody(
      'Top::Section A',
      { Top: { 'Section A': {} } },
      'Section A\n---\n\nbody',
    );
    expect(body).toBe('body\n');
  });

  it('keeps a four-space-indented `#` line, which is code rather than a heading', async () => {
    const content = '    ## Section A\nbody';
    const body = await writtenBody('Top::Section A', { Top: { 'Section A': {} } }, content);
    expect(body).toBe(`${content}\n`);
  });

  it('rejects a heading path that repeats in the note without writing', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(300));
    // # Root / ## Dup / ## Dup
    serveMap({ Root: { Dup: {}, [repeatKey('Dup', 1)]: {} } });
    // No PATCH intercept — a write here would surface "No mock intercept".

    await expect(
      obsidianWriteNote.handler(
        obsidianWriteNote.input.parse({
          target: { type: 'path', path: 'Note.md' },
          section: { type: 'heading', target: 'Root::Dup' },
          content: 'x',
        }),
        createMockContext({ errors: obsidianWriteNote.errors }),
      ),
    ).rejects.toMatchObject({
      data: { reason: 'ambiguous_section', candidates: ['Root::Dup', 'Root::Dup'] },
    });
  });

  it('writes a JSON value as its text, whole file', async () => {
    const vault = installNoteVault({ 'data.json': '{"old":true}' });
    const res = await runToolContract(obsidianWriteNote, {
      target: { type: 'path', path: 'data.json' },
      content: '{ "a": 1 }',
      contentType: 'json',
      overwrite: true,
    });
    expect(res.structuredContent).toMatchObject({ created: false, currentSizeInBytes: 7 });
    expect(vault.text('data.json')).toBe('{"a":1}');
  });
});

/** Plugin v5.x speaks markdown-patch 2.0: a JSON instruction body with an array heading target. */
describe('obsidian_write_note (section, plugin v5.x)', () => {
  const textOf = (res: Awaited<ReturnType<typeof runToolContract>>) =>
    res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

  /**
   * HEAD before the write, the version report, the 2.0 map, and the note's one
   * read, which the write checks for repeated link definitions and reads the
   * section's level from.
   */
  function serveReads(note = '# Top\n## Section A\nold\n') {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(300));
    servePluginVersion(pool, '5.2.0');
    pool
      .intercept({ path: '/vault/Note.md', method: 'GET' })
      .reply(200, documentMapV2({ Top: { 'Section A': {} } }));
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, noteJson('Note.md', note));
    return pool;
  }

  function capture(pool: ReturnType<typeof serveReads>): () => Record<string, unknown> {
    let instruction: Record<string, unknown> = {};
    pool.intercept({ path: '/vault/Note.md', method: 'PATCH' }).reply((opts) => {
      instruction = instructionOf(opts);
      return { statusCode: 200, data: '' };
    });
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(290));
    return () => instruction;
  }

  it('replaces the section body through a 2.0 instruction and reports it on both surfaces', async () => {
    const sent = capture(serveReads());

    const res = await runToolContract(obsidianWriteNote, {
      target: { type: 'path', path: 'Note.md' },
      section: { type: 'heading', target: 'Section A' },
      content: '## Section A\n\nbody line 1\nbody line 2',
    });

    expect(res.isError).toBeFalsy();
    expect(sent()).toEqual({
      targetType: 'heading',
      target: ['Top', 'Section A'],
      operation: 'replace',
      content: 'body line 1\nbody line 2',
    });
    expect(res.structuredContent).toEqual({
      path: 'Note.md',
      sectionTargeted: true,
      sectionTarget: 'Top::Section A',
      created: false,
      previousSizeInBytes: 300,
      currentSizeInBytes: 290,
    });
    expect(textOf(res)).toBe(
      [
        '**Wrote Note.md**',
        '*Size:* 300 → 290 bytes',
        '*Section targeted:* true → Top::Section A',
        '*Created:* false',
      ].join('\n'),
    );
  });

  it('keeps a subsection at the level the caller wrote', async () => {
    const sent = capture(serveReads('# Top\n## Section A\nold\n'));

    await obsidianWriteNote.handler(
      obsidianWriteNote.input.parse({
        target: { type: 'path', path: 'Note.md' },
        section: { type: 'heading', target: 'Top::Section A' },
        content: '## Section A\n\nintro\n\n### Detail\nx',
      }),
      createMockContext({ errors: obsidianWriteNote.errors }),
    );

    // `### Detail` is one level under the level-2 section, which is how 2.0 counts it.
    expect(sent().content).toBe('intro\n\n# Detail\nx');
  });

  it('rejects a body whose heading would close the section, without writing', async () => {
    serveReads('# Top\n## Section A\nold\n');
    // No PATCH intercept — a write here would surface "No mock intercept".

    const res = await runToolContract(obsidianWriteNote, {
      target: { type: 'path', path: 'Note.md' },
      section: { type: 'heading', target: 'Top::Section A' },
      content: '## Different Heading\n\nbody',
    });

    expect(res.isError).toBe(true);
    const { error } = res.structuredContent as {
      error: { data: { reason: string; recovery: { hint: string } } };
    };
    expect(error.data.reason).toBe('heading_outside_section');
    expect(error.data.recovery.hint).toContain("obsidian_append_to_note with `section: 'Top'`");
    const text = textOf(res);
    expect(text).toContain("Heading '## Different Heading' in the content is level 2");
    expect(text).toContain('heading_outside_section');
  });

  it('refuses a section replace below a repeated link definition, on both surfaces, without writing', async () => {
    serveReads('> [r_1]: /a\n\n[r_1]: /b\n\n# Top\n## Section A\nold\n');
    // No PATCH intercept — a write here would surface "No mock intercept".

    const res = await runToolContract(obsidianWriteNote, {
      target: { type: 'path', path: 'Note.md' },
      section: { type: 'heading', target: 'Top::Section A' },
      content: 'new body',
    });

    expect(res.isError).toBe(true);
    const { error } = res.structuredContent as {
      error: { code: number; data: Record<string, unknown> };
    };
    expect(error.code).toBe(JsonRpcErrorCode.Conflict);
    expect(error.data).toMatchObject({
      reason: 'repeated_link_definition',
      path: 'Note.md',
      label: 'r_1',
      line: 3,
      recovery: { hint: expect.stringContaining('obsidian_replace_in_note') },
    });
    const text = textOf(res);
    expect(text).toContain('defines the link label `[r_1]` a second time');
    expect(text).toContain("this write to section 'Top::Section A'");
    expect(text).toContain('reason repeated_link_definition');
  });
});

describe('obsidian_write_note / format()', () => {
  it('renders Created banner and size delta for new files', () => {
    const blocks = obsidianWriteNote.format!({
      path: 'New.md',
      sectionTargeted: false,
      created: true,
      previousSizeInBytes: 0,
      currentSizeInBytes: 12,
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('**Created New.md**');
    expect(text).toMatch(/Size:\*?\s*0 → 12 bytes/);
    expect(text).toMatch(/Created:\*?\s*true/);
  });

  it('renders Wrote banner with the destructive blast radius on overwrite', () => {
    const blocks = obsidianWriteNote.format!({
      path: 'Existing.md',
      sectionTargeted: false,
      created: false,
      previousSizeInBytes: 5000,
      currentSizeInBytes: 11,
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('**Wrote Existing.md**');
    expect(text).toMatch(/Size:\*?\s*5000 → 11 bytes/);
    expect(text).toMatch(/Created:\*?\s*false/);
  });
});

describe('obsidian_write_note / frontmatter_invalid on upstream HTTP 400 errorCode 40005 (#195)', () => {
  it('surfaces frontmatter_invalid with declared recovery on section replace', async () => {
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

    const res = await runToolContract(obsidianWriteNote, {
      target: { type: 'path', path: 'BrokenYaml.md' },
      section: { type: 'block', target: 'b' },
      content: 'at risk',
    });

    expect(res.isError).toBe(true);
    const declared = obsidianWriteNote.errors?.find((e) => e.reason === 'frontmatter_invalid');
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

describe('obsidian_write_note / a frontmatter section', () => {
  const NOTE = '---\n# by hand\nzip: 02134\nstatus: draft # now\n---\nbody\n';
  const replace = (target: string) =>
    runToolContract(obsidianWriteNote, {
      target: { type: 'path', path: 'N.md' },
      section: { type: 'frontmatter', target },
      content: '"at-risk"',
      contentType: 'json',
    });

  it('changes the value alone, comment kept, with no PATCH', async () => {
    const vault = installNoteVault({ 'N.md': NOTE });
    const res = await replace('status');
    expect(vault.text('N.md')).toBe(NOTE.replace('draft', 'at-risk'));
    expect(res.structuredContent).toEqual({
      path: 'N.md',
      sectionTargeted: true,
      sectionTarget: 'status',
      created: false,
      previousSizeInBytes: 54,
      currentSizeInBytes: 56,
    });
    expect(vault.log).toEqual(['GET /vault/N.md', 'PUT /vault/N.md', 'HEAD /vault/N.md']);
  });

  it('fails section_target_missing, naming another spelling, and writes nothing', async () => {
    const vault = installNoteVault({ 'N.md': NOTE });
    const res = await replace('Status');
    expect(res.structuredContent).toMatchObject({
      error: {
        message:
          "N.md has no property named 'Status', but it has 'status', which differs only in letter case.",
        data: { reason: 'section_target_missing' },
      },
    });
    expect(vault.text('N.md')).toBe(NOTE);
  });
});

describe('obsidian_write_note / a block whose ID the note has in another letter case', () => {
  it('says that a link to the ID opens the other block', async () => {
    const vault = installNoteVault({ 'N.md': '- a\n  - b ^x\n\nc ^X\n' });
    const res = await runToolContract(obsidianWriteNote, {
      target: { type: 'path', path: 'N.md' },
      section: { type: 'block', target: 'x' },
      content: '- d ^x',
    });
    expect(vault.text('N.md')).toBe('- a\n  - d ^x\n\nc ^X\n');
    const notice = expect.stringContaining('while a link to the ID opens the last one');
    expect(res.structuredContent).toEqual({
      path: 'N.md',
      sectionTargeted: true,
      sectionTarget: 'x',
      created: false,
      previousSizeInBytes: 19,
      currentSizeInBytes: 19,
      notice,
    });
    expect(res.content.map((b) => (b as { text?: string }).text ?? '').join('\n')).toEqual(notice);
  });
});

describe.each(['5.6.0', '5.4.0', '5.0.0'] as const)(
  'obsidian_write_note / a file already at the path — plugin %s',
  (plugin) => {
    const write = (path: string, overwrite = true) =>
      runToolContract(obsidianWriteNote, {
        target: { type: 'path', path },
        content: 'new',
        overwrite,
      });
    const writes = (vault: ReturnType<typeof installNoteVault>) =>
      vault.requests.filter(({ method }) => method !== 'GET' && method !== 'HEAD');

    it.each([
      ['the file name', 'Notes/Plan.md', 'Notes/plan.md', true],
      ['a folder name', 'Notes/Plan.md', 'notes/Plan.md', true],
      ['a folder name', 'Notes/Plan.md', 'notes/Plan.md', false],
      ['a no-break space', 'Notes/To do.md', 'Notes/To\u202fdo.md', false],
    ])(
      'refuses another spelling of the file, by %s, before sending anything: %j, %j, overwrite %s',
      async (_by, held, asked, overwrite) => {
        const vault = installNoteVault({ [held]: 'first' }, { plugin });
        const res = await write(asked, overwrite);
        expect(res.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.Conflict,
            data: { reason: 'case_variant_exists', path: asked, existingPath: held },
          },
        });
        expect(JSON.stringify(res.content)).toContain(held);
        expect(writes(vault)).toEqual([]);
      },
    );

    it('refuses to overwrite a file no listing shows under a matching name', async () => {
      const vault = installNoteVault({ 'Stra\u00dfe.md': 'first' }, { plugin });
      const res = await write('STRASSE.md');
      const { data } = (res.structuredContent as { error: { data: Record<string, unknown> } })
        .error;
      expect(data).toMatchObject({ reason: 'case_variant_exists', path: 'STRASSE.md' });
      expect(Object.hasOwn(data, 'existingPath')).toBe(false);
      expect(writes(vault)).toEqual([]);
    });

    it('overwrites a file Obsidian does not index, only when asked to', async () => {
      const vault = installNoteVault({ '.claude/CLAUDE.md': 'first' }, { plugin });
      expect((await write('.claude/CLAUDE.md', false)).structuredContent).toMatchObject({
        error: { data: { reason: 'file_exists' } },
      });
      expect(vault.text('.claude/CLAUDE.md')).toBe('first');
      expect((await write('.claude/CLAUDE.md')).structuredContent).toMatchObject({
        path: '.claude/CLAUDE.md',
        created: false,
        previousSizeInBytes: 5,
        currentSizeInBytes: 3,
      });
      expect(vault.text('.claude/CLAUDE.md')).toBe('new');
    });

    it('creates a file under the name Obsidian gives it, and reports that name', async () => {
      const vault = installNoteVault({}, { plugin });
      const res = await write('Notes/9.41\u202fAM Zoe\u0308.md', false);
      expect(res.structuredContent).toMatchObject({
        path: 'Notes/9.41 AM Zo\u00eb.md',
        created: true,
        currentSizeInBytes: 3,
      });
      expect(vault.text('Notes/9.41 AM Zo\u00eb.md')).toBe('new');
    });
  },
);

describe('obsidian_write_note / the folder of a new file', () => {
  const write = (path: string) =>
    runToolContract(obsidianWriteNote, { target: { type: 'path', path }, content: 'x' });

  it('goes in under the vault’s own spelling, and says so with any other notice', async () => {
    const vault = installNoteVault({ 'Archive/a.md': 'x' });
    const res = await write('archive/Plan');
    const { notice, path } = res.structuredContent as { notice: string; path: string };
    expect(path).toBe('Archive/Plan');
    expect(vault.log).toContain('PUT /vault/Archive/Plan');
    expect(notice).toContain('The path `archive/Plan` became `Archive/Plan`');
    expect(notice).toContain('write it to `Archive/Plan.md`');
    expect(markdownText((res.content[1] as { text: string }).text)).toContain(
      'became Archive/Plan',
    );
  });

  it('is reported as the vault spells it when it had no file to be listed by', async () => {
    const vault = installNoteVault({}, { folders: ['Archive'] });
    const res = await write('archive/Plan.md');
    expect(res.structuredContent).toEqual({
      path: 'Archive/Plan.md',
      sectionTargeted: false,
      created: true,
      previousSizeInBytes: 0,
      currentSizeInBytes: 1,
      notice: expect.stringMatching(
        /^The path `archive\/Plan\.md` became `Archive\/Plan\.md`.+it also keeps the file as `archive\/Plan\.md`/,
      ),
    });
    expect(vault.files()).toEqual(['Archive/Plan.md']);
  });

  it.each([
    ['obsidian_write_note', obsidianWriteNote],
    ['obsidian_append_to_note', obsidianAppendToNote],
  ])('under a path list, %s names no tool for a reserved name', async (_name, tool) => {
    installNoteVault({}, { config: { denyPaths: ['hidden'] } });
    const res = await runToolContract(tool, {
      target: { type: 'path', path: 'Docs/block/a.md' },
      content: 'x',
    });
    expect(res.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'reserved_name',
          recovery: {
            hint: 'Choose a path without that name, or ask the user to create the file in Obsidian: once it is there, it can be read, written, and opened.',
          },
        },
      },
    });
  });

  it('is refused when the vault’s spelling of it lies outside the write scope', async () => {
    const vault = installNoteVault(
      { 'Straße/a.md': 'x' },
      { config: { readPaths: ['strasse', 'straße'], writePaths: ['strasse'] } },
    );
    const res = await write('STRASSE/b.md');
    expect(res.structuredContent).toMatchObject({
      error: { data: { reason: 'path_forbidden', path: 'Straße/b.md' } },
    });
    expect(vault.log.filter((line) => line.startsWith('PUT'))).toEqual([]);
  });
});

describe('obsidian_write_note / a new file under a name the plugin reads as a section', () => {
  const write = (path: string, more: { overwrite?: boolean } = {}) =>
    runToolContract(obsidianWriteNote, { target: { type: 'path', path }, content: 'x', ...more });
  const recovery = obsidianWriteNote.errors?.find((e) => e.reason === 'reserved_name')?.recovery;

  it.each([
    ['block/a.md', 'block'],
    ['Docs/heading/deep/a.md', 'heading'],
    ['Docs/frontmatter', 'frontmatter'],
  ])('refuses %s, naming the folder or file at fault', async (path, name) => {
    installNoteVault();
    const res = await write(path);
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        message: expect.stringContaining(`'${name}'`),
        data: { path, reason: 'reserved_name', recovery: { hint: recovery } },
      },
    });
    expect(recovery).toContain('obsidian_open_in_ui');
    expect(markdownText((res.content[0] as { text: string }).text)).toContain(recovery);
  });

  it('overwrites a file already there, as the recovery says', async () => {
    const vault = installNoteVault({ 'Docs/block/a.md': '' });
    const res = await write('Docs/block/a.md', { overwrite: true });
    expect(res.structuredContent).toMatchObject({ created: false, currentSizeInBytes: 1 });
    expect(vault.text('Docs/block/a.md')).toBe('x');
  });

  it('leaves a 404 on any other path as it is', async () => {
    const vault = installNoteVault();
    vault.before = ({ method }) =>
      method === 'PUT' ? mockResponse('{"message":"Not Found"}', { status: 404 }) : undefined;
    const res = await write('Docs/Block/block.md');
    expect(res.structuredContent).toMatchObject({ error: { data: { reason: 'note_missing' } } });
  });
});

describe('obsidian_write_note / a new file without an extension', () => {
  const write = (path: string, more: { overwrite?: boolean } = {}) =>
    runToolContract(obsidianWriteNote, { target: { type: 'path', path }, content: 'x', ...more });
  const noticeOf = (res: Awaited<ReturnType<typeof write>>) =>
    (res.structuredContent as { notice?: string }).notice;

  it('gives the notice on both surfaces, naming the note already there', async () => {
    const vault = installNoteVault({ 'Ideas/Roadmap.md': 'theirs' });
    const res = await write('Ideas/roadmap');
    expect(res.structuredContent).toMatchObject({ path: 'Ideas/roadmap', created: true });
    expect(noticeOf(res)).toContain('The note `Ideas/Roadmap.md` already exists');
    expect(JSON.stringify(res.content)).toContain('The note `Ideas/Roadmap.md` already exists');
    expect(vault.text('Ideas/Roadmap.md')).toBe('theirs');
  });

  it('gives none for a name with an extension, and looks for no note', async () => {
    const vault = installNoteVault();
    expect(noticeOf(await write('Node.js'))).toBeUndefined();
    expect(vault.log.map((line) => line.split(' ')[0])).toEqual(['HEAD', 'PUT', 'HEAD']);
  });

  it('gives none for a file that was already there', async () => {
    installNoteVault({ LICENSE: 'MIT' });
    const res = await write('LICENSE', { overwrite: true });
    expect(res.structuredContent).toMatchObject({ created: false });
    expect(noticeOf(res)).toBeUndefined();
  });

  it('looks for the note after its turn, so the listing holds up no other write', async () => {
    const vault = installNoteVault();
    let release = () => {};
    const listed = new Promise<void>((resolve) => {
      vault.before = ({ route }) => {
        if (route !== '/vault/Ideas/' || vault.text('Ideas/Roadmap') === undefined) return;
        resolve();
        return new Promise<void>((done) => {
          release = done;
        });
      };
    });
    const first = write('Ideas/Roadmap');
    await listed;
    const second = await write('Ideas/Roadmap', { overwrite: true });
    expect(second.structuredContent).toMatchObject({ created: false });
    release();
    expect(noticeOf(await first)).toContain('`Ideas/Roadmap.md`');
  });
});

describe('obsidian_write_note / a create that meets another writer', () => {
  const create = (content: string, more: { overwrite?: boolean } = {}) =>
    runToolContract(obsidianWriteNote, {
      target: { type: 'path', path: 'Notes/a.md' },
      content,
      ...more,
    });
  const dataOf = (res: Awaited<ReturnType<typeof create>>) =>
    (res.structuredContent as { error?: { data: Record<string, unknown> } }).error?.data;

  it.each(['5.6.0', '5.4.0'] as const)(
    'two creates of one path: the first creates, the second fails file_exists — plugin %s',
    async (plugin) => {
      const vault = installNoteVault({}, { plugin });
      const [first, second] = await Promise.all([create('one'), create('two')]);
      expect(first?.structuredContent).toMatchObject({ created: true, currentSizeInBytes: 3 });
      expect(second && dataOf(second)).toMatchObject({ reason: 'file_exists', path: 'Notes/a.md' });
      expect(vault.text('Notes/a.md')).toBe('one');
    },
  );

  it.each([
    ['Notes/a.md', { reason: 'file_exists', path: 'Notes/a.md' }],
    [
      'Notes/A.md',
      { reason: 'case_variant_exists', path: 'Notes/a.md', existingPath: 'Notes/A.md' },
    ],
  ])('a file that appears as %s after the check is classified and kept', async (name, data) => {
    const vault = installNoteVault();
    vault.before = ({ method }) => {
      if (method === 'PUT') vault.outside(name, 'theirs');
    };
    const res = await create('mine');
    expect(res.isError).toBe(true);
    expect(dataOf(res)).toMatchObject(data);
    expect(vault.text(name)).toBe('theirs');
  });

  it('fails conflict, never file_exists, when a lost attempt may have created the file', async () => {
    const vault = installNoteVault();
    vault.after = ({ method }) => {
      if (method !== 'PUT') return;
      vault.after = () => {};
      vault.outside('Notes/a.md', 'theirs');
      throw Object.assign(new TypeError('closed'), { code: 'ECONNRESET' });
    };
    const res = await create('mine');
    const declared = obsidianWriteNote.errors?.find((e) => e.reason === 'conflict');
    expect(declared).toBeDefined();
    expect(dataOf(res)).toMatchObject({
      reason: 'conflict',
      recovery: { hint: declared?.recovery },
    });
    expect(JSON.stringify(res.content)).toContain('may already have been applied');
  });

  it('asks the plugin to refuse an existing file only on a create without overwrite', async () => {
    const vault = installNoteVault();
    await create('one', { overwrite: true });
    await create('two', { overwrite: true });
    vault.remove('Notes/a.md');
    await create('three');
    expect(
      vault.requests.filter((r) => r.method === 'PUT').map((r) => r.headers.get('if-none-match')),
    ).toEqual([null, null, '*']);
  });
});

describe('obsidian_write_note / `contentType: "json"` with content that is not JSON', () => {
  it('fails `json_invalid`, saying how to write the value', async () => {
    const vault = installNoteVault({ 'N.md': '---\nstatus: a\n---\n' });
    const res = await runToolContract(obsidianWriteNote, {
      target: { type: 'path', path: 'N.md' },
      content: 'draft',
      contentType: 'json',
      overwrite: true,
    });
    const hint = obsidianWriteNote.errors?.find((e) => e.reason === 'json_invalid')?.recovery;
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
