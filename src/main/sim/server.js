'use strict';

/**
 * Network front-end for a VirtualCamera: listens like a real PTZ camera would.
 *
 *   startViscaServer({ protocol: 'visca-udp' | 'visca-udp-raw' | 'visca-tcp', port, host })
 *
 * Used by tools/fake-camera.js (run it, point a camera entry at it) and by integration tests.
 * With 'visca-udp' it enforces the Sony sequence-number rules (frames whose sequence number is
 * lower than the last one received are dropped), so client-side framing bugs show up in tests.
 */

const dgram = require('node:dgram');
const net = require('node:net');
const { VirtualCamera } = require('./virtual-camera');
const { MessageSplitter, toHex } = require('../visca/commands');
const framing = require('../visca/framing');

/**
 * @param {{protocol?:string, port?:number, host?:string, camera?:VirtualCamera,
 *          onMessage?:(dir:'rx'|'tx', buf:Buffer)=>void}} opts
 * @returns {Promise<{camera:VirtualCamera, port:number, stats:object, close:()=>Promise<void>}>}
 */
async function startViscaServer({ protocol = 'visca-udp', port = 0, host = '127.0.0.1', camera, onMessage } = {}) {
  const cam = camera || new VirtualCamera();
  cam.start();
  const stats = { frames: 0, staleDropped: 0, resets: 0 };
  const tap = (dir, buf) => onMessage?.(dir, buf);

  if (protocol === 'visca-tcp') {
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.setNoDelay(true);
      const splitter = new MessageSplitter();
      socket.on('data', (data) => {
        for (const msg of splitter.push(data)) {
          tap('rx', msg);
          cam.receive(msg, (reply) => {
            tap('tx', reply);
            if (!socket.destroyed) socket.write(reply);
          });
        }
      });
      socket.on('error', () => {});
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise((resolve) => server.listen(port, host, resolve));
    return {
      camera: cam,
      port: server.address().port,
      stats,
      close: () =>
        new Promise((resolve) => {
          cam.stop();
          for (const s of sockets) s.destroy();
          server.close(() => resolve());
        }),
    };
  }

  // UDP (with or without the Sony header)
  const sony = protocol === 'visca-udp';
  const socket = dgram.createSocket('udp4');
  const lastSeq = new Map(); // "ip:port" -> last accepted sequence number
  const splitter = new MessageSplitter();

  socket.on('message', (data, rinfo) => {
    const peer = `${rinfo.address}:${rinfo.port}`;
    const send = (buf) => socket.send(buf, rinfo.port, rinfo.address);

    if (!sony) {
      for (const msg of splitter.push(data)) {
        tap('rx', msg);
        cam.receive(msg, (reply) => {
          tap('tx', reply);
          send(reply);
        });
      }
      return;
    }

    for (const frame of framing.decodeFrames(data)) {
      stats.frames++;
      if (frame.type === framing.PAYLOAD_TYPE.CONTROL_COMMAND) {
        if (frame.payload[0] === 0x01) {
          stats.resets++;
          lastSeq.set(peer, 0);
          send(framing.encodeFrame(framing.PAYLOAD_TYPE.CONTROL_REPLY, frame.sequence, Buffer.from([0x01])));
        }
        continue;
      }
      if (frame.type !== framing.PAYLOAD_TYPE.VISCA_COMMAND && frame.type !== framing.PAYLOAD_TYPE.VISCA_INQUIRY) {
        continue;
      }
      if (frame.sequence < (lastSeq.get(peer) ?? 0)) {
        stats.staleDropped++;
        continue;
      }
      lastSeq.set(peer, frame.sequence);
      tap('rx', frame.payload);
      cam.receive(frame.payload, (reply) => {
        tap('tx', reply);
        send(framing.encodeFrame(framing.PAYLOAD_TYPE.VISCA_REPLY, frame.sequence, reply));
      });
    }
  });
  socket.on('error', () => {});
  await new Promise((resolve) => socket.bind(port, host, resolve));

  return {
    camera: cam,
    port: socket.address().port,
    stats,
    close: () =>
      new Promise((resolve) => {
        cam.stop();
        socket.close(() => resolve());
      }),
  };
}

module.exports = { startViscaServer, toHex };
