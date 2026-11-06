'use strict';

/**
 * "Find cameras": look for PTZ cameras on the local network.
 *
 * Two complementary methods, run at the same time:
 *
 *  1. ONVIF WS-Discovery (the PTC-145T supports ONVIF): one multicast "Probe" to
 *     239.255.255.250:3702; ONVIF devices answer with their address and often their name and
 *     model. Fast, but some networks block multicast.
 *
 *  2. VISCA sweep: a harmless pan/tilt position inquiry to every address of the local /24
 *     network(s), on the usual VISCA-over-IP ports (UDP 52381 with Sony header, raw UDP 1259,
 *     TCP 5678). Whatever answers with a valid VISCA reply is a PTZ camera, and we already know
 *     which protocol/port it speaks.
 *
 * Results are merged per IP address.
 */

const os = require('node:os');
const dgram = require('node:dgram');
const net = require('node:net');
const crypto = require('node:crypto');
const V = require('../visca/commands');
const framing = require('../visca/framing');
const { queryDatavideo } = require('./datavideo');
const { probeCamera } = require('./probe');

const WS_DISCOVERY = { address: '239.255.255.250', port: 3702 };

// ---------------------------------------------------------------------------------------------
// local networks
// ---------------------------------------------------------------------------------------------

const ipToInt = (ip) => ip.split('.').reduce((n, o) => (n << 8) + Number(o), 0) >>> 0;
const intToIp = (n) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.');

/**
 * The /24 networks this computer is on (IPv4, not loopback / link-local).
 * Bigger networks (/16) are limited to the /24 around our own address: 65 000 hosts would take
 * too long and the cameras are almost always next to the control computer.
 * @returns {{iface:string, address:string, hosts:string[]}[]}
 */
function localNetworks(interfaces = os.networkInterfaces()) {
  const out = [];
  const seen = new Set();
  for (const [iface, addrs] of Object.entries(interfaces)) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal || a.address.startsWith('169.254.')) continue;
      const base = ipToInt(a.address) & 0xffffff00;
      if (seen.has(base)) continue;
      seen.add(base);
      const hosts = [];
      for (let i = 1; i < 255; i++) {
        const ip = intToIp(base + i);
        if (ip !== a.address) hosts.push(ip);
      }
      out.push({ iface, address: a.address, hosts });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// ONVIF WS-Discovery
// ---------------------------------------------------------------------------------------------

function probeMessage() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope" xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing" xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" xmlns:dn="http://www.onvif.org/ver10/network/wsdl">
<e:Header><w:MessageID>uuid:${crypto.randomUUID()}</w:MessageID><w:To e:mustUnderstand="true">urn:schemas-xmlsoap-org:ws:2005:04:discovery</w:To><w:Action e:mustUnderstand="true">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</w:Action></e:Header>
<e:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></e:Body></e:Envelope>`;
}

/** Pull address, name and model out of a ProbeMatch (namespaces vary between vendors). */
function parseProbeMatch(xml, fromIp) {
  const text = String(xml);
  if (!/ProbeMatch/i.test(text)) return null;
  const xaddrs = (/<(?:\w+:)?XAddrs>([^<]*)</i.exec(text) || [])[1] || '';
  const scopes = decodeURIComponent((/<(?:\w+:)?Scopes[^>]*>([^<]*)</i.exec(text) || [])[1] || '');
  const scope = (key) => {
    const m = new RegExp(`onvif://www\\.onvif\\.org/${key}/([^\\s]+)`, 'i').exec(scopes);
    return m ? m[1].replace(/_/g, ' ') : null;
  };
  const urls = xaddrs.split(/\s+/).filter(Boolean);
  const ip = urls.map((u) => (/^https?:\/\/(\d+\.\d+\.\d+\.\d+)/.exec(u) || [])[1]).find(Boolean) || fromIp;
  return { ip, name: scope('name'), model: scope('hardware'), onvifUrl: urls[0] || null };
}

