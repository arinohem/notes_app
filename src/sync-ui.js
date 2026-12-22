// Connects the sync engine to the app: Dropbox sign-in, the device list and
// its ranking, when to sync, and the sync status / Force sync / settings UI.

import * as store from './store.js';
import { createDropbox, isConfigured, NeedsSignIn } from './dropbox.js';
import { syncOnce, isDirty } from './sync-core.js';
import { newId, titleOf, formatDate } from './model.js';
import { IS_DESKTOP } from './platform.js';

const DEVICES_PATH = '/devices.json';
const $ = (id) => document.getElementById(id);

function guessDeviceName() {
  if (IS_DESKTOP) return 'Windows app';
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android phone' : 'Android tablet';
  if (/Windows/.test(ua)) return 'Windows PC';
  if (/Macintosh/.test(ua)) return 'Mac';
  return 'This device';
}

export function createSync(app) {
  const dbx = createDropbox({ loadTokens: () => store.getKV('dropboxTokens'), saveTokens: (t) => store.putKV('dropboxTokens', t) });
  const s = {
    me: null,
    myName: null,
    devices: [], // [{id, name}] in priority order
    devicesRev: null,
    signedIn: false,
    running: false,
    again: false,
    status: 'off', // off | idle | syncing | offline | error | signin
    message: '',
    lastSync: null,
  };
  let timer = null;
  let polling = false;

  // ---- This device's storage, as the engine sees it ------------------------
  const local = {
    notes: async () => [...app.state.notes.values()].map((n) => ({ ...n })),
    get: async (id) => (app.state.notes.has(id) ? { ...app.state.notes.get(id) } : undefined),
    async put(rec, seen) {
      const cur = app.state.notes.get(rec.id);
      if (cur && seen && cur.modified !== seen.modified) return false; // edited meanwhile
      if (cur && !seen && isDirty(cur)) return false;
      app.state.notes.set(rec.id, rec);
      await store.putNote(rec);
      app.noteReplaced(rec.id);
      return true;
    },
    async setSync(id, rev, base) {
      const cur = app.state.notes.get(id);
      if (!cur) return;
      cur.rev = rev;
      cur.base = base;
      await store.putNote(cur);
    },
    async remove(id) {
      app.state.notes.delete(id);
      await store.deleteNoteForever(id);
      app.noteRemoved(id);
    },
    saveHistory: (note, reason) => store.saveHistory(note, reason),
    getCursor: () => store.getKV('cursor'),
    setCursor: (c) => store.putKV('cursor', c),
    lastArchive: async (id) => ((await store.getKV('lastArchive')) || {})[id],
    async setLastArchive(id, t) {
      const m = (await store.getKV('lastArchive')) || {};
      m[id] = t;
      await store.putKV('lastArchive', m);
    },
    tombstones: async () => (await store.getKV('tombstones')) || [],
    async clearTombstone(id) {
      await store.putKV('tombstones', ((await store.getKV('tombstones')) || []).filter((t) => t.id !== id));
    },
  };

  // ---- Devices ---------------------------------------------------------------
  const rank = (id) => {
    const i = s.devices.findIndex((d) => d.id === id);
    return i < 0 ? 999 : i;
  };
  const deviceName = (id) => s.devices.find((d) => d.id === id)?.name || (id ? 'another device' : 'unknown');

  async function loadDevices() {
    for (let attempt = 0; attempt < 3; attempt++) {
      const { data, rev } = await dbx.readJson(DEVICES_PATH);
      const list = Array.isArray(data?.devices) ? data.devices : [];
      const mine = list.find((d) => d.id === s.me);
      if (mine && mine.name === s.myName) {
        s.devices = list;
        s.devicesRev = rev;
        await store.putKV('devices', list);
        return;
      }
      const next = mine ? list.map((d) => (d.id === s.me ? { ...d, name: s.myName } : d)) : [...list, { id: s.me, name: s.myName, added: new Date().toISOString() }];
      try {
        const r = await dbx.writeJson(DEVICES_PATH, { devices: next }, rev);
        s.devices = next;
        s.devicesRev = r.rev;
        await store.putKV('devices', next);
        return;
      } catch (e) {
        if (!e.conflict) throw e; // someone else changed the list: read again
      }
    }
  }

  // Save a new priority order. If the list changed meanwhile (for example a
  // new device joined), apply the chosen order to the current list and retry.
  async function saveRanking(list) {
    const order = list.map((d) => d.id);
    for (let attempt = 0; attempt < 4; attempt++) {
      const { data, rev } = await dbx.readJson(DEVICES_PATH);
      const current = Array.isArray(data?.devices) ? data.devices : list;
      const pos = (d) => (order.includes(d.id) ? order.indexOf(d.id) : order.length);
      const next = [...current].sort((a, b) => pos(a) - pos(b));
      try {
        const r = await dbx.writeJson(DEVICES_PATH, { devices: next }, rev);
        s.devices = next;
        s.devicesRev = r.rev;
        await store.putKV('devices', next);
        break;
      } catch (e) {
        if (!e.conflict) {
          app.toast(`Could not save the new order: ${e.message}`, 6000);
          break;
        }
      }
    }
    renderSettings();
  }

  // ---- Running syncs ---------------------------------------------------------
  function setStatus(status, message = '') {
    s.status = status;
    s.message = message;
    renderStatus();
  }

  async function run({ mode = 'normal', full = false } = {}) {
    if (!s.signedIn) return;
    if (s.running) {
      s.again = true;
      return;
    }
    s.running = true;
    clearTimeout(timer);
    setStatus('syncing');
    try {
      await app.flush();
      await loadDevices();
      const report = await syncOnce(dbx, local, { me: s.me, rank, deviceName, mode, full: full || mode !== 'normal' });
      s.lastSync = Date.now();
      await store.putKV('lastSync', s.lastSync);
      for (const c of report.conflicts) {
        const note = app.state.notes.get(c.id);
        const t = note ? `“${titleOf(note)}”` : 'a note';
        app.toast(c.winner === 'local' ? `${t} was also changed on ${c.other}. This device's version was kept; the other is in the history.` : `${t} was also changed on ${c.other}, which has priority. Your version is saved in the history.`, 7000);
      }
      if (report.errors.length) setStatus('error', report.errors.slice(0, 3).join('\n'));
      else setStatus('idle');
      app.renderList();
    } catch (e) {
      if (e.needsSignIn) setStatus('signin', e.message);
      else if (e.offline) setStatus('offline', 'No connection. Changes are kept on this device and will sync later.');
      else setStatus('error', e.message);
    } finally {
      s.running = false;
      if (s.again) {
        s.again = false;
        setTimeout(() => run(), 500);
      } else {
        watchForChanges();
      }
    }
  }

  // Ask Dropbox to tell us when something changes, while the app is visible.
  async function watchForChanges() {
    if (polling || !s.signedIn || document.visibilityState !== 'visible' || s.status !== 'idle') return;
    const cursor = await store.getKV('cursor');
    if (!cursor) return;
    polling = true;
    try {
      const r = await dbx.waitForChange(cursor, 90);
      polling = false;
      if (r.backoff) await new Promise((res) => setTimeout(res, r.backoff * 1000));
      if (document.visibilityState !== 'visible') return;
      if (r.changes) run();
      else watchForChanges();
    } catch {
      polling = false;
      setTimeout(watchForChanges, 30_000);
    }
  }

  const soon = (ms = 2500) => {
    if (!s.signedIn) return renderStatus();
    clearTimeout(timer);
    timer = setTimeout(() => run(), ms);
    renderStatus();
  };

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') soon(300);
    else if (s.signedIn && pendingCount() > 0) run(); // try to send before the app is hidden
  });
  window.addEventListener('online', () => soon(500));
  window.addEventListener('offline', () => s.signedIn && setStatus('offline', 'No connection. Changes are kept on this device and will sync later.'));

  // ---- Status button and menu --------------------------------------------------
  const pendingCount = () => [...app.state.notes.values()].filter(isDirty).length;

  function renderStatus() {
    const btn = $('syncButton');
    const pending = s.signedIn ? pendingCount() : 0;
    let state = s.status;
    if (state === 'idle' && pending) state = 'pending';
    btn.dataset.state = state;
    const labels = {
      off: 'Sync is off',
      idle: 'All changes synced',
      pending: `${pending} change(s) waiting to sync`,
      syncing: 'Syncing…',
      offline: 'Offline',
      error: 'Sync problem',
      signin: 'Dropbox sign-in needed',
    };
    btn.title = labels[state];
    btn.setAttribute('aria-label', labels[state]);
    const panel = $('syncMenu');
    if (!panel.hidden) renderSyncMenu();
    $('noteList').classList.toggle('show-dirty', s.signedIn);
  }

  function renderSyncMenu() {
    const box = $('syncMenuBody');
    const pending = s.signedIn ? pendingCount() : 0;
    const lines = [];
    if (!isConfigured()) lines.push('Dropbox is not set up in this version yet.');
    else if (!s.signedIn) lines.push('Not connected to Dropbox. Notes stay on this device only.');
    else {
      lines.push(s.status === 'syncing' ? 'Syncing now…' : s.lastSync ? `Last sync: ${formatDate(s.lastSync)}` : 'Not synced yet.');
      lines.push(pending ? `${pending} note(s) with changes not yet in Dropbox.` : 'Everything on this device is in Dropbox.');
      if (s.status === 'offline' || s.status === 'error' || s.status === 'signin') lines.push(s.message);
    }
    box.textContent = lines.filter(Boolean).join('\n');
    const on = s.signedIn;
    $('syncNow').hidden = !on;
    $('syncLocalWins').hidden = !on;
    $('syncCloudWins').hidden = !on;
    $('syncReconnect').hidden = !(isConfigured() && (!on || s.status === 'signin'));
    $('syncReconnect').textContent = on ? 'Reconnect Dropbox' : 'Connect Dropbox';
  }

  $('syncButton').addEventListener('click', (e) => {
    e.stopPropagation();
    const m = $('syncMenu');
    m.hidden = !m.hidden;
    if (!m.hidden) renderSyncMenu();
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#syncMenu, #syncButton')) $('syncMenu').hidden = true;
  });
  $('syncNow').addEventListener('click', () => {
    $('syncMenu').hidden = true;
    run({ full: true });
  });
  $('syncLocalWins').addEventListener('click', () => {
    $('syncMenu').hidden = true;
    if (confirm(`Make this device (${s.myName}) win now?\n\nWherever this device's notes differ from Dropbox, this device's version is uploaded. The versions it replaces are kept in the history.`)) run({ mode: 'local' });
  });
  $('syncCloudWins').addEventListener('click', () => {
    $('syncMenu').hidden = true;
    if (confirm(`Replace this device's notes with the Dropbox copy?\n\nWherever they differ, the Dropbox version is taken. This device's versions are kept in its local history. Notes that exist only on this device are uploaded, not deleted.`)) run({ mode: 'remote' });
  });
  $('syncReconnect').addEventListener('click', () => connect());

  // ---- Settings dialog -------------------------------------------------------
  function renderSettings() {
    const conn = $('settingsDropbox');
    if (!isConfigured()) conn.textContent = 'Dropbox is not set up in this version yet.';
    else conn.textContent = s.signedIn ? `Connected to Dropbox${s.account ? ` as ${s.account}` : ''}.` : 'Not connected.';
    $('connectButton').hidden = !isConfigured() || s.signedIn;
    $('disconnectButton').hidden = !s.signedIn;
    $('deviceName').value = s.myName || '';
    const list = $('deviceList');
    list.replaceChildren();
    $('rankingBlock').hidden = !s.signedIn || s.devices.length === 0;
    s.devices.forEach((d, i) => {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.textContent = `${i + 1}. ${d.name}${d.id === s.me ? ' (this device)' : ''}`;
      const up = document.createElement('button');
      up.className = 'text-btn';
      up.textContent = '↑';
      up.disabled = i === 0;
      up.title = 'Give higher priority';
      up.addEventListener('click', () => {
        const next = [...s.devices];
        [next[i - 1], next[i]] = [next[i], next[i - 1]];
        saveRanking(next);
      });
      const down = document.createElement('button');
      down.className = 'text-btn';
      down.textContent = '↓';
      down.disabled = i === s.devices.length - 1;
      down.title = 'Give lower priority';
      down.addEventListener('click', () => {
        const next = [...s.devices];
        [next[i + 1], next[i]] = [next[i], next[i + 1]];
        saveRanking(next);
      });
      li.append(name, up, down);
      list.append(li);
    });
  }

  $('settingsButton').addEventListener('click', () => {
    app.closeSidebar();
    renderSettings();
    $('settingsDialog').showModal();
  });
  $('settingsClose').addEventListener('click', () => $('settingsDialog').close());
  $('connectButton').addEventListener('click', () => connect());
  $('disconnectButton').addEventListener('click', async () => {
    const pending = pendingCount();
    const warn = pending ? `\n\n${pending} note(s) have changes not yet in Dropbox. They stay on this device.` : '';
    if (!confirm(`Disconnect this device from Dropbox? Your notes stay on this device.${warn}`)) return;
    await dbx.signOut();
    s.signedIn = false;
    await store.putKV('cursor', null);
    setStatus('off');
    renderSettings();
  });
  $('deviceName').addEventListener('change', async () => {
    const name = $('deviceName').value.trim() || guessDeviceName();
    s.myName = name;
    await store.putKV('deviceName', name);
    if (s.signedIn) run();
  });

  async function connect() {
    $('syncMenu').hidden = true;
    if (!isConfigured()) return;
    await app.flush();
    if (!IS_DESKTOP) return dbx.beginSignIn(); // leaves the page; we come back with a code
    $('settingsDialog').close(); // it would cover the messages
    app.toast('Your browser is opening. Allow access on the Dropbox page, then come back here.', 10_000);
    const done = await dbx.beginSignIn().catch((e) => `Could not connect to Dropbox: ${e?.message || e}`);
    if (done === false) return; // replaced by a newer attempt
    await signInDone(done);
    if (done !== true) return;
    setStatus('idle');
    renderSettings();
    run({ full: true });
  }

  // done: true (signed in), false (nothing happened) or an error message.
  async function signInDone(done) {
    if (typeof done === 'string') app.toast(done, 8000);
    s.signedIn = await dbx.isSignedIn();
    if (done === true) {
      try {
        const acc = await dbx.account();
        s.account = acc.email;
        await store.putKV('dropboxAccount', acc.email);
      } catch {
        /* not essential */
      }
      app.toast('Connected to Dropbox. Syncing…');
    } else s.account = await store.getKV('dropboxAccount');
  }

  // ---- Start ---------------------------------------------------------------------
  async function start() {
    s.me = (await store.getKV('deviceId')) || newId();
    await store.putKV('deviceId', s.me);
    s.myName = (await store.getKV('deviceName')) || guessDeviceName();
    await store.putKV('deviceName', s.myName);
    s.devices = (await store.getKV('devices')) || [];
    s.lastSync = (await store.getKV('lastSync')) || null;
    if (isConfigured()) {
      await signInDone(await dbx.finishSignIn().catch((e) => e.message));
    }
    setStatus(s.signedIn ? 'idle' : 'off');
    if (s.signedIn) run({ full: true });
  }

  return { start, soon, run, get me() { return s.me; }, get signedIn() { return s.signedIn; } };
}

export { NeedsSignIn };
