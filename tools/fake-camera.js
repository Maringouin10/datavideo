#!/usr/bin/env node
'use strict';

/**
 * A pretend PTZ camera on the network, for trying the app (or any VISCA controller)
 * without hardware.
 *
 *   npm run fake-camera                                  # UDP 52381, Sony VISCA over IP
 *   npm run fake-camera -- --protocol visca-tcp --port 5678
 *   npm run fake-camera -- --port 52382 --verbose        # second camera, show traffic
 *
 * Then point a camera entry in config.json at 127.0.0.1 with the same protocol/port.
 */

const { startViscaServer, toHex } = require('../src/main/sim/server');

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const protocol = opt('protocol', 'visca-udp');
const port = Number(opt('port', protocol === 'visca-tcp' ? 5678 : protocol === 'visca-udp-raw' ? 1259 : 52381));
const host = opt('host', '0.0.0.0');
const verbose = args.includes('--verbose');

(async () => {
  const server = await startViscaServer({
    protocol,
    port,
    host,
    onMessage: verbose ? (dir, buf) => console.log(`${dir === 'rx' ? '<-' : '->'} ${toHex(buf)}`) : undefined,
  });
  console.log(`Fake VISCA camera listening: ${protocol} ${host}:${server.port}  (Ctrl+C to stop)`);
  const timer = setInterval(() => {
    const p = server.camera.position;
    process.stdout.write(`\r pan ${p.pan.toFixed(0).padStart(6)}  tilt ${p.tilt.toFixed(0).padStart(6)}  zoom ${p.zoom.toFixed(0).padStart(6)}   `);
  }, 200);
  if (verbose) clearInterval(timer);
  process.on('SIGINT', async () => {
    clearInterval(timer);
    await server.close();
    process.exit(0);
  });
})();
