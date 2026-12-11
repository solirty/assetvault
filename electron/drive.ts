/**
 * Google Drive API v3, called directly from the app with the user's token. Files count against
 * the storage of the user's Google account (Google One plan), so nothing else is paid for.
 */
import {AppError, notSignedIn, other, toAppError} from './errors';

export interface Endpoints {
  api: string;
  upload: string;
}

export const DRIVE_ENDPOINTS: Endpoints = {
  api: 'https://www.googleapis.com/drive/v3',
  upload: 'https://www.googleapis.com/upload/drive/v3',
};

export const FOLDER = 'application/vnd.google-apps.folder';
const SHORTCUT = 'application/vnd.google-apps.shortcut';

/** Google Docs, Sheets, Slides and Drawings have no file of their own; downloads export them. */
export const EXPORTS: Record<string, {mimeType: string; extension: string}> = {
  'application/vnd.google-apps.document': {
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    extension: '.docx',
  },
  'application/vnd.google-apps.spreadsheet': {
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    extension: '.xlsx',
  },
  'application/vnd.google-apps.presentation': {
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    extension: '.pptx',
  },
  'application/vnd.google-apps.drawing': {mimeType: 'image/png', extension: '.png'},
};

/** Pages fetched for one folder listing (1000 entries each). */
const MAX_LIST_PAGES = 5;

/** The id of the "Shared with me" view, which is not a real folder. */
export const SHARED_WITH_ME = 'shared';

export interface Place {
  kind: 'my' | 'shared' | 'drive';
  /** Folder id of its top level: "root", SHARED_WITH_ME, or the shared drive's id. */
  id: string;
  name: string;
}

export interface DriveItem {
  /** The item itself (for a shortcut: the shortcut, which is what gets trashed). */
  id: string;
  /** What it points to: the same as id unless it is a shortcut. Open and download this. */
  targetId: string;
  name: string;
  /** Type of the target. */
  mimeType: string;
  /** null for folders, Google Docs and shortcuts. */
  size: number | null;
  modifiedTime: string | null;
  webViewLink: string | null;
  isFolder: boolean;
  isShortcut: boolean;
  /** Content checksum; changes with every new version. null for folders and Google files. */
  md5: string | null;
  hasThumbnail: boolean;
  canEdit: boolean;
  canShare: boolean;
  /** Set on project folders created by AssetVault. */
  isProject: boolean;
}

export interface Listing {
  items: DriveItem[];
  truncated: boolean;
}

export interface Quota {
  usage: number;
  /** null: no limit. */
  limit: number | null;
}

interface RawFile {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  webViewLink?: string;
  shortcutDetails?: {targetId: string; targetMimeType: string};
  md5Checksum?: string;
  hasThumbnail?: boolean;
  capabilities?: {canEdit?: boolean; canShare?: boolean};
  properties?: Record<string, string>;
}

const FILE_FIELDS =
  'id,name,mimeType,size,modifiedTime,webViewLink,shortcutDetails(targetId,targetMimeType),md5Checksum,hasThumbnail,capabilities(canEdit,canShare),properties';

/** Marks project folders (a public property, so every collaborator's copy of the app sees it). */
export const PROJECT_PROPERTY = 'assetvaultProject';

/** The folders every new project starts with. */
export const PROJECT_TEMPLATE = ['Modele', 'Animacje', 'Tekstury', 'Dźwięki', 'Muzyka', 'Grafika', 'Dokumenty'];

export type Role = 'writer' | 'reader';

export interface Member {
  /** Permission id. */
  id: string;
  email: string | null;
  name: string | null;
  role: 'owner' | 'writer' | 'commenter' | 'reader';
  type: string;
}

