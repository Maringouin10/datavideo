'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { findAssets, downloadAssets, MANIFEST } = require('../src/main/tracking/assets');
const { Detector } = require('../src/main/tracking/detector');
const { SIZE } = require('../src/main/tracking/yolox');
const { Logger } = require('../src/main/logger');
const { sleep } = require('./helpers');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ai-'));
const root = path.join(__dirname, '..');

// ---------------------------------------------------------------------------------------------
// asset lookup and download
// ---------------------------------------------------------------------------------------------

function miniManifest(files) {
  const entry = (name, body) => ({ file: name, size: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex'), urls: [] });
  return {
    runtime: [entry('ort.wasm.min.js', files['ort.wasm.min.js']), entry('ort-wasm-simd-threaded.mjs', files['ort-wasm-simd-threaded.mjs']), entry('ort-wasm-simd-threaded.wasm', files['ort-wasm-simd-threaded.wasm'])],
    models: { nano: entry('yolox_nano.onnx', files['yolox_nano.onnx']) },
  };
}

const FILES = {
  'ort.wasm.min.js': Buffer.from('// ort'),
  'ort-wasm-simd-threaded.mjs': Buffer.from('// loader'),
  'ort-wasm-simd-threaded.wasm': Buffer.alloc(5000, 7),
  'yolox_nano.onnx': Buffer.alloc(3000, 9),
};

async function fileServer(files, { corrupt = [] } = {}) {
  const srv = http.createServer((req, res) => {
    const name = req.url.slice(1);
    if (!files[name]) return res.writeHead(404).end();
    const body = corrupt.includes(name) ? Buffer.alloc(files[name].length, 1) : files[name];
    return res.writeHead(200, { 'Content-Length': body.length }).end(body);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${srv.address().port}/`, close: () => srv.close() };
}

test('findAssets: looks in the bundle, build/ai and userData; reports what is missing and how much to download', () => {
  const manifest = miniManifest(FILES);
  const userData = tmp();
  const none = findAssets({ roots: [tmp()], userDataDir: userData, env: {}, manifest });
  assert.equal(none.ready, false);
  assert.deepEqual(none.missing, ['runtime', 'model:nano']);
  assert.equal(none.downloadBytes, 6 + 9 + 5000 + 3000, 'sum of the runtime files and the model');
  assert.equal(none.downloadDir, path.join(userData, 'ai'));

  // everything in <userData>/ai
  fs.mkdirSync(path.join(userData, 'ai'));
  for (const [n, b] of Object.entries(FILES)) fs.writeFileSync(path.join(userData, 'ai', n), b);
  const ready = findAssets({ roots: [tmp()], userDataDir: userData, env: {}, manifest });
  assert.equal(ready.ready, true);
  assert.equal(ready.modelPath, path.join(userData, 'ai', 'yolox_nano.onnx'));

  // the bundled copy (resources/ai) wins over userData
  const res = tmp();
  fs.mkdirSync(path.join(res, 'ai'));
  for (const [n, b] of Object.entries(FILES)) fs.writeFileSync(path.join(res, 'ai', n), b);
  assert.equal(findAssets({ resourcesPath: res, userDataDir: userData, env: {}, manifest }).ortDir, path.join(res, 'ai'));
  // PTZ_AI_DIR beats everything
  assert.equal(findAssets({ resourcesPath: res, userDataDir: userData, env: { PTZ_AI_DIR: path.join(userData, 'ai') }, manifest }).ortDir, path.join(userData, 'ai'));
});

test('downloadAssets: fetches only what is missing, verifies SHA-256, reports progress', async () => {
  const manifest = miniManifest(FILES);
  const srv = await fileServer(FILES);
  for (const group of [manifest.runtime, Object.values(manifest.models)]) for (const a of group) a.urls = [`${srv.base}${a.file}`];
  const dir = tmp();
  try {
    const progress = [];
    const got = await downloadAssets({ dir, manifest, onProgress: (p) => progress.push(p.fraction) });
    assert.deepEqual(got.sort(), Object.keys(FILES).sort());
    assert.ok(progress.at(-1) > 0.99 && progress.every((v, i) => i === 0 || v >= progress[i - 1]));
    assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.part')).length, 0, 'no partial files left');
    assert.deepEqual(await downloadAssets({ dir, manifest }), [], 'second run: nothing to fetch');
    // the model alone is missing -> only the model is fetched
    fs.rmSync(path.join(dir, 'yolox_nano.onnx'));
    assert.deepEqual(await downloadAssets({ dir, manifest, have: { ortDir: dir } }), ['yolox_nano.onnx']);
  } finally {
    srv.close();
  }
});

test('downloadAssets refuses a file whose checksum does not match, and tries the next source', async () => {
  const manifest = miniManifest(FILES);
  const bad = await fileServer(FILES, { corrupt: ['yolox_nano.onnx'] });
  const good = await fileServer(FILES);
  for (const a of manifest.runtime) a.urls = [`${good.base}${a.file}`];
  manifest.models.nano.urls = [`${bad.base}yolox_nano.onnx`, `${good.base}yolox_nano.onnx`];
  const dir = tmp();
  try {
    await downloadAssets({ dir, manifest });
    assert.deepEqual(fs.readFileSync(path.join(dir, 'yolox_nano.onnx')), FILES['yolox_nano.onnx'], 'fell back to the good mirror');
    manifest.models.nano.urls = [`${bad.base}yolox_nano.onnx`];
    fs.rmSync(path.join(dir, 'yolox_nano.onnx'));
    await assert.rejects(downloadAssets({ dir, manifest }), /checksum mismatch/);
    assert.ok(!fs.existsSync(path.join(dir, 'yolox_nano.onnx')), 'the bad file was not kept');
  } finally {
    bad.close();
    good.close();
  }
});

test('the pinned manifest names real files with plausible sizes', () => {
  assert.equal(MANIFEST.runtime.length, 3);
  for (const a of [...MANIFEST.runtime, ...Object.values(MANIFEST.models)]) {
    assert.match(a.sha256, /^[0-9a-f]{64}$/);
    assert.ok(a.urls.every((u) => u.startsWith('https://')));
  }
});

// ---------------------------------------------------------------------------------------------
// the real network, in its worker thread (skipped when the files are not present)
// ---------------------------------------------------------------------------------------------

const real = findAssets({ roots: [root], userDataDir: path.join(os.tmpdir(), 'no-such-ptz-ai'), env: {} });
const skipReal = real.ready ? false : `detector files not found (run: npm run fetch-ai) – missing: ${real.missing.join(', ')}`;

test('real model in a worker thread: loads, answers fast, finds nobody in an empty grey picture', { skip: skipReal }, async () => {
  const det = new Detector({ logger: new Logger({ console: false }), ortDir: real.ortDir, modelPath: real.modelPath });
  const results = [];
  det.on('people', (cam, people, t, ms) => results.push({ cam, people, t, ms }));
  try {
    det.start();
    for (let i = 0; i < 100 && det.state !== 'ready'; i++) await sleep(100);
    assert.equal(det.state, 'ready', det.error || 'did not become ready');
    const grey = Buffer.alloc(SIZE * SIZE * 3, 114);
    for (let i = 0; i < 4; i++) {
      det.submit('cam1', grey, 1000 + i);
      await sleep(250);
    }
    assert.ok(results.length >= 3, `got ${results.length} results`);
    assert.ok(results.every((r) => Array.isArray(r.people) && r.people.length === 0));
    assert.ok(results.at(-1).ms < 1500, `inference took ${results.at(-1).ms} ms`);
    assert.equal(results[0].cam, 'cam1');
  } finally {
    await det.stop();
  }
});

test('detector serves cameras round-robin and keeps only the newest frame of each', { skip: skipReal }, async () => {
  const det = new Detector({ logger: new Logger({ console: false }), ortDir: real.ortDir, modelPath: real.modelPath });
  const seen = [];
  det.on('people', (cam, people, t) => seen.push(`${cam}:${t}`));
  try {
    det.start();
    for (let i = 0; i < 100 && det.state !== 'ready'; i++) await sleep(100);
    const grey = Buffer.alloc(SIZE * SIZE * 3, 114);
    // 5 frames for cam1 and 3 for cam2 arrive at once: only the newest of each may be processed
    for (let t = 1; t <= 5; t++) det.submit('cam1', grey, t);
    for (let t = 1; t <= 3; t++) det.submit('cam2', grey, 100 + t);
    await sleep(900);
    assert.ok(seen.includes('cam2:103'), `newest cam2 frame processed: ${seen}`);
    assert.ok(!seen.includes('cam2:101') && !seen.includes('cam2:102'), 'stale cam2 frames skipped');
    assert.ok(!seen.includes('cam1:2') && !seen.includes('cam1:3') && !seen.includes('cam1:4'), 'stale cam1 frames skipped');
  } finally {
    await det.stop();
  }
});

test('a missing model reports an error instead of crashing the app', async () => {
  const det = new Detector({ logger: new Logger({ console: false }), ortDir: real.ortDir || tmp(), modelPath: path.join(tmp(), 'nope.onnx') });
  det.retryMs = 60000;
  try {
    det.start();
    for (let i = 0; i < 60 && det.state !== 'error'; i++) await sleep(100);
    assert.equal(det.state, 'error');
    assert.match(det.error, /detector failed to start|nope\.onnx|Cannot find/i);
  } finally {
    await det.stop();
  }
});
