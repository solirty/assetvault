/**
 * Files opened in the viewers, served to the page through the avfile:// protocol.
 *
 * avfile://<root token>/<folder>/<folder>/<file>?id=<file id>
 *
 * The path mirrors Drive folder names below a root folder (a project or a Drive place), so
 * relative references inside a model (textures, .bin buffers, .mtl) resolve to Drive files by
 * name. Each file is downloaded once into a local cache laid out the same way, which also lets
 * the user drag a model with its textures into a game engine.
 */
import {createReadStream, createWriteStream, existsSync} from 'node:fs';
import {mkdir, readFile, readdir, rename, rm, stat, writeFile} from 'node:fs/promises';
import {dirname, extname, join} from 'node:path';
import {Readable} from 'node:stream';
import type {ReadableStream as WebReadableStream} from 'node:stream/web';
import {AppError, other} from './errors';
import {errorFrom, isGoogleApp, type Drive, type DriveItem} from './drive';
import {contentTypeFor} from './mime';
import {safeSegment} from './transfers';

export const SCHEME = 'avfile';
const THUMBS_HOST = 'thumbs';
const LISTING_TTL_MS = 30_000;
const CACHE_LIMIT_BYTES = 5 * 1024 ** 3;
const MAX_ANCESTRY_DEPTH = 25;
/** Images Chromium decodes itself; a model asking for wood.png may get wood.jpg instead. */
const SWAPPABLE = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif']);

export interface Resolved {
  path: string;
  item: DriveItem;
  contentType: string;
}

const stem = (name: string) => name.slice(0, name.length - extname(name).length).toLowerCase();

export class AssetCache {
  private readonly roots = new Map<string, string>();
  private readonly tokens = new Map<string, string>();
  private readonly listings = new Map<string, {at: number; items: Promise<DriveItem[]>}>();
  private readonly downloads = new Map<string, Promise<void>>();
  private readonly parentsOf = new Map<string, Promise<string[]>>();
  /** Local file for every URL served, so dragged files can be found again. */
  private readonly served = new Map<string, string>();
  private versions: Record<string, string> | null = null;
  private lastPrune = 0;

  constructor(
    private readonly drive: Drive,
    readonly dir: string,
  ) {}

  /** A short, lowercase token for a root folder (URL hosts are case-insensitive, Drive ids are not). */
  token(rootId: string): string {
    let t = this.tokens.get(rootId);
    if (!t) {
      t = `r${this.tokens.size + 1}`;
      this.tokens.set(rootId, t);
      this.roots.set(t, rootId);
    }
    return t;
  }

  /** URL of a file in a folder reached from `rootId` through `folders` (names). */
  url(rootId: string, folders: string[], item: DriveItem): string {
    const path = [...folders, item.name].map(encodeURIComponent).join('/');
    return `${SCHEME}://${this.token(rootId)}/${path}?id=${encodeURIComponent(item.targetId)}`;
  }

  thumbUrl(key: string): string {
    return `${SCHEME}://${THUMBS_HOST}/${encodeURIComponent(key)}.png`;
  }

  thumbPath(key: string): string {
    return join(this.dir, '.thumbs', `${safeSegment(key)}.png`);
  }

  /** Local cache file of a URL this cache served, or null. */
  localPath(url: string): string | null {
    try {
      const u = new URL(url);
      return this.served.get(`${u.host}${u.pathname}`) ?? null;
    } catch {
      return null;
    }
  }

  private children(folderId: string): Promise<DriveItem[]> {
    const hit = this.listings.get(folderId);
    if (hit && Date.now() - hit.at < LISTING_TTL_MS) return hit.items;
    const items = this.drive.listChildren(folderId);
    items.catch(() => this.listings.delete(folderId));
    this.listings.set(folderId, {at: Date.now(), items});
    return items;
  }

  private async child(folderId: string, name: string, folder: boolean): Promise<DriveItem | null> {
    const items = (await this.children(folderId)).filter(i => i.isFolder === folder);
    return items.find(i => i.name === name) ?? items.find(i => i.name.toLowerCase() === name.toLowerCase()) ?? null;
  }

  private async isInside(item: DriveItem & {parents?: string[]}, rootId: string): Promise<boolean> {
    let level = item.parents ?? (await this.drive.parents(item.id));
    for (let depth = 0; depth < MAX_ANCESTRY_DEPTH && level.length > 0; depth++) {
      if (level.includes(rootId)) return true;
      const next = await Promise.all(
        level.map(id => {
          let p = this.parentsOf.get(id);
          if (!p) {
            p = this.drive.parents(id).catch(() => []);
            this.parentsOf.set(id, p);
          }
          return p;
        }),
      );
      level = [...new Set(next.flat())];
    }
    return false;
  }

