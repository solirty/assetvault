/**
 * A small in-memory imitation of the parts of the Google Drive API v3 the app uses: about,
 * drives, files.list with the query shapes the app sends, files.get (metadata, media with Range,
 * export), folder creation, trashing, resumable and multipart uploads (new files and new
 * versions). Can inject failures and rate limits to exercise retries and resume.
 */
import {createHash} from 'node:crypto';
import {createServer, type IncomingMessage, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';

const FOLDER = 'application/vnd.google-apps.folder';

export interface FakeFile {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  data?: Buffer;
  trashed?: boolean;
  sharedWithMe?: boolean;
  shortcutTarget?: string;
  /** Exported content for Google Docs. */
  exportData?: Buffer;
  modifiedTime: string;
  versions: number;
  properties?: Record<string, string>;
  permissions?: {id: string; emailAddress?: string; displayName?: string; role: string; type: string}[];
  thumbnail?: Buffer;
  /** Shared with the signed-in user as a viewer. */
  readOnly?: boolean;
}

interface Session {
  fileId?: string;
  name?: string;
  parent?: string;
  contentType: string;
  total: number;
  data: Buffer;
}

type Reply = {status: number; headers?: Record<string, string>; body?: Buffer};

export class FakeDrive {
  readonly files = new Map<string, FakeFile>();
  readonly drives: {id: string; name: string}[] = [];
  private readonly sessions = new Map<string, Session>();
  private server!: Server;
  private nextId = 1;
  base = '';
  token = 'good-token';
  /** Answer every request with "insufficient scopes" (session signed in without Drive access). */
  scopeMissing = false;
  failChunkNumbers = new Set<number>();
  failChunks = 0;
  cutDownloads = 0;
  chunkPuts = 0;
  quota = {usage: '1000', limit: '5497558138880'};
  /** Delay of each upload chunk, to see uploads overlap. */
  uploadDelayMs = 0;
  /** Upload chunks being received now, and the most at once. */
  uploading = 0;
  peakUploading = 0;
  /** Change-log position; tests bump it after changing files directly. */
  changes = 1;
  /** Every request, by kind: 'list', 'multipart', 'session' (resumable start), 'put', 'other'. */
  requests: Record<string, number> = {};
  /** Uploads at once above this are answered 429 rateLimitExceeded. */
  maxUploading = Infinity;
  throttled = 0;
  /** Multipart uploads that store the file and then answer 503, as a broken-off response would. */
  commitThenFail = 0;
  /** Delay of each files.list query (lookups by name), as on a real network. */
  listDelayMs = 0;

  reset(): void {
    this.listDelayMs = 0;
    this.requests = {};
    this.maxUploading = Infinity;
    this.throttled = 0;
    this.commitThenFail = 0;
    this.files.clear();
    this.drives.length = 0;
    this.sessions.clear();
    this.scopeMissing = false;
    this.failChunkNumbers.clear();
    this.failChunks = 0;
    this.cutDownloads = 0;
    this.chunkPuts = 0;
    this.uploadDelayMs = 0;
    this.uploading = 0;
    this.peakUploading = 0;
  }

  add(f: Partial<FakeFile> & {name: string}): FakeFile {
    const file: FakeFile = {
      id: `f${this.nextId++}`,
      mimeType: 'application/octet-stream',
      parents: ['root'],
      modifiedTime: new Date().toISOString(),
      versions: 1,
      ...f,
    };
    this.files.set(file.id, file);
    return file;
  }

  folder(name: string, parent = 'root'): FakeFile {
    return this.add({name, mimeType: FOLDER, parents: [parent]});
  }

  file(name: string, data: Buffer | string, parent = 'root', mimeType = 'application/octet-stream'): FakeFile {
    return this.add({name, data: Buffer.from(data), parents: [parent], mimeType});
  }

  children(parent: string): FakeFile[] {
    return [...this.files.values()].filter(f => f.parents.includes(parent) && !f.trashed);
  }

  get endpoints() {
    return {api: `${this.base}/drive/v3`, upload: `${this.base}/upload/drive/v3`};
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      void this.handle(req).then(
        ({status, headers = {}, body}) => {
          if (status === -1) {
            // Simulated broken connection: headers and part of the body, then destroy.
            res.writeHead(206, headers);
            res.write(body);
            setTimeout(() => res.destroy(), 10);
            return;
          }
          res.writeHead(status, headers);
          res.end(body);
        },
        err => res.writeHead(500).end(String(err)),
      );
    });
    await new Promise<void>(r => this.server.listen(0, '127.0.0.1', r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop(): Promise<void> {
    return new Promise(r => this.server.close(() => r()));
  }

  private json(status: number, value: unknown): Reply {
    return {status, headers: {'content-type': 'application/json'}, body: Buffer.from(JSON.stringify(value))};
  }

  private error(status: number, message: string, reason = ''): Reply {
    return this.json(status, {error: {code: status, message, errors: [{reason}]}});
  }

  private meta(f: FakeFile) {
    return {
      id: f.id,
      name: f.name,
      mimeType: f.shortcutTarget ? 'application/vnd.google-apps.shortcut' : f.mimeType,
      ...(f.data && !f.shortcutTarget ? {size: String(f.data.length)} : {}),
      modifiedTime: f.modifiedTime,
      trashed: f.trashed ?? false,
      webViewLink: `https://drive.google.com/file/d/${f.id}/view`,
      ...(f.data && !f.shortcutTarget ? {md5Checksum: createHash('md5').update(f.data).digest('hex')} : {}),
      hasThumbnail: f.thumbnail !== undefined,
      capabilities: {canEdit: !f.readOnly, canShare: !f.readOnly},
      parents: f.parents,
      ...(f.properties ? {properties: f.properties} : {}),
      ...(f.shortcutTarget
        ? {shortcutDetails: {targetId: f.shortcutTarget, targetMimeType: this.files.get(f.shortcutTarget)?.mimeType}}
        : {}),
    };
  }

  private static body(req: IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  /** Evaluates the query shapes the app sends: clauses joined with " and ". */
  private matches(f: FakeFile, q: string): boolean {
    const unquote = (s: string) => s.slice(1, -1).replace(/\\'/g, "'").replace(/\\\\/g, '\\');
    const props = /properties has \{ key=('(?:[^'\\]|\\.)*') and value=('(?:[^'\\]|\\.)*') \}/.exec(q);
    if (props) {
      if (f.properties?.[unquote(props[1]!)] !== unquote(props[2]!)) return false;
      q = q.replace(props[0], 'true');
    }
    for (const clause of q.split(' and ')) {
      if (clause === 'true') continue;
      let m: RegExpExecArray | null;
      if (clause === 'trashed = false') {
        if (f.trashed) return false;
      } else if (clause === 'sharedWithMe = true') {
        if (!f.sharedWithMe) return false;
      } else if ((m = /^('(?:[^'\\]|\\.)*') in parents$/.exec(clause))) {
        if (!f.parents.includes(unquote(m[1]!))) return false;
      } else if ((m = /^name = ('(?:[^'\\]|\\.)*')$/.exec(clause))) {
        if (f.name !== unquote(m[1]!)) return false;
      } else if ((m = /^name contains ('(?:[^'\\]|\\.)*')$/.exec(clause))) {
        if (!f.name.toLowerCase().includes(unquote(m[1]!).toLowerCase())) return false;
      } else if ((m = /^mimeType (=|!=) ('(?:[^'\\]|\\.)*')$/.exec(clause))) {
        const type = f.shortcutTarget ? 'application/vnd.google-apps.shortcut' : f.mimeType;
        if ((type === unquote(m[2]!)) !== (m[1] === '=')) return false;
      } else {
        throw new Error(`Unsupported query clause: ${clause}`);
      }
    }
    return true;
  }

  private async handle(req: IncomingMessage): Promise<Reply> {
    const url = new URL(req.url ?? '/', this.base);
    const method = req.method ?? 'GET';
    const body = await FakeDrive.body(req);

    const kind =
      method === 'PUT'
        ? 'put'
        : url.searchParams.get('uploadType') === 'multipart'
          ? 'multipart'
          : url.searchParams.get('uploadType') === 'resumable'
            ? 'session'
            : method === 'GET' && url.pathname === '/drive/v3/files'
              ? 'list'
              : 'other';
    this.requests[kind] = (this.requests[kind] ?? 0) + 1;
    if (kind === 'list' && this.listDelayMs) await new Promise(r => setTimeout(r, this.listDelayMs));

    const session = /^\/session\/(\d+)$/.exec(url.pathname);
    if (session && method !== 'PUT') return this.handleSession(session[1]!, method, req, body);
    if (session || kind === 'multipart') {
      if (kind === 'multipart' && req.headers.authorization !== `Bearer ${this.token}`) return this.error(401, 'Invalid Credentials', 'authError');
      if (this.uploading >= this.maxUploading) {
        this.throttled++;
        return this.error(403, 'User rate limit exceeded.', 'userRateLimitExceeded');
      }
      this.uploading++;
      this.peakUploading = Math.max(this.peakUploading, this.uploading);
      try {
        if (this.uploadDelayMs) await new Promise(r => setTimeout(r, this.uploadDelayMs));
        return session ? this.handleSession(session[1]!, method, req, body) : this.handleMultipart(url, method, req, body);
      } finally {
        this.uploading--;
      }
    }

    if (req.headers.authorization !== `Bearer ${this.token}`) return this.error(401, 'Invalid Credentials', 'authError');
    if (this.scopeMissing) {
      return this.json(403, {
        error: {code: 403, message: 'Request had insufficient authentication scopes.', status: 'PERMISSION_DENIED', details: [{reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT'}]},
      });
    }

    const path = url.pathname;
    let m: RegExpExecArray | null;

    if (path === '/drive/v3/about') return this.json(200, {storageQuota: this.quota});
    if (path === '/drive/v3/changes/startPageToken') return this.json(200, {startPageToken: String(this.changes)});
    if (path === '/drive/v3/changes') {
      const from = Number(url.searchParams.get('pageToken'));
      return this.json(200, {changes: this.changes > from ? [{fileId: 'x'}] : [], newStartPageToken: String(this.changes)});
    }
    if (path === '/drive/v3/drives') return this.json(200, {drives: this.drives});

    if (path === '/drive/v3/files' && method === 'GET') {
      const q = url.searchParams.get('q') ?? '';
      const items = [...this.files.values()].filter(f => this.matches(f, q)).map(f => this.meta(f));
      return this.json(200, {files: items});
    }

    if ((m = /^\/thumb\/([^/=]+)=s\d+$/.exec(path))) {
      const f = this.files.get(m[1]!);
      if (!f?.thumbnail) return this.error(404, 'No thumbnail');
      return {status: 200, headers: {'content-type': 'image/png'}, body: f.thumbnail};
    }

    if ((m = /^\/drive\/v3\/files\/([^/]+)\/permissions(?:\/([^/]+))?$/.exec(path))) {
      const f = this.files.get(decodeURIComponent(m[1]!));
      if (!f) return this.error(404, 'File not found', 'notFound');
      f.permissions ??= [{id: 'owner', emailAddress: 'ja@example.com', displayName: 'Ja', role: 'owner', type: 'user'}];
      const pid = m[2] ? decodeURIComponent(m[2]) : undefined;
      if (!pid && method === 'GET') return this.json(200, {permissions: f.permissions});
      if (!pid && method === 'POST') {
        const p = JSON.parse(body.toString('utf8'));
        const perm = {id: `p${this.nextId++}`, emailAddress: p.emailAddress, role: p.role, type: p.type};
        f.permissions.push(perm);
        return this.json(200, {id: perm.id});
      }
      const perm = f.permissions.find(p => p.id === pid);
      if (!perm) return this.error(404, 'Permission not found', 'notFound');
      if (method === 'PATCH') {
        perm.role = JSON.parse(body.toString('utf8')).role;
        return this.json(200, {id: perm.id});
      }
      if (method === 'DELETE') {
        f.permissions = f.permissions.filter(p => p !== perm);
        return {status: 204};
      }
    }

    if (path === '/drive/v3/files' && method === 'POST') {
      const meta = JSON.parse(body.toString('utf8'));
      const f = this.add({name: meta.name, mimeType: meta.mimeType, parents: meta.parents, properties: meta.properties});
      return this.json(200, this.meta(f));
    }

    if ((m = /^\/drive\/v3\/files\/([^/]+)\/export$/.exec(path))) {
      const f = this.files.get(decodeURIComponent(m[1]!));
      if (!f?.exportData) return this.error(404, 'File not found', 'notFound');
      return {status: 200, headers: {'content-type': url.searchParams.get('mimeType')!}, body: f.exportData};
    }

    if ((m = /^\/drive\/v3\/files\/([^/]+)$/.exec(path))) {
      const f = this.files.get(decodeURIComponent(m[1]!));
      if (!f) return this.error(404, 'File not found', 'notFound');
      if (method === 'PATCH') {
        const patch = JSON.parse(body.toString('utf8'));
        if (patch.trashed) f.trashed = true;
        if (typeof patch.name === 'string') f.name = patch.name;
        const add = url.searchParams.get('addParents');
        const remove = url.searchParams.get('removeParents');
        if (add || remove) f.parents = [...f.parents.filter(p => !remove?.split(',').includes(p)), ...(add ? add.split(',') : [])];
        if (patch.trashed || patch.name !== undefined || add || remove) this.changes++;
        if (patch.contentHints?.thumbnail) f.thumbnail = Buffer.from(patch.contentHints.thumbnail.image, 'base64url');
        return this.json(200, {id: f.id});
      }
      if (url.searchParams.get('fields') === 'thumbnailLink') {
        return this.json(200, f.thumbnail ? {thumbnailLink: `${this.base}/thumb/${f.id}=s220`} : {});
      }
      if (url.searchParams.get('alt') !== 'media') return this.json(200, this.meta(f));
      if (!f.data) return this.error(403, 'Only files with binary content can be downloaded.', 'fileNotDownloadable');
      const range = /bytes=(\d+)-(\d*)/.exec(String(req.headers.range ?? ''));
      let start = 0;
      let end = f.data.length - 1;
      if (range) {
        start = Number(range[1]);
        if (range[2]) end = Math.min(Number(range[2]), end);
        if (start >= f.data.length) return {status: 416};
      }
      const slice = f.data.subarray(start, end + 1);
      if (this.cutDownloads > 0 && slice.length > 1) {
        this.cutDownloads--;
        return {status: -1, headers: {'content-length': String(slice.length)}, body: slice.subarray(0, Math.floor(slice.length / 2))};
      }
      return {status: range ? 206 : 200, headers: {'content-length': String(slice.length)}, body: slice};
    }

    if ((m = /^\/upload\/drive\/v3\/files(?:\/([^/]+))?$/.exec(path)) && url.searchParams.get('uploadType') === 'resumable') {
      const meta = JSON.parse(body.toString('utf8') || '{}');
      const fileId = m[1] ? decodeURIComponent(m[1]) : undefined;
      if (fileId && !this.files.has(fileId)) return this.error(404, 'File not found', 'notFound');
      const id = String(this.nextId++);
      this.sessions.set(id, {
        fileId,
        name: meta.name,
        parent: meta.parents?.[0],
        contentType: String(req.headers['x-upload-content-type']),
        total: Number(req.headers['x-upload-content-length']),
        data: Buffer.alloc(0),
      });
      return {status: 200, headers: {location: `${this.base}/session/${id}`}};
    }

    return this.error(404, `No route: ${method} ${path}`);
  }

  private handleSession(id: string, method: string, req: IncomingMessage, body: Buffer): Reply {
    const s = this.sessions.get(id);
    if (!s) return this.error(404, 'No such upload');
    if (method === 'DELETE') {
      this.sessions.delete(id);
      return {status: 499};
    }
    const range = String(req.headers['content-range'] ?? '');
    const stored = () => (s.data.length > 0 ? {range: `bytes=0-${s.data.length - 1}`} : undefined);
    if (/^bytes \*\/(\d+)$/.test(range) && body.length === 0) {
      if (s.data.length === s.total) return this.finish(id, s);
      return {status: 308, headers: stored()};
    }
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
    if (!m) return this.error(400, `Bad Content-Range: ${range}`);
    this.chunkPuts++;
    if (this.failChunks > 0 || this.failChunkNumbers.has(this.chunkPuts)) {
      this.failChunks = Math.max(0, this.failChunks - 1);
      return this.error(503, 'Backend Error', 'backendError');
    }
    if (Number(m[1]) !== s.data.length) return this.error(400, `Expected offset ${s.data.length}, got ${m[1]}`);
    s.data = Buffer.concat([s.data, body]);
    if (s.data.length === s.total) return this.finish(id, s);
    return {status: 308, headers: stored()};
  }

  /** files.create / files.update with uploadType=multipart: JSON metadata, then the content. */
  private handleMultipart(url: URL, method: string, req: IncomingMessage, body: Buffer): Reply {
    const m = /^\/upload\/drive\/v3\/files(?:\/([^/]+))?$/.exec(url.pathname);
    if (!m || (method !== 'POST' && method !== 'PATCH')) return this.error(404, `No route: ${method} ${url.pathname}`);
    const boundary = /boundary=([^;]+)/.exec(String(req.headers['content-type'] ?? ''))?.[1];
    if (!boundary) return this.error(400, 'Missing multipart boundary');
    const delim = Buffer.from(`--${boundary}`);
    const parts: {type: string; content: Buffer}[] = [];
    for (let at = body.indexOf(delim); ; ) {
      const next = body.indexOf(delim, at + delim.length);
      if (next < 0) break;
      const part = body.subarray(at + delim.length + 2, next - 2); // after CRLF, before CRLF
      const headEnd = part.indexOf('\r\n\r\n');
      const type = /content-type: *([^\r\n]+)/i.exec(part.subarray(0, headEnd).toString())?.[1] ?? '';
      parts.push({type, content: part.subarray(headEnd + 4)});
      at = next;
    }
    if (parts.length !== 2) return this.error(400, `Expected 2 parts, got ${parts.length}`);
    const meta = JSON.parse(parts[0]!.content.toString('utf8') || '{}');

    this.chunkPuts++;
    if (this.failChunks > 0 || this.failChunkNumbers.has(this.chunkPuts)) {
      this.failChunks = Math.max(0, this.failChunks - 1);
      return this.error(503, 'Backend Error', 'backendError');
    }
    const fileId = m[1] ? decodeURIComponent(m[1]) : undefined;
    if (fileId && !this.files.has(fileId)) return this.error(404, 'File not found', 'notFound');
    const reply = this.finish('', {fileId, name: meta.name, parent: meta.parents?.[0], contentType: parts[1]!.type, total: parts[1]!.content.length, data: Buffer.from(parts[1]!.content)});
    if (this.commitThenFail > 0) {
      this.commitThenFail--;
      return this.error(503, 'Backend Error', 'backendError');
    }
    return reply;
  }

  private finish(id: string, s: Session): Reply {
    this.sessions.delete(id);
    let f: FakeFile;
    if (s.fileId) {
      f = this.files.get(s.fileId)!;
      f.data = s.data;
      f.versions++;
      f.modifiedTime = new Date().toISOString();
    } else {
      f = this.add({name: s.name!, parents: [s.parent!], data: s.data, mimeType: s.contentType});
    }
    this.changes++;
    return this.json(200, this.meta(f));
  }
}
