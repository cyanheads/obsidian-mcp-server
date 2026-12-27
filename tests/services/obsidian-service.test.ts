/**
 * @fileoverview Integration tests for ObsidianService against a mocked
 * `undici.fetch`. Asserts URL building, header behavior, error classification,
 * and retry.
 * @module tests/services/obsidian-service.test
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  encodeVaultPath,
  type ObsidianFetch,
  ObsidianService,
  trimSlashes,
} from '@/services/obsidian/obsidian-service.js';
import type { NoteTarget } from '@/services/obsidian/types.js';
import { FILES, type FileName } from '../file-samples.js';
import {
  loadCapture,
  PROBE_BODY,
  type RawHit,
  seededRandom,
  simulateSimpleSearch,
} from '../fixtures/simple-search/simulate.js';
import {
  documentMapV2,
  type HeadingTree,
  installMovingTargetVault,
  instructionOf,
  MOVING_TARGET_NOTES,
  makeTestConfig,
  mockResponse,
  NON_PATH_TARGETS,
  noteJson,
  type PathMatcher,
  type ReplyFn,
  rejectionOf,
  repeatKey,
  servePluginVersion,
  setupHarness,
  type TestHarness,
} from '../helpers.js';
import { installNoteVault } from '../note-vault.js';

const harness = setupHarness();
let pool: TestHarness['pool'];
let service: ObsidianService;
let ctx: Context;

beforeEach(() => {
  pool = harness.current().pool;
  service = harness.current().service;
  ctx = createMockContext();
});

describe('ObsidianService.getStatus', () => {
  it('sends the API key so the authenticated-only fields come back', async () => {
    let seenAuth: string | undefined;
    pool.intercept({ path: '/', method: 'GET' }).reply((opts) => {
      const headers = opts.headers as Record<string, string>;
      seenAuth = headers.authorization ?? headers.Authorization;
      return {
        statusCode: 200,
        data: {
          status: 'OK',
          service: 'Obsidian Local REST API',
          authenticated: true,
          versions: { obsidian: '1.13.7', self: '5.0.3' },
          apiExtensions: [],
        },
      };
    });

    const status = await service.getStatus(ctx);
    expect(seenAuth).toBe('Bearer test-api-key');
    expect(status.status).toBe('OK');
    expect(status.authenticated).toBe(true);
    expect(status.apiExtensions).toEqual([]);
  });

  /**
   * `GET /` answers 200 for a wrong key and self-reports the rejection, so the
   * reachability payload still comes back — the misconfigured-key case reads
   * `authenticated: false` instead of throwing.
   */
  it('reports authenticated: false without throwing when the key is not accepted', async () => {
    pool.intercept({ path: '/', method: 'GET' }).reply(200, {
      status: 'OK',
      service: 'Obsidian Local REST API',
      authenticated: false,
      versions: { obsidian: '1.13.7', self: '5.0.3' },
    });

    const status = await service.getStatus(ctx);
    expect(status.authenticated).toBe(false);
    expect(status.apiExtensions).toBeUndefined();
  });

  it('trims extension manifests to the identity trio', async () => {
    pool.intercept({ path: '/', method: 'GET' }).reply(200, {
      status: 'OK',
      service: 'Obsidian Local REST API',
      authenticated: true,
      apiExtensions: [
        {
          id: 'local-rest-api-periodic-notes',
          name: 'Periodic Notes',
          version: '1.0.2',
          author: 'Adam Coddington',
          routes: ['/periodic/:period/*'],
          mcpTools: [{ name: 'periodic_note_get_path' }],
        },
      ],
    });

    const status = await service.getStatus(ctx);
    expect(status.apiExtensions).toEqual([
      { id: 'local-rest-api-periodic-notes', name: 'Periodic Notes', version: '1.0.2' },
    ]);
  });
});

describe('ObsidianService.getNoteContent', () => {
  it('GETs the encoded path with Accept: text/markdown', async () => {
    let seenAuth: string | undefined;
    let seenAccept: string | undefined;
    pool.intercept({ path: '/vault/Projects/My%20Note.md', method: 'GET' }).reply((opts) => {
      const headers = opts.headers as Record<string, string>;
      seenAuth = headers.authorization ?? headers.Authorization;
      seenAccept = headers.accept ?? headers.Accept;
      return { statusCode: 200, data: '# hello' };
    });

    const out = await service.getNoteContent(ctx, {
      type: 'path',
      path: 'Projects/My Note.md',
    });

    expect(out).toBe('# hello');
    expect(seenAuth).toBe('Bearer test-api-key');
    expect(seenAccept).toBe('text/markdown');
  });
});

describe('ObsidianService.getNoteJson', () => {
  it('uses the active-file path for target.type === "active"', async () => {
    pool.intercept({ path: '/active/', method: 'GET' }).reply(
      200,
      {
        path: 'today.md',
        content: 'body',
        frontmatter: {},
        tags: [],
        stat: { ctime: 0, mtime: 0, size: 4 },
      },
      { headers: { 'content-type': 'application/json' } },
    );

    const note = await service.getNoteJson(ctx, { type: 'active' });
    expect(note.path).toBe('today.md');
  });

  it('builds a periodic-dated URL with zero-padded YYYY/MM/DD', async () => {
    pool.intercept({ path: '/periodic/daily/2026/04/01/', method: 'GET' }).reply(
      200,
      {
        path: 'Daily/2026-04-01.md',
        content: 'daily',
        frontmatter: {},
        tags: [],
        stat: { ctime: 0, mtime: 0, size: 5 },
      },
      { headers: { 'content-type': 'application/json' } },
    );

    const note = await service.getNoteJson(ctx, {
      type: 'periodic',
      period: 'daily',
      date: '2026-04-01',
    });
    expect(note.path).toBe('Daily/2026-04-01.md');
  });

  it('rejects malformed dates with ValidationError', async () => {
    await expect(
      service.getNoteJson(ctx, {
        type: 'periodic',
        period: 'daily',
        date: 'not-a-date',
      }),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.ValidationError });
  });

  it('uses the current-period path when date is omitted', async () => {
    pool.intercept({ path: '/periodic/weekly/', method: 'GET' }).reply(
      200,
      {
        path: 'Weekly/Current.md',
        content: '',
        frontmatter: {},
        tags: [],
        stat: { ctime: 0, mtime: 0, size: 0 },
      },
      { headers: { 'content-type': 'application/json' } },
    );

    const note = await service.getNoteJson(ctx, { type: 'periodic', period: 'weekly' });
    expect(note.path).toBe('Weekly/Current.md');
  });
});

/**
 * Document-map reply matching the upstream markdown-patch 1.x shape: heading
 * paths flattened and `::`-joined, block ids bare.
 */
function documentMap(headings: string[]): {
  blocks: string[];
  frontmatterFields: string[];
  headings: string[];
} {
  return { headings, blocks: [], frontmatterFields: [] };
}

/**
 * Answer the reads a heading write makes on plugin v4.x before its PATCH: the
 * version report, the flat 1.x map (asserting its format pin), and the note
 * the repeat count scans.
 */
function serveV1HeadingReads(headings: string[], content: string): void {
  servePluginVersion(pool, '4.2.0');
  pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply((opts) => {
    expect(lowerCased(opts.headers)['markdown-patch-version']).toBe('1');
    return { statusCode: 200, data: documentMap(headings) };
  });
  pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply(200, noteJson('N.md', content));
}

describe('ObsidianService.patchNote header building (plugin v4.x)', () => {
  /**
   * Plugin v4.x ignores `Markdown-Patch-Version`; stating the format anyway
   * keeps a 1.x request unambiguous on any plugin that reads it.
   */
  it('emits Markdown-Patch-Version: 1, Operation, Target-Type, URL-encoded Target, Target-Delimiter, and option flags', async () => {
    let seenHeaders: Record<string, string> = {};
    serveV1HeadingReads(['Top', 'Top::Sub Title'], '# Top\n## Sub Title\n');
    pool.intercept({ path: '/vault/N.md', method: 'PATCH' }).reply((opts) => {
      seenHeaders = lowerCased(opts.headers);
      return { statusCode: 200, data: '' };
    });

    await service.patchNote(ctx, { type: 'path', path: 'N.md' }, 'inserted body', {
      operation: 'append',
      targetType: 'heading',
      target: 'Top::Sub Title',
      createTargetIfMissing: true,
      applyIfContentPreexists: true,
      trimTargetWhitespace: true,
      contentType: 'markdown',
    });

    expect(seenHeaders['markdown-patch-version']).toBe('1');
    expect(seenHeaders.operation).toBe('append');
    expect(seenHeaders['target-type']).toBe('heading');
    expect(seenHeaders.target).toBe(encodeURIComponent('Top::Sub Title'));
    expect(seenHeaders['target-delimiter']).toBe('::');
    expect(seenHeaders['create-target-if-missing']).toBe('true');
    // applyIfContentPreexists: true → no Reject header (force-apply, even if duplicate).
    expect(seenHeaders['reject-if-content-preexists']).toBeUndefined();
    expect(seenHeaders['trim-target-whitespace']).toBe('true');
    expect(seenHeaders['content-type']).toBe('text/markdown');
  });

  it('sends Reject-If-Content-Preexists by default to preserve idempotency under retries', async () => {
    let seenHeaders: Record<string, string> = {};
    servePluginVersion(pool, '4.2.0');
    pool.intercept({ path: '/vault/N.md', method: 'PATCH' }).reply((opts) => {
      seenHeaders = lowerCased(opts.headers);
      return { statusCode: 200, data: '' };
    });

    await service.patchNote(ctx, { type: 'path', path: 'N.md' }, '["a","b"]', {
      operation: 'append',
      targetType: 'block',
      target: 'tbl',
      contentType: 'json',
    });

    expect(seenHeaders['create-target-if-missing']).toBeUndefined();
    expect(seenHeaders['trim-target-whitespace']).toBeUndefined();
    expect(seenHeaders['content-type']).toBe('application/json');
    // Protective default — preserves the historical idempotent-by-default behavior
    // under the renamed/inverted markdown-patch 1.0 flag.
    expect(seenHeaders['reject-if-content-preexists']).toBe('true');
  });
});

describe('ObsidianService.patchNote on the 1.x header protocol', () => {
  it('sends heading content byte-for-byte — heading lines, CRLF, and edge blank lines untouched', async () => {
    const content = '\n### Sub\r\ntext\r\n\n';
    let seenBody: string | undefined;
    serveV1HeadingReads(['Top', 'Top::Child'], '# Top\n## Child\n');
    pool.intercept({ path: '/vault/N.md', method: 'PATCH' }).reply((opts) => {
      seenBody = opts.body;
      return { statusCode: 200, data: '' };
    });

    await service.patchNote(ctx, { type: 'path', path: 'N.md' }, content, {
      operation: 'append',
      targetType: 'heading',
      target: 'Top::Child',
      contentType: 'markdown',
    });

    expect(seenBody).toBe(content);
  });
});

describe('ObsidianService.getDocumentMap (plugin v4.x)', () => {
  it('pins Markdown-Patch-Version: 1 and returns the flat `::`-joined map as the plugin sent it', async () => {
    const flat = {
      headings: ['Top', 'Top::Child', '::Untitled child'],
      blocks: ['abc123', 'def456'],
      frontmatterFields: ['title', 'tags'],
    };
    let seenHeaders: Record<string, string> = {};
    servePluginVersion(pool, '4.2.0');
    pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply((opts) => {
      seenHeaders = lowerCased(opts.headers);
      return { statusCode: 200, data: flat };
    });

    await expect(service.getDocumentMap(ctx, { type: 'path', path: 'N.md' })).resolves.toEqual(
      flat,
    );
    expect(seenHeaders['markdown-patch-version']).toBe('1');
    expect(seenHeaders.accept).toBe('application/vnd.olrapi.document-map+json');
  });
});

