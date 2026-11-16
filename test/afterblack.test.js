'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore, normalizeConfig } = require('../src/main/config');
const { Controller } = require('../src/main/controller');
const { Logger } = require('../src/main/logger');
const { groupFraming, frameBrightness } = require('../src/main/afterblack/afterblack');
const { fovH, ASPECT } = require('../src/main/tracking/fov');
const { sleep } = require('./helpers');

// ---------------------------------------------------------------------------------------------
// pure maths
// ---------------------------------------------------------------------------------------------

test('frameBrightness: measures the picture, not the grey letterbox bars', () => {
  const size = 416;
  const buf = Buffer.alloc(size * size * 3, 114); // YOLOX grey padding everywhere
  const h = Math.round(size / (16 / 9));
  const y0 = Math.floor((size - h) / 2);
  for (let y = y0; y < y0 + h; y++) buf.fill(10, (y * size) * 3, (y * size + size) * 3); // a nearly black picture
  assert.ok(Math.abs(frameBrightness(buf) - 10 / 255) < 0.002, `dark picture reads ${frameBrightness(buf)}`);
  for (let y = y0; y < y0 + h; y++) buf.fill(200, (y * size) * 3, (y * size + size) * 3);
  assert.ok(Math.abs(frameBrightness(buf) - 200 / 255) < 0.002);
});

/** A person standing at world angles (az, el), as boxes seen from `pose`. */
function boxFor(pose, { az, el, w = 6, h = 14 }) {
  const fh = fovH(pose.zoomFrac);
  const fv = fh / ASPECT;
  const cx = 0.5 + (az - pose.panDeg) / fh;
  const cy = 0.5 - (el - pose.tiltDeg) / fv;
  return { x: cx - w / fh / 2, y: cy - h / fv / 2, w: w / fh, h: h / fv };
}

test('groupFraming: one person is framed centred, close but with room around them', () => {
  const pose = { panDeg: 0, tiltDeg: 0, zoomFrac: 0 };
  const person = { az: 10, el: 2, w: 6, h: 14 };
  const f = groupFraming([{ pose, people: [boxFor(pose, person)] }], { marginPct: 12, headroomPct: 0, maxZoomFrac: 1 });
  assert.ok(Math.abs(f.panDeg - 10) < 0.01, `pan ${f.panDeg}`);
  assert.ok(Math.abs(f.tiltDeg - 2) < 0.01, `tilt ${f.tiltDeg}`);
  // the person's height takes (1 - 2 x 12 %) of the new picture height
  const fv = fovH(f.zoomFrac) / ASPECT;
  assert.ok(Math.abs(14 / fv - 0.76) < 0.01, `person fills ${(14 / fv).toFixed(3)} of the height`);
  assert.equal(f.count, 1);
});

test('groupFraming: everybody fits; a wider group gives a wider shot; maxZoomFrac caps the zoom', () => {
  const pose = { panDeg: 0, tiltDeg: 0, zoomFrac: 0 };
  const two = groupFraming([{ pose, people: [boxFor(pose, { az: -12, el: 2 }), boxFor(pose, { az: 14, el: 2 })] }], { marginPct: 12, headroomPct: 0 });
  assert.ok(Math.abs(two.panDeg - 1) < 0.01, 'centred between the two');
  const fh = fovH(two.zoomFrac);
  const width = 14 + 3 - (-12 - 3);
  assert.ok(width <= fh * 0.76 + 1e-6, 'the whole group is inside the picture, margins included');
  const one = groupFraming([{ pose, people: [boxFor(pose, { az: 0, el: 2 })] }], { marginPct: 12, headroomPct: 0 });
  assert.ok(one.zoomFrac > two.zoomFrac, 'one person: closer than a group');
  const capped = groupFraming([{ pose, people: [boxFor(pose, { az: 0, el: 2, w: 0.5, h: 1 })] }], { maxZoomFrac: 0.5 });
  assert.equal(capped.zoomFrac, 0.5, 'a tiny (far) person does not send the lens to full tele');
});

