'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PersonTracker, TargetSelector } = require('../src/main/tracking/tracker');
const { FollowController } = require('../src/main/tracking/follow');
const { PoseHistory } = require('../src/main/tracking/pose');
const { velocityToDrive } = require('../src/main/tracking/drive');
const { fovH, zoomFraction } = require('../src/main/tracking/fov');
const { createSpeedModel } = require('../src/main/motion/speed-model');
const { SimWorld } = require('../src/main/sim/world');
const { simulateFollow } = require('./tracking-harness');

const box = (cx, cy, w = 0.12, h = 0.4, score = 0.9) => ({ x: cx - w / 2, y: cy - h / 2, w, h, score });

// ---------------------------------------------------------------------------------------------
// tracker
// ---------------------------------------------------------------------------------------------

test('tracker: a person keeps the same id while moving; a new person needs two sightings', () => {
  const tr = new PersonTracker();
  assert.equal(tr.update([box(0.3, 0.5)], 0).length, 0, 'seen once: not confirmed (a one-frame false alarm never steers the camera)');
  let people = tr.update([box(0.32, 0.5)], 125);
  assert.equal(people.length, 1);
  const id = people[0].id;
  for (let i = 2; i < 30; i++) people = tr.update([box(0.3 + 0.02 * i, 0.5)], i * 125);
  assert.equal(people.length, 1);
  assert.equal(people[0].id, id, 'same person, same id, over 29 frames of walking');
  assert.ok(people[0].vx > 0.1, `velocity learned: ${people[0].vx}`);
});

test('tracker: two people crossing paths keep their own ids', () => {
  const tr = new PersonTracker();
  let ids = null;
  for (let i = 0; i < 40; i++) {
    const a = 0.2 + i * 0.015; // moves right
    const b = 0.8 - i * 0.015; // moves left
    const people = tr.update([box(a, 0.5), box(b, 0.5, 0.12, 0.38)], i * 125);
    if (i === 3) ids = people.map((p) => ({ id: p.id, cx: p.cx }));
  }
  const final = tr.confirmed();
  const left = ids.find((p) => p.cx < 0.5);
  const right = ids.find((p) => p.cx > 0.5);
  // after crossing, the person who started on the left is on the right (and vice versa) with the SAME id
  assert.ok(final.find((p) => p.id === left.id).cx > 0.5);
  assert.ok(final.find((p) => p.id === right.id).cx < 0.5);
});

test('tracker: a hidden person survives a short gap (but is flagged stale) and is dropped after 1.5 s', () => {
  const tr = new PersonTracker();
  tr.update([box(0.5, 0.5)], 0);
  tr.update([box(0.5, 0.5)], 125);
  assert.equal(tr.update([], 1000).length, 1, 'still remembered after ~0.9 s');
  const sel = new TargetSelector();
  const { target, visible } = sel.choose(tr.confirmed(), 1000);
  assert.ok(target);
  assert.equal(visible, false, 'not seen in this frame: its box must not be used as a measurement');
  assert.equal(tr.update([], 1800).length, 0, 'gone after 1.5 s');
});

test('selector: auto picks the most prominent person and sticks with them', () => {
  const tr = new PersonTracker();
  const sel = new TargetSelector();
  let tracks;
  for (let i = 0; i < 3; i++) tracks = tr.update([box(0.5, 0.5, 0.14, 0.5), box(0.85, 0.5, 0.1, 0.3)], i * 125);
  const first = sel.choose(tracks, 250);
  assert.equal(first.target.cx > 0.4 && first.target.cx < 0.6, true, 'the large central person');
  // the small person becomes (briefly) larger: no flip-flopping
  for (let i = 3; i < 6; i++) tracks = tr.update([box(0.5, 0.5, 0.09, 0.3), box(0.85, 0.5, 0.14, 0.55)], i * 125);
  assert.equal(sel.choose(tracks, 750).target.id, first.target.id);
});

