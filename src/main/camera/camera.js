'use strict';

/**
 * One physical (or simulated) PTZ camera.
 *
 * Responsibilities
 *   - own the transport (UDP/TCP/simulation) and decode what comes back
 *   - poll the position a few times a second -> `position`, `online`
 *   - offer small, intention-revealing commands (moveAbsolute, jog, stopMotion, home, presets)
 *   - answer one-off position inquiries for the motion engine
 *
 * The motion engine decides WHEN and WHERE to move; this class only knows HOW to talk VISCA.
 */

const { EventEmitter } = require('node:events');
const V = require('../visca/commands');
const { createNetworkTransport } = require('../visca/transport');
const { SimTransport } = require('../sim/sim-transport');
const { VirtualCamera } = require('../sim/virtual-camera');
const { createSpeedModel } = require('../motion/speed-model');
const { PoseHistory } = require('../tracking/pose');
const { velocityToDrive } = require('../tracking/drive');
const { zoomFraction } = require('../tracking/fov');
const { silent } = require('../logger');

class Camera extends EventEmitter {
  /**
   * @param {object} config  one normalised entry of config.cameras (see config.js)
   * @param {{logger?:import('../logger').Logger, transportFactory?:Function}} [deps]
   */
  constructor(config, { logger = silent, transportFactory } = {}) {
    super();
    this.config = config;
    this.id = config.id;
    this.log = logger.scope(config.id);
    this.transportFactory = transportFactory || ((cfg) => this._defaultTransport(cfg));

    this.transport = null;
    this.started = false;
    this.online = false;
    this.position = null; // last position REPORTED by the camera {pan,tilt,zoom}
    this.positionAt = 0; // performance.now() of that report
    this.commanded = null; // last absolute target we SENT
    this.lastSeen = 0;
    this.error = null;
    this.misses = 0;
    this.jogTimer = null;
    this.jogging = false;
    this.waiters = new Set();
    this._reported = {}; // latest value of every axis the camera has reported
    this.poses = new PoseHistory(); // where the camera pointed, over the last seconds (person tracking)
    this.trackKey = null;
    this.trackSentAt = 0;
    this.lastWarn = new Map(); // key -> timestamp, to throttle repeating warnings
    this.stats = { sent: 0, received: 0, errors: 0 };

    const m = config.motion;
    const toUnits = (table, perDeg) => (Array.isArray(table) ? table.map((d) => d * perDeg) : null);
    this.speed = {
      pan: createSpeedModel({
        maxIndex: m.panSpeedIndexMax,
        maxUnitsPerSec: m.panMaxDegPerSec * m.panUnitsPerDegree,
        exponent: m.speedExponent,
        tableUnitsPerSec: toUnits(m.panSpeedTableDegPerSec, m.panUnitsPerDegree),
      }),
      tilt: createSpeedModel({
        maxIndex: m.tiltSpeedIndexMax,
        maxUnitsPerSec: m.tiltMaxDegPerSec * m.tiltUnitsPerDegree,
        exponent: m.speedExponent,
        tableUnitsPerSec: toUnits(m.tiltSpeedTableDegPerSec, m.tiltUnitsPerDegree),
      }),
    };
    /** Zoom has no speed index in VISCA direct mode, so only a physical limit is needed. */
    this.zoomMaxUnitsPerSec = m.zoomMaxUnitsPerSec;
  }

  _defaultTransport(cfg) {
    if (cfg.simulate) return new SimTransport({ camera: new VirtualCamera({ limits: cfg.limits }) });
    return createNetworkTransport(cfg);
  }

  // ----- lifecycle ----------------------------------------------------------------------------

