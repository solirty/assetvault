interface Bridge {
  invoke(command: string, args?: Record<string, unknown>): Promise<{ok: true; data: unknown} | {ok: false; error: AppError}>;
  onTransfer(callback: (event: TransferEvent) => void): () => void;
  onCloudLocal(callback: () => void): () => void;
  onUpdate(callback: (status: UpdateStatus) => void): () => void;
  pathForFile(file: File): string;
  startDrag(urls: string[]): void;
}

/** Automatic updates (electron/updates.ts). */
export interface UpdateStatus {
  current: string;
  state: 'off' | 'idle' | 'checking' | 'downloading' | 'ready' | 'error';
  version: string | null;
  percent: number | null;
  error: string | null;
  /** Epoch ms of the last check that found nothing newer. */
  checkedAt: number | null;
}

/** What the settings window shows (besides the snapshot and the update status). */
export interface AppSettings {
  version: string;
  releasesUrl: string;
  /** Starting with the system works only in the installed app. */
  canOpenAtLogin: boolean;
  openAtLogin: boolean;
  /** Downloaded previews (models, textures, sounds). */
  cache: {files: number; bytes: number};
  /** Settings and session folder. */
  dataDir: string;
}

declare global {
  interface Window {
    assetvault: Bridge;
  }
}

/** Calls the backend in the Electron main process; rejects with an AppError. */
async function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const result = await window.assetvault.invoke(command, args);
  if (!result.ok) throw result.error;
  return result.data as T;
}

export interface Snapshot {
  configured: boolean;
  clientId: string;
  signedIn: boolean;
  email: string | null;
}

export interface Place {
  kind: 'my' | 'shared' | 'drive' | 'project';
  /** Folder id of its top level: "root", "shared" or the shared drive's id. */
  id: string;
  name: string;
}

export interface DriveItem {
  /** The item itself (for a shortcut: the shortcut). */
  id: string;
  /** What it points to; open and download this. */
  targetId: string;
  name: string;
  mimeType: string;
  /** null for folders, Google Docs and shortcuts. */
  size: number | null;
  modifiedTime: string | null;
  webViewLink: string | null;
  isFolder: boolean;
  isShortcut: boolean;
  md5: string | null;
  hasThumbnail: boolean;
  canEdit: boolean;
  canShare: boolean;
  isProject: boolean;
}

export type Role = 'writer' | 'reader';

/** A project shown in File Explorer like OneDrive files (Windows). */
export interface CloudMountInfo {
  id: string;
  name: string;
  path: string;
  isSyncing: boolean;
  lastSync: number | null;
  error: string | null;
}

/** What a mapped project keeps on this computer (files by Drive id, folder totals). */
export interface CloudLocalUse {
  files: Record<string, {state: 'local' | 'pinned'; bytes: number}>;
  folders: Record<string, {bytes: number; count: number}>;
  bytes: number;
  count: number;
}

export interface CloudStatus {
  isSupported: boolean;
  root: string;
  mounts: CloudMountInfo[];
}

export interface CloudSyncResult {
  folders: number;
  files: number;
  added: number;
  removed: number;
  skipped: number;
  pending: number;
}

export interface Member {
  id: string;
  email: string | null;
  name: string | null;
  role: 'owner' | 'writer' | 'commenter' | 'reader';
  type: string;
}

export interface Listing {
  items: DriveItem[];
  truncated: boolean;
}

export interface Quota {
  usage: number;
  limit: number | null;
}

export type TransferState = 'queued' | 'running' | 'done' | 'error' | 'cancelled';

export interface TransferEvent {
  id: number;
  kind: 'upload' | 'download';
  /** Uploads: the Drive folder the user uploaded into. */
  folderId: string | null;
  /** Relative path of the file. */
  name: string;
  bytes: number;
  /** 0 when unknown (exported Google Docs). */
  total: number;
  state: TransferState;
  error: string | null;
  /** Started in the app's window, or by a file saved in a project mapped in Explorer. */
  origin: 'app' | 'explorer';
  /** Local file: source of an upload, destination of a download. */
  path: string;
  /** Epoch ms. */
  startedAt: number | null;
  finishedAt: number | null;
  /** Bytes per second lately, while running. */
  speed: number | null;
  canRetry: boolean;
  /** The folder this file was sent or fetched with; null for a lone file. */
  group: TransferGroup | null;
}