/**
 * `obsidian_get_note` with `format: "section"` matches a heading leaf at any
 * depth, so agents learn the bare form from reads and carry it into writes.
 * The service expands it against the document map rather than handing upstream
 * a locator its PATCH targeting rejects.
 */
describe('ObsidianService.patchNote heading-leaf resolution', () => {
  /**
   * Capture the target of a single PATCH as a `::`-joined locator, whichever
   * format carried it: the 1.x `Target` header, or the 2.0 instruction's
   * `target` (an array for headings).
   */
  function capturePatchTarget(): { seen: () => string } {
    let target = '';
    pool.intercept({ path: '/vault/N.md', method: 'PATCH' }).reply((opts) => {
      const header = lowerCased(opts.headers).target;
      if (header !== undefined) {
        target = decodeURIComponent(header);
      } else {
        const sent = instructionOf(opts).target as string | string[];
        target = Array.isArray(sent) ? sent.join('::') : sent;
      }
      return { statusCode: 200, data: '' };
    });
    return { seen: () => target };
  }

  /**
   * Answer the reads a heading write makes on plugin v5.x before its PATCH:
   * the version report, the markdown-patch 2.0 document map, and — for a
   * write to a heading the note has — one read of `note`, which the write
   * checks for repeated link definitions. Any other read fails the test.
   */
  function serveMap(headings: HeadingTree, note?: string): void {
    servePluginVersion(pool, '5.2.0');
    pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply((opts) => {
      const headers = lowerCased(opts.headers);
      expect(headers.accept).toBe('application/vnd.olrapi.document-map+json');
      expect(headers['markdown-patch-version']).toBe('2');
      return { statusCode: 200, data: documentMapV2(headings) };
    });
    if (note === undefined) return;
    pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply((opts) => {
      expect(lowerCased(opts.headers).accept).toBe('application/vnd.olrapi.note+json');
      return { statusCode: 200, data: noteJson('N.md', note) };
    });
  }

  const patch = (target: string, extra: Record<string, unknown> = {}) =>
    service.patchNote(ctx, { type: 'path', path: 'N.md' }, 'body', {
      operation: 'append',
      targetType: 'heading',
      target,
      contentType: 'markdown',
      ...extra,
    });

  it('expands a uniquely-matching bare leaf to its full Parent::Child path', async () => {
    serveMap({ Top: { Child: {}, Sibling: {} } }, '# Top\n## Child\n## Sibling\n');
    const patched = capturePatchTarget();

    await expect(patch('Sibling')).resolves.toBe('Top::Sibling');
    expect(patched.seen()).toBe('Top::Sibling');
  });

  it('prefers an exact map entry over expanding it as a leaf', async () => {
    serveMap({ Top: {}, Other: { Top: {} } }, '# Top\n# Other\n## Top\n');
    const patched = capturePatchTarget();

    await expect(patch('Top')).resolves.toBe('Top');
    expect(patched.seen()).toBe('Top');
  });

  it('rejects a leaf matching several headings instead of writing to the first', async () => {
    serveMap({ Top: { Child: {} }, Other: { Child: {} } });
    // No PATCH intercept: reaching the write would surface "No mock intercept".

    await expect(patch('Child')).rejects.toMatchObject({
      code: JsonRpcErrorCode.Conflict,
      message: expect.stringContaining('Top::Child, Other::Child'),
      data: {
        reason: 'ambiguous_section',
        candidates: ['Top::Child', 'Other::Child'],
        recovery: { hint: expect.stringContaining('Top::Child') },
      },
    });
  });

  it('passes an unknown leaf through so Create-Target-If-Missing still creates it', async () => {
    serveMap({ Top: {} });
    const patched = capturePatchTarget();

    await expect(patch('Brand New', { createTargetIfMissing: true })).resolves.toBe('Brand New');
    expect(patched.seen()).toBe('Brand New');
  });

  it('sends a locator that already carries the delimiter unexpanded', async () => {
    serveMap({ Top: { Child: {} }, Child: {} }, '# Top\n## Child\n# Child\n');
    const patched = capturePatchTarget();

    await expect(patch('Top::Child')).resolves.toBe('Top::Child');
    expect(patched.seen()).toBe('Top::Child');
  });

  it('expands a leaf and counts its repeats from a single map read, reading the note once', async () => {
    const reads = { map: 0, note: 0 };
    servePluginVersion(pool, '5.2.0');
    for (let i = 0; i < 2; i++) {
      pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply((opts) => {
        if (lowerCased(opts.headers).accept === 'application/vnd.olrapi.note+json') {
          reads.note++;
          return { statusCode: 200, data: noteJson('N.md', '# Top\n## Child\n') };
        }
        reads.map++;
        return { statusCode: 200, data: documentMapV2({ Top: { Child: {} } }) };
      });
    }
    const patched = capturePatchTarget();

    await expect(patch('Child')).resolves.toBe('Top::Child');
    expect(patched.seen()).toBe('Top::Child');
    expect(reads).toEqual({ map: 1, note: 1 });
  });

  /**
   * `Section A` is a heading leaf in the fixture map, so a lookup would expand
   * it — reaching the PATCH with the bare name is what proves no lookup ran.
   * No document-map GET is intercepted either, so one would fail the test.
   */
  it('skips the map fetch for block targets', async () => {
    servePluginVersion(pool, '5.2.0');
    pool
      .intercept({ path: '/vault/N.md', method: 'GET' })
      .reply(200, noteJson('N.md', 'a block ^Section A\n'));
    const patched = capturePatchTarget();

    await expect(
      service.patchNote(ctx, { type: 'path', path: 'N.md' }, 'body', {
        operation: 'append',
        targetType: 'block',
        target: 'Section A',
        contentType: 'markdown',
      }),
    ).resolves.toBe('Section A');
    expect(patched.seen()).toBe('Section A');
  });

  /**
   * The 1.x map the PATCH resolves against keys headings by full path, so a
   * path that repeats is listed once, at its last position — the PATCH lands
   * on the last occurrence while a section read returns the first. The 2.0 map
   * keeps a key per repeat, and the resolver counts those. Each case names the
   * note it stands for; the tree is what the plugin serves for it.
   */
  describe('a heading path that repeats in the note', () => {
    it('writes a full path that occurs once', async () => {
      // The 2.0 map alone counts the repeats; the note's single read checks its link definitions.
      serveMap({ Root: { Dup: {}, Other: {} } }, '# Root\n## Dup\n## Other\n');
      const patched = capturePatchTarget();

      await expect(patch('Root::Dup')).resolves.toBe('Root::Dup');
      expect(patched.seen()).toBe('Root::Dup');
    });

    it('writes a root-level exact map entry whose leaf also sits under a parent', async () => {
      serveMap({ X: { Dup: {} }, Dup: {} }, '# X\n## Dup\n# Dup\n');
      const patched = capturePatchTarget();

      await expect(patch('Dup')).resolves.toBe('Dup');
      expect(patched.seen()).toBe('Dup');
    });

    it('rejects a nested full path that repeats, naming every occurrence', async () => {
      // # Root / ## Dup / ## Dup
      serveMap({ Root: { Dup: {}, [repeatKey('Dup', 1)]: {} } });
      // No PATCH intercept: reaching the write would surface "No mock intercept".

      const err = await rejectionOf(patch('Root::Dup'));
      expect(err.code).toBe(JsonRpcErrorCode.Conflict);
      expect(err.message).toBe(
        "Heading 'Root::Dup' occurs 2 times in N.md, so a section write cannot tell which one to edit.",
      );
      expect(err.data).toMatchObject({
        path: 'N.md',
        reason: 'ambiguous_section',
        candidates: ['Root::Dup', 'Root::Dup'],
        recovery: { hint: expect.stringContaining('obsidian_replace_in_note') },
      });
    });

    it('rejects a root-level heading that repeats, reached as an exact map entry', async () => {
      // # Dup / # Dup
      serveMap({ Dup: {}, [repeatKey('Dup', 1)]: {} });

      await expect(patch('Dup')).rejects.toMatchObject({
        code: JsonRpcErrorCode.Conflict,
        data: { reason: 'ambiguous_section', candidates: ['Dup', 'Dup'] },
      });
    });

    it('rejects a bare leaf whose one expansion repeats, naming both the leaf and the path', async () => {
      // # Root / ## Dup / ## Dup
      serveMap({ Root: { Dup: {}, [repeatKey('Dup', 1)]: {} } });

      const err = await rejectionOf(patch('Dup'));
      expect(err.message).toBe(
        "Heading 'Dup' (Root::Dup) occurs 2 times in N.md, so a section write cannot tell which one to edit.",
      );
      expect(err.data).toMatchObject({
        reason: 'ambiguous_section',
        candidates: ['Root::Dup', 'Root::Dup'],
      });
    });

    it('rejects a repeat three levels down', async () => {
      // # A / ## B / ### C / ### C / ### C / ## D
      serveMap({ A: { B: { C: {}, [repeatKey('C', 1)]: {}, [repeatKey('C', 2)]: {} }, D: {} } });

      await expect(patch('A::B::C')).rejects.toMatchObject({
        data: { reason: 'ambiguous_section', candidates: ['A::B::C', 'A::B::C', 'A::B::C'] },
      });
    });

    it('rejects a path that repeats because its parent does', async () => {
      // # A / ## B / # A / ## B
      serveMap({ A: { B: {} }, [repeatKey('A', 1)]: { B: {} } });

      await expect(patch('A::B')).rejects.toMatchObject({
        data: { reason: 'ambiguous_section', candidates: ['A::B', 'A::B'] },
      });
    });

    it('counts repeats under an untitled heading', async () => {
      // ## / ### Request body / ### Request body
      serveMap({ '': { 'Request body': {}, [repeatKey('Request body', 1)]: {} } });

      await expect(patch('::Request body')).rejects.toMatchObject({
        data: { reason: 'ambiguous_section', candidates: ['::Request body', '::Request body'] },
      });
    });

    it('counts past sixteen repeats, where the suffix takes two digits', async () => {
      const repeats = Object.fromEntries(
        Array.from({ length: 18 }, (_, i) => [i === 0 ? 'Dup' : repeatKey('Dup', i), {}]),
      );
      serveMap(repeats);

      const err = await rejectionOf(patch('Dup'));
      expect(err.message).toContain("Heading 'Dup' occurs 18 times");
    });

    /**
     * Plugin v4.x serves only the flat 1.x map, which lists a repeated path
     * once. The resolver expands against it and counts repeats in the note body
     * instead.
     */
    describe('on a plugin that serves only the flat 1.x map', () => {
      function serveFlatMapThenNote(headings: string[], content: string): void {
        servePluginVersion(pool, '4.2.0');
        pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply((opts) => {
          expect(lowerCased(opts.headers)['markdown-patch-version']).toBe('1');
          return { statusCode: 200, data: documentMap(headings) };
        });
        pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply((opts) => {
          expect(lowerCased(opts.headers).accept).toBe('application/vnd.olrapi.note+json');
          return { statusCode: 200, data: noteJson('N.md', content) };
        });
      }

      it('expands a leaf against the flat map and writes a path that occurs once', async () => {
        serveFlatMapThenNote(['Top', 'Top::Child'], '# Top\n## Child\n');
        const patched = capturePatchTarget();

        await expect(patch('Child')).resolves.toBe('Top::Child');
        expect(patched.seen()).toBe('Top::Child');
      });

      it('rejects a path the note body repeats', async () => {
        serveFlatMapThenNote(['Root', 'Root::Dup'], '# Root\n## Dup\na\n## Dup\n');

        await expect(patch('Root::Dup')).rejects.toMatchObject({
          data: { reason: 'ambiguous_section', candidates: ['Root::Dup', 'Root::Dup'] },
        });
      });

      /** The plugin's parser reads none of these second `## Dup` lines as a heading. */
      it.each([
        ['a heading line after an HTML line', '# Root\n## Dup\na\n\n<br>\n## Dup\n'],
        ['a heading line continuing a list item', '# Root\n## Dup\na\n\n- item\n  ## Dup\n'],
        [
          'a heading line inside an HTML comment',
          '# Root\n## Dup\na\n\n<!--\n## Dup\n\nold\n-->\n',
        ],
      ])('writes a path the note body holds once, beside %s', async (_label, content) => {
        serveFlatMapThenNote(['Root', 'Root::Dup'], content);
        const patched = capturePatchTarget();

        await expect(patch('Root::Dup')).resolves.toBe('Root::Dup');
        expect(patched.seen()).toBe('Root::Dup');
      });

      it('rejects a path the note body repeats through a setext heading', async () => {
        serveFlatMapThenNote(['Root', 'Root::Dup'], '# Root\n## Dup\na\n\nDup\n---\n');

        await expect(patch('Root::Dup')).rejects.toMatchObject({
          data: { reason: 'ambiguous_section', candidates: ['Root::Dup', 'Root::Dup'] },
        });
      });
    });
  });
});