  async start() {
    if (this.started) return;
    this.started = true;
    this.transport = this.transportFactory(this.config);
    this.transport.on('message', (msg) => this._onMessage(msg));
    this.transport.on('error', (err) => this._onTransportError(err));
    this.transport.on('close', () => this._setOnline(false, 'connection closed'));
    this.transport.on('open', () => this.log.info(`transport open (${this.describe()})`));
    this.transport.on('note', (text) => this.log.info(text));
    this.transport.on('ignored', (data, why) => {
      this.log.debug(`<~ ${V.toHex(data.subarray(0, 32))}${data.length > 32 ? ' …' : ''} ignored: ${why}`);
      this.warnOnce(`ignored:${why.split(' ')[0]}`, `received a packet that is not used (${why}) – enable "Show VISCA traffic" in the Log for details`, 60000);
    });
    try {
      await this.transport.open();
    } catch (err) {
      this._onTransportError(err);
    }
    this._poll();
  }

  stop() {
    this.started = false;
    clearTimeout(this.pollTimer);
    clearTimeout(this.jogTimer);
    for (const w of this.waiters) w.reject(new Error('camera stopped'));
    this.waiters.clear();
    this.transport?.close();
    this.transport = null;
    this._setOnline(false, 'stopped');
  }

  describe() {
    const c = this.config;
    return c.simulate ? 'simulated' : `${c.protocol} ${c.ip}:${c.port}`;
  }

  /** Plain-object view for the UI / API. */
  snapshot() {
    const c = this.config;
    return {
      id: this.id,
      name: c.name,
      enabled: c.enabled,
      simulate: !!c.simulate,
      ip: c.ip,
      port: c.port,
      protocol: c.protocol,
      viscaAddress: c.viscaAddress,
      limits: c.limits,
      videoUrl: c.videoUrl ? c.videoUrl.replace(/(\/\/[^:/@]+:)[^@/]*@/, '$1•••@') : '',
      unitsPerDegree: { pan: c.motion.panUnitsPerDegree, tilt: c.motion.tiltUnitsPerDegree },
      online: this.online,
      // simulated heads: read the live physics instead of the last poll, for a fluid preview
      position: this.config.simulate && this.transport?.camera
        ? (({ pan, tilt, zoom }) => ({ pan: Math.round(pan), tilt: Math.round(tilt), zoom: Math.round(zoom) }))(this.transport.camera.position)
        : this.position,
      commanded: this.commanded,
      jogging: this.jogging,
      error: this.error,
    };
  }

  // ----- polling / state ----------------------------------------------------------------------

  _poll() {
    if (!this.started) return;
    const interval = this.config.pollIntervalMs;
    this.inquirePosition(Math.min(600, interval * 2 + 100))
      .then(() => {
        this.misses = 0;
      })
      .catch(() => {
        // A camera that keeps talking (ACKs, partial answers) is alive even if this particular
        // position request was not answered completely: only silence counts as a miss.
        if (Date.now() - this.lastSeen < interval * 3 + 600) return;
        this.misses++;
        if (this.misses >= 3) {
          this._setOnline(false, this.everHeard
            ? 'no reply any more'
            : 'no reply to position requests (control commands are still sent – see the Log tab)');
        }
      })
      .finally(() => {
        if (this.started) this.pollTimer = setTimeout(() => this._poll(), interval);
      });
  }

  _setOnline(online, reason) {
    if (this.online === online) {
      // already offline (e.g. never answered): still record WHY, so the UI can explain it
      if (!online && reason && this.error !== reason) {
        this.error = reason;
        this.emit('change');
      }
      return;
    }
    this.online = online;
    if (online) {
      this.error = null;
      this.log.info('online');
    } else {
      if (reason) this.error = reason;
      this.log.warn(`offline (${reason || 'unknown'})`);
    }
    this.emit('change');
  }

  _onTransportError(err) {
    this.error = err.message;
    this.warnOnce('transport', `transport error: ${err.message}`);
  }

  /** Log a warning at most once every few seconds per key (avoids flooding at 20 commands/s). */
  warnOnce(key, text, everyMs = 5000) {
    const now = Date.now();
    if (now - (this.lastWarn.get(key) || 0) < everyMs) return;
    this.lastWarn.set(key, now);
    this.log.warn(text);
  }

