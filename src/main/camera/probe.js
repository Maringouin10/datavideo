'use strict';

/**
 * Find out how a camera wants to be talked to.
 *
 * Datavideo lists "VISCA over IP" for the PTC-145T but does not publish the port or framing,
 * and different firmwares / brands use different conventions. This tries the common
 * combinations by sending a harmless position inquiry and seeing which one answers with a
 * well-formed VISCA reply.
 */

const V = require('../visca/commands');
const { createNetworkTransport } = require('../visca/transport');

const CANDIDATES = Object.freeze([
  { protocol: 'visca-udp', port: 52381 }, // Sony-style VISCA over IP
  { protocol: 'visca-tcp', port: 5678 }, // common raw-TCP port (PTZOptics & many OEMs)
  { protocol: 'visca-udp-raw', port: 1259 }, // common raw-UDP port; Datavideo PTC-140 reports VISCA on 1259
  { protocol: 'visca-tcp', port: 1259 },
  { protocol: 'visca-tcp', port: 5002 }, // Datavideo's network control port on some models
  { protocol: 'visca-udp-raw', port: 5002 },
  { protocol: 'visca-udp', port: 1259 },
]);

/** Try one protocol/port. Resolves {ok, protocol, port, ms, position?, error?}. */
async function tryOne(ip, { protocol, port }, timeoutMs) {
  const t = createNetworkTransport({ ip, port, protocol });
  const started = Date.now();
  t.on('error', () => {});
  try {
    const answer = new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), timeoutMs);
      t.on('message', (msg) => {
        const r = V.parseReply(msg);
        if (r.kind === 'panTilt') {
          clearTimeout(timer);
          resolve(r);
        }
      });
      const fire = () => t.send(V.inquirePanTilt(1));
      if (t.isOpen) fire();
      t.once('open', fire);
    });
    await t.open();
    const r = await answer;
    return r
      ? { ok: true, protocol, port, ms: Date.now() - started, position: { pan: r.pan, tilt: r.tilt } }
      : { ok: false, protocol, port, error: 'no answer' };
  } catch (err) {
    return { ok: false, protocol, port, error: err.message };
  } finally {
    t.close();
  }
}

/**
 * @param {string} ip
 * @param {{timeoutMs?:number, candidates?:Array<{protocol:string,port:number}>}} [opts]
 * @returns {Promise<{ip:string, found:object|null, results:object[]}>}
 */
async function probeCamera(ip, { timeoutMs = 800, candidates = CANDIDATES } = {}) {
  if (!ip) throw new Error('probe needs an IP address');
  // in parallel: total time is one timeout, not six
  const results = await Promise.all(candidates.map((c) => tryOne(ip, c, timeoutMs)));
  return { ip, found: results.find((r) => r.ok) || null, results };
}

module.exports = { probeCamera, CANDIDATES };
