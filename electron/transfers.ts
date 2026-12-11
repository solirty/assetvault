/**
 * Uploads and downloads with progress events, cancellation and automatic retries.
 *
 * Uploads: files up to SMALL_FILE go in one multipart request (metadata and content together),
 * bigger ones in a resumable session that continues after network errors. Small uploads have
 * their own, wider lane that narrows when Google rate-limits and widens again after successes,
 * so a folder of many small files is not held back by round trips. Downloads use ranged GETs,
 * or exports for Google Docs.
 */
import {createHash, randomBytes} from 'node:crypto';
import {createWriteStream, existsSync} from 'node:fs';
import {mkdir, open, readFile, readdir, rename, rm, stat} from 'node:fs/promises';
import {basename, dirname, extname, join} from 'node:path';
import {Readable} from 'node:stream';
import type {ReadableStream as WebReadableStream} from 'node:stream/web';
import {AppError, cancelled, other, toAppError} from './errors';
import {EXPORTS, errorFrom, isGoogleApp, type Drive, type DriveItem} from './drive';
import {contentTypeFor} from './mime';

/** Upload chunk size; must be a multiple of 256 KiB. */
export const CHUNK = 16 * 1024 * 1024;
/** Files up to this size are sent in one multipart request (Google's guidance: 5 MB or less). */
export const SMALL_FILE = 5 * 1024 * 1024;
const MAX_RETRIES = 8;
/** Downloads and big uploads running at once, across everything queued (the app and Explorer). */
const PARALLEL = 4;
/** Small uploads running at once at most; fewer while Google asks to slow down. */
export const PARALLEL_SMALL = 8;
/** Folders getting at least this many files of one upload are listed once, not asked about each name. */
const LIST_FROM = 4;
const PROGRESS_EVERY_MS = 150;
/** Finished transfers kept for the transfer manager; the oldest go first. */
export const HISTORY = 1000;

export type TransferState = 'queued' | 'running' | 'done' | 'error' | 'cancelled';
/** Who started a transfer: the app's window, or a file saved in a project mapped in Explorer. */
export type TransferOrigin = 'app' | 'explorer';

export interface TransferEvent {
  id: number;
  kind: 'upload' | 'download';
  /** Uploads: the Drive folder the user uploaded into. */
  folderId: string | null;
  /** Shown to the user: relative path of the file. */
  name: string;
  bytes: number;
  /** 0 when unknown (exported Google Docs). */
  total: number;
  state: TransferState;
  error: string | null;
  origin: TransferOrigin;
  /** Local file: source of an upload, destination of a download. */
  path: string;
  /** Epoch ms: first started, and finished (done, failed or cancelled). */
  startedAt: number | null;
  finishedAt: number | null;
  /** Bytes per second lately, while running; null when not known. */
  speed: number | null;
  /** Failed or cancelled, and can be started again from the transfer manager. */
  canRetry: boolean;
  /** The folder this file was sent or fetched with, shown as one row; null for a lone file. */
  group: TransferGroup | null;
}

export interface TransferGroup {
  id: number;
  /** The folder's name. */
  name: string;
  /** Local folder: the one sent, or the one a download fills. */
  path: string;
}

export interface TransferList {
  items: TransferEvent[];
  paused: boolean;
}

const isFinished = (state: TransferState) => state === 'done' || state === 'error' || state === 'cancelled';

interface Job {
  id: number;
  kind: 'upload' | 'download';
  origin: TransferOrigin;
  group?: TransferGroup;
  folderId: string | null;
  name: string;
  /** Local file: source for uploads, destination for downloads. */
  path: string;
  total: number;
  /** Downloads: the Drive file, and the export format for Google Docs. */
  fileId?: string;
  exportMimeType?: string;
  /**
   * Uploads: the Drive folder to put the file in, and the file to replace with a new version
   * (null: create a new file).
   */
  target?: () => Promise<{parentId: string; existingId: string | null}>;
  /** Uploads: id of the Drive file the upload created or updated. */
  uploadedId?: string;
  /** Why the job failed, for callers that wait for one job. */
  failure?: AppError;
  abort: AbortController;
  startedAt: number | null;
  /** Last progress seen, for the speed. */
  last: {at: number; bytes: number} | null;
  speed: number | null;
}

