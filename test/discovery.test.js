'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const { findCameras, localNetworks, parseProbeMatch } = require('../src/main/camera/discovery');
const { startViscaServer } = require('../src/main/sim/server');
const net = require('node:net');

// These tests place fake cameras on 127.0.0.2 … 127.0.0.9. Linux has the whole 127/8 range;
// macOS only has 127.0.0.1 unless aliases are added (the CI does: ifconfig lo0 alias 127.0.0.N).
const loopbackAliases = (() => {
  try {
    const { execFileSync } = require('node:child_process');
    execFileSync(process.execPath, ['-e', `const s=require('net').createServer().listen(0,'127.0.0.8',()=>s.close())`], { stdio: 'pipe', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
})();
const needsAliases = loopbackAliases ? {} : { skip: 'needs loopback aliases 127.0.0.2-9 (macOS: sudo ifconfig lo0 alias 127.0.0.N up)' };
void net;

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

test('findCameras: finds VISCA cameras on each protocol, merges ONVIF names, ignores silent hosts', needsAliases, async () => {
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

// ---------------------------------------------------------------------------------------------
// Datavideo web API (answers modelled on a real PTC-140 capture)
// ---------------------------------------------------------------------------------------------

const http = require('node:http');
const { queryDatavideo } = require('../src/main/camera/datavideo');

function fakeDatavideoHttp(host, port, { viscaPort = 1259 } = {}) {
  const answers = {
    GetDevAttr: { szDevName: 'PTC-140', wRtspPort: 554, wRtmpPort: 1935, wSoapPort: 1936, wDataPort: 3000 },
    NetWork: { stNetPort: { wPortWs: 8088, wPortWeb: 80, wPortRtsp: 554, wPortRtmp: 1935, wPortVisca: viscaPort, wPortOnvif: 2000 }, stEth: [{ szIPAddr: host }] },
    QueryStreamName: { stMaster: { abEnable: 1, szStreamName: 'live/av0' }, stSlave: { abEnable: 1, szStreamName: 'live/av1' }, stMobile: { abEnable: 0 } },
  };
  const srv = http.createServer((req, res) => {
    const cmd = new URL(req.url, 'http://x').searchParams.get('szCmd') || '';
    const key = Object.keys(answers).find((k) => cmd.includes(k));
    res.end(JSON.stringify(key ? { nRetVal: 0, stValue: answers[key] } : { nRetVal: -1 }));
  });
  return new Promise((r) => srv.listen(port, host, () => r(srv)));
}

test('queryDatavideo reads model, VISCA port and RTSP address (secondary stream for the preview)', needsAliases, async () => {
  const srv = await fakeDatavideoHttp('127.0.0.7', 8081);
  try {
    assert.deepEqual(await queryDatavideo('127.0.0.7', { port: 8081 }), {
      model: 'PTC-140',
      viscaPort: 1259,
      rtspPort: 554,
      streams: { main: 'live/av0', sub: 'live/av1' },
      videoUrl: 'rtsp://127.0.0.7:554/live/av1',
    });
    assert.equal(await queryDatavideo('127.0.0.9', { port: 8081, timeoutMs: 500 }).catch(() => null), null, 'nothing there');
  } finally {
    srv.close();
  }
});

test('findCameras: an ONVIF-only Datavideo camera is fully configured from its own API (VISCA on TCP 1259)', needsAliases, async () => {
  const visca = await startViscaServer({ protocol: 'visca-tcp', host: '127.0.0.8', port: 1259 });
  const web = await fakeDatavideoHttp('127.0.0.8', 8081);
  const onvif = dgram.createSocket('udp4');
  onvif.on('message', (msg, rinfo) => onvif.send(PROBE_MATCH.replace(/192\.168\.1\.50/g, '127.0.0.8'), rinfo.port, rinfo.address));
  await new Promise((r) => onvif.bind(3702, '127.0.0.5', r));
  try {
    const r = await findCameras({
      hosts: ['127.0.0.8'],
      timeoutMs: 1000,
      onvifTarget: { address: '127.0.0.5', port: 3702 },
      udpPorts: [],
      tcpPorts: [], // the sweep does not try 1259: only the camera's own API can tell us
      datavideo: { port: 8081 },
    });
    assert.equal(r.cameras.length, 1);
    const c = r.cameras[0];
    assert.equal(c.model, 'PTC-140');
    assert.deepEqual({ protocol: c.visca.protocol, port: c.visca.port }, { protocol: 'visca-tcp', port: 1259 });
    assert.equal(c.videoUrl, 'rtsp://127.0.0.8:554/live/av1');
  } finally {
    onvif.close();
    web.close();
    await visca.close();
  }
});
