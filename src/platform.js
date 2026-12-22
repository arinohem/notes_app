// The few things that differ between the web app and the standalone Windows
// app (Tauri). IS_DESKTOP is fixed at build time (vite --mode desktop), so
// the web build contains no desktop code.

export const IS_DESKTOP = import.meta.env.MODE === 'desktop';

// Open a link outside the app: in the desktop app, in the default browser.
export async function openExternal(href) {
  if (!IS_DESKTOP) {
    window.open(href, '_blank', 'noopener');
    return;
  }
  const { openUrl } = await import('@tauri-apps/plugin-opener');
  await openUrl(href);
}

// Desktop sign-in: Dropbox answers to this address on the computer itself
// (src-tauri/src/signin.rs). It must be listed, exactly like this, in the
// Dropbox App Console (Settings tab, Redirect URIs).
export const DESKTOP_REDIRECT = 'http://localhost:47823/';

// Opens the sign-in page in the default browser and waits for the answer.
// Returns its query string, or null if a newer attempt replaced this one.
export async function signInInBrowser(url, state) {
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('sign_in_listen');
  await openExternal(url);
  return invoke('sign_in_wait', { state });
}

// Desktop: save everything before the window closes. If saving fails, the
// user decides; text is never dropped silently.
export async function saveBeforeClose(flush) {
  if (!IS_DESKTOP) return;
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().onCloseRequested(async (event) => {
    try {
      await flush();
    } catch (e) {
      if (!confirm(`Your last changes could not be saved (${e?.message || e}).\n\nClose anyway and lose them?`)) event.preventDefault();
    }
  });
}
