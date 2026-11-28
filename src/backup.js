// Backup files: export all notes as JSON, and read such a file back.
// Reading a backup never deletes or overwrites newer text on this device.

export const BACKUP_FORMAT = 'notes_app-backup';

export function exportPayload(notes, now = Date.now()) {
  return { format: BACKUP_FORMAT, version: 1, exported: new Date(now).toISOString(), notes };
}

const isNote = (n) => n && typeof n.id === 'string' && typeof n.content === 'string' && Number.isFinite(n.modified);

export function mergeImport(existing, payload) {
  if (!payload || payload.format !== BACKUP_FORMAT || !Array.isArray(payload.notes)) {
    return { error: 'This file is not a backup made by this app.' };
  }
  const byId = new Map(existing.map((n) => [n.id, n]));
  const changed = [];
  let added = 0;
  let updated = 0;
  let skipped = 0;
  for (const raw of payload.notes) {
    if (!isNote(raw)) {
      skipped++;
      continue;
    }
    const n = {
      id: raw.id,
      content: raw.content,
      created: Number.isFinite(raw.created) ? raw.created : raw.modified,
      modified: raw.modified,
      pinned: !!raw.pinned,
      deleted: !!raw.deleted,
      deletedAt: raw.deletedAt ?? null,
      tags: Array.isArray(raw.tags) ? raw.tags : [],
    };
    const cur = byId.get(n.id);
    if (!cur) {
      added++;
      changed.push(n);
    } else if (n.modified > cur.modified) {
      updated++;
      changed.push(n);
    } else {
      skipped++;
    }
  }
  return { total: payload.notes.length, added, updated, skipped, changed };
}