export function toItem(f: RawFile): DriveItem {
  const shortcut = f.mimeType === SHORTCUT ? f.shortcutDetails : undefined;
  const mimeType = shortcut ? shortcut.targetMimeType : f.mimeType;
  return {
    id: f.id,
    targetId: shortcut ? shortcut.targetId : f.id,
    name: f.name,
    mimeType,
    size: f.size !== undefined && !shortcut ? Number(f.size) : null,
    modifiedTime: f.modifiedTime ?? null,
    webViewLink: f.webViewLink ?? null,
    isFolder: mimeType === FOLDER,
    isShortcut: shortcut !== undefined,
    md5: f.md5Checksum ?? null,
    hasThumbnail: f.hasThumbnail ?? false,
    canEdit: f.capabilities?.canEdit ?? false,
    canShare: f.capabilities?.canShare ?? false,
    isProject: f.properties?.[PROJECT_PROPERTY] === '1',
  };
}

/** Docs, Sheets, Forms and other files that live only inside Google's apps. */
export const isGoogleApp = (mimeType: string) =>
  mimeType.startsWith('application/vnd.google-apps.') && mimeType !== FOLDER && mimeType !== SHORTCUT;

/** Quotes a value for a Drive search query. */
export const quote = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

const SCOPE_MISSING = /ACCESS_TOKEN_SCOPE_INSUFFICIENT|"insufficientPermissions"|insufficient authentication scopes/i;

/** Turns a non-success response into an AppError carrying Google's message. */
export async function errorFrom(res: Response, what: string): Promise<AppError> {
  const body = await res.text().catch(() => '');
  let message = body.slice(0, 300);
  let reason = '';
  try {
    const e = JSON.parse(body).error;
    message = e.message ?? message;
    reason = e.errors?.[0]?.reason ?? e.status ?? '';
    reason += ` ${(e.details ?? []).map((d: {reason?: string}) => d.reason ?? '').join(' ')}`;
  } catch {
    /* not JSON */
  }
  if (res.status === 401) return notSignedIn();
  if (res.status === 429 || /rateLimitExceeded/i.test(reason)) {
    return new AppError('api', 'Google chwilowo ogranicza liczbę zapytań. Spróbuj za chwilę.', 429);
  }
  if (res.status === 403) {
    if (/accessNotConfigured|SERVICE_DISABLED/.test(reason) || /has not been used in project|is disabled/i.test(message)) {
      return new AppError(
        'forbidden',
        'Google Drive API nie jest włączone w Twoim projekcie Google Cloud. Włącz je w konsoli (Interfejsy API i usługi → Biblioteka → Google Drive API) i spróbuj ponownie.',
        403,
      );
    }
    if (/storageQuotaExceeded/.test(reason)) return new AppError('other', 'Na Dysku Google brakuje miejsca.', 403);
    return new AppError('forbidden', `Brak uprawnień: ${message}`, 403);
  }
  if (res.status === 404) return new AppError('not_found', `Nie znaleziono: ${what}`, 404);
  return new AppError('api', `Błąd Dysku Google (${res.status}): ${message}`, res.status);
}

export interface TokenSource {
  accessToken(): Promise<string>;
  /** Drop the cached access token (it was rejected). */
  invalidate(): void;
  /** Drop the whole session (it lacks Drive access), so the user signs in again. */
  forget(): void;
}

export class Drive {
  constructor(
    private readonly tokens: TokenSource,
    readonly endpoints: Endpoints = DRIVE_ENDPOINTS,
  ) {}

