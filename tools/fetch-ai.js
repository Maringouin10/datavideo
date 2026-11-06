#!/usr/bin/env node
'use strict';

/**
 * Put the person-detector files in build/ai/ (they are bundled into the installers from there):
 *   - the onnxruntime-web runtime (copied from node_modules, or downloaded when missing)
 *   - the YOLOX model(s), downloaded and checked against the SHA-256 pinned in
 *     src/main/tracking/assets.js
 *
 *   node tools/fetch-ai.js            # nano model (default)
 *   node tools/fetch-ai.js nano tiny  # both
 *   node tools/fetch-ai.js --soft     # never fail (used by "npm install": offline installs must still work)
 */

const fs = require('node:fs');
const path = require('node:path');
const { MANIFEST, downloadAssets, sha256File } = require('../src/main/tracking/assets');

const args = process.argv.slice(2);
const soft = args.includes('--soft');
const models = args.filter((a) => !a.startsWith('--'));
if (!models.length) models.push('nano');
const root = path.join(__dirname, '..');
const dir = path.join(root, 'build', 'ai');

(async () => {
  fs.mkdirSync(dir, { recursive: true });
  // 1. runtime: prefer the copy in node_modules (installed by npm, version-locked by package-lock)
  const dist = path.join(root, 'node_modules', 'onnxruntime-web', 'dist');
  for (const a of MANIFEST.runtime) {
    const target = path.join(dir, a.file);
    const source = path.join(dist, a.file);
    if (fs.existsSync(target) && (await sha256File(target)) === a.sha256) continue;
    if (fs.existsSync(source) && (await sha256File(source)) === a.sha256) fs.copyFileSync(source, target);
  }
  // 2. whatever is still missing (runtime and models): download with checksum verification
  for (const model of models) {
    const have = { ortDir: MANIFEST.runtime.every((a) => fs.existsSync(path.join(dir, a.file))) ? dir : null, modelPath: null };
    const fetched = await downloadAssets({ dir, model, have, onProgress: () => {} });
    console.log(`${model}: ${fetched.length ? `downloaded ${fetched.join(', ')}` : 'already present'}`);
  }
  for (const f of fs.readdirSync(dir).sort()) console.log(`  build/ai/${f}  ${(fs.statSync(path.join(dir, f)).size / 1e6).toFixed(1)} MB`);
})().catch((e) => {
  if (soft) {
    console.warn(`fetch-ai: skipped (${e.message}). Tracking can download its files later, from Settings → Tracking.`);
    return;
  }
  console.error(`fetch-ai failed: ${e.message}`);
  process.exit(1);
});
