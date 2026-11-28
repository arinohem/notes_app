import { describe, it, expect } from 'vitest';
import { syncOnce, ConflictError, CursorReset, isDirty } from '../src/sync-core.js';
import { serializeNote, parseNote, notePath } from '../src/notefile.js';

// ---- In-memory Dropbox with real rev semantics -------------------------------
class FakeDropbox {
  constructor() {
    this.files = new Map(); // path -> {text, rev}
    this.log = []; // [{seq, path, deleted}]
    this.seq = 0;
    this.n = 0;
    this.beforeUpload = null; // hook to simulate another device racing us
  }
  _change(path, deleted = false) {
    this.log.push({ seq: ++this.seq, path, deleted });
  }
  async listAll() {
    const entries = [...this.files].filter(([p]) => p.startsWith('/notes/')).map(([path, f]) => ({ path, rev: f.rev }));
    return { entries, cursor: this.seq };
  }
  async listChanges(cursor) {
    if (cursor === 'bad') throw new CursorReset();
    const latest = new Map();
    for (const c of this.log) if (c.seq > cursor) latest.set(c.path, c);
    const entries = [...latest.values()]
      .filter((c) => c.path.startsWith('/notes/'))
      .map((c) => (c.deleted || !this.files.has(c.path) ? { path: c.path, deleted: true } : { path: c.path, rev: this.files.get(c.path).rev }));
    return { entries, cursor: this.seq };
  }
  async download(path) {
    const f = this.files.get(path);
    if (!f) throw new Error('not found');
    return { text: f.text, rev: f.rev };
  }
  async upload(path, text, rev) {
    if (this.beforeUpload) {
      const h = this.beforeUpload;
      this.beforeUpload = null;
      await h();
    }
    const cur = this.files.get(path);
    if (rev ? !cur || cur.rev !== rev : cur) throw new ConflictError();
    const f = { text, rev: 'r' + ++this.n };
    this.files.set(path, f);
    this._change(path);
    return { rev: f.rev };
  }
  async archive(path, text) {
    let p = path;
    for (let i = 2; this.files.has(p); i++) p = path.replace(/\.txt$/, ` (${i}).txt`);
    this.files.set(p, { text, rev: 'r' + ++this.n });
  }
  async remove(path, rev) {
    const cur = this.files.get(path);
    if (!cur || cur.rev !== rev) return false;
    this.files.delete(path);
    this._change(path, true);
    return true;
  }
  history(id) {
    return [...this.files].filter(([p]) => p.startsWith(`/history/${id}/`)).map(([, f]) => parseNote(f.text).content);
  }
}

// ---- A device: its local store plus helpers ------------------------------
class Device {
  constructor(id, dbx, clock) {
    this.id = id;
    this.dbx = dbx;
    this.clock = clock;
    this.recs = new Map();
    this.hist = [];
    this.cursor = null;
    this.archives = new Map();
    this.tombs = [];
    this.refusePut = false;
  }
  get local() {
    return {
      notes: async () => [...this.recs.values()].map((r) => ({ ...r })),
      get: async (id) => (this.recs.has(id) ? { ...this.recs.get(id) } : undefined),
      put: async (rec, seen) => {
        if (this.refusePut) return false;
        if (seen && this.recs.get(rec.id)?.modified !== seen.modified) return false;
        this.recs.set(rec.id, { ...rec });
        return true;
      },
      setSync: async (id, rev, base) => Object.assign(this.recs.get(id), { rev, base }),
      remove: async (id) => this.recs.delete(id),
      saveHistory: async (note, reason) => this.hist.push({ content: note.content, reason }),
      getCursor: async () => this.cursor,
      setCursor: async (c) => (this.cursor = c),
      lastArchive: async (id) => this.archives.get(id),
      setLastArchive: async (id, t) => this.archives.set(id, t),
      tombstones: async () => this.tombs,
      clearTombstone: async (id) => (this.tombs = this.tombs.filter((t) => t.id !== id)),
    };
  }
  write(id, content) {
    const cur = this.recs.get(id);
    const t = this.clock.t++;
    this.recs.set(id, { id, content, created: cur?.created ?? t, modified: t, pinned: cur?.pinned ?? false, deleted: false, deletedAt: null, tags: [], device: this.id, rev: cur?.rev ?? null, base: cur?.base ?? null });
  }
  text(id) {
    return this.recs.get(id)?.content;
  }
  deleteForever(id) {
    const r = this.recs.get(id);
    this.tombs.push({ id, rev: r.rev });
    this.recs.delete(id);
  }
  sync(ranking, opts = {}) {
    return syncOnce(this.dbx, this.local, { me: this.id, rank: (d) => (ranking.includes(d) ? ranking.indexOf(d) : 99), now: () => this.clock.now, ...opts });
  }
}

function setup() {
  const dbx = new FakeDropbox();
  const clock = { t: 1000, now: 1_000_000 };
  return { dbx, clock, A: new Device('A', dbx, clock), B: new Device('B', dbx, clock) };
}
const AB = ['A', 'B'];
const BA = ['B', 'A'];

describe('note file format', () => {
  it('round-trips every field and keeps text exactly', () => {
    const note = { id: 'x1', content: 'Title\n\n---\nשלום\n  indented\n', created: 1e12, modified: 1.1e12, pinned: true, deleted: true, deletedAt: 1.2e12, tags: ['a', 'b'], device: 'A' };
    expect(parseNote(serializeNote(note))).toEqual(note);
    expect(parseNote('just some text')).toBeNull();
  });
});

