'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore, normalizeConfig } = require('../src/main/config');
const { Controller } = require('../src/main/controller');
const { Logger } = require('../src/main/logger');
const { sleep } = require('./helpers');

function tmpConfig(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptz-cfg-'));
  const file = path.join(dir, 'config.json');
  if (content !== undefined) fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  return file;
}

async function makeController(rawConfig) {
  const file = tmpConfig(rawConfig);
  const store = new ConfigStore(file);
  store.load();
  const ctl = new Controller({ configStore: store, logger: new Logger({ console: false }), appInfo: { version: 'test' }, forceSimulate: true });
  await ctl.init();
  await sleep(150);
  return { ctl, store, file };
}

const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));

// ---------------------------------------------------------------------------------------------
// config.json
// ---------------------------------------------------------------------------------------------

test('the shipped config.json is valid: 3 cameras, the 3 example scenes, no warnings', () => {
  const { config, warnings } = normalizeConfig(shipped);
  assert.deepEqual(warnings, []);
  assert.deepEqual(config.cameras.map((c) => c.id), ['cam1', 'cam2', 'cam3']);
  assert.deepEqual(config.scenes.map((s) => s.name), ['Full View', 'Wide Shot', 'Host Focus']);
  for (const s of config.scenes) assert.deepEqual(Object.keys(s.cameras), ['cam1', 'cam2', 'cam3']);
});

test('config problems become warnings, never crashes', () => {
  const { config, warnings } = normalizeConfig({
    server: { port: 'abc' },
    smooth: { tickHz: 500, defaultEasing: 'bouncy' },
    cameras: [{ id: 'a', ip: '10.0.0.1', protocol: 'smoke-signals' }, { id: 'a', ip: '10.0.0.2' }, { name: 'no ip' }, 'garbage'],
    scenes: [{ name: 'X', cameras: { a: { pan: 99999 }, ghost: { pan: 1 } } }],
  });
  assert.equal(config.server.port, 9000);
  assert.equal(config.smooth.tickHz, 60);
  assert.equal(config.smooth.defaultEasing, 'easeInOutCubic');
  assert.deepEqual(config.cameras.map((c) => c.id), ['a', 'a-2', 'cam3']);
  assert.equal(config.cameras[0].protocol, 'visca-udp');
  assert.equal(config.cameras[2].enabled, false, 'camera without IP is disabled');
  assert.equal(config.scenes[0].cameras.a.pan, 2448, 'clamped to the pan limit');
  assert.equal(config.scenes[0].cameras.ghost, undefined);
  const text = warnings.join('\n');
  for (const needle of ['server.port', 'tickHz', 'bouncy', 'smoke-signals', 'no "ip"', 'not an object', 'ghost', '99999']) {
    assert.ok(text.includes(needle), `warning mentions ${needle}:\n${text}`);
  }
});

test('per-camera motion settings override the global ones', () => {
  const { config } = normalizeConfig({
    motion: { panMaxDegPerSec: 50 },
    cameras: [{ id: 'a', ip: '1.1.1.1', motion: { tiltMaxDegPerSec: 12 } }, { id: 'b', ip: '1.1.1.2' }],
  });
  assert.equal(config.cameras[0].motion.panMaxDegPerSec, 50);
  assert.equal(config.cameras[0].motion.tiltMaxDegPerSec, 12);
  assert.equal(config.cameras[1].motion.tiltMaxDegPerSec, 30);
});

test('ConfigStore: invalid JSON is reported and the app runs on defaults', () => {
  const store = new ConfigStore(tmpConfig('{ "cameras": [ oops'));
  const cfg = store.load();
  assert.match(store.loadError, /not valid JSON/);
  assert.equal(store.warnings[0], store.loadError);
  assert.deepEqual(cfg.cameras, []);
});

