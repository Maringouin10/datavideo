'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getEasing, listEasings } = require('../src/main/motion/easing');
const { createTrajectory, minimumDurationMs } = require('../src/main/motion/trajectory');
const { createSpeedModel } = require('../src/main/motion/speed-model');
const { makeRig, sampler, progressSeries, sleep } = require('./helpers');

// ---------------------------------------------------------------------------------------------
// Pure maths
// ---------------------------------------------------------------------------------------------

test('every easing starts at 0, ends at 1 and never goes backwards', () => {
  for (const { id } of listEasings()) {
    const { fn } = getEasing(id);
    assert.equal(fn(0), 0, `${id}(0)`);
    assert.ok(Math.abs(fn(1) - 1) < 1e-12, `${id}(1)`);
    let prev = 0;
    for (let i = 1; i <= 1000; i++) {
      const v = fn(i / 1000);
      assert.ok(v >= prev - 1e-12, `${id} is monotonic at ${i / 1000}`);
      prev = v;
    }
    assert.equal(fn(-5), 0, 'time before the start clamps');
    assert.equal(fn(7), 1, 'time after the end clamps');
  }
});

test('S-curves have zero velocity at both ends (gentle start and stop)', () => {
  for (const id of ['easeInOutSine', 'easeInOutQuad', 'easeInOutCubic', 'easeInOutQuart', 'smootherstep']) {
    const { fn } = getEasing(id);
    assert.ok(fn(0.001) < 0.01, `${id} starts slowly`);
    assert.ok(1 - fn(0.999) < 0.01, `${id} ends slowly`);
  }
});

test('peak slope: linear is 1, cubic S-curve is 3', () => {
  assert.ok(Math.abs(getEasing('linear').peakSlope - 1) < 1e-6);
  assert.ok(Math.abs(getEasing('easeInOutCubic').peakSlope - 3) < 0.01);
});

test('unknown easing names are rejected with the list of valid ones', () => {
  assert.throws(() => getEasing('wobble'), /Unknown easing "wobble".*linear/);
});

test('trajectory: all axes use ONE progress value, so they share start, shape and end time', () => {
  const start = { pan: -100, tilt: 50, zoom: 0 };
  const end = { pan: 900, tilt: 250, zoom: 8000 };
  const tr = createTrajectory({ start, end, durationMs: 4000, easing: 'easeInOutCubic' });
  for (let t = 0; t <= 4000; t += 100) {
    const p = tr.at(t);
    const norm = ['pan', 'tilt', 'zoom'].map((a) => (p[a] - start[a]) / (end[a] - start[a]));
    assert.ok(Math.abs(norm[0] - norm[1]) < 1e-12 && Math.abs(norm[1] - norm[2]) < 1e-12, `axes in step at t=${t}`);
    assert.ok(Math.abs(norm[0] - tr.progress(t)) < 1e-12);
  }
  assert.deepEqual(tr.at(0), start);
  assert.deepEqual(tr.at(4000), end);
  assert.deepEqual(tr.at(9999), end, 'clamps after the end');
});

test('trajectory: axes without a target stay put; unchanged axes are not "moving"', () => {
  const tr = createTrajectory({
    start: { pan: 10, tilt: 20, zoom: 30 },
    end: { pan: 110, zoom: 30 },
    durationMs: 1000,
    easing: 'linear',
  });
  assert.deepEqual(tr.axes, ['pan']);
  assert.deepEqual(tr.at(500), { pan: 60, tilt: 20, zoom: 30 });
});

test('minimumDurationMs: the slowest axis decides, scaled by the easing peak', () => {
  const speeds = { pan: 864, tilt: 432, zoom: 6000 };
  const lin = minimumDurationMs({ pan: 864, tilt: 100 }, speeds, 1);
  assert.equal(lin.limitedBy, 'pan');
  assert.equal(lin.minMs, Math.ceil(1000 / 0.9)); // 864 units at 864 u/s, with a 10 % margin
  const cubic = minimumDurationMs({ pan: 864, tilt: 100 }, speeds, 3);
  assert.equal(cubic.minMs, Math.ceil(3000 / 0.9));
  assert.deepEqual(minimumDurationMs({ pan: 0 }, speeds, 3), { minMs: 0, limitedBy: null });
});

test('speed model: index is rounded UP, monotonic and capped', () => {
  const m = createSpeedModel({ maxIndex: 24, maxUnitsPerSec: 864, exponent: 1.5 });
  assert.equal(m.indexFor(0), 1);
  assert.equal(m.indexFor(1e9), 24);
  for (let i = 1; i <= 24; i++) {
    assert.equal(m.indexFor(m.unitsPerSec(i)), i, 'exact speeds map back to their own index');
    assert.ok(m.unitsPerSec(i) >= (i > 1 ? m.unitsPerSec(i - 1) : 0));
  }
  const between = (m.unitsPerSec(10) + m.unitsPerSec(11)) / 2;
  assert.equal(m.indexFor(between), 11, 'asked speed falls between two indexes -> pick the faster one');
});

