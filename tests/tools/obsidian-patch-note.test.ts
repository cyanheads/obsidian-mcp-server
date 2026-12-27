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

describe('obsidian_patch_note', () => {
  it('PATCHes with the requested operation and reports both sizes (plugin v4.x headers)', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(800));
    servePluginVersion(pool, '4.2.0');
    pool
      .intercept({ path: '/vault/Note.md', method: 'GET' })
      .reply(200, noteJson('Note.md', 'a block ^abc123\n'));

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
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(300));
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
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(40));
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
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(300));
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
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(300));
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
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(60));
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

  it('throws note_missing (NotFound) from the read before the PATCH, before any PATCH', async () => {
    // No PATCH intercept — a write here would surface "No mock intercept".
    harness.current().pool.intercept({ path: '/vault/Missing.md', method: 'GET' }).reply(404, '');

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

    /** The raw read before the write, the version report, the 2.0 map, and the note for heading levels. */
    function serveReads(content: string) {
      const pool = harness.current().pool;
      pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(300));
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
      pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(300));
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
      pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(300));
      servePluginVersion(pool, '5.2.0');
      pool
        .intercept({ path: '/vault/Note.md', method: 'GET' })
        .reply(200, noteJson('Note.md', 'see more ^p1\n'));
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
      pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(300));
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
      pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(300));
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
      pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(40));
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
      pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, 'x'.repeat(40));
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
      const note = '---\na: [\n---\na block ^b\n';
      pool.intercept({ path: '/vault/BrokenYaml.md', method: 'GET' }).reply(200, note);
      servePluginVersion(pool, '5.6.0');
      pool
        .intercept({ path: '/vault/BrokenYaml.md', method: 'GET' })
        .reply(200, noteJson('BrokenYaml.md', note));
      pool.intercept({ path: '/vault/BrokenYaml.md', method: 'PATCH' }).reply(400, {
        errorCode: 40005,
        message: 'Document frontmatter could not be parsed.',
      });

      const res = await runToolContract(obsidianPatchNote, {
        target: { type: 'path', path: 'BrokenYaml.md' },
        section: { type: 'block', target: 'b' },
        operation: 'replace',
        content: 'at risk',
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

describe('obsidian_patch_note / calls sharing a note', () => {
  it('two patches sent at once both land, with sizes that follow on from each other', async () => {
    const vault = installNoteVault({ 'N.md': '---\nz: 0\n---\n' }, { plugin: '5.4.0' });
    const results = await Promise.all(
      ['a', 'b'].map((key) =>
        runToolContract(obsidianPatchNote, {
          target: { type: 'path', path: 'N.md' },
          section: { type: 'frontmatter', target: key },
          operation: 'replace',
          content: '1',
          contentType: 'json',
          patchOptions: { createTargetIfMissing: true },
        }),
      ),
    );
    expect(results.map((r) => r.structuredContent)).toMatchObject([
      { previousSizeInBytes: 13, currentSizeInBytes: 18 },
      { previousSizeInBytes: 18, currentSizeInBytes: 23 },
    ]);
    expect(vault.text('N.md')).toBe('---\nz: 0\na: 1\nb: 1\n---\n');
  });
});

describe('obsidian_patch_note / what the service writes itself', () => {
  type Input = Parameters<typeof runToolContract<typeof obsidianPatchNote>>[1];
  const patch = (extra: Pick<Input, 'content' | 'patchOptions' | 'section'>) =>
    runToolContract(obsidianPatchNote, {
      target: { type: 'path', path: 'N.md' },
      operation: 'replace',
      ...extra,
    });
  const textOf = (res: Awaited<ReturnType<typeof runToolContract>>) =>
    markdownText(res.content.map((b) => (b as { text?: string }).text ?? '').join('\n'));

  it('replaces a nested list item alone, and reports it on both surfaces', async () => {
    const vault = installNoteVault({ 'N.md': '- a\n\t- b\n\t- c ^x\n- d\n' });
    const res = await patch({ section: { type: 'block', target: 'x' }, content: '- c, done ^x' });
    expect(vault.text('N.md')).toBe('- a\n\t- b\n\t- c, done ^x\n- d\n');
    expect(vault.log.filter((line) => line.startsWith('PATCH'))).toEqual([]);
    expect(res.structuredContent).toEqual({
      path: 'N.md',
      section: { type: 'block', target: 'x' },
      operation: 'replace',
      previousSizeInBytes: 21,
      currentSizeInBytes: 27,
    });
    expect(textOf(res)).toContain('21 → 27 bytes');
  });

  it.each<[string, Input['section']]>([
    ['a nested block', { type: 'block', target: 'x' }],
    ['a property', { type: 'frontmatter', target: 'k' }],
  ])(
    'fails `conflict` with its recovery when the note keeps changing under %s',
    async (_label, section) => {
      const vault = installNoteVault({ 'N.md': '---\nk: 0\n---\n- a\n  - b ^x\n' });
      let n = 0;
      vault.before = ({ method }) => {
        if (method === 'PUT') vault.outside('N.md', `---\nk: ${++n}\n---\n- a\n  - b ^x\n`);
      };
      const res = await patch({ section, content: 'new' });
      expect(res.structuredContent).toMatchObject({ error: { data: { reason: 'conflict' } } });
      const declared = obsidianPatchNote.errors?.find((e) => e.reason === 'conflict');
      expect(textOf(res)).toContain(declared?.recovery as string);
      expect(vault.text('N.md')).toBe(`---\nk: ${n}\n---\n- a\n  - b ^x\n`);
    },
  );

  it('names the other spelling of a property it creates', async () => {
    const vault = installNoteVault({ 'N.md': '---\nStatus: a\n---\n' });
    const res = await patch({
      section: { type: 'frontmatter', target: 'status' },
      content: 'b',
      patchOptions: { createTargetIfMissing: true },
    });
    expect(vault.text('N.md')).toBe('---\nStatus: a\nstatus: b\n---\n');
    expect((res.structuredContent as { notice?: string }).notice).toContain(
      'The note also has `Status`, which differs only in letter case.',
    );
    expect(textOf(res)).toContain('The note also has Status, which differs only in letter case.');
  });

  it('says on both surfaces when a link to the block ID opens another block', async () => {
    const vault = installNoteVault({ 'N.md': '- a\n  - b ^x\n\nc ^X\n' });
    const res = await patch({ section: { type: 'block', target: 'x' }, content: '- d ^x' });
    const notice =
      'The note has `^x` more than once, letter case ignored. This write went to the block that `obsidian_get_note` returns for it, while a link to the ID opens the last one Obsidian indexes. To tell them apart, give one another ID with `obsidian_replace_in_note`.';
    expect(res.structuredContent).toMatchObject({ section: { target: 'x' }, notice });
    expect(res.content.map((b) => (b as { text?: string }).text ?? '').join('\n')).toContain(
      notice,
    );
    expect(vault.text('N.md')).toBe('- a\n  - d ^x\n\nc ^X\n');
  });

  it('says nothing about a block ID the note has once', async () => {
    installNoteVault({ 'N.md': 'a ^x\n\nb ^xy\n' });
    const res = await patch({ section: { type: 'block', target: 'x' }, content: 'c ^x' });
    expect(res.structuredContent).not.toHaveProperty('notice');
  });
});

describe('obsidian_patch_note / rename and delete', () => {
  type Input = Parameters<typeof runToolContract<typeof obsidianPatchNote>>[1];
  type Result = Awaited<ReturnType<typeof runToolContract>>;
  const change = (extra: Omit<Input, 'target'>) =>
    runToolContract(obsidianPatchNote, { target: { type: 'path', path: 'N.md' }, ...extra });
  const textOf = (res: Result) =>
    markdownText(res.content.map((b) => (b as { text?: string }).text ?? '').join('\n'));
  const errorOf = (res: Result) =>
    (res.structuredContent as { error: { data: Record<string, unknown>; message: string } }).error;

  const LOG = '# Log\n\n## Mon\n\n### Notes\n\na\n\n## Tue\n\n### Notes\n\n- b\n  - c ^c1\n';
  const TUESDAY = { type: 'heading', target: 'Log::Tue::Notes' } as const;

  it.each(['5.6.0', '5.4.0', '5.0.0', '4.0.3'] as const)(
    'changes the one heading or block meant on plugin %s, without a PATCH',
    async (plugin) => {
      const vault = installNoteVault({ 'N.md': LOG }, { plugin });
      const renamed = await change({ section: TUESDAY, operation: 'rename', content: 'Tasks' });
      expect(renamed.structuredContent).toEqual({
        path: 'N.md',
        section: { type: 'heading', target: 'Log::Tue::Tasks' },
        operation: 'rename',
        previousSizeInBytes: 62,
        currentSizeInBytes: 62,
      });
      expect(textOf(renamed)).toContain('Log::Tue::Tasks');
      expect(vault.text('N.md')).toBe(LOG.replace(/### Notes(?=\n\n- b)/, '### Tasks'));

      const item = await change({ section: { type: 'block', target: 'c1' }, operation: 'delete' });
      expect(item.structuredContent).toEqual({
        path: 'N.md',
        section: { type: 'block', target: 'c1' },
        operation: 'delete',
        previousSizeInBytes: 62,
        currentSizeInBytes: 52,
      });
      expect(textOf(item)).toContain('62 → 52 bytes');

      await change({ section: { type: 'heading', target: 'Log::Tue' }, operation: 'delete' });
      expect(vault.text('N.md')).toBe('# Log\n\n## Mon\n\n### Notes\n\na\n');
      expect(vault.log.filter((line) => line.startsWith('PATCH'))).toEqual([]);
    },
  );

  it('fails a repeated rename or delete, and leaves the note alone', async () => {
    const vault = installNoteVault({ 'N.md': '# Notes\n\nx ^x\n\n# Log\n\n## Notes\n\ny\n' });
    const calls = [
      { section: { type: 'block', target: 'x' }, operation: 'rename', content: 'z' },
      { section: { type: 'block', target: 'z' }, operation: 'delete' },
      { section: { type: 'heading', target: 'Notes' }, operation: 'delete' },
    ] as const;
    for (const call of calls) {
      expect((await change(call)).isError).toBeFalsy();
      const after = vault.text('N.md');
      const again = await change({
        ...call,
        patchOptions: { createTargetIfMissing: true, applyIfContentPreexists: true },
      });
      expect(errorOf(again).data.reason).toBe('section_target_missing');
      expect(vault.text('N.md')).toBe(after);
    }
    expect(vault.text('N.md')).toBe('# Log\n\n## Notes\n\ny\n');
  });

  it('names the full paths a bare heading name could mean, on both surfaces', async () => {
    const vault = installNoteVault({ 'N.md': LOG });
    const res = await change({
      section: { type: 'heading', target: 'Notes' },
      operation: 'delete',
    });
    const { data } = errorOf(res);
    expect(data).toMatchObject({
      reason: 'section_target_missing',
      candidates: ['Log::Mon::Notes', 'Log::Tue::Notes'],
    });
    const text = textOf(res);
    expect(text).toContain('Log::Mon::Notes');
    expect(text).toContain('Log::Tue::Notes');
    expect(text).toContain('If this repeats a call that may already have applied');
    expect(vault.text('N.md')).toBe(LOG);
  });

  it.each<[string, string, Omit<Input, 'target'>, string]>([
    [
      'a heading path the note has twice',
      '# A\n\n# A\n',
      { section: { type: 'heading', target: 'A' }, operation: 'rename', content: 'B' },
      'ambiguous_section',
    ],
    [
      'a block ID the note has twice',
      'a ^x\n\nb ^x\n',
      { section: { type: 'block', target: 'x' }, operation: 'delete' },
      'ambiguous_section',
    ],
    [
      'a name that reads back differently',
      '# A\n',
      { section: { type: 'heading', target: 'A' }, operation: 'rename', content: 'Learn #' },
      'invalid_name',
    ],
    [
      'an empty name',
      '# A\n',
      { section: { type: 'heading', target: 'A' }, operation: 'rename', content: '' },
      'invalid_name',
    ],
    [
      'a block that shares its lines',
      '> a ^x\n',
      { section: { type: 'block', target: 'x' }, operation: 'delete' },
      'nested_block',
    ],
  ])('refuses %s, with a way on, and writes nothing', async (_shape, note, call, reason) => {
    const vault = installNoteVault({ 'N.md': note });
    const res = await change(call);
    const { data } = errorOf(res);
    expect(data).toMatchObject({ path: 'N.md', reason });
    expect(textOf(res)).toContain((data.recovery as { hint: string }).hint);
    expect(vault.log.filter((line) => !line.startsWith('GET'))).toEqual([]);
  });

  it.each<[string, Omit<Input, 'target'>, string]>([
    ...(['append', 'prepend', 'replace', 'rename'] as const).map(
      (operation): [string, Omit<Input, 'target'>, string] => [
        `\`${operation}\` without \`content\``,
        { section: { type: 'heading', target: 'A' }, operation },
        'content_required',
      ],
    ),
    [
      '`delete` with `content`',
      { section: { type: 'heading', target: 'A' }, operation: 'delete', content: 'a' },
      'content_unexpected',
    ],
    [
      '`delete` of a property',
      { section: { type: 'frontmatter', target: 'k' }, operation: 'delete', content: 'a' },
      'operation_unsupported',
    ],
    [
      '`rename` of a property',
      { section: { type: 'frontmatter', target: 'k' }, operation: 'rename', content: 'j' },
      'operation_unsupported',
    ],
  ])('refuses %s before it reads the note', async (_call, call, reason) => {
    const vault = installNoteVault({ 'N.md': '---\nk: 1\n---\n# A\n\na\n' });
    const res = await change(call);
    expect(errorOf(res).data.reason).toBe(reason);
    const declared = obsidianPatchNote.errors?.find((e) => e.reason === reason);
    expect(textOf(res)).toContain(declared?.recovery as string);
    expect(vault.log).toEqual([]);
  });

  it('still clears a section with an empty replace, and takes an empty string on a delete', async () => {
    const vault = installNoteVault({ 'N.md': '- a\n  - b ^x\n\nc ^y\n' });
    const section = { type: 'block', target: 'x' } as const;
    await change({ section, operation: 'replace', content: '' });
    expect(vault.text('N.md')).toBe('- a\n   ^x\n\nc ^y\n');
    await change({
      section: { type: 'block', target: 'y' },
      operation: 'delete',
      content: '',
      contentType: 'json',
    });
    expect(vault.text('N.md')).toBe('- a\n   ^x\n');
  });

  it('says so on both surfaces when it joins what was above and below', async () => {
    const vault = installNoteVault({ 'N.md': '- a\n\nb ^x\n\n- c\n' });
    const res = await change({ section: { type: 'block', target: 'x' }, operation: 'delete' });
    expect(vault.text('N.md')).toBe('- a\n\n- c\n');
    expect((res.structuredContent as { notice?: string }).notice).toContain(
      'two lists with only a blank line between them are one list',
    );
    expect(textOf(res)).toContain('are one list, and indented text below a list is part of it');
  });

  it('says so on both surfaces when it takes one end of an Obsidian comment', async () => {
    const vault = installNoteVault({ 'N.md': '# A\n\na\n\n%%\n# hidden\n%%\n\n# B\n' });
    const res = await change({ section: { type: 'heading', target: 'A' }, operation: 'delete' });
    expect(vault.text('N.md')).toBe('# hidden\n%%\n\n# B\n');
    const said = 'The section held one end of an Obsidian comment';
    expect((res.structuredContent as { notice?: string }).notice).toContain(said);
    expect(textOf(res)).toContain(said);
  });

  it('says both when a delete cuts a comment and joins two lists', async () => {
    installNoteVault({ 'N.md': '- a\n\n%% b ^x\n\n- c\n' });
    const res = await change({ section: { type: 'block', target: 'x' }, operation: 'delete' });
    const { notice } = res.structuredContent as { notice?: string };
    expect(notice).toContain('two lists with only a blank line between them are one list');
    expect(notice).toContain('one end of an Obsidian comment');
  });

  it('finds the section again when the note changed under the write', async () => {
    const vault = installNoteVault({ 'N.md': '# A\n\na\n\n# B\n\nb\n' });
    let puts = 0;
    vault.before = ({ method }) => {
      if (method !== 'PUT' || puts++ > 0) return;
      vault.outside('N.md', '# New\n\nnew\n\n# A\n\na\n\n# B\n\nb\n');
    };
    const res = await change({ section: { type: 'heading', target: 'A' }, operation: 'delete' });
    expect(vault.text('N.md')).toBe('# New\n\nnew\n\n# B\n\nb\n');
    expect(res.structuredContent).toMatchObject({
      previousSizeInBytes: 27,
      currentSizeInBytes: 19,
    });
  });

  it('sends nothing for a rename to the name a heading has', async () => {
    const vault = installNoteVault({ 'N.md': '# A\n' });
    const res = await change({
      section: { type: 'heading', target: 'A' },
      operation: 'rename',
      content: '# A',
    });
    expect(res.structuredContent).toMatchObject({ previousSizeInBytes: 4, currentSizeInBytes: 4 });
    expect(vault.log.filter((line) => line.startsWith('PUT'))).toEqual([]);
  });
});

describe('obsidian_patch_note / `contentType: "json"` with content that is not JSON', () => {
  it('fails `json_invalid`, saying how to write the value', async () => {
    const vault = installNoteVault({ 'N.md': '---\nstatus: a\n---\n' });
    const res = await runToolContract(obsidianPatchNote, {
      target: { type: 'path', path: 'N.md' },
      content: 'draft',
      contentType: 'json',
      section: { type: 'frontmatter', target: 'status' },
      operation: 'replace',
    });
    const hint = obsidianPatchNote.errors?.find((e) => e.reason === 'json_invalid')?.recovery;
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
