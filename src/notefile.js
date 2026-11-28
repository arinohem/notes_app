// The format of a note as stored in Dropbox: a plain-text file, readable in
// any editor. A short header of "key: value" lines, a line "---", then the
// note text exactly as written.
//
//   notes_app: 1
//   id: 5f0c…
//   created: 2026-11-28T21:15:00.000Z
//   modified: 2026-11-28T21:20:00.000Z
//   pinned: no
//   deleted: no
//   tags:
//   device: 8a1e…
//   ---
//   Shopping
//   milk, eggs

const iso = (ts) => (Number.isFinite(ts) ? new Date(ts).toISOString() : '');
const time = (s) => {
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
};

export const notePath = (id) => `/notes/${id}.txt`;
export const idFromPath = (path) => (path.match(/^\/notes\/([^/]+)\.txt$/i) || [])[1] || null;

export function serializeNote(note) {
  const head = [
    'notes_app: 1',
    `id: ${note.id}`,
    `created: ${iso(note.created)}`,
    `modified: ${iso(note.modified)}`,
    `pinned: ${note.pinned ? 'yes' : 'no'}`,
    `deleted: ${note.deleted ? 'yes' : 'no'}`,
    ...(note.deleted && note.deletedAt ? [`deletedAt: ${iso(note.deletedAt)}`] : []),
    `tags: ${(note.tags || []).join(', ')}`,
    `device: ${note.device || ''}`,
    '---',
  ];
  return head.join('\n') + '\n' + note.content;
}

// Returns a note, or null if the text is not in this format.
export function parseNote(text) {
  if (!text.startsWith('notes_app:')) return null;
  const sep = text.indexOf('\n---\n');
  if (sep < 0) return null;
  const fields = {};
  for (const line of text.slice(0, sep).split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) fields[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  if (!fields.id) return null;
  const modified = time(fields.modified) ?? 0;
  return {
    id: fields.id,
    content: text.slice(sep + 5),
    created: time(fields.created) ?? modified,
    modified,
    pinned: fields.pinned === 'yes',
    deleted: fields.deleted === 'yes',
    deletedAt: time(fields.deletedAt),
    tags: fields.tags ? fields.tags.split(',').map((t) => t.trim()).filter(Boolean) : [],
    device: fields.device || '',
  };
}
