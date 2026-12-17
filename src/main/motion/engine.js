'use strict';

/**
 * Smooth-to-Point motion engine.
 *
 * A "run" moves one or more cameras to new (pan, tilt, zoom) points. All cameras in a run
 * share ONE clock, ONE duration and ONE eased progress value (see trajectory.js), so every
 * axis of every camera starts together and arrives together.
 *
 * How a camera is actually driven
 * -------------------------------
 * VISCA cameras only understand "go to position X at speed index N", not "follow this curve".
 * So the engine acts as a pursuit controller, `tickHz` times per second and per camera:
 *
 *   1. look `lookaheadMs` into the future of the path  -> carrot position
 *   2. command pan/tilt/zoom to move to the carrot
 *   3. choose each axis' speed index from how far the carrot is from "now", so the head
 *      travels at the speed the curve needs at that moment (pan and tilt get different
 *      indexes – that is what keeps them in step on a diagonal move)
 *
 * Because the carrot is always a little ahead the head never decelerates between updates, so the
 * result is one continuous motion instead of a staircase. A final exact position is sent when
 * the curve ends (and once more shortly after, in case a UDP packet was lost).
 */

const { EventEmitter } = require('node:events');
const { getEasing } = require('./easing');
const { createTrajectory, minimumDurationMs } = require('./trajectory');
const { silent } = require('../logger');

const AXES = ['pan', 'tilt', 'zoom'];
/** How often a moving camera is asked for its position (closed-loop tracking). */
const FEEDBACK_INTERVAL_MS = 100;
/** Lag is corrected over this time constant: big enough to stay stable with ~100-300 ms old readings. */
const LAG_TAU_S = 0.4;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
/** Velocity drive: the gap to the curve is closed over this time constant. */
const VELOCITY_TAU_S = 0.35;
/** ... and a steady lag (speed model off) is removed by an integral over this time. */
const VELOCITY_TI_S = 1.2;
/** Speed cap near the end: the remaining distance must take at least this long. */
const VELOCITY_STOP_S = 0.3;

/**
 * VISCA variable zoom has 8 speeds (0..7); speed s is modelled as max * (s + 1) / 8.
 * Returns the nearest level, or -1 when even the slowest one is far too fast (zoom waits).
 */
function zoomLevelFor(unitsPerSec, maxUnitsPerSec, minFraction = 0.5) {
  const step = maxUnitsPerSec / 8;
  if (!(unitsPerSec > 0) || unitsPerSec < step * minFraction) return -1;
  return clamp(Math.round(unitsPerSec / step) - 1, 0, 7);
}

class MotionEngine extends EventEmitter {
  /**
   * @param {{getCamera:(id:string)=>import('../camera/camera').Camera|undefined,
   *          getSettings:()=>object, logger?:object}} deps
   *   getSettings returns config.smooth
   */
  constructor({ getCamera, getSettings, logger = silent }) {
    super();
    this.getCamera = getCamera;
    this.getSettings = getSettings;
    this.log = logger.scope('motion');
    this.runs = new Map(); // runId -> run
    this.moves = new Map(); // cameraId -> move (at most one active move per camera)
    this.nextRunId = 1;
    this.timer = null;
    this.queue = Promise.resolve();
  }

  // ----- public API ---------------------------------------------------------------------------

  /**
   * Start a synchronized move.
   *
   * @param {Array<{camera:string, pan?:number, tilt?:number, zoom?:number, preset?:number}>} targets
   * @param {{durationMs?:number, easing?:string, label?:string, sceneId?:string}} [opts]
   * @returns {Promise<object>} resolves once the move has STARTED, with `done` (a promise that
   *   resolves when it finishes), the effective `durationMs`, and per-camera details/warnings.
   */
  moveTo(targets, opts = {}) {
    // Set-up involves asking the cameras where they are; serialise it so that two quick
    // button presses are applied in the order they arrived.
    const job = this.queue.then(() => this._start(targets, opts));
    this.queue = job.catch(() => {});
    return job;
  }

  /**
   * Stop moves.
   * @param {{cameraIds?:string[], stop?:boolean}} [p]  stop=true also tells the camera to halt
   */
  cancel({ cameraIds = null, stop = true } = {}) {
    const ids = cameraIds || [...this.moves.keys()];
    for (const id of ids) {
      const move = this.moves.get(id);
      if (!move) {
        if (stop) this.getCamera(id)?.stopMotion();
        continue;
      }
      this._dropMove(move, 'cancelled');
      if (stop) move.camera.stopMotion();
    }
  }

