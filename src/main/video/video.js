'use strict';

/**
 * Live camera video (RTSP) for the UI.
 *
 * Chromium cannot play RTSP, so each camera gets one ffmpeg process that reads the stream and
 * re-encodes it as a sequence of small JPEG images on its stdout ("MJPEG over a pipe"). We cut
 * that byte stream into frames and emit them; the UI draws them on a canvas. Latency is
 * typically 150–400 ms – fine for framing shots, not a replacement for a broadcast monitor.
 *
 * Robustness: a stream that stops delivering frames is restarted (with back-off), so a camera
 * reboot or a network glitch heals by itself.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');

const SOI = Buffer.from([0xff, 0xd8]); // JPEG start of image
const EOI = Buffer.from([0xff, 0xd9]); // JPEG end of image
const MAX_FRAME = 4 * 1024 * 1024;

/** Cuts a byte stream of concatenated JPEGs into whole images. */
class JpegSplitter {
  constructor() {
    this.buf = Buffer.alloc(0);
  }

  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const frames = [];
    for (;;) {
      const start = this.buf.indexOf(SOI);
      if (start < 0) {
        this.buf = Buffer.alloc(0);
        break;
      }
      // Inside JPEG entropy data 0xFF is always escaped (FF 00), so FF D9 only marks the end.
      const end = this.buf.indexOf(EOI, start + 2);
      if (end < 0) {
        this.buf = this.buf.subarray(start);
        if (this.buf.length > MAX_FRAME) this.buf = Buffer.alloc(0); // corrupt stream: resync
        break;
      }
      frames.push(Buffer.from(this.buf.subarray(start, end + 2)));
      this.buf = this.buf.subarray(end + 2);
    }
    return frames;
  }
}

/**
 * The address actually given to ffmpeg: the camera's video URL with its login inserted
 * (rtsp://user:password@host/...). Special characters are percent-encoded – an "@" or ":" in a
 * password would otherwise break the address. A login already written in the URL is kept.
 */
function buildVideoUrl({ videoUrl = '', videoUser = '', videoPassword = '' } = {}) {
  const url = String(videoUrl).trim();
  if (!url || !videoUser) return url;
  const m = /^([a-z][a-z0-9+.-]*:\/\/)([^/]*)(.*)$/i.exec(url);
  if (!m || m[2].includes('@')) return url;
  return `${m[1]}${encodeURIComponent(videoUser)}:${encodeURIComponent(videoPassword)}@${m[2]}${m[3]}`;
}

/** Turn ffmpeg's terse errors into something an operator can act on. */
function explainError(text, platform = process.platform) {
  const t = String(text).trim();
  const raw = ` [ffmpeg: ${t.slice(0, 160)}]`;
  if (/401|unauthori[sz]ed/i.test(t)) return `wrong username or password (the camera answered 401 Unauthorized)${raw}`;
  if (/404|not found/i.test(t)) return `the camera has no stream at this path (404) – try “Find path”${raw}`;
  if (/connection refused/i.test(t)) return `the camera refuses RTSP on this port – check the port (usually 554) and that RTSP is enabled${raw}`;
  if (/no route to host/i.test(t) && platform === 'darwin') {
    // macOS answers "No route to host" when an app has not been allowed onto the local network
    return `macOS blocked the connection – allow it in System Settings → Privacy & Security → Local Network (PTZ Director ON), then restart the app${raw}`;
  }
  if (/timed? ?out|no route|unreachable|host is down/i.test(t)) return `camera not reachable on the network – check the IP address${raw}`;
  if (/invalid data found|could not find codec|unsupported/i.test(t)) return `the stream could not be decoded${raw}`;
  return t;
}

/**
 * Usual RTSP paths of PTZ cameras, tried by "Find path". Datavideo cameras use live/av0 (main
 * stream) and live/av1 (lighter secondary stream, preferred for the preview) – seen on a PTC-140.
 */
const COMMON_RTSP_PATHS = Object.freeze([
  '/live/av1', '/live/av0', '/1', '/stream1', '/live', '/h264', '/live/main', '/11', '/ch01', '/live/ch00_0',
  '/media/video1', '/2', '/stream0', '/video1', '/av0_0',
]);

/** Hide the password in rtsp://user:pass@host/... for logs and the UI. */
function maskUrl(url) {
  return String(url).replace(/(\/\/[^:/@]+:)[^@/]*@/, '$1•••@');
}

/**
 * Locate ffmpeg: explicit setting, then the copy bundled with the installer (or, from source,
 * the one npm installed in node_modules/ffmpeg-static), then the usual
 * Homebrew / system locations, then PATH.
 */