test('ConfigStore: first run copies the default file; updates keep the file compact', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ptz-cfg-')), 'sub', 'config.json');
  const store = new ConfigStore(file, path.join(__dirname, '..', 'config.json'));
  store.load();
  assert.equal(store.config.cameras.length, 3);
  store.update((raw) => {
    raw.scenes[0].name = 'Renamed';
  });
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(onDisk.scenes[0].name, 'Renamed');
  assert.equal(onDisk.motion, undefined, 'defaults are not written out');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['config.json'], 'no temp files left behind');
});

// ---------------------------------------------------------------------------------------------
// Controller actions
// ---------------------------------------------------------------------------------------------

test('recallScene moves EVERY camera of the scene with one call, and they finish together', async () => {
  const { ctl } = await makeController(shipped);
  try {
    const r = await ctl.dispatch('recallScene', { id: 'wide', durationMs: 1500, wait: true });
    assert.equal(r.scene, 'wide');
    assert.deepEqual(r.cameras.map((c) => [c.camera, c.mode]), [['cam1', 'smooth'], ['cam2', 'smooth'], ['cam3', 'smooth']]);
    assert.equal(r.finished.status, 'completed');
    await sleep(100);
    const state = ctl.getState();
    for (const cam of state.cameras) assert.deepEqual(cam.position, shipped.scenes[1].cameras[cam.id], cam.id);
    assert.equal(state.activeSceneId, 'wide');
  } finally {
    await ctl.shutdown();
  }
});

test('scenes and cameras can be referenced by id, 1-based number or name', async () => {
  const { ctl } = await makeController(shipped);
  try {
    assert.equal(ctl.resolveScene('host').id, 'host');
    assert.equal(ctl.resolveScene('3').id, 'host');
    assert.equal(ctl.resolveScene('host focus').id, 'host');
    assert.equal(ctl.resolveCamera('2').id, 'cam2');
    assert.equal(ctl.resolveCamera('Cam 3').id, 'cam3');
    await assert.rejects(ctl.dispatch('recallScene', { id: 'nope' }), (e) => e.status === 404 && /unknown scene/.test(e.message));
    await assert.rejects(ctl.dispatch('jog', { camera: 'cam9' }), (e) => e.status === 404);
    await assert.rejects(ctl.dispatch('doesNotExist'), (e) => e.status === 404);
  } finally {
    await ctl.shutdown();
  }
});

test('timing priority: explicit param > scene timing > global transition', async () => {
  const { ctl } = await makeController(shipped);
  try {
    const wide = ctl.resolveScene('wide'); // has durationMs 5000
    const host = ctl.resolveScene('host'); // has easing easeInOutSine
    ctl.dispatch('setTransition', { durationMs: 2500, easing: 'linear' });
    assert.deepEqual(ctl._timing({}, wide), { durationMs: 5000, easing: 'linear' });
    assert.deepEqual(ctl._timing({}, host), { durationMs: 2500, easing: 'easeInOutSine' });
    assert.deepEqual(ctl._timing({ duration: '1.5' }, wide), { durationMs: 1500, easing: 'linear' });
    ctl.dispatch('setTransition', { useSceneTiming: false });
    assert.deepEqual(ctl._timing({}, wide), { durationMs: 2500, easing: 'linear' });
    assert.throws(() => ctl._timing({ easing: 'nope' }), /unknown easing/);
  } finally {
    await ctl.shutdown();
  }
});

test('smoothTo moves several cameras to explicit points in one synchronized run', async () => {
  const { ctl } = await makeController(shipped);
  try {
    const r = await ctl.dispatch('smoothTo', {
      moves: [{ camera: 'cam1', pan: 120, tilt: 40, zoom: 900 }, { camera: '2', pan: -80 }],
      durationMs: 1000,
      wait: true,
    });
    assert.equal(r.finished.status, 'completed');
    await sleep(100);
    const [c1, c2] = ctl.getState().cameras;
    assert.deepEqual(c1.position, { pan: 120, tilt: 40, zoom: 900 });
    assert.equal(c2.position.pan, -80);
    await assert.rejects(ctl.dispatch('smoothTo', { camera: 'cam1' }), /no pan\/tilt\/zoom/);
  } finally {
    await ctl.shutdown();
  }
});

