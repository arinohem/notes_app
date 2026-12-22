// Checks the built Windows app itself (run after `npm run tauri build`):
//   node tests/desktop.mjs
// It drives the real window through WebView2's debugging port, and refuses to
// run if the app already has local data, so it can never touch real notes.

import { spawn, execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const EXE = resolve('src-tauri/target/release/notes_app.exe');
const DATA = ['LOCALAPPDATA', 'APPDATA'].map((v) => join(process.env[v], 'io.github.arinohem.notes-app'));
const PORT = 9333;
const OPEN_LINK = process.argv.includes('--open-link'); // opens example.com in the browser

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (ok, msg) => {
  console.log((ok ? 'OK   ' : 'FAIL ') + msg);
  if (!ok) failed++;
};
async function until(fn, what, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out: ${what}`);
    await sleep(100);
  }
}

const start = () => {
  const p = spawn(EXE, [], { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}` }, stdio: 'ignore' });
  p.done = new Promise((r) => p.on('exit', (code) => r({ code })));
  return p;
};
const exited = (p, ms) => Promise.race([p.done, sleep(ms).then(() => null)]);
const ps = (script) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' }).trim();
// The same request Windows sends when the X button is clicked.
const pressX = (p) => ps(`(Get-Process -Id ${p.pid}).CloseMainWindow()`);

async function connect() {
  const page = await until(async () => (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).find((t) => t.type === 'page' && /tauri/.test(t.url)), 'the app page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
  const waiting = new Map();
  const errors = [];
  let n = 0;
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) waiting.get(m.id)?.(m);
    else if (m.method === 'Fetch.requestPaused') onRequest(m.params);
    else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(m.params.entry.text);
  };
  const send = (method, params = {}) => new Promise((r) => (waiting.set(++n, r), ws.send(JSON.stringify({ id: n, method, params }))));
  const js = async (expression) => {
    const { result } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description);
    return result.result.value;
  };
  // Answer the app's Dropbox calls here: nothing reaches the real Dropbox.
  let answer;
  async function onRequest({ requestId, request }) {
    const url = decodeURIComponent(request.url);
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, content-type, dropbox-api-arg', 'Access-Control-Expose-Headers': 'Dropbox-API-Result' };
    const r = request.method === 'OPTIONS' ? {} : await answer(url, request);
    const headers = { ...cors, 'Content-Type': 'application/json', ...r.headers };
    send('Fetch.fulfillRequest', { requestId, responseCode: r.status || 200, responseHeaders: Object.entries(headers).map(([name, value]) => ({ name, value })), body: Buffer.from(r.body ?? '').toString('base64') });
  }
  const intercept = (fn) => {
    answer = fn;
    return send('Fetch.enable', { patterns: [{ urlPattern: 'https://*dropbox*' }] });
  };
  await send('Runtime.enable');
  await send('Log.enable');
  await until(() => js(`!!window.__notesEditorView && document.readyState === 'complete'`), 'the editor');
  return { js, send, errors, intercept, url: page.url };
}

// ---- Dropbox sign-in and first sync against a simulated Dropbox ------------
const REDIRECT = 'http://localhost:47823/';

