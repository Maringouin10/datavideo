'use strict';

/**
 * Shared test rig: N simulated cameras + a motion engine, plus a sampler that records what the
 * virtual heads actually do over time (so tests can measure synchronisation instead of
 * assuming it).
 */

const { Camera } = require('../src/main/camera/camera');
const { MotionEngine } = require('../src/main/motion/engine');
const { normalizeConfig } = require('../src/main/config');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function makeRig({ cameras = 3, smooth = {}, camera = {} } = {}) {
  const { config } = normalizeConfig({
    smooth,
    polling: { intervalMs: 100 },
    cameras: Array.from({ length: cameras }, (_, i) => ({ id: `cam${i + 1}`, simulate: true, ...camera })),
  });
  const cams = new Map();
  for (const cfg of config.cameras) cams.set(cfg.id, new Camera(cfg));
  await Promise.all([...cams.values()].map((c) => c.start()));
  await sleep(60); // let the first position poll land
  const engine = new MotionEngine({ getCamera: (id) => cams.get(id), getSettings: () => config.smooth });
  return {
    config,
    engine,
    cams,
    /** the VirtualCamera behind a simulated Camera – ground truth for assertions */
    head: (id) => cams.get(id).transport.camera,
    stop() {
      engine.cancel({ stop: false });
      for (const c of cams.values()) c.stop();
    },
  };
}

/** Record head positions every `intervalMs`. Returns {samples, stop()}. */
function sampler(rig, intervalMs = 5) {
  const t0 = performance.now();
  const samples = []; // {t, <camId>: {pan,tilt,zoom}}
  const timer = setInterval(() => {
    const row = { t: performance.now() - t0 };
    for (const id of rig.cams.keys()) row[id] = { ...rig.head(id).position };
    samples.push(row);
  }, intervalMs);
  return { samples, t0, stop: () => clearInterval(timer) };
}

/**
 * Normalised progress (0..1) of one axis over time: how far through its own travel it is.
 * If every axis follows the same curve, these series lie on top of each other.
 */
function progressSeries(samples, camId, axis, from, to) {
  return samples.map((s) => ({ t: s.t, p: (s[camId][axis] - from) / (to - from) }));
}

module.exports = { makeRig, sampler, progressSeries, sleep };
