'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { readRoot } = require('./lib/extract-source');

for (const child of [false, true]) {
  const content = { querySelectorAll: () => [] };
  const { Settings, defs, categories } = vm.runInNewContext(readRoot('js/settings/core.js') +
    '\n({Settings, defs: SETTINGS_TAB_DEFS, categories: SETTINGS_TAB_CATEGORIES})', {
    isClientMode: () => child,
    document: { getElementById: id => id === 'settings-content' ? content : null },
  });
  const groups = Settings._getTabGroups();
  assert.equal(groups.length, 5);
  if (child) assert.equal(groups[0][1][0], 'network');
  const ids = Array.from(groups, group => Array.from(group[1])).flat();
  assert.deepEqual([...ids].sort(), Object.keys(defs).sort());
  assert.equal(ids.length, 16);
  for (const id of ids) {
    Settings._activeTab = id;
    Settings.render();
    assert.equal((content.innerHTML.match(/aria-pressed="true"/g) || []).length, 2);
    assert.ok(content.innerHTML.includes('data-stab="' + id + '" aria-pressed="true"'));
    assert.ok(categories[id]);
  }
}

const css = readRoot('css/local-icons.css');
const icons = new Set(Array.from(css.matchAll(/\.(fa-[a-z0-9-]+)::before/g), m => m[1]));
const dir = path.resolve(__dirname, '../js');
for (const file of ['index.html', ...fs.readdirSync(dir, { recursive: true })
  .filter(f => f.endsWith('.js')).map(f => path.join('js', f))]) {
  for (const [name] of readRoot(file).matchAll(/\bfa-[a-z0-9]+(?:-[a-z0-9]+)*\b/g)) {
    assert.ok(name === 'fa-spin' || icons.has(name), file + ' missing icon ' + name);
  }
}
const html = readRoot('index.html');
assert.match(html, /id="bed-map-viewport"[^>]*>\s*<div id="bed-map-grid"/);
assert.match(readRoot('css/style.css'), /@container bed-dialog[^{}]*\{[^{}]*#bed-modal\.has-imported-schedule\s*\{[^{}]*display: block/);
console.log('Settings navigation, icon coverage and responsive markup checks passed.');
