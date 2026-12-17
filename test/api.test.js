'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore } = require('../src/main/config');
const { Controller } = require('../src/main/controller');
const { ApiServer, hostAllowed, wsActionAllowed, remoteParams, originDenied } = require('../src/main/api/http-server');
const { Logger } = require('../src/main/logger');
const { sleep } = require('./helpers');

const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));

async function makeServer({ token = '', video = null, remoteSettings = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptz-api-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ ...shipped, server: { ...shipped.server, port: 0, token, remoteSettings } }));
  const store = new ConfigStore(file);
  store.load();
  const logger = new Logger({ console: false });
  const ctl = new Controller({ configStore: store, logger, appInfo: { version: 'test' }, forceSimulate: true });
  await ctl.init();
  const api = new ApiServer({ controller: ctl, getConfig: () => store.config, logger, video });
  const status = await api.start();
  await sleep(150);
  return {
    ctl,
    api,
    base: status.baseUrl,
    port: status.port,
    async close() {
      await api.stop();
      await ctl.shutdown();
    },
  };
}

const getJson = async (url, init) => {
  const res = await fetch(url, init);
  return { status: res.status, body: await res.json() };
};

/** Raw request so we can forge the Host header (fetch does not allow it). */
function rawGet(port, pathname, host) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, headers: { Host: host } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
}

test('GET /api/scene/:id recalls the whole scene (one Stream Deck key -> all cameras)', async () => {
  const s = await makeServer();
  try {
    const { status, body } = await getJson(`${s.base}/api/scene/full?duration=1&wait=1`);
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.result.scene, 'full');
    assert.equal(body.result.requestedMs, 1000);
    // Cam 2 pans 500 units: a cubic curve that short would exceed its 60 deg/s, so it is lengthened
    assert.equal(body.result.extended, true);
    assert.ok(body.result.durationMs > 1000);
    assert.equal(body.result.finished.status, 'completed');
    await sleep(100);
    for (const cam of s.ctl.getState().cameras) assert.deepEqual(cam.position, shipped.scenes[0].cameras[cam.id]);
  } finally {
    await s.close();
  }
});

test('GET /api/smooth: Smooth-to-Point from a URL, several cameras at once', async () => {
  const s = await makeServer();
  try {
    const { body } = await getJson(`${s.base}/api/smooth?cam=cam1,cam3&pan=250&tilt=30&zoom=1200&duration=1&easing=smootherstep&wait=1`);
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.deepEqual(body.result.cameras.map((c) => c.camera), ['cam1', 'cam3']);
    await sleep(100);
    const st = s.ctl.getState().cameras;
    assert.deepEqual(st[0].position, { pan: 250, tilt: 30, zoom: 1200 });
    assert.deepEqual(st[2].position, { pan: 250, tilt: 30, zoom: 1200 });
  } finally {
    await s.close();
  }
});

