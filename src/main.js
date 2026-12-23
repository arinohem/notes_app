import './style.css';
import { createNote, titleOf, previewOf, visibleNotes, formatDate, SORTS } from './model.js';
import * as store from './store.js';
import { createEditor } from './editor.js';
import { exportPayload, mergeImport } from './backup.js';
import { registerSW } from 'virtual:pwa-register';
import { createSync } from './sync-ui.js';
import { isDirty } from './sync-core.js';
import { IS_DESKTOP, saveBeforeClose, desktopVersion, watchForUpdates, installUpdate } from './platform.js';

const $ = (id) => document.getElementById(id);
const app = $('app');
const listEl = $('noteList');
const searchEl = $('search');
const narrow = window.matchMedia('(max-width: 720px)');

const state = {
  notes: new Map(),
  current: null, // id of the open note
  view: 'all', // 'all' | 'trash'
  query: '',
  sort: { by: 'modified', dir: 'desc' },
};

// ---- Saving ----------------------------------------------------------------

const dirtyNotes = new Set();
let saveTimer = null;
let posTimer = null;

function scheduleSave(id) {
  dirtyNotes.add(id);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushNotes, 400);
}

async function flushNotes() {
  clearTimeout(saveTimer);
  const ids = [...dirtyNotes];
  dirtyNotes.clear();
  try {
    await Promise.all(ids.map((id) => state.notes.get(id) && store.putNote(state.notes.get(id))));
  } catch (e) {
    ids.forEach((id) => dirtyNotes.add(id)); // still unsaved: try again next time
    throw e;
  }
  renderSaveState();
}

function schedulePosition() {
  clearTimeout(posTimer);
  posTimer = setTimeout(flushPosition, 500);
}

async function flushPosition() {
  clearTimeout(posTimer);
  if (state.current && state.view === 'all') await store.putPosition(state.current, editor.getPosition());
}

const flushAll = () => Promise.all([flushNotes(), flushPosition()]);

document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && flushAll());
window.addEventListener('pagehide', flushAll);
saveBeforeClose(flushAll);

// ---- Editor ----------------------------------------------------------------

const editor = createEditor($('editorHost'), {
  linkButton: $('linkButton'),
  onChange(text) {
    const note = state.notes.get(state.current);
    if (!note) return;
    note.content = text;
    note.modified = Date.now();
    note.device = sync.me;
    scheduleSave(note.id);
    renderListSoon();
    sync.soon();
  },
  onPosition: schedulePosition,
  // Leaving the editor (clicking elsewhere) saves at once and syncs soon.
  onBlur() {
    flushAll();
    sync.soon(500);
  },
});
window.__notesEditorView = editor.view; // used by the browser tests

// ---- List rendering --------------------------------------------------------

let renderPending = false;
function renderListSoon() {
  if (renderPending) return;
  renderPending = true;
  requestAnimationFrame(() => {
    renderPending = false;
    renderList();
  });
}

const PIN_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3h6l-1 5 3 3v2h-4v6l-1 2-1-2v-6H7v-2l3-3z"/></svg>';

