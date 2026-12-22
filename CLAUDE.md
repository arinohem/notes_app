# notes_app

Read SPEC.md first: it records what is decided and why.

## Commands
- `npm install` — once.
- `npm run dev` — local server at http://localhost:5173/notes_app/
- `npm test` — unit tests (vitest).
- `npm run build` — builds into `docs/`. GitHub Pages serves `docs/` from `main`,
  so commit the rebuilt `docs/` with every change that should reach the devices.
- `npm run tauri build` — standalone Windows app (needs Rust). Output in
  `src-tauri/target/release/`, installer in `bundle/nsis/` below it.
- `node tests/desktop.mjs` — drives the built Windows app; refuses to run if
  the app already has local data. `--open-link` also opens a page in the browser.
- Browser smoke test: build, `npx vite preview --port 4173`, then run a
  Playwright script against http://localhost:4173/notes_app/ (the editor's
  EditorView is exposed as `window.__notesEditorView` for tests).

## Rules
- Never write code that can silently drop or overwrite note text. Any path
  that replaces a version must keep the old one (history) first.
- Keep `src/model.js`, `src/backup.js` and `src/editor-pure.js` free of DOM
  code, and cover changes there with tests.
- Do not change the technical name `notes_app`, the IndexedDB name, the
  Tauri identifier (`io.github.arinohem.notes-app`), or the base path: installed copies and their local data depend on them.
- Plain JavaScript, no framework. Keep dependencies few.
