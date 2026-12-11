/**
 * Automatic updates from GitHub Releases (electron-updater; the repository is set in
 * package.json under build.publish). The installed app looks for a newer release at start and
 * every few hours, downloads it in the background, and installs it when the user restarts from
 * the banner or the next time the app quits. Only in the installed app, never in development.
 */
import {app} from 'electron';
import {autoUpdater} from 'electron-updater';

export interface UpdateStatus {
  /** This app's version. */
  current: string;
  /** off: development build; ready: downloaded, installs on restart. */
  state: 'off' | 'idle' | 'checking' | 'downloading' | 'ready' | 'error';
  /** The newer version, once one is found. */
  version: string | null;
  /** Download progress, 0–100. */
  percent: number | null;
  error: string | null;
}

const EVERY_MS = 4 * 60 * 60 * 1000;

export class Updates {
  private status: UpdateStatus;

  constructor(private readonly onChange: (status: UpdateStatus) => void) {
    this.status = {current: app.getVersion(), state: app.isPackaged ? 'idle' : 'off', version: null, percent: null, error: null};
  }

  get(): UpdateStatus {
    return {...this.status};
  }

  start(): void {
    if (!app.isPackaged) return;
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.logger = null;
    autoUpdater.on('checking-for-update', () => this.set({state: 'checking', error: null}));
    autoUpdater.on('update-not-available', () => this.set({state: 'idle'}));
    autoUpdater.on('update-available', info => this.set({state: 'downloading', version: info.version, percent: 0}));
    autoUpdater.on('download-progress', p => this.set({state: 'downloading', percent: Math.round(p.percent)}));
    autoUpdater.on('update-downloaded', info => this.set({state: 'ready', version: info.version, percent: 100}));
    autoUpdater.on('error', err => {
      console.log(`Aktualizacje: ${err.message}`);
      // A downloaded update stays ready; otherwise the next check tries again.
      if (this.status.state !== 'ready') this.set({state: 'error', error: 'Nie udało się sprawdzić aktualizacji.'});
    });
    this.check();
    setInterval(() => this.check(), EVERY_MS).unref();
  }

  check(): void {
    if (!app.isPackaged || this.status.state === 'downloading' || this.status.state === 'ready') return;
    autoUpdater.checkForUpdates().catch(() => {}); // reported through the 'error' event
  }

  /** Quits, installs the downloaded update without questions, and starts the new version. */
  install(): void {
    if (this.status.state !== 'ready') return;
    autoUpdater.quitAndInstall(true, true);
  }

  private set(change: Partial<UpdateStatus>): void {
    this.status = {...this.status, ...change};
    this.onChange(this.get());
  }
}