test('POST /api/smooth with a JSON body of moves', async () => {
  const s = await makeServer();
  try {
    const { body } = await getJson(`${s.base}/api/smooth?wait=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ durationMs: 800, moves: [{ camera: 'cam2', pan: -100, tilt: 10, zoom: 100 }] }),
    });
    assert.equal(body.ok, true, JSON.stringify(body));
    await sleep(100);
    assert.deepEqual(s.ctl.getState().cameras[1].position, { pan: -100, tilt: 10, zoom: 100 });
    const bad = await getJson(`${s.base}/api/smooth`, { method: 'POST', body: '{not json' });
    assert.equal(bad.status, 400);
  } finally {
    await s.close();
  }
});

test('stop, home, presets and jog routes', async () => {
  const s = await makeServer();
  try {
    assert.equal((await getJson(`${s.base}/api/stop`)).body.result.stopped.length, 3);
    assert.deepEqual((await getJson(`${s.base}/api/camera/cam2/stop`)).body.result.stopped, ['cam2']);
    assert.equal((await getJson(`${s.base}/api/camera/2/preset/5/store`)).body.ok, true);
    assert.equal((await getJson(`${s.base}/api/camera/cam2/preset/5`)).body.result.preset, 5);
    assert.equal((await getJson(`${s.base}/api/camera/cam1/preset/999`)).status, 400);
    assert.equal((await getJson(`${s.base}/api/camera/cam1/jog?pan=1&speed=0.5&ttl=2000`)).body.ok, true);
    await sleep(300);
    assert.ok(s.ctl.cameras.get('cam1').transport.camera.pan.vel > 0, 'jogging');
    await getJson(`${s.base}/api/camera/cam1/jog/stop`);
    assert.equal(s.ctl.cameras.get('cam1').jogging, false);
    assert.equal((await getJson(`${s.base}/api/home?cam=cam3`)).body.result.homed[0], 'cam3');
    const tr = await getJson(`${s.base}/api/transition?duration=2.5&easing=linear`);
    assert.deepEqual(tr.body.result, { durationMs: 2500, easing: 'linear', useSceneTiming: true });
  } finally {
    await s.close();
  }
});

test('errors are JSON with useful messages and sensible status codes', async () => {
  const s = await makeServer();
  try {
    const a = await getJson(`${s.base}/api/scene/nope`);
    assert.equal(a.status, 404);
    assert.match(a.body.error, /unknown scene "nope".*full/);
    assert.equal((await getJson(`${s.base}/api/nothing-here`)).status, 404);
    assert.equal((await getJson(`${s.base}/api/smooth?cam=cam1&pan=1&easing=wobbly`)).status, 400);
    const remote = await getJson(`${s.base}/api/action/updateSettings`, { method: 'POST', body: '{}' });
    assert.equal(remote.status, 403, 'settings cannot be changed remotely');
    assert.equal((await getJson(`${s.base}/api/action/getLog`)).body.ok, true);
    assert.equal((await fetch(`${s.base}/api/status`, { method: 'DELETE' })).status, 405);
  } finally {
    await s.close();
  }
});

test('token protection: header, X-API-Key and ?token= all work; wrong token is 401', async () => {
  const s = await makeServer({ token: 's3cret' });
  try {
    assert.equal((await fetch(`${s.base}/api/status`)).status, 401);
    assert.equal((await fetch(`${s.base}/api/status?token=nope`)).status, 401);
    assert.equal((await fetch(`${s.base}/api/status?token=s3cret`)).status, 200);
    assert.equal((await fetch(`${s.base}/api/status`, { headers: { Authorization: 'Bearer s3cret' } })).status, 200);
    assert.equal((await fetch(`${s.base}/api/status`, { headers: { 'X-API-Key': 's3cret' } })).status, 200);
    const ws = new WebSocket(`${s.base.replace('http', 'ws')}/ws`);
    const err = await new Promise((resolve) => {
      ws.onerror = () => resolve('refused');
      ws.onopen = () => resolve('opened');
    });
    assert.equal(err, 'refused', 'WebSocket without token is refused');
  } finally {
    await s.close();
  }
});

test('DNS-rebinding guard: foreign Host headers are rejected', async () => {
  const s = await makeServer();
  try {
    assert.equal(await rawGet(s.port, '/api/stop', `127.0.0.1:${s.port}`), 200);
    assert.equal(await rawGet(s.port, '/api/stop', 'localhost'), 200);
    assert.equal(await rawGet(s.port, '/api/stop', 'studio-mac.local'), 200);
    assert.equal(await rawGet(s.port, '/api/stop', 'evil.example.com'), 403);
  } finally {
    await s.close();
  }
  assert.equal(hostAllowed('[::1]:9000', []), true);
  assert.equal(hostAllowed('control-room', ['control-room']), true);
  assert.equal(hostAllowed(undefined, []), false);
});

test('responses carry no CORS headers (other web pages cannot read them)', async () => {
  const s = await makeServer();
  try {
    const res = await fetch(`${s.base}/api/status`, { headers: { Origin: 'https://evil.example.com' } });
    assert.equal(res.headers.get('access-control-allow-origin'), null);
  } finally {
    await s.close();
  }
});

test('WebSocket: state is pushed, actions are RPC with ids, big frames work', async () => {
  const s = await makeServer();
  const ws = new WebSocket(`${s.base.replace('http', 'ws')}/ws`);
  const inbox = [];
  const waiters = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    inbox.push(m);
    for (const w of [...waiters]) if (w.pred(m)) {
      waiters.splice(waiters.indexOf(w), 1);
      w.resolve(m);
    }
  };
  const next = (pred) => {
    const hit = inbox.find(pred);
    return hit ? Promise.resolve(hit) : new Promise((resolve) => waiters.push({ pred, resolve }));
  };
  try {
    await new Promise((r) => (ws.onopen = r));
    const first = await next((m) => m.event === 'state');
    assert.equal(first.data.scenes.length, 3);

    ws.send(JSON.stringify({ id: 7, action: 'recallScene', params: { id: 'host', durationMs: 600 } }));
    const reply = await next((m) => m.id === 7);
    assert.equal(reply.ok, true);
    assert.equal(reply.result.scene, 'host');
    await next((m) => m.event === 'state' && m.data.motion.running);

    ws.send(JSON.stringify({ id: 8, action: 'installUpdate' }));
    assert.match((await next((m) => m.id === 8)).error, /not available remotely/);

    // > 64 KiB message exercises the 64-bit length path in both directions
    ws.send(JSON.stringify({ id: 9, action: 'getLog', params: { limit: 5 }, padding: 'x'.repeat(70000) }));
    assert.equal((await next((m) => m.id === 9)).ok, true);

    ws.send('this is not json');
    assert.equal((await next((m) => m.error === 'invalid JSON')).ok, false);
  } finally {
    ws.close();
    await s.close();
  }
});

test('index page and /api/endpoints list a ready-made URL for every scene and camera', async () => {
  const s = await makeServer();
  try {
    const html = await (await fetch(`${s.base}/`)).text();
    for (const id of ['full', 'wide', 'host']) assert.ok(html.includes(`/api/scene/${id}`));
    const { body } = await getJson(`${s.base}/api/endpoints`);
    const urls = body.groups.flatMap((g) => g.items.map((i) => i.url));
    assert.ok(urls.includes(`${s.base}/api/scene/wide`));
    assert.ok(urls.some((u) => u.includes('/api/smooth?cam=cam1')));
    assert.ok(urls.includes(`${s.base}/api/camera/cam3/stop`));
  } finally {
    await s.close();
  }
});

test('a busy port is reported, not thrown', async () => {
  const blocker = http.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => blocker.once('listening', r));
  const port = blocker.address().port;
  const s = await makeServer();
  try {
    s.ctl.store.config.server.port = port;
    const st = await s.api.start();
    assert.equal(st.listening, false);
    assert.match(st.error, /already in use/);
  } finally {
    blocker.close();
    await s.close();
  }
});

test('Stream Deck: person tracking on / off / toggle / framing / lock via URLs', async () => {
  const s = await makeServer();
  try {
    assert.equal((await getJson(`${s.base}/api/camera/cam1/track/on?framing=medium`)).body.result.tracking[0], 'cam1');
    assert.equal(s.ctl.getState().cameras[0].tracking.framing, 'medium');
    assert.equal((await getJson(`${s.base}/api/camera/cam1/track/framing/close`)).body.ok, true);
    assert.equal(s.ctl.getState().cameras[0].tracking.framing, 'close');
    await sleep(1200);
    const id = s.ctl.getState().cameras[0].tracking.people[0].id;
    assert.equal((await getJson(`${s.base}/api/camera/cam1/track/lock/${id}`)).body.result.locked, id);
    assert.equal((await getJson(`${s.base}/api/camera/cam1/track/lock/auto`)).body.result.locked, null);
    assert.equal((await getJson(`${s.base}/api/camera/cam1/track`)).body.result.on, false, 'toggle: it was on, now off');
    assert.equal((await getJson(`${s.base}/api/camera/2/track`)).body.result.on, true);
    assert.deepEqual((await getJson(`${s.base}/api/track/off`)).body.result.stopped, ['cam2']);
    assert.equal((await getJson(`${s.base}/api/camera/cam9/track/on`)).status, 404);
    // listed among the ready-made URLs
    const urls = (await getJson(`${s.base}/api/endpoints`)).body.groups.flatMap((g) => g.items.map((i) => i.url));
    assert.ok(urls.some((u) => u.endsWith('/api/camera/cam1/track')) && urls.some((u) => u.endsWith('/api/track/off')));
  } finally {
    await s.close();
  }
});

test('iPad page: served without the token (no data in it), every action still needs the token', async () => {
  const s = await makeServer({ token: 'sekret' });
  try {
    for (const p of ['/ipad', '/ipad.js', '/ipad.css', '/ipad-icon.svg']) {
      const res = await fetch(`${s.base}${p}`);
      assert.equal(res.status, 200, p);
      assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
      await res.arrayBuffer();
    }
    const html = await (await fetch(`${s.base}/ipad`)).text();
    assert.match(html, /SETUP/);
    assert.match(html, /STOP/);
    assert.ok(!html.includes('sekret'));
    assert.equal((await getJson(`${s.base}/api/camera/cam1/path`)).status, 401);
    assert.equal((await getJson(`${s.base}/api/camera/cam1/afterblack`)).status, 401);
    assert.equal(await rawGet(s.port, '/ipad', 'evil.example.com'), 403, 'the Host check still applies');
    const links = s.api.ipadLinks();
    assert.ok(links.local.endsWith('/ipad?token=sekret'));
    assert.ok(!JSON.stringify(s.ctl.getState()).includes('sekret'), 'the token is never in the broadcast state');
  } finally {
    await s.close();
  }
});

test('App window in a browser (/app/): the renderer files, the shim, never anything outside src/renderer', async () => {
  const s = await makeServer({ token: 'sekret' });
  try {
    const redirect = await fetch(`${s.base}/app?token=sekret`, { redirect: 'manual' });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get('location'), '/app/?token=sekret', 'trailing slash, token kept');
    const page = await fetch(`${s.base}/app/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /connect-src 'self' ws:/);
    const html = await page.text();
    assert.ok(html.indexOf('/app-shim.js') < html.indexOf('app.js"'), 'the shim loads before the app');
    assert.ok(!/http-equiv="Content-Security-Policy"/.test(html), "Electron's connect-src 'none' would block the WebSocket");
    assert.ok(!html.includes('sekret'));
    for (const p of ['/app/app.js', '/app/styles.css', '/app/views/cameras.js', '/app/lib/joystick.js', '/app-shim.js']) {
      const res = await fetch(`${s.base}${p}`);
      assert.equal(res.status, 200, p);
      await res.arrayBuffer();
    }
    // nothing but .js / .css inside src/renderer
    for (const p of ['/app/../main/config.js', '/app/%2e%2e/main/config.js', '/app/..%2Fmain%2Fconfig.js', '/app/index.html.bak', '/app/lib/', '/app/x.json']) {
      const res = await fetch(`${s.base}${p}`);
      assert.notEqual(res.status, 200, p);
      await res.arrayBuffer();
    }
  } finally {
    await s.close();
  }
});

