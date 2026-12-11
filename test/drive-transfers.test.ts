import {createHash, randomBytes} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest';
import {Drive, isGoogleApp, quote, toItem} from '../electron/drive';
import {Pool, Transfers, collectUploads, safeSegment, uniquePath, type TransferEvent} from '../electron/transfers';
import {FakeDrive} from './fake-drive';

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  for (const end = Date.now() + ms; !check(); await sleep(10)) if (Date.now() > end) throw new Error('timed out');
}
const DOC = 'application/vnd.google-apps.document';

describe('pure helpers', () => {
  it('quotes values for Drive queries', () => {
    expect(quote("it's")).toBe("'it\\'s'");
    expect(quote('a\\b')).toBe("'a\\\\b'");
  });

  it('follows shortcuts and recognizes Google files', () => {
    const s = toItem({
      id: 's1',
      name: 'Skrót',
      mimeType: 'application/vnd.google-apps.shortcut',
      shortcutDetails: {targetId: 'f9', targetMimeType: 'application/vnd.google-apps.folder'},
    });
    expect(s).toMatchObject({id: 's1', targetId: 'f9', isFolder: true, isShortcut: true, size: null});
    expect(toItem({id: 'a', name: 'a.png', mimeType: 'image/png', size: '12'}).size).toBe(12);
    expect(isGoogleApp(DOC)).toBe(true);
    expect(isGoogleApp('application/vnd.google-apps.folder')).toBe(false);
    expect(isGoogleApp('image/png')).toBe(false);
  });

  it('turns Drive names into safe local names', () => {
    expect(safeSegment('a/b.png')).toBe('a_b.png');
    expect(safeSegment('..')).toBe('_');
    expect(safeSegment('a:b?.txt')).toBe('a_b_.txt');
    expect(safeSegment('name. ')).toBe('name');
    expect(safeSegment('CON.txt')).toBe('_CON.txt');
    expect(safeSegment('')).toBe('_');
  });

  it('halves a pool once per rate-limited wave and climbs back one place at a time', async () => {
    const pool = new Pool(8, true);
    const signal = new AbortController().signal;
    const leases = await Promise.all(Array.from({length: 8}, () => pool.acquire(signal)));
    for (const l of leases) pool.throttled(l!); // all eight refused together: one cut
    expect(pool.limit).toBe(4);
    pool.throttled((await pool.acquire(AbortSignal.abort())) ?? -1); // cancelled: nothing
    expect(pool.limit).toBe(4);
    for (let i = 0; i < 8; i++) pool.release();
    for (let i = 0; i < 4; i++) pool.succeeded();
    expect(pool.limit).toBe(5);
    for (let i = 0; i < 100; i++) pool.succeeded();
    expect(pool.limit).toBe(8); // never above max
    expect(new Pool(4).limit).toBe(4);
  });

  it('never reuses an existing or taken path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'av-unique-'));
    writeFileSync(join(dir, 'a.png'), 'x');
    const taken = new Set<string>();
    const first = uniquePath(join(dir, 'a.png'), taken);
    expect(first).toBe(join(dir, 'a (1).png'));
    taken.add(first);
    expect(uniquePath(join(dir, 'a.png'), taken)).toBe(join(dir, 'a (2).png'));
    rmSync(dir, {recursive: true});
  });
});