  _onMessage(msg) {
    this.stats.received++;
    this.lastSeen = Date.now();
    this.everHeard = true;
    this.misses = 0;
    this._setOnline(true);
    this.log.debug(`<- ${V.toHex(msg)}`);
    const r = V.parseReply(msg);
    switch (r.kind) {
      case 'panTilt':
        this._onPosition({ pan: r.pan, tilt: r.tilt }, 'panTilt');
        break;
      case 'zoom':
        this.zoomSilent = 0;
        this._onPosition({ zoom: r.zoom }, 'zoom');
        break;
      case 'error':
        this.stats.errors++;
        // "command canceled" is normal: a newer move replaced the one that was running.
        if (r.code === 0x04) break;
        if (r.code === 0x03) this.warnOnce('full', 'camera command buffer full – lower smooth.tickHz if this repeats');
        else this.warnOnce(`err${r.code}`, `camera reported: ${r.name}`);
        break;
      case 'unknown':
        // Not a reply format we know: log the raw bytes once so a firmware difference can be
        // diagnosed from the Log tab.
        this.warnOnce(`unknown:${msg.length}:${msg[1]}`, `unrecognised reply from the camera: ${V.toHex(msg)}`, 60000);
        break;
      default:
        break; // ACK / completion need no action
    }
  }

  /**
   * An inquiry answer arrived: publish it and hand it to anybody waiting for a fresh reading.
   * `position` is only published once all three axes have been reported at least once.
   */
  _onPosition(fields, kind) {
    this._reported = { ...this._reported, ...fields };
    const { pan, tilt, zoom } = this._reported;
    if (pan !== undefined && tilt !== undefined && zoom !== undefined) {
      this.position = { pan, tilt, zoom };
      this.positionAt = performance.now(); // when it was measured (used for closed-loop tracking)
    }
    for (const w of [...this.waiters]) {
      w.got[kind] = fields;
      if (w.got.panTilt && w.got.zoom) {
        this.waiters.delete(w);
        clearTimeout(w.timer);
        const reading = { ...w.got.panTilt, ...w.got.zoom };
        this._recordPose(reading);
        w.resolve(reading);
      }
    }
    this._setOnline(true);
    this.emit('change');
  }

  /**
   * Remember where the camera points (for person tracking). Only called with a COMPLETE reading:
   * the camera answers pan/tilt and zoom in two replies a few ms apart, and two samples that close
   * together would make "where is it now" extrapolation wildly wrong.
   */
  _recordPose({ pan, tilt, zoom }) {
    const m = this.config.motion;
    this.poses.add(performance.now(), {
      panDeg: pan / m.panUnitsPerDegree,
      tiltDeg: tilt / m.tiltUnitsPerDegree,
      zoomFrac: zoomFraction(zoom, this.config.limits.zoom),
    });
  }

