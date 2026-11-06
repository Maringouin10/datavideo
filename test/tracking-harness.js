'use strict';

/**
 * Closed-loop simulation of tracking in VIRTUAL TIME (no real timers, fully deterministic):
 *
 *   walking person (SimWorld) -> synthetic detections (noise, dropouts) -> video + detection delay
 *   -> PersonTracker -> TargetSelector -> FollowController -> VISCA drive commands
 *   -> physical pan/tilt/zoom head (VirtualCamera, whose speed curve differs from the controller's model)
 *
 * and measures where the person actually is in the picture the whole time.
 */

const V = require('../src/main/visca/commands');
const { VirtualCamera } = require('../src/main/sim/virtual-camera');
const { SimWorld } = require('../src/main/sim/world');
const { PersonTracker, TargetSelector } = require('../src/main/tracking/tracker');
const { FollowController } = require('../src/main/tracking/follow');
const { PoseHistory } = require('../src/main/tracking/pose');
const { velocityToDrive } = require('../src/main/tracking/drive');
const { createSpeedModel } = require('../src/main/motion/speed-model');
const { fovH, ASPECT } = require('../src/main/tracking/fov');

const UPD = 14.4; // VISCA units per degree
const ZOOM_MAX = 16384;

/** deterministic random numbers */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function simulateFollow({
  durationS = 40,
  latencyMs = 400, // video + network + inference, frame capture -> result
  detectHz = 8,
  pollMs = 100, // how often the camera position is read
  people = [{ id: 'p', az0: 0, amp: 22, period: 16, phase: 0, el: 3, heightDeg: 14, widthDeg: 6 }],
  noise = 0.01,
  dropout = 0.05,
  seed = 1,
  follow = {},
  headCfg = {},
  startPanDeg = 0,
  startZoomFrac = 0,
  lock = null, // person id to lock (by truthId), or null for auto
  settleFrom = 3, // seconds ignored at the start (acquisition)
  blackout = null, // [fromS, toS]: nobody is detected (person hidden / detector blind)
  trace = null, // array: receives one line per second (debugging)
} = {}) {
  const rnd = mulberry32(seed);
  const world = new SimWorld(people);
  const head = new VirtualCamera(headCfg);
  head.pan.pos = head.pan.target = startPanDeg * UPD;
  head.zoom.pos = head.zoom.target = startZoomFrac * ZOOM_MAX;
  const models = {
    pan: createSpeedModel({ maxIndex: 24, maxUnitsPerSec: 60 * UPD, exponent: 1.5 }),
    tilt: createSpeedModel({ maxIndex: 20, maxUnitsPerSec: 30 * UPD, exponent: 1.5 }),
  };
  const fc = new FollowController(follow);
  const tracker = new PersonTracker();
  const selector = new TargetSelector();
  const history = new PoseHistory();
  const poseOf = () => ({ panDeg: head.pan.pos / UPD, tiltDeg: head.tilt.pos / UPD, zoomFrac: head.zoom.pos / ZOOM_MAX });

  const DT = 5;
  const queue = [];
  const metrics = { n: 0, absX: [], absY: [], inFrame: 0, hFrac: [], cmdReversals: 0, zoomReversals: 0, log: [] };
  let nextFrame = 0;
  let nextPoll = 0;
  let lastPanSign = 0;
  let lastZoomDir = 0;
  let status = 'searching';
  let lockedYet = false;

  for (let t = 0; t <= durationS * 1000; t += DT) {
    head.step(DT / 1000);
    if (t >= nextPoll) {
      history.add(t, poseOf());
      nextPoll += pollMs;
    }
    if (t >= nextFrame) {
      const pose = poseOf();
      const blind = blackout && t / 1000 >= blackout[0] && t / 1000 < blackout[1];
      queue.push({ tFrame: t, arrive: t + latencyMs, pose, detections: blind ? [] : world.detect(pose, t / 1000, { noise, dropout, random: rnd }) });
      nextFrame += 1000 / detectHz;
    }
    while (queue.length && queue[0].arrive <= t) {
      const item = queue.shift();
      const tracks = tracker.update(item.detections.map(({ truthId, ...d }) => ({ ...d, truthId })), item.tFrame);
      if (lock && !lockedYet) {
        // lock the track that overlaps the truth person
        const match = tracks.find((tr) => item.detections.some((d) => d.truthId === lock && Math.abs(d.x + d.w / 2 - tr.cx) < 0.05));
        if (match) {
          selector.lock(match.id);
          lockedYet = true;
        }
      }
      const { target, visible } = selector.choose(tracks, item.tFrame);
      let cmd;
      if (target && visible) {
        cmd = fc.update({ target, poseFrame: item.pose, poseNow: history.at(t) || poseOf(), tFrame: item.tFrame, tNow: t });
      } else {
        cmd = fc.idle(t, history.at(t) || poseOf());
      }
      status = cmd.status;
      const d = velocityToDrive(cmd, models, { pan: UPD, tilt: UPD });
      head.receive(V.panTiltDrive({ panSpeed: d.panSpeed, tiltSpeed: d.tiltSpeed, panDir: d.panDir, tiltDir: d.tiltDir }), () => {});
      head.receive(V.zoomVariable({ direction: d.zoomDir, speed: d.zoomSpeed }), () => {});
      if (d.panDir !== 0 && lastPanSign !== 0 && d.panDir !== lastPanSign) metrics.cmdReversals++;
      if (d.panDir !== 0) lastPanSign = d.panDir;
      if (d.zoomDir !== 0 && lastZoomDir !== 0 && d.zoomDir !== lastZoomDir) metrics.zoomReversals++;
      if (d.zoomDir !== 0) lastZoomDir = d.zoomDir;
    }
    // ground truth: where is the person in the picture RIGHT NOW?
    if (t >= settleFrom * 1000 && t % 20 === 0) {
      const target = people.find((p) => p.id === (lock || people[0].id));
      const pose = poseOf();
      const pos = world.positionAt(world.people.find((p) => p.id === target.id), t / 1000);
      const fh = fovH(pose.zoomFrac);
      const fv = fh / ASPECT;
      const x = 0.5 + (pos.az - pose.panDeg) / fh;
      const y = 0.5 - (pos.el - pose.tiltDeg) / fv;
      if (trace && t % 1000 === 0) trace.push(`t=${(t / 1000).toFixed(0).padStart(2)}s  person x=${x.toFixed(2)} y=${y.toFixed(2)}  pan=${pose.panDeg.toFixed(1)}  zoom=${pose.zoomFrac.toFixed(2)}  fov=${fh.toFixed(1)}  status=${status}`);
      metrics.n++;
      metrics.absX.push(Math.abs(x - 0.5));
      metrics.absY.push(Math.abs(y - 0.5));
      metrics.hFrac.push(target.heightDeg / fv);
      if (x > 0.03 && x < 0.97 && y > 0.03 && y < 0.97) metrics.inFrame++;
    }
  }
  const pct = (arr, p) => [...arr].sort((a, b) => a - b)[Math.min(arr.length - 1, Math.floor(arr.length * p))];
  return {
    status,
    n: metrics.n,
    p50x: pct(metrics.absX, 0.5),
    p95x: pct(metrics.absX, 0.95),
    maxX: Math.max(...metrics.absX),
    p95y: pct(metrics.absY, 0.95),
    inFrame: metrics.inFrame / metrics.n,
    finalH: metrics.hFrac.at(-1),
    hMin: Math.min(...metrics.hFrac.slice(-300)),
    hMax: Math.max(...metrics.hFrac.slice(-300)),
    cmdReversals: metrics.cmdReversals,
    zoomReversals: metrics.zoomReversals,
    finalPanDeg: head.pan.pos / UPD,
    headPanUnits: head.pan.pos,
  };
}

module.exports = { simulateFollow, mulberry32, UPD };
