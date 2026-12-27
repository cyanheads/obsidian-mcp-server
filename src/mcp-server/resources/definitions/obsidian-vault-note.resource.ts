/**
 * @fileoverview obsidian://vault/{+path} — note content as a stable, addressable
 * URI. Mirrors `obsidian_get_note` with `format: "full"` for clients that
 * support attaching resources to a conversation.
 * @module mcp-server/resources/definitions/obsidian-vault-note.resource
 */

import { resource, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { unreadableFrontmatterNotice } from '@/mcp-server/tools/definitions/_shared/frontmatter-notices.js';
import { getObsidianService } from '@/services/obsidian/obsidian-service.js';

export const obsidianVaultNote = resource('obsidian://vault/{+path}', {
  name: 'obsidian-vault-note',
  description:
    'A note in the Obsidian vault. Returns the parsed note — content, frontmatter, tags, and stat — so clients can attach a specific note to a conversation.',
  mimeType: 'application/json',
  params: z.object({
    path: z.string().min(1).describe('Vault-relative path of the note, including extension.'),
  }),
  output: z.object({
    path: z.string().describe('Vault-relative path of the note.'),
    content: z.string().describe('Raw markdown body.'),
    frontmatter: z
      .record(z.string(), z.unknown())
      .describe(
        'Parsed YAML frontmatter. Values are strings, numbers, booleans, arrays, or nested objects.',
      ),
    tags: z.array(z.string()).describe('Tags from frontmatter and inline #tag syntax.'),
    stat: z
      .object({
        ctime: z.number().describe('Created time, ms since epoch.'),
        mtime: z.number().describe('Modified time, ms since epoch.'),
        size: z.number().describe('File size in bytes.'),
      })
      .describe('File metadata.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Present when the YAML block at the top of the note does not parse, so the properties and tags in it are missing from `frontmatter` and `tags`. Says how to repair it.',
      ),
  }),
  auth: ['resource:obsidian-vault-note:read'],
  errors: [
    {
      reason: 'path_forbidden',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The requested path is outside OBSIDIAN_READ_PATHS (and OBSIDIAN_WRITE_PATHS, since write paths imply read access), or inside OBSIDIAN_DENY_PATHS.',
      recovery:
        'Use a path inside the configured read scope. The error data echoes the active scope; a `denied_path` denial carries none, since the operator withholds that path.',
    },
    {
      reason: 'not_text',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The file has no text to return: its bytes are not UTF-8 and hold a NUL, as in most PDFs, images, and other binary files, and in UTF-16 text. A `.md` note is always returned, and so is text in an older encoding, with U+FFFD for each byte that does not decode.',
      recovery:
        'Show the file to the user with obsidian_open_in_ui, or, if that fails with `unopenable_path`, ask them to open it outside Obsidian. UTF-16 text can be read once it has been converted to UTF-8 outside Obsidian.',
    },
    {
      reason: 'note_missing',
      code: JsonRpcErrorCode.NotFound,
      when: 'The vault path does not resolve to an existing note.',
      recovery:
        'Verify the path with obsidian_list_notes or use obsidian_search_notes to locate the note.',
    },
    {
      reason: 'path_is_directory',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The requested path names a folder rather than a note file.',
      recovery:
        'Call obsidian_list_notes with this path to list the folder, then request the URI of one of the files it returns.',
    },
    {
      reason: 'path_traversal',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The path contains a `.` or `..` segment, which is rejected to prevent vault escape.',
      recovery:
        'Supply a vault-relative path with no `.` or `..` segments, e.g. "Projects/Note.md". Use obsidian_list_notes to browse the vault.',
    },
  ],

  async handler(params, ctx) {
    const svc = getObsidianService();
    const path = decodeCapturedPath(params.path);
    const note = await svc.getTextNote(ctx, { type: 'path', path });
    const notice = unreadableFrontmatterNotice(note);
    return notice === undefined ? note : { ...note, notice };
  },
});

/**
 * The template captures `{+path}` from the percent-encoded URI, so a note named
 * `Test Note.md` arrives as `Test%20Note.md`. Decodes each run of well-formed
 * `%XX` escapes as UTF-8 and leaves any other `%` literal, so a filename
 * containing a bare `%` resolves instead of throwing `URIError`. Traversal is
 * still checked downstream, on the decoded path.
 */
function decodeCapturedPath(captured: string): string {
  return captured.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}