export interface TransferGroup {
  id: number;
  name: string;
  /** Local folder: the one sent, or the one a download fills. */
  path: string;
}

export interface TransferList {
  items: TransferEvent[];
  paused: boolean;
}

export const isActive = (t: Pick<TransferEvent, 'state'>) => t.state === 'queued' || t.state === 'running';

export interface AppError {
  code: string;
  message: string;
}

/** Turns anything thrown by invoke() into a user-facing message. */
export function errorMessage(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err) {
    return String((err as AppError).message);
  }
  return String(err);
}

export function isNotSignedIn(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as AppError).code === 'not_signed_in';
}

export const api = {
  snapshot: () => invoke<Snapshot>('snapshot'),
  saveOAuthClient: (clientId: string, clientSecret: string) =>
    invoke<Snapshot>('saveOAuthClient', {clientId, clientSecret}),
  signIn: () => invoke<Snapshot>('signIn'),
  cancelSignIn: () => invoke<void>('cancelSignIn'),
  signOut: () => invoke<Snapshot>('signOut'),
  places: () => invoke<Place[]>('places'),
  quota: () => invoke<Quota>('quota'),
  listFolder: (folderId: string) => invoke<Listing>('listFolder', {folderId}),
  createFolder: (parentId: string, name: string) => invoke<DriveItem>('createFolder', {parentId, name}),
  trash: (ids: string[]) => invoke<number>('trash', {ids}),
  readFile: (id: string, maxBytes: number) => invoke<Uint8Array<ArrayBuffer>>('readFile', {id, maxBytes}),
  upload: (folderId: string, paths: string[]) => invoke<number[]>('upload', {folderId, paths}),
  download: (ids: string[], destDir: string) => invoke<{count: number; skipped: number}>('download', {ids, destDir}),
  cancelTransfer: (id: number) => invoke<void>('cancelTransfer', {id}),
  transfers: () => invoke<TransferList>('transfers'),
  cancelAllTransfers: () => invoke<number>('cancelAllTransfers'),
  setTransfersPaused: (paused: boolean) => invoke<boolean>('setTransfersPaused', {paused}),
  retryTransfer: (id: number) => invoke<number>('retryTransfer', {id}),
  retryFailedTransfers: () => invoke<number[]>('retryFailedTransfers'),
  clearFinishedTransfers: () => invoke<number>('clearFinishedTransfers'),
  cancelTransferGroup: (id: number) => invoke<number>('cancelTransferGroup', {id}),
  retryTransferGroup: (id: number) => invoke<number[]>('retryTransferGroup', {id}),
  openTransferGroup: (id: number) => invoke<void>('openTransferGroup', {id}),
  /** Opens a downloaded file; with `reveal`, shows the file in Explorer instead. */
  openTransfer: (id: number, reveal: boolean) => invoke<void>('openTransfer', {id, reveal}),
  pickFiles: () => invoke<string[]>('pickFiles'),
  pickFolders: () => invoke<string[]>('pickFolders'),
  pickDestination: () => invoke<string | null>('pickDestination'),
  openExternal: (url: string) => invoke<void>('openExternal', {url}),
  projects: () => invoke<DriveItem[]>('projects'),
  createProject: (name: string) => invoke<DriveItem>('createProject', {name}),
  members: (fileId: string) => invoke<Member[]>('members', {fileId}),
  invite: (fileId: string, email: string, role: Role) => invoke<void>('invite', {fileId, email, role}),
  setRole: (fileId: string, permissionId: string, role: Role) => invoke<void>('setRole', {fileId, permissionId, role}),
  removeMember: (fileId: string, permissionId: string) => invoke<void>('removeMember', {fileId, permissionId}),
  /** avfile:// URL of a file reached from a root folder (project or Drive place) through named folders. */
  assetUrl: (rootId: string, folders: string[], item: DriveItem) =>
    invoke<string>('assetUrl', {rootId, folders, id: item.targetId, name: item.name}),
  thumb: (id: string, version: string, hasThumbnail: boolean) => invoke<string | null>('thumb', {id, version, hasThumbnail}),
  putThumb: (id: string, version: string, dataUrl: string, upload: boolean) =>
    invoke<string>('putThumb', {id, version, dataUrl, upload}),
  cloudStatus: () => invoke<CloudStatus>('cloudStatus'),
  cloudMount: (id: string) => invoke<CloudSyncResult>('cloudMount', {id}),
  /** Maps a project again after an interrupted mapping; `swept`: leftover placeholders removed. */
  cloudRepair: (id: string) => invoke<CloudSyncResult & {swept: number}>('cloudRepair', {id}),
  cloudOpen: (id: string) => invoke<void>('cloudOpen', {id}),
  /** Opens the folder holding the mapped projects. */
  cloudOpenRoot: () => invoke<void>('cloudOpenRoot'),
  cloudLocalUse: (id: string) => invoke<CloudLocalUse>('cloudLocalUse', {id}),
  onCloudLocal: (callback: () => void) => window.assetvault.onCloudLocal(callback),
  cloudUnmount: (id: string) => invoke<{left: number}>('cloudUnmount', {id}),
  /** Opens a folder picker; null when cancelled. */
  cloudRelocate: () => invoke<{root: string; oldRoot: string; left: number} | null>('cloudRelocate'),
  startDrag: (urls: string[]) => window.assetvault.startDrag(urls),
  onTransfer: (callback: (event: TransferEvent) => void) => window.assetvault.onTransfer(callback),
  updateStatus: () => invoke<UpdateStatus>('updateStatus'),
  /** Quits and starts the downloaded version. */
  installUpdate: () => invoke<void>('installUpdate'),
  checkForUpdates: () => invoke<UpdateStatus>('checkForUpdates'),
  settings: () => invoke<AppSettings>('settings'),
  setOpenAtLogin: (value: boolean) => invoke<boolean>('setOpenAtLogin', {value}),
  /** Returns the bytes freed. */
  clearCache: () => invoke<number>('clearCache'),
  openDataDir: () => invoke<void>('openDataDir'),
  onUpdate: (callback: (status: UpdateStatus) => void) => window.assetvault.onUpdate(callback),
  pathForFile: (file: File) => window.assetvault.pathForFile(file),
};