/** `headers` with every name lower-cased, so a lookup does not depend on the caller's casing. */
function lowerCased(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
}

describe('ObsidianService error classification', () => {
  it('classifies 401 as Unauthorized with a remediation message', async () => {
    pool
      .intercept({ path: '/vault/x.md', method: 'GET' })
      .reply(401, { errorCode: 401, message: 'bad token' });

    await expect(service.getNoteContent(ctx, { type: 'path', path: 'x.md' })).rejects.toMatchObject(
      {
        code: JsonRpcErrorCode.Unauthorized,
        message: expect.stringContaining('OBSIDIAN_API_KEY'),
      },
    );
  });

  it('classifies 403 as Forbidden', async () => {
    pool.intercept({ path: '/vault/x.md', method: 'GET' }).reply(403, { message: 'nope' });

    await expect(service.getNoteContent(ctx, { type: 'path', path: 'x.md' })).rejects.toMatchObject(
      { code: JsonRpcErrorCode.Forbidden },
    );
  });

  it('classifies 404 on /active/ with no_active_file reason', async () => {
    pool.intercept({ path: '/active/', method: 'GET' }).reply(404, { message: 'no active' });

    await expect(service.getNoteJson(ctx, { type: 'active' })).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: expect.stringContaining('No file is currently active'),
      data: { reason: 'no_active_file' },
    });
  });

  it('classifies 404 on /periodic/ with periodic_not_found reason', async () => {
    pool
      .intercept({ path: '/periodic/daily/2026/04/28/', method: 'GET' })
      .reply(404, { message: 'no daily' });
    /**
     * The 404 is ambiguous without the plugin's capability report, so the
     * service reads one before classifying. This fixture is the install where
     * the periodic routes do exist — an extension-backed v5.0.3 — which is the
     * case that keeps the plain "note does not exist" reason.
     */
    pool.intercept({ path: '/', method: 'GET' }).reply(200, {
      status: 'OK',
      service: 'Obsidian Local REST API',
      authenticated: true,
      versions: { obsidian: '1.13.7', self: '5.0.3' },
      apiExtensions: [{ id: 'local-rest-api-periodic-notes' }],
    });

    await expect(
      service.getNoteJson(ctx, { type: 'periodic', period: 'daily', date: '2026-04-28' }),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'periodic_not_found' },
    });
  });

  it('classifies 404 on a vault path with note_missing reason', async () => {
    pool.intercept({ path: '/vault/x.md', method: 'GET' }).reply(404, { message: 'gone' });

    await expect(service.getNoteContent(ctx, { type: 'path', path: 'x.md' })).rejects.toMatchObject(
      {
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'note_missing' },
      },
    );
  });

  it('classifies 404 on /commands/ with command_unknown reason', async () => {
    pool
      .intercept({ path: '/commands/unknown%3Acmd/', method: 'POST' })
      .reply(404, { message: 'no such command' });

    const err = await rejectionOf(service.executeCommand(ctx, 'unknown:cmd'));

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: expect.stringContaining('Unknown Obsidian command: unknown:cmd.'),
      data: { reason: 'command_unknown', commandId: 'unknown:cmd' },
    });
    // The ID is the caller's `commandId`, not a vault path.
    expect(Object.hasOwn(err.data ?? {}, 'path')).toBe(false);
  });

  it('classifies 405 as ValidationError with path_is_directory reason', async () => {
    pool.intercept({ path: '/vault/dir.md', method: 'GET' }).reply(405, { message: 'directory' });

    await expect(
      service.getNoteContent(ctx, { type: 'path', path: 'dir.md' }),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'path_is_directory' },
    });
  });

  it('classifies an unrecognized 400 as ValidationError without relaying the upstream text', async () => {
    pool
      .intercept({ path: '/vault/x.md', method: 'GET' })
      .reply(400, { message: 'plugin-said-gk29xb' });

    const err = await rejectionOf(service.getNoteContent(ctx, { type: 'path', path: 'x.md' }));

    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    // The path is the caller's own and stays; the plugin's wording does not.
    expect(err.message).toContain('x.md');
    expect(err.message).not.toContain('plugin-said-gk29xb');
  });

  it('classifies the 1.x invalid-target 400 as section_target_missing', async () => {
    serveV1HeadingReads(['Elsewhere'], '# Elsewhere\n');
    pool.intercept({ path: '/vault/N.md', method: 'PATCH' }).reply(400, {
      errorCode: 40080,
      message: 'The patch you provided could not be applied to the target content.\ninvalid-target',
    });

    await expect(
      service.patchNote(ctx, { type: 'path', path: 'N.md' }, 'body', {
        operation: 'append',
        targetType: 'heading',
        target: 'Missing',
        contentType: 'markdown',
      }),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining('Section target not found'),
      data: { reason: 'section_target_missing' },
    });
  });

  /**
   * On a case-insensitive filesystem, Obsidian's `Vault.create` refuses a
   * whole-file write to a path its case-sensitive index does not hold when the
   * disk already has the file under another spelling — Local REST API 5.2.0
   * answers HTTP 500 with this body. Queued four deep so a retry would be
   * counted rather than surfacing as a missing intercept.
   */
  describe('500 "File already exists" on a whole-file write', () => {
    const fileExistsBody = {
      message: 'Internal Server Error\nFile already exists.',
      errorCode: 50000,
    };

    /** Queue the same 500 reply four deep; the returned function counts the requests that reached it. */
    function queue500(method: 'GET' | 'POST' | 'PUT', path: string, data: object): () => number {
      let attempts = 0;
      for (let i = 0; i < 4; i++) {
        pool.intercept({ path, method }).reply(() => {
          attempts++;
          return { statusCode: 500, data };
        });
      }
      return () => attempts;
    }

    it.each([
      ['a PUT', 'PUT', () => service.writeNote(ctx, { type: 'path', path: 'Notes/Case.md' }, 'x')],
      [
        'a POST append',
        'POST',
        () => service.appendToNote(ctx, { type: 'path', path: 'Notes/Case.md' }, 'y'),
      ],
    ] as const)(
      'classifies %s as Conflict case_variant_exists and sends it once',
      async (_label, method, call) => {
        const attempts = queue500(method, '/vault/Notes/Case.md', fileExistsBody);

        const err = await rejectionOf(call());

        expect(attempts()).toBe(1);
        expect(err.code).toBe(JsonRpcErrorCode.Conflict);
        // The caller's path and the reason, nothing derived from the upstream body.
        expect(err.data).toEqual({ path: 'Notes/Case.md', reason: 'case_variant_exists' });
        expect(err.message).toContain('Notes/Case.md');
        expect(err.message).not.toContain('Internal Server Error');
      },
    );

    it.each([
      [
        'any other 500 on a PUT',
        'PUT',
        { message: 'Internal Server Error\nEBUSY' },
        () => service.writeNote(ctx, { type: 'path', path: 'N.md' }, 'x'),
      ],
      [
        'the phrase inside other text on a PUT',
        'PUT',
        {
          message: "Internal Server Error\nEEXIST: file already exists, mkdir '/v/Notes/a.md'",
          errorCode: 50000,
        },
        () => service.writeNote(ctx, { type: 'path', path: 'N.md' }, 'x'),
      ],
      [
        'the same body on a note read',
        'GET',
        fileExistsBody,
        () => service.getNoteContent(ctx, { type: 'path', path: 'N.md' }),
      ],
    ] as const)('leaves %s as ServiceUnavailable, retried', async (_label, method, data, call) => {
      const attempts = queue500(method, '/vault/N.md', data);

      const err = await rejectionOf(call());

      expect(attempts()).toBe(4);
      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.data).toMatchObject({ status: 500 });
      expect(err.data?.reason).toBeUndefined();
    });

    it('leaves the same 500 on a command POST as ServiceUnavailable', async () => {
      pool
        .intercept({ path: '/commands/file-explorer%3Anew-file/', method: 'POST' })
        .reply(500, fileExistsBody);

      const err = await rejectionOf(service.executeCommand(ctx, 'file-explorer:new-file'));

      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.data?.reason).toBeUndefined();
    });
  });

  it('routes 500 through the framework helper as ServiceUnavailable', async () => {
    // GET is retry-safe and ServiceUnavailable is transient, so the call
    // exhausts its budget — queue one reply per attempt rather than a single
    // intercept, which would surface a "no intercept" error instead.
    for (let i = 0; i < 4; i++) {
      pool.intercept({ path: '/vault/x.md', method: 'GET' }).reply(500, { message: 'kaboom' });
    }

    await expect(service.getNoteContent(ctx, { type: 'path', path: 'x.md' })).rejects.toMatchObject(
      {
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: expect.stringContaining('Obsidian Local REST API'),
      },
    );
  });
});

describe('ObsidianService search', () => {
  it('text search hits /search/simple/ with query + contextLength as query params', async () => {
    let seenPath = '';
    pool
      .intercept({
        path: (p) => {
          const s = p as string;
          if (s.startsWith('/search/simple/')) seenPath = s;
          return s.startsWith('/search/simple/');
        },
        method: 'POST',
      })
      .reply(200, [{ filename: 'x.md', matches: [] }], {
        headers: { 'content-type': 'application/json' },
      });

    await service.searchText(ctx, 'hello world', 50);
    expect(seenPath).toContain('query=hello+world');
    expect(seenPath).toContain('contextLength=50');
  });

  it('jsonlogic search uses the JSONLogic content type and JSON-stringifies the body', async () => {
    let seenBody = '';
    let seenContentType = '';
    pool.intercept({ path: '/search/', method: 'POST' }).reply((opts) => {
      const headers = opts.headers as Record<string, string>;
      seenContentType = headers['content-type'] ?? headers['Content-Type'] ?? '';
      seenBody = String(opts.body ?? '');
      return { statusCode: 200, data: [] };
    });

    const logic = { glob: ['*.md', { var: 'path' }] };
    await service.searchJsonLogic(ctx, logic);
    expect(seenContentType).toBe('application/vnd.olrapi.jsonlogic+json');
    expect(JSON.parse(seenBody)).toEqual(logic);
  });
});

/**
 * Local REST API 5.1.0+ widens a body window by one code unit rather than
 * split a surrogate pair, so a window whose left edge would land on the low
 * half of an emoji starts one character early and every offset derived from
 * `min(start, contextLength)` is one short. Issue #135.
 */
