'use strict';

/**
 * Follow controller: from "where the person is in the picture" to pan / tilt / zoom speeds.
 * Pure logic (no I/O, no clocks): the caller passes the times, so it can be tested in virtual time.
 *
 * THE LATENCY PROBLEM
 * The picture the detector looked at is old: video decoding and the network take ~0.3 s, and the
 * camera keeps turning meanwhile. Steering on "where the person appears in the picture" would
 * therefore oscillate. Instead the person's position is converted into WORLD ANGLES using the
 * camera's pose AT THE MOMENT OF THE FRAME:
 *
 *      person angle = camera angle at the frame + (offset in the picture) x (field of view)
 *
 * That number does not depend on how the camera moved afterwards. An alpha-beta filter turns the
 * stream of such measurements into a position and a velocity of the person; we predict it forward
 * to "now" (+ a lead for the camera's own reaction time) and command
 *
 *      speed = person velocity (feed-forward) + (predicted person angle - camera angle now) / tau
 *
 * so the camera moves WITH the person and gently closes any remaining gap.
 *
 * Zoom keeps the person at a chosen size ("framing") using slow variable-speed zoom, with
 * hysteresis so it does not hunt.
 */

const { fovH, ASPECT } = require('./fov');

const FRAMING = Object.freeze({ keep: null, wide: 0.35, medium: 0.55, close: 0.8 }); // person height / frame height

const DEFAULTS = Object.freeze({
  responseSeconds: 0.6, // time constant for closing the remaining gap (smaller = snappier, less stable)
  leadSeconds: 0.25, // aim this far ahead of "now": the camera needs time to react to a command
  deadbandPct: 4, // no correction inside +-4 % of the field of view
  maxPanDegPerSec: 30,
  maxTiltDegPerSec: 15,
  aimX: 0.5, // where in the picture the person's aim point should end up
  aimY: 0.42,
  aimHeight: 0.3, // aim point = 30 % down from the top of the person's box (chest / head area)
  framing: 'keep',
  fovWideDeg: 60,
  fovTeleDeg: 3.2,
  lostTimeoutMs: 1500,
  autoZoomOut: true, // when the person is lost for a moment, zoom out so they are found again
});

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const soft = (v, dead) => Math.sign(v) * Math.max(0, Math.abs(v) - dead);

class FollowController {
  constructor(cfg = {}) {
    this.cfg = { ...DEFAULTS, ...cfg };
    this.reset();
  }

  reset() {
    this.world = null; // {pan:{pos,vel}, tilt:{pos,vel}, t}
    this.heightDeg = null; // smoothed person height as an ANGLE (independent of the zoom)
    this.height = null; // ... and as a fraction of the picture at the current zoom
    this.zooming = 0; // -1 wide, 0 idle, +1 tele (for hysteresis)
    this.lastUpdate = -Infinity;
    this.lastCmd = { panDegPerSec: 0, tiltDegPerSec: 0, zoomDir: 0, zoomLevel: 0 };
  }

  setFraming(name) {
    this.cfg.framing = name in FRAMING ? name : 'keep';
  }

  /**
   * One detection result.
   * @param {{target:{cx:number,cy:number,w:number,h:number}, poseFrame:{panDeg,tiltDeg,zoomFrac},
   *          poseNow:{panDeg,tiltDeg,zoomFrac}, tFrame:number, tNow:number}} p
   */
  update({ target, poseFrame, poseNow, tFrame, tNow }) {
    const c = this.cfg;
    const fh = fovH(poseFrame.zoomFrac, c.fovWideDeg, c.fovTeleDeg);
    const fv = fh / ASPECT;
    const ax = target.cx;
    const ay = target.cy - target.h / 2 + c.aimHeight * target.h;

    // 1. the person in WORLD angles (independent of how the camera has moved since the frame)
    const measured = {
      pan: poseFrame.panDeg + (ax - c.aimX) * fh,
      tilt: poseFrame.tiltDeg - (ay - c.aimY) * fv,
    };
    this._filter(measured, tFrame);

    // 2. predicted forward to now (+ lead) and compared with where the camera points now
    const ahead = (tNow - this.world.t) / 1000 + c.leadSeconds;
    const fhNow = fovH(poseNow.zoomFrac, c.fovWideDeg, c.fovTeleDeg);
    const axis = (name, now, max, dead) => {
      const a = this.world[name];
      const feedForward = soft(a.vel, 1.5); // below 1.5 deg/s the "velocity" is filter noise
      const predicted = a.pos + a.vel * ahead;
      const e = predicted - now;
      const cap = Math.min(max, 1.2 * fhNow); // never faster than ~1 field of view per second
      return clamp(feedForward + soft(e, dead) / c.responseSeconds, -cap, cap);
    };
    const dead = (c.deadbandPct / 100) * fhNow;
    const cmd = {
      panDegPerSec: axis('pan', poseNow.panDeg, c.maxPanDegPerSec, dead),
      tiltDegPerSec: axis('tilt', poseNow.tiltDeg, c.maxTiltDegPerSec, dead / ASPECT),
      ...this._zoom(target, ax, poseFrame, poseNow),
    };
    this.lastUpdate = tNow;
    this.lastCmd = cmd;
    return { ...cmd, status: 'tracking' };
  }

