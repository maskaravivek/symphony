// Light is the default; dark applies only when the user picked it. The choice
// is remembered in this browser. index.html applies it before first paint.

export const THEME_KEY = 'symphony.theme';

/** The stored choice, or light for anything else (nothing stored, storage blocked, junk). */
export function readTheme(storage) {
  try {
    return storage?.getItem(THEME_KEY) === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

export const otherTheme = (theme) => (theme === 'dark' ? 'light' : 'dark');

/** Applies a theme to the page and remembers it. Returns the theme now in effect. */
export function setTheme(theme, { root = document.documentElement, storage = globalThis.localStorage } = {}) {
  const next = theme === 'dark' ? 'dark' : 'light';
  if (next === 'dark') root.dataset.theme = 'dark';
  else delete root.dataset.theme;
  try {
    if (next === 'dark') storage?.setItem(THEME_KEY, 'dark');
    else storage?.removeItem(THEME_KEY);
  } catch {
    // Storage can be blocked; the switch still works for this page load.
  }
  return next;
}
