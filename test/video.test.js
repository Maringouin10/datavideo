'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { VideoManager, JpegSplitter, findFfmpeg, ffmpegArgs, maskUrl } = require('../src/main/video/video');
const { Logger } = require('../src/main/logger');
const { sleep } = require('./helpers');

const jpeg = (fill, n = 50) => Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(n, fill), Buffer.from([0xff, 0xd9])]);
const logger = () => new Logger({ console: false });
const systemFfmpeg = findFfmpeg({ platform: 'linux' });

test('JpegSplitter: whole frames across arbitrary chunk boundaries, garbage skipped', () => {
  const s = new JpegSplitter();
  const stream = Buffer.concat([Buffer.from('junk'), jpeg(1), jpeg(2, 3000), jpeg(3)]);
  const frames = [];
  for (let i = 0; i < stream.length; i += 7) frames.push(...s.push(stream.subarray(i, i + 7)));
  assert.equal(frames.length, 3);
  assert.deepEqual(frames[1], jpeg(2, 3000));
  assert.deepEqual(frames[0], jpeg(1));
});

test('ffmpeg args: RTSP uses TCP + timeout; other inputs do not get RTSP-only options', () => {
  const rtsp = ffmpegArgs('rtsp://10.0.0.5:554/live', { fps: 12, width: 800 });
  assert.deepEqual(rtsp.slice(rtsp.indexOf('-rtsp_transport'), rtsp.indexOf('-rtsp_transport') + 4), ['-rtsp_transport', 'tcp', '-timeout', '5000000']);
  assert.ok(rtsp.includes('scale=800:-2') && rtsp.includes('12'));
  const file = ffmpegArgs('/tmp/x.mp4');
  assert.ok(!file.includes('-rtsp_transport'));
  assert.ok(file.includes('-re') && !file.includes('nobuffer'), 'files: real time, no live-only flags (together they output nothing)');
});

test('passwords are masked in URLs shown in logs and the UI', () => {
  assert.equal(maskUrl('rtsp://admin:s3cret@10.0.0.5:554/live'), 'rtsp://admin:•••@10.0.0.5:554/live');
  assert.equal(maskUrl('rtsp://10.0.0.5/live'), 'rtsp://10.0.0.5/live');
});

test('findFfmpeg: configured path first, then the bundled copy, then PATH', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-'));
  const fake = path.join(dir, 'ffmpeg', 'ffmpeg');
  fs.mkdirSync(path.dirname(fake));
  fs.writeFileSync(fake, '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(findFfmpeg({ resourcesPath: dir, env: { PATH: '' }, platform: 'darwin' }), fake);
  assert.equal(findFfmpeg({ configured: '/nope/ffmpeg', resourcesPath: dir, env: { PATH: '' }, platform: 'darwin' }), fake, 'missing configured path falls through');
  assert.equal(findFfmpeg({ env: { PATH: path.dirname(fake) }, platform: 'freebsd' }), fake);
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'ptz-src-'));
  fs.mkdirSync(path.join(src, 'node_modules', 'ffmpeg-static'), { recursive: true });
  const npmCopy = path.join(src, 'node_modules', 'ffmpeg-static', 'ffmpeg');
  fs.writeFileSync(npmCopy, '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(findFfmpeg({ sourceRoot: src, env: { PATH: '' }, platform: 'linux' }), npmCopy, 'from source: the npm-installed copy');
  assert.equal(findFfmpeg({ env: { PATH: '' }, platform: 'freebsd' }), null);
});

test('real ffmpeg: a video source becomes a live stream of JPEG frames', { skip: !systemFfmpeg && 'ffmpeg not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-'));
  const clip = path.join(dir, 'clip.mp4');
  execFileSync(systemFfmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=25', '-t', '20', '-pix_fmt', 'yuv420p', clip]);
  const vm = new VideoManager({ logger: logger(), ffmpeg: systemFfmpeg, options: { fps: 10, width: 640 } });
  const frames = [];
  vm.on('frame', (id, f) => frames.push([id, f]));
  try {
    vm.sync([{ id: 'cam1', url: clip, active: true }]);
    await sleep(2500);
    assert.ok(frames.length >= 5, `got ${frames.length} frames`);
    const [id, f] = frames.at(-1);
    assert.equal(id, 'cam1');
    assert.deepEqual([f[0], f[1], f.at(-2), f.at(-1)], [0xff, 0xd8, 0xff, 0xd9], 'a complete JPEG');
    // decodable, at the requested width
    const out = path.join(dir, 'f.jpg');
    fs.writeFileSync(out, f);
    const probe = execFileSync(systemFfmpeg.replace(/ffmpeg$/, 'ffprobe'), ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', out]).toString().trim();
    assert.equal(probe, '640,360');
    assert.equal(vm.status().streams.cam1.state, 'live');
  } finally {
    vm.stop();
  }
});

