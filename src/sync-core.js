// The sync engine. No DOM and no network code here: it talks to Dropbox
// through `api` and to this device's storage through `local`, so it can be
// tested against an in-memory fake.
//
// Guarantees:
// - An upload names the Dropbox revision it replaces; if Dropbox holds a
//   different one, the upload fails with a conflict instead of overwriting.
// - The losing side of a conflict is kept: in Dropbox under /history and on
//   this device in local history.
// - Before this device replaces a version that another device wrote, that
//   version is copied to /history. Versions written by this device are copied
//   at most every ARCHIVE_EVERY ms, so typing does not flood the archive.

import { serializeNote, parseNote, notePath, idFromPath } from './notefile.js';

export const ARCHIVE_EVERY = 10 * 60 * 1000;

const SYNC_FIELDS = ['rev', 'base'];
export const stripSync = (note) => {
  const n = { ...note };
  for (const f of SYNC_FIELDS) delete n[f];
  return n;
};
export const textOf = (note) => serializeNote(stripSync(note));
export const isDirty = (note) => !note.rev || textOf(note) !== note.base;

const stamp = (t) => new Date(t).toISOString().replace(/[:.]/g, '-');
export const historyPath = (id, t, who) => `/history/${id}/${stamp(t)}--${String(who || 'unknown').replace(/[^\p{L}\p{N}_-]+/gu, '_')}.txt`;

export class ConflictError extends Error {
  constructor() {
    super('conflict');
    this.conflict = true;
  }
}
export class CursorReset extends Error {
  constructor() {
    super('cursor reset');
    this.reset = true;
  }
}

/**
 * api:   listAll() -> {entries:[{path, rev?, deleted?}], cursor}
 *        listChanges(cursor) -> same (throws CursorReset)
 *        download(path) -> {text, rev}  (throws an error with .notFound)
 *        upload(path, text, rev|null) -> {rev}  (throws ConflictError)
 *        archive(path, text)                    (never overwrites)
 *        remove(path, rev) -> true if deleted, false if the file changed or is gone
 * local: notes() -> records with rev/base; get(id);
 *        put(record, seen) — store a remote version; `seen` is the local
 *          record it replaces, and the store must refuse (return false) if the
 *          note was edited after `seen` was read;
 *        setSync(id, rev, base); remove(id); saveHistory(note, reason);
 *        getCursor(); setCursor(c); lastArchive(id); setLastArchive(id, t);
 *        tombstones() -> [{id, rev}]; clearTombstone(id)
 * opts:  me (device id), rank(deviceId) -> number (lower wins),
 *        deviceName(id), mode: 'normal' | 'local' | 'remote', full, now()
 */
