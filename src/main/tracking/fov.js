'use strict';

/**
 * Field of view of the camera as a function of zoom.
 *
 * A PTZ lens zooms multiplicatively, so the horizontal field of view falls roughly
 * exponentially with the zoom position: fov(z) = wide * (tele/wide)^z for z in 0..1.
 * The defaults (about 60 degrees wide, 3.2 degrees at full tele) are a typical 20x lens;
 * errors only change how aggressively the tracker reacts (it is closed-loop), and they can be
 * set in config.json (motion.fovWideDeg / fovTeleDeg).
 */

const ASPECT = 16 / 9;

/** @param {number} zoomFrac 0 (wide) .. 1 (tele) */
function fovH(zoomFrac, wide = 60, tele = 3.2) {
  const z = Math.min(1, Math.max(0, zoomFrac));
  return wide * Math.pow(tele / wide, z);
}

const fovV = (zoomFrac, wide, tele) => fovH(zoomFrac, wide, tele) / ASPECT;

/** Zoom position (raw VISCA units) -> 0..1 within the camera's limits. */
const zoomFraction = (zoom, [lo, hi]) => (hi > lo ? Math.min(1, Math.max(0, (zoom - lo) / (hi - lo))) : 0);

module.exports = { ASPECT, fovH, fovV, zoomFraction };