function renderList() {
  const notes = visibleNotes([...state.notes.values()], { view: state.view, query: state.query, ...state.sort });
  listEl.replaceChildren();
  for (const note of notes) {
    const li = document.createElement('li');
    li.className = 'note-row' + (note.id === state.current ? ' selected' : '') + (note.pinned ? ' pinned' : '') + (isDirty(note) ? ' dirty' : '');
    li.dataset.id = note.id;

    const text = document.createElement('div');
    text.className = 'note-text';
    const title = document.createElement('div');
    title.className = 'note-title';
    title.dir = 'auto';
    title.textContent = titleOf(note);
    const preview = document.createElement('div');
    preview.className = 'note-preview';
    preview.dir = 'auto';
    preview.textContent = previewOf(note);
    text.append(title, preview);

    const meta = document.createElement('div');
    meta.className = 'note-meta';
    const date = document.createElement('span');
    date.className = 'note-date';
    date.textContent = formatDate(state.view === 'trash' ? note.deletedAt : note.modified);
    meta.append(date);
    if (state.view === 'all') {
      const pin = document.createElement('button');
      pin.className = 'pin-toggle';
      pin.title = note.pinned ? 'Unpin' : 'Pin to top';
      pin.setAttribute('aria-label', pin.title);
      pin.setAttribute('aria-pressed', String(note.pinned));
      pin.innerHTML = PIN_SVG;
      pin.addEventListener('click', (e) => {
        e.stopPropagation();
        togglePin(note.id);
      });
      meta.append(pin);
    }
    li.append(text, meta);
    // The open note's row: stop editing (save, sync, release the cursor).
    // Another row: open that note, ready to read; a click inside edits it.
    li.addEventListener('click', () => (note.id === state.current && state.view === 'all' && !narrow.matches ? finishEditing() : openNote(note.id, { user: true, focus: false })));
    listEl.append(li);
  }
  $('emptyList').hidden = notes.length > 0;
  $('emptyList').textContent = state.query ? 'No notes match your search.' : state.view === 'trash' ? 'Trash is empty.' : 'No notes yet. Tap + to write one.';
  $('emptyTrash').hidden = state.view !== 'trash' || notes.length === 0;
  $('sortLabel').textContent = state.view === 'trash' ? 'Trash · most recently deleted first' : `Pinned first · ${SORTS[state.sort.by].label} ${state.sort.dir === 'desc' ? '↓' : '↑'}`;
  $('noteCount').textContent = `${[...state.notes.values()].filter((n) => !n.deleted).length} notes`;
  renderToolbar();
}

async function finishEditing() {
  editor.blur();
  await flushAll();
  renderList();
  sync.soon(300);
}

// The small "Saved" sign in the editor bar.
function renderSaveState() {
  const el = $('saveState');
  const note = state.notes.get(state.current);
  if (!note || state.view !== 'all') {
    el.textContent = '';
    return;
  }
  if (dirtyNotes.has(note.id)) el.textContent = 'Saving…';
  else if (sync.signedIn && !isDirty(note)) el.textContent = 'Saved · in Dropbox';
  else el.textContent = 'Saved';
  el.title = sync.signedIn && isDirty(note) ? 'Saved on this device; it will be sent to Dropbox at the next sync.' : '';
}

function renderToolbar() {
  renderSaveState();
  const note = state.notes.get(state.current);
  const inTrash = state.view === 'trash';
  $('pinButton').hidden = inTrash || !note;
  $('trashButton').hidden = inTrash || !note;
  $('restoreButton').hidden = !inTrash || !note;
  $('deleteForeverButton').hidden = !inTrash || !note;
  if (note) {
    $('pinButton').setAttribute('aria-pressed', String(note.pinned));
    $('pinButton').title = note.pinned ? 'Unpin' : 'Pin to top';
  }
  $('editorEmpty').hidden = !!note;
  $('editorHost').hidden = !note || inTrash;
  $('trashPreview').hidden = !note || !inTrash;
}

// ---- Actions -------------------------------------------------------------

// Record a change made on this device (other than typing) and schedule a sync.
function touched(note) {
  note.device = sync.me;
  sync.soon();
}

// Remember a permanent deletion so the Dropbox copy is removed at next sync.
async function addTombstone(note) {
  if (!note.rev) return;
  const list = (await store.getKV('tombstones')) || [];
  list.push({ id: note.id, rev: note.rev });
  await store.putKV('tombstones', list);
}

async function leaveCurrent() {
  if (!state.notes.get(state.current)) return;
  await flushAll();
  await discardIfEmpty(state.current);
}

// A new note left empty is discarded, so stray taps on + leave no litter.
// (A note that was already synced is kept, even if emptied.)
async function discardIfEmpty(id) {
  const note = state.notes.get(id);
  if (note && !note.deleted && !note.rev && note.content.trim() === '') {
    state.notes.delete(id);
    dirtyNotes.delete(id);
    await store.deleteNoteForever(id);
  }
}

