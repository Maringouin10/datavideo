'use strict';

/**
 * Person detection with YOLOX (Apache-2.0, Megvii): pure pre/post-processing.
 *
 * The model takes a 416x416 BGR image (values 0..255, NCHW float32) and returns raw
 * predictions [1, 3549, 85]: for each of 52²+26²+13² grid cells (strides 8/16/32)
 *   [cx, cy, w, h, objectness, 80 class scores]  – centre/size still need grid decoding.
 * Class 0 is "person". We keep person score = objectness × class score.
 *
 * The image is letterboxed: the video frame (assumed 16:9) is scaled to fit the square, with
 * grey bars above and below. `letterbox()` describes that, and boxes come back in
 * NORMALISED coordinates of the ORIGINAL video frame (x, y = top-left, 0..1).
 */

const SIZE = 416;
const STRIDES = [8, 16, 32];
const NUM_ANCHORS = STRIDES.reduce((n, s) => n + (SIZE / s) ** 2, 0); // 3549
const VALUES_PER_ANCHOR = 85;

/**
 * Where the video frame sits inside the square network input.
 * @param {number} aspect width/height of the video frame (16/9 for PTZ cameras)
 */
function letterbox(aspect = 16 / 9) {
  const w = aspect >= 1 ? SIZE : Math.round(SIZE * aspect);
  const h = aspect >= 1 ? Math.round(SIZE / aspect) : SIZE;
  return { width: w, height: h, padX: Math.floor((SIZE - w) / 2), padY: Math.floor((SIZE - h) / 2) };
}

/**
 * Packed RGB bytes (SIZE*SIZE*3, letterboxed by ffmpeg) -> float32 NCHW in BGR order.
 * @param {Uint8Array} rgb
 * @param {Float32Array} [out] reuse a buffer between frames
 */
function preprocess(rgb, out = new Float32Array(3 * SIZE * SIZE)) {
  const n = SIZE * SIZE;
  if (rgb.length < n * 3) throw new Error(`frame has ${rgb.length} bytes, expected ${n * 3}`);
  for (let i = 0, p = 0; i < n; i++, p += 3) {
    out[i] = rgb[p + 2]; // B plane
    out[n + i] = rgb[p + 1]; // G plane
    out[2 * n + i] = rgb[p]; // R plane
  }
  return out;
}

const iou = (a, b) => {
  const ix = Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1));
  const iy = Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));
  const inter = ix * iy;
  const union = (a.x2 - a.x1) * (a.y2 - a.y1) + (b.x2 - b.x1) * (b.y2 - b.y1) - inter;
  return union > 0 ? inter / union : 0;
};

/**
 * Raw model output -> people, as normalised boxes of the original frame.
 * @param {Float32Array} data  output tensor data (NUM_ANCHORS * 85 values)
 * @param {{minScore?:number, nmsIou?:number, aspect?:number, maxPeople?:number}} [opts]
 * @returns {{x:number,y:number,w:number,h:number,score:number}[]} best first
 */
function decodePeople(data, { minScore = 0.45, nmsIou = 0.45, aspect = 16 / 9, maxPeople = 20 } = {}) {
  if (data.length < NUM_ANCHORS * VALUES_PER_ANCHOR) throw new Error('unexpected model output size');
  const lb = letterbox(aspect);
  const candidates = [];
  let a = 0;
  for (const stride of STRIDES) {
    const g = SIZE / stride;
    for (let gy = 0; gy < g; gy++) {
      for (let gx = 0; gx < g; gx++, a++) {
        const o = a * VALUES_PER_ANCHOR;
        const score = data[o + 4] * data[o + 5];
        if (score < minScore) continue;
        const cx = (data[o] + gx) * stride;
        const cy = (data[o + 1] + gy) * stride;
        const w = Math.exp(data[o + 2]) * stride;
        const h = Math.exp(data[o + 3]) * stride;
        candidates.push({ x1: cx - w / 2, y1: cy - h / 2, x2: cx + w / 2, y2: cy + h / 2, score });
      }
    }
  }
  candidates.sort((p, q) => q.score - p.score);
  const kept = [];
  for (const c of candidates) {
    if (kept.length >= maxPeople) break;
    if (kept.every((k) => iou(k, c) < nmsIou)) kept.push(c);
  }
  const clamp01 = (v) => Math.min(1, Math.max(0, v));
  return kept
    .map((k) => {
      // network pixels -> frame fractions (remove the letterbox bars)
      const x1 = clamp01((k.x1 - lb.padX) / lb.width);
      const y1 = clamp01((k.y1 - lb.padY) / lb.height);
      const x2 = clamp01((k.x2 - lb.padX) / lb.width);
      const y2 = clamp01((k.y2 - lb.padY) / lb.height);
      return { x: x1, y: y1, w: x2 - x1, h: y2 - y1, score: k.score };
    })
    .filter((b) => b.w > 0.01 && b.h > 0.02); // boxes that fell in the bars
}

module.exports = { SIZE, NUM_ANCHORS, VALUES_PER_ANCHOR, letterbox, preprocess, decodePeople, iou };