test('selector: a locked person is followed even when others are more prominent; lock survives a short hiding with a new id', () => {
  const tr = new PersonTracker();
  const sel = new TargetSelector();
  let tracks;
  for (let i = 0; i < 3; i++) tracks = tr.update([box(0.5, 0.5, 0.14, 0.5), box(0.8, 0.5, 0.1, 0.3)], i * 125);
  const small = tracks.find((t) => t.cx > 0.7);
  sel.lock(small.id);
  assert.equal(sel.choose(tracks, 250).target.id, small.id);
  // the locked person disappears; 2 s later someone shows up right where they were
  tracks = tr.update([box(0.5, 0.5, 0.14, 0.5)], 500);
  assert.equal(sel.choose(tracks, 500).searching, true);
  tr.update([box(0.5, 0.5, 0.14, 0.5)], 1700);
  tr.update([box(0.5, 0.5, 0.14, 0.5)], 1800);
  tracks = tr.update([box(0.5, 0.5, 0.14, 0.5), box(0.79, 0.5, 0.1, 0.3)], 2200);
  tracks = tr.update([box(0.5, 0.5, 0.14, 0.5), box(0.79, 0.5, 0.1, 0.3)], 2300);
  const r = sel.choose(tracks, 2300);
  assert.equal(r.locked, true);
  assert.ok(r.target.cx > 0.7, 'the newcomer at the old spot inherited the lock');
});

test('selector: a lock that cannot be re-acquired is given up (back to auto) and reported', () => {
  const tr = new PersonTracker();
  const sel = new TargetSelector();
  let tracks;
  for (let i = 0; i < 3; i++) tracks = tr.update([box(0.2, 0.5), box(0.8, 0.5)], i * 125);
  sel.lock(tracks.find((t) => t.cx > 0.5).id);
  let r;
  // the locked person is gone; frames keep coming (choose() is called on every frame, as in the app)
  // last sighting at 250 ms; remembered 1.5 s by the tracker, then 3 s to re-acquire: given up at ~4.8 s
  for (let t = 400; t <= 5400; t += 200) {
    tracks = tr.update([box(0.2, 0.5)], t);
    r = sel.choose(tracks, t);
  }
  assert.equal(r.locked, false);
  assert.equal(sel.lockLost, true);
  assert.ok(r.target, 'continues with the person who is there');
});

// ---------------------------------------------------------------------------------------------
// follow controller (pure)
// ---------------------------------------------------------------------------------------------

const pose = (panDeg = 0, tiltDeg = 0, zoomFrac = 0) => ({ panDeg, tiltDeg, zoomFrac });
const track = (cx, cy, w = 0.12, h = 0.4) => ({ cx, cy, w, h });

test('follow: right of centre -> pan right; above centre -> tilt up; centred (in the dead zone) -> no movement', () => {
  const f = new FollowController();
  const right = f.update({ target: track(0.8, 0.45), poseFrame: pose(), poseNow: pose(), tFrame: 0, tNow: 100 });
  assert.ok(right.panDegPerSec > 5, `pan ${right.panDegPerSec}`);
  f.reset();
  const up = f.update({ target: track(0.5, 0.1), poseFrame: pose(), poseNow: pose(), tFrame: 0, tNow: 100 });
  assert.ok(up.tiltDegPerSec > 1, `tilt ${up.tiltDegPerSec}`);
  f.reset();
  const still = f.update({ target: track(0.51, 0.5 - 0.4 * 0.3 + 0.42 - 0.5 + 0.4 * 0.3), poseFrame: pose(), poseNow: pose(), tFrame: 0, tNow: 100 });
  assert.equal(still.panDegPerSec, 0);
});

test('follow: LATENCY COMPENSATION – once the camera has already turned towards the person, the command is ~0', () => {
  const f = new FollowController();
  // the person was 12 deg to the right when the frame was taken; since then the camera has panned those 12 deg
  const fh = fovH(0);
  const offset = 0.2; // 20 % of the picture
  const degrees = offset * fh;
  const stale = new FollowController().update({ target: track(0.5 + offset, 0.45), poseFrame: pose(0), poseNow: pose(0), tFrame: 0, tNow: 400 });
  const caughtUp = f.update({ target: track(0.5 + offset, 0.45), poseFrame: pose(0), poseNow: pose(degrees), tFrame: 0, tNow: 400 });
  assert.ok(stale.panDegPerSec > 10, `without having moved: ${stale.panDegPerSec}`);
  assert.ok(Math.abs(caughtUp.panDegPerSec) < 1.5, `already there: ${caughtUp.panDegPerSec} (steering on the old picture would overshoot)`);
});

