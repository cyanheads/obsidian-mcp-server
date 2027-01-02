/**
 * @fileoverview obsidian_manage_frontmatter — atomic get/set/delete/rename on a
 * single frontmatter key. The three writes change that property's own text
 * (`editProperty`) and write the note back.
 * @module mcp-server/tools/definitions/obsidian-manage-frontmatter.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { assertTakesMarkdown } from '@/services/obsidian/file-text.js';
import {
  describeSpellings,
  editProperty,
  otherSpellings,
  type PropertyChange,
  propertiesIn,
} from '@/services/obsidian/frontmatter-editor.js';
import { getObsidianService } from '@/services/obsidian/obsidian-service.js';
import {
  codeSpellings,
  createdBesideNotice,
  unreadableFrontmatter,
} from './_shared/frontmatter-notices.js';
import { inlineCode } from './_shared/markdown.js';
import { TargetSchema } from './_shared/schemas.js';

export const obsidianManageFrontmatter = tool('obsidian_manage_frontmatter', {
  description:
    'Get, set, delete, or rename a single frontmatter key on a note, atomically. A write changes that property alone: every other line of the note keeps its text, comments included. `set` requires a JSON-typed `value` (string, number, boolean, array, or object). `rename` requires `newKey`, and keeps the value, its place in the block, and any comment. Obsidian stores a property’s type by its name, so a renamed date or checkbox property can show as text in Obsidian until its type is set again there.',
  annotations: { destructiveHint: true },
  input: z.object({
    operation: z
      .enum(['get', 'set', 'delete', 'rename'])
      .describe(
        'Operation to perform on `key`. `get` — read the current value. `set` — write `value`, creating the key after the last one if absent. `delete` — remove the key from frontmatter. `rename` — change the key’s name to `newKey`; the note must have `key` and must not have `newKey`.',
      ),
    target: TargetSchema.describe('Where the note lives.'),
    key: z
      .string()
      .min(1)
      .describe(
        'Frontmatter field name. Matched exactly, letter case included: `Status` is not `status`. When the note has the name only in another letter case, `notice` names it.',
      ),
    value: z
      .union([
        z.string(),
        z.number(),
        z.boolean(),
        z.array(z.unknown()),
        z.record(z.string(), z.unknown()),
        z.null(),
      ])
      .optional()
      .describe(
        'Required when `operation` is `"set"`. JSON-typed value to write — strings, numbers, booleans, arrays, and objects all accepted.',
      ),
    newKey: z
      .string()
      .optional()
      .describe(
        'Required when `operation` is `"rename"`, ignored otherwise. The new name, written as given and quoted in the YAML when it needs to be. A change of letter case alone works.',
      ),
  }),
  output: z.object({
    result: z
      .discriminatedUnion('operation', [
        z
          .object({
            operation: z.literal('get').describe('Echoed operation.'),
            path: z.string().describe('Resolved vault-relative path.'),
            key: z.string().describe('Echoed frontmatter key.'),
            exists: z.boolean().describe('True when the key was present in the frontmatter.'),
            value: z.unknown().describe('Current value, or `null` when the key is absent.'),
          })
          .describe('Result for `get`.'),
        z
          .object({
            operation: z.literal('set').describe('Echoed operation.'),
            path: z.string().describe('Resolved vault-relative path.'),
            key: z.string().describe('Echoed frontmatter key.'),
            frontmatter: z
              .record(z.string(), z.unknown())
              .describe('Full frontmatter after the change.'),
            previousSizeInBytes: z.number().describe('Byte size of the note before the set.'),
            currentSizeInBytes: z.number().describe('Byte size of the note after the set.'),
          })
          .describe('Result for `set`.'),
        z
          .object({
            operation: z.literal('delete').describe('Echoed operation.'),
            path: z.string().describe('Resolved vault-relative path.'),
            key: z.string().describe('Echoed frontmatter key.'),
            frontmatter: z
              .record(z.string(), z.unknown())
              .describe('Full frontmatter after the change.'),
            previousSizeInBytes: z.number().describe('Byte size of the note before the delete.'),
            currentSizeInBytes: z
              .number()
              .describe(
                'Byte size of the note after the delete. Equals `previousSizeInBytes` when the key was already absent and no write was issued.',
              ),
          })
          .describe('Result for `delete`.'),
        z
          .object({
            operation: z.literal('rename').describe('Echoed operation.'),
            path: z.string().describe('Resolved vault-relative path.'),
            key: z.string().describe('Echoed frontmatter key: the name before the rename.'),
            newKey: z.string().describe('Echoed new name.'),
            frontmatter: z
              .record(z.string(), z.unknown())
              .describe('Full frontmatter after the change.'),
            previousSizeInBytes: z.number().describe('Byte size of the note before the rename.'),
            currentSizeInBytes: z
              .number()
              .describe(
                'Byte size of the note after the rename. Equals `previousSizeInBytes` when `newKey` equals `key` and no write was issued.',
              ),
          })
          .describe('Result for `rename`.'),
      ])
      .describe('Operation-discriminated result payload.'),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Present when the name has no exact match on the note but one or more that differ only in letter case, and names them: `key` for `get` and `delete`, the property just added for `set`, `newKey` for `rename`.',
      ),
  },
  auth: ['tool:obsidian_manage_frontmatter:write'],
  errors: [
    {
      reason: 'path_forbidden',
      thrownBy: 'service',
      code: JsonRpcErrorCode.Forbidden,
      when: '`get` requires the path to be readable; `set`/`delete`/`rename` require it to be inside OBSIDIAN_WRITE_PATHS, with OBSIDIAN_READ_ONLY=false. A path inside OBSIDIAN_DENY_PATHS is neither.',
      recovery:
        'Use a path inside the configured scope. The error data echoes the active scope; a `denied_path` denial carries none, since the operator withholds that path.',
    },
    {
      reason: 'value_required',
      code: JsonRpcErrorCode.ValidationError,
      when: '`operation` is "set" but no `value` was supplied.',
      recovery:
        'Pass `value` as any JSON-typed value: string, number, boolean, array, or object (e.g. `"draft"`, `42`, `true`, `["a","b"]`).',
    },
    {
      reason: 'new_key_required',
      code: JsonRpcErrorCode.ValidationError,
      when: '`operation` is "rename" but `newKey` was missing or blank.',
      recovery: 'Pass `newKey` with the name the property should have, e.g. `"deadline"`.',
    },
    {
      reason: 'key_missing',
      code: JsonRpcErrorCode.NotFound,
      when: '`operation` is "rename" and the note has no property named `key`. The message says so when it already has `newKey`, as after a rename that was applied and is sent again, and names `key` in another letter case when the note has that.',
      recovery:
        'List the note’s property names with obsidian_get_note (format "document-map") and send `key` exactly as it is spelled there. If only `newKey` is listed, the rename is already done.',
    },
    {
      reason: 'key_exists',
      code: JsonRpcErrorCode.Conflict,
      when: '`operation` is "rename" and the note already has a property named `newKey` beside `key`. Nothing is written, since the rename would replace its value.',
      recovery:
        'Read both values with `operation: "get"`, then delete the property that should go, or choose another `newKey`.',
    },
    {
      reason: 'frontmatter_invalid',
      code: JsonRpcErrorCode.ValidationError,
      when: "The note's YAML block does not parse, so Obsidian reads no properties from it and `get` cannot say what is there. `set`, `delete`, and `rename` also fail when the block holds prose or a list instead of properties, and when the edit would change how another property reads, such as one that uses this property's anchor. Nothing is written — the note keeps its original bytes.",
      recovery:
        'Read the note with obsidian_get_note (format "content"), repair the YAML between the `---` fences with obsidian_replace_in_note (scope "frontmatter") or obsidian_write_note (overwrite: true), then retry.',
    },
    {
      reason: 'conflict',
      thrownBy: 'service',
      code: JsonRpcErrorCode.Conflict,
      when: '`operation` is "set", "delete", or "rename". Another program kept changing the note while the edit was being applied, so nothing was written; or an attempt at the write failed without saying whether it applied, and the note has changed since. The message says which.',
      recovery:
        'Read the note with obsidian_get_note to see what it holds, then repeat the call only if the change is not in it.',
    },
    {
      reason: 'not_text',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The file is not UTF-8 text: a PDF, an image, or another binary file. `set`, `delete`, and `rename` also refuse text in another encoding, such as a Latin-1 `.md` note, which `get` still reads. An edit would ruin it, so nothing is written.',
      recovery:
        'Show the file to the user with obsidian_open_in_ui, or, if that fails with `unopenable_path`, ask them to open it outside Obsidian. If it is text in an older encoding, ask for it to be converted to UTF-8 outside Obsidian, then retry.',
    },
    {
      reason: 'not_markdown',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: '`set` would add a YAML block to a file that has none and is not Markdown (`.md`, `.markdown`, `.mdx`, `.qmd`, or `.Rmd`), such as a `.canvas`, `.base`, or `.csv` file. Nothing is written.',
      recovery:
        'Put the property on a Markdown note that links to the file, or change the text of the file itself with obsidian_replace_in_note.',
    },
    {
      reason: 'note_missing',
      thrownBy: 'service',
      code: JsonRpcErrorCode.NotFound,
      when: 'The vault path does not resolve to an existing note.',
      recovery:
        'Verify the path with obsidian_list_notes or use obsidian_search_notes to locate the note.',
    },
    {
      reason: 'no_active_file',
      thrownBy: 'service',
      code: JsonRpcErrorCode.NotFound,
      when: 'Target was `active` but no file is currently open in Obsidian.',
      recovery:
        'Call obsidian_open_in_ui to focus a file, or pass an explicit path target instead.',
    },
    {
      reason: 'periodic_unsupported',
      thrownBy: 'service',
      code: JsonRpcErrorCode.NotFound,
      when: 'Target was `periodic` and this vault runs Local REST API v5.0.2 or later without the companion periodic-notes extension, so the `/periodic/` routes are not served at all.',
      recovery:
        'Install the periodic-notes extension from https://github.com/coddingtonbear/obsidian-local-rest-api-periodic-notes, or address the note by an explicit vault path.',
    },
    {
      reason: 'periodic_not_found',
      thrownBy: 'service',
      code: JsonRpcErrorCode.NotFound,
      when: 'Target was `periodic`, the `/periodic/` routes are served on this vault, and no note exists for the requested period.',
      recovery: 'Create the periodic note first or pass an explicit path target.',
    },
    {
      reason: 'periodic_disabled',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: "Target was `periodic` but the requested period is not enabled in Obsidian's Periodic Notes plugin settings.",
      recovery:
        "Pass an explicit path target — the requested period is disabled in the operator's Periodic Notes plugin.",
    },
    {
      reason: 'path_is_directory',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The supplied path names a folder rather than a note file.',
      recovery:
        'Call obsidian_list_notes with this path to list the folder, then retry with the full path of one of the files it returns.',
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

  async handler(input, ctx) {
    const svc = getObsidianService();
    const { key, newKey, operation, target, value } = input;

    /** What to say about a name the note holds only in another letter case. */
    const missNotice = (spellings: readonly string[]) =>
      `The note has no property named ${inlineCode(key)}, but it has ${codeSpellings(spellings)}. Names match exactly, so send one as it is spelled there.`;

    if (operation === 'get') {
      const note = await svc.getTextNote(ctx, target);
      const problem = unreadableFrontmatter(note);
      if (problem !== undefined) {
        throw ctx.fail(
          'frontmatter_invalid',
          `Cannot read the property '${key}' in ${note.path}: ${problem}`,
          { path: note.path },
          { literals: [key] },
        );
      }
      const exists = Object.hasOwn(note.frontmatter, key);
      const spellings = otherSpellings(Object.keys(note.frontmatter), key);
      if (spellings.length > 0) ctx.enrich.notice(missNotice(spellings));
      return {
        result: {
          operation: 'get' as const,
          path: note.path,
          key,
          exists,
          value: exists ? note.frontmatter[key] : null,
        },
      };
    }

    let change: PropertyChange;
    if (operation === 'set') {
      if (value === undefined) {
        throw ctx.fail('value_required', '`value` is required when operation is "set".', {
          operation,
        });
      }
      change = { op: 'set', value, create: true };
    } else if (operation === 'rename') {
      if (!newKey?.trim()) {
        throw ctx.fail('new_key_required', '`newKey` is required when operation is "rename".', {
          operation,
        });
      }
      change = { op: 'rename', newKey };
    } else {
      change = { op: 'delete' };
    }

    // Gate write scope before reading, and pin the note every later request names.
    const pathTarget = await svc.resolveWritableTarget(ctx, target);
    const { path } = pathTarget;
    const { edit, previousSizeInBytes, currentSizeInBytes } = await svc.measureEdit(
      ctx,
      pathTarget,
      (text) => {
        if (operation === 'set') assertTakesMarkdown(path, text);
        const edited = editProperty(text, key, change);
        if (edited.ok) return edited;
        // The problem already names `newKey` when the note has it.
        const spellings = edited.otherSpellings.filter((name) => name !== newKey);
        const known = spellings.length > 0 ? ` It has ${describeSpellings(spellings)}.` : '';
        throw ctx.fail(
          FAILURES[edited.reason],
          `Cannot ${operation} the property '${key}' in ${path}: ${edited.problem}${known}`,
          { path },
          { literals: [key, ...(change.op === 'rename' ? [change.newKey] : []), ...spellings] },
        );
      },
    );

    const after = {
      path,
      key,
      // Read from the text itself: right after a write, Obsidian can still answer with the properties it had before.
      frontmatter: propertiesIn(edit.content),
      previousSizeInBytes,
      currentSizeInBytes,
    };
    if (change.op === 'delete') {
      if (edit.otherSpellings.length > 0) {
        ctx.enrich.notice(`Nothing was deleted. ${missNotice(edit.otherSpellings)}`);
      }
      return { result: { operation: 'delete' as const, ...after } };
    }

    const created = change.op === 'rename' ? change.newKey : key;
    const notice = createdBesideNotice(created, edit.otherSpellings);
    if (notice !== undefined) ctx.enrich.notice(notice);
    if (change.op === 'rename') {
      return { result: { operation: 'rename' as const, newKey: change.newKey, ...after } };
    }
    return { result: { operation: 'set' as const, ...after } };
  },

  format: ({ result }) => {
    if (result.operation === 'get') {
      const valueStr = result.exists ? formatValue(result.value) : '_(absent)_';
      return [
        {
          type: 'text',
          text: [
            `**Frontmatter ${result.operation} ${inlineCode(result.key)} in ${escapeMarkdownInline(result.path)}**`,
            `*Exists:* ${result.exists}`,
            '*Value:*',
            valueStr,
          ].join('\n'),
        },
      ];
    }
    const fmKeys = Object.keys(result.frontmatter);
    const renamed = result.operation === 'rename' ? ` → ${inlineCode(result.newKey)}` : '';
    const lines = [
      `**Frontmatter ${result.operation} ${inlineCode(result.key)}${renamed} in ${escapeMarkdownInline(result.path)}**`,
      `*Size:* ${result.previousSizeInBytes} → ${result.currentSizeInBytes} bytes`,
      '',
      `**Frontmatter (${fmKeys.length} keys after change)**`,
    ];
    if (fmKeys.length === 0) {
      lines.push('_(empty)_');
    } else {
      for (const k of fmKeys) {
        lines.push(`- ${inlineCode(k)}: ${formatValue(result.frontmatter[k])}`);
      }
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/** The declared reason for each way `editProperty` refuses an edit. */
const FAILURES = {
  frontmatter_invalid: 'frontmatter_invalid',
  key_exists: 'key_exists',
  missing: 'key_missing',
  type_mismatch: 'frontmatter_invalid',
} as const;

function formatValue(v: unknown): string {
  if (v === null || v === undefined) return '`null`';
  if (typeof v === 'string') return escapeMarkdownInline(v);
  return inlineCode(JSON.stringify(v));
}
