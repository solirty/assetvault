import {mkdtempSync, readFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest';
import {AssetCache} from '../electron/assets';
import {Drive, PROJECT_TEMPLATE, type DriveItem} from '../electron/drive';
import {FakeDrive} from './fake-drive';

const FOLDER = 'application/vnd.google-apps.folder';

describe('projects, sharing and the asset cache', () => {
  const fake = new FakeDrive();
  let drive: Drive;
  let cache: AssetCache;

  beforeAll(async () => {
    await fake.start();
    drive = new Drive({accessToken: async () => 'good-token', invalidate: () => {}, forget: () => {}}, fake.endpoints);
  });
  afterAll(() => fake.stop());
  beforeEach(() => {
    fake.reset();
    cache = new AssetCache(drive, mkdtempSync(join(tmpdir(), 'av-cache-')));
  });

  const item = (id: string): Promise<DriveItem> => drive.item(id);

  it('creates a project with the template folders and lists projects', async () => {
    const project = await drive.createProject('  Moja gra ');
    expect(project).toMatchObject({name: 'Moja gra', isFolder: true, isProject: true});
    expect(fake.children(project.id).map(f => [f.name, f.mimeType])).toEqual(PROJECT_TEMPLATE.map(n => [n, FOLDER]));
    expect(PROJECT_TEMPLATE).toEqual(['Modele', 'Animacje', 'Tekstury', 'Dźwięki', 'Muzyka', 'Grafika', 'Dokumenty']);

    // A project shared by someone else, and an ordinary folder that is not a project.
    fake.add({name: 'Gra Ani', mimeType: FOLDER, parents: ['other'], sharedWithMe: true, properties: {assetvaultProject: '1'}});
    fake.folder('Zwykły folder');
    expect((await drive.projects()).map(p => p.name)).toEqual(['Gra Ani', 'Moja gra']);
    await expect(drive.createProject('   ')).rejects.toThrow(/nazwę projektu/);
  });

  it('invites people with a role, changes roles and removes access', async () => {
    const project = await drive.createProject('Gra');
    await drive.invite(project.id, ' ola@example.com ', 'writer');
    await drive.invite(project.id, 'jan@example.com', 'reader');
    await expect(drive.invite(project.id, 'nie-adres', 'writer')).rejects.toThrow(/e-mail/);
    await expect(drive.invite(project.id, 'x@example.com', 'owner' as 'writer')).rejects.toThrow(/rola/);

    let members = await drive.members(project.id);
    expect(members.map(m => [m.email, m.role])).toEqual([
      ['ja@example.com', 'owner'],
      ['ola@example.com', 'writer'],
      ['jan@example.com', 'reader'],
    ]);
    const jan = members.find(m => m.email === 'jan@example.com')!;
    await drive.setRole(project.id, jan.id, 'writer');
    const ola = members.find(m => m.email === 'ola@example.com')!;
    await drive.removeMember(project.id, ola.id);
    members = await drive.members(project.id);
    expect(members.map(m => [m.email, m.role])).toEqual([
      ['ja@example.com', 'owner'],
      ['jan@example.com', 'writer'],
    ]);
  });

  it('stores thumbnails on Drive and reads them back', async () => {
    const model = fake.file('car.glb', 'glb');
    expect((await item(model.id)).hasThumbnail).toBe(false);
    expect(await drive.thumbnail(model.id)).toBeNull();
    await drive.setThumbnail(model.id, Buffer.from('png-bytes'));
    expect((await item(model.id)).hasThumbnail).toBe(true);
    expect((await drive.thumbnail(model.id))?.toString()).toBe('png-bytes');
  });

  it('serves a file by id and its relative resources by folder names', async () => {
    const project = fake.folder('Gra');
    const models = fake.folder('Modele', project.id);
    const textures = fake.folder('Tekstury', project.id);
    const sub = fake.folder('textures', models.id);
    const gltf = fake.file('car.gltf', '{"asset":{}}', models.id);
    fake.file('paint.png', 'paint', sub.id);
    fake.file('wheel.png', 'wheel', textures.id);

    const url = cache.url(project.id, ['Modele'], await item(gltf.id));
    expect(url).toMatch(/^avfile:\/\/r1\/Modele\/car\.gltf\?id=/);
    const main = await cache.resolve(url);
    expect(readFileSync(main.path, 'utf8')).toBe('{"asset":{}}');
    expect(main.contentType).toBe('model/gltf+json');

    // Relative references resolve the way three.js builds them from the model's URL.
    const rel = await cache.resolve(new URL('textures/paint.png', url).href);
    expect(readFileSync(rel.path, 'utf8')).toBe('paint');
    const up = await cache.resolve(new URL('../Tekstury/wheel.png', url).href);
    expect(readFileSync(up.path, 'utf8')).toBe('wheel');

    // Cached files keep the folder layout, so a dragged model still finds its textures.
    expect(rel.path).toBe(join(cache.dir, project.id, 'Modele', 'textures', 'paint.png'));
    expect(cache.localPath(new URL('textures/paint.png', url).href)).toBe(rel.path);
    expect(cache.localPath('avfile://r1/nie/ma.png')).toBeNull();
  });

  it('finds textures by name inside the project when a model points elsewhere', async () => {
    const project = fake.folder('Gra');
    const models = fake.folder('Modele', project.id);
    const textures = fake.folder('Tekstury', project.id);
    const deep = fake.folder('Drewno', textures.id);
    const fbx = fake.file('table.fbx', 'fbx', models.id);
    fake.file('Wood.PNG', 'wood in project', deep.id);
    fake.file('metal.png', 'metal outside the project'); // in My Drive root, not in the project
    fake.file('stone.jpg', 'stone jpg', textures.id);

    const url = cache.url(project.id, ['Modele'], await item(fbx.id));
    // An absolute path from the author's computer becomes a name next to the model.
    const wood = await cache.resolve(new URL('wood.png', url).href);
    expect(readFileSync(wood.path, 'utf8')).toBe('wood in project');
    await expect(cache.resolve(new URL('metal.png', url).href)).rejects.toMatchObject({code: 'not_found'});
    // Image with another extension is accepted.
    const stone = await cache.resolve(new URL('stone.png', url).href);
    expect(readFileSync(stone.path, 'utf8')).toBe('stone jpg');
  });

  it('downloads again when the file changes, and serves byte ranges', async () => {
    const project = fake.folder('Gra');
    const f = fake.file('step.wav', 'version-1', project.id);
    const url = cache.url(project.id, [], await item(f.id));
    const first = await cache.resolve(url);
    expect(readFileSync(first.path, 'utf8')).toBe('version-1');
    f.data = Buffer.from('version-two');
    const second = await cache.resolve(url);
    expect(readFileSync(second.path, 'utf8')).toBe('version-two');

    const res = await AssetCache.serve(second.path, 'audio/wav', 'bytes=8-10');
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe('bytes 8-10/11');
    expect(await res.text()).toBe('two');
    const whole = await AssetCache.serve(second.path, 'audio/wav', null);
    expect(whole.status).toBe(200);
    expect(await whole.text()).toBe('version-two');
  });

  it('handles requests end to end, including thumbnails and errors', async () => {
    const project = fake.folder('Gra');
    const f = fake.file('logo.png', 'png', project.id);
    const url = cache.url(project.id, [], await item(f.id));
    const ok = await cache.handle(new Request(url));
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('image/png');
    expect((await cache.handle(new Request('avfile://r99/x.png'))).status).toBe(404);
    expect((await cache.handle(new Request('avfile://thumbs/missing.png'))).status).toBe(404);
  });

  it('keeps the cache under its size limit', async () => {
    const project = fake.folder('Gra');
    const a = fake.file('a.bin', Buffer.alloc(1000), project.id);
    const b = fake.file('b.bin', Buffer.alloc(1000), project.id);
    const pa = (await cache.resolve(cache.url(project.id, [], await item(a.id)))).path;
    await new Promise(r => setTimeout(r, 20));
    const pb = (await cache.resolve(cache.url(project.id, [], await item(b.id)))).path;
    await cache.prune(1500);
    expect(existsSync(pa)).toBe(false);
    expect(existsSync(pb)).toBe(true);
  });
});