test('GET /api/video/:cam streams [length][JPEG] packets of that camera only, with the token', async () => {
  const { EventEmitter } = require('node:events');
  const video = new EventEmitter();
  const s = await makeServer({ token: 'sekret', video });
  try {
    assert.equal((await fetch(`${s.base}/api/video/cam1`)).status, 401);
    assert.equal((await fetch(`${s.base}/api/video/nope?token=sekret`)).status, 404);
    const ac = new AbortController();
    const res = await fetch(`${s.base}/api/video/cam1?token=sekret`, { signal: ac.signal });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    await sleep(50);
    const a = Buffer.from([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]);
    video.emit('frame', 'cam2', Buffer.from([9, 9, 9])); // another camera: not sent
    video.emit('frame', 'cam1', a);
    let got = Buffer.alloc(0);
    while (got.length < 4 + a.length) got = Buffer.concat([got, Buffer.from((await reader.read()).value)]);
    assert.equal(got.readUInt32BE(0), a.length);
    assert.deepEqual(got.subarray(4, 4 + a.length), a);
    assert.equal(video.listenerCount('frame'), 1);
    ac.abort();
    await sleep(100);
    assert.equal(video.listenerCount('frame'), 0, 'listener removed when the client goes away');
  } finally {
    await s.close();
  }
});

