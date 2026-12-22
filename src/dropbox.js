// Dropbox sign-in (OAuth 2 with PKCE: no secret in the app) and the few API
// calls the sync engine needs. Paths are inside the app's own folder.

import { DROPBOX_APP_KEY } from './config.js';
import { ConflictError, CursorReset } from './sync-core.js';
import { IS_DESKTOP, DESKTOP_REDIRECT, signInInBrowser } from './platform.js';

const AUTH_URL = 'https://www.dropbox.com/oauth2/authorize';
const TOKEN_URL = 'https://api.dropboxapi.com/oauth2/token';
const RPC = 'https://api.dropboxapi.com/2/';
const CONTENT = 'https://content.dropboxapi.com/2/';

export class NeedsSignIn extends Error {
  constructor(msg = 'Dropbox sign-in needed') {
    super(msg);
    this.needsSignIn = true;
  }
}

export const redirectUri = () => (IS_DESKTOP ? DESKTOP_REDIRECT : location.origin + import.meta.env.BASE_URL);
export const isConfigured = () => !!DROPBOX_APP_KEY;

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randomString = (n = 48) => b64url(crypto.getRandomValues(new Uint8Array(n)));

// Header values must be ASCII: escape everything else as \uXXXX.
const asciiJson = (obj) => JSON.stringify(obj).replace(/[\u007f-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createDropbox({ loadTokens, saveTokens }) {
  let tokens = null; // {access, expiresAt, refresh}

  async function current() {
    if (!tokens) tokens = (await loadTokens()) || null;
    return tokens;
  }

  // Web: leaves the page; finishSignIn completes the sign-in on return.
  // Desktop: completes it here, with the same results as finishSignIn.
  async function beginSignIn() {
    const verifier = randomString(48);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    const state = randomString(16);
    const q = new URLSearchParams({
      client_id: DROPBOX_APP_KEY,
      response_type: 'code',
      code_challenge: b64url(digest),
      code_challenge_method: 'S256',
      token_access_type: 'offline',
      redirect_uri: redirectUri(),
      state,
    });
    if (IS_DESKTOP) {
      const answer = await signInInBrowser(`${AUTH_URL}?${q}`, state);
      return answer === null ? false : completeSignIn(new URLSearchParams(answer), { verifier, state });
    }
    localStorage.setItem('notes_app_pkce', JSON.stringify({ verifier, state }));
    location.assign(`${AUTH_URL}?${q}`);
  }

  // Called at start-up: completes a sign-in if Dropbox just sent us back.
  // Returns true (signed in), false (nothing to do) or an error message.
  async function finishSignIn() {
    if (IS_DESKTOP) return false;
    const params = new URLSearchParams(location.search);
    if (!params.get('code') && !params.get('error_description') && !params.get('error')) return false;
    history.replaceState(null, '', redirectUri());
    const saved = JSON.parse(localStorage.getItem('notes_app_pkce') || 'null');
    localStorage.removeItem('notes_app_pkce');
    return completeSignIn(params, saved);
  }

  async function completeSignIn(params, saved) {
    const code = params.get('code');
    const err = params.get('error_description') || params.get('error');
    if (err) return `Dropbox: ${err}`;
    if (!saved || saved.state !== params.get('state')) return 'Sign-in could not be verified (state mismatch). Please try again.';
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      body: new URLSearchParams({ code, grant_type: 'authorization_code', code_verifier: saved.verifier, client_id: DROPBOX_APP_KEY, redirect_uri: redirectUri() }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return `Dropbox refused the sign-in: ${data.error_description || data.error || res.status}`;
    tokens = { access: data.access_token, expiresAt: Date.now() + (data.expires_in || 14400) * 1000, refresh: data.refresh_token || null, account: data.account_id };
    await saveTokens(tokens);
    return true;
  }

  async function refresh() {
    const t = await current();
    if (!t?.refresh) throw new NeedsSignIn('Dropbox session expired');
    const res = await fetch(TOKEN_URL, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: t.refresh, client_id: DROPBOX_APP_KEY }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new NeedsSignIn(`Dropbox session expired (${data.error || res.status})`);
    tokens = { ...t, access: data.access_token, expiresAt: Date.now() + (data.expires_in || 14400) * 1000 };
    await saveTokens(tokens);
  }

  async function accessToken() {
    const t = await current();
    if (!t) throw new NeedsSignIn();
    if (Date.now() > t.expiresAt - 60_000) await refresh();
    return tokens.access;
  }

  // One HTTP call with token refresh and retry on rate limits / server errors.
  async function call(url, init) {
    for (let attempt = 0; ; attempt++) {
      const token = await accessToken();
      let res;
      try {
        res = await fetch(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } });
      } catch (e) {
        if (attempt < 2) {
          await sleep(1000 * (attempt + 1));
          continue;
        }
        const off = new Error('No connection to Dropbox');
        off.offline = true;
        throw off;
      }
      if (res.status === 401) {
        if (attempt === 0 && tokens?.refresh) {
          await refresh();
          continue;
        }
        throw new NeedsSignIn('Dropbox session expired');
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 3) {
        const wait = Number(res.headers.get('Retry-After')) || 2 ** attempt;
        await sleep(wait * 1000);
        continue;
      }
      if (res.status === 409) {
        const body = await res.json().catch(() => ({}));
        const summary = body.error_summary || '';
        const e = new Error(`Dropbox: ${summary}`);
        e.summary = summary;
        e.notFound = /not_found/.test(summary);
        throw e;
      }
      if (!res.ok) {
        const text = await res.text();
        // The token lacks a permission ("scope"): only a new sign-in fixes it,
        // after the permission is ticked and submitted in the App Console.
        if (/required scope|missing_scope|not permitted to access this endpoint/i.test(text)) {
          const scope = (text.match(/scope '([^']+)'/) || [])[1];
          throw new NeedsSignIn(`Dropbox has not given this app permission${scope ? ` “${scope}”` : ''}. In the Dropbox App Console, Permissions tab, tick files.metadata.read, files.metadata.write, files.content.read and files.content.write, tap Submit, then tap Reconnect Dropbox here.`);
        }
        throw new Error(`Dropbox error ${res.status}: ${text.slice(0, 300)}`);
      }
      return res;
    }
  }

  const rpc = async (endpoint, body) => (await call(RPC + endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();

  async function upload(path, text, mode, autorename) {
    const arg = { path, mode, autorename, mute: true, strict_conflict: true };
    const res = await call(CONTENT + 'files/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'Dropbox-API-Arg': asciiJson(arg) },
      body: new Blob([text], { type: 'text/plain' }),
    });
    return res.json();
  }

  async function download(path) {
    const res = await call(CONTENT + 'files/download', { method: 'POST', headers: { 'Dropbox-API-Arg': asciiJson({ path }) } });
    const meta = JSON.parse(res.headers.get('Dropbox-API-Result') || 'null');
    if (!meta?.rev) throw new Error('Dropbox did not report the file version');
    return { text: await res.text(), rev: meta.rev };
  }

  const toEntry = (e) => (e['.tag'] === 'file' ? { path: e.path_lower, rev: e.rev } : e['.tag'] === 'deleted' ? { path: e.path_lower, deleted: true } : null);

  async function pageThrough(first) {
    const entries = [];
    let page = first;
    for (;;) {
      for (const e of page.entries) {
        const x = toEntry(e);
        if (x) entries.push(x);
      }
      if (!page.has_more) return { entries, cursor: page.cursor };
      page = await rpc('files/list_folder/continue', { cursor: page.cursor });
    }
  }

  return {
    isSignedIn: async () => !!(await current()),
    beginSignIn,
    finishSignIn,
    async signOut() {
      try {
        await rpc('auth/token/revoke', null);
      } catch {
        /* signing out locally is enough */
      }
      tokens = null;
      await saveTokens(null);
    },
    async account() {
      return rpc('users/get_current_account', null);
    },

    // ---- The interface used by sync-core ----
    async listAll() {
      try {
        return await pageThrough(await rpc('files/list_folder', { path: '/notes', include_deleted: true, limit: 2000 }));
      } catch (e) {
        if (!e.notFound) throw e;
        await rpc('files/create_folder_v2', { path: '/notes', autorename: false }).catch((c) => {
          if (!/conflict/.test(c.summary || '')) throw c;
        });
        return pageThrough(await rpc('files/list_folder', { path: '/notes', include_deleted: true, limit: 2000 }));
      }
    },
    async listChanges(cursor) {
      try {
        return await pageThrough(await rpc('files/list_folder/continue', { cursor }));
      } catch (e) {
        if (/reset/.test(e.summary || '')) throw new CursorReset();
        throw e;
      }
    },
    download,
    async upload(path, text, rev) {
      try {
        const meta = await upload(path, text, rev ? { '.tag': 'update', update: rev } : { '.tag': 'add' }, false);
        return { rev: meta.rev };
      } catch (e) {
        if (/conflict/.test(e.summary || '')) throw new ConflictError();
        throw e;
      }
    },
    async archive(path, text) {
      await upload(path, text, { '.tag': 'add' }, true);
    },
    async remove(path, rev) {
      try {
        await rpc('files/delete_v2', rev ? { path, parent_rev: rev } : { path });
        return true;
      } catch (e) {
        if (e.notFound || /conflict|parent_rev/.test(e.summary || '')) return false;
        throw e;
      }
    },

    // ---- Small JSON files (device list) with the same rev check ----
    async readJson(path) {
      try {
        const { text, rev } = await download(path);
        return { data: JSON.parse(text), rev };
      } catch (e) {
        if (e.notFound) return { data: null, rev: null };
        throw e;
      }
    },
    async writeJson(path, data, rev) {
      return this.upload(path, JSON.stringify(data, null, 2), rev);
    },

    // Waits until something changes in /notes or ~timeout seconds pass.
    // This call is not authenticated with the token (Dropbox's design).
    async waitForChange(cursor, timeout = 120) {
      const res = await fetch('https://notify.dropboxapi.com/2/files/list_folder/longpoll', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=dropbox-cors-hack' },
        body: JSON.stringify({ cursor, timeout }),
      });
      if (!res.ok) throw new Error(`longpoll ${res.status}`);
      return res.json(); // {changes, backoff?}
    },
  };
}
