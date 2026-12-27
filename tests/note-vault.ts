/**
 * @fileoverview An in-memory vault behind the Local REST API routes a write
 * tool calls, for tests whose subject is what several calls, or a call and a
 * writer outside this server, leave in one file. It reproduces what the plugin
 * was measured to do at 5.6.0, at 5.4.0, and at 5.0.0 (4.1.7 and 4.0.3 write
 * as 5.0.0 does):
 *
 * - The disk folds names (letter case, full case folding, NFC and NFD), and the
 *   raw `GET` and `HEAD` go to the disk, as `DELETE` does on 4.x. Note JSON, by
 *   `GET` or `HEAD`, goes to Obsidian's index, which needs the exact path and
 *   serves cached text without a byte-order mark. A section write looks its file
 *   up there too, and so does `DELETE` from 5.0.0. A listing shows the index:
 *   one level, folders with a trailing slash, 404 for a folder it doesn't hold.
 *   The index holds no name that starts with a dot, and names a file in NFC
 *   with its no-break spaces plain.
 * - Note JSON has the properties and tags of a `.md` file only, and takes the
 *   tags of the `tags` property from a list under that exact name.
 * - From 5.5.0 a file has a version, the first 6 hex digits of the SHA-256 of
 *   its bytes: the strong `ETag` of a raw read, and what `If-Match` and
 *   `If-None-Match` are checked against. Note JSON reports the same hash of its
 *   cached text. Older plugins send neither and ignore both headers.
 * - From 5.5.0 a write is one step. Before, an append and a section write read
 *   the file, wait, and write it back, so two at once lose one.
 * - A text body loses one leading byte-order mark on its way in, and an append
 *   or a section write drops the one the file had. A binary `PUT` keeps it.
 * - `MOVE` finds its source in the index and looks for its destination on the
 *   disk, then puts the file under the name Obsidian gives it. A link is
 *   `[[full/path.md]]`; a move rewrites the links to the file in every other
 *   one. 4.0.3 has no `MOVE`, and answers as for a missing file.
 * - A text write to a path the index doesn't hold creates the file. When the
 *   disk has one there, 5.4.0 and later answer 500, and 5.0.0 replaces it, an
 *   append included. A binary `PUT` goes to the disk on every version.
 * - A folder without files is on the disk and in no listing. A file sent to one
 *   under another spelling goes into it, and Obsidian then holds the file under
 *   both paths: listings show the disk's, and note JSON answers for either.
 * - `POST /open/` is answered before Obsidian acts, and follows Obsidian 1.16.2
 *   (`openLinkText`, `getLinkpathDest`, `createNewNote`): the path is a link, cut
 *   at `#`; a name is looked up across the vault with letter case ignored, one
 *   with no dot or no match as a `.md` note; and an empty file is created when
 *   nothing matches, under the disk's own spelling of its folders.
 *
 * Two things differ from the plugin. A section write adds its content whatever
 * its `operation` says, so a test of a replace reads the request, not the file.
 * A listing keeps the order the files were stored in, where the plugin sorts.
 *
 * @module tests/note-vault
 */

import { createHash } from 'node:crypto';
import { Headers, type HeadersInit, Response } from 'undici';
import { parse } from 'yaml';
import type { ServerConfig } from '@/config/server-config.js';
import {
  type ObsidianFetch,
  ObsidianService,
  setObsidianService,
} from '@/services/obsidian/obsidian-service.js';
import { type MockResponse, makeTestConfig, mockResponse } from './helpers.js';

export interface VaultRequest {
  body: string;
  headers: Headers;
  method: string;
  /** Decoded route, query string dropped: `/vault/Notes/a.md`. */
  route: string;
  /** The query string with its `?`; `''` without one. */
  search: string;
  signal: AbortSignal | undefined;
}

/**
 * A step a test puts around a request: it may wait, write to the vault, or throw
 * to lose the request or its answer. A `mockResponse` it returns is the answer.
 */
type Hook = (request: VaultRequest) => unknown;

interface StoredFile {
  /** The path the file was sent to, when that spells its folders differently: the index holds it there too. */
  alias?: string;
  bytes: Buffer;
  /** The text note JSON serves: Obsidian's cache, which can lag the bytes. */
  cached: string;
  name: string;
}