  /**
   * Finds a file by name when a model points to a path that does not exist (often a path on the
   * author's computer). Prefers files inside the root folder; for images also accepts the same
   * name with another image extension.
   */
  async recover(name: string, rootId: string): Promise<DriveItem | null> {
    const lower = name.toLowerCase();
    const candidates = [...(await this.drive.search(name, 'exact')), ...(await this.drive.search(stem(name), 'contains'))].filter(
      (c, i, all) => all.findIndex(o => o.id === c.id) === i && !isGoogleApp(c.mimeType),
    );
    const exact = candidates.filter(c => c.name.toLowerCase() === lower);
    const swapped = SWAPPABLE.has(extname(lower))
      ? candidates.filter(c => stem(c.name) === stem(name) && SWAPPABLE.has(extname(c.name).toLowerCase()))
      : [];
    const shared = rootId === 'shared';
    // "root" is an alias; parent lists carry My Drive's real id.
    const root = rootId === 'root' ? (await this.drive.item('root')).id : rootId;
    for (const c of [...exact, ...swapped]) {
      if (shared || (await this.isInside(c, root))) return c;
    }
    return null;
  }

  /** Finds the Drive file for a URL and makes sure it is in the local cache. */
  async resolve(url: string): Promise<Resolved> {
    const u = new URL(url);
    const rootId = this.roots.get(u.host);
    if (!rootId) throw new AppError('not_found', 'Nieznany adres pliku.');
    const segments = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (segments.length === 0) throw new AppError('not_found', 'Brak nazwy pliku.');
    const name = segments.at(-1)!;
    const id = u.searchParams.get('id');

    let item: DriveItem | null = null;
    if (id) {
      item = await this.drive.item(id);
      if (item.isShortcut) item = await this.drive.item(item.targetId);
    } else {
      let folder: string | null = rootId;
      for (const seg of segments.slice(0, -1)) {
        folder = (await this.child(folder, seg, true))?.targetId ?? null;
        if (!folder) break;
      }
      item = folder ? await this.child(folder, name, false) : null;
      if (item?.isShortcut) item = await this.drive.item(item.targetId);
      item ??= await this.recover(name, rootId);
    }
    if (!item) throw new AppError('not_found', `Nie znaleziono pliku ${name}.`);
    if (item.isFolder || isGoogleApp(item.mimeType)) throw other(`${name} nie jest zwykłym plikiem.`);

    const path = join(this.dir, rootId, ...segments.map(safeSegment));
    await this.ensure(item, path);
    this.served.set(`${u.host}${u.pathname}`, path);
    return {path, item, contentType: contentTypeFor(item.name)};
  }

  private async loadVersions(): Promise<Record<string, string>> {
    if (!this.versions) {
      try {
        this.versions = JSON.parse(await readFile(join(this.dir, 'index.json'), 'utf8'));
      } catch {
        this.versions = {};
      }
    }
    return this.versions!;
  }

  private ensure(item: DriveItem, path: string): Promise<void> {
    let job = this.downloads.get(path);
    if (!job) {
      job = this.download(item, path).finally(() => this.downloads.delete(path));
      this.downloads.set(path, job);
    }
    return job;
  }

  private async download(item: DriveItem, path: string): Promise<void> {
    const versions = await this.loadVersions();
    const version = `${item.id}:${item.md5 ?? item.modifiedTime ?? ''}`;
    if (versions[path] === version && existsSync(path)) return;

    await mkdir(dirname(path), {recursive: true});
    const res = await this.drive.send(this.drive.mediaUrl(item.id));
    if (!res.ok) throw await errorFrom(res, item.name);
    const part = `${path}.part`;
    try {
      const out = createWriteStream(part);
      await new Promise<void>((resolve, reject) => {
        Readable.fromWeb(res.body as WebReadableStream).on('error', reject).pipe(out).on('finish', resolve).on('error', reject);
      });
      await rename(part, path);
    } catch (err) {
      await rm(part, {force: true});
      throw err;
    }
    versions[path] = version;
    await writeFile(join(this.dir, 'index.json'), JSON.stringify(versions));
    void this.prune();
  }

