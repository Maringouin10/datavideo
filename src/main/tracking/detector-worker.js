'use strict';

/**
 * Runs the neural network in its own thread, so a 70 ms inference can never delay the camera
 * motion loop in the main process.
 *
 * Messages in:   {type:'frame', camera, t, buffer}   one letterboxed 416x416 RGB frame
 * Messages out:  {type:'ready'} | {type:'result', camera, t, people, ms} | {type:'error', message, fatal}
 */

const { parentPort, workerData } = require('node:worker_threads');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { SIZE, preprocess, decodePeople } = require('./yolox');

const { ortDir, modelPath, minScore, aspect } = workerData;
let session = null;
let ort = null;
let inputName = null;
let outputName = null;
const input = new Float32Array(3 * SIZE * SIZE); // reused for every frame

async function init() {
  ort = require(path.join(ortDir, 'ort.wasm.min.js'));
  ort.env.wasm.numThreads = 1; // this thread IS the parallelism; ORT's own threads would fight the app
  ort.env.wasm.wasmPaths = pathToFileURL(ortDir + path.sep).href;
  session = await ort.InferenceSession.create(new Uint8Array(require('node:fs').readFileSync(modelPath)), { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  inputName = session.inputNames[0];
  outputName = session.outputNames[0];
  parentPort.postMessage({ type: 'ready' });
}

let busy = false;
parentPort.on('message', async (msg) => {
  if (msg.type !== 'frame' || !session) return;
  if (busy) return; // the service sends one frame at a time; never queue here
  busy = true;
  const started = performance.now();
  try {
    preprocess(new Uint8Array(msg.buffer), input);
    const out = await session.run({ [inputName]: new ort.Tensor('float32', input, [1, 3, SIZE, SIZE]) });
    const people = decodePeople(out[outputName].data, { minScore, aspect });
    parentPort.postMessage({ type: 'result', camera: msg.camera, t: msg.t, people, ms: performance.now() - started });
  } catch (e) {
    parentPort.postMessage({ type: 'error', message: e.message, fatal: false });
  } finally {
    busy = false;
  }
});

init().catch((e) => parentPort.postMessage({ type: 'error', message: `detector failed to start: ${e.message}`, fatal: true }));