describe('ObsidianService.searchText / offsets across surrogate-pair window edges', () => {
  const replyWith = (hits: RawHit[]) =>
    pool
      .intercept({ path: (p) => p.startsWith('/search/simple/'), method: 'POST' })
      .reply(200, hits, { headers: { 'content-type': 'application/json' } });

  /** Strip `match.source`, the shape a plugin older than 5.0.3 sends. */
  const withoutSource = (hits: RawHit[]): RawHit[] =>
    hits.map((h) => ({
      ...h,
      matches: h.matches.map((m) => ({
        context: m.context,
        match: { start: m.match.start, end: m.match.end },
      })),
    }));

  it.each([
    ['with match.source', (h: RawHit[]) => h],
    ['without match.source', withoutSource],
  ])(
    'lands on the match when upstream widened the left edge (real capture, %s)',
    async (_l, shape) => {
      replyWith(shape(loadCapture('surrogate')));
      const [hit] = await service.searchText(ctx, 'surrotok', 100);
      const m = hit?.matches[0];
      expect(m?.match).toEqual({ start: 2206, end: 2214, contextStart: 101, contextEnd: 109 });
      expect(m?.context.slice(m.match.contextStart, m.match.contextEnd)).toBe('surrotok');
      expect(PROBE_BODY.slice(2206 - 101, 2206 - 101 + (m?.context.length ?? 0))).toBe(m?.context);
    },
  );

  it.each([
    {
      label: 'window opening exactly on a whole pair (no widening)',
      body: `y😀${'x'.repeat(98)}surrotok end.`,
    },
    {
      label: 'pair wholly inside the window',
      body: `${'x'.repeat(50)}😀${'x'.repeat(60)}surrotok`,
    },
    {
      label: 'right edge widened, left edge untouched',
      body: `${'x'.repeat(120)}surrotok${'x'.repeat(99)}😀tail`,
    },
    { label: 'left edge clipped at the note start', body: `😀${'x'.repeat(40)}surrotok` },
  ])('leaves the offset alone: $label', async ({ body }) => {
    const { hits, truth } = simulateSimpleSearch([{ path: 'N.md', body }], 'surrotok', 100);
    replyWith(hits);
    const [hit] = await service.searchText(ctx, 'surrotok', 100);
    const m = hit?.matches[0];
    expect(m?.match.contextStart).toBe(truth.get('N.md')?.[0]?.contextStart);
    expect(m?.context.slice(m.match.contextStart, m.match.contextEnd)).toBe('surrotok');
  });

  /**
   * A body window equal to the basename, where both readings reproduce the
   * token: the basename heuristic can only guess, and `match.source` knows.
   */
  it('reads the subject off match.source when the plugin sends it', async () => {
    // body 'XYZab-ab-ab'; 'ab' at 6 with contextLength 3 → window body.slice(3, 11) = 'ab-ab-ab'.
    replyWith([
      {
        filename: 'ab-ab-ab.md',
        matches: [{ context: 'ab-ab-ab', match: { start: 6, end: 8, source: 'content' } }],
      },
    ]);
    const [hit] = await service.searchText(ctx, 'ab', 3);
    expect(hit?.matches[0]?.match).toEqual({ start: 6, end: 8, contextStart: 3, contextEnd: 5 });
  });

  it('keeps upstream-only fields such as match.source off the returned match', async () => {
    replyWith(loadCapture('surrogate'));
    const [hit] = await service.searchText(ctx, 'surrotok', 100);
    expect(Object.keys(hit?.matches[0]?.match ?? {}).sort()).toEqual([
      'contextEnd',
      'contextStart',
      'end',
      'start',
    ]);
  });

  /**
   * Random bodies dense with astral characters, so window edges land on both
   * halves of a pair at every `contextLength`. The seed is in the test name.
   */
  it.each([1, 2, 3])('derives exact offsets for every span (property, seed %i)', async (seed) => {
    const rand = seededRandom(seed);
    const alphabet = ['a', 'b', ' ', '😀', '𝒳', 'é', '\n', 'tok'];
    for (let run = 0; run < 150; run++) {
      const len = 20 + Math.floor(rand() * 200);
      let body = '';
      while (body.length < len) body += alphabet[Math.floor(rand() * alphabet.length)];
      body += ' tok';
      const contextLength = 1 + Math.floor(rand() * 12);
      const withSource = rand() < 0.5;
      const { hits, truth } = simulateSimpleSearch(
        [{ path: 'Dir/probe tok.md', body }],
        'tok',
        contextLength,
        { withSource },
      );
      replyWith(hits);
      const [hit] = await service.searchText(ctx, 'tok', contextLength);
      const expected = truth.get('Dir/probe tok.md') ?? [];
      const got = hit?.matches.map((m) => m.match.contextStart);
      expect(
        got,
        `seed ${seed} run ${run} body ${JSON.stringify(body)} L ${contextLength}`,
      ).toEqual(expected.map((t) => t.contextStart));
    }
  });
});

/** Each intercept matches one exact URL, so any other query string finds no intercept and rejects. */
describe('ObsidianService.openInUi', () => {
  it('sends newLeaf=true as a query param when requested', async () => {
    pool.intercept({ path: '/open/Folder/Note.md?newLeaf=true', method: 'POST' }).reply(200, '');

    await expect(
      service.openInUi(ctx, 'Folder/Note.md', { newLeaf: true }),
    ).resolves.toBeUndefined();
  });

  it.each([
    ['undefined', undefined],
    ['false', { newLeaf: false }],
  ] as const)('omits the query string when newLeaf is %s', async (_l, opts) => {
    pool.intercept({ path: '/open/Folder/Note.md', method: 'POST' }).reply(200, '');

    await expect(service.openInUi(ctx, 'Folder/Note.md', opts)).resolves.toBeUndefined();
  });
});

describe('ObsidianService.noteExists', () => {
  const note = { type: 'path', path: 'Notes/N.md' } as const;

  it.each([
    [200, true],
    [404, false],
  ])('asks the index with one bodiless request: %i is %j', async (status, exists) => {
    const sent: unknown[] = [];
    const svc = new ObsidianService(makeTestConfig(), async (url, init) => {
      const { Accept } = init.headers as Record<string, string>;
      sent.push([init.method, new URL(url).pathname, Accept]);
      return mockResponse(null, {
        status,
        headers: { 'content-disposition': 'attachment; filename="Notes/N.md"' },
      });
    });

    expect(await svc.noteExists(ctx, note)).toBe(exists);
    expect(sent).toEqual([['HEAD', '/vault/Notes/N.md', 'application/vnd.olrapi.note+json']]);
  });

  it('reports any other status as an error, never as a missing note', async () => {
    const svc = new ObsidianService(makeTestConfig(), async () =>
      mockResponse(null, { status: 401 }),
    );
    await expect(svc.noteExists(ctx, note)).rejects.toMatchObject({
      code: JsonRpcErrorCode.Unauthorized,
    });
  });

  /**
   * For a file it reads from the disk instead of the index, the plugin sets
   * `Content-Disposition`, then fails 500 when it knows no media type for the
   * name: `license` for `LICENSE`, `board.canvas` for `Board.canvas`.
   */
  it.each([
    ['license', true, false],
    ['Boards/board.canvas', true, false],
    ['license', false, 'error'],
    ['Notes/N.md', true, 'error'],
  ] as const)('a 500 for %s, naming the file: %j, is %j', async (path, named, outcome) => {
    const svc = new ObsidianService(makeTestConfig(), async () =>
      mockResponse(null, {
        status: 500,
        headers: named ? { 'content-disposition': `attachment; filename="${path}"` } : {},
      }),
    );
    const answer = svc.noteExists(ctx, { type: 'path', path });
    if (outcome === 'error') {
      await expect(answer).rejects.toMatchObject({ data: { status: 500 } });
    } else {
      expect(await answer).toBe(outcome);
    }
  });

  it('refuses a path outside the read scope before any request', async () => {
    let requests = 0;
    const svc = new ObsidianService(makeTestConfig({ readPaths: ['public'] }), async () => {
      requests++;
      return mockResponse(null, { status: 200 });
    });
    await expect(svc.noteExists(ctx, note)).rejects.toMatchObject({
      data: { reason: 'path_forbidden' },
    });
    expect(requests).toBe(0);
  });
});

describe('ObsidianService — reads that return a file’s text', () => {
  const READS = {
    getTextNote: async (svc: ObsidianService, target: NoteTarget) =>
      (await svc.getTextNote(createMockContext(), target)).content,
    getTextContent: (svc: ObsidianService, target: NoteTarget) =>
      svc.getTextContent(createMockContext(), target),
    getDocumentMap: async (svc: ObsidianService, target: NoteTarget) => {
      await svc.getDocumentMap(createMockContext(), target);
      return;
    },
  };
  const NAMES = Object.keys(FILES) as FileName[];

  describe.each(Object.entries(READS))('%s', (_name, read) => {
    it.each(NAMES)('%s, by path and as the active file', async (name) => {
      const file = FILES[name];
      const vault = installNoteVault({ [name]: file.bytes }, { active: name });
      for (const target of [{ type: 'path', path: name }, { type: 'active' }] as const) {
        const result = read(vault.service, target);
        if (file.read) {
          const text = await result;
          // The text of a byte-order mark is left out, and U+FFFD stands for each byte that did not decode.
          if (text !== undefined) expect(text).toBe(new TextDecoder().decode(file.bytes));
          continue;
        }
        const err = await rejectionOf(result);
        expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(err.data).toEqual({ path: name, reason: 'not_text' });
      }
    });
  });

  it('asks nothing extra of a .md note, and one raw read of any other file', async () => {
    const vault = installNoteVault({ 'a.md': 'x\n', 'B.MD': 'x\n', 'a.csv': 'x\n' });
    for (const path of ['a.md', 'B.MD', 'a.csv']) {
      await vault.service.getTextNote(createMockContext(), { type: 'path', path });
    }
    expect(vault.log).toEqual([
      'GET /vault/a.md',
      'GET /vault/B.MD',
      'GET /vault/a.csv',
      'GET /vault/a.csv',
    ]);
  });

  it('gates the path before the raw read', async () => {
    const vault = installNoteVault(
      { 'Private/r.pdf': FILES['report.pdf'].bytes },
      { config: { readPaths: ['notes'] } },
    );
    for (const read of Object.values(READS)) {
      const err = await rejectionOf(read(vault.service, { type: 'path', path: 'Private/r.pdf' }));
      expect(err.data).toMatchObject({ reason: 'path_forbidden' });
    }
    expect(vault.log).toEqual([]);
  });

  it('getNoteJson and getNoteContent still answer for a PDF, which open and delete need', async () => {
    const vault = installNoteVault({ 'r.pdf': FILES['report.pdf'].bytes });
    const target = { type: 'path', path: 'r.pdf' } as const;
    expect((await vault.service.getNoteJson(createMockContext(), target)).path).toBe('r.pdf');
    expect(await vault.service.getNoteContent(createMockContext(), target)).toContain('%PDF');
  });
});