  /** Is anything moving? Snapshot for the UI. */
  status() {
    const run = [...this.runs.values()].at(-1);
    if (!run) return { running: false };
    const t = performance.now() - run.t0;
    return {
      running: true,
      runId: run.id,
      label: run.label,
      sceneId: run.sceneId || null,
      progress: run.easing.fn(clamp(t / run.durationMs, 0, 1)),
      elapsedMs: Math.max(0, Math.round(t)),
      durationMs: run.durationMs,
      requestedMs: run.requestedMs,
      limitedBy: run.limitedBy,
      cameras: [...run.moves.keys()],
    };
  }

  isMoving(cameraId) {
    return this.moves.has(cameraId);
  }

  /** Final destination of a camera's running move (all axes), or null. */
  targetOf(cameraId) {
    const move = this.moves.get(cameraId);
    return move ? { ...move.trajectory.start, ...move.trajectory.end } : null;
  }

  // ----- set-up -------------------------------------------------------------------------------

  async _start(targets, opts) {
    const settings = this.getSettings();
    const easing = getEasing(opts.easing || settings.defaultEasing);
    const requestedMs = Math.max(0, Number(opts.durationMs ?? settings.defaultDurationMs));
    const report = []; // per-camera result handed back to the caller

    // 1. split targets by kind
    const smooth = [];
    for (const target of targets) {
      const camera = this.getCamera(target.camera);
      const entry = { camera: target.camera, mode: null, warnings: [] };
      report.push(entry);
      if (!camera) {
        entry.mode = 'skipped';
        entry.warnings.push('unknown camera');
      } else if (!camera.config.enabled) {
        entry.mode = 'skipped';
        entry.warnings.push('camera is disabled');
      } else if (target.preset !== undefined && !AXES.some((a) => target[a] !== undefined)) {
        this._abandon(camera.id);
        camera.recallPreset(target.preset);
        entry.mode = 'preset';
      } else {
        smooth.push({ camera, target, entry });
      }
    }

    // 2. where is every camera right now? (all asked in parallel)
    const startedAt = performance.now();
    await Promise.all(smooth.map((item) => this._resolveStart(item)));
    const asked = Math.round(performance.now() - startedAt);
    if (asked > 150) this.log.debug(`position inquiries took ${asked} ms`);

    // 3. cameras with a known start position get a synchronized trajectory
    const planned = [];
    for (const item of smooth) {
      const { camera, target, entry } = item;
      const end = {};
      for (const a of AXES) if (Number.isFinite(target[a])) end[a] = Math.round(clamp(target[a], ...camera.config.limits[a]));

      if (!item.start) {
        // Position unknown -> a synchronized path cannot be computed. Do the best we can.
        entry.mode = 'fallback';
        if (entry.warnings.length === 0) entry.warnings.push('position unknown');
        entry.warnings.push('moved directly at a fixed speed (not synchronized)');
        this._abandon(camera.id);
        const m = camera.config.motion;
        camera.moveAbsolute({ ...end, panSpeed: m.fallbackPanSpeedIndex, tiltSpeed: m.fallbackTiltSpeedIndex });
        continue;
      }
      const distances = {};
      for (const a of AXES) distances[a] = a in end ? Math.abs(end[a] - item.start[a]) : 0;
      planned.push({ camera, end, start: item.start, distances, entry });
    }

    // 4. instant cut
    if (requestedMs === 0) {
      for (const p of planned) {
        this._abandon(p.camera.id);
        p.camera.moveAbsolute({ ...p.end, panSpeed: p.camera.speed.pan.maxIndex, tiltSpeed: p.camera.speed.tilt.maxIndex });
        p.entry.mode = 'instant';
      }
      return { runId: null, durationMs: 0, requestedMs: 0, extended: false, limitedBy: null, cameras: report, done: Promise.resolve({ status: 'completed' }) };
    }

    // 5. cameras that are already where they should be
    const moving = [];
    for (const p of planned) {
      if (AXES.every((a) => p.distances[a] === 0)) {
        p.entry.mode = 'already-there';
        if (this.moves.has(p.camera.id)) {
          this._dropMove(this.moves.get(p.camera.id), 'cancelled');
          p.camera.stopMotion();
        }
      } else {
        moving.push(p);
      }
    }
    if (!moving.length) {
      return { runId: null, durationMs: 0, requestedMs, extended: false, limitedBy: null, cameras: report, done: Promise.resolve({ status: 'completed' }) };
    }

    // 6. one duration for everybody: at least as long as the slowest camera needs
    let minMs = 0;
    let limitedBy = null;
    for (const p of moving) {
      const speeds = { pan: p.camera.speed.pan.maxUnitsPerSec, tilt: p.camera.speed.tilt.maxUnitsPerSec, zoom: p.camera.zoomMaxUnitsPerSec };
      const need = minimumDurationMs(p.distances, speeds, easing.peakSlope);
      if (need.minMs > minMs) {
        minMs = need.minMs;
        limitedBy = `${p.camera.id}.${need.limitedBy}`;
      }
    }
    const extended = settings.autoExtendDuration && minMs > requestedMs;
    const durationMs = extended ? minMs : requestedMs;
    if (extended) this.log.info(`move lengthened from ${requestedMs} to ${durationMs} ms (${limitedBy} cannot go faster)`);

    // 7. go
    const run = {
      id: this.nextRunId++,
      label: opts.label || '',
      sceneId: opts.sceneId,
      easing,
      durationMs,
      requestedMs,
      limitedBy: extended ? limitedBy : null,
      t0: performance.now(),
      moves: new Map(),
    };
    run.done = new Promise((resolve) => (run.resolveDone = resolve));
    for (const p of moving) {
      this._abandon(p.camera.id);
      const move = {
        run,
        camera: p.camera,
        trajectory: createTrajectory({ start: p.start, end: p.end, durationMs, easing: easing.fn }),
        lastIndex: { pan: 1, tilt: 1 },
        sent: { pt: null, zoom: null }, // what we last transmitted, to skip identical repeats
        landing: false,
        lastInquiry: 0,
      };
      run.moves.set(p.camera.id, move);
      this.moves.set(p.camera.id, move);
      p.entry.mode = 'smooth';
    }
    this.runs.set(run.id, run);
    this.log.info(`run ${run.id}${run.label ? ` "${run.label}"` : ''}: ${moving.map((p) => p.camera.id).join(', ')} in ${(durationMs / 1000).toFixed(1)} s`);
    this.emit('start', this.status());
    this._ensureTimer();

    return { runId: run.id, durationMs, requestedMs, extended, limitedBy: run.limitedBy, cameras: report, done: run.done };
  }