  /**
   * Ask the camera where it is right now (fresh reading, not the cached one).
   * @returns {Promise<{pan:number,tilt:number,zoom:number}>} rejects after timeoutMs
   */
  inquirePosition(timeoutMs = 400) {
    return new Promise((resolve, reject) => {
      const waiter = { got: {}, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        this.waiters.delete(waiter);
        if (waiter.got.panTilt) {
          // Pan/tilt answered but zoom did not: some firmwares ignore the zoom inquiry over IP.
          this.zoomSilent = (this.zoomSilent || 0) + 1;
          if (this.zoomSilent >= 3) this.warnOnce('zoomsilent', 'the camera answers pan/tilt but not zoom position requests – zoom is shown from the last command', 60000);
          const zoom = this._reported.zoom ?? this.commanded?.zoom ?? this.config.limits.zoom[0];
          const pos = { ...waiter.got.panTilt, zoom };
          this.position = pos;
          this.positionAt = performance.now();
          this._recordPose(pos);
          this.emit('change');
          resolve(pos);
          return;
        }
        reject(new Error(`${this.id}: no position reply within ${timeoutMs} ms`));
      }, timeoutMs);
      this.waiters.add(waiter);
      const address = this.config.viscaAddress;
      const sent = this.send(V.inquirePanTilt(address), 'inquire') && this.send(V.inquireZoom(address), 'inquire');
      if (!sent) {
        clearTimeout(waiter.timer);
        this.waiters.delete(waiter);
        reject(new Error(`${this.id}: not connected`));
      }
    });
  }

  // ----- sending ------------------------------------------------------------------------------

  /** Fire-and-forget: returns false if the transport cannot take the message right now. */
  send(message, tag = 'cmd') {
    if (!this.transport) return false;
    const ok = this.transport.send(message);
    if (ok) {
      this.stats.sent++;
      this.log.debug(`-> ${V.toHex(message)} (${tag})`);
    }
    return ok;
  }

  /**
   * Move to an absolute position. Omitted axes are left alone.
   * @param {{pan?:number,tilt?:number,zoom?:number,panSpeed?:number,tiltSpeed?:number}} p
   */
  moveAbsolute({ pan, tilt, zoom, panSpeed = 1, tiltSpeed = 1 }) {
    const address = this.config.viscaAddress;
    // a pan/tilt "go to" replaces any standing speed order: its dead-man must not stop this move later
    // (a zoom-only "go to" leaves a running pan/tilt drive and its dead-man alone)
    if ((pan !== undefined || tilt !== undefined) && (this.trackKey || this.jogging)) {
      clearTimeout(this.jogTimer);
      this.jogging = false;
      this.lastJogKey = null;
      this.trackKey = null;
      this.drivePt = null;
      this.driveZ = null;
    }
    const { limits } = this.config;
    const clamp = (v, [lo, hi]) => Math.min(hi, Math.max(lo, Math.round(v)));
    const target = { ...(this.commanded || this.position || {}) };
    if (pan !== undefined || tilt !== undefined) {
      const p = pan !== undefined ? clamp(pan, limits.pan) : this.commanded?.pan ?? this.position?.pan ?? 0;
      const t = tilt !== undefined ? clamp(tilt, limits.tilt) : this.commanded?.tilt ?? this.position?.tilt ?? 0;
      this.send(V.panTiltAbsolute({ address, panSpeed, tiltSpeed, pan: p, tilt: t }), 'pan/tilt');
      target.pan = p;
      target.tilt = t;
    }
    if (zoom !== undefined) {
      const z = clamp(zoom, limits.zoom);
      this.send(V.zoomDirect({ address, zoom: z }), 'zoom');
      target.zoom = z;
    }
    this.commanded = target;
  }

  /** Halt pan/tilt and zoom wherever they are. */
  stopMotion() {
    const address = this.config.viscaAddress;
    clearTimeout(this.jogTimer);
    this.jogging = false;
    this.lastJogKey = null;
    this.trackKey = null;
    this.drivePt = null;
    this.driveZ = null;
    this.send(V.panTiltStop(address), 'stop');
    this.send(V.zoomVariable({ address, direction: 0 }), 'zoom stop');
    this.commanded = null;
    this.emit('change');
  }

  /**
   * Joystick-style movement with a dead-man switch: if no new jog command arrives within
   * `ttlMs` the camera is stopped automatically (a lost "button released" event must never
   * leave a camera running into its end stop).
   *
   * pan/tilt/zoom are ANALOG values in -1..+1 (a direction button simply sends ±1): how far
   * the stick is pushed sets the speed of that axis, so a shallow diagonal really is shallow.
   * speed (0..1) is the overall maximum.
   * @param {{pan?:number,tilt?:number,zoom?:number,speed?:number,ttlMs?:number}} p
   */
  jog({ pan = 0, tilt = 0, zoom = 0, speed = 0.5, ttlMs = 600 }) {
    const address = this.config.viscaAddress;
    const m = this.config.motion;
    const limit = Math.min(1, Math.max(0.02, speed));
    const axis = (v) => Math.max(-1, Math.min(1, Number(v) || 0));
    [pan, tilt, zoom] = [axis(pan), axis(tilt), axis(zoom)];
    clearTimeout(this.jogTimer);
    if (!pan && !tilt && !zoom) return this.stopMotion();
    // VISCA index 1 is the slowest speed; a stick barely out of the centre still moves.
    const index = (v, max) => Math.max(1, Math.round(Math.abs(v) * limit * max));
    const pt = {
      address,
      panSpeed: index(pan, m.panSpeedIndexMax),
      tiltSpeed: index(tilt, m.tiltSpeedIndexMax),
      panDir: Math.sign(pan),
      tiltDir: Math.sign(tilt),
    };
    const z = { address, direction: Math.sign(zoom), speed: zoom ? Math.max(0, Math.round(Math.abs(zoom) * limit * 7)) : 0 };
    // The dead-man refresh repeats identical commands several times a second: only send changes.
    const key = JSON.stringify([pt, z]);
    if (key !== this.lastJogKey || !this.jogging) {
      this.send(V.panTiltDrive(pt), 'jog');
      this.send(V.zoomVariable(z), 'jog zoom');
      this.lastJogKey = key;
    }
    this.jogging = true;
    this.commanded = null;
    this.jogTimer = setTimeout(() => {
      this.log.warn('jog dead-man timeout: stopping');
      this.stopMotion();
    }, ttlMs);
    this.emit('change');
    return undefined;
  }

  /**
   * Speed-controlled movement for person tracking: degrees per second -> VISCA drive.
   * Like jog(), protected by a dead-man timer: if the tracker stops updating (crash, lost video)
   * the camera stops by itself after `ttlMs`.
   * @param {{panDegPerSec:number,tiltDegPerSec:number,zoomDir:number,zoomLevel:number}} v
   */
  trackDrive(v, { ttlMs = 900 } = {}) {
    const m = this.config.motion;
    this.drive(velocityToDrive(v, this.speed, { pan: m.panUnitsPerDegree, tilt: m.tiltUnitsPerDegree }), { ttlMs, tag: 'track' });
  }

  /**
   * Standing speed order (VISCA drive): pan/tilt direction + speed index, zoom direction + speed 0..7.
   * Only changes are sent (plus a refresh every 400 ms). Dead-man: without a new call within
   * `ttlMs` the camera stops by itself. `zoomDir: undefined` leaves the zoom alone.
   * @param {{panDir:number,panSpeed:number,tiltDir:number,tiltSpeed:number,zoomDir?:number,zoomSpeed?:number}} d
   */
  drive(d, { ttlMs = 900, tag = 'drive' } = {}) {
    const address = this.config.viscaAddress;
    const key = JSON.stringify(d);
    const now = performance.now();
    if (key !== this.trackKey || now - this.trackSentAt > 400) {
      const pt = JSON.stringify([d.panDir, d.panSpeed, d.tiltDir, d.tiltSpeed]);
      const z = JSON.stringify([d.zoomDir, d.zoomSpeed]);
      const refresh = now - this.trackSentAt > 400;
      if (refresh || pt !== this.drivePt) this.send(V.panTiltDrive({ address, panSpeed: d.panSpeed, tiltSpeed: d.tiltSpeed, panDir: d.panDir, tiltDir: d.tiltDir }), tag);
      if (d.zoomDir !== undefined && (refresh || z !== this.driveZ)) this.send(V.zoomVariable({ address, direction: d.zoomDir, speed: d.zoomSpeed }), `${tag} zoom`);
      this.drivePt = pt;
      this.driveZ = z;
      this.trackKey = key;
      this.trackSentAt = now;
    }
    this.commanded = null;
    clearTimeout(this.jogTimer);
    this.jogTimer = setTimeout(() => {
      this.log.warn(`${tag} dead-man timeout: stopping`);
      this.trackKey = null;
      this.stopMotion();
    }, ttlMs);
  }

  /** Where the camera points now (extrapolated from the newest reading), or null before the first reading. */
  poseNow() {
    return this.poses.at(performance.now());
  }

  /** Read the position faster while tracking needs fresh readings. */
  setPollInterval(ms) {
    this.config = { ...this.config, pollIntervalMs: ms };
  }

  home() {
    this.commanded = null;
    this.send(V.home(this.config.viscaAddress), 'home');
  }

  recallPreset(number) {
    this.commanded = null;
    this.send(V.preset({ address: this.config.viscaAddress, action: 'recall', number }), 'preset recall');
  }

  storePreset(number) {
    this.send(V.preset({ address: this.config.viscaAddress, action: 'store', number }), 'preset store');
  }
}

module.exports = { Camera };
