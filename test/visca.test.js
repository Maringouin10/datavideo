'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const V = require('../src/main/visca/commands');
const F = require('../src/main/visca/framing');

const hex = (buf) => V.toHex(buf);

test('encoders produce the byte sequences from the Sony VISCA spec', () => {
  assert.equal(hex(V.home(1)), '81 01 06 04 ff');
  assert.equal(
    hex(V.panTiltAbsolute({ address: 1, panSpeed: 0x18, tiltSpeed: 0x14, pan: 0x1234, tilt: 0x0567 })),
    '81 01 06 02 18 14 01 02 03 04 00 05 06 07 ff',
  );
  assert.equal(hex(V.zoomDirect({ address: 1, zoom: 0x4000 })), '81 01 04 47 04 00 00 00 ff');
  assert.equal(hex(V.zoomVariable({ direction: 1, speed: 2 })), '81 01 04 07 22 ff');
  assert.equal(hex(V.zoomVariable({ direction: -1, speed: 3 })), '81 01 04 07 33 ff');
  assert.equal(hex(V.zoomVariable({ direction: 0 })), '81 01 04 07 00 ff');
  assert.equal(hex(V.preset({ action: 'recall', number: 5 })), '81 01 04 3f 02 05 ff');
  assert.equal(hex(V.preset({ action: 'store', number: 0 })), '81 01 04 3f 01 00 ff');
  assert.equal(hex(V.panTiltDrive({ panSpeed: 5, tiltSpeed: 3, panDir: 1, tiltDir: 1 })), '81 01 06 01 05 03 02 01 ff');
  assert.equal(hex(V.panTiltDrive({ panSpeed: 5, tiltSpeed: 3, panDir: -1, tiltDir: -1 })), '81 01 06 01 05 03 01 02 ff');
  assert.equal(hex(V.panTiltStop()), '81 01 06 01 01 01 03 03 ff');
  assert.equal(hex(V.inquirePanTilt()), '81 09 06 12 ff');
  assert.equal(hex(V.inquireZoom()), '81 09 04 47 ff');
});

test('addresses 1..7 map to the header byte', () => {
  assert.equal(V.home(3)[0], 0x83);
  assert.equal(V.header(1), 0x81);
});

test('negative positions use two\'s complement nibbles and round-trip', () => {
  const msg = V.panTiltAbsolute({ panSpeed: 1, tiltSpeed: 1, pan: -1, tilt: -432 });
  assert.equal(hex(msg.subarray(6, 14)), '0f 0f 0f 0f 0f 0e 05 00');
  // pretend the camera echoes those values back in an inquiry reply
  const reply = Buffer.from([0x90, 0x50, ...msg.subarray(6, 14), 0xff]);
  assert.deepEqual(V.parseReply(reply), { kind: 'panTilt', pan: -1, tilt: -432 });
});

test('speeds and positions are clamped into the protocol range', () => {
  const m = V.panTiltAbsolute({ panSpeed: 99, tiltSpeed: 0, pan: 1e9, tilt: -1e9 });
  assert.equal(m[4], 0x18);
  assert.equal(m[5], 0x01);
  assert.equal(V.readNibbles(m, 6), 0x7fff);
  assert.equal(V.readNibbles(m, 10), 0x8000);
  assert.equal(V.zoomDirect({ zoom: -50 })[7], 0);
  assert.equal(hex(V.zoomVariable({ direction: 1, speed: 99 })), '81 01 04 07 27 ff');
});

test('parseReply decodes ACK, completion, errors and inquiry answers', () => {
  assert.deepEqual(V.parseReply(Buffer.from([0x90, 0x41, 0xff])), { kind: 'ack', socket: 1 });
  assert.deepEqual(V.parseReply(Buffer.from([0x90, 0x52, 0xff])), { kind: 'completion', socket: 2 });
  assert.deepEqual(V.parseReply(Buffer.from([0x90, 0x61, 0x04, 0xff])), {
    kind: 'error', socket: 1, code: 4, name: 'command canceled',
  });
  assert.equal(V.parseReply(Buffer.from([0x90, 0x60, 0x02, 0xff])).name, 'syntax error');
  assert.deepEqual(
    V.parseReply(Buffer.from([0x90, 0x50, 0, 4, 0, 0, 0x0f, 0x0f, 0x0f, 0x0e, 0xff])),
    { kind: 'panTilt', pan: 0x0400, tilt: -2 },
  );
  assert.deepEqual(V.parseReply(Buffer.from([0x90, 0x50, 0, 2, 0, 0, 0xff])), { kind: 'zoom', zoom: 0x0200 });
  assert.equal(V.parseReply(Buffer.from([0x90, 0x50, 1, 2])).kind, 'unknown'); // no terminator
});

test('MessageSplitter reassembles messages split across chunks and separates glued ones', () => {
  const s = new V.MessageSplitter();
  assert.deepEqual(s.push(Buffer.from([0x90, 0x41])), []);
  const out = s.push(Buffer.from([0xff, 0x90, 0x51, 0xff, 0x90]));
  assert.equal(out.length, 2);
  assert.equal(hex(out[0]), '90 41 ff');
  assert.equal(hex(out[1]), '90 51 ff');
  assert.equal(hex(s.push(Buffer.from([0x52, 0xff]))[0]), '90 52 ff');
});

test('MessageSplitter drops runaway garbage instead of growing forever, then resyncs cleanly', () => {
  const s = new V.MessageSplitter(8);
  assert.deepEqual(s.push(Buffer.alloc(100, 0x01)), []); // no terminator: discarded
  assert.deepEqual(s.push(Buffer.from([0xff])), []); // end of the garbage "message"
  const out = s.push(Buffer.from([0x90, 0x41, 0xff, 0x90, 0x51, 0xff]));
  assert.equal(out.length, 2);
  assert.equal(hex(out[0]), '90 41 ff'); // first message after resync is intact (no stray prefix)
  assert.equal(hex(out[1]), '90 51 ff');
});

test('VISCA-over-IP header matches the Sony documentation example', () => {
  const frame = F.encodeFrame(F.PAYLOAD_TYPE.VISCA_COMMAND, 1, V.home(1));
  assert.equal(hex(frame), '01 00 00 05 00 00 00 01 81 01 06 04 ff');
});

test('payload type is chosen from the VISCA category', () => {
  assert.equal(F.payloadTypeFor(V.home()), F.PAYLOAD_TYPE.VISCA_COMMAND);
  assert.equal(F.payloadTypeFor(V.inquireZoom()), F.PAYLOAD_TYPE.VISCA_INQUIRY);
});

test('decodeFrames reads several frames and ignores truncated tails', () => {
  const a = F.encodeFrame(F.PAYLOAD_TYPE.VISCA_REPLY, 7, Buffer.from([0x90, 0x41, 0xff]));
  const b = F.encodeFrame(F.PAYLOAD_TYPE.VISCA_REPLY, 8, Buffer.from([0x90, 0x51, 0xff]));
  const frames = F.decodeFrames(Buffer.concat([a, b, Buffer.from([0x01, 0x11, 0x00, 0x09])]));
  assert.equal(frames.length, 2);
  assert.equal(frames[0].sequence, 7);
  assert.equal(frames[1].sequence, 8);
  assert.equal(hex(frames[1].payload), '90 51 ff');
});
