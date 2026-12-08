// The note editor: CodeMirror 6 configured as a plain-text editor with
// clickable links, per-line text direction (Hebrew next to Latin text),
// and save/restore of cursor and scroll position.

import { EditorState } from '@codemirror/state';
import { EditorView, keymap, Decoration, MatchDecorator, ViewPlugin, drawSelection } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { searchKeymap } from '@codemirror/search';
import { URL_RE, trimUrl, hrefOf, lineDir, listEnter } from './editor-pure.js';

// ---- Links ---------------------------------------------------------------

const linkMatcher = new MatchDecorator({
  regexp: URL_RE,
  decorate: (add, from, _to, match) => {
    const url = trimUrl(match[0]);
    add(from, from + url.length, Decoration.mark({ class: 'cm-link', attributes: { 'data-url': hrefOf(url) } }));
  },
});

const linkPlugin = ViewPlugin.fromClass(
  class {
    constructor(view) {
      this.decorations = linkMatcher.createDeco(view);
    }
    update(u) {
      this.decorations = linkMatcher.updateDeco(u, this.decorations);
    }
  },
  { decorations: (v) => v.decorations },
);

export function linkAt(state, pos) {
  const line = state.doc.lineAt(pos);
  for (const m of line.text.matchAll(URL_RE)) {
    const url = trimUrl(m[0]);
    const from = line.from + m.index;
    const to = from + url.length;
    if (pos >= from && pos <= to) return { from, to, href: hrefOf(url) };
  }
  return null;
}

const openUrl = (href) => window.open(href, '_blank', 'noopener');

// Ctrl/Cmd-click opens a link at once.
const linkClick = EditorView.domEventHandlers({
  mousedown(e) {
    const el = e.target.closest?.('.cm-link');
    if (el && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      openUrl(el.dataset.url);
      return true;
    }
    return false;
  },
});

// ---- Per-line direction ---------------------------------------------------

const rtlLine = Decoration.line({ attributes: { dir: 'rtl' } });
const ltrLine = Decoration.line({ attributes: { dir: 'ltr' } });

const dirPlugin = ViewPlugin.fromClass(
  class {
    constructor(view) {
      this.decorations = this.build(view);
    }
    update(u) {
      if (u.docChanged || u.viewportChanged) this.decorations = this.build(u.view);
    }
    build(view) {
      const marks = [];
      for (const { from, to } of view.visibleRanges) {
        for (let pos = from; pos <= to; ) {
          const line = view.state.doc.lineAt(pos);
          marks.push((lineDir(line.text) === 'rtl' ? rtlLine : ltrLine).range(line.from));
          pos = line.to + 1;
        }
      }
      return Decoration.set(marks);
    }
  },
  { decorations: (v) => v.decorations },
);

// ---- Lists: Enter continues a "-" or numbered list ---------------------------

function continueList(view) {
  const { state } = view;
  const sel = state.selection.main;
  if (!sel.empty) return false;
  const line = state.doc.lineAt(sel.head);
  const info = listEnter(line.text);
  if (!info || sel.head - line.from < info.markerEnd) return false; // cursor inside the marker: plain Enter
  if (info.end) {
    // Enter on an empty item ends the list: the marker goes, the line stays empty.
    view.dispatch({ changes: { from: line.from, to: line.to, insert: '' }, selection: { anchor: line.from }, userEvent: 'input' });
    return true;
  }
  const insert = '\n' + info.prefix;
  view.dispatch({ changes: { from: sel.head, insert }, selection: { anchor: sel.head + insert.length }, scrollIntoView: true, userEvent: 'input' });
  return true;
}

// ---- Editor --------------------------------------------------------------

export function createEditor(parent, { onChange, onPosition, onBlur, linkButton }) {
  let suppress = false;

  const showLinkButton = (view) => {
    const sel = view.state.selection.main;
    const link = sel.empty ? linkAt(view.state, sel.head) : null;
    if (!link || !view.hasFocus) {
      linkButton.hidden = true;
      return;
    }
    const coords = view.coordsAtPos(link.to) || view.coordsAtPos(link.from);
    if (!coords) {
      linkButton.hidden = true;
      return;
    }
    const box = parent.getBoundingClientRect();
    linkButton.hidden = false;
    linkButton.dataset.href = link.href;
    const left = Math.min(Math.max(coords.left - box.left, 8), box.width - linkButton.offsetWidth - 8);
    linkButton.style.left = left + 'px';
    linkButton.style.top = coords.bottom - box.top + 6 + 'px';
  };

  linkButton.addEventListener('mousedown', (e) => e.preventDefault()); // keep editor focus
  linkButton.addEventListener('click', () => {
    if (linkButton.dataset.href) openUrl(linkButton.dataset.href);
  });

  const extensions = [
    history(),
    drawSelection(),
    EditorView.lineWrapping,
    EditorView.perLineTextDirection.of(true),
    EditorView.contentAttributes.of({ spellcheck: 'true', autocorrect: 'on', autocapitalize: 'sentences' }),
    keymap.of([{ key: 'Enter', run: continueList }, ...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
    linkPlugin,
    linkClick,
    dirPlugin,
    EditorView.updateListener.of((u) => {
      // Text changes are always passed on, even right after a note loads.
      if (u.docChanged) onChange(u.state.doc.toString());
      if ((u.docChanged || u.selectionSet) && !suppress) onPosition();
      if (u.docChanged || u.selectionSet || u.focusChanged || u.geometryChanged) showLinkButton(u.view);
      if (u.focusChanged && !u.view.hasFocus && onBlur) onBlur();
    }),
  ];

  const view = new EditorView({ parent, state: EditorState.create({ doc: '', extensions }) });
  view.scrollDOM.addEventListener('scroll', () => {
    if (!suppress) onPosition();
    linkButton.hidden = true;
  }, { passive: true });

  return {
    view,
    // Load a note; each note gets its own undo history.
    load(content, pos) {
      suppress = true;
      linkButton.hidden = true;
      const len = content.length;
      const clamp = (n) => Math.max(0, Math.min(len, n ?? 0));
      const anchor = pos ? clamp(pos.anchor) : 0;
      const head = pos ? clamp(pos.head) : 0;
      view.setState(EditorState.create({ doc: content, selection: { anchor, head }, extensions }));
      const top = pos ? clamp(pos.top) : 0;
      view.dispatch({ effects: EditorView.scrollIntoView(top, { y: 'start' }) });
      // Let the scroll settle before position tracking resumes.
      requestAnimationFrame(() => requestAnimationFrame(() => (suppress = false)));
    },
    getContent: () => view.state.doc.toString(),
    getPosition() {
      const sel = view.state.selection.main;
      // Document position shown at the top edge of the visible area.
      // Stored as a text position (not pixels), so it survives a change
      // of window width or font size.
      let top = 0;
      if (view.scrollDOM.scrollTop > 0) {
        const s = view.scrollDOM.getBoundingClientRect();
        const c = view.contentDOM.getBoundingClientRect();
        top = view.posAtCoords({ x: c.left + c.width / 2, y: s.top + 2 }, false) ?? 0;
      }
      return { anchor: sel.anchor, head: sel.head, top };
    },
    focus: () => view.focus(),
    blur: () => view.contentDOM.blur(),
  };
}
