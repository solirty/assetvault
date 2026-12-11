/**
 * Projects as folders in File Explorer, the way OneDrive shows its files (Windows only).
 *
 * The av-cloud helper (native/av-cloud, Rust) registers ~/AssetVault as a cloud sync root and
 * creates placeholders: files with their real names and sizes that hold no data. When a program
 * opens one, Windows asks the helper for the contents; the helper asks us, and we stream the file
 * from Drive into it. "Free up space" turns a file back into a placeholder.
 *
 * Changes on Drive (new, changed, renamed, deleted files) are brought over by `sync`, which only
 * ever deletes local items it created itself and never a file with changes not yet uploaded.
 *
 * Files saved or added locally go up to Drive by themselves (`push`) once the program that wrote
 * them has closed them and a few seconds passed: a new file becomes a new Drive file, a changed
 * one a new version. If someone changed the Drive file meanwhile, both stay: ours is uploaded as
 * "name (konflikt …).ext". Helper files (Blender backups, temp files) never leave the computer.
 * A folder added here waits until nothing in it has changed for those few seconds, then all its
 * files are queued at once; the Drive-side checks run as each upload starts, in parallel.
 * Viewers of a project get read-only files and nothing is uploaded for them.
 *
 * Renaming or moving a file or folder inside a project does the same on Drive; moving it to
 * another mapped project moves it there. Moving it out of the projects takes it off Drive (to
 * the trash); Windows downloads it in full first, so the copy at the destination is complete.
 *
 * Deleting a file or folder moves it to the Drive trash (30 days to restore), after a quiet
 * moment, since programs delete and recreate files when saving. A file someone else changed on
 * Drive meanwhile is not trashed; it comes back. Deleting the project folder itself only unmaps
 * the project: Drive stays as it is.
 */
import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process';
import {existsSync, readdirSync, statSync, watch, type FSWatcher} from 'node:fs';
import {chmod, mkdir, open, readdir, readFile, rename, rm, rmdir, stat, unlink, writeFile} from 'node:fs/promises';
import {homedir, tmpdir} from 'node:os';
import {basename, dirname, extname, isAbsolute, join, relative, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {errorFrom, isGoogleApp, type Drive, type DriveItem} from './drive';
import {other} from './errors';
import {safeSegment, type TransferGroup, type Transfers} from './transfers';

/** Windows gets data in steps of this size while a download is still running. */
const STEP = 4 * 1024 * 1024;
/** Guard against mapping something huge by mistake. */
const MAX_ENTRIES = 50_000;
/** How often Drive's change log is checked while something is mapped. */
const POLL_MS = 60_000;
/** A saved file is uploaded after this long without further changes. */
/** How long a delete AssetVault did itself is told apart from the user's. */
const OWN_DELETE_MS = 60_000;
/** Where Explorer says deleted files go. */
const DRIVE_TRASH = 'https://drive.google.com/drive/trash';
const QUIET_MS = 3_000;

/** Files programs write next to real ones: backups, temp and lock files, Explorer metadata. */
const IGNORED = [/\.blend\d+$/i, /\.blend@$/i, /^~\$/, /\.tmp$/i, /^thumbs\.db$/i, /^desktop\.ini$/i, /^\.~lock\./i, /^\.ds_store$/i];
export const isIgnored = (rel: string) => rel.split(/[\\/]/).some(part => IGNORED.some(re => re.test(part)));

/** A project mapped into Explorer; kept in the app's settings. */
export interface Mount {
  /** Drive folder id of the project. */
  id: string;
  name: string;
  /** Local folder, inside the sync root. */
  path: string;
}

export interface MountStatus extends Mount {
  isSyncing: boolean;
  lastSync: number | null;
  error: string | null;
}

export interface SyncResult {
  folders: number;
  files: number;
  added: number;
  removed: number;
  skipped: number;
  /** Local items that could not be removed or created this time (open, or not ours). */
  pending: number;
}

export interface MountStore {
  load(): Mount[];
  save(mounts: Mount[]): void;
}

export interface CloudOptions {
  exe: string;
  /** E-mail of the signed-in account; part of the sync root's id. */
  account: () => string;
  version: string;
  /** Icon resource for Explorer, e.g. "C:\\…\\AssetVault.exe,0". */
  icon: string;
  /** Where the per-project sync state is kept. */
  stateDir: string;
  /** The sync root; ~/AssetVault by default. */
  root?: string;
  /** Remembers a new sync root chosen with `relocate`. */
  saveRoot?: (root: string) => void;
  /** Uploads local changes; without it everything stays read-only. */
  transfers?: Transfers;
  /** Quiet time before a saved file is uploaded (tests shorten it). */
  quietMs?: number;
  /** Tells the user about something that needs their attention (a conflict). */
  notify?: (title: string, body: string) => void;
  /** Files were downloaded, freed or pinned: what `localUse` reports may have changed. */
  onLocalChange?: () => void;
  log?: (message: string) => void;
}

interface Reply {
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

/** What a mapped project keeps on this computer; see `CloudMount.localUse`. */
export interface LocalUse {
  /** Files that take space here, by Drive id. */
  files: Record<string, {state: 'local' | 'pinned'; bytes: number}>;
  /** Per folder (Drive id): how much of what is inside takes space here. */
  folders: Record<string, {bytes: number; count: number}>;
  bytes: number;
  count: number;
}

interface RenameEvent {
  /** Paths without the drive letter, as Windows reports them. */
  from: string;
  to: string;
  id: string;
  dir: boolean;
  targetInScope: boolean;
}

interface FetchEvent {
  event: 'fetch';
  req: number;
  id: string;
  path: string;
  size: number;
  process: string;
}

/** One item of a project as it should look locally. `rel` is relative to the project folder. */
interface Entry {
  rel: string;
  name: string;
  id: string;
  isDir: boolean;
  size: number;
  mtime: number;
  version: string;
}

/**
 * Items that match Drive, by `rel`: what sync created and what push uploaded. For files, the
 * local size and modification time they had then, so a later save shows as a change.
 */
interface StateEntry {
  id: string;
  isDir: boolean;
  version: string;
  size?: number;
  mtime?: number;
}
type State = Record<string, StateEntry>;

const versionOf = (item: DriveItem) => (item.isFolder ? '' : (item.md5 ?? `${item.size ?? 0}:${item.modifiedTime ?? ''}`));

const depth = (rel: string) => rel.split('\\').length;
/** Comparable form of a folder path: absolute, lower case, one trailing backslash. */
const folderKey = (p: string) => `${resolve(p).toLowerCase().replace(/[\\/]+$/, '')}\\`;
const isWithin = (inner: string, outer: string) => folderKey(inner).startsWith(folderKey(outer));
const isDirectory = (path: string) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** Runs `fn` over `items`, at most `limit` at once. */
async function eachLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]!);
  };
  await Promise.all(Array.from({length: Math.min(limit, items.length)}, worker));
}

/** Local checks of files in a folder running at once (cheap: the helper and the disk). */
const LOCAL_CHECKS = 16;

/** A local file that needs to go to Drive, as push found it. */
interface UploadPlan {
  path: string;
  rel: string;
  /** What Drive had for it when it last matched (a file), or nothing for a new one. */
  prev: StateEntry | undefined;
  before: {size: number; mtimeMs: number};
}

