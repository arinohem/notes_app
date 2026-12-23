// Drives a "Notes Test" window through WebView2's debugging port. Notes Test
// (src-tauri/tauri.test.conf.json) is the same app with its own name, program
// file and data folder, so the tests never touch the real Notes or its data.

import { spawn, execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const DATA = ['LOCALAPPDATA', 'APPDATA'].map((v) => join(process.env[v], 'io.github.arinohem.notes-app.test'));
const PORT = 9333;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
export const failures = () => failed;
export const check = (ok, msg) => {
  console.log((ok ? 'OK   ' : 'FAIL ') + msg);
  if (!ok) failed++;
};
export async function until(fn, what, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out: ${what}`);
    await sleep(100);
  }
}

export const start = (exe) => {
  const p = spawn(exe, [], { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}` }, stdio: 'ignore' });
  p.done = new Promise((r) => p.on('exit', (code) => r({ code })));
  return p;
};
export const exited = (p, ms) => Promise.race([p.done, sleep(ms).then(() => null)]);
export const ps = (script) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' }).trim();
// The same request Windows sends when the X button is clicked.
export const pressX = (p) => ps(`(Get-Process -Id ${p.pid}).CloseMainWindow()`);

export async function connect() {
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

export function requireCleanState() {
  if (ps('@(Get-Process notes_app_test -ErrorAction SilentlyContinue).Count') !== '0') throw new Error('Notes Test is already running; close it first.');
  removeTestData(); // left over if an earlier test was interrupted
}
export const removeTestData = () => DATA.filter(existsSync).forEach((d) => rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }));
