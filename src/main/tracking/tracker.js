'use strict';

/**
 * Multi-person tracker: turns "boxes seen in this picture" into people with a stable id, plus
 * the choice of WHO the camera should follow.
 *
 * Matching is greedy on overlap (IoU) between each person's PREDICTED box (constant velocity)
 * and the new detections, with a distance fallback for fast movers. A new person must be seen
 * twice before it counts (single-frame false alarms never steer the camera); a person that
 * disappears is kept for `maxMissedMs` so a brief occlusion does not lose them.
 *
 * All coordinates are fractions of the video frame; times are in milliseconds.
 */

const iouBox = (a, b) => {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const inter = ix * iy;
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
};

class PersonTracker {
  constructor({ maxMissedMs = 1500, minHits = 2 } = {}) {
    this.maxMissedMs = maxMissedMs;
    this.minHits = minHits;
    this.tracks = [];
    this.nextId = 1;
  }

  /** @returns {Track[]} the confirmed people, best-known first */
  update(people, t) {
    const predicted = this.tracks.map((tr) => {
      const dt = (t - tr.t) / 1000;
      const cx = tr.cx + tr.vx * dt;
      const cy = tr.cy + tr.vy * dt;
      return { x: cx - tr.w / 2, y: cy - tr.h / 2, w: tr.w, h: tr.h, cx, cy };
    });

    // candidate pairs, best first
    const pairs = [];
    this.tracks.forEach((tr, i) => {
      people.forEach((d, j) => {
        const overlap = iouBox(predicted[i], d);
        const dist = Math.hypot(predicted[i].cx - (d.x + d.w / 2), predicted[i].cy - (d.y + d.h / 2)) / Math.max(tr.h, 0.05);
        if (overlap >= 0.1 || dist < 0.6) pairs.push({ i, j, score: overlap + (overlap < 0.1 ? 0.05 * (1 - dist / 0.6) : 0) });
      });
    });
    pairs.sort((a, b) => b.score - a.score);
    const usedTrack = new Set();
    const usedDet = new Set();
    for (const { i, j } of pairs) {
      if (usedTrack.has(i) || usedDet.has(j)) continue;
      usedTrack.add(i);
      usedDet.add(j);
      this._observe(this.tracks[i], people[j], t);
    }

    people.forEach((d, j) => {
      if (usedDet.has(j)) return;
      this.tracks.push({
        id: this.nextId++, t, born: t, lastSeen: t, hits: 1,
        cx: d.x + d.w / 2, cy: d.y + d.h / 2, w: d.w, h: d.h, vx: 0, vy: 0, score: d.score,
      });
    });
    this.tracks = this.tracks.filter((tr) => t - tr.lastSeen <= this.maxMissedMs);
    return this.confirmed();
  }

  _observe(tr, d, t) {
    const dt = Math.max(0.001, (t - tr.t) / 1000);
    const dcx = d.x + d.w / 2;
    const dcy = d.y + d.h / 2;
    const ALPHA = 0.65; // trust in the new measurement
    const px = tr.cx + tr.vx * dt;
    const py = tr.cy + tr.vy * dt;
    const ncx = px + ALPHA * (dcx - px);
    const ncy = py + ALPHA * (dcy - py);
    if (dt > 0.03) {
      const clamp = (v) => Math.max(-3, Math.min(3, v));
      tr.vx += 0.4 * (clamp((ncx - tr.cx) / dt) - tr.vx);
      tr.vy += 0.4 * (clamp((ncy - tr.cy) / dt) - tr.vy);
    }
    tr.cx = ncx;
    tr.cy = ncy;
    tr.w += 0.4 * (d.w - tr.w);
    tr.h += 0.4 * (d.h - tr.h);
    tr.score = d.score;
    tr.t = t;
    tr.lastSeen = t;
    tr.hits++;
  }

  confirmed() {
    return this.tracks.filter((tr) => tr.hits >= this.minHits);
  }

  reset() {
    this.tracks = [];
  }
}

/** Box of a track in the same {x,y,w,h} form the UI draws. */
const boxOf = (tr) => ({ x: tr.cx - tr.w / 2, y: tr.cy - tr.h / 2, w: tr.w, h: tr.h });

/**
 * Decides which person to follow.
 *   auto  the most prominent person (large and near the centre), kept until they leave
 *   lock  a person the operator picked; if they are lost, the nearest newcomer within a few
 *         seconds inherits the lock (people re-appear with a new id after being hidden)
 */
class TargetSelector {
  constructor({ reacquireMs = 3000 } = {}) {
    this.reacquireMs = reacquireMs;
    this.lockId = null;
    this.currentId = null;
    this.lastBox = null;
    this.lostAt = 0;
    this.lockLost = false;
  }

  lock(id) {
    this.lockId = id;
    this.currentId = id;
    this.lostAt = 0;
    this.lockLost = false;
  }

  unlock() {
    this.lockId = null;
    this.lostAt = 0;
    this.lockLost = false;
  }

  /**
   * @returns {{target:object|null, visible:boolean, locked:boolean, searching:boolean}}
   *   `visible` is false when the chosen person was NOT seen in this very frame (kept alive through a
   *   brief occlusion): their box is stale and must not be used as a measurement.
   */
  choose(tracks, t) {
    const r = this._choose(tracks, t);
    const visible = !!r.target && r.target.lastSeen === t;
    return { ...r, visible, searching: !visible };
  }

  _choose(tracks, t) {
    if (this.lockId !== null) {
      const hit = tracks.find((tr) => tr.id === this.lockId);
      if (hit) {
        this.lostAt = 0;
        this.lastBox = boxOf(hit);
        this.currentId = hit.id;
        return { target: hit, locked: true, searching: false };
      }
      if (!this.lostAt) this.lostAt = t;
      if (t - this.lostAt <= this.reacquireMs && this.lastBox) {
        const cx = this.lastBox.x + this.lastBox.w / 2;
        const cy = this.lastBox.y + this.lastBox.h / 2;
        const near = tracks
          .map((tr) => ({ tr, d: Math.hypot(tr.cx - cx, tr.cy - cy) }))
          .filter((c) => c.d < 0.25)
          .sort((a, b) => a.d - b.d)[0];
        if (near) {
          this.lockId = near.tr.id;
          this.lostAt = 0;
          return { target: near.tr, locked: true, searching: false };
        }
        return { target: null, locked: true, searching: true };
      }
      this.lockId = null; // gave up: back to automatic selection
      this.lockLost = true;
    }
    const keep = tracks.find((tr) => tr.id === this.currentId);
    if (keep) return { target: keep, locked: false, searching: false };
    const best = tracks
      .map((tr) => ({ tr, s: tr.h * Math.max(0.05, 1 - 1.5 * Math.abs(tr.cx - 0.5)) }))
      .sort((a, b) => b.s - a.s)[0];
    this.currentId = best ? best.tr.id : null;
    return { target: best ? best.tr : null, locked: false, searching: !best };
  }
}

module.exports = { PersonTracker, TargetSelector, iouBox, boxOf };