async function signInChecks(app, localText) {
  const files = new Map(); // path -> {text, rev}
  let tokenRequest = null;
  let rev = 0;
  const put = (path, text) => files.set(path, { text, rev: `rev${++rev}` });
  const id = 'cloud-note-1';
  put(`/notes/${id}.txt`, `notes_app: 1\nid: ${id}\ncreated: 2026-12-01T10:00:00.000Z\nmodified: 2026-12-01T10:00:00.000Z\npinned: no\ndeleted: no\ntags: \ndevice: phone\n---\nFrom the phone\nשלום`);
  const json = (x, more) => ({ body: JSON.stringify(x), ...more });

  await app.intercept(async (url, req) => {
    const body = req.postData || '';
    if (url.endsWith('/oauth2/token')) {
      tokenRequest = new URLSearchParams(body);
      return json({ access_token: 'test-access', refresh_token: 'test-refresh', expires_in: 14400, account_id: 'test' });
    }
    const arg = JSON.parse(Object.entries(req.headers).find(([k]) => /^dropbox-api-arg$/i.test(k))?.[1] || 'null');
    if (url.endsWith('/users/get_current_account')) return json({ email: 'test@example.com' });
    if (url.endsWith('/files/list_folder')) return json({ entries: [...files].filter(([p]) => p.startsWith('/notes/')).map(([p, f]) => ({ '.tag': 'file', path_lower: p, rev: f.rev })), cursor: 'c', has_more: false });
    if (url.endsWith('/files/list_folder/continue')) return json({ entries: [], cursor: 'c', has_more: false });
    if (url.endsWith('/files/download')) {
      const f = files.get(arg.path);
      return f ? { body: f.text, headers: { 'Dropbox-API-Result': JSON.stringify({ rev: f.rev }) } } : json({ error_summary: 'path/not_found/' }, { status: 409 });
    }
    if (url.endsWith('/files/upload')) {
      put(arg.path, req.hasPostData && !body ? '(sent)' : body);
      return json({ rev: files.get(arg.path).rev });
    }
    if (url.endsWith('/longpoll')) {
      await sleep(3000);
      return json({ changes: false });
    }
    return json({ error_summary: `unexpected call ${url}` }, { status: 409 });
  });

  // Requests to open the browser are recorded in the page instead of reaching
  // Windows. Prove that this works with a harmless request before relying on it.
  await app.js(`{
    const real = window.fetch;
    window.__opened = [];
    window.__ipcSeen = 0;
    window.fetch = (url, init) => {
      const u = decodeURIComponent(String(url?.url || url));
      if (u.startsWith('http://ipc.localhost/')) window.__ipcSeen++;
      if (!u.includes('plugin:opener|')) return real(url, init);
      window.__opened.push(JSON.parse(init.body).url);
      return Promise.resolve(new Response('null', { headers: { 'Content-Type': 'application/json', 'Tauri-Response': 'ok' } }));
    };
  }`);
  await app.js(`window.__TAURI_INTERNALS__.invoke('plugin:window|is_maximized', { label: 'main' })`);
  if (!(await app.js('window.__ipcSeen'))) throw new Error('cannot intercept requests to open the browser; sign-in not tested');

  const click = (what) => app.js(`document.getElementById('${what}').click()`);
  const toast = () => app.js(`document.getElementById('toast').textContent`);
  const visit = async (query) => (await fetch(REDIRECT + query)).status;
  const nextPage = async (n) => new URL(await until(() => app.js(`window.__opened[${n}]`), 'the sign-in page'));

  await click('syncReconnect');
  const first = await nextPage(0);
  check(first.origin === 'https://www.dropbox.com' && first.searchParams.get('redirect_uri') === REDIRECT && first.searchParams.get('code_challenge_method') === 'S256', 'connecting opens the Dropbox page with the right return address');
  check((await visit('?code=evil&state=wrong')) === 404 && !tokenRequest, 'an answer that is not ours is ignored');

  await click('syncReconnect'); // the user gives up and tries again
  const state = (await nextPage(1)).searchParams.get('state');
  check(state !== first.searchParams.get('state'), 'a second attempt replaces the first');
  check((await visit(`?error=access_denied&error_description=Refused&state=${state}`)) === 200 && (await until(async () => /Refused/.test(await toast()), 'the refusal message')), 'refusing access is reported');

  await click('syncReconnect');
  const last = (await nextPage(2)).searchParams;
  check((await visit(`?code=test-code&state=${last.get('state')}`)) === 200, 'the browser is told to go back to Notes');
  await until(() => tokenRequest, 'the token request');
  const { createHash } = await import('node:crypto');
  const challenge = createHash('sha256').update(tokenRequest.get('code_verifier')).digest('base64url');
  check(tokenRequest.get('code') === 'test-code' && tokenRequest.get('redirect_uri') === REDIRECT && challenge === last.get('code_challenge'), 'the code is exchanged with matching proof');
  await until(() => app.js(`document.getElementById('syncButton').dataset.state === 'idle'`), 'the first sync');
  const titles = await app.js(`[...document.querySelectorAll('.note-title')].map((e) => e.textContent)`);
  check(titles.includes('From the phone') && titles.includes('Desktop test'), `notes from both sides are listed (${titles.join(', ')})`);
  check((await app.js(`window.__notesEditorView.state.doc.toString()`)) === localText, 'the open note is unchanged by the first sync');
  check([...files.keys()].filter((p) => p.startsWith('/notes/')).length === 2, 'the note written before connecting is uploaded');
  check(await fetch(REDIRECT).then(() => false, () => true), 'the app stops listening once connected');
}