/**
 * @param {{timeoutMs?:number, target?:{address:string,port:number}, interfaces?:string[]}} [opts]
 *   target: where to send the probe (tests use a unicast address)
 */
function onvifDiscover({ timeoutMs = 2500, target = WS_DISCOVERY, interfaces = localNetworks().map((n) => n.address) } = {}) {
  return new Promise((resolve) => {
    const found = new Map();
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const finish = () => {
      try {
        socket.close();
      } catch {
        /* already closed */
      }
      resolve([...found.values()]);
    };
    socket.on('error', finish);
    socket.on('message', (data, rinfo) => {
      const hit = parseProbeMatch(data, rinfo.address);
      if (hit && !found.has(hit.ip)) found.set(hit.ip, hit);
    });
    socket.bind(0, () => {
      const msg = Buffer.from(probeMessage());
      const send = () => socket.send(msg, target.port, target.address, () => {});
      // send on every interface (a Mac with Wi-Fi + Ethernet would otherwise pick just one)
      const ifaces = target === WS_DISCOVERY && interfaces.length ? interfaces : [null];
      for (const ifaceAddr of ifaces) {
        try {
          if (ifaceAddr) socket.setMulticastInterface(ifaceAddr);
          send();
          setTimeout(send, 300); // UDP can be lost: say it twice
        } catch {
          /* interface went away */
        }
      }
      setTimeout(finish, timeoutMs);
    });
  });
}

// ---------------------------------------------------------------------------------------------
// VISCA sweep
// ---------------------------------------------------------------------------------------------

/** UDP: one socket, an inquiry to every host, collect valid VISCA position replies. */
function udpSweep(hosts, { port, framed, timeoutMs }) {
  return new Promise((resolve) => {
    const found = new Map();
    const socket = dgram.createSocket('udp4');
    const inquiry = V.inquirePanTilt(1);
    const payload = framed ? framing.encodeFrame(framing.PAYLOAD_TYPE.VISCA_INQUIRY, 1, inquiry) : inquiry;
    const finish = () => {
      try {
        socket.close();
      } catch {
        /* ignore */
      }
      resolve(found);
    };
    socket.on('error', () => {});
    socket.on('message', (data, rinfo) => {
      const messages = framed
        ? framing.decodeFrames(data).filter((f) => f.type === framing.PAYLOAD_TYPE.VISCA_REPLY).map((f) => f.payload)
        : new V.MessageSplitter().push(data);
      for (const m of messages) {
        const r = V.parseReply(m);
        if (r.kind === 'panTilt' || r.kind === 'error') {
          found.set(rinfo.address, { protocol: framed ? 'visca-udp' : 'visca-udp-raw', port, position: r.kind === 'panTilt' ? { pan: r.pan, tilt: r.tilt } : null });
        }
      }
    });
    socket.bind(0, async () => {
      // a little pacing so we do not flood the switch with 254 packets in one burst
      for (let i = 0; i < hosts.length; i++) {
        socket.send(payload, port, hosts[i], () => {});
        if (i % 32 === 31) await new Promise((r) => setTimeout(r, 5));
      }
      setTimeout(finish, timeoutMs);
    });
  });
}

/** TCP: connect to every host (limited concurrency), ask, wait briefly for a VISCA answer. */
async function tcpSweep(hosts, { port, timeoutMs, concurrency = 64 }) {
  const found = new Map();
  const tryHost = (ip) =>
    new Promise((resolve) => {
      const socket = net.createConnection({ host: ip, port });
      const splitter = new V.MessageSplitter();
      const done = () => {
        socket.destroy();
        resolve();
      };
      socket.setTimeout(timeoutMs, done);
      socket.on('error', done);
      socket.on('connect', () => socket.write(V.inquirePanTilt(1)));
      socket.on('data', (d) => {
        for (const m of splitter.push(d)) {
          const r = V.parseReply(m);
          if (r.kind === 'panTilt' || r.kind === 'error') {
            found.set(ip, { protocol: 'visca-tcp', port, position: r.kind === 'panTilt' ? { pan: r.pan, tilt: r.tilt } : null });
            done();
          }
        }
      });
    });
  const queue = [...hosts];
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length) await tryHost(queue.shift());
  }));
  return found;
}

