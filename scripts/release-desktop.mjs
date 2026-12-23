// Prepares a new version of the Windows app:
//   npm run release:desktop -- 1.2.0 "What is new"
// Tests, builds and signs it, and puts the installer and latest.json in
// desktop-release/. Nothing is published until that is committed and pushed
// to main: installed apps read those files from GitHub.
//
// The private key is in ~/.tauri/notes_app.key, never in this repository.
// Without it, installed apps cannot be updated any more: keep a backup.

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DIR = 'desktop-release';
const URL_BASE = `https://raw.githubusercontent.com/arinohem/notes_app/main/${DIR}/`;
const KEY = join(homedir(), '.tauri', 'notes_app.key');
const fail = (msg) => {
  console.error(msg);
  process.exit(1);
};
const run = (command, env = {}) => {
  console.log(`> ${command}`);
  if (spawnSync(command, { shell: true, stdio: 'inherit', env: { ...process.env, ...env } }).status !== 0) fail(`Stopped: "${command}" failed.`);
};
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));

const [version, notes = ''] = process.argv.slice(2);
if (!/^\d+\.\d+\.\d+$/.test(version || '')) fail('Usage: npm run release:desktop -- 1.2.0 "What is new"');
const published = existsSync(join(DIR, 'latest.json')) ? readJson(join(DIR, 'latest.json')).version : '0.0.0';
if (version.localeCompare(published, 'en', { numeric: true }) <= 0) fail(`Version ${version} is not newer than ${published}.`);
if (!existsSync(KEY)) fail(`The signing key is missing: ${KEY}. Restore it from the backup; a new key would not be accepted by installed apps.`);
if (readFileSync(`${KEY}.pub`, 'utf8').trim() !== readJson('src-tauri/tauri.conf.json').plugins.updater.pubkey) fail('The signing key does not match "pubkey" in src-tauri/tauri.conf.json.');

run('npm test');
if (readJson('package.json').version !== version) run(`npm version ${version} --no-git-tag-version`);
run('npx tauri build --config src-tauri/tauri.release.conf.json', { TAURI_SIGNING_PRIVATE_KEY: KEY, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '' });

const name = `Notes_${version}_x64-setup.exe`;
const built = join('src-tauri/target/release/bundle/nsis', name);
mkdirSync(DIR, { recursive: true });
// Keep the previous installer too: GitHub may serve the old latest.json for
// a few more minutes.
for (const f of readdirSync(DIR)) if (/^Notes_.*-setup\.exe$/.test(f) && f !== `Notes_${published}_x64-setup.exe`) rmSync(join(DIR, f));
copyFileSync(built, join(DIR, name));
const latest = { version, notes, pub_date: new Date().toISOString(), platforms: { 'windows-x86_64': { signature: readFileSync(`${built}.sig`, 'utf8').trim(), url: URL_BASE + name } } };
writeFileSync(join(DIR, 'latest.json'), JSON.stringify(latest, null, 2) + '\n');
console.log(`\nVersion ${version} is ready in ${DIR}/. Commit and push to main to publish it.`);