test('saveScene captures live positions and writes them to config.json', async () => {
  const { ctl, file } = await makeController(shipped);
  try {
    await ctl.dispatch('smoothTo', { camera: 'cam1', pan: 333, tilt: 44, zoom: 1111, durationMs: 0 });
    await sleep(1200);
    const r = await ctl.dispatch('saveScene', { id: 'full', cameras: ['cam1'] });
    assert.deepEqual(r.saved.cam1, { pan: 333, tilt: 44, zoom: 1111 });
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(disk.scenes[0].cameras.cam1, { pan: 333, tilt: 44, zoom: 1111 });
    assert.deepEqual(disk.scenes[0].cameras.cam2, shipped.scenes[0].cameras.cam2, 'other cameras untouched');
  } finally {
    await ctl.shutdown();
  }
});

test('create / rename / reorder / delete scenes', async () => {
  const { ctl } = await makeController(shipped);
  try {
    const created = await ctl.dispatch('createScene', { name: 'Guest Focus', color: '#f472b6' });
    assert.equal(created.scene, 'guest-focus');
    assert.deepEqual(Object.keys(ctl.resolveScene('guest-focus').cameras), ['cam1', 'cam2', 'cam3']);
    ctl.dispatch('updateScene', { id: 'guest-focus', name: 'Guest', durationMs: 2000, easing: 'smootherstep' });
    assert.equal(ctl.resolveScene('guest-focus').name, 'Guest');
    assert.equal(ctl.resolveScene('guest-focus').durationMs, 2000);
    ctl.dispatch('moveScene', { id: 'guest-focus', delta: -1 });
    assert.deepEqual(ctl.config.scenes.map((s) => s.id), ['full', 'wide', 'guest-focus', 'host']);
    ctl.dispatch('deleteScene', { id: 'guest-focus' });
    assert.deepEqual(ctl.config.scenes.map((s) => s.id), ['full', 'wide', 'host']);
  } finally {
    await ctl.shutdown();
  }
});

test('jog has a dead-man timeout: the camera stops by itself', async () => {
  const { ctl } = await makeController(shipped);
  try {
    ctl.dispatch('jog', { camera: 'cam1', pan: 1, speed: 0.5, ttlMs: 300 });
    const head = ctl.cameras.get('cam1').transport.camera;
    await sleep(250);
    assert.ok(head.pan.vel > 0, 'moving');
    await sleep(900);
    const a = head.pan.pos;
    await sleep(300);
    assert.equal(head.pan.pos, a, 'stopped after the dead-man timeout');
  } finally {
    await ctl.shutdown();
  }
});

test('updateCameras rewires the camera list live', async () => {
  const { ctl } = await makeController(shipped);
  try {
    ctl.dispatch('updateCameras', {
      cameras: [
        { id: 'cam1', name: 'Left', ip: '10.0.0.1', protocol: 'visca-tcp', port: 5678 },
        { id: 'cam2', name: 'Right', ip: '10.0.0.2', protocol: 'visca-udp' },
      ],
    });
    await sleep(100);
    const cams = ctl.getState().cameras;
    assert.deepEqual(cams.map((c) => [c.id, c.name, c.protocol]), [['cam1', 'Left', 'visca-tcp'], ['cam2', 'Right', 'visca-udp']]);
    assert.ok(ctl.store.warnings.some((w) => w.includes('cam3')), 'scenes referencing the removed camera are flagged');
  } finally {
    await ctl.shutdown();
  }
});

