'use strict';

// Real cameras do not all answer like the Sony spec. These tests use simulated heads that
// misbehave the way some firmwares do, and check how the Camera reports them.

const test = require('node:test');
const assert = require('node:assert/strict');
const { Camera } = require('../src/main/camera/camera');
const { normalizeConfig } = require('../src/main/config');
const { SimTransport } = require('../src/main/sim/sim-transport');
const { VirtualCamera } = require('../src/main/sim/virtual-camera');
const { Logger } = require('../src/main/logger');
const { sleep } = require('./helpers');

/** A head whose `receive` is filtered by `quirk(msg, reply, next)`. */
function quirkyCamera(quirk) {
  const head = new VirtualCamera();
  const original = head.receive.bind(head);
  head.receive = (msg, reply) => quirk(msg, reply, () => original(msg, reply));
  return head;
}

async function startCamera(head) {
  const { config } = normalizeConfig({ polling: { intervalMs: 100 }, cameras: [{ id: 'cam1', ip: '10.0.0.1' }] });
  const logger = new Logger({ console: false });
  const cam = new Camera(config.cameras[0], { logger, transportFactory: () => new SimTransport({ camera: head }) });
  await cam.start();
  return { cam, logger };
}

const isZoomInquiry = (m) => m[1] === 0x09 && m[2] === 0x04 && m[3] === 0x47;

test('a camera that ignores the ZOOM position inquiry is still online, with pan/tilt reported', async () => {
  const head = quirkyCamera((msg, reply, next) => (isZoomInquiry(msg) ? undefined : next()));
  head.pan.pos = 321;
  head.pan.target = 321;
  const { cam, logger } = await startCamera(head);
  try {
    await sleep(1500);
    assert.equal(cam.online, true);
    assert.equal(cam.position.pan, 321);
    assert.ok(logger.entries().some((e) => /answers pan\/tilt but not zoom/.test(e.msg)), 'explained in the log');
  } finally {
    cam.stop();
  }
});

test('an unrecognised reply format keeps the camera online and is logged with its bytes', async () => {
  // answers every inquiry with a non-standard message, but ACKs commands normally
  const head = quirkyCamera((msg, reply, next) => (msg[1] === 0x09 ? reply(Buffer.from([0x90, 0x50, 0x01, 0x02, 0xff])) : next()));
  const { cam, logger } = await startCamera(head);
  try {
    await sleep(1200);
    assert.equal(cam.online, true, 'it is talking, so it is there');
    assert.ok(logger.entries().some((e) => e.msg.includes('unrecognised reply from the camera: 90 50 01 02 ff')));
  } finally {
    cam.stop();
  }
});

test('a camera that never answers is reported offline, saying that commands are still sent', async () => {
  const head = quirkyCamera(() => undefined);
  const { cam } = await startCamera(head);
  try {
    await sleep(2500);
    assert.equal(cam.online, false);
    assert.match(cam.error, /control commands are still sent/);
  } finally {
    cam.stop();
  }
});