/** Google's own file types, by the name people know them by. */
const GOOGLE_TYPES: Record<string, string> = {
  'application/vnd.google-apps.document': 'Dokument Google',
  'application/vnd.google-apps.spreadsheet': 'Arkusz Google',
  'application/vnd.google-apps.presentation': 'Prezentacja Google',
  'application/vnd.google-apps.drawing': 'Rysunek Google',
  'application/vnd.google-apps.form': 'Formularz Google',
};

/** "Dokument Google" etc. for files that live only in Google's apps; null for ordinary files. */
export function googleTypeName(mimeType: string): string | null {
  if (!mimeType.startsWith('application/vnd.google-apps.') || mimeType === 'application/vnd.google-apps.folder') return null;
  return GOOGLE_TYPES[mimeType] ?? 'Plik Google';
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

export function formatBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  const digits = unit === 0 || value >= 100 ? 0 : 1;
  return `${value.toLocaleString('pl-PL', {maximumFractionDigits: digits})} ${UNITS[unit]}`;
}

const dateFormat = new Intl.DateTimeFormat('pl-PL', {dateStyle: 'medium', timeStyle: 'short'});

export function formatDate(iso: string | null): string {
  return iso ? dateFormat.format(new Date(iso)) : '';
}

/** "plików" etc.: Polish plural forms for 1, 2-4 and 5+. */
export function plural(n: number, one: string, few: string, many: string): string {
  if (n === 1) return `${n} ${one}`;
  const lastTwo = n % 100;
  const last = n % 10;
  if (last >= 2 && last <= 4 && (lastTwo < 12 || lastTwo > 14)) return `${n} ${few}`;
  return `${n} ${many}`;
}

export const files = (n: number) => plural(n, 'plik', 'pliki', 'plików');

/** Last path segment of an object name or folder prefix. */
export function baseName(path: string): string {
  const trimmed = path.endsWith('/') ? path.slice(0, -1) : path;
  return trimmed.slice(trimmed.lastIndexOf('/') + 1);
}