test('settings tokens are never exposed in state; masked values are not written back', async () => {
  const cfg = JSON.parse(JSON.stringify(shipped));
  cfg.server.token = 'sekret';
  const { ctl, file } = await makeController(cfg);
  try {
    assert.equal(ctl.getState().settings.server.token, '••••••');
    ctl.dispatch('updateSettings', { server: { token: '••••••', port: 9100 } });
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(disk.server.token, 'sekret');
    assert.equal(disk.server.port, 9100);
  } finally {
    await ctl.shutdown();
  }
});

test('--simulate is a runtime override only: settings still show (and save) the configured values', async () => {
  const { ctl, file } = await makeController(shipped); // makeController uses forceSimulate: true
  try {
    const st = ctl.getState();
    assert.ok(st.cameras.every((c) => c.simulate), 'running simulated');
    assert.ok(st.cameraSettings.every((c) => c.simulate === false), 'but config.json says real cameras');
    ctl.dispatch('updateCameras', { cameras: st.cameraSettings });
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(disk.cameras.every((c) => c.simulate === false), 'saving settings did not persist the override');
  } finally {
    await ctl.shutdown();
  }
});

test('test mode toggle: simulates every camera, is saved in config.json, and can be switched off', async () => {
  const file = tmpConfig(shipped);
  const store = new ConfigStore(file);
  store.load();
  const ctl = new Controller({ configStore: store, logger: new Logger({ console: false }), appInfo: {} }); // no --simulate
  await ctl.init();
  try {
    assert.equal(ctl.getState().testMode.on, false);
    assert.ok(ctl.getState().cameras.every((c) => !c.simulate), 'real cameras by default');

    assert.deepEqual(ctl.dispatch && (await ctl.dispatch('setTestMode', { on: true })), { on: true });
    await sleep(150);
    const st = ctl.getState();
    assert.ok(st.cameras.every((c) => c.simulate && c.online), 'all simulated and answering');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).testMode, true, 'remembered across restarts');

    // scenes really move the simulated cameras
    const r = await ctl.dispatch('recallScene', { id: 'full', durationMs: 800, wait: true });
    assert.equal(r.finished.status, 'completed');

    await ctl.dispatch('setTestMode', { on: false });
    await sleep(50);
    assert.ok(ctl.getState().cameras.every((c) => !c.simulate), 'back to real cameras');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).testMode, undefined);
  } finally {
    await ctl.shutdown();
  }
});

test('test mode started with --simulate cannot be switched off from the UI', async () => {
  const { ctl } = await makeController(shipped);
  try {
    assert.equal(ctl.getState().testMode.lockedByLaunchFlag, true);
    await assert.rejects(ctl.dispatch('setTestMode', { on: false }), /--simulate/);
  } finally {
    await ctl.shutdown();
  }
});

test('analog joystick: deflection sets per-axis speed; repeats are not re-sent', async () => {
  const { ctl } = await makeController(shipped);
  try {
    const cam = ctl.cameras.get('cam1');
    const sent = [];
    const orig = cam.send.bind(cam);
    cam.send = (m, tag) => (tag.startsWith('jog') && sent.push(Buffer.from(m)), orig(m, tag));
    ctl.dispatch('jog', { camera: 'cam1', pan: 1, tilt: -0.25, speed: 1, ttlMs: 2000 });
    const pt = sent[0];
    assert.equal(pt[4], 24, 'full pan deflection -> top pan speed');
    assert.equal(pt[5], 5, 'quarter tilt deflection -> quarter of 20');
    assert.deepEqual([pt[6], pt[7]], [0x02, 0x02], 'right + down');
    ctl.dispatch('jog', { camera: 'cam1', pan: 1, tilt: -0.25, speed: 1, ttlMs: 2000 });
    assert.equal(sent.length, 2, 'identical refresh: nothing new sent (pan/tilt + zoom from the first call only)');
    ctl.dispatch('jog', { camera: 'cam1', pan: 0.05, speed: 0.5, ttlMs: 2000 });
    assert.equal(sent[2][4], 1, 'barely out of the centre still moves at the slowest index');
    ctl.dispatch('jog', { camera: 'cam1', zoom: 0.5, speed: 1, ttlMs: 2000 });
    assert.equal(sent.at(-1)[4], 0x24, 'half zoom deflection -> tele speed 4 of 7');
    ctl.dispatch('stop', { camera: 'cam1' });
  } finally {
    await ctl.shutdown();
  }
});