/**
 * Scan the local network(s) for PTZ cameras.
 * @param {{hosts?:string[], timeoutMs?:number, onvif?:boolean, onvifTarget?:object,
 *          udpPorts?:{port:number, framed:boolean}[], tcpPorts?:number[]}} [opts]
 * @returns {Promise<{networks:string[], scanned:number, cameras:object[]}>}
 */
async function findCameras({
  hosts,
  timeoutMs = 2500,
  onvif = true,
  onvifTarget,
  // 1259 is the VISCA port Datavideo cameras report (PTC-140 web API); 52381 / 5678 are the
  // other common VISCA-over-IP conventions
  udpPorts = [{ port: 52381, framed: true }, { port: 1259, framed: false }, { port: 1259, framed: true }],
  tcpPorts = [5678, 1259],
  datavideo = { port: 80 },
} = {}) {
  const networks = localNetworks();
  const targets = hosts || networks.flatMap((n) => n.hosts);
  const [onvifHits, ...sweeps] = await Promise.all([
    onvif ? onvifDiscover({ timeoutMs, target: onvifTarget }) : Promise.resolve([]),
    ...udpPorts.map((u) => udpSweep(targets, { ...u, timeoutMs })),
    ...tcpPorts.map((port) => tcpSweep(targets, { port, timeoutMs: Math.min(timeoutMs, 800) })),
  ]);

  const byIp = new Map();
  const entry = (ip) => {
    if (!byIp.has(ip)) byIp.set(ip, { ip, name: null, model: null, onvif: false, visca: null });
    return byIp.get(ip);
  };
  for (const h of onvifHits) Object.assign(entry(h.ip), { name: h.name, model: h.model, onvif: true });
  for (const sweep of sweeps) {
    for (const [ip, v] of sweep) {
      const e = entry(ip);
      // prefer the Sony-framed UDP answer (most capable), then the others
      if (!e.visca) e.visca = v;
    }
  }
  // Datavideo cameras describe themselves (model, real VISCA port, RTSP stream names)
  if (datavideo) {
    await Promise.all([...byIp.values()].map(async (e) => {
      const info = await queryDatavideo(e.ip, { port: datavideo.port, timeoutMs: 2500 }).catch(() => null);
      if (!info) return;
      e.datavideo = info;
      e.model = info.model || e.model;
      e.videoUrl = info.videoUrl;
      // found by ONVIF only, or on another port than the one the camera reports: ask that port
      if (info.viscaPort && (!e.visca || e.visca.port !== info.viscaPort)) {
        const pr = await probeCamera(e.ip, {
          timeoutMs: 900,
          candidates: [{ protocol: 'visca-udp-raw', port: info.viscaPort }, { protocol: 'visca-tcp', port: info.viscaPort }, { protocol: 'visca-udp', port: info.viscaPort }],
        }).catch(() => null);
        if (pr?.found) e.visca = { protocol: pr.found.protocol, port: pr.found.port, position: pr.found.position };
      }
    }));
  }

  const cameras = [...byIp.values()].sort((a, b) => ipToInt(a.ip) - ipToInt(b.ip));
  const scannedWhere = hosts ? ['the addresses in PTZ_SCAN_HOSTS'] : networks.map((n) => `${n.address}/24 (${n.iface})`);
  return { networks: scannedWhere, scanned: targets.length, cameras };
}

module.exports = { findCameras, localNetworks, onvifDiscover, parseProbeMatch, udpSweep, tcpSweep };