export class CloudMount {
  private child: ChildProcessWithoutNullStreams | null = null;
  private seq = 0;
  private readonly waiting = new Map<number, (r: Reply) => void>();
  private readonly downloads = new Map<number, AbortController>();
  private connected = false;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly status = new Map<string, {isSyncing: boolean; lastSync: number | null; error: string | null}>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private changeToken: string | null = null;
  private polling = false;
  private watcher: FSWatcher | null = null;
  private readonly settling = new Map<string, ReturnType<typeof setTimeout>>();
  /** Whether the signed-in account may change each mapped project. */
  private readonly editable = new Map<string, boolean>();
  /** Items being renamed or moved locally: sync must not recreate them meanwhile. */
  private readonly renaming = new Map<string, number>();
  /** Uploads under way, by path, until their result is recorded. */
  private readonly uploads = new Map<string, Promise<void>>();
  /** Renames are repeated on Drive in the order they happened. */
  private renameChain: Promise<void> = Promise.resolve();
  /** Work started outside the queue (uploads, renames, deletions); settle() waits for it. */
  private readonly background = new Set<Promise<unknown>>();
  /** Renames AssetVault does itself (conflict copies): not to be repeated on Drive. */
  private readonly ownRenames = new Set<string>();
  /** Paths that disappeared locally, waiting for a quiet moment before Drive follows. */
  private readonly deletions = new Set<string>();
  private deletionTimer: ReturnType<typeof setTimeout> | null = null;
  /** Paths AssetVault deletes itself (unmapping, files gone from Drive), until when: not for the trash. */
  private readonly ownDeletes = new Map<string, number>();
  private rootPath: string;
  private readonly log: (message: string) => void;

  constructor(
    private readonly drive: Drive,
    private readonly store: MountStore,
    private readonly options: CloudOptions,
  ) {
    this.rootPath = options.root ?? join(homedir(), 'AssetVault');
    this.log = options.log ?? (() => {});
  }

  /** The folder that holds the mapped projects (the sync root). */
  get root(): string {
    return this.rootPath;
  }

  static isSupported(): boolean {
    return process.platform === 'win32';
  }

  hasMounts(): boolean {
    return this.store.load().length > 0;
  }

  list(): MountStatus[] {
    return this.store.load().map(m => ({...m, isSyncing: false, lastSync: null, error: null, ...this.status.get(m.id)}));
  }

  // ---- Helper process ------------------------------------------------------------------