  /** Find the point the move should start from. */
  async _resolveStart(item) {
    const { camera, entry } = item;
    const active = this.moves.get(camera.id);
    if (active) {
      // Re-targeting a move in progress: continue from where the PATH is now (smooth hand-over).
      const t = performance.now() - active.run.t0;
      item.start = active.trajectory.at(clamp(t, 0, active.trajectory.durationMs));
      return;
    }
    if (!camera.online && !camera.config.simulate) {
      entry.warnings.push('camera is offline');
      if (camera.position) item.start = { ...camera.position };
      return;
    }
    try {
      item.start = await camera.inquirePosition(400);
    } catch {
      if (camera.position) {
        item.start = { ...camera.position };
        entry.warnings.push('no live position reply, used last known position');
      } else {
        entry.warnings.push('camera did not report its position');
      }
    }
  }

  // ----- ticking ------------------------------------------------------------------------------

  _ensureTimer() {
    if (this.timer || !this.moves.size) return;
    const period = 1000 / this.getSettings().tickHz;
    let origin = performance.now();
    let count = 0;
    const tick = () => {
      this.timer = null;
      this._tick();
      if (!this.moves.size) return;
      count++;
      let wait = origin + count * period - performance.now();
      if (wait < -period) {
        // the event loop stalled for more than a tick: re-anchor instead of firing a burst
        origin = performance.now();
        count = 0;
        wait = period;
      }
      this.timer = setTimeout(tick, Math.max(0, wait));
    };
    this.timer = setTimeout(tick, 0);
  }

  _tick() {
    const now = performance.now();
    for (const move of [...this.moves.values()]) this._tickMove(move, now - move.run.t0);
    this.emit('tick', this.status());
  }