/** A pretend ffmpeg: behaviour chosen by the URL, so tests can simulate failures. */
function fakeFfmpeg() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-'));
  const script = path.join(dir, 'ffmpeg');
  fs.writeFileSync(script, `#!${process.execPath}
const url = process.argv[process.argv.indexOf('-i') + 1];
const frame = Buffer.concat([Buffer.from([0xff,0xd8]), Buffer.alloc(100, 7), Buffer.from([0xff,0xd9])]);
if (url.includes('refused')) { process.stderr.write('Connection refused\\n'); process.exit(1); }
let n = 0;
const t = setInterval(() => {
  n++;
  if (url.includes('freeze') && n > 3) return;       // stops sending but stays alive
  process.stdout.write(frame);
}, 50);
`, { mode: 0o755 });
  return script;
}

test('a stream that cannot connect reports the error and keeps retrying', async () => {
  const vm = new VideoManager({ logger: logger(), ffmpeg: fakeFfmpeg() });
  try {
    vm.sync([{ id: 'cam1', url: 'rtsp://cam/refused', active: true }]);
    await sleep(1500);
    const st = vm.status().streams.cam1;
    assert.equal(st.state, 'error');
    assert.match(st.error, /refuses RTSP on this port/, 'raw ffmpeg error translated for the operator');
  } finally {
    vm.stop();
  }
});

test('a frozen stream is detected and restarted by the watchdog', async () => {
  const vm = new VideoManager({ logger: logger(), ffmpeg: fakeFfmpeg(), options: { stallMs: 1200 } });
  let frames = 0;
  vm.on('frame', () => frames++);
  try {
    vm.sync([{ id: 'cam1', url: 'rtsp://cam/freeze', active: true }]);
    await sleep(600);
    assert.equal(frames, 3, 'three frames, then silence');
    await sleep(3500);
    assert.ok(frames >= 6, `restarted and delivering again (${frames} frames)`);
  } finally {
    vm.stop();
  }
});

test('sync() starts, restarts on URL change, and stops streams', async () => {
  const vm = new VideoManager({ logger: logger(), ffmpeg: fakeFfmpeg() });
  try {
    vm.sync([{ id: 'a', url: 'rtsp://x/1', active: true }, { id: 'b', url: 'rtsp://x/2', active: false }, { id: 'c', url: '', active: true }]);
    assert.deepEqual(Object.keys(vm.status().streams), ['a']);
    const first = vm.streams.get('a');
    vm.sync([{ id: 'a', url: 'rtsp://x/3', active: true }]);
    assert.notEqual(vm.streams.get('a'), first, 'new URL -> new process');
    assert.equal(first.stopped, true);
    vm.sync([]);
    assert.deepEqual(vm.status().streams, {});
  } finally {
    vm.stop();
  }
});

test('without ffmpeg nothing is started and status says so', () => {
  const vm = new VideoManager({ logger: logger(), ffmpeg: null });
  vm.sync([{ id: 'a', url: 'rtsp://x/1', active: true }]);
  assert.deepEqual(vm.status(), { ffmpeg: null, available: false, streams: {} });
  vm.stop();
});

// ---------------------------------------------------------------------------------------------
// Login (user / password) and "Find path"
// ---------------------------------------------------------------------------------------------

const { buildVideoUrl, explainError } = require('../src/main/video/video');

