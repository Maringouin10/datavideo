'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const V = require('../src/main/visca/commands');
const { VirtualCamera } = require('../src/main/sim/virtual-camera');

/** Drive the physics deterministically (no timers) for `seconds`. */
function run(cam, seconds, dt = 0.005) {
  for (let t = 0; t < seconds; t += dt) cam.step(dt);
}

function collect(cam, msg) {
  const replies = [];
  cam.receive(msg, (r) => replies.push(V.parseReply(r)));
  return replies;
}

test('absolute pan/tilt: ACK first, completion only once the head has arrived', () => {
  const cam = new VirtualCamera();
  const replies = [];
  cam.receive(V.panTiltAbsolute({ panSpeed: 24, tiltSpeed: 20, pan: 600, tilt: 200 }), (r) => replies.push(V.parseReply(r)));
  assert.deepEqual(replies.map((r) => r.kind), ['ack']);
  run(cam, 0.2);
  assert.ok(cam.pan.pos > 0 && cam.pan.pos < 600, 'still travelling');
  run(cam, 3);
  assert.equal(cam.pan.pos, 600);
  assert.equal(cam.tilt.pos, 200);
  assert.deepEqual(replies.map((r) => r.kind), ['ack', 'completion']);
});

test('speed index limits the speed (slow index takes longer)', () => {
  const fast = new VirtualCamera();
  const slow = new VirtualCamera();
  fast.receive(V.panTiltAbsolute({ panSpeed: 24, tiltSpeed: 20, pan: 800, tilt: 0 }), () => {});
  slow.receive(V.panTiltAbsolute({ panSpeed: 8, tiltSpeed: 20, pan: 800, tilt: 0 }), () => {});
  // 800 units: ~0.5 s ramp up + ~0.4 s cruise + ~0.5 s ramp down at the top speed index
  run(fast, 1.6);
  run(slow, 1.6);
  assert.equal(fast.pan.pos, 800);
  assert.ok(slow.pan.pos < 400, `slow head should still be far from target, got ${slow.pan.pos}`);
});

test('a second pan/tilt command cancels the first (error 0x04) and takes over', () => {
  const cam = new VirtualCamera();
  const first = collect(cam, V.panTiltAbsolute({ panSpeed: 10, tiltSpeed: 10, pan: 1000, tilt: 0 }));
  run(cam, 0.1);
  const second = collect(cam, V.panTiltAbsolute({ panSpeed: 24, tiltSpeed: 20, pan: -500, tilt: 0 }));
  assert.deepEqual(first.map((r) => r.kind), ['ack', 'error']);
  assert.equal(first[1].code, 0x04);
  assert.equal(cam.stats.cancelled, 1);
  run(cam, 4);
  assert.equal(cam.pan.pos, -500);
  assert.equal(second[0].kind, 'ack');
});

test('pan/tilt and zoom run independently on their own sockets', () => {
  const cam = new VirtualCamera();
  const pt = collect(cam, V.panTiltAbsolute({ panSpeed: 10, tiltSpeed: 10, pan: 1000, tilt: 0 }));
  const z = collect(cam, V.zoomDirect({ zoom: 8000 }));
  assert.equal(pt[0].socket, 1);
  assert.equal(z[0].socket, 2);
  assert.equal(cam.stats.cancelled, 0);
});

test('positions are clamped to the mechanical limits', () => {
  const cam = new VirtualCamera();
  cam.receive(V.panTiltAbsolute({ panSpeed: 24, tiltSpeed: 20, pan: 30000, tilt: -30000 }), () => {});
  cam.receive(V.zoomDirect({ zoom: 60000 }), () => {});
  run(cam, 8);
  assert.equal(cam.pan.pos, 2448);
  assert.equal(cam.tilt.pos, -432);
  assert.equal(cam.zoom.pos, 16384);
});