  _tickMove(move, t) {
    const settings = this.getSettings();
    const { camera, trajectory: tr } = move;
    const T = tr.durationMs;

    if (t < T && settings.driveMode !== 'position') {
      this._tickVelocity(move, t, settings);
      return;
    }
    if (t < T) {
      const tAhead = Math.min(T, t + settings.lookaheadMs);
      const dt = Math.max(0.001, (tAhead - t) / 1000);
      const here = tr.at(t);
      const ahead = tr.at(tAhead);

      // Closed loop: ask for a fresh position ~10x per second while moving, and compare
      // where the head WAS with where the path was at that moment.
      const now = performance.now();
      if (now - move.lastInquiry >= FEEDBACK_INTERVAL_MS) {
        move.lastInquiry = now;
        camera.inquirePosition(250).catch(() => {});
      }
      const fresh = camera.position && camera.positionAt > move.run.t0 && now - camera.positionAt < 400;

      if (tr.axes.includes('pan') || tr.axes.includes('tilt')) {
        const index = {};
        for (const a of ['pan', 'tilt']) {
          if (!tr.axes.includes(a)) {
            index[a] = 1;
            continue;
          }
          // feed-forward: the speed the curve needs right now
          let speed = Math.abs(ahead[a] - here[a]) / dt;
          if (fresh) {
            // feedback: lag (units behind the path, negative = ahead) closed over LAG_TAU_S
            const dir = Math.sign(tr.end[a] - tr.start[a]);
            const pathThen = tr.at(camera.positionAt - move.run.t0)[a];
            const lag = (pathThen - camera.position[a]) * dir;
            speed = Math.max(0, speed + lag / LAG_TAU_S);
          }
          index[a] = camera.speed[a].indexFor(speed * settings.speedHeadroom);
        }
        move.lastIndex = index;
        this._sendPanTilt(move, ahead, index);
      }
      if (tr.axes.includes('zoom')) this._pursueZoom(move, t, settings, fresh);
      return;
    }

    // The curve has ended: hand over to the landing procedure (runs once).
    if (!move.landing) {
      move.landing = true;
      this._land(move);
    }
  }

  /**
   * VISCA zoom-direct has no speed parameter, so the zoom is steered by WHERE we aim it:
   * a short look-ahead (the motor reacts faster than the head), pushed further ahead by
   * the lag the camera last reported – never past the final target.
   */
  _pursueZoom(move, t, settings, fresh) {
    const { camera, trajectory: tr } = move;
    let zoom = tr.at(Math.min(tr.durationMs, t + settings.zoomLookaheadMs)).zoom;
    if (fresh) {
      const dir = Math.sign(tr.end.zoom - tr.start.zoom);
      const lag = (tr.at(camera.positionAt - move.run.t0).zoom - camera.position.zoom) * dir;
      zoom += dir * Math.max(0, lag);
      zoom = dir > 0 ? Math.min(zoom, tr.end.zoom) : Math.max(zoom, tr.end.zoom);
    }
    this._sendZoom(move, { zoom });
  }