if (!existsSync(EXE)) throw new Error('Build the app first: npm run tauri build');
if (DATA.some(existsSync)) throw new Error(`The app already has data in ${DATA.filter(existsSync).join(' and ')}; not touching it.`);
if (ps('@(Get-Process notes_app -ErrorAction SilentlyContinue).Count') !== '0') throw new Error('Notes is already running; close it first.');

const running = [];
try {
  const a = start();
  running.push(a);
  let app = await connect();
  check(true, `the window opens (${app.url})`);
  await sleep(1000);

  const second = start();
  running.push(second);
  check((await exited(second, 8000)) !== null && a.exitCode === null, 'a second start hands over to the open window');

  await app.js(`document.getElementById('newButton').click()`);
  const link = 'https://example.com/';
  await app.send('Input.insertText', { text: `Desktop test\nשלום ${link}\nlast words` });
  if (OPEN_LINK) {
    const before = await app.js('location.href');
    await app.js(`window.__notesEditorView.dispatch({ selection: { anchor: 25 } })`);
    await until(() => app.js(`!document.getElementById('linkButton').hidden`), 'the Open link button');
    await app.js(`document.getElementById('linkButton').click()`);
    await sleep(1500);
    check((await app.js('location.href')) === before && app.errors.length === 0, 'a link is handed to Windows; the app stays on its page');
  }
  await sleep(1000);
  const text = await app.js(`window.__notesEditorView.state.doc.toString()`);
  // Keep typing until the window is gone. Each letter restarts the 400 ms
  // autosave delay, so only the save on closing can keep these letters.
  await app.js(`{ const v = window.__notesEditorView; setInterval(() => v.dispatch({ changes: { from: v.state.doc.length, insert: '+' } }), 50); }`);
  await sleep(1500);
  check(app.errors.length === 0, `no errors in the page ${app.errors.join(' | ')}`);
  pressX(a);
  check((await exited(a, 8000)) !== null, 'the X button closes the app');

  const b = start();
  running.push(b);
  app = await connect();
  const back = await until(() => app.js(`window.__notesEditorView.state.doc.toString()`), 'the saved note').catch(() => '');
  const kept = back.startsWith(text) && /^\++$/.test(back.slice(text.length)) ? back.length - text.length : 0;
  check(kept >= 20, `text typed up to the moment of closing is kept (${kept} letters)`);
  check(app.errors.length === 0, `no errors after reopening ${app.errors.join(' | ')}`);
  await signInChecks(app, back);
  pressX(b);
  check((await exited(b, 8000)) !== null, 'it closes again');
} catch (e) {
  check(false, e.message);
} finally {
  for (const p of running) if (p.exitCode === null) p.kill();
  await sleep(1500); // WebView2 releases its files shortly after
  // Only this test's own data: we checked above that there was none before.
  for (const d of DATA) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
console.log(failed ? `${failed} problem(s)` : 'All desktop checks passed');
process.exit(failed ? 1 : 0);
