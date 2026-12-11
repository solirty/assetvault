// Looks for secrets and personal data in a build before it is published.
//   node scripts/check-release.mjs                     checks release/ (win-unpacked and latest.yml)
//   node scripts/check-release.mjs <Setup.exe> [...]   unpacks installers with 7-Zip and checks them
//
// Besides general patterns (Google client secrets and tokens, GitHub tokens, private keys) it
// looks for this computer's own values: the OAuth client saved in AssetVault's settings, the git
// e-mail and the user folder. They are read here and never printed: a finding names only what
// kind of value was found and where. Exits with 1 on any finding.
import {spawnSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {join, relative} from 'node:path';
import {extractAll} from '@electron/asar';

/** Values of this computer, as {label, value}. */
function localValues() {
  const out = [];
  const add = (label, value) => {
    if (typeof value === 'string' && value.trim().length >= 6) out.push({label, value: value.trim()});
  };
  const appData = process.env.APPDATA ?? join(homedir(), '.config');
  for (const name of ['assetvault', 'AssetVault']) {
    try {
      const c = JSON.parse(readFileSync(join(appData, name, 'config.json'), 'utf8'));
      add('identyfikator klienta OAuth z ustawień', c.clientId);
      add('tajny klucz klienta OAuth z ustawień', c.clientSecret);
      add('e-mail konta z ustawień', c.email);
    } catch {
      /* no settings here */
    }
  }
  const git = spawnSync('git', ['config', 'user.email'], {encoding: 'utf8'});
  add('e-mail z git config', git.stdout);
  add('folder użytkownika', homedir());
  add('folder użytkownika', homedir().replace(/\\/g, '/'));
  return out;
}

const PATTERNS = [
  {label: 'tajny klucz klienta Google (GOCSPX-)', re: /GOCSPX-[0-9A-Za-z_-]{10,}/},
  {label: 'identyfikator klienta OAuth Google', re: /\d{6,}-[0-9a-z]{20,}\.apps\.googleusercontent\.com/},
  {label: 'token dostępu Google (ya29.)', re: /ya29\.[0-9A-Za-z_-]{20,}/},
  {label: 'token odświeżania Google (1//)', re: /\b1\/\/0[0-9A-Za-z_-]{30,}/},
  {label: 'klucz API Google (AIza)', re: /AIza[0-9A-Za-z_-]{35}/},
  {label: 'token GitHub', re: /\b(gh[opsu]_[0-9A-Za-z]{30,}|github_pat_[0-9A-Za-z_]{40,})/},
  {label: 'klucz prywatny', re: /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/},
];

function* files(dir) {
  for (const e of readdirSync(dir, {withFileTypes: true})) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* files(p);
    else if (e.isFile()) yield p;
  }
}

/** Every file under `dir`, with app.asar archives unpacked first. Returns the findings. */
function scanDir(dir, values, shownAs = dir) {
  const findings = [];
  const needles = values.flatMap(v => [
    {label: v.label, bytes: Buffer.from(v.value, 'utf8')},
    {label: v.label, bytes: Buffer.from(v.value, 'utf16le')},
    {label: v.label, bytes: Buffer.from(v.value.toLowerCase(), 'utf8')},
  ]);
  let count = 0;
  for (const file of files(dir)) {
    count++;
    const where = join(shownAs, relative(dir, file));
    if (file.endsWith('.asar')) {
      const out = mkdtempSync(join(tmpdir(), 'av-asar-'));
      try {
        extractAll(file, out);
        const inner = scanDir(out, values, where);
        findings.push(...inner.findings);
        count += inner.count;
      } finally {
        rmSync(out, {recursive: true, force: true});
      }
    }
    const data = readFileSync(file);
    const lower = Buffer.from(data.toString('latin1').toLowerCase(), 'latin1');
    for (const n of needles) {
      if (data.includes(n.bytes) || lower.includes(Buffer.from(n.bytes.toString('latin1').toLowerCase(), 'latin1'))) {
        findings.push(`${where}: ${n.label}`);
      }
    }
    const texts = [data.toString('latin1'), data.toString('utf16le')];
    for (const p of PATTERNS) if (texts.some(t => p.re.test(t))) findings.push(`${where}: ${p.label}`);
  }
  return {findings: [...new Set(findings)], count};
}

function sevenZip() {
  for (const p of ['C:\\Program Files\\7-Zip\\7z.exe', 'C:\\Program Files (x86)\\7-Zip\\7z.exe', join('node_modules', 'electron-winstaller', 'vendor', '7z.exe')]) {
    if (existsSync(p)) return p;
  }
  throw new Error('Nie znaleziono 7-Zip, który rozpakowuje instalatory.');
}

function unpack(archive, out) {
  const r = spawnSync(sevenZip(), ['x', '-y', `-o${out}`, archive], {encoding: 'utf8'});
  if (r.status !== 0) throw new Error(`7-Zip nie rozpakował ${archive}: ${r.stderr || r.stdout}`);
}

/** An NSIS installer from electron-builder holds the app as app-64.7z inside. */
function scanInstaller(exe, values) {
  const out = mkdtempSync(join(tmpdir(), 'av-setup-'));
  try {
    unpack(exe, join(out, 'setup'));
    for (const f of [...files(join(out, 'setup'))].filter(f => /app-.*\.7z$/.test(f))) unpack(f, join(out, 'app'));
    if (!existsSync(join(out, 'app', 'resources', 'app.asar'))) throw new Error(`W ${exe} nie ma aplikacji (resources/app.asar).`);
    const r = scanDir(out, values, exe);
    return r;
  } finally {
    rmSync(out, {recursive: true, force: true});
  }
}

const values = localValues();
const args = process.argv.slice(2);
let result = {findings: [], count: 0};
const merge = r => {
  result.findings.push(...r.findings);
  result.count += r.count;
};
if (args.length > 0) {
  for (const exe of args) merge(scanInstaller(exe, values));
} else {
  const unpacked = join('release', 'win-unpacked');
  if (!existsSync(unpacked)) throw new Error('Brak release/win-unpacked: najpierw zbuduj aplikację.');
  merge(scanDir(unpacked, values));
  for (const f of readdirSync('release').filter(f => f.endsWith('.yml') && f !== 'builder-debug.yml')) {
    const p = join('release', f);
    if (statSync(p).isFile()) {
      const text = readFileSync(p, 'utf8');
      for (const v of values) if (text.toLowerCase().includes(v.value.toLowerCase())) result.findings.push(`${p}: ${v.label}`);
      for (const pat of PATTERNS) if (pat.re.test(text)) result.findings.push(`${p}: ${pat.label}`);
      result.count++;
    }
  }
}

console.log(`Sprawdzono plików: ${result.count}; własnych wartości z tego komputera: ${values.length}; wzorców: ${PATTERNS.length}.`);
if (result.findings.length > 0) {
  console.error('ZNALEZIONO dane, które nie powinny trafić do wydania:');
  for (const f of result.findings) console.error(`  ${f}`);
  process.exit(1);
}
console.log('Nie znaleziono sekretów ani danych osobowych.');
