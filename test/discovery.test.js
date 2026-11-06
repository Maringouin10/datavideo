'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const { findCameras, localNetworks, parseProbeMatch } = require('../src/main/camera/discovery');
const { startViscaServer } = require('../src/main/sim/server');

const PROBE_MATCH = `<?xml version="1.0"?><SOAP-ENV:Envelope xmlns:SOAP-ENV="http://www.w3.org/2003/05/soap-envelope" xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery">
<SOAP-ENV:Body><d:ProbeMatches><d:ProbeMatch>
<d:Scopes>onvif://www.onvif.org/type/video_encoder onvif://www.onvif.org/name/Datavideo_PTC-145T onvif://www.onvif.org/hardware/PTC-145T</d:Scopes>
<d:XAddrs>http://192.168.1.50/onvif/device_service</d:XAddrs>
</d:ProbeMatch></d:ProbeMatches></SOAP-ENV:Body></SOAP-ENV:Envelope>`;

test('parseProbeMatch reads address, name and model from an ONVIF answer', () => {
  assert.deepEqual(parseProbeMatch(PROBE_MATCH, '10.0.0.9'), {
    ip: '192.168.1.50',
    name: 'Datavideo PTC-145T',
    model: 'PTC-145T',
    onvifUrl: 'http://192.168.1.50/onvif/device_service',
  });
  assert.equal(parseProbeMatch('<Hello/>', '1.2.3.4'), null);
});

test('localNetworks: one /24 per interface, without our own address, loopback and link-local skipped', () => {
  const nets = localNetworks({
    lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
    en0: [{ family: 'IPv4', address: '192.168.1.20', internal: false }, { family: 'IPv6', address: 'fe80::1', internal: false }],
    en1: [{ family: 'IPv4', address: '169.254.3.4', internal: false }],
    en2: [{ family: 'IPv4', address: '192.168.1.21', internal: false }], // same /24: not twice
  });
  assert.equal(nets.length, 1);
  assert.equal(nets[0].hosts.length, 253);
  assert.ok(!nets[0].hosts.includes('192.168.1.20'));
  assert.equal(nets[0].hosts[0], '192.168.1.1');
  assert.equal(nets[0].hosts.at(-1), '192.168.1.254');
});

test('findCameras: finds VISCA cameras on each protocol, merges ONVIF names, ignores silent hosts', async () => {
  const servers = await Promise.all([
    startViscaServer({ protocol: 'visca-udp', host: '127.0.0.2', port: 52381 }),
    startViscaServer({ protocol: 'visca-udp-raw', host: '127.0.0.3', port: 1259 }),
    startViscaServer({ protocol: 'visca-tcp', host: '127.0.0.4', port: 5678 }),
  ]);
  // a fake ONVIF device that answers probes (for 127.0.0.2, so names merge with its VISCA hit)
  const onvif = dgram.createSocket('udp4');
  onvif.on('message', (msg, rinfo) => {
    if (String(msg).includes('Probe')) onvif.send(PROBE_MATCH.replace(/192\.168\.1\.50/g, '127.0.0.2'), rinfo.port, rinfo.address);
  });
  await new Promise((r) => onvif.bind(3702, '127.0.0.5', r));
  try {
    const started = Date.now();
    const r = await findCameras({
      hosts: ['127.0.0.2', '127.0.0.3', '127.0.0.4', '127.0.0.6'],
      timeoutMs: 1200,
      onvifTarget: { address: '127.0.0.5', port: 3702 },
    });
    assert.ok(Date.now() - started < 4000, 'everything runs in parallel');
    const byIp = Object.fromEntries(r.cameras.map((c) => [c.ip, c]));
    assert.deepEqual(Object.keys(byIp), ['127.0.0.2', '127.0.0.3', '127.0.0.4'], 'the silent host is not listed');
    assert.deepEqual(byIp['127.0.0.2'].visca, { protocol: 'visca-udp', port: 52381, position: { pan: 0, tilt: 0 } });
    assert.equal(byIp['127.0.0.2'].name, 'Datavideo PTC-145T');
    assert.equal(byIp['127.0.0.2'].onvif, true);
    assert.equal(byIp['127.0.0.3'].visca.protocol, 'visca-udp-raw');
    assert.equal(byIp['127.0.0.4'].visca.protocol, 'visca-tcp');
    assert.equal(r.scanned, 4);
  } finally {
    onvif.close();
    await Promise.all(servers.map((s) => s.close()));
  }
});
