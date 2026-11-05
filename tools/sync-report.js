#!/usr/bin/env node
'use strict';

/**
 * Measures how well axes stay in step, against simulated cameras:
 *
 *   naive          one "go to" command per axis at the same speed index (what most PTZ
 *                  controllers do): axes arrive one after another
 *   smooth-to-point  this app's synchronized interpolation
 *
 * Usage: node tools/sync-report.js [durationMs]
 *
 * "spread" = the largest gap, at any instant, between the most and least advanced axis,
 * as a percentage of each axis' own travel. 0 % means perfectly in step.
 */

const V = require('../src/main/visca/commands');
const { makeRig, sampler, progressSeries, sleep } = require('../test/helpers');

const TARGETS = {
  cam1: { pan: 900, tilt: 300, zoom: 6000 },
  cam2: { pan: -600, tilt: 120, zoom: 2500 },
  cam3: { pan: 250, tilt: 400, zoom: 5000 },
};

function analyse(rec) {
  const series = [];
  for (const [id, t] of Object.entries(TARGETS)) {
    for (const axis of ['pan', 'tilt', 'zoom']) series.push({ name: `${id}.${axis}`, s: progressSeries(rec.samples, id, axis, 0, t[axis]) });
  }
  let worst = 0;
  const n = Math.min(...series.map((x) => x.s.length));
  for (let i = 0; i < n; i++) {
    const ps = series.map((x) => x.s[i].p);
    worst = Math.max(worst, Math.max(...ps) - Math.min(...ps));
  }
  const arrival = series.map((x) => x.s.find((p) => p.p >= 0.97)?.t ?? NaN);
  const start = series.map((x) => x.s.find((p) => p.p >= 0.03)?.t ?? NaN);
  const spread = (xs) => Math.max(...xs) - Math.min(...xs);
  return { worst, arrivalSpread: spread(arrival), startSpread: spread(start), lastArrival: Math.max(...arrival) };
}

async function naive() {
  const rig = await makeRig();
  const rec = sampler(rig);
  for (const [id, t] of Object.entries(TARGETS)) {
    rig.cams.get(id).send(V.panTiltAbsolute({ panSpeed: 12, tiltSpeed: 12, pan: t.pan, tilt: t.tilt }));
    rig.cams.get(id).send(V.zoomDirect({ zoom: t.zoom }));
  }
  await sleep(6000);
  rec.stop();
  rig.stop();
  return analyse(rec);
}

async function smooth(durationMs) {
  const rig = await makeRig();
  const rec = sampler(rig);
  const info = await rig.engine.moveTo(Object.entries(TARGETS).map(([camera, t]) => ({ camera, ...t })), { durationMs });
  await info.done;
  await sleep(300);
  rec.stop();
  rig.stop();
  return analyse(rec);
}

(async () => {
  const duration = Number(process.argv[2]) || 4000;
  const rows = [['naive (same speed index)', await naive()], [`smooth-to-point (${duration} ms)`, await smooth(duration)]];
  console.log('\n3 simulated cameras, 9 axes (pan/tilt/zoom each)\n');
  console.log('method                         worst spread   start spread   arrival spread (97 %)');
  for (const [name, r] of rows) {
    console.log(`${name.padEnd(30)} ${`${(r.worst * 100).toFixed(1)} %`.padStart(12)}   ${`${r.startSpread.toFixed(0)} ms`.padStart(12)}   ${`${r.arrivalSpread.toFixed(0)} ms`.padStart(14)}`);
  }
  console.log();
})();