  /**
   * Velocity drive (smooth.driveMode 'velocity', the default; 'velocity-pt' = pan/tilt only, zoom by position): each tick, every axis gets the SPEED
   * the curve has a moment from now (feed-forward), corrected by how far the head really is behind
   * or ahead of the curve (feedback, from the ~10 position readings per second). The camera receives
   * a standing speed order (VISCA drive / variable zoom) that only changes value: it never brakes
   * between ticks, which is what made the position mode stutter on real heads. An axis never
   * reverses during the curve (it waits instead); the landing then puts it exactly on target.
   */
  _tickVelocity(move, t, settings) {
    const { camera, trajectory: tr } = move;
    const T = tr.durationMs;
    const now = performance.now();
    if (now - move.lastInquiry >= FEEDBACK_INTERVAL_MS) {
      move.lastInquiry = now;
      camera.inquirePosition(250).catch(() => {});
    }
    const fresh = camera.position && camera.positionAt > move.run.t0 && now - camera.positionAt < 400;
    // path speed (units/s) at t + lead, by a small central difference
    const tv = Math.min(T, t + settings.velocityLeadMs);
    const h = 20;
    const a0 = tr.at(Math.max(0, tv - h));
    const a1 = tr.at(Math.min(T, tv + h));
    const span = (Math.min(T, tv + h) - Math.max(0, tv - h)) / 1000 || 0.001;
    // feedback = proportional (lag closed over VELOCITY_TAU_S) + integral (a steady lag means the
    // camera's real speeds differ from the speed model: the integral learns that difference)
    const dtS = move.lastVelTick ? Math.min(0.2, (now - move.lastVelTick) / 1000) : 0;
    move.lastVelTick = now;
    move.lagSum = move.lagSum || {};
    move.atMin = move.atMin || {};
    move.rolling = move.rolling || {};
    const want = (a) => {
      const dir = Math.sign(tr.end[a] - tr.start[a]);
      let v = Math.abs(a1[a] - a0[a]) / span;
      let cap = Infinity;
      if (fresh) {
        const lag = (tr.at(camera.positionAt - move.run.t0)[a] - camera.position[a]) * dir;
        const travel = Math.abs(tr.end[a] - tr.start[a]);
        // anti-windup: while held at the slowest speed and ahead of the curve, being ahead is
        // expected (the camera cannot go slower) – do not let it pile up and slow the next phase
        if (!(move.atMin[a] && lag < 0)) move.lagSum[a] = clamp((move.lagSum[a] || 0) + lag * dtS, -travel, travel);
        v += lag / VELOCITY_TAU_S + move.lagSum[a] / (VELOCITY_TAU_S * VELOCITY_TI_S);
        // never faster than what still stops ON the target: no overshoot, no bounce back at the end
        const pose = camera.poseNow?.();
        const at = pose && Number.isFinite(pose[a]) ? pose[a] : camera.position[a];
        cap = Math.max(0, (tr.end[a] - at) * dir) / VELOCITY_STOP_S;
        v = Math.min(v, cap);
      }
      return { dir, v: Math.max(0, v), cap };
    };
    /**
     * Slow ends of the curve: an axis starts once the curve needs half of its slowest speed, and
     * once it rolls it NEVER stops before the target – it keeps its slowest speed, a little ahead of
     * the curve if the camera cannot go slower. Stopping and restarting there is what jerks
     * ("roule, arrête, roule, arrête"), especially when a camera's slowest speed is faster than the
     * speed model says. It stops only when the remaining distance asks for it (the cap).
     */
    const floor = (a, v, cap, slowest, level) => {
      let out = level;
      // ... released when less than ~0.15 s at that speed remains (command delay + braking)
      if (out < 1 && move.rolling[a] && cap * VELOCITY_STOP_S >= slowest * 0.15) out = 1;
      move.rolling[a] = out >= 1;
      move.atMin[a] = out === 1 && v < slowest;
      return out;
    };

    const d = { panDir: 0, panSpeed: 1, tiltDir: 0, tiltSpeed: 1 };
    for (const a of ['pan', 'tilt']) {
      if (!tr.axes.includes(a)) continue;
      const { dir, v, cap } = want(a);
      const model = camera.speed[a];
      const idx = floor(a, v, cap, model.unitsPerSec(1), model.indexNearest(v));
      if (idx > 0) {
        d[`${a}Dir`] = dir; // VISCA drive: +1 = towards bigger pan / tilt values (right / up)
        d[`${a}Speed`] = idx;
      }
    }
    if (tr.axes.includes('zoom') && settings.driveMode === 'velocity-pt') {
      this._pursueZoom(move, t, settings, fresh);
    } else if (tr.axes.includes('zoom')) {
      const { dir, v, cap } = want('zoom');
      // zoom levels 0..7 are handled as 1..8 by the same rule
      const level = floor('zoom', v, cap, camera.zoomMaxUnitsPerSec / 8, zoomLevelFor(v, camera.zoomMaxUnitsPerSec) + 1) - 1;
      d.zoomDir = level < 0 ? 0 : dir;
      d.zoomSpeed = Math.max(0, level);
    }
    move.lastIndex = { pan: Math.max(1, d.panSpeed), tilt: Math.max(1, d.tiltSpeed) };
    // dead-man: a frozen app stops the camera within half a second
    camera.drive(d, { ttlMs: 500, tag: 'smooth' });
  }

