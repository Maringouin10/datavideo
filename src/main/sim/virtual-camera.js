'use strict';

/**
 * A software PTZ camera that speaks VISCA.
 *
 * Used for:
 *   - "simulate": true cameras in config.json (try the app without hardware)
 *   - tools/fake-camera.js (a stand-alone UDP/TCP VISCA server for network testing)
 *   - the automated tests, where it lets us MEASURE whether pan, tilt and zoom really arrive
 *     together when driven by Smooth-to-Point.
 *
 * The motion model is deliberately physical rather than ideal: every axis has a speed limit
 * (chosen by the VISCA speed index), a finite acceleration and brakes to stop exactly on its
 * target – like a real pan/tilt head. Its speed table is intentionally not identical to the
 * controller's assumptions, so tests prove robustness to modest model error.
 *
 * Implemented VISCA subset:
 *   Pan-tiltDrive (absolute + directional + stop), Home, Zoom direct, Zoom variable/stop,
 *   Memory presets (store/recall/reset), Pan-tilt position inquiry, Zoom position inquiry.
 * Replies: ACK, Completion, Error (syntax error, command canceled) exactly like the real thing.
 */

const V = require('../visca/commands');

const DEFAULTS = Object.freeze({
  limits: { pan: [-2448, 2448], tilt: [-432, 1296], zoom: [0, 16384] },
  panSpeedMaxIndex: 24,
  tiltSpeedMaxIndex: 20,
  panMaxUnitsPerSec: 900, // ~62 deg/s at 14.4 units per degree
  tiltMaxUnitsPerSec: 450, // ~31 deg/s
  speedExponent: 1.7, // speed(idx) = max * (idx / idxMax) ^ exponent
  panAccel: 1800, // units / s^2
  tiltAccel: 1200,
  zoomMaxUnitsPerSec: 6500,
  zoomAccel: 24000,
  presetSpeed: 0.8, // fraction of max speed for preset recall
});

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

class Axis {
  constructor({ min, max, accel, pos = 0 }) {
    this.min = min;
    this.max = max;
    this.accel = accel;
    this.pos = pos;
    this.vel = 0;
    this.target = pos;
    this.vmax = 0;
  }

  get moving() {
    return this.pos !== this.target || this.vel !== 0;
  }

  setTarget(target, vmax) {
    this.target = clamp(target, this.min, this.max);
    this.vmax = vmax;
  }

  /** Advance by dt seconds: accelerate towards the target, brake to stop exactly on it. */
  step(dt) {
    const err = this.target - this.pos;
    if (err === 0 && this.vel === 0) return;
    // Fastest approach speed that still lets us brake to a standstill ON the target. The third
    // term (|err| / dt) stops a single time step from jumping past a nearby target.
    const brakingSpeed = Math.sqrt(2 * this.accel * Math.abs(err));
    const desired = Math.sign(err) * Math.min(this.vmax, brakingSpeed, Math.abs(err) / dt);
    this.vel += clamp(desired - this.vel, -this.accel * dt, this.accel * dt);
    const next = this.pos + this.vel * dt;
    if ((this.target - next) * err <= 0) {
      // reached or crossed the target during this step: settle on it
      this.pos = this.target;
      this.vel = 0;
      return;
    }
    this.pos = clamp(next, this.min, this.max);
    if (this.pos === this.min || this.pos === this.max) this.vel = 0;
  }
}

class VirtualCamera {
  /** @param {Partial<typeof DEFAULTS>} [opts] */
  constructor(opts = {}) {
    this.cfg = { ...DEFAULTS, ...opts, limits: { ...DEFAULTS.limits, ...(opts.limits || {}) } };
    const { limits } = this.cfg;
    this.pan = new Axis({ min: limits.pan[0], max: limits.pan[1], accel: this.cfg.panAccel });
    this.tilt = new Axis({ min: limits.tilt[0], max: limits.tilt[1], accel: this.cfg.tiltAccel });
    this.zoom = new Axis({ min: limits.zoom[0], max: limits.zoom[1], accel: this.cfg.zoomAccel });
    this.presets = new Map();
    /** commands that were accepted and are still executing: socket -> reply fn */
    this.sockets = { 1: null, 2: null };
    this.stats = { commands: 0, inquiries: 0, cancelled: 0, errors: 0 };
    this.timer = null;
    this.lastStep = 0;
  }

  // ----- time ---------------------------------------------------------------------------------

