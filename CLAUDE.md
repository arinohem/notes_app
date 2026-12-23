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
- `npm run build:test-app`, then `node tests/desktop.mjs` — drives the desktop
  app as "Notes Test", a copy with its own data, never the real Notes.
  `--open-link` also opens a page in the browser.
- `node tests/update.mjs --rebuild` — installs Notes Test, updates it, and
  uninstalls it (several minutes). Run it when update code or Tauri changes.
- `npm run release:desktop -- 1.2.0 "What is new"` — builds and signs a new
  Windows version into `desktop-release/`. Pushing that to `main` publishes it
  to installed apps, so run the desktop tests first.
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
- The update signing key (`~/.tauri/notes_app.key`) never goes into the
  repository, and is never replaced: installed apps accept only that key.
- Plain JavaScript, no framework. Keep dependencies few.