test('buildVideoUrl inserts the login, percent-encoding special characters', () => {
  assert.equal(buildVideoUrl({ videoUrl: 'rtsp://10.0.0.5:554/live/av0', videoUser: 'admin', videoPassword: 'admin' }), 'rtsp://admin:admin@10.0.0.5:554/live/av0');
  assert.equal(buildVideoUrl({ videoUrl: 'rtsp://10.0.0.5/x', videoUser: 'ad min', videoPassword: 'p@ss:w/rd' }), 'rtsp://ad%20min:p%40ss%3Aw%2Frd@10.0.0.5/x');
  assert.equal(buildVideoUrl({ videoUrl: 'rtsp://me:pw@10.0.0.5/x', videoUser: 'admin', videoPassword: 'admin' }), 'rtsp://me:pw@10.0.0.5/x', 'a login in the URL wins');
  assert.equal(buildVideoUrl({ videoUrl: 'rtsp://10.0.0.5/x' }), 'rtsp://10.0.0.5/x', 'no user: unchanged');
  assert.equal(buildVideoUrl({}), '');
});

test('ffmpeg errors are explained in operator terms', () => {
  assert.match(explainError('method DESCRIBE failed: 401 Unauthorized'), /wrong username or password/);
  assert.match(explainError('method DESCRIBE failed: 404 Not Found'), /no stream at this path/);
  assert.match(explainError('Connection refused'), /refuses RTSP/);
  assert.match(explainError('Connection timed out'), /not reachable/);
  assert.match(explainError('Connection timed out'), /\[ffmpeg: Connection timed out\]/, 'raw message kept for diagnosis');
  assert.match(explainError('No route to host', 'darwin'), /Local Network/);
});

/** Fake ffmpeg behaving like a camera that needs admin/admin and only serves /live/av0. */
function fakeCameraFfmpeg() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-'));
  const script = path.join(dir, 'ffmpeg');
  fs.writeFileSync(script, `#!${process.execPath}
const url = process.argv[process.argv.indexOf('-i') + 1];
const m = /^rtsp:\\/\\/(?:([^:@]*):([^@]*)@)?[^/]+(\\/.*)$/.exec(url);
const user = m && m[1] && decodeURIComponent(m[1]), pass = m && m[2] && decodeURIComponent(m[2]);
if (user !== 'admin' || pass !== 'admin') { process.stderr.write('[rtsp] method DESCRIBE failed: 401 Unauthorized\\n'); process.exit(1); }
if (m[3] !== '/live/av0') { process.stderr.write('[rtsp] method DESCRIBE failed: 404 Not Found\\n'); process.exit(1); }
process.stdout.write(Buffer.concat([Buffer.from([0xff,0xd8]), Buffer.alloc(64, 1), Buffer.from([0xff,0xd9])]));
setTimeout(() => {}, 5000);
`, { mode: 0o755 });
  return script;
}

test('Find path: with admin/admin it finds the stream; a wrong login is reported as such', async () => {
  const vm = new VideoManager({ logger: logger(), ffmpeg: fakeCameraFfmpeg() });
  try {
    const ok = await vm.findPath({ ip: '10.0.0.5', user: 'admin', password: 'admin', timeoutMs: 3000 });
    assert.equal(ok.ok, true);
    assert.equal(ok.url, 'rtsp://10.0.0.5:554/live/av0', 'the saved address carries no password');
    const bad = await vm.findPath({ ip: '10.0.0.5', user: 'admin', password: 'nope', timeoutMs: 3000 });
    assert.equal(bad.ok, false);
    assert.match(bad.error, /wrong username or password/);
    assert.equal(bad.tried.length, 2, 'stops after the first batch when every answer is 401');
    const shot = await vm.snapshot('rtsp://admin:admin@10.0.0.5:554/other', 3000);
    assert.match(shot.error, /no stream at this path/);
  } finally {
    vm.stop();
  }
});

// ---------------------------------------------------------------------------------------------
// detection output (second ffmpeg output on pipe:3)
// ---------------------------------------------------------------------------------------------

const { RawFrameSplitter, DETECT_FRAME_BYTES } = require('../src/main/video/video');