test('follow: speed is capped, and never more than ~1 field of view per second when zoomed in', () => {
  const f = new FollowController();
  const wide = f.update({ target: track(0.99, 0.5), poseFrame: pose(), poseNow: pose(), tFrame: 0, tNow: 0 });
  assert.ok(wide.panDegPerSec <= 30);
  const tele = new FollowController().update({ target: track(0.99, 0.5), poseFrame: pose(0, 0, 1), poseNow: pose(0, 0, 1), tFrame: 0, tNow: 0 });
  assert.ok(tele.panDegPerSec <= 1.2 * fovH(1) + 1e-9, `${tele.panDegPerSec}`);
});

test('follow: a stale person is coasted briefly, zoom goes out when they stay gone, then everything stops', () => {
  const f = new FollowController();
  let t = 0;
  for (let i = 0; i < 10; i++, t += 125) f.update({ target: track(0.6 + 0.01 * i, 0.5), poseFrame: pose(i), poseNow: pose(i), tFrame: t, tNow: t + 300 });
  const coast = f.idle(t + 300 + 200, pose(0, 0, 0.7));
  assert.equal(coast.status, 'searching');
  assert.ok(coast.panDegPerSec !== 0, 'keeps moving a moment');
  const zoomOut = f.idle(t + 300 + 900, pose(0, 0, 0.7));
  assert.equal(zoomOut.zoomDir, -1, 'zooms out to find them');
  assert.equal(zoomOut.panDegPerSec, 0);
  const lost = f.idle(t + 300 + 3000, pose(0, 0, 0.7));
  assert.equal(lost.status, 'lost');
  assert.equal(f.idle(t + 5000, pose(0, 0, 0.0)).zoomDir, 0, 'already wide: nothing to zoom out');
});

test('follow: framing presets keep the size; "keep" never touches the zoom', () => {
  const f = new FollowController({ framing: 'close' });
  const r = f.update({ target: track(0.5, 0.5, 0.1, 0.3), poseFrame: pose(), poseNow: pose(), tFrame: 0, tNow: 0 });
  assert.equal(r.zoomDir, 1, 'person too small for a close-up: zoom in');
  assert.ok(r.zoomLevel >= 1 && r.zoomLevel <= 3, 'slowly');
  const g = new FollowController({ framing: 'keep' }).update({ target: track(0.5, 0.5, 0.1, 0.3), poseFrame: pose(), poseNow: pose(), tFrame: 0, tNow: 0 });
  assert.equal(g.zoomDir, 0);
  // far from the centre: do not zoom in on someone who is about to leave the picture
  const h = new FollowController({ framing: 'close' }).update({ target: track(0.9, 0.5, 0.1, 0.3), poseFrame: pose(), poseNow: pose(), tFrame: 0, tNow: 0 });
  assert.equal(h.zoomDir, 0);
});

// ---------------------------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------------------------

test('PoseHistory: interpolates between readings, extrapolates the newest a little', () => {
  const h = new PoseHistory();
  h.add(0, pose(0, 0, 0));
  h.add(100, pose(10, 4, 0.1));
  assert.deepEqual([h.at(50).panDeg, h.at(50).tiltDeg], [5, 2]);
  assert.equal(h.at(150).panDeg, 15, 'extrapolated with the latest speed');
  assert.equal(h.at(10000).panDeg, 10 + 10 * 4, 'extrapolation is bounded to 400 ms');
  assert.equal(h.at(-50).panDeg, 0);
  assert.equal(new PoseHistory().at(0), null);
});

