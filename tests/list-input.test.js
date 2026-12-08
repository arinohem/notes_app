import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { listInput } from '../src/list-input.js';

const start = (doc, pos = doc.length) => EditorState.create({ doc, selection: { anchor: pos }, extensions: listInput });
// Simulate input as the browser or the iPhone keyboard delivers it.
const input = (state, from, to, insert, userEvent = 'input.type') =>
  state.update({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, userEvent }).state;
const typeAt = (state, text) => input(state, state.selection.main.head, state.selection.main.head, text);
const typeChars = (state, text) => [...text].reduce((s, c) => typeAt(s, c), state);

describe('lists on new line (keyboard or iPhone)', () => {
  it('continues bullets and numbers', () => {
    let s = typeAt(start('- milk'), '\n');
    expect(s.doc.toString()).toBe('- milk\n- ');
    expect(s.selection.main.head).toBe(9);
    s = typeAt(start('9. nine'), '\n');
    expect(s.doc.toString()).toBe('9. nine\n10. ');
  });
  it('works when iOS autocorrects the last word together with Return', () => {
    const st = start('- recieve');
    const s = input(st, 2, 9, 'receive\n');
    expect(s.doc.toString()).toBe('- receive\n- ');
  });
  it('replaces copied indentation with the indented marker', () => {
    const s = typeAt(start('  - a'), '\n  ');
    expect(s.doc.toString()).toBe('  - a\n  - ');
  });
  it('ends the list on an empty item', () => {
    const s = typeAt(start('- a\n- '), '\n');
    expect(s.doc.toString()).toBe('- a\n');
    expect(s.selection.main.head).toBe(4);
  });
  it('leaves ordinary lines, pastes and splits inside the marker alone', () => {
    expect(typeAt(start('Shopping'), '\n').doc.toString()).toBe('Shopping\n');
    expect(input(start('- a'), 3, 3, '\n', 'input.paste').doc.toString()).toBe('- a\n');
    expect(typeAt(start('- a', 1), '\n').doc.toString()).toBe('-\n a');
  });
});

describe('capital at the start of an item', () => {
  it('capitalises the first letter typed after a marker', () => {
    let s = typeChars(start('- '), 'milk');
    expect(s.doc.toString()).toBe('- Milk');
    s = typeChars(typeAt(start('1. uno'), '\n'), 'due');
    expect(s.doc.toString()).toBe('1. uno\n2. Due');
  });
  it('capitalises a whole word inserted by a keyboard suggestion', () => {
    expect(typeAt(start('- '), 'milk ').doc.toString()).toBe('- Milk ');
  });
  it('respects a capital the user removed', () => {
    let s = typeChars(start('- '), 'i');
    expect(s.doc.toString()).toBe('- I');
    s = input(s, 2, 3, '', 'delete.backward');
    s = typeChars(s, 'iPhone');
    expect(s.doc.toString()).toBe('- iPhone');
  });
  it('does not touch letters later in the item, Hebrew, or ordinary lines', () => {
    expect(typeChars(start('- Milk'), ' and').doc.toString()).toBe('- Milk and');
    expect(typeChars(start('- '), 'שלום').doc.toString()).toBe('- שלום');
    expect(typeChars(start(''), 'hello').doc.toString()).toBe('hello');
  });
});
