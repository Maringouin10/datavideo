'use strict';

// Smooth-to-Point per drive mode (smooth.driveMode): the modes other than the default, and the
// guarantees of the speed (velocity) drive. Kept apart from smooth.test.js for the per-file time limit.

const test = require('node:test');
const assert = require('node:assert/strict');
const { makeRig, sampler, progressSeries, sleep } = require('./helpers');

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

for (const driveMode of ['velocity-pt', 'position']) test(`Smooth-to-Point (${driveMode}): pan, tilt and zoom of THREE cameras start together, stay in step and arrive together`, async () => {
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

test('velocity drive: no "go to" orders during the curve (no braking between ticks), never backwards, lands exactly', async () => {
  const rig = await makeRig({ cameras: 1, smooth: { driveMode: 'velocity' } });
  const cam = rig.cams.get('cam1');
  const absolute = [];
  const realMove = cam.moveAbsolute.bind(cam);
  cam.moveAbsolute = (p) => {
    absolute.push({ t: performance.now(), ...p });
    return realMove(p);
  };
  const rec = sampler(rig);
  try {
    const t0 = performance.now();
    const info = await rig.engine.moveTo([{ camera: 'cam1', pan: 800, tilt: 250, zoom: 5000 }], { durationMs: 3000, easing: 'easeInOutCubic' });
    assert.equal((await info.done).status, 'completed');
    await sleep(300);
    rec.stop();
    assert.equal(absolute.filter((c) => c.t - t0 < info.durationMs - 50).length, 0, 'only speed orders while the curve runs');
    assert.deepEqual(rig.head('cam1').position, { pan: 800, tilt: 250, zoom: 5000 });
    for (const a of ['pan', 'tilt', 'zoom']) {
      let back = 0;
      for (let i = 1; i < rec.samples.length; i++) back = Math.max(back, rec.samples[i - 1].cam1[a] - rec.samples[i].cam1[a]);
      // zoom: a stop from the slowest zoom speed can pass the target by < 1 unit of 16384 (invisible)
      assert.ok(back < (a === 'zoom' ? 2 : 0.5), `${a} went backwards by ${back}`);
    }
  } finally {
    rec.stop();
    rig.stop();
  }
});

test('velocity drive: if the app stops ticking, the camera stops by itself (dead-man)', async () => {
  const rig = await makeRig({ cameras: 1, smooth: { driveMode: 'velocity' } });
  try {
    await rig.engine.moveTo([{ camera: 'cam1', pan: 2000 }], { durationMs: 6000, easing: 'linear' });
    await sleep(800);
    clearTimeout(rig.engine.timer); // simulate a frozen engine
    rig.engine.timer = 1;
    await sleep(900);
    const a = rig.head('cam1').position.pan;
    await sleep(300);
    assert.ok(Math.abs(rig.head('cam1').position.pan - a) < 1, 'head stopped');
    assert.ok(a < 1000, `stopped well before the end (${a})`);
    rig.engine.timer = null;
  } finally {
    rig.stop();
  }
});

test('velocity drive, slow S-curve on a camera whose slowest speeds are faster than the model: no stop-and-go', async () => {
  const rig = await makeRig({ cameras: 1, smooth: { driveMode: 'velocity' } });
  rig.head('cam1').cfg.speedExponent = 1.0; // index 1 ≈ 2.6 °/s instead of the ~0.5 °/s the app assumes
  const rec = sampler(rig);
  const end = { pan: 300, tilt: 80 };
  try {
    const info = await rig.engine.moveTo([{ camera: 'cam1', ...end }], { durationMs: 6000, easing: 'easeInOutCubic' });
    assert.equal((await info.done).status, 'completed');
    rec.stop();
    for (const a of ['pan', 'tilt']) {
      const pts = rec.samples.map((x) => ({ t: x.t, p: x.cam1[a] }));
      const first = pts.findIndex((x) => Math.abs(x.p) > 0.5);
      const last = pts.findIndex((x) => Math.abs(x.p - end[a]) < 0.5);
      let stops = 0;
      let moving = true;
      for (let i = first + 8; i < last; i++) {
        const v = Math.abs(pts[i].p - pts[i - 8].p) / ((pts[i].t - pts[i - 8].t) / 1000);
        if (moving && v < 0.5) {
          stops++;
          moving = false;
        } else if (!moving && v > 2) moving = true;
      }
      assert.equal(stops, 0, `${a} stopped ${stops} time(s) before its target`);
    }
    assert.deepEqual({ pan: rig.head('cam1').position.pan, tilt: rig.head('cam1').position.tilt }, end);
  } finally {
    rec.stop();
    rig.stop();
  }
});
