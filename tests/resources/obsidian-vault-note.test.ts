/**
 * @fileoverview Handler tests for the obsidian://vault/{+path} resource.
 * @module tests/resources/obsidian-vault-note.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { obsidianVaultNote } from '@/mcp-server/resources/definitions/obsidian-vault-note.resource.js';
import { FILES } from '../file-samples.js';
import { setupHarness } from '../helpers.js';
import { installNoteVault } from '../note-vault.js';

const harness = setupHarness();

describe('obsidian://vault/{+path}', () => {
  it('returns the parsed NoteJson for the requested path', async () => {
    harness
      .current()
      .pool.intercept({ path: '/vault/Projects/A.md', method: 'GET' })
      .reply(
        200,
        {
          path: 'Projects/A.md',
          content: 'body',
          frontmatter: { title: 'A' },
          tags: ['t'],
          stat: { ctime: 1, mtime: 2, size: 4 },
        },
        { headers: { 'content-type': 'application/json' } },
      );

    const out = await obsidianVaultNote.handler(
      obsidianVaultNote.params!.parse({ path: 'Projects/A.md' }),
      createMockContext({
        errors: obsidianVaultNote.errors,
        uri: new URL('obsidian://vault/Projects/A.md'),
      }),
    );
    expect(out.path).toBe('Projects/A.md');
    expect(out.frontmatter).toEqual({ title: 'A' });
    expect(out.tags).toEqual(['t']);
  });

  it('surfaces 404 as NotFound with reason note_missing', async () => {
    harness
      .current()
      .pool.intercept({ path: '/vault/Missing.md', method: 'GET' })
      .reply(404, { message: 'gone' });

    await expect(
      obsidianVaultNote.handler(
        obsidianVaultNote.params!.parse({ path: 'Missing.md' }),
        createMockContext({
          errors: obsidianVaultNote.errors,
          uri: new URL('obsidian://vault/Missing.md'),
        }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'note_missing' },
    });
  });

  /**
   * The template captures `{+path}` from the percent-encoded URI, so the
   * handler receives `Test%20Note.md` for a note named `Test Note.md`. Each
   * row pins the captured value to the upstream request path it must produce —
   * a double-encoded request (`%2520`) means the capture was not decoded.
   */
  it.each([
    ['a space', 'Folder/Test%20Note.md', '/vault/Folder/Test%20Note.md', 'Folder/Test Note.md'],
    ['non-ASCII', 'Folder/Caf%C3%A9.md', '/vault/Folder/Caf%C3%A9.md', 'Folder/Café.md'],
    [
      'an encoded %',
      'Folder/50%25%20plan.md',
      '/vault/Folder/50%25%20plan.md',
      'Folder/50% plan.md',
    ],
    ['a bare %', 'Folder/50%%20plan.md', '/vault/Folder/50%25%20plan.md', 'Folder/50% plan.md'],
    ['a stray % escape', 'Folder/100%zz.md', '/vault/Folder/100%25zz.md', 'Folder/100%zz.md'],
    ['a nested folder', 'A%20B/C%20D/E.md', '/vault/A%20B/C%20D/E.md', 'A B/C D/E.md'],
  ])('decodes a captured path containing %s', async (_label, captured, requestPath, notePath) => {
    harness
      .current()
      .pool.intercept({ path: requestPath, method: 'GET' })
      .reply(
        200,
        {
          path: notePath,
          content: 'body',
          frontmatter: {},
          tags: [],
          stat: { ctime: 1, mtime: 2, size: 4 },
        },
        { headers: { 'content-type': 'application/json' } },
      );

    const out = await obsidianVaultNote.handler(
      obsidianVaultNote.params!.parse({ path: captured }),
      createMockContext({
        errors: obsidianVaultNote.errors,
        uri: new URL(`obsidian://vault/${captured}`),
      }),
    );
    expect(out.path).toBe(notePath);
  });

  it('rejects a traversal segment that only appears once decoded', async () => {
    const declared = obsidianVaultNote.errors?.find((e) => e.reason === 'path_traversal');
    expect(declared?.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(declared?.recovery).toBeTypeOf('string');
    await expect(
      obsidianVaultNote.handler(
        obsidianVaultNote.params!.parse({ path: 'Notes/%2E%2E/Secret.md' }),
        createMockContext({
          errors: obsidianVaultNote.errors,
          uri: new URL('obsidian://vault/Notes/Secret.md'),
        }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'path_traversal', recovery: { hint: declared?.recovery } },
    });
  });

  it('fails not_text for a PDF after one download, and returns a text file that is not a note', async () => {
    const vault = installNoteVault({
      'r.pdf': FILES['report.pdf'].bytes,
      'legacy.csv': FILES['legacy.csv'].bytes,
    });
    const read = (path: string) =>
      obsidianVaultNote.handler(
        obsidianVaultNote.params!.parse({ path }),
        createMockContext({
          errors: obsidianVaultNote.errors,
          uri: new URL(`obsidian://vault/${path}`),
        }),
      );
    const declared = obsidianVaultNote.errors?.find((e) => e.reason === 'not_text');
    await expect(read('r.pdf')).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { path: 'r.pdf', reason: 'not_text' },
    });
    // The resource handler factory fills this declared recovery onto the wire.
    expect(declared?.recovery).toContain('obsidian_open_in_ui');
    expect(declared?.recovery).toContain('if that fails with `unopenable_path`');
    expect(vault.log).toEqual(['GET /vault/r.pdf']);
    expect((await read('legacy.csv')).content).toBe('name,city\nJos\ufffd,M\ufffdlaga\n');
  });

  it('says in `notice` that a block whose YAML is broken was not read, and only then', async () => {
    const vault = installNoteVault({
      'broken.md': '---\nstatus: draft\nnote: *important*\n---\nBody #here\n',
      'fine.md': '---\nstatus: draft\n---\nBody\n',
      'prose.md': '---\n**Bold** text\n---\nBody\n',
    });
    const read = async (path: string) =>
      obsidianVaultNote.output!.parse(
        await obsidianVaultNote.handler(
          obsidianVaultNote.params!.parse({ path }),
          createMockContext({
            errors: obsidianVaultNote.errors,
            uri: new URL(`obsidian://vault/${path}`),
          }),
        ),
      );
    expect(await read('broken.md')).toMatchObject({
      frontmatter: {},
      tags: ['here'],
      notice:
        'The block between the `---` lines at the top of this note is not valid YAML, so Obsidian reads no properties from it, and any properties and tags in it are missing from this result. To repair it, read the note with `obsidian_get_note` (`format: "content"`) and edit the block with `obsidian_replace_in_note` (`scope: "frontmatter"`).',
    });
    expect(await read('fine.md')).not.toHaveProperty('notice');
    expect(await read('prose.md')).not.toHaveProperty('notice');
    expect(vault.log).toHaveLength(3);
  });

  it('rejects a path that names a folder instead of failing schema validation', async () => {
    harness
      .current()
      .pool.intercept({ path: '/vault/Inbox', method: 'GET' })
      .reply(
        200,
        { files: ['a.md', 'nested/'] },
        { headers: { 'content-type': 'application/json; charset=utf-8' } },
      );

    await expect(
      obsidianVaultNote.handler(
        obsidianVaultNote.params!.parse({ path: 'Inbox' }),
        createMockContext({
          uri: new URL('obsidian://vault/Inbox'),
          errors: obsidianVaultNote.errors,
        }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'path_is_directory' },
    });
    // The resource handler factory fills this declared recovery onto the wire.
    expect(
      obsidianVaultNote.errors?.find((e) => e.reason === 'path_is_directory')?.recovery,
    ).toContain('obsidian_list_notes');
  });
});