  private start(): ChildProcessWithoutNullStreams {
    if (this.child) return this.child;
    if (!existsSync(this.options.exe)) throw other(`Brak pomocnika av-cloud (${this.options.exe}).`);
    const child = spawn(this.options.exe, [], {windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']});
    createInterface({input: child.stdout}).on('line', line => this.onLine(line));
    child.stderr.on('data', d => this.log(`av-cloud: ${String(d).trim()}`));
    child.stdin.on('error', () => {});
    child.on('exit', code => {
      if (this.child === child) {
        this.child = null;
        this.connected = false;
      }
      if (code) this.log(`av-cloud zakończył pracę (${code})`);
      for (const done of this.waiting.values()) done({ok: false, error: 'Pomocnik av-cloud zakończył pracę.'});
      this.waiting.clear();
      for (const c of this.downloads.values()) c.abort();
      this.downloads.clear();
    });
    this.child = child;
    return child;
  }

  private call(cmd: string, args: Record<string, unknown> = {}): Promise<Reply> {
    const child = this.start();
    const seq = ++this.seq;
    return new Promise(resolve => {
      this.waiting.set(seq, resolve);
      child.stdin.write(`${JSON.stringify({...args, cmd, seq})}\n`);
    });
  }

  private async must(cmd: string, args: Record<string, unknown> = {}): Promise<Reply> {
    const r = await this.call(cmd, args);
    if (!r.ok) throw other(`av-cloud ${cmd}: ${r.error}`);
    return r;
  }

  private onLine(line: string): void {
    let msg: Reply & {seq?: number; event?: string};
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof msg.seq === 'number' && this.waiting.has(msg.seq)) {
      this.waiting.get(msg.seq)!(msg);
      this.waiting.delete(msg.seq);
      return;
    }
    if (msg.event === 'fetch') void this.serve(msg as unknown as FetchEvent);
    else if (msg.event === 'cancel') this.downloads.get(msg.req as number)?.abort();
    else if (msg.event === 'rename') this.onRename(msg as unknown as RenameEvent);
    else if (msg.event === 'dehydrated' || msg.event === 'pinned') this.localChanged();
    else if (msg.event === 'delete') {
      const volume = /^[a-z]:/i.exec(this.root)?.[0] ?? '';
      this.queueDeletion(volume + String(msg.path));
    }
    else if (msg.event && msg.event !== 'ready') this.log(`av-cloud: ${line}`);
  }

  /** Streams a Drive file into the placeholder Windows asked for. */
  private async serve(e: FetchEvent): Promise<void> {
    const started = Date.now();
    const controller = new AbortController();
    this.downloads.set(e.req, controller);
    const dir = join(tmpdir(), 'assetvault-cloud');
    const temp = join(dir, `${e.req}-${process.pid}.part`);
    try {
      await mkdir(dir, {recursive: true});
      const res = await this.drive.send(this.drive.mediaUrl(e.id), {signal: controller.signal});
      if (!res.ok || !res.body) throw await errorFrom(res, e.path);
      const file = await open(temp, 'w');
      let written = 0;
      let announced = 0;
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          await file.write(chunk);
          written += chunk.length;
          if (written - announced >= STEP) {
            const r = await this.call('transfer', {req: e.req, file: temp, upto: written, done: false});
            if (!r.ok) throw other(r.error ?? 'transfer');
            announced = written;
          }
        }
      } finally {
        await file.close();
      }
      if (written !== e.size) throw other(`Pobrano ${written} z ${e.size} bajtów; plik zmienił się na Dysku?`);
      await this.must('transfer', {req: e.req, file: temp, upto: written, done: true});
      this.localChanged();
      this.log(`Pobrano ${e.path} dla ${e.process || 'programu'} (${written} B, ${Date.now() - started} ms)`);
    } catch (err) {
      if (!controller.signal.aborted) {
        this.log(`Nie udało się pobrać ${e.path}: ${(err as Error).message}`);
        await this.call('fail', {req: e.req});
      }
    } finally {
      this.downloads.delete(e.req);
      await rm(temp, {force: true});
    }
  }

  private async connect(): Promise<void> {
    if (this.connected && this.child) return;
    const {account, version, icon} = this.options;
    await this.must('register', {root: this.root, account: account(), name: 'AssetVault', version, icon, recycleBin: DRIVE_TRASH});
    await this.must('connect', {root: this.root});
    this.connected = true;
    this.startWatching();
  }

  // ---- Local changes -------------------------------------------------------------------------

  private startWatching(): void {
    if (this.watcher || !this.options.transfers) return;
    try {
      this.watcher = watch(this.root, {recursive: true}, (event, name) => {
        if (name) this.touched(join(this.root, name.toString()), event === 'rename');
      });
      this.watcher.on('error', err => {
        this.log(`Obserwowanie ${this.root}: ${err.message}`);
        this.stopWatching();
      });
    } catch (err) {
      this.log(`Obserwowanie ${this.root}: ${(err as Error).message}`);
    }
  }

  private stopWatching(): void {
    this.watcher?.close();
    this.watcher = null;
    for (const t of this.settling.values()) clearTimeout(t);
    this.settling.clear();
    this.freshDirs.clear();
  }

  /**
   * Folders that just appeared (copied or created here) and wait for their quiet time, by
   * folderKey. What lands inside one waits with it, so the whole folder is looked at once.
   */
  private readonly freshDirs = new Map<string, string>();

  /** The new folder still filling up that `path` is in, if any. */
  private freshOwner(path: string): string | null {
    for (let dir = dirname(path); dir !== dirname(dir) && isWithin(dir, this.root); dir = dirname(dir)) {
      const owner = this.freshDirs.get(folderKey(dir));
      if (owner !== undefined && this.settling.has(owner)) return owner;
    }
    return null;
  }

  /**
   * Something changed at `path`: look at it once it has been quiet for a while. `appeared`:
   * the event says the item was created or renamed (a new folder starts waiting for its contents).
   */
  private touched(path: string, appeared = false): void {
    if (isIgnored(path)) return;
    const owner = this.freshOwner(path);
    if (owner !== null) {
      this.touched(owner); // the folder waits until nothing in it changes any more
      return;
    }
    if (appeared && !this.freshDirs.has(folderKey(path)) && isDirectory(path)) this.freshDirs.set(folderKey(path), path);
    clearTimeout(this.settling.get(path));
    const timer = setTimeout(() => {
      this.settling.delete(path);
      this.freshDirs.delete(folderKey(path));
      void this.serial(() => this.push(path)).catch(err => this.log(`Wysyłanie ${path}: ${(err as Error).message}`));
    }, this.options.quietMs ?? QUIET_MS);
    timer.unref?.();
    this.settling.set(path, timer);
  }

  /** A path is being looked at now: drop its own pending look. */
  private unsettle(path: string): void {
    const timer = this.settling.get(path);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.settling.delete(path);
  }

  /** Waits until every pending local change has been looked at (for tests and shutdown). */
  async settle(): Promise<void> {
    for (;;) {
      while (this.settling.size > 0 || this.deletionTimer) await new Promise(r => setTimeout(r, 50));
      const queue = this.queue;
      await Promise.allSettled([queue, ...this.background]);
      if (queue === this.queue && this.background.size === 0 && this.settling.size === 0 && !this.deletionTimer) return;
    }
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.background.add(work);
    void work.finally(() => this.background.delete(work)).catch(() => {});
    return work;
  }

  /** Whether a local file differs from what we last matched with Drive. */
  private async isDirty(path: string, entry: StateEntry): Promise<boolean> {
    const info = await this.call('info', {path});
    if (!info.ok || !info.exists || info.dir) return false;
    if (!info.placeholder || !info.inSync || info.id !== entry.id) return true;
    return this.changedOnDisk(await stat(path), entry);
  }

  private changedOnDisk(st: {size: number; mtimeMs: number}, entry: StateEntry): boolean {
    if (entry.size === undefined || entry.mtime === undefined) return false;
    return st.size !== entry.size || Math.abs(st.mtimeMs - entry.mtime) > 2;
  }

  private mountOf(path: string): Mount | null {
    return this.store.load().find(m => isWithin(path, m.path) && folderKey(path) !== folderKey(m.path)) ?? null;
  }

  /** Sends a saved or added file (or a new folder with its contents) to Drive. */
  private async push(path: string): Promise<void> {
    const mount = this.mountOf(path);
    if (!this.options.transfers || !mount || !this.connected) return;
    const rel = relative(mount.path, path);
    if (isIgnored(rel)) return;
    if (!this.editable.get(mount.id)) return; // viewers: local changes stay local
    const sending = this.uploads.get(folderKey(path));
    if (sending) {
      void sending.finally(() => this.touched(path)); // saved again while being sent: next round
      return;
    }
    if (this.isRenaming(path)) {
      this.touched(path); // looked at again once Drive has the new name
      return;
    }
    const info = await this.call('info', {path});
    if (!info.ok) return;
    if (!info.exists) {
      // Gone: a temp file, or something Drive has that was deleted here.
      if ((await this.loadState(mount.id))[rel]) this.queueDeletion(path);
      return;
    }
    // Load, change and save the state with no other push or sync in between: a nested push or
    // sync saves its own copy, so ours must be written before one runs.
    const state = await this.loadState(mount.id);
    if (info.dir) return this.pushFolder(mount, state, path, rel);
    const plan = await this.planUpload(state, path, rel, info);
    if (!plan) return;
    try {
      this.startUpload(mount, plan, await this.folderFor(mount, state, dirname(rel)));
    } finally {
      await this.saveState(mount.id, state); // keeps folders created on the way
    }
  }

  /**
   * A folder and everything in it. All its files are queued at once, so the totals and the time
   * left count every one of them from the start; the folders are made on Drive meanwhile,
   * parents first, and each file starts once its folder exists. State is read and written once.
   */
  private async pushFolder(mount: Mount, state: State, path: string, rel: string): Promise<void> {
    const dirs = [rel];
    const files: {path: string; rel: string}[] = [];
    const walk = async (dir: string, dirRel: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, {withFileTypes: true});
      } catch {
        return; // gone meanwhile
      }
      for (const entry of entries) {
        const p = join(dir, entry.name);
        const r = join(dirRel, entry.name);
        if (isIgnored(r)) continue;
        this.unsettle(p); // looked at now, with its folder
        if (entry.isDirectory()) {
          if (this.isRenaming(p)) {
            this.touched(p); // looked at again once Drive has the new name
            continue;
          }
          dirs.push(r);
          await walk(p, r);
        } else if (entry.isFile()) {
          files.push({path: p, rel: r});
        }
      }
    };
    await walk(path, rel);

    // Drive ids of the folders, as they get made below.
    const made = new Map<string, {id: Promise<string>; resolve: (id: string) => void; reject: (err: unknown) => void}>();
    for (const d of dirs) {
      let resolve!: (id: string) => void;
      let reject!: (err: unknown) => void;
      const id = new Promise<string>((ok, fail) => {
        resolve = ok;
        reject = fail;
      });
      id.catch(() => {}); // a failure reaches the uploads waiting for it
      made.set(d, {id, resolve, reject});
    }

    const makeFolders = async () => {
      try {
        for (const d of dirs) made.get(d)!.resolve(await this.folderFor(mount, state, d));
      } catch (err) {
        for (const m of made.values()) m.reject(err); // no effect on the ones already made
        throw err;
      }
    };
    const queueFiles = async () => {
      const plans: UploadPlan[] = [];
      await eachLimit(files, LOCAL_CHECKS, async f => {
        try {
          const plan = await this.planUpload(state, f.path, f.rel);
          if (plan) plans.push(plan);
        } catch (err) {
          this.log(`Wysyłanie ${f.path}: ${(err as Error).message}`);
        }
      });
      // Several files: one row for the folder in the transfer manager. One file saved in a
      // folder that was already there stays a row of its own.
      const group = plans.length > 1 ? this.options.transfers!.newGroup(basename(path), path) : undefined;
      for (const plan of plans) this.startUpload(mount, plan, made.get(dirname(plan.rel))!.id, group);
    };
    try {
      await Promise.all([makeFolders(), queueFiles()]);
    } finally {
      await this.saveState(mount.id, state);
    }
  }

  /** Whether a local file needs to go to Drive. Local checks only: the helper and the disk. */
  private async planUpload(state: State, path: string, rel: string, known?: Reply): Promise<UploadPlan | null> {
    const sending = this.uploads.get(folderKey(path));
    if (sending) {
      void sending.finally(() => this.touched(path)); // saved again while being sent: next round
      return null;
    }
    if (this.isRenaming(path)) {
      this.touched(path); // looked at again once Drive has the new name
      return null;
    }
    const info = known ?? (await this.call('info', {path}));
    if (!info.ok || !info.exists || info.dir) return null;
    const prev = state[rel];
    if (prev && !prev.isDir && !(await this.isDirty(path, prev))) return null;
    // Our placeholder, still in sync, under a name we do not know: moved or renamed (later stage).
    if (!prev && info.placeholder && info.inSync) return null;
    if ((await this.call('busy', {path})).busy) {
      this.touched(path); // still being written
      return null;
    }
    const before = await stat(path);
    return {path, rel, prev: prev && !prev.isDir ? prev : undefined, before: {size: before.size, mtimeMs: before.mtimeMs}};
  }

  /**
   * Queues an upload right away. Whether it is a new version of the Drive file or, after a change
   * on Drive, a copy under a conflict name is decided when it starts, alongside other uploads
   * rather than one by one here. Its result is recorded in the queue.
   */
  private startUpload(mount: Mount, plan: UploadPlan, parentId: string | Promise<string>, group?: TransferGroup): void {
    const name = basename(plan.path);
    let sentAs = name;
    let conflict = false;
    const key = folderKey(plan.path);
    const upload = this.track(
      this.options
        .transfers!.uploadFile({
          path: plan.path,
          parentId,
          name,
          size: plan.before.size,
          group,
          target: async parent => {
            sentAs = name;
            conflict = false;
            if (plan.prev) {
              const remote = await this.drive.live(plan.prev.id);
              if (!remote) return {name}; // deleted on Drive: our copy comes back as a new file
              if (versionOf(remote) === plan.prev.version) return {name, fileId: plan.prev.id};
            } else if (!(await this.drive.findChild(parent, name, false))) {
              return {name};
            }
            // Someone changed it, or added a file with this name, on Drive meanwhile: keep both.
            conflict = true;
            sentAs = this.conflictName(name);
            return {name: sentAs};
          },
        })
        .then(id => this.serial(() => this.recordUpload(mount, plan.path, id, plan.before, sentAs, conflict)))
        .catch(err => this.log(`Wysyłanie ${plan.path}: ${(err as Error).message}`))
        .finally(() => this.uploads.delete(key)),
    );
    this.uploads.set(key, upload);
  }

  private localTimer: ReturnType<typeof setTimeout> | null = null;

  /** Tells the app (at most twice a second) that files' local state changed. */
  private localChanged(): void {
    if (!this.options.onLocalChange || this.localTimer) return;
    this.localTimer = setTimeout(() => {
      this.localTimer = null;
      this.options.onLocalChange?.();
    }, 500);
    this.localTimer.unref?.();
  }

  /**
   * Which files of a mapped project take space on this computer (downloaded, or kept here always),
   * by Drive id, with totals per folder and for the project. Nothing is downloaded to find out.
   */
  async localUse(projectId: string): Promise<LocalUse> {
    const use: LocalUse = {files: {}, folders: {}, bytes: 0, count: 0};
    const mount = this.store.load().find(m => m.id === projectId);
    if (!mount || !this.connected) return use;
    const state = await this.loadState(projectId);
    const files = Object.entries(state).filter(([, e]) => !e.isDir);
    const folderIds = new Map(Object.entries(state).filter(([, e]) => e.isDir).map(([rel, e]) => [rel, e.id]));
    for (let i = 0; i < files.length; i += 2000) {
      const batch = files.slice(i, i + 2000);
      const res = await this.call('states', {paths: batch.map(([rel]) => join(mount.path, rel))});
      if (!res.ok) return use;
      (res.states as string[]).forEach((st, j) => {
        if (st !== 'local' && st !== 'pinned') return;
        const [rel, entry] = batch[j]!;
        const bytes = entry.size ?? 0;
        use.files[entry.id] = {state: st, bytes};
        use.bytes += bytes;
        use.count++;
        for (let up = dirname(rel); up !== '.'; up = dirname(up)) {
          const id = folderIds.get(up);
          if (!id) continue;
          const f = (use.folders[id] ??= {bytes: 0, count: 0});
          f.bytes += bytes;
          f.count++;
        }
      });
    }
    return use;
  }

  /** Notes a finished upload in the project's state and marks the file in sync. */
  private async recordUpload(
    mount: Mount,
    path: string,
    id: string,
    before: {size: number; mtimeMs: number},
    sentAs: string,
    conflict: boolean,
  ): Promise<void> {
    if (!this.store.load().some(m => m.id === mount.id)) return; // unmapped meanwhile
    const name = basename(path);
    let finalPath = path;
    // Our copy of a conflict takes its new name here too, unless it was renamed or deleted meanwhile.
    if (conflict && existsSync(path)) {
      finalPath = join(dirname(path), sentAs);
      this.ownRenames.add(folderKey(path));
      try {
        await rename(path, finalPath);
      } finally {
        this.ownRenames.delete(folderKey(path));
      }
    }
    const finalRel = relative(mount.path, finalPath);
    const remote = await this.drive.live(id);
    const state = await this.loadState(mount.id); // fresh: other work ran during the upload
    state[finalRel] = {id, isDir: false, version: remote ? versionOf(remote) : '', size: before.size, mtime: before.mtimeMs};
    await this.saveState(mount.id, state);
    this.localChanged();
    if (existsSync(finalPath)) {
      const after = await stat(finalPath);
      if (after.size === before.size && after.mtimeMs === before.mtimeMs) await this.must('mark', {path: finalPath, id});
      else this.touched(finalPath); // saved again during the upload
    } else if (!this.isRenaming(finalPath)) {
      this.queueDeletion(finalPath); // deleted during the upload: Drive follows
    }
    this.log(`Wysłano ${finalRel}${conflict ? ' (konflikt: obie wersje zostały)' : ''}`);
    if (conflict) {
      this.options.notify?.(
        `Konflikt: ${name}`,
        `Ktoś zmienił ten plik na Dysku, zanim Twoja wersja została wysłana. Zostały obie: Twoja jako ${sentAs}.`,
      );
      // The Drive version takes the original name again (after Drive renamed ours, if it moved).
      if (!this.isRenaming(path)) await this.syncMount(mount);
    }
  }

  /** Windows is renaming or moving one of our items; repeat it on Drive once it is done. */
  private onRename(e: RenameEvent): void {
    const volume = /^[a-z]:/i.exec(this.root)?.[0] ?? '';
    const from = volume + e.from;
    const to = volume + e.to;
    if (this.ownRenames.has(folderKey(from))) return;
    const keys = [folderKey(from), folderKey(to)];
    for (const k of keys) this.renaming.set(k, (this.renaming.get(k) ?? 0) + 1);
    // Uploads of what moved finish first (under the old name), then Drive renames them too.
    this.renameChain = this.track(
      this.renameChain
        .then(() => Promise.allSettled(this.uploadsUnder(from)))
        .then(() => this.serial(() => this.moved(from, to, e.targetInScope)))
        .catch(err => this.log(`Przenoszenie ${from}: ${(err as Error).message}`))
        .finally(() => {
          for (const k of keys) {
            const n = (this.renaming.get(k) ?? 1) - 1;
            if (n > 0) this.renaming.set(k, n);
            else this.renaming.delete(k);
          }
        }),
    );
  }

  /** Whether `path` or a folder above it is being renamed or moved. */
  private isRenaming(path: string): boolean {
    const key = folderKey(path);
    for (const k of this.renaming.keys()) if (key === k || key.startsWith(`${k}\\`)) return true;
    return false;
  }

  private uploadsUnder(path: string): Promise<void>[] {
    const key = folderKey(path);
    return [...this.uploads].filter(([k]) => k === key || k.startsWith(`${key}\\`)).map(([, p]) => p);
  }

  private async moved(from: string, to: string, targetInScope: boolean): Promise<void> {
    const sameItem = folderKey(from) === folderKey(to); // only the letter case changed
    if (existsSync(from) && !sameItem) return; // the rename did not happen
    // (`to` may be gone already: renamed again, which another event reports.)

    // The project folder itself: only its local name changes.
    const project = this.store.load().find(m => folderKey(m.path) === folderKey(from));
    if (project) {
      if (targetInScope && folderKey(dirname(to)) === folderKey(this.root)) {
        this.store.save(this.store.load().map(m => (m.id === project.id ? {...m, path: to} : m)));
      } else await this.forget(project); // moved away (e.g. to the Recycle Bin): unmap only
      return;
    }

    const fromMount = this.mountOf(from);
    if (!fromMount) return;
    const fromRel = relative(fromMount.path, from);
    const state = await this.loadState(fromMount.id);
    const entry = state[fromRel];
    if (!entry || !this.editable.get(fromMount.id)) return; // not on Drive yet, or a viewer
    const toMount = targetInScope ? this.mountOf(to) : null;
    const toRel = toMount ? relative(toMount.path, to) : '';
    // Save by rename (Blender's .blend1, Office's temp files): a new file takes the old name next.
    if (toMount && isIgnored(toRel)) return;

    const moving = Object.keys(state).filter(r => r === fromRel || r.startsWith(`${fromRel}\\`));
    if (!toMount || !this.editable.get(toMount.id)) {
      if (toMount) {
        this.log(`${to}: w tym projekcie masz tylko podgląd, więc Dysk zostaje bez zmian.`);
        return;
      }
      // Out of the projects: Windows has made the copy at `to` complete; take it off Drive.
      await this.drive.trash([entry.id]);
      for (const r of moving) delete state[r];
      await this.saveState(fromMount.id, state);
      this.log(`${fromRel} przeniesiono poza projekt: na Dysku trafił do kosza.`);
      return;
    }

    const toState = toMount.id === fromMount.id ? state : await this.loadState(toMount.id);
    const fromParent = await this.folderFor(fromMount, state, dirname(fromRel));
    const toParent = await this.folderFor(toMount, toState, dirname(toRel));
    const name = basename(to);
    await this.drive.move(entry.id, {name: name !== basename(from) ? name : undefined, from: fromParent, to: toParent});
    for (const r of moving) {
      const value = state[r];
      delete state[r];
      toState[toRel + r.slice(fromRel.length)] = value;
    }
    await this.saveState(fromMount.id, state);
    if (toState !== state) await this.saveState(toMount.id, toState);
    // Windows marks a renamed placeholder as not in sync; it is again now.
    if (existsSync(to)) await this.call('mark', {path: to, id: entry.id});
    this.log(`Przeniesiono na Dysku: ${fromRel} → ${toMount.id === fromMount.id ? '' : `${toMount.name}: `}${toRel}`);
  }

  /** Something was deleted locally; act once deletions have stopped for a moment. */
  private queueDeletion(path: string): void {
    if (isIgnored(path) || (this.ownDeletes.get(folderKey(path)) ?? 0) > Date.now()) return;
    this.deletions.add(path);
    if (this.deletionTimer) clearTimeout(this.deletionTimer);
    this.deletionTimer = setTimeout(() => {
      this.deletionTimer = null;
      // Uploads finish first: a file deleted while it was being sent is then on Drive to trash.
      void this.track(
        Promise.allSettled([...this.uploads.values()])
          .then(() => this.serial(() => this.applyDeletions()))
          .catch(err => this.log(`Usuwanie: ${(err as Error).message}`)),
      );
    }, this.options.quietMs ?? QUIET_MS);
    this.deletionTimer.unref?.();
  }

  private async applyDeletions(): Promise<void> {
    const paths = [...this.deletions];
    this.deletions.clear();
    const byMount = new Map<string, string[]>();
    for (const path of paths) {
      const mount = this.mountOf(path);
      if (mount) byMount.set(mount.id, [...(byMount.get(mount.id) ?? []), path]);
    }
    for (const [id, list] of byMount) {
      const mount = this.store.load().find(m => m.id === id)!;
      if (!existsSync(mount.path)) {
        await this.forget(mount); // the whole project folder went: unmap, never trash the project
        continue;
      }
      if (!this.editable.get(id)) continue; // viewers: sync brings the files back
      const state = await this.loadState(id);
      // The top-most deleted item of each deleted tree; a still existing path was saved anew.
      const tops = new Set<string>();
      for (const path of list) {
        let rel = relative(mount.path, path);
        if (existsSync(path) || !state[rel]) continue;
        for (let up = dirname(rel); up !== '.' && state[up] && !existsSync(join(mount.path, up)); up = dirname(up)) rel = up;
        tops.add(rel);
      }
      for (const rel of tops) {
        const entry = state[rel];
        if (!entry) continue;
        const subtree = Object.keys(state).filter(r => r === rel || r.startsWith(`${rel}\\`));
        if (!entry.isDir) {
          const remote = await this.drive.live(entry.id);
          if (remote && versionOf(remote) !== entry.version) {
            // Changed on Drive by someone after we last synced: keep it; sync brings it back.
            for (const r of subtree) delete state[r];
            this.options.notify?.(`Nie usunięto: ${basename(rel)}`, 'Ktoś zmienił ten plik na Dysku, zanim go usunąłeś, więc wraca do folderu w nowej wersji.');
            continue;
          }
        }
        await this.drive.trash([entry.id]);
        for (const r of subtree) delete state[r];
        this.log(`${rel}: usunięto, na Dysku w koszu`);
      }
      await this.saveState(id, state);
      if (tops.size) await this.syncMount(mount); // brings back what was kept
    }
  }

  /** Drops a project whose local folder is gone; Drive keeps it. */
  private async forget(mount: Mount): Promise<void> {
    this.store.save(this.store.load().filter(m => m.id !== mount.id));
    await rm(this.statePath(mount.id), {force: true});
    this.status.delete(mount.id);
    this.options.notify?.(`Odłączono ${mount.name}`, 'Folder projektu usunięto z Eksploratora, więc projekt został odłączony. Na Dysku nic się nie zmieniło.');
    if (!this.hasMounts()) await this.shutdown();
  }

  /** Drive id of a project folder (rel '.' is the project), creating it on Drive if new. */
  private async folderFor(mount: Mount, state: State, rel: string): Promise<string> {
    if (rel === '.' || rel === '') return mount.id;
    const known = state[rel];
    if (known?.isDir) return known.id;
    const parentId = await this.folderFor(mount, state, dirname(rel));
    const name = basename(rel);
    const folder = (await this.drive.findChild(parentId, name, true)) ?? (await this.drive.createFolder(parentId, name));
    state[rel] = {id: folder.id, isDir: true, version: ''};
    await this.must('mark', {path: join(mount.path, rel), id: folder.id});
    return folder.id;
  }

  /**
   * A placeholder AssetVault made for Drive file `id` that nothing changed since: one a mapping
   * cut short (the app closed meanwhile) left without a record. Null for anything else.
   */
  private async ownPlaceholder(path: string, id: string): Promise<{size: number; mtimeMs: number} | null> {
    const info = await this.call('info', {path});
    if (!info.ok || !info.exists || info.dir || !info.placeholder || !info.inSync || info.id !== id) return null;
    return stat(path).catch(() => null);
  }

  /**
   * Removes placeholders of ours that no record knows any more (left by a mapping cut short, for
   * files since gone from Drive). Plain files, and anything changed here, stay. Returns how many went.
   */
  private async sweep(mount: Mount, state: State): Promise<number> {
    const stale: {rel: string; isDir: boolean}[] = [];
    const walk = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, {withFileTypes: true});
      } catch {
        return;
      }
      for (const entry of entries) {
        const path = join(dir, entry.name);
        const rel = relative(mount.path, path);
        if (entry.isDirectory()) {
          await walk(path);
          if (!state[rel] && (await this.call('info', {path})).placeholder) stale.push({rel, isDir: true}); // goes only when empty
        } else if (!state[rel]) {
          const info = await this.call('info', {path});
          if (info.ok && info.placeholder && info.inSync) stale.push({rel, isDir: false});
        }
      }
    };
    await walk(mount.path);
    const failed = await this.removeEntries(mount.path, stale);
    return stale.filter(x => !x.isDir && !failed.has(x.rel)).length;
  }

  private conflictName(name: string): string {
    const who = safeSegment(this.options.account().split('@')[0] || 'ja');
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, '0');
    const when = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}`;
    const ext = extname(name);
    return `${name.slice(0, name.length - ext.length)} (konflikt ${who} ${when})${ext}`;
  }

  /**
   * Walks the local project: files changed since they matched Drive, and items Drive does not
   * know, are queued for upload. Also brings read-only attributes in line with the user's role.
   */
  private async scanLocal(mount: Mount, state: State): Promise<void> {
    const editable = this.editable.get(mount.id) ?? false;
    const walk = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, {withFileTypes: true});
      } catch {
        return;
      }
      for (const entry of entries) {
        const path = join(dir, entry.name);
        const rel = relative(mount.path, path);
        if (isIgnored(rel)) continue;
        const known = state[rel];
        if (entry.isDirectory()) {
          if (!known) this.touched(path);
          else await walk(path);
          continue;
        }
        if (!known) {
          this.touched(path);
          continue;
        }
        const st = await stat(path).catch(() => null);
        if (!st) continue;
        if (this.changedOnDisk(st, known)) {
          this.touched(path);
          continue;
        }
        const writable = (st.mode & 0o200) !== 0;
        if (writable !== editable) {
          await chmod(path, editable ? 0o666 : 0o444).catch(() => {});
          await this.call('mark', {path, id: known.id});
        }
      }
    };
    if (this.options.transfers) await walk(mount.path);
  }

  // ---- Public operations (serialized) -----------------------------------------------------

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => {});
    return run;
  }

  /** Connects to Windows and brings every mapped project up to date; call at app start. */
  async resume(): Promise<void> {
    if (!CloudMount.isSupported() || !this.hasMounts()) return;
    this.startPolling();
    await this.syncAll();
  }

  /** Maps a project into Explorer (or returns the existing mapping) and syncs it. */
  async mount(folder: DriveItem): Promise<{mount: Mount; result: SyncResult}> {
    if (!CloudMount.isSupported()) throw other('Mapowanie w Eksploratorze działa tylko w Windows.');
    if (!folder.isFolder) throw other('Zmapować można tylko folder.');
    const id = folder.targetId;
    let mount = this.store.load().find(m => m.id === id);
    if (!mount) {
      // Not over another project, nor over what an earlier unmapping left behind.
      const leftovers = existsSync(this.root) ? readdirSync(this.root) : [];
      const taken = new Set([...this.store.load().map(m => basename(m.path)), ...leftovers].map(n => n.toLowerCase()));
      const base = safeSegment(folder.name);
      // A folder this project left behind (a mapping cut short, or one that lost its record) is
      // taken back: its placeholders say which project they belong to.
      const mine = await this.leftoverOf(id, leftovers);
      let name = mine ?? base;
      if (!mine) for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} (${n})`;
      mount = {id, name: folder.name, path: join(this.root, name)};
      this.store.save([...this.store.load(), mount]);
    }
    this.startPolling();
    if (this.changeToken === null) this.changeToken = await this.drive.changesStart().catch(() => null);
    const result = await this.sync(mount.id);
    return {mount, result};
  }

  /** The name of a folder in the AssetVault folder that is this project's own placeholder. */
  private async leftoverOf(id: string, names: string[]): Promise<string | null> {
    const mapped = new Set(this.store.load().map(m => basename(m.path).toLowerCase()));
    for (const name of names) {
      if (mapped.has(name.toLowerCase())) continue;
      const info = await this.call('info', {path: join(this.root, name)});
      if (info.ok && info.dir && info.placeholder && info.id === id) return name;
    }
    return null;
  }

  /**
   * Maps a project again after something went wrong (the app closed while mapping, files out of
   * step): reconnects to Windows, takes back the placeholders it made, removes the ones nothing
   * needs any more, and creates what is missing. Files changed here are never removed; they go to
   * Drive as usual.
   */
  async repair(id: string): Promise<SyncResult & {swept: number}> {
    await this.settle();
    const mounted = this.store.load().find(m => m.id === id);
    if (!mounted) {
      const {result} = await this.mount(await this.drive.item(id));
      return {...result, swept: 0};
    }
    const result = await this.sync(id);
    const swept = await this.serial(async () => {
      const mount = this.store.load().find(m => m.id === id);
      if (!mount) return 0;
      const n = await this.sweep(mount, await this.loadState(mount.id));
      if (n) this.localChanged();
      return n;
    });
    return {...result, swept};
  }

  sync(id: string): Promise<SyncResult> {
    return this.serial(async () => {
      const mount = this.store.load().find(m => m.id === id);
      if (!mount) throw other('Ten projekt nie jest zmapowany.');
      const status = {isSyncing: true, lastSync: this.status.get(id)?.lastSync ?? null, error: null as string | null};
      this.status.set(id, status);
      try {
        await this.connect();
        const result = await this.syncMount(mount);
        status.lastSync = Date.now();
        status.error = null;
        return result;
      } catch (err) {
        status.error = (err as Error).message;
        throw err;
      } finally {
        status.isSyncing = false;
      }
    });
  }

  async syncAll(): Promise<void> {
    if (this.changeToken === null) this.changeToken = await this.drive.changesStart().catch(() => null);
    for (const m of this.store.load()) {
      await this.sync(m.id).catch(err => this.log(`Synchronizacja ${m.name}: ${(err as Error).message}`));
    }
  }

  /**
   * Removes a project from Explorer. Only items we created are deleted; anything else saved into
   * the folder stays. Returns how many local items were left behind.
   */
  async unmount(id: string): Promise<{left: number}> {
    await this.settle(); // send what was just saved first
    return this.serial(async () => {
      const mount = this.store.load().find(m => m.id === id);
      if (!mount) return {left: 0};
      const left = await this.clear(mount);
      this.store.save(this.store.load().filter(m => m.id !== id));
      this.status.delete(id);
      if (!this.hasMounts()) await this.shutdown();
      return {left};
    });
  }

  /**
   * Deletes a project's local items that match Drive; returns how many stayed. Files with changes
   * that did not reach Drive are kept.
   */
  private async clear(mount: Mount): Promise<number> {
    const state = await this.loadState(mount.id);
    const items: {rel: string; isDir: boolean}[] = [];
    let kept = 0;
    for (const [rel, entry] of Object.entries(state)) {
      const path = join(mount.path, rel);
      if (!entry.isDir && this.connected && existsSync(path) && (await this.isDirty(path, entry))) kept++;
      else items.push({rel, isDir: entry.isDir});
    }
    const failed = await this.removeEntries(mount.path, items);
    this.ownDeletes.set(folderKey(mount.path), Date.now() + OWN_DELETE_MS);
    const folderGone = await rmdir(mount.path).then(
      () => true,
      (err: NodeJS.ErrnoException) => err.code === 'ENOENT',
    );
    await rm(this.statePath(mount.id), {force: true});
    return kept + failed.size + (folderGone ? 0 : 1);
  }

  /**
   * Moves the AssetVault folder into `parent` (as parent\AssetVault, or `parent` itself when it is
   * an empty folder named AssetVault). Mapped projects are recreated there as placeholders, so
   * files download again when opened. Items that did not come from Drive stay in the old place.
   */
  async relocate(parent: string): Promise<{root: string; oldRoot: string; left: number}> {
    await this.settle(); // uploads under way finish first
    return this.serial(async () => {
      if (!CloudMount.isSupported()) throw other('Mapowanie w Eksploratorze działa tylko w Windows.');
      if (!isAbsolute(parent) || parent.startsWith('\\\\')) throw other('Wybierz folder na dysku tego komputera.');
      const isEmptyVault = basename(parent).toLowerCase() === 'assetvault' && existsSync(parent) && readdirSync(parent).length === 0;
      const next = resolve(isEmptyVault ? parent : join(parent, 'AssetVault'));
      const old = this.rootPath;
      if (folderKey(next) === folderKey(old)) return {root: old, oldRoot: old, left: 0};
      if (isWithin(next, old) || isWithin(old, next)) throw other('Nowe miejsce nie może leżeć w obecnym folderze AssetVault ani go zawierać.');
      if (existsSync(next) && readdirSync(next).length > 0) throw other(`Folder ${next} już istnieje i nie jest pusty.`);

      // Windows does not allow one synced folder inside another (OneDrive, Google Drive, …).
      const roots = (await this.must('roots')).roots as {id: string; path: string}[];
      const clash = roots.find(r => r.path && !r.id.startsWith('AssetVault!') && (isWithin(next, r.path) || isWithin(r.path, next)));
      if (clash) throw other(`${next} leży w folderze synchronizowanym przez inny program (${clash.path}). Wybierz inne miejsce.`);
      const fs = await this.must('volume', {path: existsSync(parent) ? parent : dirname(parent)});
      if (fs.fs !== 'NTFS') throw other(`Pliki w chmurze działają tylko na dyskach NTFS, a ten ma ${fs.fs}.`);

      const mounts = this.store.load();
      // Unsent local changes would be lost with the old folder.
      for (const m of mounts) {
        const state = await this.loadState(m.id);
        for (const [rel, entry] of Object.entries(state)) {
          const path = join(m.path, rel);
          if (!entry.isDir && existsSync(path) && (await this.isDirty(path, entry))) {
            throw other(`${path} ma zmiany, które jeszcze nie trafiły na Dysk. Poczekaj na wysłanie i spróbuj ponownie.`);
          }
        }
      }
      this.stopWatching();
      let left = 0;
      for (const m of mounts) left += await this.clear(m);
      if (this.child) {
        await this.call('unregister', {root: old, account: this.options.account()});
        this.connected = false;
      }
      await rmdir(old).catch(() => {});

      this.rootPath = next;
      this.options.saveRoot?.(next);
      const moved = mounts.map(m => ({...m, path: join(next, basename(m.path))}));
      this.store.save(moved);
      if (moved.length) {
        await this.connect();
        for (const m of moved) {
          await this.syncMount(m).catch(err => {
            this.status.set(m.id, {isSyncing: false, lastSync: null, error: (err as Error).message});
            this.log(`Synchronizacja ${m.name}: ${(err as Error).message}`);
          });
        }
      }
      return {root: next, oldRoot: old, left};
    });
  }

  /** Removes every mapping, e.g. on sign-out. */
  async unmountAll(): Promise<void> {
    for (const m of this.store.load()) await this.unmount(m.id).catch(err => this.log(`Odłączanie ${m.name}: ${(err as Error).message}`));
  }

  /** With nothing mapped: stops polling and removes the AssetVault entry from Explorer. */
  private async shutdown(): Promise<void> {
    this.stopWatching();
    if (this.deletionTimer) clearTimeout(this.deletionTimer);
    this.deletionTimer = null;
    this.deletions.clear();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.changeToken = null;
    if (this.child) {
      await this.call('unregister', {root: this.root, account: this.options.account()});
      this.connected = false;
    }
    await rmdir(this.root).catch(() => {});
  }

  stop(): void {
    this.stopWatching();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.child) this.child.stdin.write(`${JSON.stringify({cmd: 'quit'})}\n`);
  }

  private startPolling(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.poll(), POLL_MS);
    this.timer.unref?.();
  }

  /** Syncs everything when Drive's change log has moved; cheap when nothing happened. */
  async poll(): Promise<void> {
    if (this.polling || !this.hasMounts()) return;
    this.polling = true;
    try {
      if (this.changeToken === null) {
        await this.syncAll();
        return;
      }
      const {changed, token} = await this.drive.changesSince(this.changeToken);
      this.changeToken = token;
      if (changed) await this.syncAll();
    } catch (err) {
      this.log(`Sprawdzanie zmian na Dysku: ${(err as Error).message}`);
    } finally {
      this.polling = false;
    }
  }

  // ---- Sync ------------------------------------------------------------------------------

  private statePath(id: string): string {
    return join(this.options.stateDir, `${safeSegment(id)}.json`);
  }

  private async loadState(id: string): Promise<State> {
    try {
      return JSON.parse(await readFile(this.statePath(id), 'utf8')) as State;
    } catch {
      return {};
    }
  }

  private async saveState(id: string, state: State): Promise<void> {
    await mkdir(this.options.stateDir, {recursive: true});
    await writeFile(this.statePath(id), JSON.stringify(state));
  }

  /** The project as it is on Drive, parents before children, with Windows-safe unique names. */
  private async tree(folderId: string): Promise<{entries: Entry[]; skipped: number}> {
    const entries: Entry[] = [];
    let skipped = 0;
    const queue: {id: string; rel: string}[] = [{id: folderId, rel: ''}];
    while (queue.length) {
      const {id, rel} = queue.shift()!;
      const taken = new Set<string>();
      const children = (await this.drive.listChildren(id)).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      for (const item of children) {
        // Google Docs have no file contents; shortcuts to folders would need their own tree.
        if ((!item.isFolder && isGoogleApp(item.mimeType)) || (item.isShortcut && item.isFolder)) {
          skipped++;
          continue;
        }
        // Drive allows two files with one name and characters Windows does not.
        const base = safeSegment(item.name);
        let name = base;
        for (let n = 2; taken.has(name.toLowerCase()); n++) {
          const dot = base.lastIndexOf('.');
          name = dot > 0 && !item.isFolder ? `${base.slice(0, dot)} (${n})${base.slice(dot)}` : `${base} (${n})`;
        }
        taken.add(name.toLowerCase());
        const entry: Entry = {
          rel: rel ? `${rel}\\${name}` : name,
          name,
          id: item.targetId,
          isDir: item.isFolder,
          size: item.size ?? 0,
          mtime: item.modifiedTime ? Date.parse(item.modifiedTime) : Date.now(),
          version: item.isFolder ? '' : (item.md5 ?? `${item.size ?? 0}:${item.modifiedTime ?? ''}`),
        };
        entries.push(entry);
        if (entries.length > MAX_ENTRIES) throw other(`Projekt ma ponad ${MAX_ENTRIES} elementów; nie mapuję go.`);
        if (item.isFolder) queue.push({id: item.targetId, rel: entry.rel});
      }
    }
    return {entries, skipped};
  }

  /** Deletes local items we created, deepest first. Returns the rels that could not go. */
  private async removeEntries(base: string, items: {rel: string; isDir: boolean}[]): Promise<Set<string>> {
    const failed = new Set<string>();
    const now = Date.now();
    for (const [key, until] of this.ownDeletes) if (until < now) this.ownDeletes.delete(key);
    for (const {rel, isDir} of [...items].sort((a, b) => depth(b.rel) - depth(a.rel))) {
      const path = join(base, rel);
      this.ownDeletes.set(folderKey(path), now + OWN_DELETE_MS);
      try {
        if (isDir) await rmdir(path);
        else {
          await chmod(path, 0o666).catch(() => {});
          await unlink(path);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') failed.add(rel);
      }
    }
    return failed;
  }

  private async syncMount(mount: Mount): Promise<SyncResult> {
    const project = await this.drive.item(mount.id);
    const editable = project.canEdit && !!this.options.transfers;
    this.editable.set(mount.id, editable);
    const {entries, skipped} = await this.tree(mount.id);
    const desired = new Map(entries.map(e => [e.rel, e]));
    const prev = await this.loadState(mount.id);
    const next: State = {};

    // The project folder itself. Gone after we filled it: the user deleted it, so unmap.
    if (!existsSync(mount.path) && Object.keys(prev).length > 0) {
      await this.forget(mount);
      return {folders: 0, files: 0, added: 0, removed: 0, skipped, pending: 0};
    }
    if (!existsSync(mount.path)) {
      const name = basename(mount.path);
      const made = await this.create(dirname(mount.path), [{rel: name, name, id: mount.id, isDir: true, size: 0, mtime: Date.now(), version: ''}]);
      if (!made.has(name)) throw other(`Nie udało się utworzyć folderu ${mount.path}.`);
    }

    // Gone from Drive, or a file whose contents changed: remove, then create anew below.
    // Folders are matched by name only; their Drive id is not used locally.
    const stale = Object.entries(prev)
      .filter(([rel, p]) => {
        const want = desired.get(rel);
        if (!want || want.isDir !== p.isDir) return true;
        return !p.isDir && (want.id !== p.id || want.version !== p.version);
      })
      .map(([rel, p]) => ({rel, isDir: p.isDir}));
    // Never remove a file with local changes that have not reached Drive; push sorts it out.
    const dirty = new Set<string>();
    for (const {rel, isDir} of stale) {
      const path = join(mount.path, rel);
      if (!isDir && existsSync(path) && (await this.isDirty(path, prev[rel]))) {
        dirty.add(rel);
        this.touched(path);
      }
    }
    const failed = await this.removeEntries(
      mount.path,
      stale.filter(s => !dirty.has(s.rel)),
    );
    for (const rel of dirty) failed.add(rel);
    for (const rel of failed) next[rel] = prev[rel]; // still ours; retried next time
    const removed = stale.length - failed.size;
    const replaced = new Set(stale.map(x => x.rel)); // removed by us just now: recreate, not trash

    const blocked = (rel: string) => {
      for (const f of failed) if (rel === f || rel.startsWith(`${f}\\`)) return true;
      return false;
    };

    // Create what is missing, folder by folder, parents first.
    let added = 0;
    let pending = failed.size;
    const groups = new Map<string, Entry[]>();
    for (const e of entries) {
      if (blocked(e.rel) || this.isRenaming(join(mount.path, e.rel))) {
        if (!failed.has(e.rel)) pending++;
        continue;
      }
      if (existsSync(join(mount.path, e.rel))) {
        // A file we did not create (someone saved it here) is never adopted, so never deleted.
        const own = !e.isDir && !prev[e.rel] ? await this.ownPlaceholder(join(mount.path, e.rel), e.id) : null;
        if (own && own.size !== e.size) {
          // Ours, from a mapping cut short, but the file changed on Drive since: make it anew.
          if ((await this.removeEntries(mount.path, [{rel: e.rel, isDir: false}])).size === 0) {
            const parent = e.rel.includes('\\') ? e.rel.slice(0, e.rel.lastIndexOf('\\')) : '';
            groups.set(parent, [...(groups.get(parent) ?? []), e]);
          } else pending++;
          continue;
        }
        if (e.isDir || prev[e.rel]?.id === e.id || own) {
          const p = prev[e.rel];
          next[e.rel] = e.isDir
            ? {id: e.id, isDir: true, version: ''}
            : {id: e.id, isDir: false, version: e.version, size: own?.size ?? p?.size ?? e.size, mtime: own?.mtimeMs ?? p?.mtime ?? e.mtime};
        } else {
          // Someone saved a file here under a name Drive also has now: push keeps both.
          pending++;
          this.touched(join(mount.path, e.rel));
        }
        continue;
      }
      if (prev[e.rel] && editable && !replaced.has(e.rel)) {
        // Ours before and missing now: deleted here. Drive follows (or it comes back if kept).
        next[e.rel] = prev[e.rel];
        this.queueDeletion(join(mount.path, e.rel));
        continue;
      }
      const parent = e.rel.includes('\\') ? e.rel.slice(0, e.rel.lastIndexOf('\\')) : '';
      groups.set(parent, [...(groups.get(parent) ?? []), e]);
    }
    for (const [parent, group] of [...groups].sort((a, b) => depth(a[0]) - depth(b[0]))) {
      const made = await this.create(join(mount.path, parent), group, editable);
      for (const e of group) {
        if (made.has(e.name)) {
          next[e.rel] = e.isDir ? {id: e.id, isDir: true, version: ''} : {id: e.id, isDir: false, version: e.version, size: e.size, mtime: e.mtime};
          added++;
        } else pending++;
      }
    }

    await this.saveState(mount.id, next);
    this.localChanged();
    await this.scanLocal(mount, next);
    const files = entries.filter(e => !e.isDir).length;
    return {folders: entries.length - files, files, added, removed, skipped, pending};
  }

  /** Creates placeholders in a local folder; returns the names that now exist. */
  private async create(dir: string, items: Entry[], readonlyOff = false): Promise<Set<string>> {
    const made = new Set<string>();
    for (let i = 0; i < items.length; i += 500) {
      const batch = items.slice(i, i + 500);
      const r = await this.call('create', {
        dir,
        items: batch.map(e => ({name: e.name, id: e.id, dir: e.isDir, size: e.size, mtime: e.mtime, readonly: !readonlyOff})),
      });
      if (!r.ok) {
        this.log(`Nie utworzono zaślepek w ${dir}: ${r.error}`);
        continue;
      }
      const errors = new Set((r.errors as {name: string; code: string}[]).map(e => e.name));
      if (errors.size) this.log(`Nie utworzono w ${dir}: ${[...errors].join(', ')}`);
      for (const e of batch) if (!errors.has(e.name)) made.add(e.name);
    }
    return made;
  }
}
