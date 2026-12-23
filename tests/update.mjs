// Checks a complete update of the installed app, as "Notes Test":
//   node tests/update.mjs          (--rebuild after changing the app)
// Installs 1.0.0, offers it 1.0.1 from a local server, first with a file that
// was tampered with (must be refused), then the genuine one, and uninstalls.
// Uses its own throwaway signing key.

import { spawnSync, execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { sleep, check, failures, until, start, exited, ps, connect, requireCleanState, removeTestData } from './app-driver.mjs';

const DIR = resolve('src-tauri/target/update-test');
const INSTALLED = join(process.env.LOCALAPPDATA, 'Notes Test');
const EXE = join(INSTALLED, 'notes_app_test.exe');
const setup = (v) => join(DIR, `setup-${v}.exe`);

function build() {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  const key = join(DIR, 'test.key');
  const run = (cmd, env) => {
    const r = spawnSync(cmd, { shell: true, encoding: 'utf8', env: { ...process.env, ...env } });
    if (r.status !== 0) throw new Error(`${cmd}\n${(r.stdout + r.stderr).slice(-3000)}`);
  };
  run(`npx tauri signer generate --ci -p "" -w "${key}"`);
  for (const version of ['1.0.0', '1.0.1']) {
    const conf = join(DIR, 'conf.json');
    writeFileSync(conf, JSON.stringify({ version, bundle: { createUpdaterArtifacts: true }, plugins: { updater: { pubkey: readFileSync(`${key}.pub`, 'utf8').trim() } } }));
    run(`npx tauri build --config src-tauri/tauri.test.conf.json --config "${conf}"`, { TAURI_SIGNING_PRIVATE_KEY: key, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '' });
    const out = resolve(`src-tauri/target/release/bundle/nsis/Notes Test_${version}_x64-setup.exe`);
    copyFileSync(out, setup(version));
    copyFileSync(`${out}.sig`, `${setup(version)}.sig`);
    console.log(`     built ${version}`);
  }
}

requireCleanState();
if (existsSync(INSTALLED)) throw new Error(`${INSTALLED} exists; uninstall Notes Test first.`);
if (process.argv.includes('--rebuild') || !existsSync(`${setup('1.0.1')}.sig`)) build();
if (process.argv.includes('--build-only')) process.exit(0);

const genuine = readFileSync(setup('1.0.1'));
const tampered = Buffer.from(genuine);
tampered[tampered.length >> 1] ^= 1;
let offered = tampered;
const server = createServer((req, res) => {
  if (req.url !== '/latest.json') return res.end(offered);
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ version: '1.0.1', platforms: { 'windows-x86_64': { signature: readFileSync(`${setup('1.0.1')}.sig`, 'utf8').trim(), url: 'http://localhost:47824/setup.exe' } } }));
});
await new Promise((r) => server.listen(47824, 'localhost', r));

const killTestApp = () => ps('Get-Process notes_app_test -ErrorAction SilentlyContinue | Stop-Process -Force');
const banner = (app) => app.js(`document.getElementById('updateBanner').hidden ? '' : document.getElementById('updateBanner').textContent.trim()`);
const version = (app) => app.js(`document.getElementById('appVersion').textContent`);
const noteText = (app) => app.js(`window.__notesEditorView.state.doc.toString()`);

try {
  execFileSync(setup('1.0.0'), ['/S']);
  check(existsSync(EXE), 'version 1.0.0 installs');
  const old = start(EXE);
  let app = await connect();
  await until(async () => /1\.0\.0/.test(await version(app)), 'the version line');
  check(/1\.0\.1 is available/.test(await until(() => banner(app), 'the update notice')), 'the new version is announced');

  await app.js(`document.getElementById('newButton').click()`);
  await app.send('Input.insertText', { text: 'Update test\nשלום' });
  await app.js(`document.getElementById('updateButton').click()`);
  const refused = await until(async () => /not installed \((.*)\)/.exec(await banner(app)), 'the refusal of a tampered file');
  check(old.exitCode === null && !(await app.js(`document.getElementById('app').inert`)), `a tampered file is refused and writing goes on (${refused[1]})`);

  offered = genuine;
  const text = await noteText(app);
  // Type without a pause, so that only the save before installing can keep it.
  await app.js(`{ const v = window.__notesEditorView; setInterval(() => document.getElementById('app').inert || v.dispatch({ changes: { from: v.state.doc.length, insert: '+' } }), 50); }`);
  await sleep(1500);
  await app.js(`document.getElementById('updateButton').click()`);
  check((await exited(old, 20000)) !== null, 'the old version closes to install');
  await until(() => ps('@(Get-Process notes_app_test -ErrorAction SilentlyContinue).Count') !== '0', 'the restart', 30000);
  check(true, 'the new version starts by itself');

  // It was started by the installer; reopen it if it cannot be inspected.
  app = await Promise.race([connect().catch(() => null), sleep(8000)]);
  if (!app) {
    killTestApp();
    await sleep(1500);
    start(EXE);
    app = await connect();
  }
  await until(() => version(app), 'the version line');
  check(/1\.0\.1/.test(await version(app)), `it is the new version (${await version(app)})`);
  const back = await until(() => noteText(app), 'the note');
  const kept = back.startsWith(text) && /^\++$/.test(back.slice(text.length)) ? back.length - text.length : 0;
  check(kept >= 20, `text typed up to the update is kept (${kept} letters)`);
  await sleep(2000);
  check((await banner(app)) === '', 'no further update is announced');
} catch (e) {
  check(false, e.message);
} finally {
  server.close();
  killTestApp();
  await sleep(1500);
  if (existsSync(INSTALLED)) {
    execFileSync(join(INSTALLED, 'uninstall.exe'), ['/S']);
    await until(() => !existsSync(EXE), 'the uninstallation').catch((e) => check(false, e.message));
  }
  removeTestData();
}
console.log(failures() ? `${failures()} problem(s)` : 'All update checks passed');
process.exit(failures() ? 1 : 0);
