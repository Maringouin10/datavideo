'use strict';

/**
 * Person tracking for the cameras: one "session" per camera that is being followed.
 *
 *   people (from the detector, or the simulated studio)
 *     -> PersonTracker (stable ids) -> TargetSelector (who?) -> FollowController (how fast?)
 *     -> camera.trackDrive()
 *
 * Safety rules, all enforced here:
 *   - no pictures for 1 s  -> the camera is told to coast / zoom out / stop (never "keep going")
 *   - the camera's own dead-man timer stops it if THIS code stops talking
 *   - any manual action (joystick, scene, home, preset, STOP) ends tracking first
 */

const { EventEmitter } = require('node:events');
const { PersonTracker, TargetSelector, boxOf } = require('./tracker');
const { FollowController, FRAMING } = require('./follow');
const { SimWorld } = require('../sim/world');
const { fovH } = require('./fov');
const { silent } = require('../logger');

const SIM_INTERVAL_MS = 125; // 8 pictures per second, like the real detector
const SIM_LATENCY_MS = 350; // simulated video + inference delay, so test mode behaves like the real thing
const POLL_WHILE_TRACKING_MS = 100;
const STALL_MS = 4000; // driving flat out this long without the person getting closer to the centre = something is wrong
const FROZEN_FRAMES = 8; // practically unchanged results this many frames in a row, while we are driving: the picture is frozen
const FROZEN_TOLERANCE = 0.0012; // 'unchanged' = every box coordinate moved less than 0.12 % of the picture (live noise is several times that)
const FROZEN_STOP_MS = 3000; // ... and still frozen after this long: tracking switches itself off
const STALL_TRAVEL_DEG = 40; // ... or having turned this far (a real chase brings the person to the centre long before)

class TrackingManager extends EventEmitter {
  /**
   * @param {{getCamera:(id:string)=>object|undefined, logger?:object, now?:()=>number, world?:SimWorld}} deps
   */
  constructor({ getCamera, logger = silent, now = () => performance.now(), world = new SimWorld() }) {
    super();
    this.getCamera = getCamera;
    this.log = logger.scope('track');
    this.now = now;
    this.world = world;
    this.worldStart = now();
    this.sessions = new Map();
    this.timer = null;
  }

  /** Simulated people as the camera sees them (for the drawn studio view). */
  simPeople() {
    return this.world.snapshot((this.now() - this.worldStart) / 1000);
  }

  isTracking(cameraId) {
    return this.sessions.has(cameraId);
  }

  /** For the UI / API. */
  status(cameraId) {
    const s = this.sessions.get(cameraId);
    if (!s) return { on: false };
    return {
      on: true,
      status: s.status,
      framing: s.follow.cfg.framing,
      locked: s.selector.lockId !== null,
      lockLost: s.selector.lockLost,
      targetId: s.targetId,
      people: s.people,
      source: s.source,
    };
  }

  /**
   * Start following a person with this camera.
   * @param {string} cameraId
   * @param {{framing?:string, lockId?:number|null}} [opts]
   */
  start(cameraId, { framing } = {}) {
    const camera = this.getCamera(cameraId);
    if (!camera) throw new Error(`unknown camera "${cameraId}"`);
    if (this.sessions.has(cameraId)) {
      if (framing) this.setFraming(cameraId, framing);
      return this.status(cameraId);
    }
    const tk = camera.config.tracking;
    const m = camera.config.motion;
    const session = {
      cameraId,
      camera,
      source: camera.config.simulate ? 'sim' : 'video',
      tracker: new PersonTracker({ maxMissedMs: tk.lostTimeoutMs }),
      selector: new TargetSelector(),
      follow: new FollowController({
        responseSeconds: tk.responseSeconds,
        leadSeconds: tk.leadSeconds,
        deadbandPct: tk.deadbandPct,
        maxPanDegPerSec: tk.maxPanDegPerSec,
        maxTiltDegPerSec: tk.maxTiltDegPerSec,
        aimY: tk.aimY,
        aimHeight: tk.aimHeight,
        framing: framing || tk.framing,
        fovWideDeg: m.fovWideDeg,
        fovTeleDeg: m.fovTeleDeg,
        lostTimeoutMs: tk.lostTimeoutMs,
        autoZoomOut: tk.autoZoomOut,
      }),
      status: 'searching',
      targetId: null,
      people: [],
      lastIngest: this.now(),
      lastPeople: null,
      sameCount: 0,
      frozenSince: null,
      prevPoll: camera.config.pollIntervalMs,
      latencyMs: tk.videoLatencyMs,
    };
    camera.setPollInterval(POLL_WHILE_TRACKING_MS); // fresh readings of where the camera points
    this.sessions.set(cameraId, session);
    this.emit('wanted', cameraId, true);
    this.log.info(`${cameraId}: following a person (${session.source})`);
    this._ensureTimer();
    this.emit('change', cameraId);
    return this.status(cameraId);
  }

