// Dropbox "App key" from the Dropbox App Console (Settings tab).
// It is public by design: the PKCE sign-in needs no secret.
// Never put the App secret here or anywhere in this repository.
// (VITE_DROPBOX_APP_KEY lets the browser tests build with a fake key.)
export const DROPBOX_APP_KEY = import.meta.env.VITE_DROPBOX_APP_KEY || 'w28gqd3p3hzdyt4';
