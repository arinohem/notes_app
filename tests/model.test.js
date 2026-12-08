import { describe, it, expect } from 'vitest';
import { titleOf, previewOf, matches, sortNotes, visibleNotes, fold } from '../src/model.js';
import { exportPayload, mergeImport } from '../src/backup.js';
import { trimUrl, hrefOf, lineDir, URL_RE, listEnter } from '../src/editor-pure.js';

const n = (id, content, extra = {}) => ({ id, content, created: 0, modified: 0, pinned: false, deleted: false, deletedAt: null, tags: [], ...extra });

describe('titles and previews', () => {
  it('uses the first non-empty line as title', () => {
    expect(titleOf(n('a', '\n\n  Shopping \nmilk\n\neggs'))).toBe('Shopping');
    expect(previewOf(n('a', 'Shopping\nmilk\n\neggs'))).toBe('milk eggs');
    expect(titleOf(n('a', '   '))).toBe('New note');
  });
});

describe('search', () => {
  it('ignores case and accents, and needs every word', () => {
    expect(fold('Città')).toBe('citta');
    expect(matches(n('a', 'Treno per Città di Castello'), 'citta treno')).toBe(true);
    expect(matches(n('a', 'Treno per Roma'), 'citta treno')).toBe(false);
    expect(matches(n('a', 'שלום עולם'), 'עולם')).toBe(true);
  });
});

describe('sorting', () => {
  const notes = [
    n('a', 'Banana', { modified: 1, created: 30 }),
    n('b', 'apple', { modified: 3, created: 10, pinned: true }),
    n('c', 'Cherry', { modified: 2, created: 20 }),
    n('d', 'date', { modified: 4, created: 40 }),
  ];
  it('keeps pinned notes on top in every order', () => {
    expect(sortNotes(notes, 'modified', 'desc').map((x) => x.id)).toEqual(['b', 'd', 'c', 'a']);
    expect(sortNotes(notes, 'modified', 'asc').map((x) => x.id)).toEqual(['b', 'a', 'c', 'd']);
    expect(sortNotes(notes, 'created', 'desc').map((x) => x.id)).toEqual(['b', 'd', 'a', 'c']);
    expect(sortNotes(notes, 'alpha', 'asc').map((x) => x.id)).toEqual(['b', 'a', 'c', 'd']);
  });
  it('separates trash from live notes', () => {
    const all = [...notes, n('e', 'gone', { deleted: true, deletedAt: 5 })];
    expect(visibleNotes(all, { view: 'all' }).some((x) => x.id === 'e')).toBe(false);
    expect(visibleNotes(all, { view: 'trash' }).map((x) => x.id)).toEqual(['e']);
  });
});

describe('backups', () => {
  it('adds new notes, takes newer ones, and never replaces newer local text', () => {
    const local = [n('a', 'local newer', { modified: 10 }), n('b', 'local older', { modified: 1 })];
    const backup = exportPayload([n('a', 'backup older', { modified: 5 }), n('b', 'backup newer', { modified: 7 }), n('c', 'new', { modified: 3 })]);
    const r = mergeImport(local, backup);
    expect([r.added, r.updated, r.skipped]).toEqual([1, 1, 1]);
    expect(r.changed.map((x) => x.content).sort()).toEqual(['backup newer', 'new']);
  });
  it('rejects files that are not our backups', () => {
    expect(mergeImport([], { notes: [] }).error).toBeTruthy();
  });
});

describe('links and text direction', () => {
  const urls = (s) => [...s.matchAll(URL_RE)].map((m) => trimUrl(m[0]));
  it('finds links and drops trailing punctuation', () => {
    expect(urls('see https://example.com/a?b=1, and www.mechon-mamre.org.')).toEqual(['https://example.com/a?b=1', 'www.mechon-mamre.org']);
    expect(urls('(https://en.wikipedia.org/wiki/Foo_(bar))')).toEqual(['https://en.wikipedia.org/wiki/Foo_(bar)']);
    expect(hrefOf('www.example.com')).toBe('https://www.example.com');
  });
  it('sets direction from the first strong character of each line', () => {
    expect(lineDir('שלום world')).toBe('rtl');
    expect(lineDir('1. שלום')).toBe('rtl');
    expect(lineDir('Hello שלום')).toBe('ltr');
    expect(lineDir('123')).toBe('ltr');
  });
});

describe('lists', () => {
  it('continues bullets, numbers and checkboxes', () => {
    expect(listEnter('- milk').prefix).toBe('- ');
    expect(listEnter('  * eggs').prefix).toBe('  * ');
    expect(listEnter('• pane').prefix).toBe('• ');
    expect(listEnter('- [x] done').prefix).toBe('- [ ] ');
    expect(listEnter('9. nine').prefix).toBe('10. ');
    expect(listEnter('3) three').prefix).toBe('4) ');
  });
  it('ends the list on an empty item and ignores ordinary lines', () => {
    expect(listEnter('- ').end).toBe(true);
    expect(listEnter('12. ').end).toBe(true);
    expect(listEnter('Shopping')).toBeNull();
    expect(listEnter('-5 degrees')).toBeNull();
    expect(listEnter('2026 was a year')).toBeNull();
  });
});