export interface NoteVault {
  /** Runs once a request has been applied, before its answer goes back. */
  after: Hook;
  /** Runs before a request is applied. */
  before: Hook;
  /** The file's bytes; `undefined` when there is none. */
  bytes: (name: string) => Buffer | undefined;
  /** Every file on the disk, sorted. */
  files: () => string[];
  /** Every request as `METHOD /route`, in the order it arrived. */
  readonly log: string[];
  /** The file the last `POST /open/` made Obsidian show. */
  opened: string | undefined;
  /** Write a file from outside the API. `seen: false` leaves Obsidian's cached text as it was. */
  outside: (name: string, content: string | Uint8Array, opts?: { seen?: boolean }) => void;
  remove: (name: string) => void;
  readonly requests: VaultRequest[];
  /** Whether a move rewrites the links to the file, as Obsidian's setting decides. */
  rewritesLinks: boolean;
  readonly service: ObsidianService;
  /** The file's bytes decoded as UTF-8, a byte-order mark kept; `undefined` when there is none. */
  text: (name: string) => string | undefined;
}

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/** The name Obsidian indexes a file under, and from 5.4.0 creates it under. */
const inIndex = (name: string) => name.replace(/[\u00a0\u202f]/g, ' ').normalize('NFC');

/** The identity a case-insensitive, normalization-insensitive disk gives a name. */
const foldedName = (name: string) =>
  name.normalize('NFC').toLowerCase().toUpperCase().normalize('NFC');

const versionOf = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex').slice(0, 6);

/** A file's text as Obsidian caches it: decoded, without a byte-order mark. */
const cachedText = (bytes: Buffer) => new TextDecoder().decode(bytes);

