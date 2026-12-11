import {mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';

/**
 * Settings in `config.json` in the user data folder. No secrets except the client secret of a
 * Desktop OAuth client, which Google documents as not confidential.
 */
export interface Config {
  clientId: string;
  clientSecret: string;
  /** E-mail of the signed-in account, for display only. */
  email: string | null;
  /** Projects mapped into File Explorer (see cloud.ts). */
  mounts: {id: string; name: string; path: string}[];
  /** Folder holding the mapped projects; null means ~/AssetVault. */
  cloudRoot: string | null;
}

const DEFAULTS: Config = {clientId: '', clientSecret: '', email: null, mounts: [], cloudRoot: null};

export function isConfigured(c: Config): boolean {
  return c.clientId.trim() !== '' && c.clientSecret.trim() !== '';
}

function writeAtomic(path: string, data: string | Buffer): void {
  mkdirSync(dirname(path), {recursive: true});
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

/** A Desktop OAuth client built into the app, so whoever installs it only signs in. */
export interface OAuthClient {
  clientId: string;
  clientSecret: string;
}

export class ConfigStore {
  private config: Config;
  private readonly path: string;

  /** `builtIn` is used while the settings hold no client of their own; it is not written there. */
  constructor(
    dir: string,
    private readonly builtIn: OAuthClient | null = null,
  ) {
    this.path = join(dir, 'config.json');
    try {
      const saved = JSON.parse(readFileSync(this.path, 'utf8'));
      this.config = {
        clientId: String(saved.clientId ?? ''),
        clientSecret: String(saved.clientSecret ?? ''),
        email: typeof saved.email === 'string' ? saved.email : null,
        mounts: Array.isArray(saved.mounts)
          ? saved.mounts
              .filter((m: unknown): m is Config['mounts'][number] => {
                const o = m as Record<string, unknown>;
                return !!o && typeof o.id === 'string' && typeof o.name === 'string' && typeof o.path === 'string';
              })
              .map((m: Config['mounts'][number]) => ({id: m.id, name: m.name, path: m.path}))
          : [],
        cloudRoot: typeof saved.cloudRoot === 'string' && saved.cloudRoot ? saved.cloudRoot : null,
      };
    } catch {
      this.config = {...DEFAULTS};
    }
  }

  get(): Config {
    const c = structuredClone(this.config);
    if (!isConfigured(c) && this.builtIn && isConfigured({...c, ...this.builtIn})) {
      c.clientId = this.builtIn.clientId;
      c.clientSecret = this.builtIn.clientSecret;
    }
    return c;
  }

  /** Whether the client in use is the one built into the app. */
  usesBuiltInClient(): boolean {
    return !isConfigured(this.config) && isConfigured(this.get());
  }

  update(change: (c: Config) => void): Config {
    const next = structuredClone(this.config);
    change(next);
    writeAtomic(this.path, JSON.stringify(next, null, 2));
    this.config = next;
    return this.get();
  }
}

/** Minimal interface of Electron's safeStorage, so the store can be tested without Electron. */
export interface Encryptor {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

/**
 * The Google refresh token, encrypted with the OS key store (DPAPI on Windows, Keychain on
 * macOS, libsecret on Linux) through Electron's safeStorage. Never written in plain text.
 */
export class SessionStore {
  private readonly path: string;

  constructor(
    dir: string,
    private readonly crypto: Encryptor,
  ) {
    this.path = join(dir, 'session.bin');
  }

  load(): string | null {
    try {
      return this.crypto.decryptString(readFileSync(this.path));
    } catch {
      return null;
    }
  }

  save(refreshToken: string): void {
    if (!this.crypto.isEncryptionAvailable()) {
      throw new Error('Systemowe szyfrowanie jest niedostępne, więc nie można bezpiecznie zapisać sesji.');
    }
    writeAtomic(this.path, this.crypto.encryptString(refreshToken));
  }

  clear(): void {
    rmSync(this.path, {force: true});
  }
}