  /** @param {string} reason shown in the log: 'user', 'manual control', 'scene', ... */
  stop(cameraId, reason = 'user', { automatic = false } = {}) {
    const s = this.sessions.get(cameraId);
    if (!s) return false;
    this.sessions.delete(cameraId);
    s.camera.setPollInterval(s.prevPoll);
    s.camera.stopMotion(); // the head must not keep moving with the last command
    this.emit('wanted', cameraId, false);
    this.emit('boxes', { camera: cameraId, boxes: [], status: 'off' });
    this.log.info(`${cameraId}: tracking off (${reason})`);
    if (automatic) this.emit('stopped', { camera: cameraId, reason });
    if (!this.sessions.size) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.emit('change', cameraId);
    return true;
  }

  stopAll(reason) {
    for (const id of [...this.sessions.keys()]) this.stop(id, reason);
  }

  /** Follow this particular person (id from the boxes shown in the UI), or null for automatic. */
  lock(cameraId, trackId) {
    const s = this.sessions.get(cameraId);
    if (!s) throw new Error('tracking is not on for this camera');
    if (trackId === null || trackId === undefined) s.selector.unlock();
    else s.selector.lock(Number(trackId));
    this.emit('change', cameraId);
  }

  setFraming(cameraId, framing) {
    const s = this.sessions.get(cameraId);
    if (!s) throw new Error('tracking is not on for this camera');
    if (!(framing in FRAMING)) throw new Error(`unknown framing "${framing}" (keep, wide, medium, close)`);
    s.follow.setFraming(framing);
    this.emit('change', cameraId);
  }

  /**
   * A picture was analysed.
   * @param {string} cameraId
   * @param {{x:number,y:number,w:number,h:number,score:number}[]} people  boxes as fractions of the picture
   * @param {number} tFrame  when the picture was TAKEN (same clock as `now()`)
   */
  ingest(cameraId, people, tFrame) {
    const s = this.sessions.get(cameraId);
    if (!s) return;
    const tNow = this.now();
    s.lastIngest = tNow;
    if (this._frozen(s, people, tNow)) {
      // The same picture again and again while the camera is supposed to be turning: a stalled stream
      // (ffmpeg repeats the last frame). Do not steer on it: stop the camera, and give up if it persists.
      s.status = 'lost';
      s.camera.trackDrive({ panDegPerSec: 0, tiltDegPerSec: 0, zoomDir: 0, zoomLevel: 0 });
      this.emit('boxes', { camera: cameraId, boxes: s.people, status: 'lost', locked: s.selector.lockId !== null, t: tNow });
      if (tNow - s.frozenSince > FROZEN_STOP_MS) this.stop(cameraId, 'the video picture is frozen', { automatic: true });
      return;
    }
    const poseFrame = s.camera.poses.at(tFrame);
    const poseNow = s.camera.poseNow();
    const tracks = s.tracker.update(people, tFrame);
    const pick = s.selector.choose(tracks, tFrame);
    s.targetId = pick.target ? pick.target.id : null;

    let cmd;
    if (pick.target && pick.visible && poseFrame && poseNow) {
      cmd = s.follow.update({ target: pick.target, poseFrame, poseNow, tFrame, tNow });
    } else {
      cmd = s.follow.idle(tNow, poseNow);
    }
    s.status = cmd.status;
    s.camera.trackDrive(cmd);
    if (this._stalled(s, cmd, pick, poseNow, tNow)) {
      this.stop(cameraId, 'the picture does not follow the camera (frozen video, or the person is out of range)', { automatic: true });
      return;
    }

    s.people = tracks.map((t) => ({ id: t.id, ...boxOf(t), target: pick.target ? t.id === pick.target.id : false, visible: t.lastSeen === tFrame }));
    this.emit('boxes', { camera: cameraId, boxes: s.people, status: s.status, locked: s.selector.lockId !== null, t: tNow });
    this.emit('change', cameraId);
  }

