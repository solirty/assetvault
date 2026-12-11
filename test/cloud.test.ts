/**
 * Projects in File Explorer, end to end: the real av-cloud helper (Windows cloud files API)
 * against the fake Drive. Skipped where the helper cannot run (not Windows, or not built:
 * `npm run native`).
 */
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, statSync} from 'node:fs';
import {appendFile, mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest';
import {CloudMount, isIgnored, type Mount} from '../electron/cloud';
import {Drive} from '../electron/drive';
import {Transfers, type TransferEvent} from '../electron/transfers';
import {FakeDrive, type FakeFile} from './fake-drive';

const EXE = join(__dirname, '..', 'native', 'av-cloud', 'target', 'release', 'av-cloud.exe');
const runs = process.platform === 'win32' && existsSync(EXE);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

it('ignores helper files programs write next to real ones', () => {
  for (const name of ['scena.blend1', 'scena.blend2', 'scena.blend@', '~$raport.docx', 'x.tmp', 'Thumbs.db', 'desktop.ini', '.~lock.a.odt#'])
    expect(isIgnored(`Modele\\${name}`), name).toBe(true);
  for (const name of ['scena.blend', 'postac.fbx', 'tekstura.png']) expect(isIgnored(`Modele\\${name}`), name).toBe(false);
});

describe.runIf(runs)('projects in File Explorer (cloud files)', () => {
  const fake = new FakeDrive();
  const temp = mkdtempSync(join(tmpdir(), 'av-cloud-'));
  const root = join(temp, 'AssetVault');
  let mounts: Mount[] = [];
  let savedRoot: string | null = null;
  let drive: Drive;
  let cloud: CloudMount;
  const transferEvents: TransferEvent[] = [];

  beforeAll(async () => {
    await fake.start();
    drive = new Drive({accessToken: async () => 'good-token', invalidate: () => {}, forget: () => {}}, fake.endpoints);
    cloud = new CloudMount(
      drive,
      {load: () => mounts, save: m => void (mounts = m)},
      {
        exe: EXE,
        account: () => 'vitest@local',
        version: '0.0.1',
        icon: '%SystemRoot%\\system32\\imageres.dll,-1043',
        stateDir: join(temp, 'state'),
        root,
        saveRoot: r => void (savedRoot = r),
        transfers: new Transfers(drive, e => transferEvents.push(e), {backoff: () => 1}),
        quietMs: 100,
        log: m => process.env.AV_DEBUG && console.log(m),
      },
    );
  });
  afterAll(async () => {
    await cloud.unmountAll();
    cloud.stop();
    await fake.stop();
    await rm(temp, {recursive: true, force: true});
  });
  beforeEach(() => fake.reset());

  /** Lets file events arrive, then waits for uploads. */
  const flush = async () => {
    await sleep(400);
    await cloud.settle();
  };
  const onDrive = (name: string, parent: string) => fake.children(parent).find(f => f.name === name);

  it('maps a project, serves files on open, follows Drive changes, moves and unmaps safely', {timeout: 60_000}, async () => {
    const project = fake.folder('Gra: demo'); // ':' is not allowed in Windows names
    const models = fake.folder('Modele', project.id);
    const model = fake.file('postac.bin', Buffer.alloc(300_000, 7), models.id);
    fake.file('stary.gltf', '{}', models.id);
    fake.file('dup.txt', 'jeden', project.id);
    fake.file('dup.txt', 'dwa', project.id);
    fake.add({name: 'Notatki', mimeType: 'application/vnd.google-apps.document', parents: [project.id]});

    const {mount, result} = await cloud.mount(await drive.item(project.id));
    expect(mount.path).toBe(join(root, 'Gra_ demo'));
    expect(result).toMatchObject({folders: 1, files: 4, added: 5, removed: 0, skipped: 1, pending: 0});
    expect(readdirSync(mount.path).sort()).toEqual(['Modele', 'dup (2).txt', 'dup.txt']);

    // Opening a placeholder downloads it (async read: this process answers Windows meanwhile).
    const local = join(mount.path, 'Modele', 'postac.bin');
    expect((await readFile(local)).equals(model.data!)).toBe(true);
    const dups = [await readFile(join(mount.path, 'dup.txt'), 'utf8'), await readFile(join(mount.path, 'dup (2).txt'), 'utf8')];
    expect(dups.sort()).toEqual(['dwa', 'jeden']);
    await flush();
    expect(fake.children(models.id)).toHaveLength(2); // reading uploads nothing

    // On Drive: a model changes, one file goes, one arrives.
    model.data = Buffer.alloc(1000, 9);
    model.modifiedTime = new Date(Date.now() + 1000).toISOString();
    onDrive('stary.gltf', models.id)!.trashed = true;
    fake.file('nowy.fbx', 'fbx', models.id);
    fake.changes++;
    await cloud.poll();
    expect(readdirSync(join(mount.path, 'Modele')).sort()).toEqual(['nowy.fbx', 'postac.bin']);
    expect((await readFile(local)).equals(model.data)).toBe(true);
    await cloud.poll(); // nothing changed: nothing to do
    expect(cloud.list()[0]).toMatchObject({isSyncing: false, error: null});

    // Moving the AssetVault folder: refused inside itself or onto a non-empty folder.
    await expect(cloud.relocate(mount.path)).rejects.toThrow(/obecnym folderze/);
    const busy = join(temp, 'zajety');
    mkdirSync(join(busy, 'AssetVault'), {recursive: true});
    await writeFile(join(busy, 'AssetVault', 'x.txt'), 'x');
    await expect(cloud.relocate(busy)).rejects.toThrow(/nie jest pusty/);

    // Moved: placeholders are recreated there.
    const moved = await cloud.relocate(join(temp, 'D'));
    const newRoot = join(temp, 'D', 'AssetVault');
    expect(moved).toMatchObject({root: newRoot, oldRoot: root, left: 0});
    expect(cloud.root).toBe(newRoot);
    expect(savedRoot).toBe(newRoot);
    expect(existsSync(root)).toBe(false);
    expect(readdirSync(join(mounts[0].path, 'Modele')).sort()).toEqual(['nowy.fbx', 'postac.bin']);
    expect((await readFile(join(mounts[0].path, 'Modele', 'postac.bin'))).equals(model.data)).toBe(true);

    // Unmapping removes what came from Drive; the AssetVault folder goes when it is empty.
    const {left} = await cloud.unmount(project.id);
    expect(left).toBe(0);
    expect(existsSync(newRoot)).toBe(false);
    expect(mounts).toEqual([]);
  });

  it('uploads saved and added files, keeps both versions on conflict, skips helper files', {timeout: 60_000}, async () => {
    const project = fake.folder('Gra');
    const models = fake.folder('Modele', project.id);
    const scene = fake.file('scena.blend', 'v1', models.id);
    const texture = fake.file('kamien.png', 'png-1', models.id);
    const {mount} = await cloud.mount(await drive.item(project.id));
    const dir = join(mount.path, 'Modele');
    expect(statSync(join(dir, 'scena.blend')).mode & 0o200).not.toBe(0); // editor: writable

    // A new file goes to Drive and becomes a synced placeholder.
    await writeFile(join(dir, 'postac.fbx'), 'fbx-1');
    await flush();
    const added = onDrive('postac.fbx', models.id)!;
    expect(added.data!.toString()).toBe('fbx-1');

    // Saving it again makes a new version of the same Drive file.
    await appendFile(join(dir, 'postac.fbx'), '+');
    await flush();
    expect(fake.files.get(added.id)!.data!.toString()).toBe('fbx-1+');
    expect(fake.files.get(added.id)!.versions).toBe(2);

    // Blender-style save of an opened file: write scena.blend@, keep the old file as
    // scena.blend1, rename.
    expect(await readFile(join(dir, 'scena.blend'), 'utf8')).toBe('v1');
    await writeFile(join(dir, 'scena.blend@'), 'v2');
    await rename(join(dir, 'scena.blend'), join(dir, 'scena.blend1'));
    await rename(join(dir, 'scena.blend@'), join(dir, 'scena.blend'));
    await flush();
    expect(fake.files.get(scene.id)!.data!.toString()).toBe('v2');
    expect(fake.children(models.id).map(f => f.name).sort()).toEqual(['kamien.png', 'postac.fbx', 'scena.blend']);

    // A new folder with a file goes up as a folder with that file.
    await mkdir(join(mount.path, 'Dźwięki'));
    await writeFile(join(mount.path, 'Dźwięki', 'krok.wav'), 'wav');
    await writeFile(join(mount.path, 'Dźwięki', '~$krok.tmp'), 'temp');
    await flush();
    const sounds = onDrive('Dźwięki', project.id)!;
    expect(fake.children(sounds.id).map(f => f.name)).toEqual(['krok.wav']);

    // Conflict: changed here and, before it was sent, by someone else on Drive.
    await appendFile(join(dir, 'kamien.png'), '-moje');
    texture.data = Buffer.from('png-2-ich');
    texture.modifiedTime = new Date(Date.now() + 5000).toISOString();
    fake.changes++;
    await cloud.poll(); // sync must not overwrite the unsent local change
    await flush();
    const names = fake.children(models.id).map(f => f.name);
    const conflict = names.find(n => n.startsWith('kamien (konflikt vitest '))!;
    expect(conflict).toMatch(/^kamien \(konflikt vitest \d{4}-\d\d-\d\d \d\d-\d\d\)\.png$/);
    expect(onDrive(conflict, models.id)!.data!.toString()).toBe('png-1-moje');
    expect(fake.files.get(texture.id)!.data!.toString()).toBe('png-2-ich');
    expect(await readFile(join(dir, conflict), 'utf8')).toBe('png-1-moje');
    expect(await readFile(join(dir, 'kamien.png'), 'utf8')).toBe('png-2-ich');

    // Unmapping after everything was sent leaves only the Blender backup (never uploaded).
    const {left} = await cloud.unmount(project.id);
    expect(readdirSync(dir)).toEqual(['scena.blend1']);
    expect(left).toBe(3); // scena.blend1 keeps Modele and the project folder
  });

  it('repeats renames and moves on Drive, inside a project, between projects and out of them', {timeout: 60_000}, async () => {
    const project = fake.folder('Gra');
    const models = fake.folder('Modele', project.id);
    const textures = fake.folder('Tekstury', project.id);
    const old = fake.folder('Stare', project.id);
    const hero = fake.file('a.fbx', 'hero', models.id);
    const stone = fake.file('t.png', 'stone', textures.id);
    const note = fake.file('s.txt', 'note', old.id);
    const leaving = fake.file('wyjdzie.bin', 'out', models.id);
    const other = fake.folder('Inna gra');
    const {mount} = await cloud.mount(await drive.item(project.id));
    const {mount: otherMount} = await cloud.mount(await drive.item(other.id));
    const p = (...parts: string[]) => join(mount.path, ...parts);

    await rename(p('Modele', 'a.fbx'), p('Modele', 'postac.fbx')); // rename
    await rename(p('Modele', 'postac.fbx'), p('Tekstury', 'postac.fbx')); // move
    await rename(p('Stare'), p('Archiwum')); // folder rename
    await mkdir(p('Nowe'));
    await rename(p('Tekstury', 't.png'), p('Nowe', 't.png')); // into a new local folder
    await rename(p('Nowe', 't.png'), p('Nowe', 'T.png')); // letter case only
    await flush();

    const file = (f: FakeFile) => fake.files.get(f.id)!;
    expect(file(hero)).toMatchObject({name: 'postac.fbx', parents: [textures.id]});
    expect(fake.files.get(old.id)!.name).toBe('Archiwum');
    expect(file(note).parents).toEqual([old.id]);
    const nowe = onDrive('Nowe', project.id)!;
    expect(file(stone)).toMatchObject({name: 'T.png', parents: [nowe.id]});
    expect([...fake.files.values()].filter(f => !f.trashed && f.data).length).toBe(4); // nothing re-uploaded

    // To another mapped project: moved there on Drive.
    await rename(p('Archiwum', 's.txt'), join(otherMount.path, 's.txt'));
    // Out of the projects: Windows downloads it first; Drive moves it to the trash.
    const outside = join(temp, 'poza.bin');
    await rename(p('Modele', 'wyjdzie.bin'), outside);
    await flush();
    expect(file(note).parents).toEqual([other.id]);
    expect(await readFile(outside, 'utf8')).toBe('out');
    expect(file(leaving).trashed).toBe(true);

    // Drive's change log now shows all of it: syncing changes nothing locally.
    await cloud.poll();
    expect(readdirSync(mount.path).sort()).toEqual(['Archiwum', 'Modele', 'Nowe', 'Tekstury']);
    expect(readdirSync(p('Tekstury'))).toEqual(['postac.fbx']);
    expect(readdirSync(p('Nowe'))).toEqual(['T.png']);
    expect(readdirSync(p('Archiwum'))).toEqual([]);
    expect(readdirSync(p('Modele'))).toEqual([]);
    expect(readdirSync(otherMount.path)).toEqual(['s.txt']);
    expect(await readFile(p('Tekstury', 'postac.fbx'), 'utf8')).toBe('hero');

    // The project folder's local name can change too; Drive keeps its name.
    await rename(mount.path, join(cloud.root, 'Moja gra'));
    await flush();
    expect(mounts.find(m => m.id === project.id)!.path).toBe(join(cloud.root, 'Moja gra'));
    expect(fake.files.get(project.id)!.name).toBe('Gra');
    await cloud.poll();
    expect(existsSync(mount.path)).toBe(false);

    expect((await cloud.unmount(project.id)).left).toBe(0);
    expect((await cloud.unmount(other.id)).left).toBe(0);
  });

  it('sends deletes to the Drive trash, keeps what someone changed, unmaps a deleted project', {timeout: 60_000}, async () => {
    const project = fake.folder('Gra');
    const models = fake.folder('Modele', project.id);
    const old = fake.folder('Stare', project.id);
    const gone = fake.file('usun.fbx', 'x', models.id);
    fake.file('a.txt', 'a', old.id);
    const saved = fake.file('zapis.txt', 'v1', models.id);
    const theirs = fake.file('ich.png', 'png-1', models.id);
    const keep = fake.file('zostaje.fbx', 'k', models.id);
    const other = fake.folder('Druga gra');
    const otherFile = fake.file('b.txt', 'b', other.id);
    const {mount} = await cloud.mount(await drive.item(project.id));
    const {mount: otherMount} = await cloud.mount(await drive.item(other.id));
    const p = (...parts: string[]) => join(mount.path, ...parts);
    const file = (f: FakeFile) => fake.files.get(f.id)!;

    await rm(p('Modele', 'usun.fbx'));
    await rm(p('Stare'), {recursive: true});
    // Some programs save by deleting the file and writing it again: that is a new version.
    await rm(p('Modele', 'zapis.txt'));
    await writeFile(p('Modele', 'zapis.txt'), 'v2');
    // Someone changed this one on Drive before it was deleted here: it stays, in their version.
    theirs.data = Buffer.from('png-2-ich');
    theirs.modifiedTime = new Date(Date.now() + 5000).toISOString();
    fake.changes++;
    await rm(p('Modele', 'ich.png'));
    await flush();
    await flush();

    expect(file(gone).trashed).toBe(true);
    expect(file(old).trashed).toBe(true);
    expect(file(saved).trashed).toBeFalsy();
    expect(file(saved).data!.toString()).toBe('v2');
    expect(file(theirs).trashed).toBeFalsy();
    expect(file(keep).trashed).toBeFalsy();
    expect(await readFile(p('Modele', 'ich.png'), 'utf8')).toBe('png-2-ich');
    await cloud.poll();
    expect(readdirSync(mount.path)).toEqual(['Modele']);
    expect(readdirSync(p('Modele')).sort()).toEqual(['ich.png', 'zapis.txt', 'zostaje.fbx']);

    // Unmapping deletes the local copies, never anything on Drive.
    const trashed = () => [...fake.files.values()].filter(f => f.trashed).length;
    const before = trashed();
    expect((await cloud.unmount(project.id)).left).toBe(0);
    await flush();
    expect(trashed()).toBe(before);

    // Deleting the project folder itself only unmaps it.
    await rm(otherMount.path, {recursive: true});
    await flush();
    expect(mounts.some(m => m.id === other.id)).toBe(false);
    expect(file(other).trashed).toBeFalsy();
    expect(file(otherFile).trashed).toBeFalsy();
    expect(cloud.hasMounts()).toBe(false);
  });

  it('sends several files at once; renames and deletes during an upload wait for it', {timeout: 60_000}, async () => {
    const project = fake.folder('Gra');
    const textures = fake.folder('Tekstury', project.id);
    const {mount} = await cloud.mount(await drive.item(project.id));
    const p = (...parts: string[]) => join(mount.path, ...parts);
    fake.uploadDelayMs = 400;

    const names = Array.from({length: 10}, (_, i) => `t${i}.png`);
    await Promise.all(names.map((n, i) => writeFile(p('Tekstury', n), `png-${i}`)));
    const started = Date.now();
    await flush();
    expect(fake.peakUploading).toBeGreaterThan(4); // small files: the wider lane
    expect(Date.now() - started).toBeLessThan(10 * 400); // one by one would take 4 s or more
    const sent = fake.children(textures.id);
    expect(sent.map(f => f.name).sort()).toEqual([...names].sort());
    expect(sent.find(f => f.name === 't3.png')!.data!.toString()).toBe('png-3');

    // Renamed while being sent: Drive gets it once, under the new name.
    await writeFile(p('Tekstury', 'nowa.png'), 'nowa');
    await sleep(300); // quiet time passed, upload under way
    await rename(p('Tekstury', 'nowa.png'), p('Tekstury', 'kamien.png'));
    // Deleted while being sent: it ends up in the Drive trash.
    await writeFile(p('Tekstury', 'zla.png'), 'zla');
    await sleep(300);
    await rm(p('Tekstury', 'zla.png'));
    await flush();
    await flush();
    const now = fake.children(textures.id).filter(f => !f.trashed).map(f => f.name);
    expect(now.filter(n => !names.includes(n))).toEqual(['kamien.png']);
    expect([...fake.files.values()].find(f => f.name === 'zla.png')?.trashed).toBe(true);
    await cloud.poll();
    expect(readdirSync(p('Tekstury')).sort()).toEqual([...names, 'kamien.png'].sort());
    expect((await cloud.unmount(project.id)).left).toBe(0);
  });

  it('queues every file of a folder added in Explorer at once', {timeout: 60_000}, async () => {
    const project = fake.folder('Gra');
    const {mount} = await cloud.mount(await drive.item(project.id));
    fake.listDelayMs = 80; // each lookup by name takes a while, as over a network
    fake.uploadDelayMs = 50;
    transferEvents.length = 0;

    const names = {'': ['opis.txt'], Tekstury: Array.from({length: 12}, (_, i) => `t${i}.png`), 'Tekstury\\Stare': ['a.png', 'b.png'], Dzwieki: Array.from({length: 10}, (_, i) => `s${i}.wav`)};
    const pack = join(mount.path, 'Paczka');
    await mkdir(join(pack, 'Tekstury', 'Stare'), {recursive: true});
    await mkdir(join(pack, 'Dzwieki'));
    const all = Object.entries(names).flatMap(([dir, list]) => list.map(n => join(pack, dir, n)));
    await Promise.all(all.map((f, i) => writeFile(f, `plik-${i}`)));
    await flush();

    // Every file was queued before the first one finished: the totals were right from the start.
    const firstDone = transferEvents.findIndex(e => e.state === 'done');
    const queuedBefore = new Set(transferEvents.slice(0, firstDone).filter(e => e.state === 'queued').map(e => e.id));
    expect(firstDone).toBeGreaterThan(0);
    expect(queuedBefore.size).toBe(all.length);
    expect(transferEvents.filter(e => e.state === 'error')).toEqual([]);
    expect(new Set(transferEvents.filter(e => e.state === 'done').map(e => e.id)).size).toBe(all.length); // each sent once
    // One row in the transfer manager for the whole folder.
    expect(new Set(transferEvents.map(e => e.group?.id)).size).toBe(1);
    expect(transferEvents[0]!.group).toMatchObject({name: 'Paczka', path: pack});

    const packOnDrive = onDrive('Paczka', project.id)!;
    expect(fake.children(packOnDrive.id).map(f => f.name).sort()).toEqual(['Dzwieki', 'Tekstury', 'opis.txt']);
    const textures = onDrive('Tekstury', packOnDrive.id)!;
    expect(fake.children(textures.id).map(f => f.name).sort()).toEqual([...names.Tekstury, 'Stare'].sort());
    expect(fake.children(onDrive('Stare', textures.id)!.id).map(f => f.data!.toString()).sort()).toEqual(['plik-13', 'plik-14']);
    expect(fake.children(onDrive('Dzwieki', packOnDrive.id)!.id)).toHaveLength(10);
  });

  it('tells which files take space on this computer', {timeout: 30_000}, async () => {
    const project = fake.folder('Gra');
    const models = fake.folder('Modele', project.id);
    const hero = fake.file('postac.fbx', Buffer.alloc(200_000, 1), models.id);
    const rock = fake.file('kamien.fbx', Buffer.alloc(50_000, 2), models.id);
    const {mount} = await cloud.mount(await drive.item(project.id));
    const p = (...parts: string[]) => join(mount.path, ...parts);
    expect(await cloud.localUse(project.id)).toEqual({files: {}, folders: {}, bytes: 0, count: 0});

    await readFile(p('Modele', 'postac.fbx')); // opening downloads it
    const use = await cloud.localUse(project.id);
    expect(use.files).toEqual({[hero.id]: {state: 'local', bytes: 200_000}});
    expect(use.folders).toEqual({[models.id]: {bytes: 200_000, count: 1}});
    expect([use.bytes, use.count]).toEqual([200_000, 1]);
    expect(use.files[rock.id]).toBeUndefined();

    // "Free up space" in Explorer (the Unpinned attribute): back to cloud only.
    execFileSync('attrib', ['+U', p('Modele', 'postac.fbx')]);
    for (let i = 0; i < 40 && (await cloud.localUse(project.id)).count > 0; i++) await sleep(100);
    expect((await cloud.localUse(project.id)).count).toBe(0);
    expect(statSync(p('Modele', 'postac.fbx')).size).toBe(200_000);
    expect((await cloud.unmount(project.id)).left).toBe(0);
  });

  it('maps again after the app closed while mapping: takes back its placeholders, adds and removes the rest', {timeout: 60_000}, async () => {
    const project = fake.folder('Przerwany');
    const models = fake.folder('Modele', project.id);
    fake.file('a.fbx', 'aaa', models.id);
    const gone = fake.file('b.fbx', 'bbb', models.id);
    fake.file('opis.txt', 'opis', project.id);
    const {mount} = await cloud.mount(await drive.item(project.id));
    const state = join(temp, 'state', `${project.id}.json`);

    // The app closed before the mapping recorded what it made; Drive changed meanwhile.
    await rm(state);
    gone.trashed = true;
    fake.file('nowy.png', 'png', models.id);
    await writeFile(join(mount.path, 'moje.txt'), 'zapisane tutaj'); // the user's own file stays
    const r = await cloud.repair(project.id);
    expect(r.swept).toBe(1); // b.fbx: nothing on Drive needs it
    expect(readdirSync(join(mount.path, 'Modele')).sort()).toEqual(['a.fbx', 'nowy.png']);
    expect(await readFile(join(mount.path, 'Modele', 'a.fbx'), 'utf8')).toBe('aaa'); // still served from Drive
    await flush();
    expect(Object.keys(JSON.parse(await readFile(state, 'utf8'))).sort()).toEqual(['Modele', 'Modele\\a.fbx', 'Modele\\nowy.png', 'moje.txt', 'opis.txt']);
    expect(onDrive('moje.txt', project.id)?.data?.toString()).toBe('zapisane tutaj');
    expect(fake.children(models.id).map(f => f.name).sort()).toEqual(['a.fbx', 'nowy.png']); // nothing duplicated

    // The record of the mapping is lost too: mapping again takes the same folder, not "(2)".
    await rm(state);
    mounts = mounts.filter(m => m.id !== project.id);
    const again = await cloud.mount(await drive.item(project.id));
    expect(again.mount.path).toBe(mount.path);
    expect(readdirSync(cloud.root).filter(n => n.startsWith('Przerwany'))).toEqual(['Przerwany']);

    const {left} = await cloud.unmount(project.id);
    expect(left).toBe(0); // everything was ours again, so everything went
    expect(existsSync(mount.path)).toBe(false);
  });

  it('keeps a viewer read-only and uploads nothing', {timeout: 30_000}, async () => {
    const project = fake.add({name: 'Cudzy', mimeType: 'application/vnd.google-apps.folder', parents: ['other'], readOnly: true});
    const file = fake.add({name: 'model.fbx', parents: [project.id], data: Buffer.from('x'), readOnly: true}) as FakeFile;
    const {mount} = await cloud.mount(await drive.item(project.id));
    expect(statSync(join(mount.path, 'model.fbx')).mode & 0o200).toBe(0);
    await writeFile(join(mount.path, 'moje.txt'), 'lokalnie');
    await rename(join(mount.path, 'model.fbx'), join(mount.path, 'inna.fbx'));
    await flush();
    expect(fake.children(project.id).map(f => f.name)).toEqual([file.name]);
    const {left} = await cloud.unmount(project.id);
    expect(left).toBe(1); // the project folder stays: moje.txt is in it
  });
});