test('groupFraming: headroom puts the group a little below the centre', () => {
  const pose = { panDeg: 0, tiltDeg: 0, zoomFrac: 0 };
  const f = groupFraming([{ pose, people: [boxFor(pose, { az: 0, el: 0 })] }], { headroomPct: 5 });
  assert.ok(f.tiltDeg > 0, 'the camera points above the group centre');
});

test('groupFraming: one picture with a false detection does not widen the shot (median)', () => {
  const pose = { panDeg: 0, tiltDeg: 0, zoomFrac: 0 };
  const clean = [boxFor(pose, { az: -5, el: 2 }), boxFor(pose, { az: 5, el: 2 })];
  const frames = [
    { pose, people: clean },
    { pose, people: clean },
    { pose, people: [...clean, boxFor(pose, { az: 27, el: 2 })] }, // a reflection seen as a person, once
  ];
  const f = groupFraming(frames, {});
  assert.ok(Math.abs(f.panDeg) < 0.01, `pan ${f.panDeg}`);
  assert.equal(f.count, 2);
  assert.equal(groupFraming([{ pose, people: [] }], {}), null, 'nobody: no framing');
});

test('config: smooth paths and After Black positions are validated against the cameras', () => {
  const { config, warnings } = normalizeConfig({
    cameras: [{ id: 'a', ip: '10.0.0.1' }],
    smoothPaths: { a: { pan: 99999, tilt: 0, zoom: 100 }, ghost: { pan: 1, tilt: 1, zoom: 1 } },
    afterBlack: { positions: { a: { pan: 1, tilt: 'x', zoom: 3 } }, marginPct: 90, frameEasing: 'bouncy' },
    ipad: { pathDurationMs: 7000 },
  });
  assert.equal(config.smoothPaths.a.pan, 2448);
  assert.equal(config.smoothPaths.ghost, undefined);
  assert.deepEqual(config.afterBlack.positions, {});
  assert.equal(config.afterBlack.marginPct, 40);
  assert.equal(config.afterBlack.frameEasing, 'easeInOutCubic');
  assert.equal(config.afterBlack.darkLevel, 0.1, 'defaults filled in');
  assert.equal(config.ipad.pathDurationMs, 7000);
  const text = warnings.join('\n');
  for (const needle of ['smoothPaths', 'ghost', 'afterBlack.positions.a', 'marginPct', 'bouncy']) assert.ok(text.includes(needle), `warning mentions ${needle}:\n${text}`);
});

// ---------------------------------------------------------------------------------------------
// with simulated cameras (the whole chain: full shot, black, light, detection, framing move)
// ---------------------------------------------------------------------------------------------

async function makeController(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptz-ab-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({
    polling: { intervalMs: 100 },
    smooth: { defaultDurationMs: 300 },
    cameras: [{ id: 'cam1', simulate: true }, { id: 'cam2', simulate: true }],
    afterBlack: { toFullMs: 300, settleMs: 150, frameDurationMs: 500, detectTimeoutMs: 1000 },
    ...extra,
  }));
  const store = new ConfigStore(file);
  store.load();
  const ctl = new Controller({ configStore: store, logger: new Logger({ console: false }), appInfo: { version: 'test' }, forceSimulate: true });
  await ctl.init();
  await sleep(200);
  // a quiet studio: two people standing still
  ctl.tracking.world.people = [
    { id: 'a', name: 'A', color: '#fff', skin: '#fff', az0: -8, amp: 0, period: 10, phase: 0, el: 3, heightDeg: 14, widthDeg: 6 },
    { id: 'b', name: 'B', color: '#fff', skin: '#fff', az0: 6, amp: 0, period: 10, phase: 0, el: 3, heightDeg: 14, widthDeg: 6 },
  ];
  return { ctl, store, file };
}

