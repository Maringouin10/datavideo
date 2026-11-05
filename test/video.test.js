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
    assert.match(st.error, /Connection refused/);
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
