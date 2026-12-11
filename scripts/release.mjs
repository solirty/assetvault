// Builds a public release for Windows, checks it for secrets, and publishes it on GitHub
// Releases, where installed copies of AssetVault find it and update themselves.
//   npm run release            build, check, publish v<version from package.json>
//   npm run release -- --dry   build and check only
// Needs the GitHub CLI (gh), signed in with access to the repository in package.json.
// No OAuth client is built in: whoever installs the app enters their own on the first start.
import {spawnSync} from 'node:child_process';
import {readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';

const dry = process.argv.includes('--dry');
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const {owner, repo} = pkg.build.publish[0];
const tag = `v${pkg.version}`;

function run(command, env = {}) {
  console.log(`\n> ${command}`);
  const r = spawnSync(command, {stdio: 'inherit', shell: true, env: {...process.env, ...env}});
  if (r.status !== 0) process.exit(r.status ?? 1);
}

if (!dry) {
  const exists = spawnSync('gh', ['release', 'view', tag, '--repo', `${owner}/${repo}`], {stdio: 'ignore', shell: true});
  if (exists.status === 0) {
    console.error(`Wydanie ${tag} już jest na GitHubie. Podnieś wersję w package.json.`);
    process.exit(1);
  }
}

const noClient = {ASSETVAULT_NO_CLIENT: '1', ASSETVAULT_CLIENT_ID: '', ASSETVAULT_CLIENT_SECRET: ''};
run('npm run build', noClient);
run('npm run native');
run('npx electron-builder --win --publish never', noClient);

const assets = readdirSync('release')
  .filter(f => f === 'latest.yml' || (f.includes(pkg.version) && (f.endsWith('.exe') || f.endsWith('.blockmap'))))
  .map(f => join('release', f));
const installer = assets.find(f => f.endsWith('.exe'));
if (!installer || !assets.some(f => f.endsWith('latest.yml'))) {
  console.error('Brak instalatora albo latest.yml w release/.');
  process.exit(1);
}

// Checked twice: what electron-builder packed, and the installer itself, unpacked.
run('node scripts/check-release.mjs');
run(`node scripts/check-release.mjs "${installer}"`);

if (dry) {
  console.log(`\nGotowe do wydania (${tag}): ${assets.join(', ')}`);
  process.exit(0);
}
const notes = `AssetVault ${pkg.version} dla Windows. Zainstaluj ${installer.split(/[\\/]/).pop()}; kolejne wersje aplikacja pobierze sama.`;
run(`gh release create ${tag} ${assets.map(a => `"${a}"`).join(' ')} --repo ${owner}/${repo} --title "AssetVault ${pkg.version}" --notes "${notes}"`);
console.log(`\nOpublikowano ${tag}: https://github.com/${owner}/${repo}/releases/tag/${tag}`);
