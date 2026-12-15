/**
 * @fileoverview Handler tests for obsidian_patch_note — surgical PATCH with
 * operation, section, and option flags.
 * @module tests/tools/obsidian-patch-note.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { obsidianPatchNote } from '@/mcp-server/tools/definitions/obsidian-patch-note.tool.js';
import {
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

/**
 * Recorded request headers keep the casing the service sent, so lower-case
 * every key before reading one — an absent-header assertion against a single
 * spelling would pass whatever casing the header actually went out in.
 */
const lowerKeys = (headers: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));

describe('obsidian_patch_note', () => {
  it('PATCHes with the requested operation and reports both sizes (plugin v4.x headers)', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(800));
    servePluginVersion(pool, '4.2.0');

    let seenHeaders: Record<string, string> = {};
    let seenBody = '';
    pool.intercept({ path: '/vault/Note.md', method: 'PATCH' }).reply((opts) => {
      seenHeaders = lowerKeys(opts.headers);
      seenBody = String(opts.body ?? '');
      return { statusCode: 200, data: '' };
    });
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(811));

    const out = await obsidianPatchNote.handler(
      obsidianPatchNote.input.parse({
        target: { type: 'path', path: 'Note.md' },
        section: { type: 'block', target: 'abc123' },
        operation: 'prepend',
        content: 'note prefix',
        patchOptions: { applyIfContentPreexists: true, trimTargetWhitespace: true },
      }),
      createMockContext({ errors: obsidianPatchNote.errors }),
    );

    expect(seenHeaders.operation).toBe('prepend');
    expect(seenHeaders['target-type']).toBe('block');
    // applyIfContentPreexists: true → omit the Reject header (force-apply path).
    expect(seenHeaders).not.toHaveProperty('reject-if-content-preexists');
    expect(seenHeaders['trim-target-whitespace']).toBe('true');
    expect(seenBody).toBe('note prefix');
    expect(out).toEqual({
      path: 'Note.md',
      section: { type: 'block', target: 'abc123' },
      operation: 'prepend',
      previousSizeInBytes: 800,
      currentSizeInBytes: 811,
    });
  });

  /**
   * Regression for the read/write locator asymmetry: the echoed `section` is
   * the locator the patch landed on, so an agent that passed a bare leaf can
   * see the full path it resolved to.
   */
  it('echoes the resolved heading path when a bare leaf was expanded', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(300));
    servePluginVersion(pool, '5.2.0');
    pool
      .intercept({ path: '/vault/Note.md', method: 'GET' })
      .reply(200, documentMapV2({ Sandbox: { 'Section A': {} } }));
    pool
      .intercept({ path: '/vault/Note.md', method: 'GET' })
      .reply(200, noteJson('Note.md', '# Sandbox\n## Section A\nOld.\n'));

    let seenTarget: unknown;
    pool.intercept({ path: '/vault/Note.md', method: 'PATCH' }).reply((opts) => {
      seenTarget = instructionOf(opts).target;
      return { statusCode: 200, data: '' };
    });
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(305));

    const out = await obsidianPatchNote.handler(
      obsidianPatchNote.input.parse({
        target: { type: 'path', path: 'Note.md' },
        section: { type: 'heading', target: 'Section A' },
        operation: 'replace',
        content: 'New.',
      }),
      createMockContext({ errors: obsidianPatchNote.errors }),
    );

    expect(seenTarget).toEqual(['Sandbox', 'Section A']);
    expect(out.section).toEqual({ type: 'heading', target: 'Sandbox::Section A' });
  });

  /**
   * Plugin v5.x separates a plain heading prepend from the section's content
   * by a blank line; a list item prepended to a section opening with a list
   * goes out as a `within` splice on that list, and an append beside a table
   * keeps the plain write.
   */
  it.each([
    [
      'prepends a list item flush against the list a section opens with',
      'prepend',
      '# Log\n## Today\n- one\n### Later\ntext\n',
      { scope: 'content', within: 0, content: '- zero\n' },
    ],
    [
      'appends a list item to a section ending in a table as the plain write',
      'append',
      '# Log\n## Today\n| a |\n| - |\n| 1 |\n',
      { content: '- zero' },
    ],
  ] as const)('%s, on both surfaces (plugin v5.x)', async (_l, operation, note, shape) => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(40));
    servePluginVersion(pool, '5.2.0');
    pool
      .intercept({ path: '/vault/Note.md', method: 'GET' })
      .reply(200, documentMapV2({ Log: { Today: { Later: {} } } }));
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, noteJson('Note.md', note));
    let instruction: Record<string, unknown> = {};
    pool.intercept({ path: '/vault/Note.md', method: 'PATCH' }).reply((opts) => {
      instruction = instructionOf(opts);
      return { statusCode: 200, data: '' };
    });
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(47));

    const res = await runToolContract(obsidianPatchNote, {
      target: { type: 'path', path: 'Note.md' },
      section: { type: 'heading', target: 'Log::Today' },
      operation,
      content: '- zero',
    });

    expect(instruction).toEqual({
      targetType: 'heading',
      target: ['Log', 'Today'],
      operation,
      ...shape,
      rejectIfContentPreexists: true,
    });
    expect(res.structuredContent).toEqual({
      path: 'Note.md',
      section: { type: 'heading', target: 'Log::Today' },
      operation,
      previousSizeInBytes: 40,
      currentSizeInBytes: 47,
    });
    const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toBe(
      [
        '**Patched Note.md**',
        `*Operation:* ${operation}`,
        '*Section:* heading → Log::Today',
        '*Size:* 40 → 47 bytes',
      ].join('\n'),
    );
  });

  it('surfaces an ambiguous bare leaf as a Conflict naming every candidate', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(300));
    servePluginVersion(pool, '5.2.0');
    pool
      .intercept({ path: '/vault/Note.md', method: 'GET' })
      .reply(200, documentMapV2({ Top: { Child: {} }, Other: { Child: {} } }));
    // No PATCH intercept — a write here would surface "No mock intercept".

    await expect(
      obsidianPatchNote.handler(
        obsidianPatchNote.input.parse({
          target: { type: 'path', path: 'Note.md' },
          section: { type: 'heading', target: 'Child' },
          operation: 'append',
          content: 'x',
        }),
        createMockContext({ errors: obsidianPatchNote.errors }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.Conflict,
      data: {
        reason: 'ambiguous_section',
        candidates: ['Top::Child', 'Other::Child'],
      },
    });
  });

  it('carries a repeated heading path to both wire surfaces as ambiguous_section', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(300));
    // # Root / ## Dup / ## Dup
    servePluginVersion(pool, '5.2.0');
    pool
      .intercept({ path: '/vault/Note.md', method: 'GET' })
      .reply(200, documentMapV2({ Root: { Dup: {}, [repeatKey('Dup', 1)]: {} } }));
    // No PATCH intercept — a write here would surface "No mock intercept".

    const res = await runToolContract(obsidianPatchNote, {
      target: { type: 'path', path: 'Note.md' },
      section: { type: 'heading', target: 'Root::Dup' },
      operation: 'append',
      content: 'x',
    });

    expect(res.isError).toBe(true);
    const error = (
      res.structuredContent as {
        error: { code: number; data: { candidates: string[]; path: string; reason: string } };
      }
    ).error;
    expect(error.code).toBe(JsonRpcErrorCode.Conflict);
    expect(error.data).toMatchObject({
      reason: 'ambiguous_section',
      path: 'Note.md',
      candidates: ['Root::Dup', 'Root::Dup'],
    });
    const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain("Heading 'Root::Dup' occurs 2 times in Note.md");
    expect(text).toContain('obsidian_replace_in_note');
    expect(text).toContain('reason ambiguous_section');
  });

  it('refuses a heading write below a repeated link definition, on both surfaces, before any PATCH', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(60));
    servePluginVersion(pool, '5.2.0');
    pool
      .intercept({ path: '/vault/Note.md', method: 'GET' })
      .reply(200, documentMapV2({ H: {}, Next: {} }));
    pool
      .intercept({ path: '/vault/Note.md', method: 'GET' })
      .reply(200, noteJson('Note.md', '[r_1]: /a\n[r_1]: /b\n\n# H\n\nbody\n\n# Next\n'));
    // No PATCH intercept — a write here would surface "No mock intercept".

    const res = await runToolContract(obsidianPatchNote, {
      target: { type: 'path', path: 'Note.md' },
      section: { type: 'heading', target: 'H' },
      operation: 'append',
      content: 'x',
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
      line: 2,
      recovery: { hint: expect.stringContaining('obsidian_replace_in_note') },
    });
    const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    // The label is one the caller copies into obsidian_replace_in_note, so it renders unescaped.
    expect(text).toContain('defines the link label `[r_1]` a second time');
    expect(text).toContain('obsidian_replace_in_note');
    expect(text).toContain('reason repeated_link_definition');
  });

  it('throws note_missing (NotFound) from the pre-PATCH HEAD, before any PATCH', async () => {
    // No PATCH intercept — a write here would surface "No mock intercept".
    harness.current().pool.intercept({ path: '/vault/Missing.md', method: 'HEAD' }).reply(404, '');

    await expect(
      obsidianPatchNote.handler(
        obsidianPatchNote.input.parse({
          target: { type: 'path', path: 'Missing.md' },
          section: { type: 'heading', target: 'X' },
          operation: 'append',
          content: 'y',
        }),
        createMockContext({ errors: obsidianPatchNote.errors }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'note_missing' },
    });
  });

  /** Plugin v5.x speaks markdown-patch 2.0: a JSON instruction body with an array heading target. */
  describe('on plugin v5.x', () => {
    const textOf = (res: Awaited<ReturnType<typeof runToolContract>>) =>
      res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

    /** HEAD before the write, the version report, the 2.0 map, and the note for heading levels. */
    function serveReads(content: string) {
      const pool = harness.current().pool;
      pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(300));
      servePluginVersion(pool, '5.2.0');
      pool
        .intercept({ path: '/vault/Note.md', method: 'GET' })
        .reply(200, documentMapV2({ Top: { Child: {} } }));
      pool
        .intercept({ path: '/vault/Note.md', method: 'GET' })
        .reply(200, noteJson('Note.md', content));
      return pool;
    }

    it('sends a JSON instruction and reports the write on both surfaces', async () => {
      const pool = serveReads('# Top\n## Child\nbody\n');
      let instruction: Record<string, unknown> = {};
      pool.intercept({ path: '/vault/Note.md', method: 'PATCH' }).reply((opts) => {
        instruction = instructionOf(opts);
        return { statusCode: 200, data: '' };
      });
      pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(320));

      const res = await runToolContract(obsidianPatchNote, {
        target: { type: 'path', path: 'Note.md' },
        section: { type: 'heading', target: 'Child' },
        operation: 'append',
        content: '### Sub\ntext',
      });

      expect(res.isError).toBeFalsy();
      // `### Sub` lands at level 3 in a level-2 section: one level down, as 2.0 counts it.
      expect(instruction).toEqual({
        targetType: 'heading',
        target: ['Top', 'Child'],
        operation: 'append',
        content: '# Sub\ntext',
        rejectIfContentPreexists: true,
      });
      expect(res.structuredContent).toEqual({
        path: 'Note.md',
        section: { type: 'heading', target: 'Top::Child' },
        operation: 'append',
        previousSizeInBytes: 300,
        currentSizeInBytes: 320,
      });
      const text = textOf(res);
      expect(text).toContain('heading → Top::Child');
      expect(text).toContain('300 → 320 bytes');
    });

    it('surfaces a heading the note lacks as section_target_missing with its recovery', async () => {
      const pool = harness.current().pool;
      pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(300));
      servePluginVersion(pool, '5.2.0');
      pool
        .intercept({ path: '/vault/Note.md', method: 'GET' })
        .reply(200, documentMapV2({ Top: {} }));
      pool.intercept({ path: '/vault/Note.md', method: 'PATCH' }).reply(404, {
        message: 'Not Found\ncould not resolve heading target ["Top","Nope"]',
        errorCode: 40400,
      });

      const res = await runToolContract(obsidianPatchNote, {
        target: { type: 'path', path: 'Note.md' },
        section: { type: 'heading', target: 'Top::Nope' },
        operation: 'append',
        content: 'x',
      });

      expect(res.isError).toBe(true);
      const { error } = res.structuredContent as {
        error: { code: number; data: { reason: string; recovery: { hint: string } } };
      };
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe('section_target_missing');
      expect(error.data.recovery.hint).toContain('document-map');
      expect(textOf(res)).toContain('Section target not found in Note.md');
      // The engine's own wording stays off the wire.
      expect(textOf(res)).not.toContain('could not resolve');
    });

    it('surfaces preexisting content as content_preexists', async () => {
      const pool = harness.current().pool;
      pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(300));
      servePluginVersion(pool, '5.2.0');
      pool.intercept({ path: '/vault/Note.md', method: 'PATCH' }).reply(409, {
        message: 'Conflict\nthe target already contains the content to append',
        errorCode: 40900,
      });

      const res = await runToolContract(obsidianPatchNote, {
        target: { type: 'path', path: 'Note.md' },
        section: { type: 'block', target: 'p1' },
        operation: 'append',
        content: ' more',
      });

      expect(res.isError).toBe(true);
      const { error } = res.structuredContent as { error: { data: { reason: string } } };
      expect(error.data.reason).toBe('content_preexists');
      expect(textOf(res)).toContain('applyIfContentPreexists');
    });

    it('rejects content whose heading would leave the section, on both surfaces, without writing', async () => {
      serveReads('# Top\n## Child\nbody\n');
      // No PATCH intercept: a write would surface "No mock intercept".

      const res = await runToolContract(obsidianPatchNote, {
        target: { type: 'path', path: 'Note.md' },
        section: { type: 'heading', target: 'Top::Child' },
        operation: 'append',
        content: '## Peer\ntext',
      });

      expect(res.isError).toBe(true);
      const { error } = res.structuredContent as {
        error: { code: number; data: { reason: string; recovery: { hint: string } } };
      };
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe('heading_outside_section');
      expect(error.data.recovery.hint).toContain("obsidian_append_to_note with `section: 'Top'`");
      expect(error.data.recovery.hint).toContain('without `section`');
      expect(error.data.recovery.hint).toContain('level 3 or deeper');
      const text = textOf(res);
      expect(text).toContain("Heading '## Peer' in the content is level 2");
      expect(text).toContain('heading_outside_section');
    });

    it('names the note-level append for a top-level section, which has no parent', async () => {
      const pool = harness.current().pool;
      pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(300));
      servePluginVersion(pool, '5.2.0');
      pool
        .intercept({ path: '/vault/Note.md', method: 'GET' })
        .reply(200, documentMapV2({ Top: {} }));
      pool
        .intercept({ path: '/vault/Note.md', method: 'GET' })
        .reply(200, noteJson('Note.md', '# Top\n'));

      const res = await runToolContract(obsidianPatchNote, {
        target: { type: 'path', path: 'Note.md' },
        section: { type: 'heading', target: 'Top' },
        operation: 'append',
        content: '# Another top\n',
      });

      const { error } = res.structuredContent as {
        error: { data: { reason: string; recovery: { hint: string } } };
      };
      expect(error.data.reason).toBe('heading_outside_section');
      expect(error.data.recovery.hint).not.toContain('parent');
      expect(error.data.recovery.hint).toContain('without `section`');
      expect(error.data.recovery.hint).toContain('level 2 or deeper');
    });

    it('surfaces a rejected table-row patch as patch_rejected with the declared recovery', async () => {
      const pool = harness.current().pool;
      pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(300));
      servePluginVersion(pool, '5.2.0');
      pool
        .intercept({ path: '/vault/Note.md', method: 'GET' })
        .reply(200, noteJson('Note.md', 'para ^tbl\n'));
      pool.intercept({ path: '/vault/Note.md', method: 'PATCH' }).reply(400, {
        errorCode: 40080,
        message:
          'The patch you provided could not be applied to the target content.\nblock "tbl" is not a table; row writes require a table block',
      });

      const res = await runToolContract(obsidianPatchNote, {
        target: { type: 'path', path: 'Note.md' },
        section: { type: 'block', target: 'tbl' },
        operation: 'append',
        content: '[["c","d"]]',
        contentType: 'json',
      });

      expect(res.isError).toBe(true);
      const { error } = res.structuredContent as {
        error: { code: number; data: { reason: string; recovery: { hint: string } } };
      };
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe('patch_rejected');
      expect(error.data.recovery.hint).toBe(
        obsidianPatchNote.errors?.find((e) => e.reason === 'patch_rejected')?.recovery,
      );
      const text = textOf(res);
      expect(text).toContain('not a table');
      expect(text).not.toContain('row writes require');
    });

    it('edits a unique heading under a repeated ancestor without leaking U+FC750 to either surface', async () => {
      const pool = harness.current().pool;
      pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(40));
      servePluginVersion(pool, '5.2.0');
      pool
        .intercept({ path: '/vault/Note.md', method: 'GET' })
        .reply(200, documentMapV2({ H: {}, [repeatKey('H', 1)]: { Sub: {} } }));
      pool
        .intercept({ path: '/vault/Note.md', method: 'GET' })
        .reply(200, noteJson('Note.md', '# H\nfirst\n# H\n## Sub\nx\n'));
      let wireTarget: unknown;
      pool.intercept({ path: '/vault/Note.md', method: 'PATCH' }).reply((opts) => {
        wireTarget = instructionOf(opts).target;
        return { statusCode: 200, data: '' };
      });
      pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(44));

      const res = await runToolContract(obsidianPatchNote, {
        target: { type: 'path', path: 'Note.md' },
        section: { type: 'heading', target: 'H::Sub' },
        operation: 'append',
        content: 'y',
      });

      expect(res.isError).toBeFalsy();
      expect(wireTarget).toEqual([repeatKey('H', 1), 'Sub']);
      expect(res.structuredContent).toMatchObject({
        path: 'Note.md',
        section: { type: 'heading', target: 'H::Sub' },
      });
      expect(JSON.stringify(res.structuredContent)).not.toContain('\u{FC750}');
      const text = textOf(res);
      expect(text).toContain('heading → H::Sub');
      expect(text).not.toContain('\u{FC750}');
    });

    it('refuses createTargetIfMissing under a repeated ancestor on both surfaces before any PATCH', async () => {
      const pool = harness.current().pool;
      pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(40));
      servePluginVersion(pool, '5.2.0');
      pool
        .intercept({ path: '/vault/Note.md', method: 'GET' })
        .reply(200, documentMapV2({ H: {}, [repeatKey('H', 1)]: {} }));

      const res = await runToolContract(obsidianPatchNote, {
        target: { type: 'path', path: 'Note.md' },
        section: { type: 'heading', target: 'H::New' },
        operation: 'append',
        content: 'y',
        patchOptions: { createTargetIfMissing: true },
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
      expect(JSON.stringify(res.structuredContent)).not.toContain('\u{FC750}');
      const text = textOf(res);
      expect(text).toContain('reason ambiguous_section');
      expect(text).not.toContain('\u{FC750}');
    });
  });

  describe('frontmatter_invalid on upstream HTTP 400 errorCode 40005 (#195)', () => {
    it('surfaces frontmatter_invalid with declared recovery on both wire surfaces', async () => {
      const pool = harness.current().pool;
      pool.intercept({ path: '/vault/BrokenYaml.md', method: 'HEAD' }).reply(200, '', cl(40));
      servePluginVersion(pool, '5.6.0');
      pool.intercept({ path: '/vault/BrokenYaml.md', method: 'PATCH' }).reply(400, {
        errorCode: 40005,
        message: 'Document frontmatter could not be parsed.',
      });

      const res = await runToolContract(obsidianPatchNote, {
        target: { type: 'path', path: 'BrokenYaml.md' },
        section: { type: 'frontmatter', target: 'status' },
        operation: 'replace',
        content: '"at-risk"',
        contentType: 'json',
      });

      expect(res.isError).toBe(true);
      const declared = obsidianPatchNote.errors?.find((e) => e.reason === 'frontmatter_invalid');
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
});
