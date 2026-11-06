'use strict';

/**
 * Maps between a physical speed (VISCA position units per second) and the VISCA speed INDEX
 * (1..24 for pan, 1..20 for tilt) that the camera understands.
 *
 * Cameras do not document the index -> speed curve, and it is not linear. We model it as a
 * power law, speed(i) = max * (i / maxIndex) ^ exponent, which is gentler at the slow end
 * than linear. If you measure your camera you can provide an exact table instead (see
 * `motion.panSpeedTableDegPerSec` in config.json).
 *
 * The motion engine always rounds UP to the next index (so the head is never asked to move
 * slower than the path requires) and adds headroom, so a modest model error only changes
 * how early the camera reaches each intermediate target, not where it ends up.
 */

/**
 * @param {{maxIndex:number, maxUnitsPerSec:number, exponent?:number, tableUnitsPerSec?:number[]|null}} p
 */
function createSpeedModel({ maxIndex, maxUnitsPerSec, exponent = 1.5, tableUnitsPerSec = null }) {
  if (!(maxIndex >= 1)) throw new Error('maxIndex must be >= 1');
  // speeds[i] is the speed of index i (index 0 unused so that array positions equal indexes)
  const speeds = [0];
  for (let i = 1; i <= maxIndex; i++) {
    speeds.push(tableUnitsPerSec && tableUnitsPerSec[i - 1] > 0
      ? tableUnitsPerSec[i - 1]
      : maxUnitsPerSec * Math.pow(i / maxIndex, exponent));
  }
  // an unsorted table would break the search below; keep the curve monotonic
  for (let i = 2; i <= maxIndex; i++) speeds[i] = Math.max(speeds[i], speeds[i - 1]);

  return {
    maxIndex,
    maxUnitsPerSec: speeds[maxIndex],
    /** Physical speed of a VISCA index. */
    unitsPerSec(index) {
      return speeds[Math.min(maxIndex, Math.max(1, Math.round(index)))];
    },
    /** Index whose speed is CLOSEST to `unitsPerSec` (on a log scale). For velocity control, where
     * rounding up would systematically overshoot. Returns 0 when even index 1 is far too fast. */
    indexNearest(unitsPerSec) {
      if (!(unitsPerSec > 0)) return 0;
      if (unitsPerSec < speeds[1] * 0.5) return 0;
      let best = 1;
      let bestErr = Infinity;
      for (let i = 1; i <= maxIndex; i++) {
        const err = Math.abs(Math.log(speeds[i] / unitsPerSec));
        if (err < bestErr) {
          bestErr = err;
          best = i;
        }
      }
      return best;
    },
    /** Smallest index that is at least as fast as `unitsPerSec` (capped at the maximum). */
    indexFor(unitsPerSec) {
      if (!(unitsPerSec > 0)) return 1;
      for (let i = 1; i <= maxIndex; i++) if (speeds[i] >= unitsPerSec) return i;
      return maxIndex;
    },
  };
}

module.exports = { createSpeedModel };