function findFfmpeg({ configured, resourcesPath, sourceRoot, env = process.env, platform = process.platform } = {}) {
  const exe = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [
    configured,
    env.PTZ_FFMPEG,
    resourcesPath && path.join(resourcesPath, 'ffmpeg', exe),
    // running from source: the copy "npm install" put in node_modules (ffmpeg-static)
    sourceRoot && path.join(sourceRoot, 'node_modules', 'ffmpeg-static', exe),
    ...(platform === 'darwin' ? ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'] : []),
    ...(platform === 'linux' ? ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg'] : []),
    ...String(env.PATH || '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, exe)),
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      if (fs.statSync(c).isFile()) return c;
    } catch {
      /* try the next one */
    }
  }
  return null;
}

/** Size of one detection frame: 416x416 RGB (what the person detector expects). */
const DETECT_SIZE = 416;
const DETECT_FRAME_BYTES = DETECT_SIZE * DETECT_SIZE * 3;

/**
 * ffmpeg arguments: low-latency input, scaled MJPEG frames on stdout (for the picture shown in
 * the app) and – when `detect` is on – a second output on pipe:3 with small letterboxed RGB frames
 * for the person detector. One process, one RTSP session: cameras only accept a few.
 */
function ffmpegArgs(url, { fps = 15, width = 960, quality = 6, detect = false, detectFps = 8, aspect = 16 / 9 } = {}) {
  const input = [];
  if (/^file:|^\//i.test(url)) {
    // files (demo / tests): play in real time and loop. The low-latency flags below are for
    // live streams only – combined with -re they make ffmpeg output nothing.
    input.push('-re', '-stream_loop', '-1');
  } else {
    input.push('-fflags', 'nobuffer', '-flags', 'low_delay', '-probesize', '500000', '-analyzeduration', '1000000');
    // TCP avoids smeared frames on Wi-Fi/busy networks; -timeout is in microseconds.
    if (/^rtsps?:\/\//i.test(url)) input.push('-rtsp_transport', 'tcp', '-timeout', '5000000');
  }
  const head = ['-hide_banner', '-loglevel', 'error', '-nostdin', ...input, '-i', url];
  if (!detect) {
    return [...head, '-an', '-vf', `scale=${width}:-2`, '-r', String(fps), '-q:v', String(quality), '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'];
  }
  // letterbox: the frame (aspect w:h) is scaled to fit the square; grey bars (114, as YOLOX trains) fill the rest
  const w = aspect >= 1 ? DETECT_SIZE : Math.round(DETECT_SIZE * aspect);
  const h = aspect >= 1 ? Math.round(DETECT_SIZE / aspect) : DETECT_SIZE;
  const padX = Math.floor((DETECT_SIZE - w) / 2);
  const padY = Math.floor((DETECT_SIZE - h) / 2);
  const graph =
    `[0:v]split=2[a][b];` +
    `[a]scale=${width}:-2,fps=${fps}[v];` +
    `[b]fps=${detectFps},scale=${w}:${h}:flags=bilinear,pad=${DETECT_SIZE}:${DETECT_SIZE}:${padX}:${padY}:color=0x727272[d]`;
  return [
    ...head,
    '-filter_complex', graph,
    '-map', '[v]', '-an', '-q:v', String(quality), '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
    '-map', '[d]', '-an', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:3',
  ];
}

/** Cuts a byte stream of fixed-size raw frames. */
class RawFrameSplitter {
  constructor(frameBytes) {
    this.size = frameBytes;
    this.chunks = [];
    this.have = 0;
  }

  push(chunk) {
    const out = [];
    this.chunks.push(chunk);
    this.have += chunk.length;
    while (this.have >= this.size) {
      const all = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
      out.push(all.subarray(0, this.size));
      const rest = all.subarray(this.size);
      this.chunks = rest.length ? [rest] : [];
      this.have = rest.length;
    }
    return out;
  }
}

class Stream {
  constructor(manager, id, url) {
    this.manager = manager;
    this.id = id;
    this.url = url;
    this.state = 'connecting';
    this.error = null;
    this.frames = 0;
    this.fps = 0;
    this.lastFrameAt = 0;
    this.retryMs = 1000;
    this.stopped = false;
    this.proc = null;
    this.detect = manager.detectFor(id);
    this._start();
  }

  /** Restart ffmpeg with/without the detection output (one camera only, others are not disturbed). */
  restart(detect) {
    this.detect = detect;
    clearTimeout(this.retryTimer);
    const p = this.proc;
    this.proc = null;
    p?.kill('SIGKILL');
    this.retryMs = 1000;
    this._start();
  }

  _start() {
    if (this.stopped) return;
    const m = this.manager;
    this.state = 'connecting';
    this.startedAt = Date.now();
    const splitter = new JpegSplitter();
    let stderr = '';
    let proc;
    try {
      const detect = this.detect;
      proc = m.spawn(m.ffmpeg, ffmpegArgs(this.url, { ...m.options, detect }), { stdio: ['ignore', 'pipe', 'pipe', ...(detect ? ['pipe'] : [])], windowsHide: true });
      if (detect && proc.stdio?.[3]) {
        const raw = new RawFrameSplitter(DETECT_FRAME_BYTES);
        proc.stdio[3].on('data', (chunk) => {
          for (const frame of raw.push(chunk)) {
            // copy only when somebody uses it (tracking on): 3 cameras would otherwise churn ~12 MB/s for nothing
            if (m.wantsDetection(this.id)) m.emit('detectionFrame', this.id, Buffer.from(frame), performance.now());
          }
        });
        proc.stdio[3].on('error', () => {});
      }
    } catch (e) {
      return this._failed(e.message);
    }
    this.proc = proc;
    proc.stdout.on('data', (chunk) => {
      for (const frame of splitter.push(chunk)) {
        this.frames++;
        this.lastFrameAt = Date.now();
        if (this.state !== 'live') {
          this.state = 'live';
          this.error = null;
          this.retryMs = 1000;
          m.log.info(`${this.id}: video live (${maskUrl(this.url)})`);
          m._changed();
        }
        m.emit('frame', this.id, frame);
      }
    });
    proc.stderr.on('data', (d) => {
      stderr = (stderr + d).slice(-2000);
    });
    proc.on('error', (e) => this._failed(e.message));
    proc.on('close', (code) => {
      if (this.proc !== proc) return;
      this.proc = null;
      if (this.stopped) return;
      const last = stderr.trim().split('\n').pop() || `ffmpeg exited (${code})`;
      this._failed(explainError(last.replace(this.url, maskUrl(this.url))));
    });
    return undefined;
  }

  _failed(message) {
    if (this.stopped) return;
    this.state = 'error';
    this.error = message;
    this.manager.log.warn(`${this.id}: video: ${message} – retrying in ${Math.round(this.retryMs / 1000)} s`);
    this.manager._changed();
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this._start(), this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, 15000);
  }

  /** Called every second: frame-rate measurement and the frozen-stream watchdog. */
  check() {
    const now = Date.now();
    this.fps = this.frames;
    this.frames = 0;
    const silentFor = now - Math.max(this.lastFrameAt, this.startedAt || 0);
    if (this.proc && silentFor > this.manager.options.stallMs) {
      this.manager.log.warn(`${this.id}: no video for ${Math.round(silentFor / 1000)} s – reconnecting`);
      const p = this.proc;
      this.proc = null;
      p.kill('SIGKILL');
      this._failed('stream stalled');
    }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    if (this.proc) {
      this.proc.kill('SIGKILL');
      this.proc = null;
    }
  }
}

class VideoManager extends EventEmitter {
  /**
   * @param {{logger:object, ffmpeg?:string|null, spawnImpl?:Function, options?:object}} deps
   *   options: {fps, width, quality, stallMs}
   */
  constructor({ logger, ffmpeg = null, spawnImpl = spawn, options = {} }) {
    super();
    this.log = logger.scope('video');
    this.ffmpeg = ffmpeg;
    this.spawn = spawnImpl;
    this.options = { fps: 15, width: 960, quality: 6, stallMs: 8000, detect: false, detectAvailable: false, detectFps: 8, aspect: 16 / 9, ...options };
    this.streams = new Map(); // id -> Stream
    this.detectionUsers = new Set(); // camera ids whose detection frames are wanted (tracking on)
    this.lastWanted = []; // the last sync() list, to restart streams when options change
    this.timer = setInterval(() => {
      for (const s of this.streams.values()) s.check();
      this._changed();
    }, 1000);
    this.timer.unref?.();
  }

  _changed() {
    this.emit('status');
  }

  wantsDetection(id) {
    return this.detectionUsers.has(id);
  }

  /**
   * Should this camera's ffmpeg also produce detection frames?
   * Only while tracking uses them (and the detector exists), so cameras that are not tracked keep
   * exactly the same ffmpeg command as without tracking. `options.detect` forces it for everybody (tests).
   */
  detectFor(id) {
    return this.options.detect === true || (this.options.detectAvailable === true && this.detectionUsers.has(id));
  }

  /** Tracking switched on/off for a camera: start/stop producing + copying its detection frames. */
  setDetectionWanted(id, on) {
    if (on) this.detectionUsers.add(id);
    else this.detectionUsers.delete(id);
    const s = this.streams.get(id);
    if (s && s.detect !== this.detectFor(id)) s.restart(this.detectFor(id)); // one-second reconnect, this camera only
  }

  /** Change ffmpeg options (e.g. the detector files just became available): streams restart. */
  setOptions(patch) {
    const before = JSON.stringify(this.options);
    Object.assign(this.options, patch);
    if (JSON.stringify(this.options) === before) return;
    for (const s of this.streams.values()) s.stop();
    this.streams.clear();
    this.sync(this.lastWanted);
  }

  /**
   * Make the running streams match the camera list.
   * @param {Array<{id:string, url:string, active:boolean}>} wanted  active=false stops it
   */
  sync(wanted) {
    this.lastWanted = wanted;
    const keep = new Map(wanted.filter((w) => w.active && w.url).map((w) => [w.id, w.url]));
    for (const [id, s] of this.streams) {
      if (keep.get(id) !== s.url) {
        s.stop();
        this.streams.delete(id);
      }
    }
    if (!this.ffmpeg) return;
    for (const [id, url] of keep) if (!this.streams.has(id)) this.streams.set(id, new Stream(this, id, url));
  }

  status() {
    const streams = {};
    for (const [id, s] of this.streams) streams[id] = { state: s.state, error: s.error, fps: s.fps, url: maskUrl(s.url) };
    return { ffmpeg: this.ffmpeg, available: !!this.ffmpeg, streams };
  }

  /**
   * Grab one frame from a URL (the "Test" button in Settings).
   * @returns {Promise<{ok:true, jpeg:Buffer, ms:number}|{ok:false, error:string}>}
   */
  snapshot(url, timeoutMs = 12000) {
    if (!this.ffmpeg) return Promise.resolve({ ok: false, error: 'ffmpeg not found' });
    const started = Date.now();
    return new Promise((resolve) => {
      const proc = this.spawn(this.ffmpeg, ffmpegArgs(url, { ...this.options, fps: 5 }), { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      const splitter = new JpegSplitter();
      let stderr = '';
      let done = false;
      const finish = (r) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        proc.kill('SIGKILL');
        resolve(r);
      };
      const timer = setTimeout(() => finish({ ok: false, error: `no picture within ${timeoutMs / 1000} s` }), timeoutMs);
      proc.stdout.on('data', (c) => {
        const [frame] = splitter.push(c);
        if (frame) finish({ ok: true, jpeg: frame, ms: Date.now() - started });
      });
      proc.stderr.on('data', (d) => (stderr = (stderr + d).slice(-2000)));
      proc.on('error', (e) => finish({ ok: false, error: e.message }));
      proc.on('close', () => finish({ ok: false, error: explainError((stderr.trim().split('\n').pop() || 'ffmpeg exited').replace(url, maskUrl(url))) }));
    });
  }

  /**
   * "Find path": try the usual RTSP paths on a camera, two at a time (cameras accept few
   * simultaneous RTSP sessions), and return the first that delivers a picture.
   * A 401 on every path means the login is wrong, so the search stops early.
   */
  async findPath({ ip, port = 554, user = '', password = '', paths = COMMON_RTSP_PATHS, timeoutMs = 6000 }) {
    if (!this.ffmpeg) return { ok: false, error: 'ffmpeg not found' };
    const tried = [];
    for (let i = 0; i < paths.length; i += 2) {
      const batch = paths.slice(i, i + 2);
      const results = await Promise.all(batch.map(async (p) => {
        const url = `rtsp://${ip}:${port}${p}`;
        const r = await this.snapshot(buildVideoUrl({ videoUrl: url, videoUser: user, videoPassword: password }), timeoutMs);
        return { path: p, url, ...r };
      }));
      tried.push(...results.map((r) => ({ path: r.path, ok: r.ok, error: r.error })));
      const hit = results.find((r) => r.ok);
      if (hit) return { ok: true, url: hit.url, jpeg: hit.jpeg, tried };
      if (results.every((r) => /401/.test(r.error || ''))) {
        return { ok: false, error: 'wrong username or password (the camera answered 401 Unauthorized)', tried };
      }
    }
    return { ok: false, error: 'no usual path answered – copy the RTSP address from the camera\'s web page', tried };
  }

  stop() {
    clearInterval(this.timer);
    for (const s of this.streams.values()) s.stop();
    this.streams.clear();
  }
}

module.exports = { VideoManager, JpegSplitter, RawFrameSplitter, DETECT_FRAME_BYTES, DETECT_SIZE, findFfmpeg, ffmpegArgs, maskUrl, buildVideoUrl, explainError, COMMON_RTSP_PATHS };
