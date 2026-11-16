'use strict';

/**
 * "After Black": re-frame a camera on the people on stage the moment the lights come back.
 *
 *   operator arms it during a blackout (iPad / Stream Deck / app)
 *     -> the camera goes to its own saved FULL position (wide shot of the stage)
 *     -> the brightness of its video is watched; when it rises clearly above the darkest level
 *        seen since arming, the lights are back
 *     -> after a short settle time (auto-exposure), the person detector looks at a few pictures
 *     -> one Smooth-to-Point move frames EVERYBODY it found, with a margin ("close, but with room")
 *     -> the mode switches itself off
 *
 * If it was armed while the stage was still lit, it first waits for the black, then for the light.
 * Nobody found, or no light for `armTimeoutMs`: it switches off and stays on the full shot.
 *
 * Pure logic + timers: the pictures come from outside (ingestBrightness / ingestPeople), the moves
 * go through the injected `moveTo`, so it runs the same with real cameras, simulated ones and tests.
 */

const { EventEmitter } = require('node:events');
const { fovH, ASPECT } = require('../tracking/fov');
const { silent } = require('../logger');

const TICK_MS = 125; // 8 pictures per second in test mode, and the timeout checks
const SIM_LATENCY_MS = 350; // same pretend video delay as the simulated tracker
const COLLECT_FRAMES = 4; // pictures with people used for the framing (median: one bad detection cannot widen the shot)
const COLLECT_MAX_MS = 1500; // ... or whatever arrived within this time once the first one is in

const DEFAULTS = Object.freeze({
  darkLevel: 0.1, // mean brightness (0 black .. 1 white) under which the picture counts as "black"
  lightRise: 0.08, // the light is back when brightness rises this much above the darkest level seen
  lightFrames: 3, // ... in this many pictures in a row
  settleMs: 700, // then wait this long (auto-exposure, people moving to their marks) before looking
  detectTimeoutMs: 5000, // nobody found after this long: give up, stay on the full shot
  armTimeoutMs: 300000, // no light after this long (5 min): switch off
  toFullMs: 1500, // move to the full position (during the black nobody sees it)
  frameDurationMs: 2500, // the framing move
  frameEasing: 'easeInOutCubic',
  marginPct: 12, // free space kept around the group on each side, % of the picture
  headroomPct: 4, // the group sits this much below the picture centre (room above the heads)
  maxZoomFrac: 0.8, // never zoom in further than this (0 = wide .. 1 = tele): "close, but not too close"
  minPersonHeight: 0.04, // ignore boxes smaller than this fraction of the picture (far away / false alarms)
});

