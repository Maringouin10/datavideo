'use strict';

/**
 * A little TV studio for simulated cameras: people who walk around, as seen from the camera.
 *
 * Positions are ANGLES as seen from the camera position (azimuth = pan direction, elevation =
 * tilt direction, degrees), which is all a PTZ camera needs. The same world drives
 *   - the drawn studio view in the app (test mode),
 *   - synthetic "detections" for tracking tests and the demo (no neural network needed).
 */

const { fovH, fovV } = require('../tracking/fov');

const DEFAULT_PEOPLE = Object.freeze([
  // the host strolls left and right in front of the desk
  { id: 'host', name: 'HOST', color: '#38bdf8', skin: '#f2c9a5', az0: -10, amp: 22, period: 16, phase: 0, el: 3, heightDeg: 14, widthDeg: 6 },
  { id: 'guest', name: 'GUEST', color: '#f472b6', skin: '#c99872', az0: 20, amp: 3, period: 11, phase: 1.3, el: 3, heightDeg: 13, widthDeg: 5.6 },
  { id: 'guest2', name: 'GUEST 2', color: '#a78bfa', skin: '#e8b48f', az0: 42, amp: 0, period: 10, phase: 0, el: 3, heightDeg: 13, widthDeg: 5.6 },
]);

class SimWorld {
  /** @param {Array} [people] */
  constructor(people = DEFAULT_PEOPLE) {
    this.people = people.map((p) => ({ ...p }));
    this.lights = true; // test mode: "lights off" simulates a blackout (nobody can be seen)
  }

  /** Where a person is at time t (seconds). */
  positionAt(person, tSec) {
    const swing = person.amp * Math.sin((2 * Math.PI * tSec) / person.period + person.phase);
    return { az: person.az0 + swing, el: person.el };
  }

  /** All people at time t, for drawing. */
  snapshot(tSec) {
    return this.people.map((p) => ({ id: p.id, name: p.name, color: p.color, skin: p.skin, heightDeg: p.heightDeg, widthDeg: p.widthDeg, ...this.positionAt(p, tSec) }));
  }

  /**
   * What a person detector would report for a camera at `pose` ({panDeg, tiltDeg, zoomFrac}).
   * @param {{noise?:number, dropout?:number, random?:()=>number, wide?:number, tele?:number}} [opts]
   *   noise: standard deviation of the box position error, as a fraction of the frame
   * @returns {{x:number,y:number,w:number,h:number,score:number,truthId:string}[]}
   */
  detect(pose, tSec, { noise = 0, dropout = 0, random = Math.random, wide = 60, tele = 3.2 } = {}) {
    const fh = fovH(pose.zoomFrac, wide, tele);
    const fv = fovV(pose.zoomFrac, wide, tele);
    const gauss = () => (random() + random() + random() + random() - 2) * 1.2; // ~N(0,1)
    const out = [];
    for (const p of this.people) {
      if (dropout && random() < dropout) continue;
      const pos = this.positionAt(p, tSec);
      const cx = 0.5 + (pos.az - pose.panDeg) / fh + noise * gauss();
      const cy = 0.5 - (pos.el - pose.tiltDeg) / fv + noise * gauss();
      const w = p.widthDeg / fh;
      const h = p.heightDeg / fv;
      const x1 = Math.max(0, cx - w / 2);
      const x2 = Math.min(1, cx + w / 2);
      const y1 = Math.max(0, cy - h / 2);
      const y2 = Math.min(1, cy + h / 2);
      if (x2 - x1 < 0.02 || y2 - y1 < 0.03) continue; // not in the picture
      // a person cut by the picture edge is detected less confidently, as in reality
      const visible = ((x2 - x1) * (y2 - y1)) / (w * h);
      out.push({ x: x1, y: y1, w: x2 - x1, h: y2 - y1, score: 0.5 + 0.45 * visible, truthId: p.id });
    }
    return out;
  }
}

module.exports = { SimWorld, DEFAULT_PEOPLE };