describe('ObsidianService.tryGetSize / getSize', () => {
  it('returns the Content-Length header value on a 200 HEAD', async () => {
    pool
      .intercept({ path: '/vault/N.md', method: 'HEAD' })
      .reply(200, '', { headers: { 'content-length': '1024' } });

    const size = await service.tryGetSize(ctx, { type: 'path', path: 'N.md' });
    expect(size).toBe(1024);
  });

  it('returns null on a 404 HEAD (file does not exist)', async () => {
    pool.intercept({ path: '/vault/missing.md', method: 'HEAD' }).reply(404, '');

    expect(await service.tryGetSize(ctx, { type: 'path', path: 'missing.md' })).toBeNull();
  });

  it('routes non-2xx, non-404 statuses through the error classifier', async () => {
    pool.intercept({ path: '/vault/N.md', method: 'HEAD' }).reply(401, { message: 'bad token' });

    await expect(service.tryGetSize(ctx, { type: 'path', path: 'N.md' })).rejects.toMatchObject({
      code: JsonRpcErrorCode.Unauthorized,
    });
  });

  it('throws when the upstream omits Content-Length on a successful HEAD', async () => {
    pool.intercept({ path: '/vault/N.md', method: 'HEAD' }).reply(200, '');

    await expect(service.tryGetSize(ctx, { type: 'path', path: 'N.md' })).rejects.toThrow(
      /missing Content-Length/,
    );
  });

  it.each(['not-a-number', '1.5', '-5'])('rejects a Content-Length of %j', async (length) => {
    pool
      .intercept({ path: '/vault/N.md', method: 'HEAD' })
      .reply(200, '', { headers: { 'content-length': length } });

    await expect(service.tryGetSize(ctx, { type: 'path', path: 'N.md' })).rejects.toThrow(
      /invalid Content-Length/,
    );
  });

  it('getSize throws note_missing on 404', async () => {
    pool.intercept({ path: '/vault/missing.md', method: 'HEAD' }).reply(404, '');

    await expect(service.getSize(ctx, { type: 'path', path: 'missing.md' })).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'note_missing', path: 'missing.md' },
    });
  });

  it('getSize returns the size on a successful HEAD', async () => {
    pool
      .intercept({ path: '/vault/N.md', method: 'HEAD' })
      .reply(200, '', { headers: { 'content-length': '42' } });

    expect(await service.getSize(ctx, { type: 'path', path: 'N.md' })).toBe(42);
  });
});

describe('ObsidianService directory guard on note reads', () => {
  /**
   * Local REST API answers a note-read URL that names a folder with `200` and a
   * JSON listing, for every `Accept` type — so these fixtures reply exactly the
   * way the upstream does (bare `application/json`, no `Content-Disposition`)
   * and assert the service refuses to hand the listing back as a note.
   */
  const listing = { files: ['a.md', 'b.md', 'nested/'] };
  const listingHeaders = { 'content-type': 'application/json; charset=utf-8' };

  /** `data` carries no recovery of its own — the framework fills the calling tool's contract hint. */
  it('getNoteContent rejects a folder listing instead of returning it as the body', async () => {
    pool.intercept({ path: '/vault/Inbox', method: 'GET' }).reply(200, listing, {
      headers: listingHeaders,
    });

    const err = await rejectionOf(service.getNoteContent(ctx, { type: 'path', path: 'Inbox' }));
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toEqual({ path: 'Inbox', reason: 'path_is_directory' });
  });

  it('getNoteJson rejects a folder listing', async () => {
    pool
      .intercept({ path: '/vault/Inbox', method: 'GET' })
      .reply(200, listing, { headers: listingHeaders });

    await expect(service.getNoteJson(ctx, { type: 'path', path: 'Inbox' })).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'path_is_directory' },
    });
  });

  it('getDocumentMap rejects a folder listing', async () => {
    servePluginVersion(pool, '5.2.0');
    pool
      .intercept({ path: '/vault/Inbox', method: 'GET' })
      .reply(200, listing, { headers: listingHeaders });

    await expect(
      service.getDocumentMap(ctx, { type: 'path', path: 'Inbox' }),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'path_is_directory' },
    });
  });

  /**
   * Built over a bare fetch rather than the harness: a `HEAD` reply has no body
   * for the harness to recognize as a listing, and this case is precisely about
   * the response headers.
   */
  it('tryGetSize rejects a folder instead of reporting the listing byte count as a note size', async () => {
    const svc = new ObsidianService(makeTestConfig(), async () =>
      mockResponse('', {
        status: 200,
        headers: { ...listingHeaders, 'content-length': '226' },
      }),
    );

    await expect(svc.tryGetSize(ctx, { type: 'path', path: 'Inbox' })).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'path_is_directory' },
    });
  });

  it('noteExists rejects a folder instead of reporting it as a note', async () => {
    const svc = new ObsidianService(makeTestConfig(), async () =>
      mockResponse('', { status: 200, headers: listingHeaders }),
    );

    await expect(svc.noteExists(ctx, { type: 'path', path: 'Inbox' })).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'path_is_directory' },
    });
  });

  it('tryGetSize accepts a file HEAD carrying the filename header', async () => {
    const svc = new ObsidianService(makeTestConfig(), async () =>
      mockResponse('', {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': 'attachment; filename="data.json"',
          'content-length': '19',
        },
      }),
    );

    expect(await svc.tryGetSize(ctx, { type: 'path', path: 'data.json' })).toBe(19);
  });

  it('serves a vault .json file — application/json with a filename — as a normal note', async () => {
    pool.intercept({ path: '/vault/data.json', method: 'GET' }).reply(200, '{"files":["decoy"]}', {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': 'attachment; filename="data.json"',
      },
    });

    await expect(service.getNoteContent(ctx, { type: 'path', path: 'data.json' })).resolves.toBe(
      '{"files":["decoy"]}',
    );
  });

  /**
   * The guard's negative side: an absent `Content-Disposition` only means
   * folder when the reply is also the bare `application/json` the listing uses.
   * The note projections declare their own `+json` media types and have to read
   * as notes on their own. Built over a bare fetch because the harness attaches
   * a `Content-Disposition` to every `/vault/` file reply, so no fixture can
   * express the upstream omitting it.
   */
  it('reads a note+json reply carrying no Content-Disposition as a note, not a folder', async () => {
    const svc = new ObsidianService(makeTestConfig(), async () =>
      mockResponse(
        JSON.stringify({
          path: 'a.md',
          content: 'body',
          frontmatter: {},
          tags: [],
          stat: { ctime: 1, mtime: 2, size: 4 },
        }),
        { status: 200, headers: { 'content-type': 'application/vnd.olrapi.note+json' } },
      ),
    );

    await expect(svc.getNoteJson(ctx, { type: 'path', path: 'a.md' })).resolves.toMatchObject({
      path: 'a.md',
    });
  });

  it('leaves listFiles alone — the folder-listing route is not a note read', async () => {
    pool
      .intercept({ path: '/vault/Inbox/', method: 'GET' })
      .reply(200, listing, { headers: listingHeaders });

    await expect(service.listFiles(ctx, 'Inbox')).resolves.toMatchObject({ files: listing.files });
  });

  it('leaves the /active/ route alone — it always resolves to one file', async () => {
    pool.intercept({ path: '/active/', method: 'GET' }).reply(
      200,
      {
        path: 'today.md',
        content: 'body',
        frontmatter: {},
        tags: [],
        stat: { ctime: 1, mtime: 2, size: 4 },
      },
      { headers: listingHeaders },
    );

    await expect(service.getNoteJson(ctx, { type: 'active' })).resolves.toMatchObject({
      path: 'today.md',
    });
  });
});

/**
 * The mirror of the directory guard: a listing URL that names a file. Local
 * REST API answers `GET /vault/<file>/` with `200` and the file's own body
 * (trailing slash is a no-op upstream, verified against v5.0.3), so the
 * listing route needs the same `Content-Disposition` discriminator read the
 * other way round.
 */
describe('ObsidianService file guard on directory listings', () => {
  const fileHeaders = {
    'content-type': 'text/markdown; charset=utf-8',
    'content-disposition': 'attachment; filename="Note.md"',
  };

  /** `data` carries no recovery of its own — the framework fills the calling tool's contract hint. */
  it('listFiles rejects a file path instead of parsing its body as a listing', async () => {
    pool.intercept({ path: '/vault/Note.md/', method: 'GET' }).reply(200, '# hello', {
      headers: fileHeaders,
    });

    const err = await rejectionOf(service.listFiles(ctx, 'Note.md'));
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toEqual({ path: 'Note.md', reason: 'path_is_file' });
  });

  /**
   * The case the body-shape test cannot reach: a vault `.json` file parses
   * cleanly, so nothing downstream notices until `files` turns out to be
   * `undefined` mid-walk. Only the header discriminator catches it.
   */
  it('listFiles rejects a vault .json file whose body happens to parse', async () => {
    pool.intercept({ path: '/vault/data.json/', method: 'GET' }).reply(200, '{"a":1}', {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': 'attachment; filename="data.json"',
      },
    });

    await expect(service.listFiles(ctx, 'data.json')).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'path_is_file' },
    });
  });

  it('classifies a listing 404 as directory_missing, not note_missing', async () => {
    pool
      .intercept({ path: '/vault/Missing/', method: 'GET' })
      .reply(404, { message: 'Not Found', errorCode: 40400 });

    await expect(service.listFiles(ctx, 'Missing')).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'directory_missing', path: 'Missing' },
    });
  });
});

/**
 * Local REST API v5.0.2 removed the built-in `/periodic/` routes; the
 * companion API extension re-adds them as same-origin 307 aliases. A periodic
 * 404 therefore means two different things depending on the plugin version and
 * whether that extension is registered, which the service settles with one
 * cached authenticated `GET /`.
 */
describe('ObsidianService periodic capability probe', () => {
  const PERIODIC_EXTENSION_ID = 'local-rest-api-periodic-notes';

  function capabilityBody(self: string, extensions?: Array<{ id: string }>): unknown {
    return {
      status: 'OK',
      service: 'Obsidian Local REST API',
      authenticated: true,
      versions: { obsidian: '1.13.7', self },
      ...(extensions ? { apiExtensions: extensions } : {}),
    };
  }

  /** Queue `n` `GET /` replies with the same body, counting how many are consumed. */
  function queueProbe(body: unknown, n = 1): { calls: () => number } {
    let calls = 0;
    for (let i = 0; i < n; i++) {
      pool.intercept({ path: '/', method: 'GET' }).reply(() => {
        calls++;
        return {
          statusCode: 200,
          data: body,
          responseOptions: { headers: { 'content-type': 'application/json' } },
        };
      });
    }
    return { calls: () => calls };
  }

  function queuePeriodic404(n = 1): void {
    for (let i = 0; i < n; i++) {
      pool
        .intercept({ path: '/periodic/daily/', method: 'GET' })
        .reply(404, { message: 'Not Found', errorCode: 40400 });
    }
  }

  const readDaily = (c: Context = ctx) =>
    service.getNoteJson(c, { type: 'periodic', period: 'daily' });

  it('throws periodic_unsupported on 5.0.2+ with the extension absent', async () => {
    queuePeriodic404();
    queueProbe(capabilityBody('5.0.3', []));

    await expect(readDaily()).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'periodic_unsupported' },
    });
  });

  it('keeps periodic_not_found on 5.0.2+ with the extension registered', async () => {
    queuePeriodic404();
    queueProbe(capabilityBody('5.0.3', [{ id: PERIODIC_EXTENSION_ID }]));

    await expect(readDaily()).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'periodic_not_found' },
    });
  });

  it('keeps periodic_not_found on a pre-5.0.2 plugin reporting no apiExtensions key', async () => {
    queuePeriodic404();
    queueProbe(capabilityBody('5.0.1'));

    await expect(readDaily()).rejects.toMatchObject({
      data: { reason: 'periodic_not_found' },
    });
  });

  it('keeps periodic_not_found on a pre-5.0.2 plugin that does report an empty apiExtensions', async () => {
    queuePeriodic404();
    queueProbe(capabilityBody('5.0.1', []));

    await expect(readDaily()).rejects.toMatchObject({
      data: { reason: 'periodic_not_found' },
    });
  });

  it('keeps periodic_not_found when the version is unreadable', async () => {
    queuePeriodic404();
    queueProbe({ status: 'OK', service: 'Obsidian Local REST API', apiExtensions: [] });

    await expect(readDaily()).rejects.toMatchObject({
      data: { reason: 'periodic_not_found' },
    });
  });

  /** A diagnostic request must never sink the response it was issued to diagnose. */
  it('keeps periodic_not_found when the probe itself fails', async () => {
    queuePeriodic404();
    pool.intercept({ path: '/', method: 'GET' }).reply(() => {
      throw new TypeError('probe kaboom');
    });

    await expect(readDaily()).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'periodic_not_found' },
    });
  });

  it('probes once across two periodic 404s', async () => {
    queuePeriodic404(2);
    const probe = queueProbe(capabilityBody('5.0.3', []), 3);

    await expect(readDaily()).rejects.toMatchObject({
      data: { reason: 'periodic_unsupported' },
    });
    await expect(readDaily()).rejects.toMatchObject({
      data: { reason: 'periodic_unsupported' },
    });
    expect(probe.calls()).toBe(1);
  });

  /**
   * `periodic_disabled` is a 400 from the native route on a pre-5.0.2 install —
   * a different status entirely, so it must not consult the probe at all. No
   * `GET /` intercept is registered: one would surface as a failed probe rather
   * than a hard error, so the count assertion is what pins it.
   */
  it('leaves the periodic_disabled 400 branch alone, without probing', async () => {
    let probeCalls = 0;
    pool.intercept({ path: '/', method: 'GET' }).reply(() => {
      probeCalls++;
      return { statusCode: 200, data: capabilityBody('5.0.1') };
    });
    pool
      .intercept({ path: '/periodic/quarterly/', method: 'GET' })
      .reply(400, { message: 'Specified period is not enabled', errorCode: 40000 });

    await expect(
      service.appendToNote(ctx, { type: 'periodic', period: 'quarterly' }, 'x'),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'periodic_disabled' },
    });
    expect(probeCalls).toBe(0);
  });

  it('sends the API key on the capability probe', async () => {
    queuePeriodic404();
    let seenAuth: string | undefined;
    pool.intercept({ path: '/', method: 'GET' }).reply((opts) => {
      const headers = opts.headers as Record<string, string>;
      seenAuth = headers.authorization ?? headers.Authorization;
      return { statusCode: 200, data: capabilityBody('5.0.3', []) };
    });

    await expect(readDaily()).rejects.toMatchObject({
      data: { reason: 'periodic_unsupported' },
    });
    expect(seenAuth).toBe('Bearer test-api-key');
  });
});

