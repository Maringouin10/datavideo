'use strict';

/**
 * Smooth-to-Point trajectory maths (pure functions, no I/O).
 *
 * THE IDEA
 * --------
 * A normal PTZ controller sends "go to pan X / tilt Y / zoom Z" and every axis runs at its
 * own speed, so they arrive at different moments: the picture drifts, then zooms, then stops
 * dead. Smooth-to-Point instead treats (pan, tilt, zoom) as ONE point in 3-D space and moves
 * it along the straight line from start to end with a SINGLE progress value:
 *
 *     s(t)  = ease(t / T)                       0 -> 1, eased
 *     axis(t) = start_axis + (end_axis - start_axis) * s(t)
 *
 * Every axis uses the same s(t), so
 *   - they all start moving at t = 0,
 *   - their speeds rise and fall together (same acceleration / deceleration shape),
 *   - they all reach their target at exactly t = T.
 * The same T is used for every camera in a scene, so multi-camera scenes also finish together.
 */

const { getEasing } = require('./easing');

const AXES = ['pan', 'tilt', 'zoom'];

/**
 * @param {{start:Object, end:Object, durationMs:number, easing?:string|Function}} p
 *   start/end hold the axes to move, e.g. {pan, tilt, zoom}; an axis missing from `end`
 *   is left alone.
 */
function createTrajectory({ start, end, durationMs, easing = 'easeInOutCubic' }) {
  if (!(durationMs > 0)) throw new Error('durationMs must be > 0');
  const ease = typeof easing === 'function' ? easing : getEasing(easing).fn;
  const moving = AXES.filter((a) => Number.isFinite(start[a]) && Number.isFinite(end[a]) && start[a] !== end[a]);

  /** Eased progress 0..1 at time t (ms since the move started). */
  const progress = (tMs) => ease(Math.min(1, Math.max(0, tMs / durationMs)));

  return {
    durationMs,
    start,
    end,
    /** axes that actually change */
    axes: moving,
    progress,
    /** Position of every axis at time t (unmoved axes keep their start value). */
    at(tMs) {
      const s = progress(tMs);
      const pos = {};
      for (const a of AXES) {
        if (Number.isFinite(start[a])) pos[a] = moving.includes(a) ? start[a] + (end[a] - start[a]) * s : start[a];
      }
      return pos;
    },
  };
}

/**
 * Shortest duration in which every axis can follow the eased path.
 *
 * With easing the fastest moment of the move is `peakSlope` times the average speed, and
 * that peak has to stay within the head's speed limit (with a safety margin).
 *
 * @param {Object<string,number>} distances  absolute travel per axis in position units
 * @param {Object<string,number>} maxSpeeds  speed limit per axis in units / second
 * @param {number} peakSlope                 easing.peakSlope
 * @returns {{minMs:number, limitedBy:string|null}}
 */
function minimumDurationMs(distances, maxSpeeds, peakSlope, margin = 0.9) {
  let minMs = 0;
  let limitedBy = null;
  for (const a of AXES) {
    const d = Math.abs(distances[a] || 0);
    const v = maxSpeeds[a];
    if (!(d > 0) || !(v > 0)) continue;
    const need = (d * peakSlope * 1000) / (v * margin);
    if (need > minMs) {
      minMs = need;
      limitedBy = a;
    }
  }
  return { minMs: Math.ceil(minMs), limitedBy };
}

module.exports = { AXES, createTrajectory, minimumDurationMs };