export interface TransferOptions {
  chunkSize?: number;
  /** Largest file sent in one multipart request; bigger ones use a resumable session. */
  smallFile?: number;
  backoff?: (attempt: number) => number;
}

/** Exponential, with random jitter so throttled requests do not come back all at once. */
const defaultBackoff = (attempt: number) => 500 * 2 ** Math.min(attempt, 6) * (0.75 + Math.random() / 2);
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(cancelled());
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(t);
      reject(cancelled());
    });
  });

// ---------------------------------------------------------------------------
// Local paths
// ---------------------------------------------------------------------------

/**
 * A Drive name as one safe local file or folder name: no path separators, no characters
 * Windows forbids, no reserved device names, never empty, "." or "..".
 */
export function safeSegment(name: string): string {
  // eslint-disable-next-line no-control-regex
  let s = name.replace(/[/\\<>:"|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').trim();
  if (s === '' || s === '.' || s === '..') s = '_';
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(s)) s = `_${s}`;
  return s;
}

/** `name.ext`, `name (1).ext`, `name (2).ext`, ...: the first path not on disk and not taken. */
export function uniquePath(path: string, taken: Set<string>): string {
  if (!existsSync(path) && !taken.has(path)) return path;
  const ext = extname(path);
  const stem = basename(path, ext);
  for (let i = 1; ; i++) {
    const candidate = join(dirname(path), `${stem} (${i})${ext}`);
    if (!existsSync(candidate) && !taken.has(candidate)) return candidate;
  }
}

/**
 * Files to upload: folders are walked recursively. `name` is the relative path with `/`;
 * `root` is the chosen folder a file was found in (null for a file chosen by itself).
 */
export async function collectUploads(paths: string[]): Promise<{path: string; name: string; size: number; root: string | null}[]> {
  const out: {path: string; name: string; size: number; root: string | null}[] = [];
  const walk = async (root: string, dir: string, rel: string) => {
    for (const entry of await readdir(dir, {withFileTypes: true})) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(root, full, `${rel}${entry.name}/`);
      else if (entry.isFile()) out.push({path: full, name: `${rel}${entry.name}`, size: (await stat(full)).size, root});
    }
  };
  for (const p of paths) {
    const s = await stat(p);
    if (s.isDirectory()) await walk(p, p, `${basename(p)}/`);
    else out.push({path: p, name: basename(p), size: s.size, root: null});
  }
  return out;
}

// ---------------------------------------------------------------------------
// Places to run
// ---------------------------------------------------------------------------

/**
 * Places for transfers to run in, first come first served. An adaptive pool halves its limit
 * when Google rate-limits and gets one place back after as many successes as it has places
 * (additive increase, multiplicative decrease), up to `max`.
 */
export class Pool {
  limit: number;
  /** While paused, nothing new starts; what runs keeps its place. */
  private paused = false;
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  /** Bumped at every cut, so requests that were throttled together cut only once. */
  private epoch = 0;
  private wins = 0;

  constructor(
    readonly max: number,
    private readonly adaptive = false,
  ) {
    this.limit = max;
  }

  /** Waits for a place; resolves with a lease to pass to throttled(), or null if cancelled while waiting. */
  acquire(signal: AbortSignal): Promise<number | null> {
    if (signal.aborted) return Promise.resolve(null);
    return new Promise(resolve => {
      const take = () => {
        signal.removeEventListener('abort', drop);
        resolve(this.epoch);
      };
      const drop = () => {
        const i = this.waiting.indexOf(take);
        if (i < 0) return;
        this.waiting.splice(i, 1);
        resolve(null);
      };
      signal.addEventListener('abort', drop, {once: true});
      this.waiting.push(take);
      this.pump();
    });
  }

  release(): void {
    this.active--;
    this.pump();
  }

  succeeded(): void {
    if (!this.adaptive || this.limit >= this.max) return;
    if (++this.wins >= this.limit) {
      this.limit++;
      this.wins = 0;
      this.pump();
    }
  }

  /** Google said to slow down to a request started under `lease`. */
  throttled(lease: number): void {
    if (!this.adaptive || lease !== this.epoch) return;
    this.epoch++;
    this.wins = 0;
    this.limit = Math.max(1, Math.floor(this.limit / 2));
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    this.pump();
  }

  private pump(): void {
    while (!this.paused && this.active < this.limit && this.waiting.length > 0) {
      this.active++;
      this.waiting.shift()!();
    }
  }
}