const median = (values) => {
  const v = [...values].sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * Mean brightness (0..1) of a letterboxed RGB detection frame, ignoring the grey padding bars.
 * Samples every `step`-th pixel: plenty for "is the stage lit?" and cheap at 8 frames per second.
 * @param {Buffer|Uint8Array} rgb  size*size*3 bytes
 */
function frameBrightness(rgb, size = 416, aspect = 16 / 9, step = 4) {
  const w = aspect >= 1 ? size : Math.round(size * aspect);
  const h = aspect >= 1 ? Math.round(size / aspect) : size;
  const x0 = Math.floor((size - w) / 2);
  const y0 = Math.floor((size - h) / 2);
  let sum = 0;
  let n = 0;
  for (let y = y0; y < y0 + h; y += step) {
    for (let x = x0; x < x0 + w; x += step) {
      const i = (y * size + x) * 3;
      sum += 0.2126 * rgb[i] + 0.7152 * rgb[i + 1] + 0.0722 * rgb[i + 2];
      n++;
    }
  }
  return n ? sum / n / 255 : 0;
}

/**
 * Where to point so that every person seen fits in the picture with a margin.
 *
 * Each picture's boxes are turned into WORLD angles with the camera pose at that picture (same
 * trick as the tracker), the group's edges are taken per picture, and the median of each edge over
 * the pictures is used, so one false detection or one missed person does not decide the shot.
 *
 * @param {Array<{people:Array<{x,y,w,h}>, pose:{panDeg,tiltDeg,zoomFrac}}>} frames
 * @param {{fovWideDeg:number, fovTeleDeg:number, marginPct:number, headroomPct:number, maxZoomFrac:number}} opts
 * @returns {null | {panDeg, tiltDeg, zoomFrac, count, group:{left,right,top,bottom}}}
 */
function groupFraming(frames, opts) {
  const o = { ...DEFAULTS, fovWideDeg: 60, fovTeleDeg: 3.2, ...opts };
  const edges = [];
  for (const f of frames) {
    if (!f.people.length || !f.pose) continue;
    const fh = fovH(f.pose.zoomFrac, o.fovWideDeg, o.fovTeleDeg);
    const fv = fh / ASPECT;
    const e = { left: Infinity, right: -Infinity, top: -Infinity, bottom: Infinity, count: f.people.length };
    for (const p of f.people) {
      e.left = Math.min(e.left, f.pose.panDeg + (p.x - 0.5) * fh);
      e.right = Math.max(e.right, f.pose.panDeg + (p.x + p.w - 0.5) * fh);
      e.top = Math.max(e.top, f.pose.tiltDeg - (p.y - 0.5) * fv);
      e.bottom = Math.min(e.bottom, f.pose.tiltDeg - (p.y + p.h - 0.5) * fv);
    }
    edges.push(e);
  }
  if (!edges.length) return null;
  const group = {
    left: median(edges.map((e) => e.left)),
    right: median(edges.map((e) => e.right)),
    top: median(edges.map((e) => e.top)),
    bottom: median(edges.map((e) => e.bottom)),
  };
  const fill = clamp(1 - (2 * o.marginPct) / 100, 0.2, 1);
  const widthDeg = group.right - group.left;
  const heightDeg = group.top - group.bottom;
  const minFov = fovH(o.maxZoomFrac, o.fovWideDeg, o.fovTeleDeg);
  // horizontal field of view needed for the width, and for the height (via the aspect ratio)
  const needH = Math.max(widthDeg / fill, (heightDeg * ASPECT) / fill, minFov);
  const fh = Math.min(o.fovWideDeg, needH);
  const zoomFrac = clamp(Math.log(fh / o.fovWideDeg) / Math.log(o.fovTeleDeg / o.fovWideDeg), 0, 1);
  const fv = fh / ASPECT;
  return {
    panDeg: (group.left + group.right) / 2,
    // pointing a little ABOVE the group's centre puts the group a little below the picture centre
    tiltDeg: (group.top + group.bottom) / 2 + (o.headroomPct / 100) * fv,
    zoomFrac,
    count: Math.round(median(edges.map((e) => e.count))),
    group,
  };
}

const PHASE_LABEL = {
  'going-full': 'going to the full shot',
  'waiting-dark': 'waiting for the black',
  'waiting-light': 'waiting for the light',
  detecting: 'light is back – finding people',
  framing: 'framing',
};

class AfterBlackManager extends EventEmitter {
  /**
   * @param {{getCamera:(id:string)=>object|undefined, getSettings:()=>object,
   *          getFull:(id:string)=>({pan,tilt,zoom}|null),
   *          moveTo:(cameraId:string, target:{pan,tilt,zoom}, opts:{durationMs,easing,label})=>Promise<{done:Promise}>,
   *          cancelMove?:(cameraId:string)=>void, world?:{detect:Function, lights?:boolean}, worldStart?:()=>number,
   *          now?:()=>number, logger?:object}} deps
   */
  constructor({ getCamera, getSettings, getFull, moveTo, cancelMove = () => {}, world = null, worldStart = () => 0, now = () => performance.now(), logger = silent }) {
    super();
    this.getCamera = getCamera;
    this.getSettings = getSettings;
    this.getFull = getFull;
    this.moveTo = moveTo;
    this.cancelMove = cancelMove;
    this.world = world;
    this.worldStart = worldStart;
    this.now = now;
    this.log = logger.scope('afterblack');
    this.sessions = new Map();
    this.last = new Map(); // cameraId -> {result, text, at}: what happened the last time (shown on the iPad)
    this.timer = null;
  }

  settings() {
    return { ...DEFAULTS, ...(this.getSettings() || {}) };
  }

  isActive(cameraId) {
    return this.sessions.has(cameraId);
  }

  status(cameraId) {
    const s = this.sessions.get(cameraId);
    const last = this.last.get(cameraId) || null;
    if (!s) return { on: false, last };
    const phase = s.phase === 'waiting' ? (s.sawDark ? 'waiting-light' : 'waiting-dark') : s.phase;
    return {
      on: true,
      phase,
      label: PHASE_LABEL[phase] || phase,
      brightness: s.brightness === null ? null : Math.round(s.brightness * 1000) / 1000,
      darkest: Number.isFinite(s.minLuma) ? Math.round(s.minLuma * 1000) / 1000 : null,
      people: s.peopleSeen,
      sinceMs: Math.round(this.now() - s.armedAt),
      last,
    };
  }

  /** Arm After Black on one camera. Throws if the camera has no saved full position. */
  arm(cameraId) {
    const camera = this.getCamera(cameraId);
    if (!camera) throw new Error(`unknown camera "${cameraId}"`);
    const full = this.getFull(cameraId);
    if (!full) throw new Error(`${camera.config.name} has no FULL position yet – frame the full shot and press "Save full" first`);
    if (this.sessions.has(cameraId)) this.cancel(cameraId, 're-armed');
    const s = {
      cameraId,
      camera,
      phase: 'going-full',
      armedAt: this.now(),
      fullDone: false,
      sawDark: false,
      minLuma: Infinity,
      brightness: null,
      lightCount: 0,
      lightAt: null,
      lookFrom: null,
      frames: [],
      firstFrameAt: null,
      peopleSeen: 0,
      prevPoll: camera.config.pollIntervalMs,
      token: Symbol(cameraId),
    };
    this.sessions.set(cameraId, s);
    camera.setPollInterval(100); // fresh poses: the people's angles are computed from them
    this.emit('wanted', cameraId, true);
    this.log.info(`${cameraId}: After Black armed – going to the full position`);
    const cfg = this.settings();
    this._move(s, full, { durationMs: cfg.toFullMs, easing: 'easeInOutSine', label: 'After Black: full' }, () => {
      s.fullDone = true;
      if (s.phase === 'going-full') s.phase = 'waiting';
      this._maybeLook(s);
      this.emit('change', cameraId);
    });
    this._ensureTimer();
    this.emit('change', cameraId);
    return this.status(cameraId);
  }

  /**
   * Switch off. `result` is remembered for the UI ('cancelled', 'framed', 'nobody', 'timeout', ...).
   * @returns {boolean} whether it was on
   */
  cancel(cameraId, reason = 'cancelled', { result = 'cancelled', automatic = false, stopMove = false } = {}) {
    const s = this.sessions.get(cameraId);
    if (!s) return false;
    this.sessions.delete(cameraId);
    s.camera.setPollInterval(s.prevPoll);
    if (stopMove) this.cancelMove(cameraId);
    this.emit('wanted', cameraId, false);
    this.last.set(cameraId, { result, text: reason, at: Date.now() });
    this.log.info(`${cameraId}: After Black off (${reason})`);
    if (automatic) this.emit('finished', { camera: cameraId, result, text: reason });
    if (!this.sessions.size) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.emit('change', cameraId);
    return true;
  }

  cancelAll(reason) {
    for (const id of [...this.sessions.keys()]) this.cancel(id, reason);
  }

  /** Mean brightness of a picture (0..1). `t` = when it was taken. */
  ingestBrightness(cameraId, value, t = this.now()) {
    const s = this.sessions.get(cameraId);
    if (!s || !Number.isFinite(value)) return;
    s.brightness = value;
    if (s.lightAt !== null) return;
    const cfg = this.settings();
    s.minLuma = Math.min(s.minLuma, value);
    if (value < cfg.darkLevel) {
      if (!s.sawDark) this.log.info(`${cameraId}: black detected (brightness ${value.toFixed(2)})`);
      s.sawDark = true;
      s.lightCount = 0;
    } else if (s.sawDark && value >= s.minLuma + cfg.lightRise) {
      s.lightCount++;
      if (s.lightCount >= cfg.lightFrames) {
        s.lightAt = t;
        this.log.info(`${cameraId}: light is back (brightness ${s.minLuma.toFixed(2)} -> ${value.toFixed(2)})`);
        this._maybeLook(s);
      }
    } else {
      s.lightCount = 0;
    }
    this.emit('change', cameraId);
  }

  /** From the real detector: people in a picture that arrived at `tArrival` (taken videoLatencyMs earlier). */
  ingestDetected(cameraId, people, tArrival) {
    const s = this.sessions.get(cameraId);
    if (!s) return;
    this.ingestPeople(cameraId, people, tArrival - s.camera.config.tracking.videoLatencyMs);
  }

  /** People found in a picture taken at `tFrame` (boxes as fractions of the picture). */
  ingestPeople(cameraId, people, tFrame) {
    const s = this.sessions.get(cameraId);
    if (!s || s.phase !== 'detecting' || tFrame < s.lookFrom) return;
    const cfg = this.settings();
    const pose = s.camera.poses.at(tFrame);
    const usable = people.filter((p) => p.h >= cfg.minPersonHeight);
    if (!pose || !usable.length) return;
    s.frames.push({ people: usable, pose });
    s.peopleSeen = Math.max(s.peopleSeen, usable.length);
    if (s.firstFrameAt === null) s.firstFrameAt = this.now();
    if (s.frames.length >= COLLECT_FRAMES) this._frame(s);
    else this.emit('change', cameraId);
  }

  // ----- internals ----------------------------------------------------------------------------

  /** Start a move; `then` runs when it completes (not when it was replaced or cancelled). */
  _move(s, target, opts, then) {
    Promise.resolve()
      .then(() => this.moveTo(s.cameraId, target, opts))
      .then((info) => info.done)
      .then((r) => {
        if (this.sessions.get(s.cameraId)?.token !== s.token) return;
        if (r && r.status && r.status !== 'completed') {
          this.cancel(s.cameraId, `the move was interrupted (${r.status})`, { result: 'cancelled', automatic: true });
          return;
        }
        then();
      })
      .catch((e) => {
        if (this.sessions.get(s.cameraId)?.token === s.token) this.cancel(s.cameraId, `move failed: ${e.message}`, { result: 'error', automatic: true });
      });
  }

  /** Light back AND the camera on its full shot: start looking for people (after the settle time). */
  _maybeLook(s) {
    if (s.phase === 'detecting' || s.phase === 'framing') return;
    if (s.lightAt === null || !s.fullDone) return;
    s.phase = 'detecting';
    s.lookFrom = Math.max(s.lightAt, this.now() - 50) + this.settings().settleMs;
    s.frames = [];
    s.firstFrameAt = null;
    this.emit('change', s.cameraId);
  }

  _frame(s) {
    const cam = s.camera.config;
    const cfg = this.settings();
    const f = groupFraming(s.frames, { ...cfg, fovWideDeg: cam.motion.fovWideDeg, fovTeleDeg: cam.motion.fovTeleDeg });
    if (!f) return this.cancel(s.cameraId, 'nobody found – staying on the full shot', { result: 'nobody', automatic: true });
    const [zlo, zhi] = cam.limits.zoom;
    const target = {
      pan: Math.round(clamp(f.panDeg * cam.motion.panUnitsPerDegree, ...cam.limits.pan)),
      tilt: Math.round(clamp(f.tiltDeg * cam.motion.tiltUnitsPerDegree, ...cam.limits.tilt)),
      zoom: Math.round(zlo + f.zoomFrac * (zhi - zlo)),
    };
    s.phase = 'framing';
    s.peopleSeen = f.count;
    this.log.info(`${s.cameraId}: framing ${f.count} ${f.count === 1 ? 'person' : 'people'} (pan ${f.panDeg.toFixed(1)}°, tilt ${f.tiltDeg.toFixed(1)}°, zoom ${(f.zoomFrac * 100).toFixed(0)} %)`);
    this.emit('change', s.cameraId);
    this._move(s, target, { durationMs: cfg.frameDurationMs, easing: cfg.frameEasing, label: 'After Black' }, () => {
      this.cancel(s.cameraId, `framed ${f.count} ${f.count === 1 ? 'person' : 'people'}`, { result: 'framed', automatic: true });
    });
    return undefined;
  }

  _ensureTimer() {
    if (this.timer) return;
    this.timer = setInterval(() => this._tick(), TICK_MS);
    this.timer.unref?.();
  }

  _tick() {
    const tNow = this.now();
    const cfg = this.settings();
    for (const s of [...this.sessions.values()]) {
      if (s.camera.config.simulate) this._simulate(s, tNow);
      if (!this.sessions.has(s.cameraId)) continue;
      if (s.phase === 'detecting') {
        if (s.firstFrameAt !== null && tNow - s.firstFrameAt > COLLECT_MAX_MS) this._frame(s);
        else if (tNow - s.lookFrom > cfg.detectTimeoutMs) this.cancel(s.cameraId, 'nobody found – staying on the full shot', { result: 'nobody', automatic: true });
      } else if (s.phase !== 'framing' && tNow - s.armedAt > cfg.armTimeoutMs) {
        this.cancel(s.cameraId, `no light after ${Math.round(cfg.armTimeoutMs / 60000)} min`, { result: 'timeout', automatic: true });
      }
    }
  }

  /** Test mode: brightness from the simulated studio lights, people from the simulated studio. */
  _simulate(s, tNow) {
    if (!this.world) return;
    const tFrame = tNow - SIM_LATENCY_MS;
    const lit = this.world.lights !== false;
    this.ingestBrightness(s.cameraId, (lit ? 0.42 : 0.03) + (Math.random() - 0.5) * 0.01, tFrame);
    if (!lit || s.phase !== 'detecting') return;
    const pose = s.camera.poses.at(tFrame);
    if (!pose) return;
    const m = s.camera.config.motion;
    const people = this.world
      .detect(pose, (tFrame - this.worldStart()) / 1000, { noise: 0.004, dropout: 0.02, wide: m.fovWideDeg, tele: m.fovTeleDeg })
      .filter((p) => p.score >= s.camera.config.tracking.minScore)
      .map(({ truthId, ...box }) => box);
    this.ingestPeople(s.cameraId, people, tFrame);
  }

  shutdown() {
    clearInterval(this.timer);
    this.timer = null;
    this.cancelAll('shutdown');
  }
}

module.exports = { AfterBlackManager, groupFraming, frameBrightness, DEFAULTS: DEFAULTS };