async function openNote(id, { user = false, focus = user } = {}) {
  if (id !== state.current) await leaveCurrent();
  const note = state.notes.get(id);
  if (!note) return;
  state.current = id;
  if (state.view === 'trash') {
    $('trashPreview').textContent = note.content;
  } else {
    const pos = await store.getPosition(id);
    editor.load(note.content, pos);
    store.putKV('lastOpen', id);
  }
  renderList();
  if (narrow.matches && user) showEditorPane();
  if (focus && state.view === 'all' && !narrow.matches) editor.focus();
}

// Start a new note at once, even while another is open: the open note is
// saved (and discarded if empty) in the background. The switch happens
// synchronously, inside the tap, so the phone keeps or opens its keyboard.
async function newNote() {
  if (state.view === 'trash') await setView('all');
  state.query = '';
  searchEl.value = '';
  const prevId = state.notes.has(state.current) ? state.current : null;
  const prevPos = prevId ? editor.getPosition() : null;
  clearTimeout(posTimer);
  const note = createNote();
  note.device = sync.me;
  state.notes.set(note.id, note);
  state.current = note.id;
  editor.load('', null);
  renderList(); // shows the editor if no note was open
  if (narrow.matches) showEditorPane();
  editor.focus();
  store.putKV('lastOpen', note.id);
  if (prevId) {
    await store.putPosition(prevId, prevPos);
    await flushNotes();
    await discardIfEmpty(prevId);
    renderList();
  }
}

function togglePin(id) {
  const note = state.notes.get(id);
  if (!note) return;
  note.pinned = !note.pinned; // pinning does not change the modified date
  touched(note);
  store.putNote(note);
  renderList();
}

function nextNoteAfter(id) {
  const list = visibleNotes([...state.notes.values()], { view: state.view, query: state.query, ...state.sort });
  const i = list.findIndex((n) => n.id === id);
  return list[i + 1] || list[i - 1] || null;
}

async function trashCurrent() {
  const note = state.notes.get(state.current);
  if (!note) return;
  await flushAll();
  const next = nextNoteAfter(note.id);
  if (note.content.trim() === '' && !note.rev) {
    state.notes.delete(note.id);
    await store.deleteNoteForever(note.id);
  } else {
    note.deleted = true;
    note.deletedAt = Date.now();
    touched(note);
    await store.putNote(note);
  }
  state.current = null;
  afterRemoval(next);
}

async function restoreCurrent() {
  const note = state.notes.get(state.current);
  if (!note) return;
  const next = nextNoteAfter(note.id);
  note.deleted = false;
  note.deletedAt = null;
  touched(note);
  await store.putNote(note);
  state.current = null;
  afterRemoval(next);
  toast('Note restored');
}

async function deleteCurrentForever() {
  const note = state.notes.get(state.current);
  if (!note) return;
  if (!confirm(`Delete “${titleOf(note)}” permanently? This cannot be undone.`)) return;
  const next = nextNoteAfter(note.id);
  await store.saveHistory(note, 'deleted permanently');
  await addTombstone(note);
  state.notes.delete(note.id);
  await store.deleteNoteForever(note.id);
  state.current = null;
  afterRemoval(next);
  sync.soon();
}

async function emptyTrash() {
  const trashed = [...state.notes.values()].filter((n) => n.deleted);
  if (!trashed.length) return;
  if (!confirm(`Permanently delete ${trashed.length} note(s) in the trash? This cannot be undone.`)) return;
  for (const n of trashed) {
    await store.saveHistory(n, 'deleted permanently (trash emptied)');
    await addTombstone(n);
    state.notes.delete(n.id);
    await store.deleteNoteForever(n.id);
  }
  state.current = null;
  renderList();
  sync.soon();
}

function afterRemoval(next) {
  if (narrow.matches) {
    showListPane();
    renderList();
  } else if (next) {
    openNote(next.id);
  } else {
    renderList();
  }
}

