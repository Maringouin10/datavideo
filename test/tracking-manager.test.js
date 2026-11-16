'use strict';

// TrackingManager with REAL cameras (simulated heads, real timers): the whole chain from the
// walking people of the simulated studio to VISCA commands and a physically moving head.

const test = require('node:test');
const assert = require('node:assert/strict');
const { TrackingManager } = require('../src/main/tracking/manager');
const { SimWorld } = require('../src/main/sim/world');
const { Logger } = require('../src/main/logger');
const { makeRig, sleep } = require('./helpers');

const person = (o = {}) => ({ id: 'p', name: 'P', color: '#fff', skin: '#fa0', az0: 0, amp: 0, period: 10, phase: 0, el: 3, heightDeg: 14, widthDeg: 6, ...o });

async function setup(people, { cameras = 1 } = {}) {
  const rig = await makeRig({ cameras });
  for (const cam of rig.cams.values()) cam.config.tracking = { ...rig.config.tracking, minScore: 0.45 };
  const mgr = new TrackingManager({ getCamera: (id) => rig.cams.get(id), logger: new Logger({ console: false }), world: new SimWorld(people) });
  return { rig, mgr, stop: () => { mgr.shutdown(); rig.stop(); } };
}

const deg = (head) => head.pan.pos / 14.4;

test('the camera turns to a person standing 20 degrees to the right, then holds still', async () => {
  const { rig, mgr, stop } = await setup([person({ az0: 20 })]);
  try {
    mgr.start('cam1');
    await sleep(5500);
    const head = rig.head('cam1');
    assert.ok(Math.abs(deg(head) - 20) < 4, `pan ${deg(head).toFixed(1)} deg, person at 20`);
    const before = deg(head);
    await sleep(1500);
    assert.ok(Math.abs(deg(head) - before) < 0.8, 'at rest once centred (no creeping)');
    // a single picture can miss the person (simulated detector dropout, ~3 %): the status then reads
    // 'searching' for that one picture. Judge it over the next second.
    let tracking = false;
    for (let i = 0; i < 10 && !tracking; i++) {
      tracking = mgr.status('cam1').status === 'tracking' && mgr.status('cam1').people.length >= 1;
      if (!tracking) await sleep(100);
    }
    assert.ok(tracking, `status ${mgr.status('cam1').status}`);
  } finally {
    stop();
  }
});

test('the camera follows a walking person and keeps them in the picture', async () => {
  const { rig, mgr, stop } = await setup([person({ az0: 0, amp: 18, period: 12 })]);
  try {
    mgr.start('cam1');
    const head = rig.head('cam1');
    let worst = 0;
    const t0 = Date.now();
    while (Date.now() - t0 < 9000) {
      await sleep(100);
      if (Date.now() - t0 < 2500) continue; // acquisition
      const t = (performance.now() - mgr.worldStart) / 1000;
      const az = mgr.world.positionAt(mgr.world.people[0], t).az;
      worst = Math.max(worst, Math.abs(az - deg(head)) / 60); // fraction of the 60 deg wide picture
    }
    assert.ok(worst < 0.3, `person never farther than ${(worst * 100).toFixed(0)} % of the picture width from the centre`);
  } finally {
    stop();
  }
});

test('stop() halts the head at once and returns the camera to normal polling', async () => {
  const { rig, mgr, stop } = await setup([person({ az0: 28 })]);
  try {
    const cam = rig.cams.get('cam1');
    const normalPoll = cam.config.pollIntervalMs;
    mgr.start('cam1');
    assert.equal(cam.config.pollIntervalMs, 100, 'faster readings while tracking');
    await sleep(1800);
    const head = rig.head('cam1');
    assert.ok(head.pan.vel > 0 || deg(head) > 1, 'moving');
    mgr.stop('cam1', 'test');
    await sleep(900);
    const parked = deg(head);
    await sleep(500);
    assert.equal(deg(head), parked, 'stopped');
    assert.equal(cam.config.pollIntervalMs, normalPoll);
    assert.equal(mgr.status('cam1').on, false);
  } finally {
    stop();
  }
});

test('dead-man: if the tracker goes silent the camera stops by itself', async () => {
  const { rig, mgr, stop } = await setup([person({ az0: 28 })]);
  try {
    mgr.start('cam1');
    await sleep(1500);
    const head = rig.head('cam1');
    assert.ok(deg(head) > 0.5, 'chasing the person');
    // the tracker dies without telling anybody (timers frozen)
    clearInterval(mgr.timer);
    await sleep(1800);
    const parked = deg(head);
    await sleep(500);
    assert.equal(deg(head), parked, 'the camera stopped on its own (dead-man timer)');
  } finally {
    stop();
  }
});