test('WebSocket clients also get person boxes and notices (browser version of the app)', async () => {
  const s = await makeServer();
  try {
    const seen = [];
    const ws = new WebSocket(`${s.base.replace('http', 'ws')}/ws`);
    ws.onmessage = (e) => seen.push(JSON.parse(e.data).event);
    await new Promise((r) => (ws.onopen = r));
    s.ctl.emit('boxes', { camera: 'cam1', boxes: [], status: 'searching' });
    s.ctl.emit('notice', { text: 'hello', level: 'info' });
    await sleep(100);
    ws.close();
    assert.ok(seen.includes('boxes'));
    assert.ok(seen.includes('notice'));
  } finally {
    await s.close();
  }
});

test('Stream Deck / iPad URLs: smooth path and After Black', async () => {
  const s = await makeServer();
  try {
    let r = await getJson(`${s.base}/api/camera/cam1/path`);
    assert.equal(r.status, 200);
    assert.equal(r.body.result.stage, 'saved');
    r = await getJson(`${s.base}/api/path/timing?duration=3&easing=linear`);
    assert.deepEqual(r.body.result, { pathDurationMs: 3000, pathEasing: 'linear' });
    r = await getJson(`${s.base}/api/camera/cam1/path`);
    assert.equal(r.body.result.stage, 'moving');
    r = await getJson(`${s.base}/api/camera/cam1/afterblack`);
    assert.equal(r.status, 409, 'no full position yet');
    assert.match(r.body.error, /full/i);
    assert.equal((await getJson(`${s.base}/api/camera/cam1/afterblack/full/save`)).status, 200);
    r = await getJson(`${s.base}/api/camera/cam1/afterblack`);
    assert.equal(r.body.result.on, true);
    r = await getJson(`${s.base}/api/afterblack/off`);
    assert.deepEqual(r.body.result.cancelled, ['cam1']);
    r = await getJson(`${s.base}/api/sim/lights/off`);
    assert.equal(r.body.result.lights, false);
    const groups = (await getJson(`${s.base}/api/endpoints`)).body.groups;
    assert.ok(groups.some((g) => g.items.some((i) => i.url.endsWith('/ipad'))));
    assert.ok(groups.some((g) => g.items.some((i) => i.url.includes('/afterblack'))));
  } finally {
    await s.close();
  }
});