  /**
   * Put the camera exactly on its target, closed-loop.
   *
   * At the end of an S-curve the path speed is nearly zero, so the speed index used during
   * tracking is the slowest one; if the head lagged a little, finishing at that speed would
   * take seconds. So we ask where the camera REALLY is and pick a speed that closes the
   * measured gap in ~LANDING_S, repeating until the camera reports it is on target (this also
   * covers a lost UDP packet). `done` therefore means "landed", not just "curve finished".
   */
  async _land(move) {
    const { camera, trajectory: tr } = move;
    const settings = this.getSettings();
    const LANDING_S = 0.4;
    const TOLERANCE = { pan: 1, tilt: 1, zoom: 8 };
    const landingStart = performance.now();
    const deadline = landingStart + 2500;
    let first = true;
    let gain = 1; // grows when the gap is not closing (camera slower than its speed model says)
    let lastGap = Infinity;
    let previous = null; // previous reading: "landed" also requires the head to have stopped
    while (this.moves.get(camera.id) === move) {
      let actual = null;
      try {
        actual = await camera.inquirePosition(250);
      } catch {
        /* no fresh reading: fall back to the tracking speed below */
      }
      if (this.moves.get(camera.id) !== move) return; // cancelled or replaced while waiting
      const settled = actual && previous && tr.axes.every((a) => actual[a] === previous[a]);
      // Exact arrival first. Only after a second of landing do we accept "1 unit off and
      // stopped": a head creeping at its slowest speed can give two identical rounded readings.
      const relaxed = performance.now() - landingStart > 1000;
      const onTarget = actual && tr.axes.every((a) => Math.abs(tr.end[a] - actual[a]) <= (relaxed || a === 'zoom' ? TOLERANCE[a] : 0));
      previous = actual;
      if (onTarget && settled && !first) break;
      if (!first && performance.now() > deadline) {
        camera.warnOnce('landing', `did not settle exactly on target (${tr.axes.map((a) => `${a} ${actual ? actual[a] : '?'}/${tr.end[a]}`).join(', ')})`);
        break;
      }
      if (actual) {
        const gap = Math.max(...['pan', 'tilt'].filter((a) => tr.axes.includes(a)).map((a) => Math.abs(tr.end[a] - actual[a])), 0);
        if (gap > lastGap * 0.6) gain = Math.min(8, gain * 1.8);
        lastGap = gap;
      }
      const index = {};
      for (const a of ['pan', 'tilt']) {
        index[a] = actual && tr.end[a] !== undefined
          ? camera.speed[a].indexFor((Math.abs(tr.end[a] - actual[a]) / LANDING_S) * gain)
          : Math.max(3, move.lastIndex[a]);
      }
      this._sendPanTilt(move, tr.end, index, true);
      this._sendZoom(move, tr.end, true);
      first = false;
      await new Promise((r) => setTimeout(r, Math.max(100, settings.finalRepeatMs)));
    }
    if (this.moves.get(camera.id) === move) this._dropMove(move, 'completed');
  }

  _sendPanTilt(move, pos, index, force = false) {
    const tr = move.trajectory;
    if (!tr.axes.includes('pan') && !tr.axes.includes('tilt')) return;
    const pan = Math.round(pos.pan ?? tr.start.pan);
    const tilt = Math.round(pos.tilt ?? tr.start.tilt);
    const key = `${pan},${tilt},${index.pan},${index.tilt}`;
    if (!force && move.sent.pt === key) return;
    move.sent.pt = key;
    move.camera.moveAbsolute({ pan, tilt, panSpeed: index.pan, tiltSpeed: index.tilt });
  }

  _sendZoom(move, pos, force = false) {
    if (!move.trajectory.axes.includes('zoom')) return;
    const zoom = Math.round(pos.zoom);
    if (!force && move.sent.zoom === zoom) return;
    move.sent.zoom = zoom;
    move.camera.moveAbsolute({ zoom });
  }

  // ----- bookkeeping --------------------------------------------------------------------------

  /** Forget the active move of a camera without touching the camera (a new command follows). */
  _abandon(cameraId) {
    const move = this.moves.get(cameraId);
    if (move) this._dropMove(move, 'cancelled');
  }

  _dropMove(move, status) {
    const { run } = move;
    this.moves.delete(move.camera.id);
    run.moves.delete(move.camera.id);
    if (run.moves.size === 0) {
      this.runs.delete(run.id);
      run.resolveDone({ status, runId: run.id });
      this.emit('end', { runId: run.id, status });
    }
  }
}

module.exports = { MotionEngine, zoomLevelFor };