  /** alpha-beta filter on the person's world angles */
  _filter(m, t) {
    const ALPHA = 0.55;
    const BETA = 0.18;
    if (!this.world) {
      this.world = { pan: { pos: m.pan, vel: 0 }, tilt: { pos: m.tilt, vel: 0 }, t };
      return;
    }
    const dt = (t - this.world.t) / 1000;
    if (dt <= 0.001) return;
    for (const k of ['pan', 'tilt']) {
      const a = this.world[k];
      const pred = a.pos + a.vel * dt;
      const r = m[k] - pred;
      if (Math.abs(r) > 25) {
        a.pos = m[k]; // a different person / a jump: restart instead of dragging the camera there
        a.vel = 0;
        continue;
      }
      a.pos = pred + ALPHA * r;
      a.vel = clamp(a.vel + (BETA * r) / Math.max(dt, 0.05), -40, 40);
    }
    this.world.t = t;
  }

  /**
   * Keep the person at the requested size with slow zoom and hysteresis.
   *
   * The same latency trick as for pan: the person's size is remembered as an ANGLE (zoom-independent)
   * and converted to "how big is he in the picture with the zoom the lens has NOW". Without this the
   * zoom keeps running during the ~0.4 s the picture needs to confirm that it is big enough.
   */
  _zoom(target, ax, poseFrame, poseNow) {
    const c = this.cfg;
    const want = FRAMING[c.framing];
    const fvFrame = fovH(poseFrame.zoomFrac, c.fovWideDeg, c.fovTeleDeg) / ASPECT;
    const fvNow = fovH(poseNow.zoomFrac, c.fovWideDeg, c.fovTeleDeg) / ASPECT;
    const heightDeg = target.h * fvFrame;
    this.heightDeg = this.heightDeg === null ? heightDeg : this.heightDeg + 0.35 * (heightDeg - this.heightDeg);
    this.height = this.heightDeg / fvNow; // fraction of the picture at the CURRENT zoom
    if (!want) return { zoomDir: 0, zoomLevel: 0 };
    const e = Math.log(want / this.height); // > 0: person too small -> zoom in
    const start = 0.2;
    const stop = 0.08;
    if (this.zooming === 0) {
      if (e > start) this.zooming = 1;
      else if (e < -start) this.zooming = -1;
    } else if ((this.zooming > 0 && e < stop) || (this.zooming < 0 && e > -stop)) {
      this.zooming = 0;
    }
    // never zoom IN while the person is far from the centre or touching the edge of the picture
    const nearEdge = target.cy - target.h / 2 < 0.02 || target.cx - target.w / 2 < 0.02 || target.cx + target.w / 2 > 0.98;
    if (this.zooming > 0 && (Math.abs(ax - 0.5) > 0.28 || nearEdge)) return { zoomDir: 0, zoomLevel: 0 };
    return { zoomDir: this.zooming, zoomLevel: this.zooming ? clamp(Math.round(Math.abs(e) * 3), 1, 3) : 0 };
  }

  /**
   * No usable detection right now. Keeps moving with the person's last known velocity for a
   * moment (they may just be hidden behind something) and, if they stay gone, zooms out: a wider
   * picture is the best way to find them again. After `lostTimeoutMs` the head stops.
   * @param {number} tNow
   * @param {{zoomFrac:number}} [poseNow]
   * @returns {{panDegPerSec,tiltDegPerSec,zoomDir,zoomLevel,status:'searching'|'lost'}}
   */
  idle(tNow, poseNow) {
    const since = tNow - this.lastUpdate;
    const lost = since > this.cfg.lostTimeoutMs;
    const k = since < 500 ? 0.6 : 0; // coast briefly, at reduced speed
    const zoomOut = this.cfg.autoZoomOut && since > 600 && poseNow && poseNow.zoomFrac > 0.08;
    this.lastCmd = {
      panDegPerSec: lost ? 0 : this.lastCmd.panDegPerSec * k,
      tiltDegPerSec: lost ? 0 : this.lastCmd.tiltDegPerSec * k,
      zoomDir: zoomOut ? -1 : 0,
      zoomLevel: zoomOut ? 3 : 0,
    };
    this.zooming = 0;
    return { ...this.lastCmd, status: lost ? 'lost' : 'searching' };
  }
}

module.exports = { FollowController, FRAMING, DEFAULTS };