  /** Authorized fetch. On 401 the token is refreshed and the request is sent once more. */
  async send(url: string, init: RequestInit = {}): Promise<Response> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.tokens.accessToken();
      const headers = new Headers(init.headers);
      headers.set('authorization', `Bearer ${token}`);
      let res: Response;
      try {
        res = await fetch(url, {...init, headers});
      } catch (err) {
        throw toAppError(err);
      }
      if (res.status === 401 && attempt === 0) {
        await res.body?.cancel();
        this.tokens.invalidate();
        continue;
      }
      if (res.status === 403 && SCOPE_MISSING.test(await res.clone().text())) {
        this.tokens.forget();
        throw new AppError('not_signed_in', 'Aplikacja nie ma dostępu do Dysku Google. Zaloguj się ponownie i zaznacz dostęp do Dysku.');
      }
      return res;
    }
    throw notSignedIn();
  }

  private async json<T>(url: string, what: string, init?: RequestInit): Promise<T> {
    const res = await this.send(url, init);
    if (!res.ok) throw await errorFrom(res, what);
    return (await res.json()) as T;
  }

  url(path: string, query: Record<string, string | undefined> = {}, base = this.endpoints.api): string {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined) params.set(k, v);
    const qs = params.toString();
    return `${base}${path}${qs ? `?${qs}` : ''}`;
  }

  async quota(): Promise<Quota> {
    const r = await this.json<{storageQuota?: {limit?: string; usage?: string}}>(
      this.url('/about', {fields: 'storageQuota(limit,usage)'}),
      'limit miejsca',
    );
    return {
      usage: Number(r.storageQuota?.usage ?? 0),
      limit: r.storageQuota?.limit ? Number(r.storageQuota.limit) : null,
    };
  }

  /** My Drive, Shared with me, and the shared drives the user belongs to. */
  async places(): Promise<Place[]> {
    const out: Place[] = [
      {kind: 'my', id: 'root', name: 'Mój dysk'},
      {kind: 'shared', id: SHARED_WITH_ME, name: 'Udostępnione dla mnie'},
    ];
    let pageToken: string | undefined;
    do {
      const page = await this.json<{drives?: {id: string; name: string}[]; nextPageToken?: string}>(
        this.url('/drives', {pageSize: '100', fields: 'drives(id,name),nextPageToken', pageToken}),
        'dyski współdzielone',
      );
      out.push(...(page.drives ?? []).map(d => ({kind: 'drive' as const, id: d.id, name: d.name})));
      pageToken = page.nextPageToken;
    } while (pageToken);
    return out;
  }

  private listPage(folderId: string, pageToken: string | undefined, extra = '') {
    const shared = folderId === SHARED_WITH_ME;
    return this.json<{files?: RawFile[]; nextPageToken?: string}>(
      this.url('/files', {
        q: `${shared ? 'sharedWithMe = true' : `${quote(folderId)} in parents`} and trashed = false${extra}`,
        // allDrives also finds the contents of folders that live in shared drives.
        corpora: shared ? 'user' : 'allDrives',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
        pageSize: '1000',
        fields: `nextPageToken,files(${FILE_FIELDS})`,
        pageToken,
      }),
      'folder',
    );
  }

  /** One folder level (or the "Shared with me" view). */
  async listFolder(folderId: string): Promise<Listing> {
    const items: DriveItem[] = [];
    let pageToken: string | undefined;
    for (let i = 0; i < MAX_LIST_PAGES; i++) {
      const page = await this.listPage(folderId, pageToken);
      items.push(...(page.files ?? []).map(toItem));
      pageToken = page.nextPageToken;
      if (!pageToken) break;
    }
    return {items, truncated: pageToken !== undefined};
  }

  /** Renames a file or folder and/or moves it to another folder. */
  async move(id: string, change: {name?: string; from?: string; to?: string}): Promise<void> {
    const moving = change.to !== undefined && change.to !== change.from;
    const res = await this.send(
      this.url(`/files/${encodeURIComponent(id)}`, {
        supportsAllDrives: 'true',
        fields: 'id',
        addParents: moving ? change.to : undefined,
        removeParents: moving ? change.from : undefined,
      }),
      {method: 'PATCH', headers: {'content-type': 'application/json; charset=utf-8'}, body: JSON.stringify(change.name ? {name: change.name} : {})},
    );
    if (!res.ok) throw await errorFrom(res, change.name ?? 'plik');
    await res.body?.cancel();
  }

  /** A file's current metadata, or null when it is gone or in the trash. */
  async live(id: string): Promise<DriveItem | null> {
    const res = await this.send(this.url(`/files/${encodeURIComponent(id)}`, {fields: `${FILE_FIELDS},trashed`, supportsAllDrives: 'true'}));
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok) throw await errorFrom(res, 'plik');
    const raw = (await res.json()) as RawFile & {trashed?: boolean};
    return raw.trashed ? null : toItem(raw);
  }

  /** Marks the current point in the account's change log. */
  async changesStart(): Promise<string> {
    const r = await this.json<{startPageToken: string}>(this.url('/changes/startPageToken', {supportsAllDrives: 'true'}), 'zmiany');
    return r.startPageToken;
  }

  /** Whether anything changed since `token`, and the token to ask with next time. */
  async changesSince(token: string): Promise<{changed: boolean; token: string}> {
    let changed = false;
    let page: string | undefined = token;
    for (;;) {
      const r: {changes?: unknown[]; nextPageToken?: string; newStartPageToken?: string} = await this.json(
        this.url('/changes', {pageToken: page, fields: 'nextPageToken,newStartPageToken,changes(fileId)', pageSize: '1000', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true'}),
        'zmiany',
      );
      if (r.changes?.length) changed = true;
      if (r.newStartPageToken) return {changed, token: r.newStartPageToken};
      if (!r.nextPageToken) return {changed, token: page};
      page = r.nextPageToken;
    }
  }

  /** Every item directly in a folder, all pages. */
  async listChildren(folderId: string): Promise<DriveItem[]> {
    const out: DriveItem[] = [];
    let pageToken: string | undefined;
    do {
      const page = await this.listPage(folderId, pageToken);
      out.push(...(page.files ?? []).map(toItem));
      pageToken = page.nextPageToken;
    } while (pageToken);
    return out;
  }

  async item(id: string): Promise<DriveItem> {
    return toItem(await this.json<RawFile>(this.url(`/files/${encodeURIComponent(id)}`, {fields: FILE_FIELDS, supportsAllDrives: 'true'}), 'plik'));
  }

  /** Files (not folders) named like this, or containing this word, anywhere the user can see. */
  async search(name: string, mode: 'exact' | 'contains'): Promise<DriveItem[]> {
    const page = await this.json<{files?: RawFile[]}>(
      this.url('/files', {
        q: `name ${mode === 'exact' ? '=' : 'contains'} ${quote(name)} and mimeType != ${quote(FOLDER)} and trashed = false`,
        corpora: 'allDrives',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
        pageSize: '100',
        fields: `files(${FILE_FIELDS},parents)`,
      }),
      name,
    );
    return (page.files ?? []).map(f => ({...toItem(f), parents: (f as RawFile & {parents?: string[]}).parents ?? []}));
  }

  /** Parent folder ids of a file or folder. */
  async parents(id: string): Promise<string[]> {
    const r = await this.json<{parents?: string[]}>(
      this.url(`/files/${encodeURIComponent(id)}`, {supportsAllDrives: 'true', fields: 'parents'}),
      'folder',
    );
    return r.parents ?? [];
  }

  /** A child folder (or a non-folder file) with exactly this name, if there is one. */
  async findChild(parentId: string, name: string, isFolder: boolean): Promise<DriveItem | null> {
    const page = await this.listPage(parentId, undefined, ` and name = ${quote(name)} and mimeType ${isFolder ? '=' : '!='} ${quote(FOLDER)}`);
    return (page.files ?? []).map(toItem).find(i => !i.isShortcut && (isFolder || !isGoogleApp(i.mimeType))) ?? null;
  }

  async createFolder(parentId: string, name: string): Promise<DriveItem> {
    const clean = name.trim();
    if (!clean) throw other('Wpisz nazwę folderu.');
    return toItem(
      await this.json<RawFile>(this.url('/files', {supportsAllDrives: 'true', fields: FILE_FIELDS}), clean, {
        method: 'POST',
        headers: {'content-type': 'application/json; charset=utf-8'},
        body: JSON.stringify({name: clean, mimeType: FOLDER, parents: [parentId]}),
      }),
    );
  }

  /** Moves items to the Drive trash (restorable for 30 days), 8 at a time. Returns how many moved. */
  async trash(ids: string[]): Promise<number> {
    let done = 0;
    let firstError: AppError | null = null;
    const queue = [...ids];
    const worker = async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
        try {
          const res = await this.send(this.url(`/files/${encodeURIComponent(id)}`, {supportsAllDrives: 'true', fields: 'id'}), {
            method: 'PATCH',
            headers: {'content-type': 'application/json; charset=utf-8'},
            body: JSON.stringify({trashed: true}),
          });
          if (!res.ok && res.status !== 404) throw await errorFrom(res, 'plik');
          await res.body?.cancel();
          done++;
        } catch (err) {
          firstError ??= toAppError(err);
        }
      }
    };
    await Promise.all(Array.from({length: Math.min(8, ids.length)}, worker));
    if (firstError) {
      throw new AppError('other', `Przeniesiono do kosza ${done} z ${ids.length}. Błąd: ${(firstError as AppError).message}`);
    }
    return done;
  }

  // ---- Projects ----------------------------------------------------------------

  /** Project folders the user owns or that were shared with them. */
  async projects(): Promise<DriveItem[]> {
    const out: DriveItem[] = [];
    let pageToken: string | undefined;
    do {
      const page = await this.json<{files?: RawFile[]; nextPageToken?: string}>(
        this.url('/files', {
          q: `properties has { key=${quote(PROJECT_PROPERTY)} and value='1' } and mimeType = ${quote(FOLDER)} and trashed = false`,
          corpora: 'user',
          supportsAllDrives: 'true',
          includeItemsFromAllDrives: 'true',
          pageSize: '200',
          fields: `nextPageToken,files(${FILE_FIELDS})`,
          pageToken,
        }),
        'projekty',
      );
      out.push(...(page.files ?? []).map(toItem));
      pageToken = page.nextPageToken;
    } while (pageToken);
    return out.sort((a, b) => a.name.localeCompare(b.name, 'pl'));
  }

  /** Creates a project folder in My Drive with the template folders inside. */
  async createProject(name: string): Promise<DriveItem> {
    const clean = name.trim();
    if (!clean) throw other('Wpisz nazwę projektu.');
    const project = toItem(
      await this.json<RawFile>(this.url('/files', {supportsAllDrives: 'true', fields: FILE_FIELDS}), clean, {
        method: 'POST',
        headers: {'content-type': 'application/json; charset=utf-8'},
        body: JSON.stringify({name: clean, mimeType: FOLDER, parents: ['root'], properties: {[PROJECT_PROPERTY]: '1'}}),
      }),
    );
    // In order, so they show up in the template's order in Drive's "recent" views as well.
    for (const folder of PROJECT_TEMPLATE) await this.createFolder(project.id, folder);
    return project;
  }

  // ---- Sharing -----------------------------------------------------------------

  async members(fileId: string): Promise<Member[]> {
    const r = await this.json<{permissions?: {id: string; emailAddress?: string; displayName?: string; role: Member['role']; type: string}[]}>(
      this.url(`/files/${encodeURIComponent(fileId)}/permissions`, {
        supportsAllDrives: 'true',
        fields: 'permissions(id,emailAddress,displayName,role,type)',
      }),
      'udostępnienia',
    );
    const order = {owner: 0, writer: 1, commenter: 2, reader: 3};
    return (r.permissions ?? [])
      .map(p => ({id: p.id, email: p.emailAddress ?? null, name: p.displayName ?? null, role: p.role, type: p.type}))
      .sort((a, b) => order[a.role] - order[b.role] || (a.name ?? a.email ?? '').localeCompare(b.name ?? b.email ?? '', 'pl'));
  }

  /** Shares with a person; Google e-mails them an invitation. */
  async invite(fileId: string, email: string, role: Role): Promise<void> {
    const address = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) throw other('Wpisz poprawny adres e-mail.');
    if (role !== 'writer' && role !== 'reader') throw other('Nieznana rola.');
    await this.json(
      this.url(`/files/${encodeURIComponent(fileId)}/permissions`, {supportsAllDrives: 'true', sendNotificationEmail: 'true', fields: 'id'}),
      address,
      {
        method: 'POST',
        headers: {'content-type': 'application/json; charset=utf-8'},
        body: JSON.stringify({type: 'user', role, emailAddress: address}),
      },
    );
  }

  async setRole(fileId: string, permissionId: string, role: Role): Promise<void> {
    if (role !== 'writer' && role !== 'reader') throw other('Nieznana rola.');
    await this.json(
      this.url(`/files/${encodeURIComponent(fileId)}/permissions/${encodeURIComponent(permissionId)}`, {supportsAllDrives: 'true', fields: 'id'}),
      'udostępnienie',
      {method: 'PATCH', headers: {'content-type': 'application/json; charset=utf-8'}, body: JSON.stringify({role})},
    );
  }

  async removeMember(fileId: string, permissionId: string): Promise<void> {
    const res = await this.send(
      this.url(`/files/${encodeURIComponent(fileId)}/permissions/${encodeURIComponent(permissionId)}`, {supportsAllDrives: 'true'}),
      {method: 'DELETE'},
    );
    if (!res.ok && res.status !== 404) throw await errorFrom(res, 'udostępnienie');
    await res.body?.cancel();
  }

  // ---- Thumbnails ----------------------------------------------------------------

  /**
   * Stores a thumbnail in the file's metadata, so Drive (and every collaborator) shows it.
   * Drive uses it only for files it cannot render itself, such as 3D models.
   */
  async setThumbnail(fileId: string, png: Buffer): Promise<void> {
    await this.json(this.url(`/files/${encodeURIComponent(fileId)}`, {supportsAllDrives: 'true', fields: 'id'}), 'miniatura', {
      method: 'PATCH',
      headers: {'content-type': 'application/json; charset=utf-8'},
      body: JSON.stringify({contentHints: {thumbnail: {image: png.toString('base64url'), mimeType: 'image/png'}}}),
    });
  }

  /** The thumbnail Drive has for a file (its own, or one set with setThumbnail), or null. */
  async thumbnail(fileId: string): Promise<Buffer | null> {
    const meta = await this.json<{thumbnailLink?: string}>(
      this.url(`/files/${encodeURIComponent(fileId)}`, {supportsAllDrives: 'true', fields: 'thumbnailLink'}),
      'miniatura',
    );
    if (!meta.thumbnailLink) return null;
    // Ask for a larger size than the default 220 px.
    const link = meta.thumbnailLink.replace(/=s\d+$/, '=s256');
    const res = await this.send(link);
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    return Buffer.from(await res.arrayBuffer());
  }

  mediaUrl(id: string): string {
    return this.url(`/files/${encodeURIComponent(id)}`, {alt: 'media', supportsAllDrives: 'true'});
  }

  exportUrl(id: string, mimeType: string): string {
    return this.url(`/files/${encodeURIComponent(id)}/export`, {mimeType});
  }

  /** First `maxBytes` of a file, for previews. */
  async read(id: string, maxBytes: number): Promise<Uint8Array> {
    const res = await this.send(this.mediaUrl(id), {headers: {range: `bytes=0-${Math.max(maxBytes, 1) - 1}`}});
    if (res.status === 416) return new Uint8Array(0); // empty file
    if (!res.ok) throw await errorFrom(res, 'plik');
    return new Uint8Array(await res.arrayBuffer());
  }
}