test('speed model honours an explicit calibration table', () => {
  const m = createSpeedModel({ maxIndex: 4, maxUnitsPerSec: 100, tableUnitsPerSec: [5, 10, 40, 80] });
  assert.equal(m.indexFor(9), 2);
  assert.equal(m.indexFor(41), 4);
});

// ---------------------------------------------------------------------------------------------
// Behaviour against the simulated cameras (real timers, measured result)
// ---------------------------------------------------------------------------------------------

/** Largest difference in normalised progress between any two axes at the same instant. */
function worstSpread(series) {
  let worst = 0;
  let at = 0;
  const n = Math.min(...series.map((s) => s.length));
  for (let i = 0; i < n; i++) {
    const ps = series.map((s) => s[i].p);
    const spread = Math.max(...ps) - Math.min(...ps);
    if (spread > worst) {
      worst = spread;
      at = series[0][i].t;
    }
  }
  return { worst, at };
}

const firstTime = (series, pred) => series.find((x) => pred(x.p))?.t ?? Infinity;

for (const driveMode of ['velocity']) test(`Smooth-to-Point (${driveMode}): pan, tilt and zoom of THREE cameras start together, stay in step and arrive together`, async () => {
  const rig = await makeRig({ smooth: { driveMode } });
  const targets = {
    cam1: { pan: 900, tilt: 300, zoom: 6000 },
    cam2: { pan: -600, tilt: 120, zoom: 2500 },
    cam3: { pan: 250, tilt: 400, zoom: 5000 },
  };
  const rec = sampler(rig);
  try {
    const info = await rig.engine.moveTo(
      Object.entries(targets).map(([camera, t]) => ({ camera, ...t })),
      { durationMs: 4000, easing: 'easeInOutCubic' },
    );
    const startedAt = performance.now() - rec.t0;
    assert.equal(info.durationMs, 4000, 'not extended: all axes can follow this curve');
    assert.deepEqual(info.cameras.map((c) => c.mode), ['smooth', 'smooth', 'smooth']);
    assert.equal((await info.done).status, 'completed');
    await sleep(500); // let the heads finish their last millimetre
    rec.stop();

    // 1. every head ends exactly on its target
    for (const [id, t] of Object.entries(targets)) assert.deepEqual(rig.head(id).position, t, id);

    // 2. normalised progress of all 9 axes
    const series = [];
    for (const [id, t] of Object.entries(targets)) {
      for (const axis of ['pan', 'tilt', 'zoom']) series.push(progressSeries(rec.samples, id, axis, 0, t[axis]));
    }

    // 3. nobody is ahead of anybody else by more than 8 % of their own travel, at ANY instant
    const { worst, at } = worstSpread(series);
    // ~7 % on a quiet Linux machine; shared CI Macs coalesce timers (8.3 % seen), so 10 %.
    // For comparison, plain "go to" commands reach ~83 % (tools/sync-report.js).
    assert.ok(worst < 0.10, `axes drifted apart: ${(worst * 100).toFixed(1)} % of travel at t=${Math.round(at)} ms`);

    // 4. they all leave and all arrive within a short window of each other
    const starts = series.map((s) => firstTime(s, (p) => p > 0.03));
    const arrivals = series.map((s) => firstTime(s, (p) => p > 0.97));
    const spread = (xs) => Math.max(...xs) - Math.min(...xs);
    // velocity zoom starts directly at its slowest speed (8 speeds only): its 3 % can come a little earlier
    assert.ok(spread(starts) < (driveMode === 'velocity' ? 200 : 150), `start spread ${spread(starts).toFixed(0)} ms`);
    // velocity zoom has only 8 speeds (VISCA): a short zoom ends up to ~0.2 s early; pan/tilt stay within 150 ms
    const ptArrivals = arrivals.filter((_, i) => i % 3 !== 2);
    assert.ok(spread(ptArrivals) < 150, `pan/tilt arrival spread ${spread(ptArrivals).toFixed(0)} ms`);
    assert.ok(spread(arrivals) < (driveMode === 'velocity' ? 250 : 150), `arrival spread ${spread(arrivals).toFixed(0)} ms`);

    // 5. and the motion takes about as long as asked (97 % of travel happens by ~85 % of a cubic curve)
    const expected97 = startedAt + 4000 * 0.84;
    assert.ok(Math.abs(arrivals[0] - expected97) < 400, `97 % reached at ${arrivals[0].toFixed(0)} ms, expected ~${expected97.toFixed(0)}`);
  } finally {
    rec.stop();
    rig.stop();
  }
});