export async function syncOnce(api, local, opts) {
  const { me, rank, deviceName = (d) => d, mode = 'normal', full = false, now = Date.now } = opts;
  const report = { downloaded: 0, uploaded: 0, removed: 0, archived: 0, conflicts: [], errors: [] };
  const archivedNow = new Set();

  const archive = async (id, text, who, t = now()) => {
    await api.archive(historyPath(id, t, deviceName(who)), text);
    archivedNow.add(id);
    report.archived++;
  };

  const winnerFor = (remote) => {
    if (mode === 'local') return 'local';
    if (mode === 'remote') return 'remote';
    return rank(me) <= rank(remote.device) ? 'local' : 'remote';
  };

  // Bring one remote version into this device. `loc` may be undefined.
  async function takeRemote(loc, text, rev) {
    const remote = parseNote(text);
    if (!remote) throw new Error('unreadable note file');
    if (!loc) {
      await local.put({ ...remote, rev, base: text }, null);
      report.downloaded++;
      return 'remote';
    }
    const mine = textOf(loc);
    if (mine === text) {
      await local.setSync(loc.id, rev, text);
      return 'same';
    }
    const dirty = isDirty(loc);
    if (!dirty && mode !== 'local') {
      // This device had no unsynced change: the remote version simply follows on.
      if (!(await local.put({ ...remote, rev, base: text }, loc))) return 'busy';
      report.downloaded++;
      return 'remote';
    }
    const winner = winnerFor(remote);
    report.conflicts.push({ id: loc.id, winner, other: deviceName(remote.device) });
    if (winner === 'remote') {
      await archive(loc.id, mine, me);
      await local.saveHistory(loc, `conflict: replaced by the version from ${deviceName(remote.device)}`);
      if (!(await local.put({ ...remote, rev, base: text }, loc))) return 'busy';
      report.downloaded++;
      return 'remote';
    }
    // This device wins: keep the remote version in the archive, then
    // record its rev so the next upload replaces exactly that version.
    await archive(loc.id, text, remote.device);
    await local.setSync(loc.id, rev, text);
    return 'local';
  }

  async function goneRemotely(loc) {
    if (!loc || !loc.rev) return;
    if (isDirty(loc)) {
      await local.setSync(loc.id, null, null); // re-upload as a new file
    } else {
      await local.saveHistory(loc, 'deleted permanently on another device');
      await local.remove(loc.id);
      report.removed++;
    }
  }

  // ---- 1. Pull -------------------------------------------------------------
  let listing;
  let cursor = full ? null : await local.getCursor();
  try {
    listing = cursor ? await api.listChanges(cursor) : await api.listAll();
  } catch (e) {
    if (!e.reset) throw e;
    cursor = null;
    listing = await api.listAll();
  }
  const isFull = !cursor;
  const seen = new Set();
  let pullFailed = false;
  for (const entry of listing.entries) {
    const id = idFromPath(entry.path);
    if (!id) continue;
    seen.add(id);
    const loc = await local.get(id);
    try {
      if (entry.deleted) {
        await goneRemotely(loc);
        continue;
      }
      if (loc && loc.rev === entry.rev && mode !== 'local' && mode !== 'remote') continue;
      if (loc && loc.rev === entry.rev && !isDirty(loc)) continue;
      const { text, rev } = await api.download(entry.path);
      await takeRemote(await local.get(id), text, rev);
    } catch (e) {
      pullFailed = true;
      report.errors.push(`${entry.path}: ${e.message}`);
    }
  }
  if (isFull) {
    for (const loc of await local.notes()) if (!seen.has(loc.id)) await goneRemotely(loc);
  }
  if (!pullFailed) await local.setCursor(listing.cursor);

  // ---- 2. Permanent deletions made on this device ---------------------------
  for (const t of await local.tombstones()) {
    try {
      await api.remove(notePath(t.id), t.rev);
      await local.clearTombstone(t.id);
    } catch (e) {
      report.errors.push(`delete ${t.id}: ${e.message}`);
    }
  }

  // ---- 3. Push --------------------------------------------------------------
  for (const note of await local.notes()) {
    if (!isDirty(note)) continue;
    const id = note.id;
    try {
      let current = note;
      for (let attempt = 0; attempt < 2; attempt++) {
        const text = textOf(current);
        if (current.rev && current.base && !archivedNow.has(id)) {
          const prev = parseNote(current.base);
          const last = (await local.lastArchive(id)) || 0;
          if (prev && (prev.device !== me || now() - last > ARCHIVE_EVERY)) {
            await archive(id, current.base, prev.device);
            await local.setLastArchive(id, now());
          }
        }
        try {
          const { rev } = await api.upload(notePath(id), text, current.rev || null);
          await local.setSync(id, rev, text);
          report.uploaded++;
          break;
        } catch (e) {
          if (!e.conflict || attempt === 1) throw e;
          let remote;
          try {
            remote = await api.download(notePath(id));
          } catch (d) {
            if (!d.notFound) throw d;
            // The file was deleted meanwhile: upload this note as a new file.
            await local.setSync(id, null, null);
            current = await local.get(id);
            continue;
          }
          const outcome = await takeRemote(current, remote.text, remote.rev);
          if (outcome !== 'local') break;
          current = await local.get(id);
        }
      }
    } catch (e) {
      report.errors.push(`${id}: ${e.message}`);
    }
  }
  return report;
}