test('lock: following a chosen guest instead of the most prominent person', async () => {
  const { rig, mgr, stop } = await setup([person({ id: 'host', az0: 0, heightDeg: 16, widthDeg: 7 }), person({ id: 'guest', az0: 17, heightDeg: 12, widthDeg: 5 })]);
  try {
    mgr.start('cam1');
    // the simulated detector misses ~3 % of the pictures, like a real one: wait for a picture with both
    let guest = null;
    for (let t = 0; t < 40 && !guest; t++) {
      await sleep(t < 15 ? 100 : 150);
      guest = mgr.status('cam1').people.find((p) => p.x + p.w / 2 > 0.65);
    }
    assert.ok(guest, 'both people are listed with ids');
    mgr.lock('cam1', guest.id);
    await sleep(5500);
    assert.ok(Math.abs(deg(rig.head('cam1')) - 17) < 4, `pan ${deg(rig.head('cam1')).toFixed(1)}, guest at 17`);
    assert.equal(mgr.status('cam1').locked, true);
    mgr.lock('cam1', null);
    assert.equal(mgr.status('cam1').locked, false);
  } finally {
    stop();
  }
});

test('framing "close" zooms in on the person', async () => {
  const { rig, mgr, stop } = await setup([person({ az0: 4 })]);
  try {
    mgr.start('cam1', { framing: 'close' });
    await sleep(9000);
    const zoomFrac = rig.head('cam1').zoom.pos / 16384;
    assert.ok(zoomFrac > 0.1, `zoomed in (lens at ${zoomFrac.toFixed(2)})`);
    // what matters is the RESULT: the person fills about 80 % of the picture height, and it settled
    const h = mgr.sessions.get('cam1').follow.height;
    assert.ok(h > 0.7 && h < 0.92, `person height ${h.toFixed(2)} of the picture (close-up = 0.8)`);
    const z1 = rig.head('cam1').zoom.pos;
    await sleep(1200);
    assert.ok(Math.abs(rig.head('cam1').zoom.pos - z1) < 200, 'zoom settled, not hunting');
    mgr.setFraming('cam1', 'wide');
    assert.equal(mgr.status('cam1').framing, 'wide');
    assert.throws(() => mgr.setFraming('cam1', 'huge'), /unknown framing/);
  } finally {
    stop();
  }
});

test('two cameras track independently; boxes are emitted for the UI', async () => {
  const { rig, mgr, stop } = await setup([person({ az0: -15 })], { cameras: 2 });
  try {
    const boxes = [];
    mgr.on('boxes', (b) => boxes.push(b));
    mgr.start('cam1');
    await sleep(2500);
    assert.equal(mgr.isTracking('cam1'), true);
    assert.equal(mgr.isTracking('cam2'), false);
    assert.ok(boxes.length > 5 && boxes.every((b) => b.camera === 'cam1'));
    // one picture can miss the person (simulated detector dropout): judge the last few
    assert.ok(boxes.slice(-5).some((m) => m.boxes.some((b) => b.target && b.visible)), 'the followed person is shown in the latest pictures');
    assert.ok(deg(rig.head('cam1')) < -3, 'cam1 turned left');
    assert.equal(rig.head('cam2').pan.pos, 0, 'cam2 untouched');
  } finally {
    stop();
  }
});

test('start() on an unknown camera is an error; starting twice just updates', async () => {
  const { mgr, stop } = await setup([person()]);
  try {
    assert.throws(() => mgr.start('nope'), /unknown camera/);
    mgr.start('cam1');
    assert.equal(mgr.start('cam1', { framing: 'medium' }).framing, 'medium');
    assert.throws(() => mgr.lock('cam2', 1), /not on/);
  } finally {
    stop();
  }
});

// ---------------------------------------------------------------------------------------------
// safety watchdog (virtual clock, fake camera: no timers involved)
// ---------------------------------------------------------------------------------------------

function fakeCamera() {
  const { PoseHistory } = require('../src/main/tracking/pose');
  const { normalizeConfig } = require('../src/main/config');
  const { config } = normalizeConfig({ cameras: [{ id: 'cam1', ip: '1.2.3.4' }] });
  const cam = {
    id: 'cam1',
    config: config.cameras[0],
    poses: new PoseHistory(),
    drives: [],
    stops: 0,
    trackDrive(c) { this.drives.push(c); },
    stopMotion() { this.stops++; },
    setPollInterval() {},
    poseNow() { return this.poses.at(clock.t); },
  };
  return cam;
}
let clock = { t: 0 };

