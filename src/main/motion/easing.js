'use strict';

/**
 * Easing curves for Smooth-to-Point.
 *
 * An easing maps normalised time u in [0,1] to normalised progress s in [0,1] with
 * s(0)=0 and s(1)=1. "In/out" curves start and stop gently (zero velocity at both ends),
 * which is what makes a camera move look cinematic instead of mechanical.
 *
 * `peakSlope` is the maximum of ds/du, i.e. how much faster than the average speed the
 * fastest moment of the move is (linear = 1, cubic S-curve = 3). The motion engine uses it
 * to work out the shortest duration a camera can physically follow.
 */

const EASINGS = {
  linear: { label: 'Linear (constant speed)', fn: (u) => u },
  easeInOutSine: { label: 'Gentle S-curve (sine)', fn: (u) => -(Math.cos(Math.PI * u) - 1) / 2 },
  easeInOutQuad: { label: 'Soft S-curve (quadratic)', fn: (u) => (u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2) },
  easeInOutCubic: { label: 'Cinematic S-curve (cubic)', fn: (u) => (u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2) },
  easeInOutQuart: { label: 'Strong S-curve (quartic)', fn: (u) => (u < 0.5 ? 8 * u ** 4 : 1 - Math.pow(-2 * u + 2, 4) / 2) },
  smootherstep: { label: 'Silky (smootherstep)', fn: (u) => u * u * u * (u * (u * 6 - 15) + 10) },
  easeOutCubic: { label: 'Fast start, soft landing', fn: (u) => 1 - Math.pow(1 - u, 3) },
  easeInCubic: { label: 'Soft start, fast finish', fn: (u) => u * u * u },
};

const DEFAULT_EASING = 'easeInOutCubic';

/** Largest slope of fn on [0,1], found numerically (cheap, done once per curve). */
function measurePeakSlope(fn) {
  const n = 2000;
  let peak = 0;
  let prev = fn(0);
  for (let i = 1; i <= n; i++) {
    const cur = fn(i / n);
    peak = Math.max(peak, (cur - prev) * n);
    prev = cur;
  }
  return peak;
}

for (const e of Object.values(EASINGS)) e.peakSlope = measurePeakSlope(e.fn);

const clamp01 = (u) => (u <= 0 ? 0 : u >= 1 ? 1 : u);

/**
 * Look an easing up by name.
 * @returns {{id:string, label:string, fn:(u:number)=>number, peakSlope:number}}
 */
function getEasing(name = DEFAULT_EASING) {
  const e = EASINGS[name];
  if (!e) throw new Error(`Unknown easing "${name}". Available: ${Object.keys(EASINGS).join(', ')}`);
  // The wrapper makes every curve safe to call with times slightly outside [0,1].
  // `+ 0` turns an IEEE negative zero (e.g. -cos(0)+1 ... ) into a plain 0.
  return { id: name, label: e.label, peakSlope: e.peakSlope, fn: (u) => e.fn(clamp01(u)) + 0 };
}

/** For menus: [{id, label, peakSlope}] */
function listEasings() {
  return Object.entries(EASINGS).map(([id, e]) => ({ id, label: e.label, peakSlope: Number(e.peakSlope.toFixed(3)) }));
}

module.exports = { EASINGS, DEFAULT_EASING, getEasing, listEasings, clamp01 };