describe('ObsidianService path-traversal enforcement', () => {
  /**
   * Default test config leaves `readPaths` / `writePaths` unset, so `PathPolicy`
   * short-circuits and `encodeVaultPath` is the only thing standing between a
   * caller-supplied path and the upstream URL. These tests assert traversal is
   * rejected before any HTTP request is issued — no `pool.intercept` calls are
   * set up, so an escaped fetch would surface "No mock intercept" (a generic
   * Error classified differently than `ValidationError`) and fail the
   * assertion below.
   *
   * Cross-platform: forward-slash (POSIX, HTTP-native) and backslash (Windows,
   * LLM-guess) traversal must both be blocked at every service entry point.
   */
  const FS_TRAVERSAL = '../etc/passwd';
  const WIN_TRAVERSAL = '..\\..\\Windows\\System32\\config\\SAM';

  describe.each([
    ['POSIX `../`', FS_TRAVERSAL, '../scratch'],
    ['Windows `..\\`', WIN_TRAVERSAL, '..\\scratch'],
    ['mixed separators', 'foo/..\\bar', 'foo\\../bar'],
  ])('via %s traversal', (_label, target, dir) => {
    it.each([
      ['getNoteContent', () => service.getNoteContent(ctx, { type: 'path', path: target })],
      ['getNoteJson', () => service.getNoteJson(ctx, { type: 'path', path: target })],
      ['getDocumentMap', () => service.getDocumentMap(ctx, { type: 'path', path: target })],
      ['writeNote', () => service.writeNote(ctx, { type: 'path', path: target }, 'body')],
      ['appendToNote', () => service.appendToNote(ctx, { type: 'path', path: target }, 'body')],
      ['deleteNote', () => service.deleteNote(ctx, { type: 'path', path: target })],
      ['tryGetSize', () => service.tryGetSize(ctx, { type: 'path', path: target })],
      ['getSize', () => service.getSize(ctx, { type: 'path', path: target })],
      ['listFiles', () => service.listFiles(ctx, dir)],
      ['openInUi', () => service.openInUi(ctx, target)],
    ])('rejects %s with ValidationError before fetching', async (_method, call) => {
      await expect(call()).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'path_traversal' },
      });
    });
  });

  it.each([
    ['POSIX', FS_TRAVERSAL],
    ['Windows', WIN_TRAVERSAL],
  ])('rejects patchNote traversal — %s', async (_label, path) => {
    await expect(
      service.patchNote(ctx, { type: 'path', path }, 'body', {
        operation: 'append',
        targetType: 'heading',
        target: 'H',
      }),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'path_traversal' },
    });
  });

  describe('legitimate cross-platform paths still flow through to fetch', () => {
    /**
     * Sanity check the inverse: encoder doesn't false-positive on legal paths.
     * These exercise the full pipeline end-to-end with an interceptor.
     */
    it('Unix-style dotfile path reaches upstream', async () => {
      pool.intercept({ path: '/vault/.obsidian/config.json', method: 'GET' }).reply(200, '# hi');
      await expect(
        service.getNoteContent(ctx, { type: 'path', path: '.obsidian/config.json' }),
      ).resolves.toBe('# hi');
    });

    it('Windows-style separator normalizes to forward-slash URL', async () => {
      pool.intercept({ path: '/vault/Projects/My%20Note.md', method: 'GET' }).reply(200, '# hi');
      await expect(
        service.getNoteContent(ctx, { type: 'path', path: 'Projects\\My Note.md' }),
      ).resolves.toBe('# hi');
    });

    it('unicode filename reaches upstream URL-encoded', async () => {
      pool
        .intercept({ path: '/vault/notes/%F0%9F%9A%80.md', method: 'GET' })
        .reply(200, '# rocket');
      await expect(
        service.getNoteContent(ctx, { type: 'path', path: 'notes/🚀.md' }),
      ).resolves.toBe('# rocket');
    });
  });
});

describe('trimSlashes', () => {
  it.each([
    ['an empty path', '', ''],
    ['a lone slash', '/', ''],
    ['only slashes', '///', ''],
    ['leading and trailing slashes', '//a/b//', 'a/b'],
    ['an interior slash run', 'a///b', 'a///b'],
    ['backslashes, which it keeps', '\\a\\', '\\a\\'],
    ['surrounding spaces, which it keeps', ' /a/ ', ' /a/ '],
  ])('trims %s exactly as `/^\\/+|\\/+$/g` does', (_label, path, expected) => {
    expect(path.replace(/^\/+|\/+$/g, '')).toBe(expected);
    expect(trimSlashes(path)).toBe(expected);
  });
});

describe('encodeVaultPath', () => {
  describe('forward-slash paths (POSIX, HTTP-native)', () => {
    it('preserves slashes between segments and encodes per-segment', () => {
      expect(encodeVaultPath('Projects/My Note.md')).toBe('Projects/My%20Note.md');
    });

    it('strips empty leading/trailing slashes', () => {
      expect(encodeVaultPath('/foo/')).toBe('foo');
    });

    it('encodes unicode (Latin, Greek, CJK, emoji) per segment', () => {
      expect(encodeVaultPath('café/π.md')).toBe('caf%C3%A9/%CF%80.md');
      expect(encodeVaultPath('日本語/メモ.md')).toBe(
        '%E6%97%A5%E6%9C%AC%E8%AA%9E/%E3%83%A1%E3%83%A2.md',
      );
      expect(encodeVaultPath('notes/🚀.md')).toBe('notes/%F0%9F%9A%80.md');
    });

    it('encodes URL-reserved characters per segment', () => {
      expect(encodeVaultPath('a/b c/d&e.md')).toBe('a/b%20c/d%26e.md');
      expect(encodeVaultPath('q?/r#.md')).toBe('q%3F/r%23.md');
      expect(encodeVaultPath('a+b/c=d.md')).toBe('a%2Bb/c%3Dd.md');
    });

    it('does not decode pre-encoded segments (preserves caller intent)', () => {
      // Re-encoding `%` to `%25` is the safe behavior — never decode user
      // input mid-flight.
      expect(encodeVaultPath('Pre%20Encoded/note.md')).toBe('Pre%2520Encoded/note.md');
    });

    it('collapses consecutive slashes', () => {
      expect(encodeVaultPath('foo//bar///baz.md')).toBe('foo/bar/baz.md');
    });
  });

  describe('backslash paths (Windows, mixed)', () => {
    /**
     * Windows users (and LLMs guessing at filesystem conventions) may send
     * paths with `\` separators. The encoder normalizes to `/` so the
     * upstream URL is well-formed and traversal segments are detected
     * regardless of which separator the caller used.
     */
    it('splits on backslash and rejoins with forward slash', () => {
      expect(encodeVaultPath('Projects\\My Note.md')).toBe('Projects/My%20Note.md');
    });

    it('handles mixed separators', () => {
      expect(encodeVaultPath('a/b\\c/d\\e.md')).toBe('a/b/c/d/e.md');
    });

    it('strips empty leading/trailing backslashes', () => {
      expect(encodeVaultPath('\\foo\\')).toBe('foo');
      expect(encodeVaultPath('\\\\foo\\\\')).toBe('foo');
    });

    it('does not split on URL-encoded backslash (%5C is a literal byte)', () => {
      // %5C arrives as the 3-char string '%5C' (not a literal backslash),
      // so split sees it as part of the segment.
      expect(encodeVaultPath('foo%5Cbar.md')).toBe('foo%255Cbar.md');
    });
  });

  describe('path-traversal guard', () => {
    /**
     * `..` is unreserved per RFC 3986 so encodeURIComponent leaves it intact,
     * and PathPolicy short-circuits to allow when OBSIDIAN_READ_PATHS is
     * unset. Without this guard, traversal would reach the upstream URL.
     */
    it.each([
      ['leading ..', '../etc/passwd'],
      ['leading ./', './foo.md'],
      ['middle ..', 'foo/../bar.md'],
      ['middle .', 'foo/./bar.md'],
      ['trailing ..', 'foo/..'],
      ['trailing .', 'foo/.'],
      ['only ..', '..'],
      ['only .', '.'],
      ['only /../', '/../'],
      ['multiple ..', '../../etc/passwd'],
      ['leading ..\\ (Windows)', '..\\etc\\passwd'],
      ['leading .\\ (Windows)', '.\\foo.md'],
      ['middle ..\\ (Windows)', 'foo\\..\\bar.md'],
      ['middle .\\ (Windows)', 'foo\\.\\bar.md'],
      ['trailing \\..', 'foo\\..'],
      ['multiple ..\\ (Windows)', '..\\..\\Windows\\System32\\config\\SAM'],
      ['mixed separators with .. (forward-then-back)', 'foo/..\\bar'],
      ['mixed separators with .. (back-then-forward)', '..\\../etc'],
    ])('rejects %s', (_label, input) => {
      expect(() => encodeVaultPath(input)).toThrowError(
        expect.objectContaining({ code: JsonRpcErrorCode.ValidationError }),
      );
    });

    it('attaches path + reason to error data', () => {
      try {
        encodeVaultPath('../etc/passwd');
        expect.unreachable('should have thrown');
      } catch (err) {
        expect(err).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { path: '../etc/passwd', reason: 'path_traversal' },
        });
      }
    });

    it('preserves the original path string (with backslashes) in error data', () => {
      try {
        encodeVaultPath('..\\etc\\passwd');
        expect.unreachable('should have thrown');
      } catch (err) {
        expect(err).toMatchObject({
          data: { path: '..\\etc\\passwd', reason: 'path_traversal' },
        });
      }
    });
  });

  describe('legitimate dotted filenames (allowed across platforms)', () => {
    /**
     * Filesystems on every platform reserve `.` and `..` as the only forbidden
     * filename strings. Anything else containing dots is a legal filename and
     * must pass through unchanged.
     */
    it.each([
      ['dotfile (Unix hidden)', '.gitignore', '.gitignore'],
      ['hidden folder + file', '.obsidian/config.json', '.obsidian/config.json'],
      ['double-dot prefix', '..hidden.md', '..hidden.md'],
      ['quadruple dot file', '....md', '....md'],
      ['embedded double-dot', 'foo..bar.md', 'foo..bar.md'],
      ['three-dot segment (not parent-of-parent)', 'a/...b/c.md', 'a/...b/c.md'],
      ['trailing dots in filename', 'note...md', 'note...md'],
      ['dot in folder name', 'v1.2/notes.md', 'v1.2/notes.md'],
      ['standard markdown', 'note.md', 'note.md'],
    ])('allows %s', (_label, input, expected) => {
      expect(encodeVaultPath(input)).toBe(expected);
    });
  });

  describe('encoded-traversal vectors (already safe — documented)', () => {
    it('does not decode percent-encoded `..` (re-encodes the %)', () => {
      // %2e%2e is percent-encoded '..' — split sees '%2e%2e' (not '..'),
      // so it's not flagged; encodeURIComponent re-encodes '%' to '%25',
      // producing '%252e%252e' which the upstream decodes once back to
      // '%2e%2e' (a literal filename, not parent-dir).
      expect(encodeVaultPath('%2e%2e/foo')).toBe('%252e%252e/foo');
    });

    it('does not decode mixed-case percent-encoded `..`', () => {
      expect(encodeVaultPath('%2E%2E/foo')).toBe('%252E%252E/foo');
    });

    it('does not decode percent-encoded path separator', () => {
      // %2f decoded would be '/'; we don't decode, so it stays as part of a
      // segment and gets re-encoded to %252f.
      expect(encodeVaultPath('foo%2f..%2fbar')).toBe('foo%252f..%252fbar');
    });
  });

  describe('platform-specific edge cases (pass-through, not our concern)', () => {
    it('does not block three-dot segment (modern Win + Node treat as literal)', () => {
      expect(encodeVaultPath('...')).toBe('...');
      expect(encodeVaultPath('foo/.../bar')).toBe('foo/.../bar');
    });

    it('does not block Windows reserved names (upstream concern, not traversal)', () => {
      expect(encodeVaultPath('CON.md')).toBe('CON.md');
      expect(encodeVaultPath('PRN/foo.md')).toBe('PRN/foo.md');
    });

    it('does not block trailing-dot/space filenames (Windows quirk)', () => {
      expect(encodeVaultPath('note. ')).toBe('note.%20');
    });

    it('encodes null byte and control chars safely', () => {
      expect(encodeVaultPath('foo\x00bar')).toBe('foo%00bar');
      expect(encodeVaultPath('foo\nbar')).toBe('foo%0Abar');
    });
  });
});