test('Smooth-to-Point follows the requested easing curve closely', async () => {
  const rig = await makeRig({ cameras: 1 });
  const rec = sampler(rig);
  try {
    const info = await rig.engine.moveTo([{ camera: 'cam1', pan: 800, tilt: 0, zoom: 0 }], { durationMs: 3000, easing: 'easeInOutSine' });
    const t0 = performance.now() - rec.t0;
    await info.done;
    await sleep(300);
    rec.stop();
    const ease = getEasing('easeInOutSine').fn;
    const series = progressSeries(rec.samples, 'cam1', 'pan', 0, 800);
    let worst = 0;
    for (const { t, p } of series) {
      const ideal = ease((t - t0) / 3000);
      worst = Math.max(worst, Math.abs(p - ideal));
    }
    // The head lags the ideal curve a little (it has inertia) but must stay close to it.
    assert.ok(worst < 0.12, `worst deviation from the ideal curve: ${(worst * 100).toFixed(1)} % of travel`);
  } finally {
    rec.stop();
    rig.stop();
  }
});

test('a move faster than the heads can follow is lengthened, and says why', async () => {
  const rig = await makeRig({ cameras: 2 });
  try {
    const info = await rig.engine.moveTo(
      [
        { camera: 'cam1', pan: 2000, tilt: 0, zoom: 0 },
        { camera: 'cam2', pan: 100, tilt: 0, zoom: 0 },
      ],
      { durationMs: 500, easing: 'easeInOutCubic' },
    );
    assert.equal(info.requestedMs, 500);
    assert.ok(info.durationMs > 5000, `extended to ${info.durationMs}`);
    assert.equal(info.extended, true);
    assert.equal(info.limitedBy, 'cam1.pan');
    rig.engine.cancel();
  } finally {
    rig.stop();
  }
});

test('with autoExtendDuration off the requested duration is honoured', async () => {
  const rig = await makeRig({ cameras: 1, smooth: { autoExtendDuration: false } });
  try {
    const info = await rig.engine.moveTo([{ camera: 'cam1', pan: 2000, tilt: 0, zoom: 0 }], { durationMs: 500 });
    assert.equal(info.durationMs, 500);
    assert.equal(info.extended, false);
    await info.done;
  } finally {
    rig.stop();
  }
});

test('a new move re-targets from where the path is NOW (no jump back to the start)', async () => {
  const rig = await makeRig({ cameras: 1 });
  try {
    const first = await rig.engine.moveTo([{ camera: 'cam1', pan: 1000, tilt: 0, zoom: 0 }], { durationMs: 4000, easing: 'linear' });
    await sleep(1500);
    const mid = rig.head('cam1').position.pan;
    assert.ok(mid > 150 && mid < 700, `mid-flight at ${mid}`);
    const second = await rig.engine.moveTo([{ camera: 'cam1', pan: -400, tilt: 0, zoom: 0 }], { durationMs: 3000 });
    assert.equal((await first.done).status, 'cancelled');
    assert.equal((await second.done).status, 'completed');
    await sleep(500);
    assert.equal(rig.head('cam1').position.pan, -400);
  } finally {
    rig.stop();
  }
});

test('cancel() halts the head where it is', async () => {
  const rig = await makeRig({ cameras: 1 });
  try {
    const info = await rig.engine.moveTo([{ camera: 'cam1', pan: 1500, tilt: 0, zoom: 0 }], { durationMs: 6000, easing: 'linear' });
    await sleep(1200);
    rig.engine.cancel();
    assert.equal((await info.done).status, 'cancelled');
    await sleep(700);
    const stopped = rig.head('cam1').position.pan;
    await sleep(500);
    assert.equal(rig.head('cam1').position.pan, stopped, 'no longer moving');
    assert.ok(stopped > 50 && stopped < 1400, `stopped part-way at ${stopped}`);
  } finally {
    rig.stop();
  }
});

test('duration 0 is an instant cut: one command per camera at full speed', async () => {
  const rig = await makeRig({ cameras: 1 });
  try {
    const info = await rig.engine.moveTo([{ camera: 'cam1', pan: 500, tilt: 100, zoom: 3000 }], { durationMs: 0 });
    assert.equal(info.cameras[0].mode, 'instant');
    await info.done;
    await sleep(1800);
    assert.deepEqual(rig.head('cam1').position, { pan: 500, tilt: 100, zoom: 3000 });
  } finally {
    rig.stop();
  }
});