test('video password: masked in state, kept on save unless retyped', async () => {
  const cfg = JSON.parse(JSON.stringify(shipped));
  cfg.cameras[0].videoUrl = 'rtsp://10.0.0.5:554/live/av0';
  cfg.cameras[0].videoUser = 'admin';
  cfg.cameras[0].videoPassword = 'admin';
  const { ctl, file } = await makeController(cfg);
  try {
    const row = ctl.getState().cameraSettings[0];
    assert.equal(row.videoPassword, '••••••');
    assert.equal(ctl.getState().cameras[0].videoUrl, 'rtsp://10.0.0.5:554/live/av0');
    ctl.dispatch('updateCameras', { cameras: ctl.getState().cameraSettings });
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).cameras[0].videoPassword, 'admin', 'mask did not overwrite it');
    ctl.dispatch('updateCameras', { cameras: [{ ...row, videoPassword: 'new' }, ...ctl.getState().cameraSettings.slice(1)] });
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).cameras[0].videoPassword, 'new');
    assert.equal(ctl._password({ password: '••••••', camera: 'cam1' }), 'new', 'Test/Find path use the saved one');
  } finally {
    await ctl.shutdown();
  }
});

// ---------------------------------------------------------------------------------------------
// person tracking actions
// ---------------------------------------------------------------------------------------------

test('tracking: start / state / framing / lock / stop through the action API', async () => {
  const { ctl } = await makeController(shipped);
  try {
    const r = await ctl.dispatch('startTracking', { camera: 'cam1', framing: 'medium' });
    assert.deepEqual(r.tracking, ['cam1']);
    const st = ctl.getState();
    assert.equal(st.cameras[0].tracking.on, true);
    assert.equal(st.cameras[0].tracking.framing, 'medium');
    assert.equal(st.cameras[1].tracking.on, false);
    assert.deepEqual(st.framings, ['keep', 'wide', 'medium', 'close']);
    assert.ok(st.simWorld && st.simWorld.people.length === 3, 'the simulated studio is described for the picture');

    await ctl.dispatch('setTrackingFraming', { camera: 'cam1', framing: 'close' });
    assert.equal(ctl.getState().cameras[0].tracking.framing, 'close');
    await assert.rejects(ctl.dispatch('setTrackingFraming', { camera: 'cam1', framing: 'huge' }), /framing must be one of/);
    await assert.rejects(ctl.dispatch('lockTarget', { camera: 'cam2', id: 1 }), /not on for this camera/);
    await sleep(1500);
    const people = ctl.getState().cameras[0].tracking.people;
    assert.ok(people.length >= 1);
    await ctl.dispatch('lockTarget', { camera: 'cam1', id: people[0].id });
    assert.equal(ctl.getState().cameras[0].tracking.locked, true);
    await ctl.dispatch('lockTarget', { camera: 'cam1', id: 'auto' });
    assert.equal(ctl.getState().cameras[0].tracking.locked, false);

    assert.deepEqual((await ctl.dispatch('stopTracking', { camera: 'cam1' })).stopped, ['cam1']);
    assert.equal(ctl.getState().cameras[0].tracking.on, false);
  } finally {
    await ctl.shutdown();
  }
});

test('tracking: toggle is one key on a Stream Deck', async () => {
  const { ctl } = await makeController(shipped);
  try {
    assert.equal((await ctl.dispatch('toggleTracking', { camera: 'cam2' })).on, true);
    assert.equal(ctl.tracking.isTracking('cam2'), true);
    assert.equal((await ctl.dispatch('toggleTracking', { camera: 'cam2' })).on, false);
    assert.equal(ctl.tracking.isTracking('cam2'), false);
  } finally {
    await ctl.shutdown();
  }
});