const isRateLimit = (e: AppError) => e.status === 429;

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

export class Transfers {
  private nextId = 1;
  private readonly jobs = new Map<number, Job>();
  private readonly chunkSize: number;
  private readonly smallFile: number;
  private readonly backoff: (attempt: number) => number;
  /** Downloads and big uploads. */
  private readonly big = new Pool(PARALLEL);
  /** Small uploads: mostly round trips, so more at once, as many as Google allows. */
  readonly small = new Pool(PARALLEL_SMALL, true);

  constructor(
    private readonly drive: Drive,
    private readonly emit: (e: TransferEvent) => void,
    options: TransferOptions = {},
  ) {
    this.chunkSize = options.chunkSize ?? CHUNK;
    this.smallFile = options.smallFile ?? SMALL_FILE;
    this.backoff = options.backoff ?? defaultBackoff;
  }

  private isSmall(job: Job): boolean {
    return job.kind === 'upload' && job.total <= this.smallFile;
  }

  // ---- The transfer manager ---------------------------------------------------

  /** What the transfer manager shows: every transfer of this run of the app, newest last. */
  private readonly records = new Map<number, TransferEvent>();
  /** Finished transfers, oldest first, for trimming the history. */
  private finishedOrder: number[] = [];
  /** Failed or cancelled jobs started from the app, kept to start them again. */
  private readonly failed = new Map<number, Job>();
  private paused = false;
  private readonly resumed: (() => void)[] = [];

  list(): TransferList {
    return {items: [...this.records.values()], paused: this.paused};
  }

  get isPaused(): boolean {
    return this.paused;
  }

  cancel(id: number): void {
    this.jobs.get(id)?.abort.abort();
  }

  /** Cancels everything queued or running, Explorer uploads included. */
  cancelAll(): number {
    const jobs = [...this.jobs.values()];
    for (const job of jobs) job.abort.abort();
    return jobs.length;
  }

  /**
   * Pausing stops new transfers from starting; big ones under way stop at their next chunk
   * (a small upload is one request and finishes). Resuming carries on where they stopped.
   */
  setPaused(paused: boolean): boolean {
    if (paused !== this.paused) {
      this.paused = paused;
      this.big.setPaused(paused);
      this.small.setPaused(paused);
      if (!paused) for (const go of this.resumed.splice(0)) go();
    }
    return this.paused;
  }

  /** Waits while paused; returns at once when the job is cancelled, for its own cleanup. */
  private async whilePaused(signal: AbortSignal): Promise<void> {
    while (this.paused && !signal.aborted) {
      await new Promise<void>(resolve => {
        const go = () => {
          signal.removeEventListener('abort', stop);
          resolve();
        };
        const stop = () => {
          const i = this.resumed.indexOf(go);
          if (i >= 0) this.resumed.splice(i, 1);
          resolve();
        };
        signal.addEventListener('abort', stop, {once: true});
        this.resumed.push(go);
      });
    }
  }

  /** Forgets finished transfers. Returns how many. */
  clearFinished(): number {
    let n = 0;
    for (const [id, r] of this.records) {
      if (!isFinished(r.state)) continue;
      this.records.delete(id);
      this.failed.delete(id);
      n++;
    }
    this.finishedOrder = [];
    return n;
  }

  /** Starts a failed or cancelled transfer again, as a new one. Returns its id. */
  retryTransfer(id: number): number {
    const old = this.failed.get(id);
    if (!old) throw other('Tego transferu nie da się ponowić.');
    this.failed.delete(id);
    this.records.delete(id);
    const job = this.newJob({
      kind: old.kind,
      origin: old.origin,
      group: old.group,
      folderId: old.folderId,
      name: old.name,
      // A download gets a free name: something may have been saved there meanwhile.
      path: old.kind === 'download' ? uniquePath(old.path, new Set()) : old.path,
      total: old.total,
      fileId: old.fileId,
      exportMimeType: old.exportMimeType,
    });
    if (old.target) {
      const target = old.target;
      const fileName = old.name.split('/').at(-1)!;
      // Asked again: the first attempt may have left a file there after all.
      job.target = async () => {
        const t = await target();
        if (t.existingId) return t;
        const found = await this.retry(job.abort.signal, () => this.drive.findChild(t.parentId, fileName, false));
        return {parentId: t.parentId, existingId: found?.id ?? null};
      };
    }
    void (async () => {
      if (job.kind === 'upload') job.total = await stat(job.path).then(s => s.size, () => job.total);
      await this.run([job]);
    })();
    return job.id;
  }