async function setView(view) {
  if (view === state.view) return closeSidebar();
  await leaveCurrent();
  state.view = view;
  app.classList.toggle('trash-view', view === 'trash');
  state.current = null;
  document.querySelectorAll('[data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  $('newButton').hidden = view === 'trash';
  closeSidebar();
  showListPane();
  renderList();
}

// ---- Panes (phone layout) and history -----------------------------------

function showEditorPane() {
  if (!app.classList.contains('show-editor')) {
    app.classList.add('show-editor');
    history.pushState({ pane: 'editor' }, '');
    store.putKV('lastPane', 'editor');
  }
}

function showListPane() {
  if (app.classList.contains('show-editor')) {
    app.classList.remove('show-editor');
    store.putKV('lastPane', 'list');
    if (history.state?.pane === 'editor') history.back();
  }
}

window.addEventListener('popstate', () => {
  if (app.classList.contains('show-editor')) {
    app.classList.remove('show-editor');
    store.putKV('lastPane', 'list');
    editor.blur();
    leaveCurrent().then(renderList);
  }
});

// ---- Sidebar, sort menu, settings ------------------------------------------

const openSidebar = () => app.classList.add('show-sidebar');
const closeSidebar = () => app.classList.remove('show-sidebar');

function renderSortMenu() {
  const menu = $('sortMenu');
  menu.replaceChildren();
  for (const [key, s] of Object.entries(SORTS)) {
    const b = document.createElement('button');
    b.className = 'menu-item' + (state.sort.by === key ? ' active' : '');
    b.textContent = s.label;
    b.addEventListener('click', () => setSort(key, state.sort.by === key ? state.sort.dir : s.defaultDir));
    menu.append(b);
  }
  const dir = document.createElement('button');
  dir.className = 'menu-item';
  dir.textContent = state.sort.dir === 'desc' ? 'Order: newest / Z first ↓ (tap to reverse)' : 'Order: oldest / A first ↑ (tap to reverse)';
  if (state.sort.by === 'alpha') dir.textContent = state.sort.dir === 'asc' ? 'Order: A → Z (tap to reverse)' : 'Order: Z → A (tap to reverse)';
  dir.addEventListener('click', () => setSort(state.sort.by, state.sort.dir === 'desc' ? 'asc' : 'desc'));
  menu.append(dir);
}

function setSort(by, dir) {
  state.sort = { by, dir };
  store.putKV('sort', state.sort);
  renderSortMenu();
  renderList();
}

async function exportNotes() {
  await flushAll();
  const json = JSON.stringify(exportPayload([...state.notes.values()]), null, 2);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const file = new File([json], `notes-backup-${stamp}.json`, { type: 'application/json' });
  if (narrow.matches && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: 'Notes backup' });
      return;
    } catch (e) {
      if (e.name === 'AbortError') return;
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

async function importNotes(file) {
  let payload;
  try {
    payload = JSON.parse(await file.text());
  } catch {
    return alert('This file is not a valid backup (it is not JSON).');
  }
  await flushAll();
  const result = mergeImport([...state.notes.values()], payload);
  if (result.error) return alert(result.error);
  for (const n of result.changed) {
    const old = state.notes.get(n.id);
    if (old) await store.saveHistory(old, 'replaced by newer copy from backup');
    state.notes.set(n.id, n);
    await store.putNote(n);
  }
  const open = state.notes.get(state.current);
  if (open && state.view === 'all' && result.changed.some((n) => n.id === open.id)) editor.load(open.content, editor.getPosition());
  renderList();
  alert(`Backup read: ${result.total} notes.\nAdded: ${result.added}\nUpdated (backup was newer): ${result.updated}\nUnchanged (this device was newer or identical): ${result.skipped}`);
}

let toastTimer;
function toast(msg, ms = 2500) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}
$('toast').addEventListener('click', () => ($('toast').hidden = true));

// ---- Sync ------------------------------------------------------------------