test('inquiries report the live position, including negative values', () => {
  const cam = new VirtualCamera();
  cam.receive(V.panTiltAbsolute({ panSpeed: 24, tiltSpeed: 20, pan: -777, tilt: 55 }), () => {});
  cam.receive(V.zoomDirect({ zoom: 1234 }), () => {});
  run(cam, 4);
  assert.deepEqual(collect(cam, V.inquirePanTilt())[0], { kind: 'panTilt', pan: -777, tilt: 55 });
  assert.deepEqual(collect(cam, V.inquireZoom())[0], { kind: 'zoom', zoom: 1234 });
});

test('joystick drive moves until stopped, and stop brakes the head', () => {
  const cam = new VirtualCamera();
  cam.receive(V.panTiltDrive({ panSpeed: 12, tiltSpeed: 5, panDir: 1, tiltDir: 0 }), () => {});
  run(cam, 0.5);
  const moved = cam.pan.pos;
  assert.ok(moved > 20, 'pan is moving right');
  cam.receive(V.panTiltStop(), () => {});
  run(cam, 1);
  const settled = cam.pan.pos;
  run(cam, 0.5);
  assert.equal(cam.pan.pos, settled, 'has come to rest');
  assert.ok(settled >= moved && settled < 2448);
});

test('presets: store, move away, recall; unknown preset is "not executable"', () => {
  const cam = new VirtualCamera();
  cam.receive(V.panTiltAbsolute({ panSpeed: 24, tiltSpeed: 20, pan: 321, tilt: -100 }), () => {});
  cam.receive(V.zoomDirect({ zoom: 4000 }), () => {});
  run(cam, 3);
  assert.deepEqual(collect(cam, V.preset({ action: 'store', number: 7 })).map((r) => r.kind), ['ack', 'completion']);
  cam.receive(V.home(), () => {});
  cam.receive(V.zoomDirect({ zoom: 0 }), () => {});
  run(cam, 4);
  assert.equal(cam.pan.pos, 0);
  collect(cam, V.preset({ action: 'recall', number: 7 }));
  run(cam, 4);
  assert.deepEqual(cam.position, { pan: 321, tilt: -100, zoom: 4000 });
  const bad = collect(cam, V.preset({ action: 'recall', number: 99 }));
  assert.equal(bad[0].kind, 'error');
  assert.equal(bad[0].code, 0x41);
});

test('unknown commands get a syntax error instead of being silently ignored', () => {
  const cam = new VirtualCamera();
  const r = collect(cam, Buffer.from([0x81, 0x01, 0x7e, 0x01, 0xff]));
  assert.equal(r[0].kind, 'error');
  assert.equal(r[0].code, 0x02);
});

test('every axis converges onto its target without oscillating around it', () => {
  // Several speed/target combinations, including the zoom axis whose high acceleration
  // used to make a 5 ms integration step chatter around the target.
  for (const [panSpeed, pan, tilt, zoom] of [[3, 40, 17, 123], [24, -2000, 900, 16000], [1, 5, -5, 3], [12, 0.4, 0, 9000]]) {
    const cam = new VirtualCamera();
    cam.receive(V.panTiltAbsolute({ panSpeed, tiltSpeed: panSpeed, pan, tilt }), () => {});
    cam.receive(V.zoomDirect({ zoom }), () => {});
    const last = { pan: 0, tilt: 0, zoom: 0 };
    const sign = { pan: 0, tilt: 0, zoom: 0 };
    let reversals = 0;
    for (let i = 0; i < 12000; i++) {
      cam.step(0.005);
      for (const axis of ['pan', 'tilt', 'zoom']) {
        const d = Math.sign(cam[axis].pos - last[axis]);
        last[axis] = cam[axis].pos;
        if (d !== 0) {
          if (sign[axis] !== 0 && d !== sign[axis]) reversals++;
          sign[axis] = d;
        }
      }
    }
    assert.equal(reversals, 0, `no direction reversals for speed ${panSpeed} -> (${pan}, ${tilt}, ${zoom})`);
    assert.equal(cam.pan.pos, Math.round(pan), 'VISCA positions are whole numbers (0.4 is sent as 0)');
    assert.equal(cam.tilt.pos, tilt);
    assert.equal(cam.zoom.pos, zoom);
    assert.equal(cam.pan.vel + cam.tilt.vel + cam.zoom.vel, 0, 'at rest');
  }
});