  /** Run in real time (used by the app's simulation mode and the fake-camera tool). */
  start(tickMs = 5) {
    if (this.timer) return;
    this.lastStep = process.hrtime.bigint();
    this.timer = setInterval(() => {
      const now = process.hrtime.bigint();
      this.step(Number(now - this.lastStep) / 1e9);
      this.lastStep = now;
    }, tickMs);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  /** Advance the physics by dt seconds (tests call this directly for deterministic runs). */
  step(dt) {
    const ptWasMoving = this.pan.moving || this.tilt.moving;
    const zoomWasMoving = this.zoom.moving;
    this.pan.step(dt);
    this.tilt.step(dt);
    this.zoom.step(dt);
    if (ptWasMoving && !this.pan.moving && !this.tilt.moving) this._complete(1);
    if (zoomWasMoving && !this.zoom.moving) this._complete(2);
  }

  get position() {
    return { pan: this.pan.pos, tilt: this.tilt.pos, zoom: this.zoom.pos };
  }

  // ----- VISCA --------------------------------------------------------------------------------

  /**
   * Handle one VISCA message from the controller.
   * @param {Buffer} msg  complete message including header and 0xFF
   * @param {(reply: Buffer) => void} reply  called for ACK / completion / inquiry answers
   */
  receive(msg, reply) {
    const to = 0x90 | 0; // replies come from "camera 1"
    const err = (code, socket = 0) => {
      this.stats.errors++;
      reply(Buffer.from([to, 0x60 | socket, code, 0xff]));
    };
    if (msg.length < 5 || msg[msg.length - 1] !== 0xff || (msg[0] & 0x80) === 0) return err(0x01);

    const category = msg[1];
    if (category === 0x09) return this._inquiry(msg, reply, err);
    if (category !== 0x01) return err(0x02);

    this.stats.commands++;
    const [, , group, op] = msg;

    // Pan-tilt group
    if (group === 0x06 && op === 0x02 && msg.length === 15) {
      const panIdx = clamp(msg[4], 1, this.cfg.panSpeedMaxIndex);
      const tiltIdx = clamp(msg[5], 1, this.cfg.tiltSpeedMaxIndex);
      const pan = this._signed(V.readNibbles(msg, 6));
      const tilt = this._signed(V.readNibbles(msg, 10));
      return this._startPanTilt(reply, pan, tilt, this._panSpeed(panIdx), this._tiltSpeed(tiltIdx));
    }
    if (group === 0x06 && op === 0x01 && msg.length === 9) return this._drive(msg, reply);
    if (group === 0x06 && op === 0x04 && msg.length === 5) {
      return this._startPanTilt(reply, 0, 0, this.cfg.panMaxUnitsPerSec * 0.8, this.cfg.tiltMaxUnitsPerSec * 0.8);
    }

    // Zoom group
    if (group === 0x04 && op === 0x47 && msg.length === 9) {
      return this._startZoom(reply, V.readNibbles(msg, 4), this.cfg.zoomMaxUnitsPerSec);
    }
    if (group === 0x04 && op === 0x07 && msg.length === 6) return this._zoomVariable(msg[4], reply);

    // Memory presets
    if (group === 0x04 && op === 0x3f && msg.length === 7) return this._preset(msg[4], msg[5], reply, err);

    return err(0x02); // syntax error
  }

  _inquiry(msg, reply, err) {
    this.stats.inquiries++;
    if (msg[2] === 0x06 && msg[3] === 0x12) {
      const p = this._u16(Math.round(this.pan.pos));
      const t = this._u16(Math.round(this.tilt.pos));
      return reply(Buffer.from([0x90, 0x50, ...V.toNibbles(p), ...V.toNibbles(t), 0xff]));
    }
    if (msg[2] === 0x04 && msg[3] === 0x47) {
      return reply(Buffer.from([0x90, 0x50, ...V.toNibbles(Math.round(this.zoom.pos)), 0xff]));
    }
    return err(0x02);
  }

  _startPanTilt(reply, pan, tilt, panSpeed, tiltSpeed) {
    this._takeSocket(1, reply);
    this.pan.setTarget(pan, panSpeed);
    this.tilt.setTarget(tilt, tiltSpeed);
    this._ack(1);
    if (!this.pan.moving && !this.tilt.moving) this._complete(1);
  }

  _startZoom(reply, zoom, speed) {
    this._takeSocket(2, reply);
    this.zoom.setTarget(zoom, speed);
    this._ack(2);
    if (!this.zoom.moving) this._complete(2);
  }

  _drive(msg, reply) {
    const panSpeed = this._panSpeed(clamp(msg[4], 1, this.cfg.panSpeedMaxIndex));
    const tiltSpeed = this._tiltSpeed(clamp(msg[5], 1, this.cfg.tiltSpeedMaxIndex));
    this._takeSocket(1, reply);
    const stopAt = (axis) => axis.pos + (axis.vel * Math.abs(axis.vel)) / (2 * axis.accel);
    // pan: 1 left, 2 right, 3 stop    tilt: 1 up, 2 down, 3 stop
    if (msg[6] === 1) this.pan.setTarget(this.pan.min, panSpeed);
    else if (msg[6] === 2) this.pan.setTarget(this.pan.max, panSpeed);
    else this.pan.setTarget(stopAt(this.pan), this.pan.vmax || panSpeed);
    if (msg[7] === 1) this.tilt.setTarget(this.tilt.max, tiltSpeed);
    else if (msg[7] === 2) this.tilt.setTarget(this.tilt.min, tiltSpeed);
    else this.tilt.setTarget(stopAt(this.tilt), this.tilt.vmax || tiltSpeed);
    this._ack(1);
    if (!this.pan.moving && !this.tilt.moving) this._complete(1);
  }

  _zoomVariable(code, reply) {
    this._takeSocket(2, reply);
    const dir = code & 0xf0;
    const speed = this.cfg.zoomMaxUnitsPerSec * (((code & 0x0f) + 1) / 8);
    if (dir === 0x20) this.zoom.setTarget(this.zoom.max, speed);
    else if (dir === 0x30) this.zoom.setTarget(this.zoom.min, speed);
    else this.zoom.setTarget(this.zoom.pos + (this.zoom.vel * Math.abs(this.zoom.vel)) / (2 * this.zoom.accel), this.zoom.vmax || speed);
    this._ack(2);
    if (!this.zoom.moving) this._complete(2);
  }

  _preset(mode, n, reply, err) {
    if (mode === 0x01) {
      this.presets.set(n, this.position);
      return reply(Buffer.from([0x90, 0x41, 0xff])), reply(Buffer.from([0x90, 0x51, 0xff]));
    }
    if (mode === 0x00) {
      this.presets.delete(n);
      return reply(Buffer.from([0x90, 0x41, 0xff])), reply(Buffer.from([0x90, 0x51, 0xff]));
    }
    if (mode === 0x02) {
      const p = this.presets.get(n);
      if (!p) return err(0x41, 1); // command not executable
      const k = this.cfg.presetSpeed;
      this._takeSocket(1, reply);
      this.pan.setTarget(p.pan, this.cfg.panMaxUnitsPerSec * k);
      this.tilt.setTarget(p.tilt, this.cfg.tiltMaxUnitsPerSec * k);
      this._ack(1);
      this._takeSocket(2, reply);
      this.zoom.setTarget(p.zoom, this.cfg.zoomMaxUnitsPerSec * k);
      this._ack(2);
      return undefined;
    }
    return err(0x02);
  }

  // ----- helpers ------------------------------------------------------------------------------

  /** A new command in the same group cancels the one still running, as on real cameras. */
  _takeSocket(n, reply) {
    const previous = this.sockets[n];
    if (previous) {
      this.stats.cancelled++;
      previous(Buffer.from([0x90, 0x60 | n, 0x04, 0xff]));
    }
    this.sockets[n] = reply;
  }

  _ack(n) {
    this.sockets[n]?.(Buffer.from([0x90, 0x40 | n, 0xff]));
  }

  _complete(n) {
    const reply = this.sockets[n];
    this.sockets[n] = null;
    reply?.(Buffer.from([0x90, 0x50 | n, 0xff]));
  }

  _panSpeed(idx) {
    return this.cfg.panMaxUnitsPerSec * Math.pow(idx / this.cfg.panSpeedMaxIndex, this.cfg.speedExponent);
  }

  _tiltSpeed(idx) {
    return this.cfg.tiltMaxUnitsPerSec * Math.pow(idx / this.cfg.tiltSpeedMaxIndex, this.cfg.speedExponent);
  }

  _signed(u) {
    return u >= 0x8000 ? u - 0x10000 : u;
  }

  _u16(v) {
    return v & 0xffff;
  }
}

module.exports = { VirtualCamera, DEFAULTS };