/** A turn of the event loop, long enough for every other request in flight to take a step. */
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function json(status: number, body: unknown, headers: Record<string, string> = {}): MockResponse {
  return mockResponse(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const NOT_FOUND = () => json(404, { errorCode: 40400, message: 'Not Found' });
const REFUSED = () =>
  json(412, {
    errorCode: 41200,
    message: 'A precondition on this write did not hold, so nothing was written.',
  });

/** The properties of a leading YAML block: none when its YAML is broken or isn't a mapping. */
function frontmatterOf(text: string): Record<string, unknown> {
  const block = /^---\r?\n(?:([\s\S]*?)\r?\n)??---[ \t]*(?:\r?\n|$)/.exec(text)?.[1] ?? '';
  try {
    const value: unknown = parse(block, { logLevel: 'error' });
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

const isNote = (name: string) => /\.md$/i.test(name);

/** The text strings of an exact `tags` list, less a leading `#`, then the inline tags, each once: all the plugin reports. */
function tagsOf(text: string, frontmatter: Record<string, unknown>): string[] {
  const listed = (Array.isArray(frontmatter.tags) ? (frontmatter.tags as unknown[]) : [])
    .filter((tag) => typeof tag === 'string' && tag !== '')
    .map((tag) => String(tag).replace(/^#/, ''));
  const inline = [...text.matchAll(/(?<=^|\s)#([\w/-]+)/g)].map((m) => m[1] as string);
  return [...new Set([...listed, ...inline])];
}

/**
 * Install a service over a fresh vault holding `files`. `plugin` picks the
 * behavior either side of 5.5.0 and of 5.4.0, and `active` the file `/active/` names, which
 * a test may change by assigning `vault.active`. `caseSensitive` is a disk that
 * keeps every spelling of a name apart. `folders` are on the disk without files,
 * `newNoteFolder` is where Obsidian creates a path that has no folder, and
 * `openDelayMs` is how long after its answer an open takes effect.
 */
export function installNoteVault(
  files: Record<string, string | Uint8Array> = {},
  opts: {
    active?: string;
    caseSensitive?: boolean;
    config?: Partial<ServerConfig>;
    folders?: readonly string[];
    newNoteFolder?: string;
    openDelayMs?: number;
    plugin?: '5.6.0' | '5.4.0' | '5.0.0' | '4.0.3';
  } = {},
): NoteVault & { active: string | undefined } {
  const onDisk = opts.caseSensitive ? (name: string) => name : foldedName;
  const plugin = opts.plugin ?? '5.6.0';
  const conditional = plugin === '5.6.0';
  const createsThroughVault = conditional || plugin === '5.4.0';
  const disk = new Map<string, StoredFile>();
  const requests: VaultRequest[] = [];

  /** Every folder on the disk, as it is spelled there, by its identity. */
  const foldersOnDisk = (): Map<string, string> => {
    const folders = new Map<string, string>();
    const holding = [...disk.values()].map((file) => file.name.replace(/(?:^|\/)[^/]*$/, ''));
    for (const path of [...(opts.folders ?? []), ...holding]) {
      const names = path === '' ? [] : path.split('/');
      for (const depth of names.keys()) {
        const folder = names.slice(0, depth + 1).join('/');
        if (!folders.has(onDisk(folder))) folders.set(onDisk(folder), folder);
      }
    }
    return folders;
  };

  /** `name` with its folders as the disk spells them. */
  const inFolders = (name: string): string => {
    const folders = foldersOnDisk();
    const names = name.split('/');
    const file = names.pop();
    let at = '';
    for (const typed of names) at = `${folders.get(onDisk(at + typed)) ?? at + typed}/`;
    return `${at}${file}`;
  };

  const store = (name: string, content: string | Uint8Array, seen = true) => {
    const bytes = Buffer.from(content);
    const existing = disk.get(onDisk(name));
    const own = existing?.name ?? inFolders(name);
    disk.set(onDisk(name), {
      ...(existing ?? (own === name ? {} : { alias: name })),
      name: own,
      bytes,
      cached: seen || !existing ? cachedText(bytes) : existing.cached,
    });
  };
  for (const [name, content] of Object.entries(files)) store(name, content);

  const indexed = (name: string) => {
    const file = disk.get(onDisk(name));
    if (!file || /(?:^|\/)\./.test(name)) return;
    return inIndex(file.name) === name || file.alias === name ? file : undefined;
  };

  /** The entries a listing shows for `folder` (`''`, or a path with its trailing slash). */
  const listing = (folder: string): string[] => {
    const inside = [...disk.values()]
      .map((file) => inIndex(file.name))
      .filter((name) => name.startsWith(folder) && !/(?:^|\/)\./.test(name))
      .map((name) => name.slice(folder.length).replace(/\/.*$/, '/'));
    return [...new Set(inside)];
  };

  const noteJson = (file: StoredFile, path = file.name) => {
    const frontmatter = isNote(file.name) ? frontmatterOf(file.cached) : {};
    return json(
      200,
      {
        path,
        content: file.cached,
        frontmatter,
        tags: isNote(file.name) ? tagsOf(file.cached, frontmatter) : [],
        stat: { ctime: 0, mtime: 0, size: file.bytes.length },
        ...(conditional ? { version: versionOf(Buffer.from(file.cached)) } : {}),
      },
      { 'content-disposition': 'attachment' },
    );
  };

  const refused = (request: VaultRequest, file: StoredFile | undefined): boolean => {
    if (!conditional) return false;
    const ifMatch = request.headers.get('if-match');
    if (ifMatch !== null && (!file || ifMatch !== `"${versionOf(file.bytes)}"`)) return true;
    return request.headers.get('if-none-match') === '*' && file !== undefined;
  };

  /** Read, change, and write a file: in one step from 5.5.0, with a gap others can write in before. */
  const readThenWrite = async (name: string, change: (text: string) => string) => {
    const text = cachedText(disk.get(onDisk(name))?.bytes ?? Buffer.alloc(0));
    if (!conditional) await tick();
    store(name, change(text));
  };

  const move = (from: string, destination: string): MockResponse => {
    const file = plugin === '4.0.3' ? undefined : indexed(from);
    if (!file) return NOT_FOUND();
    if (destination.includes(':')) {
      return json(400, { errorCode: 40021, message: 'Path traversal is not allowed.' });
    }
    const failed = (message: string) =>
      json(500, {
        errorCode: 50020,
        message: `File operation failed.\nFailed to move file: ${message}`,
      });
    const to = inIndex(destination);
    if (destination !== from) {
      if (disk.has(onDisk(destination)) || foldersOnDisk().has(onDisk(destination))) {
        return json(409, { errorCode: 40920, message: 'Destination file already exists.' });
      }
      if (disk.has(onDisk(to))) return failed('Destination file already exists!');
      if (disk.has(onDisk(to.slice(0, to.lastIndexOf('/'))))) {
        return failed(`ENOTDIR: not a directory, mkdir '/Users/owner/vault/${to}'`);
      }
      disk.delete(onDisk(from));
      const own = inFolders(to);
      const { bytes, cached } = file;
      disk.set(onDisk(to), { ...(own === to ? {} : { alias: to }), name: own, bytes, cached });
      if (vault.rewritesLinks) {
        for (const { name, bytes } of [...disk.values()]) {
          const text = bytes.toString('utf8');
          if (text.includes(`[[${from}]]`))
            store(name, text.replaceAll(`[[${from}]]`, `[[${to}]]`));
        }
      }
    }
    const location = to.split('/').map(encodeURIComponent).join('/');
    return mockResponse(null, { status: 204, headers: { 'content-location': location } });
  };

  /** The file Obsidian finds for `link`, a path cut at its `#`. */
  const linkedFile = (link: string): string | undefined => {
    const lastName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
    const all = [...disk.values()].map((file) => inIndex(file.name));
    const named = (path: string) =>
      all.filter((file) => lastName(file).toLowerCase() === lastName(path));
    let wanted = link.toLowerCase();
    let found = lastName(wanted).includes('.') ? named(wanted) : [];
    if (found.length === 0) {
      wanted += '.md';
      found = named(wanted);
    }
    if (!wanted.includes('/') && found.length === 1) return found[0];
    return (
      found.find((file) => file.toLowerCase() === wanted) ??
      found.find((file) => file.toLowerCase().endsWith(wanted))
    );
  };

  /** The empty file Obsidian creates for `link` when it finds none, numbered when the disk has the name. */
  const createdFor = (link: string): string => {
    const name = inIndex(link.trim());
    const [, stem = name, extension = 'md'] = /^(.*)\.(md|canvas|base)$/i.exec(name) ?? [];
    const folder = opts.newNoteFolder && !link.includes('/') ? `${opts.newNoteFolder}/` : '';
    const named = (suffix: string) =>
      inFolders(`${folder}${stem}${suffix}.${extension.toLowerCase()}`);
    const path = disk.has(onDisk(named(''))) ? named(' 1') : named('');
    store(path, '');
    return path;
  };

  const serve = async (request: VaultRequest): Promise<MockResponse> => {
    const { method, route } = request;
    if (route === '/search/') {
      // The one query these tests send: the notes whose links hold a path.
      const [path] = (JSON.parse(request.body) as { in: [string, unknown] }).in;
      const linking = [...disk.values()].filter((file) => file.cached.includes(`[[${path}]]`));
      return json(
        200,
        linking.map((file) => ({ filename: file.name, result: true })),
      );
    }
    if (route === '/') {
      return json(200, {
        status: 'OK',
        service: 'Obsidian Local REST API',
        authenticated: true,
        versions: { obsidian: '1.16.2', self: plugin },
      });
    }
    if (route === '/active/') {
      const file = vault.active === undefined ? undefined : indexed(vault.active);
      return file ? noteJson(file) : NOT_FOUND();
    }
    if (route.startsWith('/open/')) {
      const [link = ''] = route.slice('/open/'.length).split('#');
      const act = () => {
        vault.opened = linkedFile(link) ?? createdFor(link);
      };
      if (opts.openDelayMs === undefined) act();
      else setTimeout(act, opts.openDelayMs);
      return mockResponse('', { status: 200 });
    }
    const name = route.slice('/vault/'.length);
    if (name === '' || name.endsWith('/')) {
      const files = listing(name);
      return name === '' || files.length > 0 ? json(200, { files }) : NOT_FOUND();
    }
    const file = disk.get(onDisk(name));
    if (!file && (method === 'GET' || method === 'HEAD') && listing(`${name}/`).length > 0) {
      // A folder without its slash gets the listing too, and no header that names a file.
      const body = method === 'GET' ? JSON.stringify({ files: listing(`${name}/`) }) : null;
      return mockResponse(body, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const isText = request.headers.get('content-type')?.startsWith('text/') ?? false;
    const body = isText ? request.body.replace(/^\ufeff/, '') : request.body;
    if (request.headers.get('content-type') === 'application/json' && method !== 'PATCH') {
      // A JSON value goes to the disk serialized, which 5.5.0 and later then fail to hash. None is appended.
      if (method === 'POST') return json(400, { errorCode: 40010, message: 'Text is required.' });
      store(name, JSON.stringify(JSON.parse(request.body)));
      return conditional
        ? json(500, { errorCode: 50000, message: 'Error' })
        : mockResponse(null, { status: 204 });
    }
    // Where no file is, the plugin takes such a name for the start of a section address.
    const reserved = /(?:^|\/)(?:block|heading|frontmatter)(?:\/|$)/.test(name);
    if ((method === 'PUT' || method === 'POST') && !file && reserved) return NOT_FOUND();
    /** A write that finds no indexed file to change. */
    const creates = (method === 'POST' || (method === 'PUT' && isText)) && !indexed(name);
    if (creates && createsThroughVault && disk.has(onDisk(inIndex(name)))) {
      if (refused(request, file)) return REFUSED();
      return json(500, { errorCode: 50000, message: 'Error\nFile already exists.' });
    }
    switch (method) {
      case 'MOVE':
        return move(name, decodeURIComponent(request.headers.get('destination') ?? ''));
      case 'GET': {
        if (request.headers.get('accept') === 'application/vnd.olrapi.note+json') {
          const note = indexed(name);
          return note ? noteJson(note, name) : NOT_FOUND();
        }
        if (request.headers.get('accept') === 'application/vnd.olrapi.document-map+json') {
          const note = indexed(name);
          if (!note) return NOT_FOUND();
          const frontmatterFields = Object.keys(frontmatterOf(note.cached));
          const headings = Object.fromEntries(
            [...note.cached.matchAll(/^# (.+)$/gm)].map((m) => [m[1] as string, {}]),
          );
          return json(
            200,
            { version: versionOf(note.bytes), headings, blocks: [], frontmatterFields },
            { 'content-disposition': 'attachment' },
          );
        }
        if (!file) return NOT_FOUND();
        return mockResponse(file.bytes, {
          status: 200,
          headers: {
            'content-type': 'text/markdown; charset=utf-8',
            'content-disposition': 'attachment',
            etag: conditional
              ? `"${versionOf(file.bytes)}"`
              : `W/"${file.bytes.length.toString(16)}"`,
          },
        });
      }
      case 'HEAD':
        if (!file) return mockResponse(null, { status: 404 });
        if (request.headers.get('accept') === 'application/vnd.olrapi.note+json') {
          // A name with no extension has no media type, which the plugin trips over (`noteExists`).
          const unindexed = /\.[^/.]+$/.test(name) ? 404 : 500;
          return mockResponse(null, {
            status: indexed(name) ? 200 : unindexed,
            headers: { 'content-disposition': 'attachment' },
          });
        }
        return mockResponse(null, {
          status: 200,
          headers: {
            'content-type': 'text/markdown',
            'content-disposition': 'attachment',
            'content-length': String(file.bytes.length),
          },
        });
      case 'PUT':
        if (refused(request, file)) return REFUSED();
        store(creates && createsThroughVault ? inIndex(name) : name, body);
        return mockResponse(null, { status: 204 });
      case 'POST':
        if (creates) store(createsThroughVault ? inIndex(name) : name, body);
        else {
          await readThenWrite(name, (text) =>
            text.endsWith('\n') ? text + body : `${text}\n${body}`,
          );
        }
        return mockResponse(null, { status: 204 });
      case 'PATCH': {
        // Every heading these tests write to by instruction runs to the end of the file, and so does a block the file lacks.
        const { content, target } = JSON.parse(request.body) as {
          content: string;
          target: unknown;
        };
        if (!indexed(name)) return NOT_FOUND();
        await readThenWrite(name, (text) => {
          const id = typeof target === 'string' ? text.indexOf(` ^${target}`) : -1;
          return id === -1 ? text + content : text.slice(0, id) + content + text.slice(id);
        });
        return mockResponse(null, { status: 200 });
      }
      case 'DELETE':
        if (!(plugin === '4.0.3' ? file : indexed(name))) return NOT_FOUND();
        disk.delete(onDisk(name));
        return mockResponse(null, { status: 204 });
      default:
        throw new Error(`The note vault serves no ${method} ${route}`);
    }
  };

  const fetchImpl: ObsidianFetch = async (url, init) => {
    init.signal?.throwIfAborted();
    const request: VaultRequest = {
      method: (init.method ?? 'GET').toUpperCase(),
      route: decodeURIComponent(new URL(url).pathname),
      search: new URL(url).search,
      headers: new Headers(init.headers as HeadersInit),
      body: init.body == null ? '' : String(init.body),
      signal: init.signal,
    };
    requests.push(request);
    vault.log.push(`${request.method} ${request.route}`);
    const instead = await vault.before(request);
    if (instead instanceof Response) return instead;
    const response = await serve(request);
    const answer = await vault.after(request);
    return answer instanceof Response ? answer : response;
  };

  const service = new ObsidianService(makeTestConfig(opts.config), fetchImpl);
  setObsidianService(service);
  const vault: NoteVault & { active: string | undefined } = {
    active: opts.active,
    after: () => {},
    before: () => {},
    bytes: (name) => disk.get(onDisk(name))?.bytes,
    files: () => [...disk.values()].map((file) => file.name).sort(),
    log: [],
    opened: undefined,
    outside: (name, content, o) => store(name, content, o?.seen ?? true),
    remove: (name) => void disk.delete(onDisk(name)),
    requests,
    rewritesLinks: true,
    service,
    text: (name) => disk.get(onDisk(name))?.bytes.toString('utf8'),
  };
  return vault;
}

/** `text` as the bytes of a file saved with a byte-order mark. */
export function withByteOrderMark(text: string): Uint8Array {
  return Buffer.concat([BOM, Buffer.from(text)]);
}