/**
 * Regression tests for the retry policy. POST/PATCH must bypass retry — the
 * default `withRetry` predicate treats raw network errors as transient and
 * would double-apply non-idempotent writes when the upstream succeeded but
 * the response was lost. GET/PUT/DELETE retry as normal.
 */
describe('ObsidianService retry policy', () => {
  /**
   * Queue `n` identical replies so the counter ticks once per actual fetch
   * attempt — a single intercept would let retries fall through to "no
   * intercept" without incrementing, hiding retry behavior.
   */
  function queueReplies(path: PathMatcher, method: string, n: number, reply: ReplyFn): void {
    for (let i = 0; i < n; i++) {
      pool.intercept({ path, method }).reply(reply);
    }
  }

  describe('POST/PATCH never retry on transient failures', () => {
    it('appendToNote (POST): does not retry on 503', async () => {
      let attempts = 0;
      queueReplies('/vault/N.md', 'POST', 4, () => {
        attempts++;
        return { statusCode: 503 };
      });

      await expect(
        service.appendToNote(ctx, { type: 'path', path: 'N.md' }, 'X'),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
      expect(attempts).toBe(1);
    });

    it('appendToNote (POST): does not retry on raw network errors', async () => {
      let attempts = 0;
      queueReplies('/vault/N.md', 'POST', 4, () => {
        attempts++;
        throw new TypeError('UND_ERR_SOCKET');
      });

      await expect(
        service.appendToNote(ctx, { type: 'path', path: 'N.md' }, 'X'),
      ).rejects.toThrow();
      expect(attempts).toBe(1);
    });

    it('patchNote (PATCH) append: does not retry on 503', async () => {
      let attempts = 0;
      servePluginVersion(pool, '5.2.0');
      pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply(200, documentMapV2({}));
      queueReplies('/vault/N.md', 'PATCH', 4, () => {
        attempts++;
        return { statusCode: 503 };
      });

      await expect(
        service.patchNote(ctx, { type: 'path', path: 'N.md' }, 'body', {
          operation: 'append',
          targetType: 'heading',
          target: 'X',
          contentType: 'markdown',
        }),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
      expect(attempts).toBe(1);
    });

    it('patchNote (PATCH) prepend: does not retry on raw network errors', async () => {
      let attempts = 0;
      servePluginVersion(pool, '5.2.0');
      pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply(200, documentMapV2({}));
      queueReplies('/vault/N.md', 'PATCH', 4, () => {
        attempts++;
        throw new TypeError('ECONNRESET');
      });

      await expect(
        service.patchNote(ctx, { type: 'path', path: 'N.md' }, 'body', {
          operation: 'prepend',
          targetType: 'heading',
          target: 'X',
          contentType: 'markdown',
        }),
      ).rejects.toThrow();
      expect(attempts).toBe(1);
    });

    it('executeCommand (POST): does not retry on 503', async () => {
      let attempts = 0;
      queueReplies('/commands/editor%3Asave/', 'POST', 4, () => {
        attempts++;
        return { statusCode: 503 };
      });

      await expect(service.executeCommand(ctx, 'editor:save')).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
      });
      expect(attempts).toBe(1);
    });

    it('openInUi (POST): does not retry on 504', async () => {
      let attempts = 0;
      queueReplies(
        (p) => p.startsWith('/open/'),
        'POST',
        4,
        () => {
          attempts++;
          return { statusCode: 504 };
        },
      );

      await expect(service.openInUi(ctx, 'N.md')).rejects.toMatchObject({
        code: JsonRpcErrorCode.Timeout,
      });
      expect(attempts).toBe(1);
    });
  });

  describe('GET/PUT/DELETE retry on transient failures', () => {
    it('getNoteContent (GET): retries on 503 then succeeds', async () => {
      let attempts = 0;
      pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply(() => {
        attempts++;
        return { statusCode: 503 };
      });
      pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply(() => {
        attempts++;
        return { statusCode: 200, data: '# hello' };
      });

      const out = await service.getNoteContent(ctx, { type: 'path', path: 'N.md' });
      expect(out).toBe('# hello');
      expect(attempts).toBe(2);
    });

    it('noteExists (HEAD): retries on 503 then succeeds', async () => {
      let attempts = 0;
      pool.intercept({ path: '/vault/N.md', method: 'HEAD' }).reply(() => {
        attempts++;
        return { statusCode: 503 };
      });
      pool.intercept({ path: '/vault/N.md', method: 'HEAD' }).reply(() => {
        attempts++;
        return {
          statusCode: 200,
          responseOptions: { headers: { 'content-disposition': 'attachment' } },
        };
      });

      expect(await service.noteExists(ctx, { type: 'path', path: 'N.md' })).toBe(true);
      expect(attempts).toBe(2);
    });

    it('getNoteContent (GET): retries on raw network errors then succeeds', async () => {
      let attempts = 0;
      pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply(() => {
        attempts++;
        throw new TypeError('ECONNRESET');
      });
      pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply(() => {
        attempts++;
        return { statusCode: 200, data: '# hello' };
      });

      const out = await service.getNoteContent(ctx, { type: 'path', path: 'N.md' });
      expect(out).toBe('# hello');
      expect(attempts).toBe(2);
    });

    it('writeNote (PUT): retries on 503 then succeeds', async () => {
      let attempts = 0;
      pool.intercept({ path: '/vault/N.md', method: 'PUT' }).reply(() => {
        attempts++;
        return { statusCode: 503 };
      });
      pool.intercept({ path: '/vault/N.md', method: 'PUT' }).reply(() => {
        attempts++;
        return { statusCode: 200, data: '' };
      });

      await service.writeNote(ctx, { type: 'path', path: 'N.md' }, 'body');
      expect(attempts).toBe(2);
    });

    it('deleteNote (DELETE): retries on 503 then succeeds', async () => {
      let attempts = 0;
      pool.intercept({ path: '/vault/N.md', method: 'DELETE' }).reply(() => {
        attempts++;
        return { statusCode: 503 };
      });
      pool.intercept({ path: '/vault/N.md', method: 'DELETE' }).reply(() => {
        attempts++;
        return { statusCode: 200, data: '' };
      });

      await service.deleteNote(ctx, { type: 'path', path: 'N.md' });
      expect(attempts).toBe(2);
    });

    it('getNoteContent (GET): retries on 500 then succeeds', async () => {
      let attempts = 0;
      pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply(() => {
        attempts++;
        return { statusCode: 500, data: { message: 'kaboom' } };
      });
      pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply(() => {
        attempts++;
        return { statusCode: 200, data: '# hello' };
      });

      const out = await service.getNoteContent(ctx, { type: 'path', path: 'N.md' });
      expect(out).toBe('# hello');
      expect(attempts).toBe(2);
    });
  });

  describe('non-transient errors do not retry, regardless of method', () => {
    it('GET 404 (NotFound) is not retried', async () => {
      let attempts = 0;
      pool.intercept({ path: '/vault/N.md', method: 'GET' }).reply(() => {
        attempts++;
        return { statusCode: 404, data: { message: 'gone' } };
      });

      await expect(
        service.getNoteContent(ctx, { type: 'path', path: 'N.md' }),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.NotFound });
      expect(attempts).toBe(1);
    });

    it('PUT 400 (ValidationError) is not retried', async () => {
      let attempts = 0;
      pool.intercept({ path: '/vault/N.md', method: 'PUT' }).reply(() => {
        attempts++;
        return { statusCode: 400, data: { message: 'bad' } };
      });

      await expect(
        service.writeNote(ctx, { type: 'path', path: 'N.md' }, 'body'),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.ValidationError });
      expect(attempts).toBe(1);
    });

    /**
     * 501 shares ServiceUnavailable's transient code, so the `retryable:
     * false` the service attaches by hand is the only thing keeping a method
     * the plugin does not implement out of the retry loop.
     */
    it('GET 501 (ServiceUnavailable, retryable: false) is not retried', async () => {
      let attempts = 0;
      queueReplies('/vault/N.md', 'GET', 4, () => {
        attempts++;
        return { statusCode: 501, data: { message: 'not implemented' } };
      });

      await expect(
        service.getNoteContent(ctx, { type: 'path', path: 'N.md' }),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { status: 501, retryable: false },
      });
      expect(attempts).toBe(1);
    });
  });
});

/**
 * A pinned target — `resolveTarget`'s result, or `pinTarget` over the path a
 * read returned — addresses the resolved note by vault path, so later calls
 * reach that note even after the `active` / `periodic` route has moved on.
 */
describe('ObsidianService — a pinned target addresses the resolved note', () => {
  it.each(NON_PATH_TARGETS.map(([target]) => target))('%j', async (target) => {
    const { first, second, body } = MOVING_TARGET_NOTES;

    // resolveTarget, then a write.
    const resolved = installMovingTargetVault({ readPaths: ['work'] });
    const pinned = await resolved.service.resolveTarget(ctx, target);
    await resolved.service.writeNote(ctx, pinned, 'new');
    expect(pinned).toMatchObject({ type: 'path', path: first });
    expect(resolved.requests.slice(1)).toEqual([`PUT /vault/${first}`]);
    expect(resolved.notes[first]).toBe('new');
    expect(resolved.notes[second]).toBe(body(second));

    // pinTarget over a read, then a write and a read.
    const read = installMovingTargetVault();
    const note = await read.service.getNoteJson(ctx, target);
    const repinned = read.service.pinTarget(target, note.path);
    await read.service.writeNote(ctx, repinned, 'new');
    await read.service.getNoteJson(ctx, repinned);
    expect(read.requests.slice(1)).toEqual([`PUT /vault/${first}`, `GET /vault/${first}`]);
    expect(read.notes[second]).toBe(body(second));
  });

  it('pinTarget leaves a path target as the caller sent it', () => {
    const target = { type: 'path', path: 'Work/a.md' } as const;
    expect(service.pinTarget(target, 'Work/a.md')).toBe(target);
  });
});