test('velocityToDrive: direction and nearest speed index; tiny speeds mean "stop"', () => {
  const models = {
    pan: createSpeedModel({ maxIndex: 24, maxUnitsPerSec: 864, exponent: 1.5 }),
    tilt: createSpeedModel({ maxIndex: 20, maxUnitsPerSec: 432, exponent: 1.5 }),
  };
  const upd = { pan: 14.4, tilt: 14.4 };
  const d = velocityToDrive({ panDegPerSec: -20, tiltDegPerSec: 0.001, zoomDir: 1, zoomLevel: 2 }, models, upd);
  assert.equal(d.panDir, -1);
  assert.ok(Math.abs(models.pan.unitsPerSec(d.panSpeed) - 20 * 14.4) / (20 * 14.4) < 0.15, 'within 15 % of the wanted speed');
  assert.equal(d.tiltDir, 0, 'negligible speed: that axis stops');
  assert.deepEqual([d.zoomDir, d.zoomSpeed], [1, 2]);
  assert.equal(velocityToDrive({ panDegPerSec: 5, tiltDegPerSec: 0, zoomDir: 0, zoomLevel: 5 }, models, upd).zoomSpeed, 0);
});

test('fov: 60 deg wide, ~3 deg at full tele, and zoomFraction clamps', () => {
  assert.ok(Math.abs(fovH(0) - 60) < 1e-9);
  assert.ok(Math.abs(fovH(1) - 3.2) < 1e-9);
  assert.ok(fovH(0.5) > 12 && fovH(0.5) < 16);
  assert.equal(zoomFraction(8192, [0, 16384]), 0.5);
  assert.equal(zoomFraction(99999, [0, 16384]), 1);
});

test('SimWorld: detections move opposite to the camera and shrink with zoom', () => {
  const w = new SimWorld([{ id: 'p', name: 'P', az0: 10, amp: 0, period: 10, phase: 0, el: 3, heightDeg: 14, widthDeg: 6 }]);
  const a = w.detect(pose(0, 0, 0), 0)[0];
  const b = w.detect(pose(5, 0, 0), 0)[0];
  assert.ok(b.x < a.x, 'camera turned right: the person moves left in the picture');
  const c = w.detect(pose(10, 3, 0.4), 0)[0];
  assert.ok(Math.abs(c.x + c.w / 2 - 0.5) < 0.01 && Math.abs(c.y + c.h / 2 - 0.5) < 0.01, 'pointing at the person: centred');
  assert.ok(c.h > a.h, 'zoomed in: bigger');
  assert.equal(w.detect(pose(90, 0, 0), 0).length, 0, 'out of view: not detected');
});

// ---------------------------------------------------------------------------------------------
// the whole loop in virtual time: walking person, delayed video, physical head
// ---------------------------------------------------------------------------------------------

const walker = (o = {}) => ({ id: 'p', az0: 0, amp: 22, period: 16, phase: 0, el: 3, heightDeg: 14, widthDeg: 6, ...o });

test('closed loop: a person walking 8.6 deg/s with 400 ms of delay stays near the middle and never leaves the picture', () => {
  const r = simulateFollow({ people: [walker()] });
  assert.ok(r.p95x < 0.14, `95 % of the time within ${(r.p95x * 100).toFixed(1)} % of the centre`);
  assert.ok(r.maxX < 0.25, `worst ${(r.maxX * 100).toFixed(1)} %`);
  assert.equal(r.inFrame, 1);
  assert.ok(r.cmdReversals <= 7, `${r.cmdReversals} direction changes for a person who turns 5 times (no hunting)`);
});

test('closed loop: noisy, unreliable detections (3 % jitter, 30 % missed)', () => {
  const r = simulateFollow({ people: [walker()], noise: 0.03, dropout: 0.3 });
  assert.ok(r.p95x < 0.2, `${(r.p95x * 100).toFixed(1)} %`);
  assert.ok(r.inFrame >= 0.99);
  assert.ok(r.cmdReversals <= 9);
});

test('closed loop: a slow head with a different speed curve than the controller assumes', () => {
  const r = simulateFollow({ people: [walker()], headCfg: { panMaxUnitsPerSec: 520, speedExponent: 2.1, panAccel: 900 } });
  assert.ok(r.p95x < 0.25, `${(r.p95x * 100).toFixed(1)} %`);
  assert.ok(r.inFrame >= 0.99);
});

