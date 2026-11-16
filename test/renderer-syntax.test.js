'use strict';

// The UI modules run only inside Electron; a syntax error there would show a blank window.
// Parse every one of them here so such mistakes fail the test suite instead.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..', 'src', 'renderer');
const files = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (p.endsWith('.js')) files.push(p);
  }
})(root);

test('every renderer module parses as an ES module', () => {
  assert.ok(files.length >= 8);
  for (const f of files) {
    assert.doesNotThrow(
      () => execFileSync(process.execPath, ['--experimental-default-type=module', '--check', f], { stdio: 'pipe' }),
      `syntax error in ${path.relative(root, f)}`,
    );
  }
});

test('the iPad page script parses (classic script served to Safari)', () => {
  const f = path.join(__dirname, '..', 'src', 'web', 'ipad.js');
  assert.doesNotThrow(() => execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }), 'syntax error in src/web/ipad.js');
});