/**
 * `getDocumentMap` on an `active` or `periodic` target resolves it once
 * (read-gated) and reads the map from the resolved `/vault/` path, so the map
 * is the resolved note's even after the target has moved on.
 */
describe('ObsidianService.getDocumentMap — an active or periodic target is resolved once', () => {
  it.each<[string, string, Parameters<typeof installMovingTargetVault>[0], NoteTarget]>([
    ['no path policy', '/active/', {}, { type: 'active' }],
    ['OBSIDIAN_READ_PATHS', '/active/', { readPaths: ['work'] }, { type: 'active' }],
    [
      'OBSIDIAN_READ_PATHS',
      '/periodic/monthly/2026/10/01/',
      { readPaths: ['work'] },
      { type: 'periodic', period: 'monthly', date: '2026-10-01' },
    ],
  ])('%s, %s', async (_label, route, config, target) => {
    const { first, second } = MOVING_TARGET_NOTES;
    const vault = installMovingTargetVault(config);
    vault.notes[first] = '# Work heading\n';
    vault.notes[second] = '# Private heading\n';

    await expect(vault.service.getDocumentMap(ctx, target)).resolves.toEqual({
      headings: ['Work heading'],
      blocks: [],
      frontmatterFields: ['status'],
    });
    expect(vault.requests).toEqual([`GET ${route}`, 'GET /', `GET /vault/${first}`]);
  });
});

describe('ObsidianService — bounded TTL/LRU list-notes walk cache', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('stores, updates in place, isolates by key, copies arrays, deletes on completion, and clears on close()', async () => {
    const svc = new ObsidianService(makeTestConfig());
    const keyA = JSON.stringify(['', 2, null, null]);
    const keyB = JSON.stringify(['Projects', 2, null, null]);

    const sourceFiles = ['a.md', 'b.md'];
    const id = svc.saveListWalk(undefined, keyA, new Map([['', sourceFiles]]));
    expect(id).toEqual(expect.any(String));

    // Mutating the caller's array after saving must not affect the cached snapshot.
    sourceFiles.push('mutated.md');
    expect(svc.getListWalk(id, keyA)?.get('')).toEqual(['a.md', 'b.md']);
    // Wrong key misses without deleting the original walk.
    expect(svc.getListWalk(id, keyB)).toBeUndefined();
    expect(svc.getListWalk(id, keyA)?.get('')).toEqual(['a.md', 'b.md']);

    // Updating the same live walk reuses the id and replaces its directory set.
    const updatedId = svc.saveListWalk(
      id,
      keyA,
      new Map([
        ['', ['a.md', 'b.md']],
        ['Sub', ['c.md']],
      ]),
    );
    expect(updatedId).toBe(id);
    expect(svc.getListWalk(id, keyA)?.get('Sub')).toEqual(['c.md']);

    // deleteListWalk with wrong key leaves the entry intact; matching key removes it.
    svc.deleteListWalk(id, keyB);
    expect(svc.getListWalk(id, keyA)?.get('Sub')).toEqual(['c.md']);
    svc.deleteListWalk(id, keyA);
    expect(svc.getListWalk(id, keyA)).toBeUndefined();

    // close() clears all cached walks.
    const id2 = svc.saveListWalk(undefined, keyA, new Map([['', ['z.md']]]));
    expect(svc.getListWalk(id2, keyA)?.get('')).toEqual(['z.md']);
    await svc.close();
    expect(svc.getListWalk(id2, keyA)).toBeUndefined();
  });

  it('expires walks after 5 minutes of inactivity and refreshes TTL on read', () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-12-15T00:00:00Z'));

    const svc = new ObsidianService(makeTestConfig());
    const key = JSON.stringify(['', 1, null, null]);
    const id = svc.saveListWalk(undefined, key, new Map([['', ['a.md']]]));

    // Reading at 4 min refreshes the 5-minute TTL.
    vi.advanceTimersByTime(4 * 60_000);
    expect(svc.getListWalk(id, key)?.get('')).toEqual(['a.md']);

    // 4 minutes after the refresh (8 min total) it is still live.
    vi.advanceTimersByTime(4 * 60_000);
    expect(svc.getListWalk(id, key)?.get('')).toEqual(['a.md']);

    // Past 5 minutes of inactivity it expires.
    vi.advanceTimersByTime(5 * 60_000 + 1);
    expect(svc.getListWalk(id, key)).toBeUndefined();
  });

  it('enforces the 32 Mi-char budget by skipping oversized walks and evicting least recently read walks', () => {
    const svc = new ObsidianService(makeTestConfig());
    const key = (tag: string) => JSON.stringify([tag, 1, null, null]);

    // Single walk exceeding 32 Mi chars is skipped (never unbounded memory).
    const giant = Array.from({ length: 34 }, () => 'x'.repeat(1024 * 1024));
    expect(svc.saveListWalk(undefined, key('giant'), new Map([['', giant]]))).toBeUndefined();

    // Three 11 Mi-char walks: any two fit (22 Mi <= 32 Mi), storing the third evicts the LRU walk.
    const chunk = Array.from({ length: 11 }, () => 'a'.repeat(1024 * 1024));
    const walkA = svc.saveListWalk(undefined, key('A'), new Map([['', chunk]]));
    const walkB = svc.saveListWalk(undefined, key('B'), new Map([['', chunk]]));
    expect(walkA).toEqual(expect.any(String));
    expect(walkB).toEqual(expect.any(String));

    // Touch walkA so walkB becomes least recently read.
    expect(svc.getListWalk(walkA, key('A'))?.get('')).toHaveLength(11);
    const walkC = svc.saveListWalk(undefined, key('C'), new Map([['', chunk]]));
    expect(walkC).toEqual(expect.any(String));

    expect(svc.getListWalk(walkA, key('A'))?.get('')).toHaveLength(11);
    expect(svc.getListWalk(walkC, key('C'))?.get('')).toHaveLength(11);
    expect(svc.getListWalk(walkB, key('B'))).toBeUndefined();
  });
});

describe('ObsidianService — write-gated target helpers (#194)', () => {
  it('resolveWritableTarget rejects forbidden path targets with 0 upstream calls and resolves writable ones with 0 calls', async () => {
    const requests: string[] = [];
    const fetchImpl: ObsidianFetch = async (url, init) => {
      requests.push(`${(init.method ?? 'GET').toUpperCase()} ${new URL(url).pathname}`);
      return mockResponse('', { status: 200 });
    };
    const svc = new ObsidianService(
      makeTestConfig({ readPaths: ['readme.md', 'work'], writePaths: ['work'] }),
      fetchImpl,
    );

    await expect(
      svc.resolveWritableTarget(ctx, { type: 'path', path: 'README.md' }),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.Forbidden,
      data: {
        reason: 'path_forbidden',
        path: 'README.md',
        op: 'write',
        subreason: 'outside_write_paths',
      },
    });
    expect(requests).toEqual([]);

    const allowed = { type: 'path', path: 'Work/a.md' } as const;
    await expect(svc.resolveWritableTarget(ctx, allowed)).resolves.toBe(allowed);
    expect(requests).toEqual([]);
  });

  it('resolveWritableTarget gates active/periodic targets after 1 GET and names resolvedFrom on denial', async () => {
    const deniedVault = installMovingTargetVault({
      readPaths: ['work'],
      writePaths: ['other'],
    });
    await expect(
      deniedVault.service.resolveWritableTarget(ctx, { type: 'active' }),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.Forbidden,
      data: {
        reason: 'path_forbidden',
        path: '(active file)',
        op: 'write',
        subreason: 'outside_write_paths',
      },
    });
    expect(deniedVault.requests).toEqual(['GET /active/']);

    const allowedVault = installMovingTargetVault({
      readPaths: ['work'],
      writePaths: ['work'],
    });
    const pinned = await allowedVault.service.resolveWritableTarget(ctx, {
      type: 'periodic',
      period: 'daily',
      date: '2026-10-01',
    });
    expect(pinned).toEqual({
      type: 'path',
      path: MOVING_TARGET_NOTES.first,
      resolvedFrom: 'daily note for 2026-10-01',
    });
    expect(allowedVault.requests).toEqual(['GET /periodic/daily/2026/10/01/']);
  });
});

describe('ObsidianService — HTTP 400 errorCode 40005 frontmatter_invalid (#195)', () => {
  it('classifies HTTP 400 errorCode 40005 as frontmatter_invalid on patchNote and getDocumentMap', async () => {
    servePluginVersion(pool, '5.6.0');
    pool
      .intercept({ path: '/vault/BrokenYaml.md', method: 'GET' })
      .reply(200, noteJson('BrokenYaml.md', '---\na: [\n---\na block ^b\n'));
    pool.intercept({ path: '/vault/BrokenYaml.md', method: 'PATCH' }).reply(400, {
      errorCode: 40005,
      message: 'Document frontmatter could not be parsed.',
    });

    await expect(
      service.patchNote(ctx, { type: 'path', path: 'BrokenYaml.md' }, 'at risk', {
        operation: 'replace',
        targetType: 'block',
        target: 'b',
      }),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { path: 'BrokenYaml.md', reason: 'frontmatter_invalid' },
    });

    pool.intercept({ path: '/vault/BrokenYaml.md', method: 'GET' }).reply(400, {
      errorCode: 40005,
      message: 'Document frontmatter could not be parsed.',
    });

    await expect(
      service.getDocumentMap(ctx, { type: 'path', path: 'BrokenYaml.md' }),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { path: 'BrokenYaml.md', reason: 'frontmatter_invalid' },
    });
  });

  it('classifies errorCode 40005 ahead of patchRejection even when upstream wording says could not be applied', async () => {
    pool.intercept({ path: '/vault/BrokenYaml.md', method: 'POST' }).reply(400, {
      errorCode: 40005,
      message: 'The patch could not be applied because frontmatter failed to parse.',
    });

    await expect(
      service.appendToNote(ctx, { type: 'path', path: 'BrokenYaml.md' }, 'x'),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { path: 'BrokenYaml.md', reason: 'frontmatter_invalid' },
    });
  });

  it.each<[string, unknown, Record<string, string>]>([
    [
      'different numeric errorCode with matching message text',
      { errorCode: 40000, message: 'Document frontmatter could not be parsed.' },
      { 'content-type': 'application/json' },
    ],
    [
      'string errorCode "40005"',
      { errorCode: '40005', message: 'Document frontmatter could not be parsed.' },
      { 'content-type': 'application/json' },
    ],
    [
      'non-JSON plain text body',
      'Document frontmatter could not be parsed.',
      { 'content-type': 'text/plain' },
    ],
    ['malformed JSON body', '{"errorCode": 40005', { 'content-type': 'application/json' }],
  ])('does not misfire as frontmatter_invalid on %s', async (_label, body, headers) => {
    pool.intercept({ path: '/vault/BrokenYaml.md', method: 'POST' }).reply(400, body, { headers });

    const err = await service
      .appendToNote(ctx, { type: 'path', path: 'BrokenYaml.md' }, 'x')
      .catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { path: 'BrokenYaml.md' },
    });
    expect((err as { data?: { reason?: string } }).data?.reason).toBeUndefined();
  });
});
