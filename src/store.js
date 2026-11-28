// Local storage on this device (IndexedDB).
// Stores: notes (one record per note), positions (cursor/scroll per note,
// never synced: each device keeps its own), kv (settings and small state),
// history (earlier versions kept before a note was replaced).

const DB_NAME = 'notes_app';
const DB_VERSION = 2;
let dbPromise;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('notes')) db.createObjectStore('notes', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('positions')) db.createObjectStore('positions');
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('history')) {
        const h = db.createObjectStore('history', { autoIncrement: true });
        h.createIndex('noteId', 'noteId');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(store, mode, fn) {
  return open().then(
    (db) =>
      new Promise((resolve, reject) => {
        const t = db.transaction(store, mode);
        const s = t.objectStore(store);
        let result;
        const r = fn(s);
        if (r) r.onsuccess = () => (result = r.result);
        t.oncomplete = () => resolve(result);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      }),
  );
}

export const allNotes = () => tx('notes', 'readonly', (s) => s.getAll());
export const putNote = (note) => tx('notes', 'readwrite', (s) => s.put(note));
export const deleteNoteForever = (id) =>
  Promise.all([tx('notes', 'readwrite', (s) => s.delete(id)), tx('positions', 'readwrite', (s) => s.delete(id))]);

// Keep a copy of a note before anything replaces it wholesale
// (restore from backup now; sync and the history slider later).
export const saveHistory = (note, reason) =>
  tx('history', 'readwrite', (s) => s.add({ noteId: note.id, savedAt: Date.now(), reason, note: { ...note } }));

export const getPosition = (id) => tx('positions', 'readonly', (s) => s.get(id));
export const putPosition = (id, pos) => tx('positions', 'readwrite', (s) => s.put(pos, id));

export const getKV = (key) => tx('kv', 'readonly', (s) => s.get(key));
export const putKV = (key, value) => tx('kv', 'readwrite', (s) => s.put(value, key));

// Ask the browser not to evict our data under storage pressure.
export async function requestPersistence() {
  try {
    if (navigator.storage?.persist && !(await navigator.storage.persisted())) await navigator.storage.persist();
  } catch {
    /* not supported: nothing to do */
  }
}