test('remote Settings (headless server): off by default, then every action but the desktop-only ones and the update source', () => {
  assert.equal(wsActionAllowed('recallScene', {}), true);
  assert.equal(wsActionAllowed('updateCameras', {}), false);
  assert.equal(wsActionAllowed('updateCameras', { remoteSettings: true }), true);
  assert.equal(wsActionAllowed('installUpdate', { remoteSettings: true }), true);
  assert.equal(wsActionAllowed('openConfigFolder', { remoteSettings: true }), false);
  assert.equal(wsActionAllowed('copyText', { remoteSettings: true }), false);
  assert.deepEqual(remoteParams('updateSettings', { update: { repo: 'evil/x', token: 't', channel: 'branch' }, smooth: { a: 1 } }), { update: { channel: 'branch' }, smooth: { a: 1 } });
  assert.deepEqual(remoteParams('recallScene', { id: 'x' }), { id: 'x' });
});

test('WebSocket from another web site is refused (no token on a closed network must stay safe)', () => {
  const req = (origin, host = '10.0.0.5:9000') => ({ headers: { host, ...(origin ? { origin } : {}) } });
  assert.equal(originDenied(req(null)), null); // Companion, scripts
  assert.equal(originDenied(req('http://10.0.0.5:9000')), null); // the iPad page itself
  assert.equal(originDenied(req('https://evil.example')).status, 403);
  assert.equal(originDenied(req('http://10.0.0.5:8080')).status, 403);
  assert.equal(originDenied(req('garbage')).status, 403);
});

test('WebSocket with server.remoteSettings: the browser can change cameras and settings', async () => {
  const s = await makeServer({ remoteSettings: true });
  const ws = new WebSocket(`${s.base.replace('http', 'ws')}/ws`);
  const replies = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id != null) replies.set(m.id, m);
  };
  const rpc = async (id, action, params) => {
    ws.send(JSON.stringify({ id, action, params }));
    for (let i = 0; i < 100 && !replies.has(id); i++) await sleep(20);
    return replies.get(id);
  };
  try {
    await new Promise((r) => (ws.onopen = r));
    assert.equal(s.api.status().remoteSettings, true);
    assert.equal((await rpc(1, 'updateSettings', { smooth: { defaultDurationMs: 7000 }, update: { repo: 'evil/x' } })).ok, true);
    assert.equal(s.ctl.config.smooth.defaultDurationMs, 7000);
    assert.notEqual(s.ctl.config.update.repo, 'evil/x');
    assert.match((await rpc(2, 'openConfigFolder', {})).error, /not available remotely/);
  } finally {
    ws.close();
    await s.close();
  }
});