test('RawFrameSplitter cuts fixed-size frames from arbitrary chunks', () => {
  const s = new RawFrameSplitter(10);
  const stream = Buffer.from(Array.from({ length: 35 }, (_, i) => i));
  const frames = [];
  for (let i = 0; i < stream.length; i += 7) frames.push(...s.push(stream.subarray(i, i + 7)));
  assert.equal(frames.length, 3);
  assert.deepEqual([...frames[1]], [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
});

test('ffmpegArgs with detect adds a letterboxed RGB output on pipe:3 and leaves the normal output as is', () => {
  const plain = ffmpegArgs('rtsp://10.0.0.5/live/av1');
  assert.ok(!plain.includes('pipe:3') && plain.includes('-vf'), 'unchanged when detection is off');
  const d = ffmpegArgs('rtsp://10.0.0.5/live/av1', { detect: true, detectFps: 6, fps: 12, width: 800 });
  assert.ok(d.includes('pipe:3') && d.includes('pipe:1'));
  const graph = d[d.indexOf('-filter_complex') + 1];
  assert.match(graph, /split=2/);
  assert.match(graph, /scale=800:-2,fps=12/);
  assert.match(graph, /fps=6,scale=416:234.*pad=416:416:0:91:color=0x727272/, '16:9 letterbox: bars of 91 px above and below');
  assert.deepEqual(d.slice(d.indexOf('pipe:3') - 6, d.indexOf('pipe:3') + 1).filter((x) => x === 'rawvideo' || x === 'rgb24'), ['rawvideo', 'rgb24']);
});

test('real ffmpeg: one process delivers JPEG pictures AND 416x416 detection frames', { skip: !systemFfmpeg && 'ffmpeg not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-'));
  const clip = path.join(dir, 'clip.mp4');
  execFileSync(systemFfmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=25', '-t', '20', '-pix_fmt', 'yuv420p', clip]);
  const vm = new VideoManager({ logger: logger(), ffmpeg: systemFfmpeg, options: { fps: 10, width: 640, detect: true, detectFps: 8 } });
  const jpegs = [];
  const raws = [];
  vm.on('frame', (id, f) => jpegs.push(f));
  vm.on('detectionFrame', (id, f) => raws.push(f));
  try {
    vm.setDetectionWanted('cam1', true);
    vm.sync([{ id: 'cam1', url: clip, active: true }]);
    await sleep(3500);
    assert.ok(jpegs.length >= 5, `JPEG pictures: ${jpegs.length}`);
    assert.ok(raws.length >= 5, `detection frames: ${raws.length}`);
    assert.equal(raws[0].length, DETECT_FRAME_BYTES);
    // the 16:9 picture is centred with 91 grey rows above and below
    const px = (f, x, y) => [...f.subarray((y * 416 + x) * 3, (y * 416 + x) * 3 + 3)];
    assert.deepEqual(px(raws[2], 200, 10), [114, 114, 114], 'top bar is grey');
    assert.deepEqual(px(raws[2], 200, 405), [114, 114, 114], 'bottom bar is grey');
    assert.notDeepEqual(px(raws[2], 200, 200), [114, 114, 114], 'the picture is in the middle');
    // frames are only copied while tracking wants them
    vm.setDetectionWanted('cam1', false);
    const before = raws.length;
    await sleep(1200);
    assert.equal(raws.length, before, 'no detection frames while nobody tracks');
    assert.ok(jpegs.length > 8, 'the normal picture keeps flowing');
  } finally {
    vm.stop();
  }
});

test('detection output is per camera and only while tracking wants it (other cameras are untouched)', { skip: !systemFfmpeg && 'ffmpeg not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-'));
  const clip = path.join(dir, 'clip.mp4');
  execFileSync(systemFfmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=25', '-t', '20', '-pix_fmt', 'yuv420p', clip]);
  const spawned = [];
  const spy = (cmd, args, opts) => (spawned.push(args.includes('pipe:3') ? 'detect' : 'plain'), require('node:child_process').spawn(cmd, args, opts));
  const vm = new VideoManager({ logger: logger(), ffmpeg: systemFfmpeg, spawnImpl: spy, options: { fps: 10, width: 640, detectAvailable: true, detectFps: 8 } });
  const raws = [];
  vm.on('detectionFrame', (id, f) => raws.push(id));
  try {
    vm.sync([{ id: 'a', url: clip, active: true }, { id: 'b', url: clip, active: true }]);
    await sleep(1500);
    assert.deepEqual(spawned, ['plain', 'plain'], 'nobody tracks: the normal ffmpeg command');
    assert.equal(raws.length, 0);
    vm.setDetectionWanted('a', true); // camera a starts tracking: only its stream restarts
    await sleep(2500);
    assert.deepEqual(spawned, ['plain', 'plain', 'detect']);
    assert.ok(raws.length >= 4 && raws.every((id) => id === 'a'), `detection frames for a only: ${raws.length}`);
    vm.setDetectionWanted('a', false); // back to the plain command
    await sleep(1500);
    assert.equal(spawned.at(-1), 'plain');
  } finally {
    vm.stop();
  }
});