  /** Keeps the cache under its size limit by removing the least recently downloaded files. */
  async prune(limit = CACHE_LIMIT_BYTES): Promise<void> {
    if (Date.now() - this.lastPrune < 60_000 && limit === CACHE_LIMIT_BYTES) return;
    this.lastPrune = Date.now();
    const files: {path: string; size: number; time: number}[] = [];
    const walk = async (dir: string) => {
      for (const e of await readdir(dir, {withFileTypes: true}).catch(() => [])) {
        const p = join(dir, e.name);
        if (e.isDirectory()) await walk(p);
        else if (e.name !== 'index.json') {
          const s = await stat(p);
          files.push({path: p, size: s.size, time: s.mtimeMs});
        }
      }
    };
    await walk(this.dir);
    let total = files.reduce((n, f) => n + f.size, 0);
    if (total <= limit) return;
    const versions = await this.loadVersions();
    for (const f of files.sort((a, b) => a.time - b.time)) {
      if (total <= limit) break;
      await rm(f.path, {force: true});
      delete versions[f.path];
      total -= f.size;
    }
    await writeFile(join(this.dir, 'index.json'), JSON.stringify(versions));
  }

  /** Files and bytes kept in the cache. */
  async usage(): Promise<{files: number; bytes: number}> {
    let files = 0;
    let bytes = 0;
    const walk = async (dir: string) => {
      for (const e of await readdir(dir, {withFileTypes: true}).catch(() => [])) {
        const p = join(dir, e.name);
        if (e.isDirectory()) await walk(p);
        else if (e.name !== 'index.json') {
          files++;
          bytes += (await stat(p).catch(() => ({size: 0}))).size;
        }
      }
    };
    await walk(this.dir);
    return {files, bytes};
  }

  /**
   * Empties the cache: previews download again when opened. Files being downloaded or held open
   * right now stay. Returns the bytes freed.
   */
  async clear(): Promise<number> {
    const versions = await this.loadVersions();
    let freed = 0;
    const walk = async (dir: string) => {
      for (const e of await readdir(dir, {withFileTypes: true}).catch(() => [])) {
        const p = join(dir, e.name);
        if (e.isDirectory()) {
          await walk(p);
          await rm(p).catch(() => {}); // only when empty
        } else if (e.name !== 'index.json' && !e.name.endsWith('.part')) {
          try {
            const {size} = await stat(p);
            await rm(p);
            delete versions[p];
            freed += size;
          } catch {
            /* in use: stays */
          }
        }
      }
    };
    await walk(this.dir);
    this.listings.clear();
    await writeFile(join(this.dir, 'index.json'), JSON.stringify(versions)).catch(() => {});
    return freed;
  }

  /** Serves a cached file, with Range support so audio can seek. */
  static async serve(path: string, contentType: string, range: string | null): Promise<Response> {
    const {size} = await stat(path);
    const headers: Record<string, string> = {
      'content-type': contentType,
      'accept-ranges': 'bytes',
      'access-control-allow-origin': '*',
      'cache-control': 'no-cache',
    };
    const m = range ? /bytes=(\d*)-(\d*)/.exec(range) : null;
    if (m && size > 0) {
      let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
      let end = m[1] && m[2] ? Number(m[2]) : size - 1;
      end = Math.min(end, size - 1);
      if (start > end) return new Response(null, {status: 416, headers: {...headers, 'content-range': `bytes */${size}`}});
      start = Math.max(0, start);
      const body = Readable.toWeb(createReadStream(path, {start, end})) as unknown as ReadableStream;
      return new Response(body, {
        status: 206,
        headers: {...headers, 'content-length': String(end - start + 1), 'content-range': `bytes ${start}-${end}/${size}`},
      });
    }
    const body = Readable.toWeb(createReadStream(path)) as unknown as ReadableStream;
    return new Response(size === 0 ? null : body, {status: 200, headers: {...headers, 'content-length': String(size)}});
  }

  /** Handles one avfile:// request. */
  async handle(request: Request): Promise<Response> {
    const cors = {'access-control-allow-origin': '*'};
    try {
      const u = new URL(request.url);
      if (u.host === THUMBS_HOST) {
        const key = decodeURIComponent(u.pathname.slice(1)).replace(/\.png$/, '');
        const path = this.thumbPath(key);
        if (!existsSync(path)) return new Response('Brak miniatury', {status: 404, headers: cors});
        return AssetCache.serve(path, 'image/png', null);
      }
      const {path, contentType} = await this.resolve(request.url);
      return AssetCache.serve(path, contentType, request.headers.get('range'));
    } catch (err) {
      const e = err as AppError;
      return new Response(e.message ?? String(err), {status: e.code === 'not_found' ? 404 : 500, headers: cors});
    }
  }
}
