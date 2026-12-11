import {app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, protocol, safeStorage, shell, Tray, type IpcMainEvent, type IpcMainInvokeEvent} from 'electron';
import {createHash} from 'node:crypto';
import {existsSync, readdirSync} from 'node:fs';
import {mkdir, rename, unlink, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {AssetCache, SCHEME} from './assets';
import {CloudMount} from './cloud';
import {Auth} from './auth';
import {ConfigStore, isConfigured, SessionStore} from './config';
import {other, serialize} from './errors';
import {Drive, type DriveItem, type Role} from './drive';
import {Transfers} from './transfers';
import {RELEASES_URL, Updates} from './updates';
import {ProgressTracker, formatCounts, formatEstimate} from '../src/progress';

const DEV_URL = process.env.VITE_DEV_SERVER_URL;

// ---------------------------------------------------------------------------
// Services
// ---------------------------------------------------------------------------

let config: ConfigStore;
let auth: Auth;
let drive: Drive;
let transfers: Transfers;
let assets: AssetCache;
let cloud: CloudMount;
let updates: Updates;
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
/** Set when the app really quits; until then closing the window may only hide it. */
let quitting = false;
let trayHintShown = false;
/** Started at Windows sign-in: stay in the tray until the user opens the window. */
const startHidden = process.argv.includes('--hidden');

// Filled in by scripts/build-electron.mjs; empty when no client was built in.
declare const __BUILT_IN_CLIENT_ID__: string;
declare const __BUILT_IN_CLIENT_SECRET__: string;
const BUILT_IN_CLIENT =
  typeof __BUILT_IN_CLIENT_ID__ === 'string' && __BUILT_IN_CLIENT_ID__ && typeof __BUILT_IN_CLIENT_SECRET__ === 'string'
    ? {clientId: __BUILT_IN_CLIENT_ID__, clientSecret: __BUILT_IN_CLIENT_SECRET__}
    : null;

function initServices(): void {
  const dir = app.getPath('userData');
  config = new ConfigStore(dir, BUILT_IN_CLIENT);
  auth = new Auth(new SessionStore(dir, safeStorage));
  drive = new Drive({
    accessToken: () => auth.accessToken(config.get()),
    invalidate: () => auth.invalidate(),
    forget: () => auth.forget(),
  });
  transfers = new Transfers(drive, event => {
    mainWindow?.webContents.send('av:transfer', event);
    progress.update(event);
    showProgressInTray();
  });
  assets = new AssetCache(drive, join(app.getPath('userData'), 'cache'));
  const helper = app.isPackaged
    ? join(process.resourcesPath, 'av-cloud.exe')
    : join(__dirname, '..', 'native', 'av-cloud', 'target', 'release', 'av-cloud.exe');
  cloud = new CloudMount(
    drive,
    {
      load: () => config.get().mounts,
      save: mounts => {
        config.update(c => {
          c.mounts = mounts;
        });
      },
    },
    {
      exe: helper,
      account: () => config.get().email ?? 'konto',
      version: app.getVersion(),
      icon: `${process.execPath},0`,
      stateDir: join(app.getPath('userData'), 'cloud'),
      transfers,
      onLocalChange: () => mainWindow?.webContents.send('av:cloud-local'),
      notify: (title, body) => {
        if (Notification.isSupported()) new Notification({title, body, icon: appIcon(64)}).show();
      },
      root: config.get().cloudRoot ?? undefined,
      saveRoot: root => {
        config.update(c => {
          c.cloudRoot = root;
        });
      },
      log: message => console.log(message),
    },
  );
}

function snapshot() {
  const c = config.get();
  return {
    configured: isConfigured(c),
    clientId: c.clientId,
    signedIn: isConfigured(c) && auth.hasSession(),
    email: c.email,
  };
}

const s = (v: unknown) => (typeof v === 'string' ? v : '');
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

type Handler = (args: Record<string, unknown>) => unknown;

const handlers: Record<string, Handler> = {
  snapshot: () => snapshot(),

  updateStatus: () => updates.get(),

  checkForUpdates: () => updates.check(),

  /** Everything the settings window shows that is not in the snapshot. */
  settings: async () => ({
    version: app.getVersion(),
    releasesUrl: RELEASES_URL,
    // In development the entry would start Electron itself, not AssetVault.
    canOpenAtLogin: app.isPackaged && process.platform !== 'linux',
    openAtLogin: app.getLoginItemSettings({args: ['--hidden']}).openAtLogin,
    cache: await assets.usage(),
    dataDir: app.getPath('userData'),
  }),

  setOpenAtLogin: ({value}) => {
    if (!app.isPackaged) throw other('Uruchamianie z systemem działa tylko w zainstalowanej aplikacji.');
    app.setLoginItemSettings({openAtLogin: value === true, args: ['--hidden']});
    updateTray(); // the tray menu shows the same option
    return app.getLoginItemSettings({args: ['--hidden']}).openAtLogin;
  },

  clearCache: () => assets.clear(),

  openDataDir: async () => {
    const error = await shell.openPath(app.getPath('userData'));
    if (error) throw other(error);
  },

  installUpdate: () => {
    quitting = true; // closing the window must not just hide it in the tray
    updates.install();
  },

  saveOAuthClient: ({clientId, clientSecret}) => {
    const id = s(clientId).trim();
    if (!id.endsWith('.apps.googleusercontent.com')) {
      throw other('Identyfikator klienta kończy się na .apps.googleusercontent.com. Skopiuj go z konsoli Google Cloud.');
    }
    if (!s(clientSecret).trim()) throw other('Wpisz tajny klucz klienta.');
    config.update(c => {
      c.clientId = id;
      c.clientSecret = s(clientSecret).trim();
    });
    return snapshot();
  },

  signIn: async () => {
    const email = await auth.signIn(config.get(), url => shell.openExternal(url));
    config.update(c => {
      c.email = email;
    });
    mainWindow?.focus();
    return snapshot();
  },

  cancelSignIn: () => auth.cancel(),

  signOut: async () => {
    // Mapped folders belong to this account; placeholders without it would only show errors.
    await cloud.unmountAll();
    updateTray();
    await auth.signOut();
    config.update(c => {
      c.email = null;
    });
    return snapshot();
  },

  places: () => drive.places(),

  quota: () => drive.quota(),

  listFolder: ({folderId}) => drive.listFolder(s(folderId)),

  createFolder: ({parentId, name}) => drive.createFolder(s(parentId), s(name)),

  trash: ({ids}) => drive.trash(strings(ids)),

  readFile: ({id, maxBytes}) => drive.read(s(id), Number(maxBytes) || 1),

  upload: async ({folderId, paths}) => (await transfers.upload(s(folderId), strings(paths))).ids,

  download: async ({ids, destDir}) => {
    if (!s(destDir)) throw other('Wybierz folder docelowy.');
    const {ids: jobs, skipped} = await transfers.download(strings(ids), s(destDir));
    return {count: jobs.length, skipped};
  },

  cancelTransfer: ({id}) => transfers.cancel(Number(id)),

  // ---- Transfer manager ----

  transfers: () => transfers.list(),

  cancelAllTransfers: () => transfers.cancelAll(),

  setTransfersPaused: ({paused}) => {
    const now = transfers.setPaused(paused === true);
    showProgressInTray();
    return now;
  },

  retryTransfer: ({id}) => transfers.retryTransfer(Number(id)),

  retryFailedTransfers: () => transfers.retryFailed(),

  clearFinishedTransfers: () => transfers.clearFinished(),

  cancelTransferGroup: ({id}) => transfers.cancelGroup(Number(id)),

  retryTransferGroup: ({id}) => transfers.retryGroup(Number(id)),

  /** Opens a folder row's local folder (for a download not started yet: where it will be). */
  openTransferGroup: async ({id}) => {
    const path = transfers.groupPath(Number(id));
    if (!path) throw other('Nie ma już tego folderu na liście.');
    const target = existsSync(path) ? path : dirname(path);
    if (!existsSync(target)) throw other('Tego folderu nie ma już na dysku.');
    const error = await shell.openPath(target);
    if (error) throw other(`Nie udało się otworzyć folderu: ${error}`);
  },

  /** Opens a downloaded file, or shows a transfer's file in Explorer (its folder if it is gone). */
  openTransfer: async ({id, reveal}) => {
    const t = transfers.pathOf(Number(id));
    if (!t) throw other('Nie ma już tego transferu na liście.');
    if (reveal !== true) {
      if (t.kind !== 'download' || t.state !== 'done' || !existsSync(t.path)) throw other('Tego pliku nie ma na dysku.');
      const error = await shell.openPath(t.path);
      if (error) throw other(`Nie udało się otworzyć pliku: ${error}`);
      return;
    }
    if (existsSync(t.path)) shell.showItemInFolder(t.path);
    else if (existsSync(dirname(t.path))) await shell.openPath(dirname(t.path));
    else throw other('Tego pliku ani jego folderu nie ma już na dysku.');
  },

  pickFiles: async () => {
    const r = await dialog.showOpenDialog(mainWindow!, {title: 'Wybierz pliki do wysłania', properties: ['openFile', 'multiSelections']});
    return r.canceled ? [] : r.filePaths;
  },

  pickFolders: async () => {
    const r = await dialog.showOpenDialog(mainWindow!, {
      title: 'Wybierz foldery do wysłania',
      properties: ['openDirectory', 'multiSelections'],
    });
    return r.canceled ? [] : r.filePaths;
  },

  pickDestination: async () => {
    const r = await dialog.showOpenDialog(mainWindow!, {
      title: 'Wybierz folder, do którego pobrać',
      properties: ['openDirectory', 'createDirectory'],
    });
    return r.canceled ? null : (r.filePaths[0] ?? null);
  },

  projects: () => drive.projects(),

  createProject: ({name}) => drive.createProject(s(name)),

  members: ({fileId}) => drive.members(s(fileId)),

  invite: ({fileId, email, role}) => drive.invite(s(fileId), s(email), s(role) as Role),

  setRole: ({fileId, permissionId, role}) => drive.setRole(s(fileId), s(permissionId), s(role) as Role),

  removeMember: ({fileId, permissionId}) => drive.removeMember(s(fileId), s(permissionId)),

  assetUrl: ({rootId, folders, id, name}) => assets.url(s(rootId), strings(folders), {targetId: s(id), name: s(name)} as DriveItem),

  /** A cached or Drive-provided thumbnail, or null when none exists yet. */
  thumb: async ({id, version, hasThumbnail}) => {
    const key = thumbKey(s(id), s(version));
    const path = assets.thumbPath(key);
    if (existsSync(path)) return assets.thumbUrl(key);
    if (!hasThumbnail) return null;
    const png = await drive.thumbnail(s(id)).catch(() => null);
    if (!png) return null;
    await mkdir(dirname(path), {recursive: true});
    await writeFile(path, png);
    return assets.thumbUrl(key);
  },

  /** Saves a thumbnail rendered in the page and, when allowed, stores it on Drive for everyone. */
  putThumb: async ({id, version, dataUrl, upload}) => {
    const data = s(dataUrl);
    if (!data.startsWith('data:image/png;base64,')) throw other('Nieprawidłowa miniatura.');
    const png = Buffer.from(data.slice(data.indexOf(',') + 1), 'base64');
    if (png.length > 2 * 1024 * 1024) throw other('Miniatura jest za duża.');
    const key = thumbKey(s(id), s(version));
    const path = assets.thumbPath(key);
    await mkdir(dirname(path), {recursive: true});
    await writeFile(path, png);
    if (upload === true) await drive.setThumbnail(s(id), png).catch(err => console.warn('Miniatura na Dysku:', err));
    return assets.thumbUrl(key);
  },

  cloudStatus: () => ({isSupported: CloudMount.isSupported(), root: cloud.root, mounts: cloud.list()}),

  /** Maps a project to ~/AssetVault as OneDrive-style placeholders and opens it in Explorer. */
  cloudMount: ({id}) =>
    whileMapping(async () => {
      const {mount, result} = await cloud.mount(await drive.item(s(id)));
      void shell.openPath(mount.path);
      return result;
    }),

  /** Maps a project again: takes back what an interrupted mapping left and fixes the rest. */
  cloudRepair: ({id}) =>
    whileMapping(async () => {
      const result = await cloud.repair(s(id));
      const mount = cloud.list().find(m => m.id === s(id));
      if (mount) void shell.openPath(mount.path);
      return result;
    }),

  /** Which files of a mapped project take space on this computer. */
  cloudLocalUse: ({id}) => cloud.localUse(s(id)),

  /** Opens a mapped project in Explorer and checks Drive for changes in the background. */
  cloudOpen: async ({id}) => {
    const mount = cloud.list().find(m => m.id === s(id));
    if (!mount) throw other('Ten projekt nie jest zmapowany.');
    const error = await shell.openPath(mount.path);
    if (error) throw other(error);
    void cloud.sync(mount.id).catch(err => console.log(`Synchronizacja ${mount.name}: ${(err as Error).message}`));
  },

  cloudOpenRoot: async () => {
    await mkdir(cloud.root, {recursive: true});
    const error = await shell.openPath(cloud.root);
    if (error) throw other(error);
  },

  /** Asks where the AssetVault folder should live and moves the mapped projects there. */
  cloudRelocate: async () => {
    const r = await dialog.showOpenDialog(mainWindow!, {
      title: 'Wybierz, gdzie ma być folder AssetVault',
      defaultPath: dirname(cloud.root),
      buttonLabel: 'Wybierz',
      properties: ['openDirectory', 'createDirectory'],
    });
    const parent = r.canceled ? null : (r.filePaths[0] ?? null);
    if (!parent) return null;
    const result = await cloud.relocate(parent);
    updateTray();
    return result;
  },

  cloudUnmount: async ({id}) => {
    const result = await cloud.unmount(s(id));
    updateTray();
    return result;
  },

  openExternal: async ({url}) => {
    const u = new URL(s(url));
    if (u.protocol !== 'https:') throw other('Można otwierać tylko adresy https.');
    await shell.openExternal(u.toString());
  },
};

const thumbKey = (id: string, version: string) => `${id}-${createHash('sha1').update(version).digest('hex').slice(0, 12)}`;

/** Only our own page may call the backend. */
function isTrustedSender(event: IpcMainInvokeEvent | IpcMainEvent): boolean {
  const url = event.senderFrame?.url ?? '';
  return DEV_URL ? url.startsWith(DEV_URL) : url.startsWith('file://');
}

ipcMain.handle('av:invoke', async (event, command: unknown, args: unknown) => {
  if (!isTrustedSender(event)) return {ok: false, error: {code: 'other', message: 'Odrzucono żądanie.'}};
  const handler = typeof command === 'string' && Object.hasOwn(handlers, command) ? handlers[command] : undefined;
  if (!handler) return {ok: false, error: {code: 'other', message: `Nieznane polecenie: ${String(command)}`}};
  try {
    return {ok: true, data: await handler((args ?? {}) as Record<string, unknown>)};
  } catch (err) {
    return {ok: false, error: serialize(err)};
  }
});

// Drag cached files out of the window into a game engine, Blender or File Explorer.
ipcMain.on('av:drag', (event, urls: unknown) => {
  if (!isTrustedSender(event)) return;
  const files = strings(urls)
    .map(u => assets.localPath(u))
    .filter((p): p is string => p !== null && existsSync(p))
    .filter((p, i, all) => all.indexOf(p) === i);
  if (files.length === 0) return;
  const icon = appIcon(48);
  event.sender.startDrag(files.length > 1 ? {file: files[0], files, icon} : {file: files[0], icon});
});

// Files from Drive for the viewers; must be registered before the app is ready.
protocol.registerSchemesAsPrivileged([
  {scheme: SCHEME, privileges: {standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true}},
]);

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

function appIcon(size: number): Electron.NativeImage {
  const path = [join(__dirname, '..', 'dist', 'icon.png'), join(__dirname, '..', 'public', 'icon.png')].find(existsSync);
  return path ? nativeImage.createFromPath(path).resize({width: size}) : nativeImage.createEmpty();
}

function showWindow(): void {
  if (!mainWindow) return createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

const progress = new ProgressTracker();
let trayTipTimer: ReturnType<typeof setInterval> | null = null;

/** The tray icon's tooltip says what is being sent and how long it takes (Explorer uploads run hidden). */
function showProgressInTray(): void {
  const update = () => {
    const s = progress.summary();
    const busy = s.uploads + s.downloads > 0;
    // Windows cuts tooltips at 127 characters.
    const when = transfers.isPaused ? 'wstrzymano' : formatEstimate(s);
    tray?.setToolTip(busy ? `AssetVault\n${formatCounts(s)}\n${when}`.slice(0, 127) : 'AssetVault');
    if (!busy && trayTipTimer) {
      clearInterval(trayTipTimer);
      trayTipTimer = null;
    }
  };
  if (!trayTipTimer) {
    update();
    trayTipTimer = setInterval(update, 1000); // also moves the estimate when progress stalls
  }
}

/** Mappings under way: the tray icon is there meanwhile, so closing the window does not cut one short. */
let mapping = 0;

async function whileMapping<T>(work: () => Promise<T>): Promise<T> {
  mapping++;
  updateTray();
  try {
    return await work();
  } finally {
    mapping--;
    updateTray();
  }
}

/** The tray icon exists while projects are mapped: the app must keep running for Explorer. */
function updateTray(): void {
  if (!CloudMount.isSupported() || (!cloud.hasMounts() && mapping === 0)) {
    tray?.destroy();
    tray = null;
    return;
  }
  if (!tray) {
    tray = new Tray(appIcon(16));
    tray.setToolTip('AssetVault');
    tray.on('click', showWindow);
  }
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {label: 'Otwórz AssetVault', click: showWindow},
      {label: 'Pokaż projekty w Eksploratorze', click: () => void shell.openPath(cloud.root)},
      {label: 'Sprawdź zmiany na Dysku', click: () => void cloud.syncAll()},
      {type: 'separator'},
      {
        label: 'Uruchamiaj razem z Windows',
        type: 'checkbox',
        checked: app.getLoginItemSettings({args: ['--hidden']}).openAtLogin,
        click: item => app.setLoginItemSettings({openAtLogin: item.checked, args: ['--hidden']}),
      },
      {type: 'separator'},
      {
        label: 'Zakończ AssetVault',
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ]),
  );
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 780,
    minWidth: 860,
    minHeight: 560,
    title: 'AssetVault',
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  const hidden = startHidden && !trayHintShown && cloud.hasMounts();
  mainWindow.once('ready-to-show', () => {
    if (!hidden) mainWindow?.show();
  });

  // While projects are mapped, Explorer needs the app to fetch files: closing only hides it.
  mainWindow.on('close', e => {
    if (quitting || !tray) return;
    e.preventDefault();
    mainWindow?.hide();
    if (!trayHintShown) {
      trayHintShown = true;
      tray.displayBalloon({
        title: 'AssetVault działa w tle',
        content: 'Pliki projektów w Eksploratorze pobierają się, dopóki AssetVault działa. Zakończysz go z ikony w zasobniku.',
      });
    }
  });

  // The app never navigates away or opens windows; external https links go to the browser.
  mainWindow.webContents.on('will-navigate', e => e.preventDefault());
  mainWindow.webContents.setWindowOpenHandler(({url}) => {
    if (url.startsWith('https://')) void shell.openExternal(url);
    return {action: 'deny'};
  });

  if (DEV_URL) void mainWindow.loadURL(DEV_URL);
  else void mainWindow.loadFile(join(__dirname, '..', 'dist', 'index.html'));

  // Test hook: AV_CLOUD_MOUNT=<folder in My Drive> maps it, writes AV_CLOUD_RESULT, keeps serving
  // files for AV_CLOUD_SECONDS, then (with AV_CLOUD_CLEANUP=1) unmaps it and quits.
  const mountName = process.env.AV_CLOUD_MOUNT;
  if (mountName) {
    void (async () => {
      const out = process.env.AV_CLOUD_RESULT ?? join(app.getPath('temp'), 'av-cloud-result.json');
      let id: string | null = null;
      try {
        const folder = await drive.findChild('root', mountName, true);
        if (!folder) throw new Error(`Nie ma folderu ${mountName} w Moim dysku.`);
        id = folder.id;
        const t0 = Date.now();
        const {mount, result} = await cloud.mount(folder);
        updateTray();
        // AV_CLOUD_RELOCATE=<folder>: then moves the AssetVault folder there.
        const moveTo = process.env.AV_CLOUD_RELOCATE;
        const moved = moveTo ? await cloud.relocate(moveTo) : null;
        await writeFile(out, JSON.stringify({ok: true, ms: Date.now() - t0, path: mount.path, ...result, moved, mounts: cloud.list()}));
      } catch (err) {
        await writeFile(out, JSON.stringify({ok: false, error: (err as Error).message}));
      }
      setTimeout(async () => {
        if (id && process.env.AV_CLOUD_CLEANUP === '1') {
          const left = await cloud.unmount(id).catch(err => ({error: (err as Error).message}));
          await writeFile(`${out}.cleanup.json`, JSON.stringify(left));
        }
        quitting = true;
        app.quit();
      }, Number(process.env.AV_CLOUD_SECONDS ?? 60) * 1000);
    })();
  }

  // Test hook: AV_CLOUD_E2E=<file.json> creates the project "AssetVault test", maps it, saves a
  // file into it twice, checks both reached Drive, then unmaps it, trashes it and quits.
  const e2e = process.env.AV_CLOUD_E2E;
  if (e2e) {
    void (async () => {
      const steps: Record<string, unknown>[] = [];
      const step = (name: string, data: Record<string, unknown> = {}) => steps.push({name, at: Date.now(), ...data});
      const waitFor = async (what: string, check: () => Promise<boolean>, ms = 60_000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          if (await check()) return;
          await new Promise(r => setTimeout(r, 1000));
        }
        throw new Error(`Nie doczekano się: ${what}`);
      };
      const md5 = (data: string) => createHash('md5').update(data).digest('hex');
      let projectId: string | null = null;
      try {
        const project = await drive.createProject('AssetVault test');
        projectId = project.id;
        step('project', {id: project.id});
        const {mount} = await cloud.mount(project);
        step('mounted', {path: mount.path, folders: readdirSync(mount.path)});
        const file = join(mount.path, 'Dokumenty', 'proba.txt');
        const v1 = `AssetVault próba zapisu ${new Date().toISOString()}\n`;
        await writeFile(file, v1);
        const docs = (await drive.listChildren(project.id)).find(i => i.name === 'Dokumenty')!;
        let uploaded: DriveItem | null = null;
        await waitFor('pierwszej wersji na Dysku', async () => {
          uploaded = await drive.findChild(docs.id, 'proba.txt', false);
          return uploaded?.md5 === md5(v1);
        });
        step('v1 on Drive', {id: uploaded!.id, md5: uploaded!.md5});
        const v2 = `${v1}druga wersja\n`;
        await writeFile(file, v2);
        await waitFor('drugiej wersji na Dysku', async () => (await drive.live(uploaded!.id))?.md5 === md5(v2));
        const sameFile = (await drive.listChildren(docs.id)).filter(i => i.name.startsWith('proba'));
        step('v2 on Drive', {filesNamedProba: sameFile.map(i => [i.name, i.id])});

        // Stage 4: rename and move the file, rename a folder; Drive must follow.
        const id = uploaded!.id;
        const children = await drive.listChildren(project.id);
        const models = children.find(i => i.name === 'Modele')!;
        const art = children.find(i => i.name === 'Grafika')!;
        await rename(file, join(mount.path, 'Dokumenty', 'proba-nowa.txt'));
        await rename(join(mount.path, 'Dokumenty', 'proba-nowa.txt'), join(mount.path, 'Modele', 'proba-nowa.txt'));
        await rename(join(mount.path, 'Grafika'), join(mount.path, 'Grafika 2D'));
        await waitFor('zmiany nazwy i przeniesienia na Dysku', async () => {
          const f = await drive.live(id);
          const folder = await drive.live(art.id);
          return f?.name === 'proba-nowa.txt' && folder?.name === 'Grafika 2D' && (await drive.findChild(models.id, 'proba-nowa.txt', false))?.id === id;
        });
        const after = await drive.live(id);
        step('renamed on Drive', {name: after?.name, md5Same: after?.md5 === md5(v2), folder: (await drive.live(art.id))?.name});

        // Stage 5: deleting the file sends it to the Drive trash.
        await unlink(join(mount.path, 'Modele', 'proba-nowa.txt'));
        await waitFor('usunięcia na Dysku', async () => (await drive.live(id)) === null);
        step('deleted on Drive', {inTrash: true});
        const left = await cloud.unmount(project.id);
        step('unmounted', {...left, folderLeft: existsSync(mount.path)});
      } catch (err) {
        step('error', {message: (err as Error).message});
      }
      if (projectId) {
        await cloud.unmount(projectId).catch(() => {});
        const trashed = await drive.trash([projectId]).catch(err => (err as Error).message);
        step('trashed', {trashed});
      }
      await writeFile(e2e, JSON.stringify(steps, null, 2));
      quitting = true;
      app.quit();
    })();
  }

  // Test hook: AV_SCREENSHOT=<file.png> saves a screenshot of the window and quits.
  const shot = process.env.AV_SCREENSHOT;
  if (shot) {
    mainWindow.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        const image = await mainWindow!.webContents.capturePage();
        await writeFile(shot, image.toPNG());
        app.quit();
      }, Number(process.env.AV_SCREENSHOT_DELAY ?? 2500));
    });
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// The cloud test hook runs next to an open AssetVault without taking over its window.
if (!process.env.AV_CLOUD_MOUNT && !process.env.AV_CLOUD_E2E && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());

  void app.whenReady().then(() => {
    // macOS needs the default menu for copy and paste shortcuts; elsewhere the window has none.
    if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
    initServices();
    protocol.handle(SCHEME, request => assets.handle(request));
    createWindow();
    updates = new Updates(status => mainWindow?.webContents.send('av:update', status));
    updates.start();
    if (CloudMount.isSupported() && cloud.hasMounts()) {
      updateTray();
      void cloud.resume().catch(err => console.log(`Mapowanie projektów: ${(err as Error).message}`));
    }
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('before-quit', () => {
    quitting = true;
  });
  app.on('will-quit', () => cloud?.stop());
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