const sync = createSync({
  state,
  flush: flushAll,
  renderList: renderListSoon,
  toast,
  closeSidebar: () => closeSidebar(),
  // A newer version of a note arrived from Dropbox.
  noteReplaced(id) {
    const note = state.notes.get(id);
    if (id === state.current && note) {
      if (state.view === 'all' && !note.deleted) editor.load(note.content, editor.getPosition());
      else if (state.view === 'trash') $('trashPreview').textContent = note.content;
    }
    renderListSoon();
  },
  // A note was deleted permanently on another device.
  noteRemoved(id) {
    if (id === state.current) {
      state.current = null;
      if (narrow.matches) showListPane();
    }
    renderListSoon();
  },
});

// ---- Wiring ----------------------------------------------------------------

$('menuButton').addEventListener('click', openSidebar);
$('scrim').addEventListener('click', closeSidebar);
document.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
$('newButton').addEventListener('click', newNote);
$('editorNewButton').addEventListener('click', newNote);
// Keep the editor (and the phone keyboard) focused when tapping these.
for (const id of ['newButton', 'editorNewButton']) $(id).addEventListener('mousedown', (e) => e.preventDefault());
$('backButton').addEventListener('click', async () => {
  showListPane();
  editor.blur();
  await leaveCurrent();
  renderList();
});
$('pinButton').addEventListener('click', () => state.current && togglePin(state.current));
$('trashButton').addEventListener('click', trashCurrent);
$('restoreButton').addEventListener('click', restoreCurrent);
$('deleteForeverButton').addEventListener('click', deleteCurrentForever);
$('emptyTrash').addEventListener('click', emptyTrash);
$('sortLabel').addEventListener('click', () => {
  if (state.view === 'trash') return;
  const m = $('sortMenu');
  m.hidden = !m.hidden;
  if (!m.hidden) renderSortMenu();
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('#sortMenu, #sortLabel')) $('sortMenu').hidden = true;
});
$('exportButton').addEventListener('click', () => {
  closeSidebar();
  exportNotes();
});
$('importButton').addEventListener('click', () => $('importFile').click());
$('importFile').addEventListener('change', (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  closeSidebar();
  if (f) importNotes(f);
});

searchEl.addEventListener('input', () => {
  state.query = searchEl.value;
  renderList();
});
searchEl.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    searchEl.value = '';
    state.query = '';
    renderList();
  }
});

const updateSW = registerSW({
  onNeedRefresh() {
    $('updateBanner').hidden = false;
  },
});
$('updateButton').addEventListener('click', async () => {
  if (IS_DESKTOP) return updateDesktop();
  await flushAll();
  updateSW(true);
});

async function updateDesktop() {
  const button = $('updateButton');
  button.disabled = true;
  $('updateText').textContent = 'Downloading the new version…';
  try {
    await installUpdate(flushAll); // on success the app closes and restarts
  } catch (e) {
    $('updateText').textContent = `The update was not installed (${e?.message || e}).`;
    button.textContent = 'Try again';
    button.disabled = false;
  }
}
watchForUpdates((version) => {
  $('updateText').textContent = `Notes ${version} is available.`;
  $('updateButton').textContent = 'Update and restart';
  $('updateBanner').hidden = false;
});
if (IS_DESKTOP) {
  desktopVersion().then((v) => {
    $('appVersion').textContent = `Notes for Windows, version ${v}`;
    $('appVersion').hidden = false;
  });
}

// ---- Start -----------------------------------------------------------------

async function start() {
  store.requestPersistence();
  const [notes, sort, lastOpen, lastPane] = await Promise.all([store.allNotes(), store.getKV('sort'), store.getKV('lastOpen'), store.getKV('lastPane')]);
  for (const n of notes) state.notes.set(n.id, n);
  if (sort && SORTS[sort.by]) state.sort = sort;
  renderList();
  await sync.start();
  // Reopen the last note where it was left. On the phone, only if the app
  // was closed while that note was open; otherwise start on the list.
  const last = state.notes.get(lastOpen);
  if (last && !last.deleted && (!narrow.matches || lastPane === 'editor')) {
    await openNote(last.id, { user: narrow.matches, focus: !narrow.matches });
  } else if (!narrow.matches) {
    const first = visibleNotes([...state.notes.values()], { ...state.sort })[0];
    if (first) await openNote(first.id);
  }
}

start();