describe('sync', () => {
  it('carries a new note from one device to the other', async () => {
    const { A, B } = setup();
    A.write('n1', 'hello');
    await A.sync(AB);
    await B.sync(AB);
    expect(B.text('n1')).toBe('hello');
    expect(isDirty(B.recs.get('n1'))).toBe(false);
  });

  it('conflict: the higher-ranked device wins and the other version is archived', async () => {
    const { dbx, A, B } = setup();
    A.write('n1', 'v0');
    await A.sync(AB);
    await B.sync(AB);
    A.write('n1', 'from A');
    B.write('n1', 'from B');
    await B.sync(AB); // B uploads first
    const r = await A.sync(AB); // A sees B's version, A outranks B
    expect(r.conflicts).toEqual([{ id: 'n1', winner: 'local', other: 'B' }]);
    await B.sync(AB);
    expect(A.text('n1')).toBe('from A');
    expect(B.text('n1')).toBe('from A');
    expect(dbx.history('n1')).toContain('from B');
  });

  it('conflict: with the other ranking, the device gives way but keeps its text in history', async () => {
    const { dbx, A, B } = setup();
    A.write('n1', 'v0');
    await A.sync(BA);
    await B.sync(BA);
    A.write('n1', 'from A');
    B.write('n1', 'from B');
    await B.sync(BA);
    const r = await A.sync(BA);
    expect(r.conflicts[0].winner).toBe('remote');
    expect(A.text('n1')).toBe('from B');
    expect(A.hist.map((h) => h.content)).toContain('from A');
    expect(dbx.history('n1')).toContain('from A');
  });

  it('a stale upload never overwrites: a race is caught by the rev check', async () => {
    const { dbx, A, B } = setup();
    A.write('n1', 'v0');
    await A.sync(AB);
    await B.sync(AB);
    A.write('n1', 'from A');
    B.write('n1', 'from B');
    // B uploads after A has listed changes but before A uploads.
    dbx.beforeUpload = () => B.sync(BA);
    const r = await A.sync(BA);
    expect(r.conflicts.length).toBe(1);
    expect(A.text('n1')).toBe('from B');
    const kept = [...dbx.history('n1'), ...A.hist.map((h) => h.content)];
    expect(kept).toContain('from A');
    expect(parseNote(dbx.files.get(notePath('n1')).text).content).toBe('from B');
  });

  it('archives another device’s version before replacing it, and its own at most every 10 minutes', async () => {
    const { dbx, clock, A, B } = setup();
    A.write('n1', 'one');
    await A.sync(AB);
    A.write('n1', 'two');
    await A.sync(AB); // first replacement of own version: archived
    A.write('n1', 'three');
    clock.now += 60_000;
    await A.sync(AB); // one minute later: not archived again
    expect(dbx.history('n1')).toEqual(['one']);
    await B.sync(AB);
    B.write('n1', 'four (B)');
    await B.sync(AB); // replaces A's version: archived
    expect(dbx.history('n1')).toEqual(['one', 'three']);
  });

  it('a permanent delete on one device removes the note elsewhere, keeping a local copy', async () => {
    const { A, B } = setup();
    A.write('n1', 'bye');
    await A.sync(AB);
    await B.sync(AB);
    A.deleteForever('n1');
    await A.sync(AB);
    await B.sync(AB);
    expect(B.recs.has('n1')).toBe(false);
    expect(B.hist[0].content).toBe('bye');
  });

  it('a permanent delete does not destroy an edit made meanwhile on another device', async () => {
    const { dbx, A, B } = setup();
    A.write('n1', 'v0');
    await A.sync(AB);
    await B.sync(AB);
    B.write('n1', 'edited on B');
    await B.sync(AB);
    A.deleteForever('n1'); // A still holds the old rev
    await A.sync(AB);
    expect(parseNote(dbx.files.get(notePath('n1')).text).content).toBe('edited on B');
    expect(A.text('n1')).toBe('edited on B'); // it comes back
  });

  it('Force sync "cloud wins" replaces local text but keeps it in history', async () => {
    const { A, B } = setup();
    A.write('n1', 'v0');
    await A.sync(AB);
    await B.sync(AB);
    B.write('n1', 'cloud text');
    await B.sync(AB);
    A.write('n1', 'local text');
    await A.sync(AB, { mode: 'remote', full: true });
    expect(A.text('n1')).toBe('cloud text');
    expect(A.hist.map((h) => h.content)).toContain('local text');
  });

  it('Force sync "this device wins" overrides even a higher-ranked device', async () => {
    const { dbx, A, B } = setup();
    A.write('n1', 'v0');
    await A.sync(AB);
    await B.sync(AB);
    A.write('n1', 'A text');
    await A.sync(AB);
    B.write('n1', 'B text');
    await B.sync(AB, { mode: 'local', full: true });
    expect(parseNote(dbx.files.get(notePath('n1')).text).content).toBe('B text');
    expect(dbx.history('n1')).toContain('A text');
  });

  it('typing during a sync is never overwritten', async () => {
    const { A, B } = setup();
    A.write('n1', 'v0');
    await A.sync(AB);
    await B.sync(AB);
    A.write('n1', 'from A');
    await A.sync(AB);
    B.write('n1', 'typed on B');
    B.refusePut = true; // the store reports an edit made while syncing
    await B.sync(BA);
    expect(B.text('n1')).toBe('typed on B');
    B.refusePut = false;
    await B.sync(BA);
    expect(B.text('n1')).toBe('typed on B'); // B outranks A here
  });

  it('recovers when Dropbox says the cursor expired', async () => {
    const { A, B } = setup();
    A.write('n1', 'x');
    await A.sync(AB);
    B.cursor = 'bad';
    await B.sync(AB);
    expect(B.text('n1')).toBe('x');
  });
});
