// List typing helpers, applied to every edit (not to key presses), so they
// work the same with a laptop keyboard and with the iPhone keyboard, where
// Return often arrives as a text change rather than as a key event.
//
// 1. A new line after a list item starts the next item ("- ", "2. ", …);
//    a new line after an empty item removes the marker and ends the list.
// 2. The first letter typed after a list marker is capitalised. If you
//    delete that capital, the next letter typed there is left as typed.

import { EditorState, StateField, StateEffect, MapMode } from '@codemirror/state';
import { listEnter } from './editor-pure.js';

// ---- 1. Continue or end a list on a new line ----------------------------------

const continueOnNewline = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !tr.isUserEvent('input') || tr.isUserEvent('input.paste') || tr.isUserEvent('input.drop')) return tr;
  const changes = [];
  tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => changes.push({ fromB, toB, text: inserted.toString() }));
  if (changes.length !== 1) return tr;
  const { fromB, toB, text } = changes[0];
  // Exactly one new line, at the end of the inserted text (possibly after an
  // autocorrected word, possibly followed by copied indentation).
  const m = /\n([ \t]*)$/.exec(text);
  if (!m || text.indexOf('\n') !== text.length - m[0].length) return tr;
  if (tr.newSelection.main.head !== toB || !tr.newSelection.main.empty) return tr;
  const nl = toB - m[0].length; // position of the new line character
  const prev = tr.newDoc.lineAt(nl);
  const info = listEnter(prev.text);
  if (!info || nl - prev.from < info.markerEnd) return tr;
  if (info.end) {
    // Empty item: drop its marker and the new line; the cursor stays there.
    return [tr, { changes: { from: prev.from, to: toB, insert: '' }, selection: { anchor: prev.from }, sequential: true }];
  }
  const indent = m[1];
  const from = toB - indent.length;
  return [tr, { changes: { from, to: toB, insert: info.prefix }, selection: { anchor: from + info.prefix.length }, scrollIntoView: true, sequential: true }];
});

// ---- 2. Capitalise the first letter of an item --------------------------------

const capitalised = StateEffect.define({ map: (pos, mapping) => mapping.mapPos(pos) });

// capAt: where the last automatic capital is; noCapAt: an item start where
// the user removed it (so it is not imposed again).
const capState = StateField.define({
  create: () => ({ capAt: null, noCapAt: null }),
  update(value, tr) {
    let { capAt, noCapAt } = value;
    if (tr.docChanged) {
      let removed = false;
      if (capAt != null) tr.changes.iterChangedRanges((fromA, toA) => {
        if (fromA <= capAt && toA >= capAt + 1) removed = true;
      });
      if (removed) {
        noCapAt = tr.changes.mapPos(capAt, -1);
        capAt = null;
      } else if (capAt != null) {
        capAt = tr.changes.mapPos(capAt, 1, MapMode.TrackDel);
      }
      if (noCapAt != null) noCapAt = tr.changes.mapPos(noCapAt, -1, MapMode.TrackDel);
    }
    for (const e of tr.effects) if (e.is(capitalised)) capAt = e.value;
    return { capAt, noCapAt };
  },
});

// One letter typed, or a whole word inserted by a keyboard suggestion.
const LOWER = /^\p{Ll}[\p{L}\p{M}'’-]*\s?$/u;

const capitaliseItems = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !tr.isUserEvent('input.type')) return tr;
  const changes = [];
  tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => changes.push({ fromA, toA, fromB, text: inserted.toString() }));
  if (changes.length !== 1) return tr;
  const { fromA, toA, fromB, text } = changes[0];
  if (fromA !== toA || !LOWER.test(text)) return tr;
  const line = tr.startState.doc.lineAt(fromA);
  const info = listEnter(line.text);
  if (!info || fromA - line.from !== info.markerEnd) return tr;
  if (tr.startState.field(capState).noCapAt === fromA) return tr;
  const first = String.fromCodePoint(text.codePointAt(0));
  const upper = first.toLocaleUpperCase();
  if (upper === first) return tr;
  return [tr, { changes: { from: fromB, to: fromB + first.length, insert: upper }, effects: capitalised.of(fromB), sequential: true }];
});

export const listInput = [capState, continueOnNewline, capitaliseItems];
