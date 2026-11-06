'use strict';

/**
 * Remembers where the camera pointed over the last few seconds, so we can ask "where was it at
 * the moment of that video frame?" (interpolated) and "where is it right now?" (the newest reading,
 * extrapolated a little with the latest speed because readings are ~100 ms old).
 */
class PoseHistory {
  constructor({ keepMs = 5000, maxExtrapolateMs = 400, minGapMs = 30 } = {}) {
    this.keepMs = keepMs;
    this.minGapMs = minGapMs;
    this.maxExtrapolateMs = maxExtrapolateMs;
    this.samples = []; // {t, panDeg, tiltDeg, zoomFrac} in time order
  }

  add(t, pose) {
    const last = this.samples.at(-1);
    if (last && t <= last.t) return;
    if (last && t - last.t < this.minGapMs) {
      // two readings almost at once are one reading: keep the newer values, do not create a tiny interval
      Object.assign(last, { t, panDeg: pose.panDeg, tiltDeg: pose.tiltDeg, zoomFrac: pose.zoomFrac });
      return;
    }
    this.samples.push({ t, panDeg: pose.panDeg, tiltDeg: pose.tiltDeg, zoomFrac: pose.zoomFrac });
    while (this.samples.length > 2 && t - this.samples[0].t > this.keepMs) this.samples.shift();
  }

  get latest() {
    return this.samples.at(-1) || null;
  }

  /** Pose at time t. Between readings: linear interpolation. Beyond the newest: extrapolation (bounded). */
  at(t) {
    const s = this.samples;
    if (!s.length) return null;
    if (s.length === 1 || t <= s[0].t) return { ...s[0] };
    const last = s.at(-1);
    if (t >= last.t) {
      const prev = s.at(-2);
      const dt = last.t - prev.t;
      const ahead = Math.min(t - last.t, this.maxExtrapolateMs);
      if (dt <= 0 || dt > 1000) return { ...last }; // readings too far apart to infer a speed
      const k = ahead / dt;
      return {
        t,
        panDeg: last.panDeg + (last.panDeg - prev.panDeg) * k,
        tiltDeg: last.tiltDeg + (last.tiltDeg - prev.tiltDeg) * k,
        zoomFrac: Math.min(1, Math.max(0, last.zoomFrac + (last.zoomFrac - prev.zoomFrac) * k)),
      };
    }
    let i = s.length - 1;
    while (i > 0 && s[i - 1].t > t) i--;
    const a = s[i - 1];
    const b = s[i];
    const k = (t - a.t) / (b.t - a.t);
    return {
      t,
      panDeg: a.panDeg + (b.panDeg - a.panDeg) * k,
      tiltDeg: a.tiltDeg + (b.tiltDeg - a.tiltDeg) * k,
      zoomFrac: a.zoomFrac + (b.zoomFrac - a.zoomFrac) * k,
    };
  }

  clear() {
    this.samples = [];
  }
}

module.exports = { PoseHistory };
