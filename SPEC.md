# Notes — specification and decisions

A Simplenote-style plain-text notes app for one user (Shemuel), usable on
Windows, Mac, iPhone and Android, with sync through Dropbox that never
loses text silently.

## Why it exists
- Simplenote: right interaction model, unreliable sync (lost edits; conflicts
  only fixable by logging out and in, with no way to know which version would
  win; changes ignored while online).
- Notebook: pinning and ordering less intuitive; reopens notes at the top.

## Decided
- Form: Progressive Web App, hosted on GitHub Pages
  (https://arinohem.github.io/notes_app/, built into `docs/` on `main`).
- Dropbox is the sync backbone: one file per note in a Dropbox **App folder**.
- Privacy option **A**: plain-text files in Dropbox; optional PIN lock in the
  app. End-to-end encryption (option B) may come later as a switch.
- Default conflict mode: **device priority**. Devices are named on first
  connection and ranked in Settings; the ranking can be changed any time.
  Optional modes: merge (keep both sides of clashing edits, marked) and ask.
- Never lose text: every replaced version is copied to a history folder in
  Dropbox first; the losing side of a conflict is always kept.
- Uploads use Dropbox write mode `update` with the last-seen `rev` and
  `autorename: false`, so a stale device gets a conflict instead of
  overwriting newer text.
- Autosync (after typing, on open/foreground, change notifications while open)
  plus a Force sync button: normal / "this device wins now" / "replace this
  device with the cloud copy". Per-note sync status and last-sync time are
  always visible; errors are shown, never swallowed.
- Each device remembers cursor and scroll position per note (stored as a text
  position, not pixels) and reopens the last note.
- Clickable links; per-line text direction for Hebrew mixed with Latin text.
- Technical name `notes_app` (repository, web address, Dropbox folder) stays
  fixed; the display name can change freely.

## Known limits (checked)
- iOS web apps cannot sync in the background: the iPhone syncs when the app
  is opened or brought forward, and on Force sync.
- Dropbox recommends short-lived tokens without refresh tokens for pure
  browser apps. Whether long-lived sign-in works is UNVERIFIED; otherwise the
  app will occasionally ask to reconnect Dropbox.

## Phases
1. **Local app (done)**: list with pinning, sorting (modified / created /
   alphabetical, both directions), search ignoring case and accents, editor
   with resume position, clickable links, per-line direction, trash with
   restore, JSON backup export and restore, installable PWA.
2. **Sync (built; awaiting test with the real Dropbox)**: Dropbox sign-in,
   rev-checked writes, history archive, status indicators, Force sync, device
   ranking.
3. **History and housekeeping**: version-history slider, Simplenote import
   (export zip has `source/notes.json` with `activeNotes` and
   `trashedNotes`; build the importer from a real export and compare counts),
   tags.
4. **Options**: merge mode, Markdown preview with checklists (`- [ ]`),
   encryption switch, PIN lock.

## Behaviour details (phase 1)
- The first non-empty line is the title; the next lines are the preview.
- Pinning does not change a note's modified date.
- A note left empty is discarded when you leave it.
- On the phone the app reopens on the note that was open when it was closed;
  otherwise it starts on the list.
- Links: Ctrl/Cmd-click opens directly; with the cursor inside a link an
  "Open link" button appears (works on touch screens too).
- Restoring a backup adds missing notes and takes a backup copy only if it is
  newer than this device's copy.

## Sync details (phase 2)
- Dropbox layout (inside the app folder): `notes/<id>.txt` (one per note),
  `history/<id>/<time>--<device>.txt` (kept versions), `devices.json`
  (device list; its order is the conflict priority).
- Note file: a header of `key: value` lines (id, created, modified, pinned,
  deleted, tags, device = last writer), a line `---`, then the text verbatim.
- A local note is "dirty" when its serialized form differs from the last
  version seen in Dropbox (`base`). Dirty notes are uploaded with
  `mode: update(rev)`, `autorename: false`, `strict_conflict: true`.
- Archive rule: before replacing a version written by another device, copy it
  to `history/`; versions written by this device are copied at most every
  10 minutes. The losing side of any conflict is always archived (Dropbox)
  and saved in local history.
- Permanent deletion is sent with the last-seen rev (`parent_rev`); if
  another device changed the note meanwhile, the file stays and the note
  comes back.
- A note that was already synced is not discarded when emptied.
- Desktop: clicking another note's row opens it without the editing cursor
  (a click inside the text starts editing); clicking the open note's own row
  ends editing: saves at once, releases the cursor, and syncs soon. Leaving
  the editor in any way saves at once. The editor bar shows "Saving…",
  "Saved" (on this device) or "Saved · in Dropbox".
- "+" works from an open note (phone: a "+" in the note's bar too): the new
  note opens at once and keeps the keyboard; the previous note is saved in
  the background, and discarded only if it was a new, empty note.
- iOS spell-check: Safari does not spell-check text whose DOM the editor has
  changed (CodeMirror maintainer, discuss.codemirror.net/t/4128, 2022), so
  the editor avoids needless DOM marks (no selection-match highlighting).
  If underlines remain unreliable, the fallback is a plain textarea on
  touch devices.
- Lists: Enter on a line starting with "- ", "* ", "• ", "- [ ] ", "1. " or
  "1) " starts the next item (numbers count up; a ticked box becomes "[ ]");
  Enter on an empty item removes the marker and ends the list. Always on.
  Implemented as a filter on edits (src/list-input.js), not as a key
  binding, because on the iPhone Return often reaches the editor as a text
  change (e.g. together with an autocorrected word), not as a key press.
- The first letter (or suggested word) typed after a list marker is
  capitalised. If the user deletes that capital, the item is left as typed.
- Sync runs: on start and on return to the app; 2.5 s after a change; when
  Dropbox's change notification fires (while the app is open); when the
  connection returns; and on demand (Sync now / Force sync).

## To verify with the real Dropbox (assumptions not yet checked)
- Browser can read the `Dropbox-API-Result` header on downloads (CORS).
- PKCE sign-in in the browser returns a refresh token (else periodic
  reconnect).
- `strict_conflict`, `delete_v2` with `parent_rev`, and the longpoll endpoint
  behave as the code expects.

## Next: standalone Windows app (decided Dec 2026, in progress)
Status: the Tauri 2 app builds and runs with its own window, window state,
single instance, links in the default browser, and saving on close
(`src-tauri/`, `src/platform.js`). Dropbox sign-in works with the real Dropbox
(first connected 22 Dec 2026). Still to check: that the sign-in lasts (see "To
verify"). Auto-update is built from version 1.1.0 on.

Updates (decided Dec 2026): the app reads `desktop-release/latest.json` on
`main` at start and every 6 hours, and offers "Update and restart"; it never
updates unasked. It downloads first, then stops input, saves, and installs.
Installers are signed; the private key is only in `~/.tauri/notes_app.key` on
Shemuel's laptop and in Shemuel's backup. If it is lost, installed apps cannot
update themselves and a new installer must be run by hand. The installers are
kept in the repository (about 3 MB each) because publishing is then one push.

Sign-in (decided Dec 2026: automatic return, not a pasted code): the Dropbox
page opens in the default browser and answers to `http://localhost:47823/`,
where the app listens only during a sign-in (`src-tauri/src/signin.rs`).
Shemuel must add that exact address, with the final slash, in the Dropbox App
Console (Settings tab, Redirect URIs), keeping the web app's address there.

Why: as an installed Chrome web app, the Notes window is part of Chrome and
closes whenever Chrome stops (restart for an update, crash, quit). Shemuel
wants it independent of the browser.

Requirements:
- Own program and process on Windows, pinned to the taskbar; must not close
  unless he closes it.
- Links in notes open in the Windows default browser (not necessarily Chrome).
- Same code base as the web app; the iPhone web app stays as it is.
- Updates without reinstalling by hand (an auto-update mechanism).
- Dropbox sign-in reworked for a desktop program (the web redirect to
  GitHub Pages does not apply). Any new redirect address must be added in the
  Dropbox App Console (Settings tab, Redirect URIs) by Shemuel.
- Notes reach the new app through Dropbox; before switching, let the Chrome
  app finish syncing so nothing stays behind in it.
- Build and test on the Windows laptop with Claude Code.

Proposed approach (to verify before building): Tauri (uses the WebView2
runtime that ships with Windows 10 1803+ and 11), with its plugins for opening
links in the default browser, auto-update, single instance and window state.
Windows build prerequisites per v2.tauri.app/start/prerequisites: Microsoft
C++ Build Tools ("Desktop development with C++"), Rust via rustup with the
MSVC toolchain (`rustup default stable-msvc`), Node.js LTS.