describe('against a fake Drive', () => {
  const fake = new FakeDrive();
  let drive: Drive;
  let events: TransferEvent[];
  let transfers: Transfers;
  let tmp: string;
  let token = 'good-token';
  let invalidations = 0;
  let forgotten = 0;

  const finished = () => events.filter(e => e.state === 'done' || e.state === 'error' || e.state === 'cancelled');

  beforeAll(async () => {
    await fake.start();
    drive = new Drive(
      {
        accessToken: async () => token,
        invalidate: () => {
          invalidations++;
          token = 'good-token';
        },
        forget: () => {
          forgotten++;
        },
      },
      fake.endpoints,
    );
  });
  afterAll(() => fake.stop());

  beforeEach(() => {
    fake.reset();
    events = [];
    transfers = new Transfers(drive, e => events.push(e), {chunkSize: 256 * 1024, backoff: () => 5});
    tmp = mkdtempSync(join(tmpdir(), 'av-drive-'));
    token = 'good-token';
    invalidations = 0;
    forgotten = 0;
  });

  it('lists places, quota, folders, shortcuts and "shared with me"', async () => {
    fake.drives.push({id: 'd1', name: 'Zespół'});
    const art = fake.folder('Grafika');
    fake.file('logo.png', 'png', art.id, 'image/png');
    fake.add({name: 'Skrót do grafiki', shortcutTarget: art.id});
    fake.file('gone.txt', 'x').trashed = true;
    fake.add({name: 'Od Ani', mimeType: 'application/vnd.google-apps.folder', parents: ['other'], sharedWithMe: true});

    expect((await drive.places()).map(p => [p.kind, p.id, p.name])).toEqual([
      ['my', 'root', 'Mój dysk'],
      ['shared', 'shared', 'Udostępnione dla mnie'],
      ['drive', 'd1', 'Zespół'],
    ]);
    expect(await drive.quota()).toEqual({usage: 1000, limit: 5497558138880});

    const root = await drive.listFolder('root');
    expect(root.items.map(i => [i.name, i.isFolder, i.isShortcut]).sort()).toEqual([
      ['Grafika', true, false],
      ['Skrót do grafiki', true, true],
    ]);
    const shortcut = root.items.find(i => i.isShortcut)!;
    expect((await drive.listFolder(shortcut.targetId)).items.map(i => [i.name, i.size])).toEqual([['logo.png', 3]]);
    expect((await drive.listFolder('shared')).items.map(i => i.name)).toEqual(['Od Ani']);
  });

  it('refreshes the token once after a 401', async () => {
    token = 'expired';
    await drive.listFolder('root');
    expect(invalidations).toBe(1);
  });

  it('drops a session that lacks Drive access', async () => {
    fake.scopeMissing = true;
    await expect(drive.listFolder('root')).rejects.toMatchObject({code: 'not_signed_in'});
    expect(forgotten).toBe(1);
  });

  it('uploads a big file in chunks and resumes after server errors', async () => {
    transfers = new Transfers(drive, e => events.push(e), {chunkSize: 256 * 1024, smallFile: 64 * 1024, backoff: () => 5});
    const data = randomBytes(1024 * 1024 + 123); // 5 chunks of 256 KiB
    writeFileSync(join(tmp, 'scene.blend'), data);
    fake.failChunkNumbers = new Set([2, 4]);
    const {done} = await transfers.upload('root', [join(tmp, 'scene.blend')]);
    await done;
    const stored = fake.children('root').find(f => f.name === 'scene.blend');
    expect(stored?.data && sha(stored.data)).toBe(sha(data));
    expect(events.at(-1)).toMatchObject({state: 'done', name: 'scene.blend', folderId: 'root', total: data.length});
    expect(events.some(e => e.state === 'running' && e.bytes > 0)).toBe(true);
    expect(fake.requests.multipart).toBeUndefined();
  });

  it('sends each small file in one request and looks up a busy folder once', async () => {
    const pack = fake.folder('pack');
    const old = fake.file('a0.txt', 'old', pack.id);
    mkdirSync(join(tmp, 'pack', 'nowy'), {recursive: true});
    const names = Array.from({length: 12}, (_, i) => `a${i}.txt`);
    for (const n of names) writeFileSync(join(tmp, 'pack', n), `data-${n}`);
    for (let i = 0; i < 5; i++) writeFileSync(join(tmp, 'pack', 'nowy', `b${i}.png`), randomBytes(500));

    const {done} = await transfers.upload('root', [join(tmp, 'pack')]);
    await done;
    expect(events.filter(e => e.state === 'error')).toEqual([]);

    expect(fake.children(pack.id).map(f => f.name).sort()).toEqual([...names, 'nowy'].sort());
    expect(old.versions).toBe(2); // same name: a new version, not a second file
    expect(old.data?.toString()).toBe('data-a0.txt');
    const nowy = fake.children(pack.id).find(f => f.name === 'nowy')!;
    expect(fake.children(nowy.id)).toHaveLength(5);
    expect(fake.children(nowy.id).find(f => f.name === 'b0.png')?.mimeType).toBe('image/png');
    // One request per file. Lookups: "pack" itself, its listing, and "nowy"; nothing inside the new folder.
    expect(fake.requests).toMatchObject({multipart: 17, list: 3});
    expect(fake.requests.session).toBeUndefined();
    expect(fake.requests.put).toBeUndefined();
  });

  it('runs more small uploads at once, and fewer when Google rate-limits', async () => {
    const dir = join(tmp, 'many');
    mkdirSync(dir);
    const names = Array.from({length: 30}, (_, i) => `s${i}.txt`);
    for (const n of names) writeFileSync(join(dir, n), n);
    fake.uploadDelayMs = 40;

    let run = await transfers.upload('root', [dir]);
    await run.done;
    expect(fake.peakUploading).toBe(8);

    fake.reset();
    events = [];
    fake.uploadDelayMs = 20;
    fake.maxUploading = 2;
    run = await transfers.upload('root', [dir]);
    await run.done;
    expect(events.filter(e => e.state === 'error')).toEqual([]);
    const folder = fake.children('root').find(f => f.name === 'many')!;
    expect(fake.children(folder.id).map(f => f.name).sort()).toEqual([...names].sort());
    expect(fake.throttled).toBeGreaterThan(0);
    // Halving at once and climbing back slowly keeps refusals well below one per file.
    expect(fake.throttled).toBeLessThan(names.length);
    expect(transfers.small.limit).toBeLessThanOrEqual(4);
  });

  it('does not send a file twice when the reply to it is lost', async () => {
    writeFileSync(join(tmp, 'note.txt'), 'hello');
    fake.commitThenFail = 1;
    const {done} = await transfers.upload('root', [join(tmp, 'note.txt')]);
    await done;
    expect(events.at(-1)).toMatchObject({state: 'done'});
    expect(fake.children('root').map(f => f.name)).toEqual(['note.txt']);
  });

  it('uploads folders into existing folders and versions files with the same name', async () => {
    const pack = fake.folder('pack');
    const readme = fake.file('readme.txt', 'old', pack.id);
    mkdirSync(join(tmp, 'pack', 'sfx'), {recursive: true});
    writeFileSync(join(tmp, 'pack', 'readme.txt'), 'new');
    writeFileSync(join(tmp, 'pack', 'sfx', 'a.wav'), randomBytes(1000));
    writeFileSync(join(tmp, 'pack', 'sfx', 'b.wav'), randomBytes(1000));
    writeFileSync(join(tmp, 'pack', 'empty.bin'), '');

    expect((await collectUploads([join(tmp, 'pack')])).map(f => f.name).sort()).toEqual([
      'pack/empty.bin',
      'pack/readme.txt',
      'pack/sfx/a.wav',
      'pack/sfx/b.wav',
    ]);
    const {done} = await transfers.upload('root', [join(tmp, 'pack')]);
    await done;
    expect(events.filter(e => e.state === 'error')).toEqual([]);

    // The existing "pack" folder is reused, "sfx" is created once, readme.txt gets a new version.
    expect(fake.children('root').map(f => f.name)).toEqual(['pack']);
    expect(fake.children(pack.id).map(f => f.name).sort()).toEqual(['empty.bin', 'readme.txt', 'sfx']);
    expect(readme.versions).toBe(2);
    expect(readme.data?.toString()).toBe('new');
    const sfx = fake.children(pack.id).find(f => f.name === 'sfx')!;
    expect(fake.children(sfx.id).map(f => f.name).sort()).toEqual(['a.wav', 'b.wav']);
    expect(fake.children(pack.id).find(f => f.name === 'empty.bin')?.data?.length).toBe(0);
  });

  it('gives up after too many failures and reports the error', async () => {
    writeFileSync(join(tmp, 'x.bin'), randomBytes(1000));
    fake.failChunks = 100;
    const {done} = await transfers.upload('root', [join(tmp, 'x.bin')]);
    await done;
    expect(events.at(-1)).toMatchObject({state: 'error'});
    expect(fake.children('root')).toEqual([]);
  });

  it('keeps a list of transfers for the manager and clears the finished ones', async () => {
    writeFileSync(join(tmp, 'a.txt'), 'aaa');
    const {ids, done} = await transfers.upload('root', [join(tmp, 'a.txt')]);
    await done;
    const [item] = transfers.list().items;
    expect(item).toMatchObject({id: ids[0], state: 'done', origin: 'app', path: join(tmp, 'a.txt'), bytes: 3, canRetry: false});
    expect(item!.startedAt).toBeTypeOf('number');
    expect(item!.finishedAt).toBeGreaterThanOrEqual(item!.startedAt!);
    expect(transfers.list().paused).toBe(false);
    expect(transfers.clearFinished()).toBe(1);
    expect(transfers.list().items).toEqual([]);
  });

  it('retries a failed upload as a new transfer', async () => {
    writeFileSync(join(tmp, 'b.txt'), 'bbb');
    fake.failChunks = 100;
    const {ids, done} = await transfers.upload('root', [join(tmp, 'b.txt')]);
    await done;
    expect(transfers.list().items[0]).toMatchObject({state: 'error', canRetry: true});
    expect(() => transfers.retryTransfer(12345)).toThrow(/ponowić/);

    fake.failChunks = 0;
    const again = transfers.retryTransfer(ids[0]!);
    expect(again).not.toBe(ids[0]);
    await waitFor(() => transfers.list().items.find(t => t.id === again)?.state === 'done');
    expect(transfers.list().items.map(t => t.id)).toEqual([again]); // the failed one is replaced
    expect(fake.children('root').map(f => f.data?.toString())).toEqual(['bbb']);
    expect(transfers.retryFailed()).toEqual([]);
  });

  it('groups the files of each chosen folder, and retries a folder as a whole', async () => {
    mkdirSync(join(tmp, 'Paczka', 'Pod'), {recursive: true});
    writeFileSync(join(tmp, 'Paczka', 'a.txt'), 'a');
    writeFileSync(join(tmp, 'Paczka', 'Pod', 'b.txt'), 'b');
    writeFileSync(join(tmp, 'osobno.txt'), 'c');
    fake.failChunks = 100;
    const {done} = await transfers.upload('root', [join(tmp, 'Paczka'), join(tmp, 'osobno.txt')]);
    await done;
    const items = transfers.list().items;
    const inFolder = items.filter(t => t.group);
    expect(inFolder).toHaveLength(2);
    expect(new Set(inFolder.map(t => t.group!.id)).size).toBe(1);
    expect(inFolder[0]!.group).toMatchObject({name: 'Paczka', path: join(tmp, 'Paczka')});
    expect(items.find(t => t.name === 'osobno.txt')!.group).toBeNull();

    fake.failChunks = 0;
    const groupId = inFolder[0]!.group!.id;
    expect(transfers.groupPath(groupId)).toBe(join(tmp, 'Paczka'));
    const again = transfers.retryGroup(groupId);
    expect(again).toHaveLength(2); // only the folder's files
    await waitFor(() => again.every(id => transfers.list().items.find(t => t.id === id)?.state === 'done'));
    expect(transfers.list().items.filter(t => again.includes(t.id)).every(t => t.group?.id === groupId)).toBe(true);
    expect(transfers.list().items.find(t => t.name === 'osobno.txt')!.state).toBe('error');
  });

  it('cancels a folder without touching other transfers', async () => {
    mkdirSync(join(tmp, 'F'));
    for (let i = 0; i < 6; i++) writeFileSync(join(tmp, 'F', `${i}.txt`), `${i}`);
    writeFileSync(join(tmp, 'solo.txt'), 'solo');
    transfers.setPaused(true);
    const {done} = await transfers.upload('root', [join(tmp, 'F'), join(tmp, 'solo.txt')]);
    const groupId = transfers.list().items.find(t => t.group)!.group!.id;
    expect(transfers.cancelGroup(groupId)).toBe(6);
    transfers.setPaused(false);
    await done;
    const items = transfers.list().items;
    expect(items.filter(t => t.group).every(t => t.state === 'cancelled')).toBe(true);
    expect(items.find(t => t.name === 'solo.txt')!.state).toBe('done');
  });

  it('marks Explorer uploads, which the manager does not retry', async () => {
    writeFileSync(join(tmp, 'c.txt'), 'ccc');
    fake.failChunks = 100;
    await expect(transfers.uploadFile({path: join(tmp, 'c.txt'), parentId: 'root', name: 'c.txt'})).rejects.toBeTruthy();
    expect(transfers.list().items[0]).toMatchObject({origin: 'explorer', state: 'error', canRetry: false});
  });

  it('pauses: nothing new starts, a big upload stops between chunks; resumes where it was', async () => {
    transfers = new Transfers(drive, e => events.push(e), {chunkSize: 256 * 1024, smallFile: 1024, backoff: () => 5});
    const big = randomBytes(1024 * 1024 + 7);
    writeFileSync(join(tmp, 'big.bin'), big);
    writeFileSync(join(tmp, 'small.txt'), 'small');
    fake.uploadDelayMs = 40;

    const first = await transfers.upload('root', [join(tmp, 'big.bin')]);
    await waitFor(() => fake.chunkPuts >= 1);
    expect(transfers.setPaused(true)).toBe(true);
    const second = await transfers.upload('root', [join(tmp, 'small.txt')]);
    await sleep(150); // the chunk under way lands
    const putsWhenPaused = fake.chunkPuts;
    await sleep(300);
    expect(fake.chunkPuts).toBe(putsWhenPaused);
    expect(putsWhenPaused).toBeLessThan(5);
    expect(transfers.list()).toMatchObject({paused: true});
    expect(fake.children('root')).toEqual([]);
    expect(events.some(e => e.state === 'running' && e.speed !== null && e.speed > 0)).toBe(true);

    transfers.setPaused(false);
    await Promise.all([first.done, second.done]);
    expect(sha(fake.children('root').find(f => f.name === 'big.bin')!.data!)).toBe(sha(big));
    expect(fake.children('root').find(f => f.name === 'small.txt')!.data!.toString()).toBe('small');
  });

  it('cancels everything queued or running, paused or not', async () => {
    for (const n of ['x', 'y', 'z']) writeFileSync(join(tmp, `${n}.txt`), n);
    transfers.setPaused(true);
    const {done} = await transfers.upload('root', ['x', 'y', 'z'].map(n => join(tmp, `${n}.txt`)));
    expect(transfers.cancelAll()).toBe(3);
    await done;
    expect(transfers.list().items.map(t => t.state)).toEqual(['cancelled', 'cancelled', 'cancelled']);
    expect(transfers.list().items.every(t => t.canRetry)).toBe(true);
    transfers.setPaused(false);
    expect(fake.children('root')).toEqual([]);
  });

  it('downloads files, folders and Google Docs; resumes; never overwrites', async () => {
    const big = randomBytes(700_000);
    const art = fake.folder('Grafika');
    const bigFile = fake.file('big.psd', big, art.id);
    const sub = fake.folder('a/b', art.id); // slash in a Drive name
    fake.file('small.png', 'png', sub.id);
    fake.file('same.txt', '1', art.id);
    fake.file('same.txt', '2', art.id); // Drive allows duplicate names
    fake.add({name: 'Notatki', mimeType: DOC, parents: [art.id], exportData: Buffer.from('docx-bytes')});
    fake.add({name: 'Ankieta', mimeType: 'application/vnd.google-apps.form', parents: [art.id]});
    fake.add({name: 'Skrót', shortcutTarget: bigFile.id, parents: [art.id]});
    mkdirSync(join(tmp, 'Grafika'));
    writeFileSync(join(tmp, 'Grafika', 'x'), 'existing folder with this name');
    fake.cutDownloads = 1;

    const {ids, skipped, done} = await transfers.download([art.id], tmp);
    await done;

    expect(events.filter(e => e.state === 'error')).toEqual([]);
    expect(skipped).toBe(2); // the form and the shortcut
    expect(ids.length).toBe(5);
    // "Grafika" already exists locally, so the download goes to "Grafika (1)".
    const out = join(tmp, 'Grafika (1)');
    expect(sha(readFileSync(join(out, 'big.psd')))).toBe(sha(big));
    expect(readFileSync(join(out, 'a_b', 'small.png'), 'utf8')).toBe('png');
    expect(readFileSync(join(out, 'Notatki.docx'), 'utf8')).toBe('docx-bytes');
    expect([readFileSync(join(out, 'same.txt'), 'utf8'), readFileSync(join(out, 'same (1).txt'), 'utf8')].sort()).toEqual(['1', '2']);
    expect(readdirSync(out).some(n => n.endsWith('.part'))).toBe(false);
  });

  it('downloads the target of a selected shortcut', async () => {
    const target = fake.file('model.glb', 'glb');
    const shortcut = fake.add({name: 'Skrót', shortcutTarget: target.id});
    const {done} = await transfers.download([shortcut.id], tmp);
    await done;
    expect(readFileSync(join(tmp, 'model.glb'), 'utf8')).toBe('glb');
  });

  it('cancels a queued download', async () => {
    const f = fake.file('a.bin', randomBytes(10));
    const {ids, done} = await transfers.download([f.id], tmp);
    transfers.cancel(ids[0]!);
    await done;
    expect(finished().at(-1)?.state).toBe('cancelled');
    expect(existsSync(join(tmp, 'a.bin'))).toBe(false);
  });

  it('reads the start of a file for previews', async () => {
    const f = fake.file('notes.txt', 'abcdefghij');
    expect(Buffer.from(await drive.read(f.id, 4)).toString()).toBe('abcd');
    const empty = fake.file('empty.txt', '');
    expect((await drive.read(empty.id, 4)).length).toBe(0);
  });

  it('creates folders and moves items to the trash', async () => {
    const created = await drive.createFolder('root', '  Nowy  ');
    expect(created).toMatchObject({name: 'Nowy', isFolder: true});
    await expect(drive.createFolder('root', '   ')).rejects.toThrow(/nazwę/);
    const keep = fake.file('keep.txt', 'k');
    expect(await drive.trash([created.id, 'missing'])).toBe(2);
    expect(fake.children('root').map(f => f.id)).toEqual([keep.id]);
    expect(fake.files.get(created.id)?.trashed).toBe(true); // in the trash, not deleted
  });

  it('maps missing files to a readable error', async () => {
    await expect(drive.item('nope')).rejects.toMatchObject({code: 'not_found'});
  });
});
