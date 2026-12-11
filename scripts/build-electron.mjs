// Bundles the Electron main process and preload script into dist-electron/ (CommonJS).
// Usage: node scripts/build-electron.mjs [--watch]
//
// A Google OAuth client (Desktop app) can be built in, so people who install the app only sign
// in. Taken from ASSETVAULT_CLIENT_ID and ASSETVAULT_CLIENT_SECRET, or else from
// oauth-client.json ({"clientId": "...", "clientSecret": "..."}), which git ignores.
// `node scripts/build-electron.mjs --save-client` writes that file from the client saved in this
// computer's AssetVault settings.
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import * as esbuild from 'esbuild';

const CLIENT_FILE = 'oauth-client.json';

if (process.argv.includes('--save-client')) {
  const appData = process.env.APPDATA ?? join(process.env.HOME ?? '', '.config');
  const saved = JSON.parse(readFileSync(join(appData, 'assetvault', 'config.json'), 'utf8'));
  if (!saved.clientId || !saved.clientSecret) throw new Error('W ustawieniach AssetVault nie ma klienta OAuth.');
  writeFileSync(CLIENT_FILE, JSON.stringify({clientId: saved.clientId, clientSecret: saved.clientSecret}, null, 2));
  console.log(`Zapisano klienta OAuth w ${CLIENT_FILE}.`);
  process.exit(0);
}

function builtInClient() {
  // Public releases (scripts/release.mjs) never carry a client.
  if (process.env.ASSETVAULT_NO_CLIENT) return {clientId: '', clientSecret: ''};
  const fromEnv = {clientId: process.env.ASSETVAULT_CLIENT_ID ?? '', clientSecret: process.env.ASSETVAULT_CLIENT_SECRET ?? ''};
  if (fromEnv.clientId && fromEnv.clientSecret) return fromEnv;
  if (existsSync(CLIENT_FILE)) {
    const f = JSON.parse(readFileSync(CLIENT_FILE, 'utf8'));
    return {clientId: String(f.clientId ?? ''), clientSecret: String(f.clientSecret ?? '')};
  }
  return {clientId: '', clientSecret: ''};
}

const client = builtInClient();
console.log(client.clientId ? 'Klient OAuth: wbudowany.' : 'Klient OAuth: brak, aplikacja poprosi o niego przy starcie.');

const watch = process.argv.includes('--watch');

const options = {
  entryPoints: {main: 'electron/main.ts', preload: 'electron/preload.ts'},
  outdir: 'dist-electron',
  outExtension: {'.js': '.cjs'},
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['electron'],
  sourcemap: true,
  logLevel: 'info',
  define: {
    __BUILT_IN_CLIENT_ID__: JSON.stringify(client.clientId),
    __BUILT_IN_CLIENT_SECRET__: JSON.stringify(client.clientSecret),
  },
};

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
} else {
  await esbuild.build(options);
}
