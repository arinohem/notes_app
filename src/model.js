// Pure functions on notes. No DOM, no storage: easy to test.

export function newId() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

export function createNote(now = Date.now()) {
  return { id: newId(), content: '', created: now, modified: now, pinned: false, deleted: false, deletedAt: null, tags: [] };
}

const nonEmptyLines = (s) => s.split('\n').map((l) => l.trim()).filter(Boolean);

export function titleOf(note) {
  return nonEmptyLines(note.content)[0] || 'New note';
}

export function previewOf(note, max = 140) {
  const rest = nonEmptyLines(note.content).slice(1).join(' ');
  return rest.length > max ? rest.slice(0, max) + '…' : rest;
}

// Lowercase and strip diacritics so "citta" finds "città".
export function fold(s) {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

// Every word of the query must appear somewhere in the note.
export function matches(note, query) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = fold(note.content);
  return words.every((w) => hay.includes(w));
}

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

export const SORTS = {
  modified: { label: 'Date modified', cmp: (a, b) => a.modified - b.modified, defaultDir: 'desc' },
  created: { label: 'Date created', cmp: (a, b) => a.created - b.created, defaultDir: 'desc' },
  alpha: { label: 'Alphabetical', cmp: (a, b) => collator.compare(titleOf(a), titleOf(b)), defaultDir: 'asc' },
};

// Pinned notes first, then the rest; both groups use the chosen order.
export function sortNotes(notes, by = 'modified', dir = 'desc') {
  const s = SORTS[by] || SORTS.modified;
  const sign = dir === 'asc' ? 1 : -1;
  const cmp = (a, b) => sign * s.cmp(a, b) || a.id.localeCompare(b.id);
  const pinned = notes.filter((n) => n.pinned).sort(cmp);
  const rest = notes.filter((n) => !n.pinned).sort(cmp);
  return [...pinned, ...rest];
}

export function visibleNotes(notes, { view = 'all', query = '', by, dir } = {}) {
  const inView = notes.filter((n) => (view === 'trash' ? n.deleted : !n.deleted));
  const found = inView.filter((n) => matches(n, query));
  if (view === 'trash') return found.sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0));
  return sortNotes(found, by, dir);
}

export function formatDate(ts, now = Date.now()) {
  const d = new Date(ts);
  const sameDay = new Date(now).toDateString() === d.toDateString();
  if (sameDay) return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const sameYear = new Date(now).getFullYear() === d.getFullYear();
  return d.toLocaleDateString(undefined, sameYear ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' });
}
