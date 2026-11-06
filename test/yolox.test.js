'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SIZE, NUM_ANCHORS, VALUES_PER_ANCHOR, letterbox, preprocess, decodePeople, iou } = require('../src/main/tracking/yolox');

/** Build a raw model output with one confident "person" at network pixels (cx,cy,w,h). */
function fakeOutput(people) {
  const data = new Float32Array(NUM_ANCHORS * VALUES_PER_ANCHOR);
  for (let a = 0; a < NUM_ANCHORS; a++) data[a * VALUES_PER_ANCHOR + 4] = 0.01; // low objectness everywhere
  for (const p of people) {
    // which stride/cell holds this centre? use stride 16 (26x26 grid)
    const stride = p.stride || 16;
    const g = SIZE / stride;
    const base = stride === 8 ? 0 : stride === 16 ? (SIZE / 8) ** 2 : (SIZE / 8) ** 2 + (SIZE / 16) ** 2;
    const gx = Math.floor(p.cx / stride), gy = Math.floor(p.cy / stride);
    const o = (base + gy * g + gx) * VALUES_PER_ANCHOR;
    data[o] = p.cx / stride - gx;
    data[o + 1] = p.cy / stride - gy;
    data[o + 2] = Math.log(p.w / stride);
    data[o + 3] = Math.log(p.h / stride);
    data[o + 4] = p.obj ?? 0.95;
    data[o + 5] = p.cls ?? 0.9; // class 0 = person
    if (p.other) { data[o + 5] = 0; data[o + 6] = 0.99; } // class 1 (bicycle): must be ignored
  }
  return data;
}

test('anchor count and letterbox for a 16:9 frame', () => {
  assert.equal(NUM_ANCHORS, 3549);
  assert.deepEqual(letterbox(16 / 9), { width: 416, height: 234, padX: 0, padY: 91 });
  assert.deepEqual(letterbox(1), { width: 416, height: 416, padX: 0, padY: 0 });
  assert.deepEqual(letterbox(4 / 3), { width: 416, height: 312, padX: 0, padY: 52 });
});

test('decodePeople: grid decoding and letterbox removal give the right frame fractions', () => {
  // a person centred in the frame: centre at network (208, 208), 60 px wide, 150 px tall
  const [p] = decodePeople(fakeOutput([{ cx: 208, cy: 208, w: 60, h: 150 }]));
  assert.ok(Math.abs(p.x + p.w / 2 - 0.5) < 0.005, 'centred horizontally');
  assert.ok(Math.abs(p.y + p.h / 2 - 0.5) < 0.005, 'centred vertically (bars removed)');
  assert.ok(Math.abs(p.w - 60 / 416) < 0.005);
  assert.ok(Math.abs(p.h - 150 / 234) < 0.005, 'height is relative to the 234 px picture, not the 416 px square');
  assert.ok(Math.abs(p.score - 0.855) < 1e-6);
});

test('decodePeople: a person in the top-left of the picture maps to the top-left fraction', () => {
  const [p] = decodePeople(fakeOutput([{ cx: 70, cy: 91 + 60, w: 40, h: 100, stride: 8 }]));
  assert.ok(Math.abs(p.x + p.w / 2 - 70 / 416) < 0.006);
  assert.ok(Math.abs(p.y + p.h / 2 - 60 / 234) < 0.006);
});

test('decodePeople: other classes and low scores are ignored; overlapping boxes merge (NMS)', () => {
  const out = fakeOutput([
    { cx: 100, cy: 200, w: 50, h: 120, other: true }, // a bicycle
    { cx: 300, cy: 200, w: 50, h: 120, obj: 0.2, cls: 0.5 }, // 0.10: too weak
    { cx: 200, cy: 200, w: 60, h: 140 }, // person A (stride 16)
    { cx: 205, cy: 203, w: 62, h: 142, stride: 8, obj: 0.7, cls: 0.8 }, // duplicate of A at another scale
    { cx: 350, cy: 200, w: 40, h: 110, stride: 32 }, // person B
  ]);
  const people = decodePeople(out);
  assert.equal(people.length, 2);
  assert.ok(people[0].score >= people[1].score, 'best first');
  assert.ok(people.every((q) => q.score >= 0.45));
});

test('decodePeople rejects an output of the wrong size', () => {
  assert.throws(() => decodePeople(new Float32Array(100)), /unexpected model output/);
});

test('preprocess: RGB bytes become BGR float planes (NCHW), values kept in 0..255', () => {
  const rgb = new Uint8Array(SIZE * SIZE * 3);
  rgb[0] = 10; rgb[1] = 20; rgb[2] = 30; // first pixel R,G,B
  const f = preprocess(rgb);
  const n = SIZE * SIZE;
  assert.deepEqual([f[0], f[n], f[2 * n]], [30, 20, 10], 'B, G, R planes');
  assert.throws(() => preprocess(new Uint8Array(10)), /expected/);
});

test('iou basics', () => {
  const a = { x1: 0, y1: 0, x2: 10, y2: 10 };
  assert.equal(iou(a, a), 1);
  assert.equal(iou(a, { x1: 20, y1: 20, x2: 30, y2: 30 }), 0);
  assert.ok(Math.abs(iou(a, { x1: 5, y1: 0, x2: 15, y2: 10 }) - 1 / 3) < 1e-9);
});