async function waitFor(fn, ms = 8000, what = 'condition') {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return;
    await sleep(40);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const ab = (ctl, id = 'cam1') => ctl.getState().cameras.find((c) => c.id === id).afterBlack;
const head = (ctl, id = 'cam1') => ctl.cameras.get(id).transport.camera.position;

test('After Black: needs a saved full position first', async () => {
  const { ctl } = await makeController();
  try {
    await assert.rejects(ctl.dispatch('afterBlackArm', { camera: 'cam1' }), (e) => e.status === 409 && /full/i.test(e.message));
  } finally {
    await ctl.shutdown();
  }
});

test('After Black: armed in the black -> full shot -> light back -> frames everybody -> switches off', async () => {
  const { ctl, file } = await makeController();
  try {
    // the operator frames a wide shot once and saves it as the camera's FULL position
    await ctl.dispatch('smoothTo', { camera: 'cam1', pan: 0, tilt: 0, zoom: 0, durationMs: 200, wait: true });
    await ctl.dispatch('afterBlackSaveFull', { camera: 'cam1' });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).afterBlack.positions.cam1, { pan: 0, tilt: 0, zoom: 0 });

    // later, somewhere else, tight on something
    await ctl.dispatch('smoothTo', { camera: 'cam1', pan: 900, tilt: 200, zoom: 9000, durationMs: 200, wait: true });

    ctl.dispatch('simLights', { on: false }); // BLACK
    const r = await ctl.dispatch('afterBlackArm', { camera: 'cam1' });
    assert.equal(r.on, true);
    await waitFor(() => ab(ctl).phase === 'waiting-light', 5000, 'full shot reached in the dark');
    const p = head(ctl);
    assert.ok(Math.abs(p.pan) < 20 && Math.abs(p.zoom) < 100, `went to the full position: ${JSON.stringify(p)}`);
    await sleep(400);
    assert.equal(ab(ctl).phase, 'waiting-light', 'no framing while it is dark');

    ctl.dispatch('simLights', { on: true }); // LIGHT
    await waitFor(() => !ab(ctl).on, 8000, 'After Black to finish');
    assert.equal(ab(ctl).last.result, 'framed', ab(ctl).last.text);
    assert.match(ab(ctl).last.text, /2 people/);

    // the group spans -11..+9 deg: centred at -1 deg, zoomed in from the full shot, both inside the picture
    await sleep(300);
    const end = head(ctl);
    const panDeg = end.pan / 14.4;
    assert.ok(Math.abs(panDeg - -1) < 1.5, `pan ${panDeg.toFixed(2)} deg`);
    const zoomFrac = end.zoom / 16384;
    assert.ok(zoomFrac > 0.1, `zoomed in (${zoomFrac.toFixed(2)})`);
    const fh = fovH(zoomFrac);
    assert.ok(fh >= 20, `the 20 deg wide group fits (field of view ${fh.toFixed(1)} deg)`);
    assert.ok(fh < 40, `but not left on a wide shot (field of view ${fh.toFixed(1)} deg)`);
  } finally {
    await ctl.shutdown();
  }
});

test('After Black: armed while still lit, it waits for the black, then the light', async () => {
  const { ctl } = await makeController();
  try {
    await ctl.dispatch('afterBlackSaveFull', { camera: 'cam1' });
    await ctl.dispatch('afterBlackToggle', { camera: 'cam1' });
    await waitFor(() => ab(ctl).phase === 'waiting-dark', 5000, 'waiting for the black');
    await sleep(500);
    assert.equal(ab(ctl).phase, 'waiting-dark', 'lit stage: nothing happens');
    ctl.dispatch('simLights', { on: false });
    await waitFor(() => ab(ctl).phase === 'waiting-light', 3000, 'black seen');
    ctl.dispatch('simLights', { on: true });
    await waitFor(() => !ab(ctl).on, 8000, 'framed');
    assert.equal(ab(ctl).last.result, 'framed');
  } finally {
    await ctl.shutdown();
  }
});