test('tracking: the operator always takes over (scene, joystick, home, preset, stop, Smooth-to-Point)', async () => {
  const { ctl } = await makeController(shipped);
  try {
    const on = async () => {
      await ctl.dispatch('startTracking', { camera: 'all' });
      assert.equal(ctl.tracking.sessions.size, 3);
    };
    await on();
    await ctl.dispatch('recallScene', { id: 'full', durationMs: 500 });
    assert.equal(ctl.tracking.sessions.size, 0, 'a scene recall ends tracking on every camera it moves');

    await on();
    await ctl.dispatch('jog', { camera: 'cam1', pan: 0, tilt: 0, zoom: 0 });
    assert.equal(ctl.tracking.isTracking('cam1'), true, 'a joystick RELEASE (all zero) must not stop the tracker');
    await ctl.dispatch('jog', { camera: 'cam1', pan: 0.5, ttlMs: 300 });
    assert.equal(ctl.tracking.isTracking('cam1'), false, 'pushing the joystick takes over');
    assert.equal(ctl.tracking.isTracking('cam2'), true, 'other cameras keep tracking');

    await ctl.dispatch('home', { camera: 'cam2' });
    assert.equal(ctl.tracking.isTracking('cam2'), false);
    await ctl.dispatch('recallPreset', { camera: 'cam3', preset: 1 });
    assert.equal(ctl.tracking.isTracking('cam3'), false);

    await on();
    await ctl.dispatch('stop', {});
    assert.equal(ctl.tracking.sessions.size, 0, 'the STOP button stops tracking too');
    await on();
    await ctl.dispatch('smoothTo', { camera: 'cam1', pan: 100, durationMs: 800 });
    assert.equal(ctl.tracking.isTracking('cam1'), false);
    await ctl.dispatch('stopTracking', { camera: 'all' });
  } finally {
    await ctl.shutdown();
  }
});

test('tracking on a REAL camera explains what is missing', async () => {
  const cfg = JSON.parse(JSON.stringify(shipped));
  cfg.cameras = [{ id: 'cam1', name: 'Cam 1', ip: '127.0.0.1', protocol: 'visca-udp', port: 40999 }];
  cfg.scenes = [];
  const store = new ConfigStore(tmpConfig(cfg));
  store.load();
  let setup = { enabled: true, ready: false, downloadBytes: 18_500_000 };
  const ctl = new Controller({ configStore: store, logger: new Logger({ console: false }), appInfo: {}, hooks: { trackingSetup: () => setup } });
  await ctl.init();
  try {
    await assert.rejects(ctl.dispatch('startTracking', { camera: 'cam1' }), /not answering/, 'offline camera');
    ctl.cameras.get('cam1').online = true; // pretend it answers
    await assert.rejects(ctl.dispatch('startTracking', { camera: 'cam1' }), /detector is not installed.*19 MB/);
    setup = { enabled: false, ready: true };
    await assert.rejects(ctl.dispatch('startTracking', { camera: 'cam1' }), /switched off in the settings/);
    setup = { enabled: true, ready: true };
    await assert.rejects(ctl.dispatch('startTracking', { camera: 'cam1' }), /no video address/);
    ctl.cameras.get('cam1').config.videoUrl = 'rtsp://127.0.0.1/live/av1';
    assert.deepEqual((await ctl.dispatch('startTracking', { camera: 'cam1' })).tracking, ['cam1']);
    const wanted = [];
    ctl.tracking.on('wanted', (id, on) => wanted.push([id, on]));
    await ctl.dispatch('stopTracking', { camera: 'cam1' });
    assert.deepEqual(wanted, [['cam1', false]], 'the video side is told to stop producing detection pictures');
  } finally {
    await ctl.shutdown();
  }
});
