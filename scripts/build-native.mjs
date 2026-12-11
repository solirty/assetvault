// Builds the av-cloud helper (Windows only) with cargo. Needs Rust; the GNU toolchain is pinned
// in native/av-cloud/rust-toolchain.toml, so Visual Studio is not required.
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

if (process.platform !== 'win32') {
  console.log('av-cloud: pominięto (tylko Windows).');
  process.exit(0);
}
const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'native', 'av-cloud');
// Paths of this computer (the user folder with cargo's sources, the project folder) end up in
// the binary through panic messages; they are replaced so a published build does not carry them.
const home = homedir();
const root = join(dir, '..', '..');
const remap = [`--remap-path-prefix=${home}=~`, `--remap-path-prefix=${root}=.`].join(' ');
const env = {...process.env, RUSTFLAGS: [process.env.RUSTFLAGS, remap].filter(Boolean).join(' ')};
const r = spawnSync('cargo build --release', {cwd: dir, stdio: 'inherit', shell: true, env});
if (r.status !== 0) process.exit(r.status ?? 1);
const exe = join(dir, 'target', 'release', 'av-cloud.exe');
if (!existsSync(exe)) {
  console.error(`av-cloud: brak ${exe}`);
  process.exit(1);
}
console.log(`av-cloud: ${exe}`);