  /**
   * A live picture always changes a little (sensor noise, the person's own movement) and changes a LOT
   * while the camera turns. A frozen stream repeats the same frame, so the detector returns practically
   * the same boxes every time (video compression leaves differences of ~0.0002). Only judged while we
   * are driving the camera: that is when "nothing changes" is impossible.
   */
  _frozen(s, people, tNow) {
    const prev = s.lastPeople;
    s.lastPeople = people;
    const same = prev && people.length > 0 && people.length === prev.length
      && people.every((p, i) => Math.max(Math.abs(p.x - prev[i].x), Math.abs(p.y - prev[i].y), Math.abs(p.w - prev[i].w), Math.abs(p.h - prev[i].h)) < FROZEN_TOLERANCE);
    if (!same) {
      s.sameCount = 0;
      s.frozenSince = null;
      return false;
    }
    s.sameCount++;
    const c = s.follow.lastCmd;
    const driving = Math.abs(c.panDegPerSec) > 1 || Math.abs(c.tiltDegPerSec) > 1 || c.zoomDir !== 0;
    if (s.frozenSince === null && s.sameCount >= FROZEN_FRAMES && driving) s.frozenSince = tNow;
    return s.frozenSince !== null; // sticky until a different picture arrives
  }

  /**
   * Backup safety net: the camera is driven at (nearly) its fastest for STALL_MS and the person is no closer
   * to the centre. A person cannot outrun the speed limit for seconds, so the picture must be frozen
   * (stale stream) or the person is beyond the camera's range: stop instead of running to the end stop.
   */
  _stalled(s, cmd, pick, poseNow, tNow) {
    const tk = s.camera.config.tracking;
    const m = s.camera.config.motion;
    const cap = Math.min(tk.maxPanDegPerSec, 1.2 * fovH(poseNow ? poseNow.zoomFrac : 0, m.fovWideDeg, m.fovTeleDeg));
    if (cmd.status !== 'tracking' || !pick.target || Math.abs(cmd.panDegPerSec) < 0.9 * cap) {
      s.sat = null;
      return false;
    }
    const offset = Math.abs(pick.target.cx - 0.5);
    const pan = poseNow ? poseNow.panDeg : 0;
    if (!s.sat) {
      s.sat = { since: tNow, offset, pan };
      return false;
    }
    const travelled = Math.abs(pan - s.sat.pan);
    if (tNow - s.sat.since < STALL_MS && travelled < STALL_TRAVEL_DEG) return false;
    if (offset > 0.75 * s.sat.offset) return true; // turned a long way / a long time, and hardly any closer
    s.sat = { since: tNow, offset, pan }; // it IS closing in: keep watching
    return false;
  }

  /** From the real detector: a picture arrived at `tArrival`; it was taken `videoLatencyMs` earlier. */
  ingestDetected(cameraId, people, tArrival) {
    const s = this.sessions.get(cameraId);
    if (!s) return;
    this.ingest(cameraId, people, tArrival - s.latencyMs);
  }

  // ----- timers -------------------------------------------------------------------------------

  _ensureTimer() {
    if (this.timer) return;
    this.timer = setInterval(() => this._tick(), SIM_INTERVAL_MS);
    this.timer.unref?.();
  }

  _tick() {
    const tNow = this.now();
    for (const s of [...this.sessions.values()]) {
      if (s.source === 'sim') {
        this._simulate(s, tNow);
        continue;
      }
      // watchdog: pictures stopped (video lost, detector busy/crashed): do not leave the camera running
      if (tNow - s.lastIngest > 1000) {
        const cmd = s.follow.idle(tNow, s.camera.poseNow());
        s.status = cmd.status === 'lost' ? 'lost' : 'searching';
        s.camera.trackDrive(cmd);
        this.emit('change', s.cameraId);
      }
    }
  }

  /** Simulated camera: the "detector" is the drawn studio, seen with the same delay a real one has. */
  _simulate(s, tNow) {
    const tFrame = tNow - SIM_LATENCY_MS;
    const pose = s.camera.poses.at(tFrame);
    if (!pose) return;
    const tk = s.camera.config.tracking;
    const people = this.world.lights === false ? [] : this.world
      .detect(pose, (tFrame - this.worldStart) / 1000, { noise: 0.008, dropout: 0.03, wide: s.camera.config.motion.fovWideDeg, tele: s.camera.config.motion.fovTeleDeg })
      .filter((p) => p.score >= tk.minScore)
      .map(({ truthId, ...box }) => box);
    // pretend the picture arrives SIM_LATENCY_MS after it was taken
    this.ingest(s.cameraId, people, tFrame);
  }

  shutdown() {
    clearInterval(this.timer);
    this.timer = null;
    this.stopAll('shutdown');
  }
}

module.exports = { TrackingManager };
