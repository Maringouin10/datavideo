'use strict';

/**
 * The files person detection needs, where to find them, and how to download them.
 *
 *   runtime  onnxruntime-web (MIT): ort.wasm.min.js + the WebAssembly engine  (~15 MB)
 *   model    YOLOX (Apache-2.0): "nano" 3.7 MB (default, ~70 ms/frame) or "tiny" 20 MB (~250 ms)
 *
 * They are bundled in the installers. When they are not (running from source, or an app that was
 * updated with the Update button, which only replaces code), the app downloads them on request
 * into <userData>/ai. Every download is checked against the SHA-256 pinned below, so a changed or
 * tampered file is refused.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ORT_VERSION = '1.31.1';
const ORT_CDNS = [
  `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`,
  `https://unpkg.com/onnxruntime-web@${ORT_VERSION}/dist/`,
];
const MODEL_BASE = 'https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/';

const MANIFEST = Object.freeze({
  runtime: [
    { file: 'ort.wasm.min.js', sha256: 'b8a78c408c40da65fdc8ba0846f7b2948e92a4c6d6b23cc8e4165e428ad95443', size: 53796, urls: ORT_CDNS.map((b) => `${b}ort.wasm.min.js`) },
    { file: 'ort-wasm-simd-threaded.mjs', sha256: '30ed0b5cd1182ede931fea448afb567d4dc705ec957af09f108a2be5f770dac3', size: 24738, urls: ORT_CDNS.map((b) => `${b}ort-wasm-simd-threaded.mjs`) },
    { file: 'ort-wasm-simd-threaded.wasm', sha256: '4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d', size: 14848852, urls: ORT_CDNS.map((b) => `${b}ort-wasm-simd-threaded.wasm`) },
  ],
  models: {
    nano: { file: 'yolox_nano.onnx', sha256: 'c789161ed43c8269fcd4e67c67eeeb4e80c622da2eb296a20bc6007bd18a0b7d', size: 3659407, urls: [`${MODEL_BASE}yolox_nano.onnx`] },
    tiny: { file: 'yolox_tiny.onnx', sha256: '427cc366d34e27ff7a03e2899b5e3671425c262ea2291f88bb942bc1cc70b0f7', size: 20219662, urls: [`${MODEL_BASE}yolox_tiny.onnx`] },
  },
});

const exists = (p) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/**
 * Look for the runtime and the model in the usual places.
 * @param {{model?:string, resourcesPath?:string, roots?:string[], userDataDir?:string, env?:object, manifest?:object}} p
 * @returns {{ready:boolean, ortDir:string|null, modelPath:string|null, model:string, missing:string[], downloadDir:string|null, downloadBytes:number}}
 */
function findAssets({ model = 'nano', resourcesPath, roots = [], userDataDir, env = process.env, manifest = MANIFEST } = {}) {
  const spec = manifest.models[model] || manifest.models.nano;
  const dirs = [
    env.PTZ_AI_DIR,
    resourcesPath && path.join(resourcesPath, 'ai'),
    ...roots.map((r) => path.join(r, 'build', 'ai')),
    userDataDir && path.join(userDataDir, 'ai'),
  ].filter(Boolean);
  // developers: the npm package already has the runtime
  const devRuntime = roots.map((r) => path.join(r, 'node_modules', 'onnxruntime-web', 'dist'));

  const hasRuntime = (d) => manifest.runtime.every((a) => exists(path.join(d, a.file)));
  const ortDir = [...dirs, ...devRuntime].find(hasRuntime) || null;
  const modelDir = dirs.find((d) => exists(path.join(d, spec.file)));
  const modelPath = modelDir ? path.join(modelDir, spec.file) : null;

  const missing = [];
  if (!ortDir) missing.push('runtime');
  if (!modelPath) missing.push(`model:${model}`);
  const downloadDir = userDataDir ? path.join(userDataDir, 'ai') : null;
  const need = [
    ...(ortDir ? [] : manifest.runtime),
    ...(modelPath ? [] : [spec]),
  ];
  return {
    ready: missing.length === 0,
    ortDir,
    modelPath,
    model,
    missing,
    downloadDir,
    downloadBytes: need.reduce((n, a) => n + a.size, 0),
  };
}

/**
 * Download whatever is missing into `dir`, verifying size and SHA-256. Resolves the list of files fetched.
 * @param {{dir:string, model?:string, fetchImpl?:Function, onProgress?:(p:{file:string, done:number, total:number, fraction:number})=>void,
 *          have?:{ortDir:string|null, modelPath:string|null}, manifest?:object}} p
 */
async function downloadAssets({ dir, model = 'nano', fetchImpl = globalThis.fetch, onProgress = () => {}, have = {}, manifest = MANIFEST }) {
  const spec = manifest.models[model] || manifest.models.nano;
  const wanted = [...(have.ortDir ? [] : manifest.runtime), ...(have.modelPath ? [] : [spec])];
  fs.mkdirSync(dir, { recursive: true });
  const total = wanted.reduce((n, a) => n + a.size, 0);
  let done = 0;
  const fetched = [];
  for (const asset of wanted) {
    const target = path.join(dir, asset.file);
    if (exists(target) && (await sha256File(target)) === asset.sha256) {
      done += asset.size;
      continue;
    }
    let lastError = null;
    let ok = false;
    for (const url of asset.urls) {
      try {
        const res = await fetchImpl(url, { headers: { 'User-Agent': 'ptz-director' } });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const hash = crypto.createHash('sha256');
        const chunks = [];
        let got = 0;
        for await (const chunk of res.body) {
          hash.update(chunk);
          chunks.push(Buffer.from(chunk));
          got += chunk.length;
          if (got > asset.size * 1.1 + 1024) throw new Error('file is larger than expected');
          onProgress({ file: asset.file, done: done + got, total, fraction: (done + got) / total });
        }
        if (hash.digest('hex') !== asset.sha256) throw new Error('checksum mismatch (file changed or damaged)');
        const tmp = `${target}.${process.pid}.part`;
        fs.writeFileSync(tmp, Buffer.concat(chunks));
        fs.renameSync(tmp, target);
        ok = true;
        break;
      } catch (e) {
        lastError = e;
      }
    }
    if (!ok) throw new Error(`could not download ${asset.file}: ${lastError ? lastError.message : 'no source'}`);
    done += asset.size;
    fetched.push(asset.file);
  }
  return fetched;
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

module.exports = { MANIFEST, ORT_VERSION, findAssets, downloadAssets, sha256File };
