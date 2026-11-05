#!/usr/bin/env node
'use strict';

/**
 * Detect which VISCA-over-IP variant a camera speaks.
 *
 *   npm run probe -- 192.168.1.101
 *
 * Prints every protocol/port tried and the config.json snippet to use.
 */

const { probeCamera } = require('../src/main/camera/probe');

(async () => {
  const ip = process.argv[2];
  if (!ip) {
    console.error('usage: npm run probe -- <camera-ip>');
    process.exit(2);
  }
  console.log(`Probing ${ip} ...`);
  const { found, results } = await probeCamera(ip, { timeoutMs: 1000 });
  for (const r of results) {
    console.log(`  ${r.ok ? 'OK ' : '-- '} ${r.protocol.padEnd(14)} port ${String(r.port).padEnd(6)} ${r.ok ? `answered in ${r.ms} ms, pan=${r.position.pan} tilt=${r.position.tilt}` : r.error}`);
  }
  if (found) {
    console.log(`\nUse in config.json:\n  "ip": "${ip}", "protocol": "${found.protocol}", "port": ${found.port}`);
  } else {
    console.log('\nNo VISCA answer. Check the IP, that VISCA over IP is enabled in the camera web UI, and the port shown there.');
    process.exitCode = 1;
  }
})();