test('closed loop: 1 second of video delay, or detection at only 3 Hz', () => {
  for (const opts of [{ latencyMs: 1000 }, { detectHz: 3 }]) {
    const r = simulateFollow({ people: [walker()], ...opts });
    assert.ok(r.p95x < 0.25, `${JSON.stringify(opts)}: ${(r.p95x * 100).toFixed(1)} %`);
    assert.ok(r.inFrame >= 0.99);
  }
});

test('closed loop: the person is hidden for 1.2 s and found again, without a jump', () => {
  const r = simulateFollow({ people: [walker()], durationS: 40, blackout: [20, 21.2] });
  assert.ok(r.p95x < 0.14);
  assert.equal(r.inFrame, 1);
});

test('closed loop: a person at the edge of the picture is brought to the middle without oscillating', () => {
  for (const az0 of [25, 29, -28]) {
    const r = simulateFollow({ people: [walker({ az0, amp: 0 })], settleFrom: 6 });
    assert.ok(r.p95x < 0.07, `az ${az0}: ${(r.p95x * 100).toFixed(1)} %`);
    assert.ok(r.cmdReversals <= 3, `az ${az0}: ${r.cmdReversals} direction changes`);
    assert.equal(r.inFrame, 1);
  }
});

test('closed loop: framing "medium" and "close" reach their size, once, without hunting', () => {
  for (const [framing, want] of [['medium', 0.55], ['close', 0.8]]) {
    const r = simulateFollow({ people: [walker({ az0: 8, amp: 0 })], durationS: 30, follow: { framing } });
    assert.ok(Math.abs(r.finalH - want) / want < 0.12, `${framing}: ${r.finalH.toFixed(2)} (wanted ${want})`);
    assert.ok(r.zoomReversals <= 1, `${framing}: ${r.zoomReversals} zoom reversals`);
    assert.ok(r.hMax - r.hMin < 0.02, 'settled');
  }
  const walking = simulateFollow({ people: [walker()], durationS: 50, follow: { framing: 'medium' } });
  assert.equal(walking.inFrame, 1, 'a walking person in a medium shot is still kept in the picture');
});

test('closed loop: with several people the host is followed, and a locked guest is followed instead', () => {
  const crowd = [walker({ id: 'host', az0: 0, amp: 14, period: 14 }), walker({ id: 'guest', az0: 18, amp: 0 }), walker({ id: 'guest2', az0: -22, amp: 0 })];
  const auto = simulateFollow({ people: crowd, durationS: 40 });
  assert.ok(auto.p95x < 0.14 && auto.inFrame === 1, 'auto follows the prominent, central host');
  const locked = simulateFollow({ people: crowd, durationS: 40, lock: 'guest' });
  assert.ok(Math.abs(locked.finalPanDeg - 18) < 4, `camera ended at ${locked.finalPanDeg.toFixed(1)} deg, guest is at 18`);
});

test('closed loop: zoomed far in on a walking person, the camera zooms out to find them and recovers', () => {
  const r = simulateFollow({ startZoomFrac: 0.8, people: [walker({ amp: 10, period: 12 })], durationS: 40 });
  assert.ok(r.inFrame > 0.7, `in the picture ${(r.inFrame * 100).toFixed(0)} % of the time`);
  assert.ok(r.p50x < 0.15, `median ${(r.p50x * 100).toFixed(1)} %`);
});

test('PoseHistory: readings arriving almost together are one reading (no wild extrapolation)', () => {
  const h = new PoseHistory();
  h.add(0, pose(0, 0, 0));
  h.add(100, pose(10, 0, 0));
  // the zoom reply of the same poll arrives 2 ms later with a slightly different pan (camera is moving)
  h.add(102, pose(10.3, 0, 0.05));
  assert.equal(h.samples.length, 2, 'merged into the previous sample');
  const later = h.at(300);
  assert.ok(Math.abs(later.panDeg - 30.3) < 1.5, `extrapolated pan ${later.panDeg} (about 20 deg beyond the last reading, not thousands)`);
});
