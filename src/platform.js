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

// ---- Updates of the desktop app --------------------------------------------
// The app reads desktop-release/latest.json from the GitHub repository. Only
// installers signed with the private key that matches "pubkey" in
// tauri.conf.json are accepted (see scripts/release-desktop.mjs).

export async function desktopVersion() {
  const { getVersion } = await import('@tauri-apps/api/app');
  return getVersion();
}

// Calls onAvailable(version) once a newer version exists: looks at start and
// then every few hours, because the app may stay open for days.
export async function watchForUpdates(onAvailable) {
  if (!IS_DESKTOP) return;
  try {
    const { check } = await import('@tauri-apps/plugin-updater');
    const update = await check({ timeout: 30_000 });
    if (update) return onAvailable(update.version);
  } catch (e) {
    console.warn('Update check failed:', e); // usually offline: try again later
  }
  setTimeout(() => watchForUpdates(onAvailable), 6 * 60 * 60 * 1000);
}

// Download first, while the user can go on writing. Then stop input, save
// everything, and only then install: Windows closes the app at that moment
// and the installer starts the new version.
export async function installUpdate(flush) {
  const { check } = await import('@tauri-apps/plugin-updater');
  const update = await check({ timeout: 30_000 }); // the newest one, even if the notice is old
  if (!update) throw new Error('no newer version found');
  await update.download(undefined, { timeout: 10 * 60_000 });
  const page = document.getElementById('app');
  page.inert = true;
  try {
    await flush();
    await update.install();
  } catch (e) {
    page.inert = false;
    throw e;
  }
}
