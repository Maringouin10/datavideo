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
 * Locate ffmpeg: explicit setting, then the copy bundled with the installer, then the usual
 * Homebrew / system locations, then PATH.
 */
function findFfmpeg({ configured, resourcesPath, env = process.env, platform = process.platform } = {}) {
  const exe = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [
    configured,
    env.PTZ_FFMPEG,
    resourcesPath && path.join(resourcesPath, 'ffmpeg', exe),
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

/** ffmpeg arguments: low-latency input, scaled MJPEG frames on stdout. */
function ffmpegArgs(url, { fps = 15, width = 960, quality = 6 } = {}) {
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
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    ...input,
    '-i', url,
    '-an',
    '-vf', `scale=${width}:-2`,
    '-r', String(fps),
    '-q:v', String(quality),
    '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
  ];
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
      proc = m.spawn(m.ffmpeg, ffmpegArgs(this.url, m.options), { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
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
    this.options = { fps: 15, width: 960, quality: 6, stallMs: 8000, ...options };
    this.streams = new Map(); // id -> Stream
    this.timer = setInterval(() => {
      for (const s of this.streams.values()) s.check();
      this._changed();
    }, 1000);
    this.timer.unref?.();
  }

  _changed() {
    this.emit('status');
  }

  /**
   * Make the running streams match the camera list.
   * @param {Array<{id:string, url:string, active:boolean}>} wanted  active=false stops it
   */
  sync(wanted) {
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

module.exports = { VideoManager, JpegSplitter, findFfmpeg, ffmpegArgs, maskUrl, buildVideoUrl, explainError, COMMON_RTSP_PATHS };