  /** Starts again every failed transfer that can be. Returns the new ids. */
  retryFailed(): number[] {
    return [...this.failed.values()].filter(j => this.records.get(j.id)?.state === 'error').map(j => this.retryTransfer(j.id));
  }

  // ---- Folders sent or fetched together -------------------------------------------

  private nextGroup = 1;

  /** A new folder row for the manager; pass it with the folder's files. */
  newGroup(name: string, path: string): TransferGroup {
    return {id: this.nextGroup++, name, path};
  }

  /** Cancels what of a folder is queued or running. Returns how many. */
  cancelGroup(groupId: number): number {
    const jobs = [...this.jobs.values()].filter(j => j.group?.id === groupId);
    for (const job of jobs) job.abort.abort();
    return jobs.length;
  }

  /** Starts again the failed and cancelled files of a folder. Returns the new ids. */
  retryGroup(groupId: number): number[] {
    return [...this.failed.values()].filter(j => j.group?.id === groupId).map(j => this.retryTransfer(j.id));
  }

  /** The local folder of a folder row. */
  groupPath(groupId: number): string | null {
    for (const r of this.records.values()) if (r.group?.id === groupId) return r.group.path;
    return null;
  }

  /** The local file of a transfer the manager shows. */
  pathOf(id: number): {path: string; kind: 'upload' | 'download'; state: TransferState} | null {
    const r = this.records.get(id);
    return r ? {path: r.path, kind: r.kind, state: r.state} : null;
  }

  private send(job: Job, state: TransferState, bytes: number, error: string | null = null): void {
    const now = Date.now();
    if (state === 'running') {
      job.startedAt ??= now;
      const last = job.last;
      if (last && bytes > last.bytes && now > last.at) {
        const recent = (bytes - last.bytes) / ((now - last.at) / 1000);
        job.speed = job.speed === null ? recent : job.speed * 0.7 + recent * 0.3;
      }
      if (!last || bytes !== last.bytes) job.last = {at: now, bytes};
    }
    const finished = isFinished(state);
    const canRetry = (state === 'error' || state === 'cancelled') && job.origin === 'app';
    const event: TransferEvent = {
      id: job.id,
      kind: job.kind,
      folderId: job.folderId,
      name: job.name,
      bytes,
      total: job.total,
      state,
      error,
      origin: job.origin,
      path: job.path,
      startedAt: job.startedAt,
      finishedAt: finished ? now : null,
      speed: state === 'running' ? job.speed : null,
      canRetry,
      group: job.group ?? null,
    };
    this.records.set(job.id, event);
    if (finished) {
      if (canRetry) this.failed.set(job.id, job);
      this.finishedOrder.push(job.id);
      while (this.finishedOrder.length > HISTORY) {
        const oldest = this.finishedOrder.shift()!;
        if (this.records.get(oldest) && isFinished(this.records.get(oldest)!.state)) {
          this.records.delete(oldest);
          this.failed.delete(oldest);
        }
      }
    }
    this.emit(event);
  }

  private progress(job: Job): (bytes: number) => void {
    let last = 0;
    return bytes => {
      const now = Date.now();
      if (now - last >= PROGRESS_EVERY_MS) {
        last = now;
        this.send(job, 'running', bytes);
      }
    };
  }

