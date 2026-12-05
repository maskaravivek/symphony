import test from 'node:test';
import assert from 'node:assert/strict';
import { readTheme, setTheme, otherTheme, THEME_KEY } from './theme.js';

function memory(initial = {}) {
  const data = { ...initial };
  return { data, getItem: (k) => (k in data ? data[k] : null), setItem: (k, v) => { data[k] = String(v); }, removeItem: (k) => { delete data[k]; } };
}

test('light is the default for missing, junk or blocked storage', () => {
  assert.equal(readTheme(memory()), 'light');
  assert.equal(readTheme(memory({ [THEME_KEY]: 'sepia' })), 'light');
  assert.equal(readTheme(null), 'light');
  assert.equal(readTheme({ getItem() { throw new Error('blocked'); } }), 'light');
  assert.equal(readTheme(memory({ [THEME_KEY]: 'dark' })), 'dark');
});

test('setTheme marks the root, remembers dark and forgets light', () => {
  const storage = memory();
  const root = { dataset: {} };
  assert.equal(setTheme('dark', { root, storage }), 'dark');
  assert.equal(root.dataset.theme, 'dark');
  assert.equal(readTheme(storage), 'dark');
  assert.equal(setTheme(otherTheme('dark'), { root, storage }), 'light');
  assert.equal('theme' in root.dataset, false);
  assert.equal(THEME_KEY in storage.data, false);
});

test('setTheme still switches when storage throws', () => {
  const root = { dataset: {} };
  const storage = { setItem() { throw new Error('blocked'); }, removeItem() { throw new Error('blocked'); } };
  assert.equal(setTheme('dark', { root, storage }), 'dark');
  assert.equal(root.dataset.theme, 'dark');
});