test('watchdog: a frozen picture (identical results while the camera turns) stops the camera at once and tracking soon after', () => {
  clock = { t: 100000 };
  const cam = fakeCamera();
  const mgr = new TrackingManager({ getCamera: () => cam, logger: new Logger({ console: false }), now: () => clock.t });
  const notices = [];
  mgr.on('stopped', (n) => notices.push(n));
  mgr.start('cam1');
  let pan = 0;
  for (let i = 0; i < 80 && mgr.isTracking('cam1'); i++) {
    clock.t += 125;
    const last = cam.drives.at(-1);
    pan += (last ? last.panDegPerSec : 0) * 0.125; // the camera obeys, but the PICTURE never changes: the person stays at x=0.1
    cam.poses.add(clock.t, { panDeg: pan, tiltDeg: 0, zoomFrac: 0 });
    mgr.ingest('cam1', [{ x: 0.05, y: 0.3, w: 0.1, h: 0.4, score: 0.9 }], clock.t - 300);
  }
  assert.equal(mgr.isTracking('cam1'), false, 'stopped');
  assert.equal(notices.length, 1);
  assert.match(notices[0].reason, /frozen/);
  assert.ok(cam.stops >= 1, 'the camera was told to stop');
  assert.ok(pan > -45, `it did not run to the end stop (turned ${(-pan).toFixed(0)} deg before stopping)`);
});

test('watchdog: a person who really is being caught up with does NOT trip it', () => {
  clock = { t: 100000 };
  const cam = fakeCamera();
  const mgr = new TrackingManager({ getCamera: () => cam, logger: new Logger({ console: false }), now: () => clock.t });
  mgr.start('cam1');
  let pan = 0;
  const personAt = -50; // far to the left: the camera needs several seconds at full speed to get there
  for (let i = 0; i < 100; i++) {
    clock.t += 125;
    const last = cam.drives.at(-1);
    pan = Math.max(personAt, pan + (last ? last.panDegPerSec : 0) * 0.125); // an obedient camera
    cam.poses.add(clock.t, { panDeg: pan, tiltDeg: 0, zoomFrac: 0 });
    const cx = 0.5 + (personAt - pan) / 60;
    mgr.ingest('cam1', [{ x: cx - 0.05, y: 0.3, w: 0.1, h: 0.4, score: 0.9 }], clock.t - 300);
  }
  assert.equal(mgr.isTracking('cam1'), true, 'still tracking');
  assert.ok(Math.abs(pan - personAt) < 4, `arrived at ${pan.toFixed(1)} deg`);
});

test('watchdog: a SLOW drive on a frozen picture is caught too (the photo case), long before the end stop', () => {
  clock = { t: 100000 };
  const cam = fakeCamera();
  const mgr = new TrackingManager({ getCamera: () => cam, logger: new Logger({ console: false }), now: () => clock.t });
  mgr.start('cam1');
  let pan = 0;
  let firstStop = null;
  for (let i = 0; i < 100 && mgr.isTracking('cam1'); i++) {
    clock.t += 125;
    const last = cam.drives.at(-1);
    pan += (last ? last.panDegPerSec : 0) * 0.125; // an obedient camera, but the picture is a still photo
    cam.poses.add(clock.t, { panDeg: pan, tiltDeg: 0, zoomFrac: 0 });
    const wobble = (i % 2) * 0.0002; // video-compression noise measured on the looped photo
    mgr.ingest('cam1', [{ x: 0.37 + wobble, y: 0.3, w: 0.1, h: 0.4, score: 0.9 }], clock.t - 300);
    if (firstStop === null && last && last.panDegPerSec === 0 && i > 5) firstStop = clock.t;
  }
  assert.equal(mgr.isTracking('cam1'), false);
  assert.ok(Math.abs(pan) < 15, `stopped after ${Math.abs(pan).toFixed(1)} deg (was -75 deg before this rule)`);
});

test('a live picture (never bit-identical) is not mistaken for a frozen one, even with a still person', () => {
  clock = { t: 100000 };
  const cam = fakeCamera();
  const mgr = new TrackingManager({ getCamera: () => cam, logger: new Logger({ console: false }), now: () => clock.t });
  mgr.start('cam1');
  for (let i = 0; i < 80; i++) {
    clock.t += 125;
    cam.poses.add(clock.t, { panDeg: 0, tiltDeg: 0, zoomFrac: 0 });
    const jitter = ((i * 7919) % 13) / 5000; // sensor noise
    mgr.ingest('cam1', [{ x: 0.2 + jitter, y: 0.3, w: 0.1, h: 0.4, score: 0.9 }], clock.t - 300);
  }
  assert.equal(mgr.isTracking('cam1'), true);
  assert.equal(mgr.status('cam1').status, 'tracking');
});
