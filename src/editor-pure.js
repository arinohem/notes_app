// Pure helpers for links and text direction (no DOM; unit-tested).

export const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi;

// Drop trailing punctuation that is usually not part of the link,
// and a closing bracket that has no opening partner inside the link.
export function trimUrl(raw) {
  let url = raw.replace(/[.,;:!?'"»]+$/, '');
  for (const [open, close] of [['(', ')'], ['[', ']']]) {
    while (url.endsWith(close) && url.split(open).length < url.split(close).length) url = url.slice(0, -1);
  }
  return url;
}

export const hrefOf = (url) => (/^www\./i.test(url) ? 'https://' + url : url);

export const RTL = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
const STRONG = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFFA-Za-z\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF]/;

// Direction of a line = direction of its first strong character.
export function lineDir(text) {
  const m = text.match(STRONG);
  return m && RTL.test(m[0]) ? 'rtl' : 'ltr';
}