test('After Black: nobody on stage -> stays on the full shot and switches off; manual action cancels', async () => {
  const { ctl } = await makeController();
  try {
    await ctl.dispatch('afterBlackSaveFull', { camera: 'cam1' });
    await ctl.dispatch('afterBlackSaveFull', { camera: 'cam2' });
    ctl.tracking.world.people = [];
    ctl.dispatch('simLights', { on: false });
    await ctl.dispatch('afterBlackArm', { camera: 'cam1' });
    await ctl.dispatch('afterBlackArm', { camera: 'cam2' });
    await waitFor(() => ab(ctl).phase === 'waiting-light', 5000, 'armed');
    await ctl.dispatch('stop', { camera: 'cam2' }); // the operator takes over cam2
    assert.equal(ab(ctl, 'cam2').on, false, 'a manual action ends After Black');
    ctl.dispatch('simLights', { on: true });
    await waitFor(() => !ab(ctl).on, 5000, 'gave up');
    assert.equal(ab(ctl).last.result, 'nobody');
    // toggling twice = off again
    await ctl.dispatch('afterBlackToggle', { camera: 'cam1' });
    assert.equal(ab(ctl).on, true);
    await ctl.dispatch('afterBlackToggle', { camera: 'cam1' });
    assert.equal(ab(ctl).on, false);
  } finally {
    await ctl.shutdown();
  }
});

test('simLights is refused outside test mode', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptz-ab-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ cameras: [{ id: 'cam1', simulate: true }] }));
  const store = new ConfigStore(file);
  store.load();
  const ctl = new Controller({ configStore: store, logger: new Logger({ console: false }), appInfo: { version: 'test' } });
  await ctl.init();
  try {
    await assert.rejects(ctl.dispatch('simLights', { on: false }), (e) => e.status === 409);
  } finally {
    await ctl.shutdown();
  }
});

// ---------------------------------------------------------------------------------------------
// iPad smooth path
// ---------------------------------------------------------------------------------------------

test('smooth path: 1st press saves the END, next presses travel there from wherever the camera is', async () => {
  const { ctl, file } = await makeController({ ipad: { pathDurationMs: 600 } });
  try {
    await ctl.dispatch('smoothTo', { camera: 'cam1', pan: 700, tilt: 150, zoom: 5000, durationMs: 200, wait: true });
    const first = await ctl.dispatch('pathPress', { camera: 'cam1' });
    assert.equal(first.stage, 'saved');
    assert.ok(Math.abs(first.end.pan - 700) < 15, JSON.stringify(first.end));
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).smoothPaths.cam1, first.end);

    // back to the start, then the button = the move
    await ctl.dispatch('smoothTo', { camera: 'cam1', pan: -500, tilt: 0, zoom: 0, durationMs: 200, wait: true });
    const go = await ctl.dispatch('pathPress', { camera: 'cam1', wait: true });
    assert.equal(go.stage, 'moving');
    assert.equal(go.requestedMs, 600, 'uses the iPad duration (the engine may lengthen a move the head cannot do that fast)');
    assert.equal(go.finished.status, 'completed');
    const p = head(ctl);
    assert.ok(Math.abs(p.pan - first.end.pan) < 15 && Math.abs(p.zoom - first.end.zoom) < 80, `arrived at the end: ${JSON.stringify(p)}`);

    // pressing again from there works again (the end stays saved)
    await ctl.dispatch('smoothTo', { camera: 'cam1', pan: 0, tilt: 0, zoom: 0, durationMs: 200, wait: true });
    assert.equal((await ctl.dispatch('pathPress', { camera: 'cam1', duration: 0.3, wait: true })).requestedMs, 300, 'a duration given with the press wins');

    // hold = save a new end; clear = start over
    const resaved = await ctl.dispatch('pathSave', { camera: 'cam1' });
    assert.ok(Math.abs(resaved.end.pan - first.end.pan) < 15);
    await ctl.dispatch('pathClear', { camera: 'cam1' });
    assert.equal(ctl.getState().cameras[0].pathEnd, null);
    assert.equal((await ctl.dispatch('pathPress', { camera: 'cam1' })).stage, 'saved');

    // timing is saved
    const t = await ctl.dispatch('setPathTiming', { duration: 8, easing: 'easeInOutSine' });
    assert.deepEqual(t, { pathDurationMs: 8000, pathEasing: 'easeInOutSine' });
    assert.deepEqual(ctl.getState().ipad, { pathDurationMs: 8000, pathEasing: 'easeInOutSine' });
    await assert.rejects(ctl.dispatch('setPathTiming', { easing: 'bouncy' }), /easing/);
  } finally {
    await ctl.shutdown();
  }
});