  /**
   * Retries transient failures (network, rate limits, server errors) with backoff. With
   * `passRateLimits`, a rate limit is thrown at once, for runOne to give the place back.
   */
  private async retry<T>(signal: AbortSignal, fn: () => Promise<T>, passRateLimits = false): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        const e = toAppError(err);
        if (signal.aborted) throw cancelled();
        if (!e.isTransient || attempt >= MAX_RETRIES || (passRateLimits && isRateLimit(e))) throw e;
        await sleep(this.backoff(attempt + 1), signal);
      }
    }
  }

  /** Queues jobs, first queued first in each pool. Resolves when all are finished. */
  private run(jobs: Job[]): Promise<void> {
    for (const job of jobs) {
      this.jobs.set(job.id, job);
      this.send(job, 'queued', 0);
    }
    return Promise.all(jobs.map(job => this.runOne(job))).then(() => {});
  }

  private async runOne(job: Job): Promise<void> {
    const signal = job.abort.signal;
    const pool = this.isSmall(job) ? this.small : this.big;
    try {
      let bytes = 0;
      for (let attempt = 1; ; attempt++) {
        const lease = await pool.acquire(signal);
        if (lease === null) throw cancelled();
        try {
          if (signal.aborted) throw cancelled();
          this.send(job, 'running', 0);
          bytes = await (job.kind === 'upload' ? this.uploadOne(job) : this.downloadOne(job));
          pool.succeeded();
          break;
        } catch (err) {
          const e = toAppError(err);
          // Rate-limited: fewer run at once from now on; this one waits and queues again.
          if (pool !== this.small || !isRateLimit(e) || signal.aborted || attempt > MAX_RETRIES) throw e;
          pool.throttled(lease);
        } finally {
          pool.release();
        }
        await sleep(this.backoff(attempt), signal);
      }
      this.send(job, 'done', bytes);
    } catch (err) {
      const e = toAppError(err);
      job.failure = e;
      if (e.code === 'cancelled' || signal.aborted) this.send(job, 'cancelled', 0);
      else this.send(job, 'error', 0, e.message);
    } finally {
      this.jobs.delete(job.id);
    }
  }

  private newJob(fields: Omit<Job, 'id' | 'abort' | 'origin' | 'startedAt' | 'last' | 'speed'> & {origin?: TransferOrigin}): Job {
    return {origin: 'app', ...fields, id: this.nextId++, abort: new AbortController(), startedAt: null, last: null, speed: null};
  }

  // ---- Upload ---------------------------------------------------------------

  /**
   * Uploads files and folders into a Drive folder. Folders keep their structure; folders that
   * already exist there are reused. A file with the same name as an existing one becomes its
   * new version (Drive keeps the previous versions). Returns job ids right away.
   */
  async upload(folderId: string, paths: string[]): Promise<{ids: number[]; done: Promise<void>}> {
    const files = await collectUploads(paths);
    const dirOf = (name: string) => name.split('/').slice(0, -1);
    const perFolder = new Map<string, number>();
    for (const f of files) {
      const key = dirOf(f.name).join('/');
      perFolder.set(key, (perFolder.get(key) ?? 0) + 1);
    }

    // One lookup-or-create per folder path, shared by all files of this upload. A folder this
    // upload created is empty, so nothing inside it needs looking up.
    type Folder = {id: string; fresh: boolean};
    const folders = new Map<string, Promise<Folder>>();
    const ensure = (parts: string[], signal: AbortSignal): Promise<Folder> => {
      if (parts.length === 0) return Promise.resolve({id: folderId, fresh: false});
      const key = parts.join('/');
      let p = folders.get(key);
      if (!p) {
        p = ensure(parts.slice(0, -1), signal).then(parent =>
          this.retry(signal, async () => {
            const name = parts.at(-1)!;
            const existing = parent.fresh ? null : await this.drive.findChild(parent.id, name, true);
            if (existing) return {id: existing.id, fresh: false};
            return {id: (await this.drive.createFolder(parent.id, name)).id, fresh: true};
          }),
        );
        // A failed lookup should not poison later files of the same folder.
        p.catch(() => folders.delete(key));
        folders.set(key, p);
      }
      return p;
    };

    // Files already in a folder, by name, listed once for all the files going there.
    type Listing = {byName: Map<string, string>; complete: boolean};
    const listings = new Map<string, Promise<Listing>>();
    const listing = (id: string, signal: AbortSignal): Promise<Listing> => {
      let p = listings.get(id);
      if (!p) {
        p = this.retry(signal, () => this.drive.listFolder(id)).then(({items, truncated}) => {
          const byName = new Map<string, string>();
          for (const i of items) {
            // The same files findChild() would pick: no folders, shortcuts or Google Docs.
            if (!i.isFolder && !i.isShortcut && !isGoogleApp(i.mimeType) && !byName.has(i.name)) byName.set(i.name, i.id);
          }
          return {byName, complete: !truncated};
        });
        p.catch(() => listings.delete(id));
        listings.set(id, p);
      }
      return p;
    };

    // Each chosen folder is one row in the manager.
    const groups = new Map<string, TransferGroup>();
    const groupOf = (root: string | null) => {
      if (root === null) return undefined;
      let g = groups.get(root);
      if (!g) groups.set(root, (g = this.newGroup(basename(root), root)));
      return g;
    };
    const jobs = files.map(f => {
      const job: Job = this.newJob({kind: 'upload', folderId, name: f.name, path: f.path, total: f.size, group: groupOf(f.root)});
      const dir = dirOf(f.name);
      const fileName = f.name.split('/').at(-1)!;
      job.target = async () => {
        const signal = job.abort.signal;
        const folder = await ensure(dir, signal);
        if (folder.fresh) return {parentId: folder.id, existingId: null};
        if ((perFolder.get(dir.join('/')) ?? 0) >= LIST_FROM) {
          const {byName, complete} = await listing(folder.id, signal);
          const known = byName.get(fileName);
          if (known || complete) return {parentId: folder.id, existingId: known ?? null};
        }
        const found = await this.retry(signal, () => this.drive.findChild(folder.id, fileName, false), this.isSmall(job));
        return {parentId: folder.id, existingId: found?.id ?? null};
      };
      return job;
    });
    return {ids: jobs.map(j => j.id), done: this.run(jobs)};
  }

  /**
   * Uploads one local file and waits for it: a new version of Drive file `fileId`, or a new file
   * named `name` in `parentId`. Shows in the transfers bar. Returns the Drive file id.
   *
   * The file is queued at once, so it counts in the totals right away. `parentId` may still be
   * on its way (a folder being created). `target`, when given, decides the name and the file to
   * replace only when the upload starts: it runs in parallel with other uploads, not before
   * the file is queued.
   */
  async uploadFile(opts: {
    path: string;
    parentId: string | Promise<string>;
    name: string;
    fileId?: string;
    size?: number;
    target?: (parentId: string) => Promise<{name: string; fileId?: string}>;
    /** The folder (from newGroup) this file is sent with. */
    group?: TransferGroup;
  }): Promise<string> {
    const size = opts.size ?? (await stat(opts.path)).size;
    // Only the Explorer sync sends single files; it retries on its own, so no retry from the manager.
    const folderId = typeof opts.parentId === 'string' ? opts.parentId : null;
    const job = this.newJob({kind: 'upload', origin: 'explorer', folderId, name: opts.name, path: opts.path, total: size, group: opts.group});
    job.target = async () => {
      const parentId = await opts.parentId;
      job.folderId = parentId;
      const decide = opts.target;
      const t = decide ? await this.retry(job.abort.signal, () => decide(parentId), this.isSmall(job)) : {name: opts.name, fileId: opts.fileId};
      job.name = t.name;
      return {parentId, existingId: t.fileId ?? null};
    };
    await this.run([job]);
    if (job.failure) throw job.failure;
    if (!job.uploadedId) throw other('Dysk nie podał identyfikatora wysłanego pliku.');
    return job.uploadedId;
  }

  /** Where an upload goes: a new version of `existingId`, or a new file in `parentId`. */
  private uploadUrl(existingId: string | null, uploadType: 'resumable' | 'multipart'): string {
    const query = {uploadType, supportsAllDrives: 'true', fields: uploadType === 'multipart' ? 'id' : undefined};
    return existingId
      ? this.drive.url(`/files/${encodeURIComponent(existingId)}`, query, this.drive.endpoints.upload)
      : this.drive.url('/files', query, this.drive.endpoints.upload);
  }

  private async startSession(job: Job, parentId: string, existingId: string | null): Promise<string> {
    const contentType = contentTypeFor(job.path);
    const fileName = job.name.split('/').at(-1)!;
    const signal = job.abort.signal;
    const existing = existingId ? {id: existingId} : null;
    const url = this.uploadUrl(existingId, 'resumable');
    return this.retry(signal, async () => {
      const res = await this.drive.send(url, {
        method: existing ? 'PATCH' : 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'x-upload-content-type': contentType,
          'x-upload-content-length': String(job.total),
        },
        body: JSON.stringify(existing ? {} : {name: fileName, parents: [parentId]}),
        signal,
      });
      if (!res.ok) throw await errorFrom(res, fileName);
      const location = res.headers.get('location');
      await res.body?.cancel();
      if (!location) throw other('Brak adresu sesji wysyłania w odpowiedzi.');
      return location;
    });
  }

  /** Interprets a chunk or status response: 'done', or the offset to continue from. */
  private static async committed(res: Response, job: Job): Promise<'done' | number> {
    const name = job.name;
    if (res.status === 200 || res.status === 201) {
      const file = (await res.json().catch(() => null)) as {id?: string} | null;
      if (file?.id) job.uploadedId = file.id;
      return 'done';
    }
    if (res.status === 308) {
      await res.body?.cancel();
      const last = /bytes=\d+-(\d+)/.exec(res.headers.get('range') ?? '')?.[1];
      return last === undefined ? 0 : Number(last) + 1;
    }
    throw await errorFrom(res, name);
  }

  /**
   * Sends a small file in one multipart request: metadata and content together, so one round
   * trip instead of three (find, open a session, send). Retried as a whole.
   */
  private async uploadSmall(job: Job, parentId: string, existingId: string | null, data: Buffer): Promise<number> {
    const signal = job.abort.signal;
    const fileName = job.name.split('/').at(-1)!;
    const boundary = `av-${randomBytes(16).toString('hex')}`;
    const meta = existingId ? {} : {name: fileName, parents: [parentId]};
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n` +
          `--${boundary}\r\ncontent-type: ${contentTypeFor(job.path)}\r\n\r\n`,
      ),
      data,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const url = this.uploadUrl(existingId, 'multipart');
    // A new file whose request broke off may exist on Drive anyway: look before sending again.
    let unsure = false;
    let md5: string | null = null;
    return this.retry(
      signal,
      async () => {
        if (unsure && !existingId) {
          md5 ??= createHash('md5').update(data).digest('hex');
          const there = await this.drive.findChild(parentId, fileName, false);
          if (there?.md5 === md5) {
            job.uploadedId = there.id;
            return data.length;
          }
        }
        try {
          const res = await this.drive.send(url, {
            method: existingId ? 'PATCH' : 'POST',
            headers: {'content-type': `multipart/related; boundary=${boundary}`},
            body,
            signal,
          });
          if (!res.ok) throw await errorFrom(res, fileName);
          const file = (await res.json().catch(() => null)) as {id?: string} | null;
          if (file?.id) job.uploadedId = file.id;
          return data.length;
        } catch (err) {
          const e = toAppError(err);
          unsure = e.code === 'network' || (e.status !== undefined && e.status >= 500);
          throw e;
        }
      },
      true,
    );
  }

  private async uploadOne(job: Job): Promise<number> {
    const {parentId, existingId} = await job.target!();
    if (this.isSmall(job)) {
      const data = await readFile(job.path);
      if (data.length <= this.smallFile) return this.uploadSmall(job, parentId, existingId, data);
      job.total = data.length; // grew since it was queued
    }
    const signal = job.abort.signal;
    const session = await this.startSession(job, parentId, existingId);
    const report = this.progress(job);
    const file = await open(job.path, 'r');
    try {
      let offset = 0;
      let failures = 0;
      for (;;) {
        if (this.paused) await this.whilePaused(signal);
        if (signal.aborted) {
          // Tell Google to drop the partial upload.
          await fetch(session, {method: 'DELETE'}).catch(() => {});
          throw cancelled();
        }
        const end = Math.min(offset + this.chunkSize, job.total);
        const chunk = Buffer.alloc(end - offset);
        if (chunk.length > 0) await file.read(chunk, 0, chunk.length, offset);
        const range = job.total === 0 ? 'bytes */0' : `bytes ${offset}-${end - 1}/${job.total}`;
        try {
          const res = await fetch(session, {method: 'PUT', headers: {'content-range': range}, body: chunk, signal});
          const result = await Transfers.committed(res, job);
          if (result === 'done') return job.total;
          offset = result;
          failures = 0;
          report(offset);
        } catch (err) {
          const e = toAppError(err);
          if (signal.aborted) continue; // handled at the top of the loop
          if (!e.isTransient || failures >= MAX_RETRIES) throw e;
          failures++;
          await sleep(this.backoff(failures), signal).catch(() => {});
          // Ask Google how much it actually stored, then continue from there.
          try {
            const res = await fetch(session, {method: 'PUT', headers: {'content-range': `bytes */${job.total}`}, signal});
            const result = await Transfers.committed(res, job);
            if (result === 'done') return job.total;
            offset = result;
          } catch {
            /* retry the chunk from the last known offset */
          }
        }
      }
    } finally {
      await file.close();
    }
  }

  // ---- Download -------------------------------------------------------------

  /**
   * Downloads files and whole folders into `destDir`, keeping folder structure. Google Docs,
   * Sheets, Slides and Drawings are exported to Office formats or PNG; other Google files
   * (Forms, Sites…) and shortcuts inside folders are skipped. Existing local files are never
   * overwritten: a numbered name is used instead.
   */
  async download(ids: string[], destDir: string): Promise<{ids: number[]; skipped: number; done: Promise<void>}> {
    const taken = new Set<string>();
    const jobs: Job[] = [];
    let skipped = 0;

    const add = (item: DriveItem, dir: string, group?: TransferGroup) => {
      const exp = EXPORTS[item.mimeType];
      if (isGoogleApp(item.mimeType) && !exp) {
        skipped++;
        return;
      }
      let name = safeSegment(item.name);
      if (exp && extname(name).toLowerCase() !== exp.extension) name += exp.extension;
      const path = uniquePath(join(dir, name), taken);
      taken.add(path);
      const rel = path.slice(destDir.length + 1).replace(/\\/g, '/');
      jobs.push(
        this.newJob({
          kind: 'download',
          folderId: null,
          name: rel,
          path,
          total: exp ? 0 : (item.size ?? 0),
          fileId: item.targetId,
          exportMimeType: exp?.mimeType,
          group,
        }),
      );
    };

    const walk = async (folderId: string, dir: string, group: TransferGroup) => {
      for (const child of await this.drive.listChildren(folderId)) {
        if (child.isShortcut) skipped++;
        else if (child.isFolder) {
          const sub = uniquePath(join(dir, safeSegment(child.name)), taken);
          taken.add(sub);
          await walk(child.id, sub, group);
        }
        else add(child, dir, group);
      }
    };

    for (const id of ids) {
      let item = await this.drive.item(id);
      if (item.isShortcut) item = await this.drive.item(item.targetId);
      if (item.isFolder) {
        const dir = uniquePath(join(destDir, safeSegment(item.name)), taken);
        taken.add(dir);
        await walk(item.id, dir, this.newGroup(item.name, dir));
      } else {
        add(item, destDir);
      }
    }
    return {ids: jobs.map(j => j.id), skipped, done: this.run(jobs)};
  }

  private async downloadOne(job: Job): Promise<number> {
    const signal = job.abort.signal;
    const report = this.progress(job);
    const part = `${job.path}.part`;
    const exported = job.exportMimeType !== undefined;
    await mkdir(dirname(job.path), {recursive: true});
    let offset = 0;
    let failures = 0;
    try {
      for (;;) {
        try {
          const url = exported ? this.drive.exportUrl(job.fileId!, job.exportMimeType!) : this.drive.mediaUrl(job.fileId!);
          // Exports cannot resume; they start over.
          const res = await this.drive.send(url, {headers: offset > 0 && !exported ? {range: `bytes=${offset}-`} : {}, signal});
          if (res.status === 416 && job.total === 0) {
            await (await open(part, 'w')).close();
            break;
          }
          if (!res.ok) throw await errorFrom(res, job.name);
          // A 200 to a ranged request means the whole file came back: start over.
          const append = offset > 0 && res.status === 206;
          if (!append) offset = 0;
          const out = createWriteStream(part, {flags: append ? 'a' : 'w'});
          try {
            for await (const chunk of Readable.fromWeb(res.body as WebReadableStream)) {
              // Paused: stop reading. A connection dropped meanwhile resumes from here.
              if (this.paused) {
                await this.whilePaused(signal);
                if (signal.aborted) throw cancelled();
              }
              if (!out.write(chunk)) await new Promise(r => out.once('drain', r));
              offset += (chunk as Buffer).length;
              report(offset);
            }
          } finally {
            await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
          }
          break;
        } catch (err) {
          const e = toAppError(err);
          if (signal.aborted) throw cancelled();
          if (!e.isTransient || failures >= MAX_RETRIES) throw e;
          failures++;
          await sleep(this.backoff(failures), signal);
        }
      }
      if (!exported && offset !== job.total) {
        throw new AppError('other', `Pobrano ${offset} z ${job.total} bajtów pliku ${job.name}. Spróbuj ponownie.`);
      }
      await rename(part, job.path);
      return offset;
    } catch (err) {
      await rm(part, {force: true});
      throw err;
    }
  }
}
