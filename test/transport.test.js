'use strict';

/**
 * Integration tests: the real UDP/TCP transports talking to the VirtualCamera over loopback.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const V = require('../src/main/visca/commands');
const { UdpTransport, TcpTransport, PROTOCOLS, createNetworkTransport } = require('../src/main/visca/transport');
const { startViscaServer } = require('../src/main/sim/server');
const { VirtualCamera } = require('../src/main/sim/virtual-camera');

/** Collect replies from a transport until `predicate` matches one (or time out). */
function waitForReply(transport, predicate, ms = 1500) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for a reply')), ms);
    const onMsg = (msg) => {
      const r = V.parseReply(msg);
      if (predicate(r)) {
        clearTimeout(timer);
        transport.off('message', onMsg);
        resolve(r);
      }
    };
    transport.on('message', onMsg);
  });
}

for (const protocol of Object.keys(PROTOCOLS)) {
  test(`${protocol}: inquiry round trip, absolute move, completion`, async () => {
    const camera = new VirtualCamera();
    const server = await startViscaServer({ protocol, camera });
    const transport = createNetworkTransport({ ip: '127.0.0.1', port: server.port, protocol });
    transport.on('error', () => {});
    try {
      await transport.open();
      if (protocol === 'visca-tcp') await once(transport, 'open');

      // 1. inquiry
      const gotPos = waitForReply(transport, (r) => r.kind === 'panTilt');
      assert.equal(transport.send(V.inquirePanTilt()), true);
      assert.deepEqual(await gotPos, { kind: 'panTilt', pan: 0, tilt: 0 });

      // 2. move; the camera must ACK and later report completion
      const acked = waitForReply(transport, (r) => r.kind === 'ack');
      const done = waitForReply(transport, (r) => r.kind === 'completion', 3000);
      transport.send(V.panTiltAbsolute({ panSpeed: 24, tiltSpeed: 20, pan: -300, tilt: 120 }));
      await acked;
      await done;
      assert.equal(Math.round(camera.pan.pos), -300);
      assert.equal(Math.round(camera.tilt.pos), 120);

      // 3. the inquiry now reports the new position (negative numbers survive the wire)
      const pos2 = waitForReply(transport, (r) => r.kind === 'panTilt');
      transport.send(V.inquirePanTilt());
      assert.deepEqual(await pos2, { kind: 'panTilt', pan: -300, tilt: 120 });

      if (protocol === 'visca-udp') {
        assert.equal(server.stats.resets, 1, 'Sony framing: sequence reset sent once at start-up');
        assert.equal(server.stats.staleDropped, 0, 'sequence numbers must be monotonically increasing');
      }
    } finally {
      transport.close();
      await server.close();
    }
  });
}

test('visca-udp: a burst of 200 commands keeps strictly increasing sequence numbers', async () => {
  const server = await startViscaServer({ protocol: 'visca-udp' });
  const transport = new UdpTransport({ host: '127.0.0.1', port: server.port, framing: 'sony' });
  transport.on('error', () => {});
  try {
    await transport.open();
    for (let i = 0; i < 200; i++) transport.send(V.zoomDirect({ zoom: i * 10 }));
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(server.stats.staleDropped, 0);
    assert.equal(server.camera.stats.commands, 200);
  } finally {
    transport.close();
    await server.close();
  }
});

test('udp transport ignores datagrams from a host that is not the camera', async () => {
  const transport = new UdpTransport({ host: '127.0.0.1', port: 9, framing: 'raw' });
  transport.on('error', () => {});
  let got = 0;
  transport.on('message', () => got++);
  transport.remoteAddress = '10.9.9.9';
  transport._onDatagram(Buffer.from([0x90, 0x41, 0xff]), { address: '127.0.0.1', port: 1 });
  assert.equal(got, 0);
  transport.remoteAddress = '127.0.0.1';
  transport._onDatagram(Buffer.from([0x90, 0x41, 0xff]), { address: '127.0.0.1', port: 1 });
  assert.equal(got, 1);
});