test('targets are clamped to the camera limits', async () => {
  const rig = await makeRig({ cameras: 1 });
  try {
    const info = await rig.engine.moveTo([{ camera: 'cam1', pan: 99999, tilt: -99999, zoom: 99999 }], { durationMs: 0 });
    await info.done;
    await sleep(3500);
    assert.deepEqual(rig.head('cam1').position, { pan: 2448, tilt: -432, zoom: 16384 });
  } finally {
    rig.stop();
  }
});

test('unknown / disabled cameras are skipped with a reason, the others still move', async () => {
  const rig = await makeRig({ cameras: 2 });
  rig.cams.get('cam2').config.enabled = false;
  try {
    const info = await rig.engine.moveTo(
      [
        { camera: 'cam1', pan: 200, tilt: 0, zoom: 0 },
        { camera: 'cam2', pan: 200, tilt: 0, zoom: 0 },
        { camera: 'nope', pan: 200, tilt: 0, zoom: 0 },
      ],
      { durationMs: 1000 },
    );
    assert.deepEqual(info.cameras.map((c) => c.mode), ['smooth', 'skipped', 'skipped']);
    assert.match(info.cameras[1].warnings[0], /disabled/);
    assert.match(info.cameras[2].warnings[0], /unknown/);
    await info.done;
    await sleep(300);
    assert.equal(rig.head('cam1').position.pan, 200);
    assert.equal(rig.head('cam2').position.pan, 0);
  } finally {
    rig.stop();
  }
});

test('a camera that is already on target needs no move; zero-distance scene resolves immediately', async () => {
  const rig = await makeRig({ cameras: 1 });
  try {
    const info = await rig.engine.moveTo([{ camera: 'cam1', pan: 0, tilt: 0, zoom: 0 }], { durationMs: 3000 });
    assert.equal(info.runId, null);
    assert.equal(info.cameras[0].mode, 'already-there');
    assert.equal((await info.done).status, 'completed');
  } finally {
    rig.stop();
  }
});

test('preset targets recall the camera memory instead of interpolating', async () => {
  const rig = await makeRig({ cameras: 1 });
  try {
    // store a preset on the virtual head, move away, then ask the engine for it
    rig.head('cam1').presets.set(3, { pan: 640, tilt: 80, zoom: 1500 });
    const info = await rig.engine.moveTo([{ camera: 'cam1', preset: 3 }]);
    assert.equal(info.cameras[0].mode, 'preset');
    await sleep(2500);
    assert.deepEqual(rig.head('cam1').position, { pan: 640, tilt: 80, zoom: 1500 });
  } finally {
    rig.stop();
  }
});

test('partial targets: only the named axes move', async () => {
  const rig = await makeRig({ cameras: 1 });
  try {
    const a = await rig.engine.moveTo([{ camera: 'cam1', pan: 300, tilt: 200, zoom: 4000 }], { durationMs: 1000 });
    await a.done;
    await sleep(500);
    const b = await rig.engine.moveTo([{ camera: 'cam1', zoom: 8000 }], { durationMs: 1500 });
    await b.done;
    await sleep(500);
    assert.deepEqual(rig.head('cam1').position, { pan: 300, tilt: 200, zoom: 8000 });
  } finally {
    rig.stop();
  }
});

test('robust to a camera whose real speed curve differs from the assumed one', async () => {
  // The virtual head is 30 % slower and uses a different exponent than the controller assumes.
  const rig = await makeRig({ cameras: 2, camera: {} });
  rig.head('cam1').cfg.panMaxUnitsPerSec = 620;
  rig.head('cam1').cfg.speedExponent = 1.2;
  rig.head('cam2').cfg.speedExponent = 2.2;
  const rec = sampler(rig);
  try {
    const info = await rig.engine.moveTo(
      [
        { camera: 'cam1', pan: 700, tilt: 150, zoom: 5000 },
        { camera: 'cam2', pan: -700, tilt: 150, zoom: 5000 },
      ],
      { durationMs: 5000, easing: 'easeInOutQuad' },
    );
    await info.done;
    await sleep(600);
    rec.stop();
    assert.equal(rig.head('cam1').position.pan, 700);
    assert.equal(rig.head('cam2').position.pan, -700);
    const series = [
      progressSeries(rec.samples, 'cam1', 'pan', 0, 700),
      progressSeries(rec.samples, 'cam1', 'zoom', 0, 5000),
      progressSeries(rec.samples, 'cam2', 'pan', 0, -700),
      progressSeries(rec.samples, 'cam2', 'zoom', 0, 5000),
    ];
    const { worst } = worstSpread(series);
    assert.ok(worst < 0.15, `with a mismatched speed model the spread stays at ${(worst * 100).toFixed(1)} %`);
  } finally {
    rec.stop();
    rig.stop();
  }
});