test('tcp transport reconnects automatically after the camera goes away and comes back', async () => {
  let server = await startViscaServer({ protocol: 'visca-tcp' });
  const port = server.port;
  const transport = new TcpTransport({ host: '127.0.0.1', port });
  transport.retryMs = 50;
  transport.on('error', () => {});
  try {
    await transport.open();
    await once(transport, 'open');
    assert.equal(transport.isOpen, true);

    await server.close();
    await once(transport, 'close');
    assert.equal(transport.send(V.inquireZoom()), false, 'send() reports failure while disconnected');

    server = await startViscaServer({ protocol: 'visca-tcp', port });
    await once(transport, 'open'); // reconnected on its own
    const reply = waitForReply(transport, (r) => r.kind === 'zoom');
    transport.send(V.inquireZoom());
    assert.equal((await reply).zoom, 0);
  } finally {
    transport.close();
    await server.close();
  }
});

test('createNetworkTransport rejects unknown protocols with a helpful message', () => {
  assert.throws(() => createNetworkTransport({ ip: '1.2.3.4', protocol: 'carrier-pigeon' }), /Unknown protocol/);
});

test('default ports follow each protocol', () => {
  assert.equal(createNetworkTransport({ ip: '1.2.3.4', protocol: 'visca-udp' }).port, 52381);
  assert.equal(createNetworkTransport({ ip: '1.2.3.4', protocol: 'visca-tcp' }).port, 5678);
  assert.equal(createNetworkTransport({ ip: '1.2.3.4', protocol: 'visca-udp-raw' }).port, 1259);
  assert.equal(createNetworkTransport({ ip: '1.2.3.4', protocol: 'visca-udp', port: 7777 }).port, 7777);
});

test('visca-udp: plain VISCA replies (no 8-byte header) are accepted, other datagrams are reported', () => {
  const t = new UdpTransport({ host: '127.0.0.1', port: 52381, framing: 'sony' });
  t.remoteAddress = '192.168.8.164';
  const got = [];
  const ignored = [];
  const notes = [];
  t.on('message', (m) => got.push(V.toHex(m)));
  t.on('ignored', (d, why) => ignored.push(why));
  t.on('note', (n) => notes.push(n));
  // a PTC-140-style answer: plain VISCA, no header
  t._onDatagram(Buffer.from([0x90, 0x50, 0, 0, 1, 2, 0, 0, 0, 5, 0xff]), { address: '192.168.8.164', port: 52381 });
  assert.deepEqual(got, ['90 50 00 00 01 02 00 00 00 05 ff']);
  assert.equal(notes.length, 1);
  // a normal framed answer still works
  t._onDatagram(Buffer.from([0x01, 0x11, 0x00, 0x03, 0, 0, 0, 1, 0x90, 0x41, 0xff]), { address: '192.168.8.164', port: 52381 });
  assert.equal(got.at(-1), '90 41 ff');
  // from another address, or garbage: not used, but reported
  t._onDatagram(Buffer.from([0x90, 0x41, 0xff]), { address: '192.168.8.200', port: 52381 });
  t._onDatagram(Buffer.from('hello'), { address: '192.168.8.164', port: 52381 });
  assert.equal(got.length, 2);
  assert.deepEqual(ignored, ['from 192.168.8.200:52381 (expected 192.168.8.164)', 'not a VISCA reply']);
});

// needs 127.0.0.6: present on Linux; on macOS only after `sudo ifconfig lo0 alias 127.0.0.6 up` (done in CI)
const hasAlias6 = require('node:os').platform() !== 'darwin' || Object.values(require('node:os').networkInterfaces()).flat().some((a) => a && a.address === '127.0.0.6');
test('replies sent to a FIXED port on the controller (not the source port) are received too', hasAlias6 ? {} : { skip: 'needs loopback alias 127.0.0.6' }, async () => {
  const dgram = require('node:dgram');
  // a camera that answers every message by sending to port 40102 of the sender
  const cam = dgram.createSocket('udp4');
  cam.on('message', (msg, rinfo) => cam.send(Buffer.from([0x90, 0x50, 0, 0, 0, 7, 0, 0, 0, 3, 0xff]), 40102, rinfo.address));
  await new Promise((r) => cam.bind(40101, '127.0.0.6', r));
  const t = new UdpTransport({ host: '127.0.0.6', port: 40101, framing: 'raw', replyPort: 40102 });
  t.on('error', () => {});
  try {
    await t.open();
    const reply = waitForReply(t, (r) => r.kind === 'panTilt');
    t.send(V.inquirePanTilt());
    assert.deepEqual(await reply, { kind: 'panTilt', pan: 7, tilt: 3 });
  } finally {
    t.close();
    cam.close();
  }
});
