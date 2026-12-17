'use strict';

/**
 * config.json handling.
 *
 *   raw      what is on disk (only the keys the user wrote)
 *   config   `raw` merged over DEFAULTS and validated – what the rest of the app uses
 *
 * Mutations (e.g. "save camera positions into a scene") are applied to `raw` and written back
 * atomically, so the file never fills up with expanded defaults and a crash while saving can
 * not leave a half-written file.
 *
 * A broken config must never brick the app: problems are returned as human-readable
 * `warnings`, bad entries are skipped, and only invalid JSON is a hard error.
 */

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PROTOCOLS } = require('./visca/transport');
const { EASINGS, DEFAULT_EASING } = require('./motion/easing');

const DEFAULTS = Object.freeze({
  server: { enabled: true, host: '127.0.0.1', port: 9000, token: '', allowedHosts: [], remoteSettings: false },
  smooth: {
    defaultDurationMs: 4000,
    defaultEasing: DEFAULT_EASING,
    tickHz: 20, // position updates per second sent to each camera while a move runs
    lookaheadMs: 150, // aim this far ahead of "now" on the path so the head never idles between updates
    zoomLookaheadMs: 60, // the zoom motor reacts faster than the pan/tilt head, so it is aimed less far ahead
    speedHeadroom: 1.25, // ask for this much more speed than the path needs
    autoExtendDuration: true, // lengthen a move that is faster than the head can physically go
    finalRepeatMs: 150, // re-send the final position once, in case a UDP packet was lost
    // 'velocity': the head is driven by SPEED (like a joystick that speeds up and slows down along the
    // curve, corrected by the measured position), then lands exactly on the target. No stop-and-go.
    // 'velocity-pt': pan/tilt by speed, zoom by position (if the 8 zoom speeds of a camera are too coarse).
    // 'position': the older way – a new "go to X" every tick (some cameras brake on every new order).
    driveMode: 'velocity',
    velocityLeadMs: 80, // speed of the curve this far ahead: covers command delay and the head's acceleration
  },
  // Physical model of the pan/tilt head. Defaults follow the published PTC-145 specs
  // (pan 340 deg at up to 60 deg/s, tilt -30..+90 deg at up to 30 deg/s, 20x zoom).
  // Units-per-degree and the zoom range are the usual VISCA values – verify on your unit.
  motion: {
    panUnitsPerDegree: 14.4,
    tiltUnitsPerDegree: 14.4,
    panMaxDegPerSec: 60,
    tiltMaxDegPerSec: 30,
    panSpeedIndexMax: 24,
    tiltSpeedIndexMax: 20,
    speedExponent: 1.5,
    panSpeedTableDegPerSec: null,
    tiltSpeedTableDegPerSec: null,
    zoomMaxUnitsPerSec: 6000,
    fallbackPanSpeedIndex: 10,
    fallbackTiltSpeedIndex: 8,
    fovWideDeg: 60, // horizontal field of view with the lens fully wide (tracking maths)
    fovTeleDeg: 3.2, // ... and fully zoomed in
  },
  // Person tracking: the camera follows a person found in its video (see docs/TRACKING.md).
  tracking: {
    enabled: true,
    model: 'nano', // 'nano' (fast, 3.7 MB) or 'tiny' (more accurate, 20 MB, ~4x slower)
    detectFps: 8, // pictures per second sent to the detector
    minScore: 0.45, // confidence needed to count as a person
    videoLatencyMs: 300, // how old a picture already is when it reaches the detector (decode + network)
    responseSeconds: 0.6, // time to close the gap to the person (smaller = snappier, less stable)
    leadSeconds: 0.25, // aim this far ahead of the person's predicted position
    deadbandPct: 4, // no correction inside +-4 % of the field of view
    maxPanDegPerSec: 30,
    maxTiltDegPerSec: 15,
    aimY: 0.42, // where in the picture the person's chest/head should sit (0 = top, 1 = bottom)
    aimHeight: 0.3,
    framing: 'keep', // keep | wide | medium | close
    lostTimeoutMs: 1500,
    autoZoomOut: true,
  },
  polling: { intervalMs: 300 },
  // Live preview: ffmpeg turns each camera's RTSP stream into images for the UI.
  video: { enabled: true, ffmpegPath: '', fps: 15, width: 960 },
  update: { repo: 'maringouin10/datavideo', channel: 'release', branch: 'main', fallbackToBranch: true, token: '', apiBase: 'https://api.github.com' },
  // iPad page: the "smooth path" buttons (one per camera: 1st press stores the END, the next ones travel there)
  ipad: { pathDurationMs: 5000, pathEasing: DEFAULT_EASING },
  smoothPaths: {}, // cameraId -> {pan, tilt, zoom}: end point of the camera's smooth path
  // After Black: when the lights come back, frame every person on stage (see src/main/afterblack)
  afterBlack: {
    positions: {}, // cameraId -> {pan, tilt, zoom}: the camera's own FULL shot, used during the black
    darkLevel: 0.1,
    lightRise: 0.08,
    lightFrames: 3,
    settleMs: 700,
    detectTimeoutMs: 5000,
    armTimeoutMs: 300000,
    toFullMs: 1500,
    frameDurationMs: 2500,
    frameEasing: DEFAULT_EASING,
    marginPct: 12,
    headroomPct: 4,
    maxZoomFrac: 0.8,
    minPersonHeight: 0.04,
  },
  cameras: [],
  scenes: [],
});

const CAMERA_DEFAULTS = Object.freeze({
  enabled: true,
  simulate: false,
  protocol: 'visca-udp',
  viscaAddress: 1,
  limits: { pan: [-2448, 2448], tilt: [-432, 1296], zoom: [0, 16384] },
});

class ConfigError extends Error {}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

/** Deep merge: objects merge key by key, everything else (arrays, scalars) is replaced. */
function merge(base, over) {
  if (!isObj(base) || !isObj(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = isObj(v) && isObj(base[k]) ? merge(base[k], v) : v;
  return out;
}

/** Number within [min,max] or the fallback; records a warning when the value had to be fixed. */
function num(value, fallback, { min = -Infinity, max = Infinity, int = false } = {}, warn, label) {
  if (value === undefined || value === null) return fallback;
  let n = Number(value);
  if (!Number.isFinite(n)) {
    warn?.(`${label}: "${value}" is not a number, using ${fallback}`);
    return fallback;
  }
  if (int) n = Math.round(n);
  if (n < min || n > max) {
    const fixed = Math.min(max, Math.max(min, n));
    warn?.(`${label}: ${n} is outside ${min}..${max}, using ${fixed}`);
    return fixed;
  }
  return n;
}

const slug = (text) =>
  String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'item';

function uniqueId(wanted, taken) {
  let id = wanted;
  for (let i = 2; taken.has(id); i++) id = `${wanted}-${i}`;
  taken.add(id);
  return id;
}

/**
 * Validate + complete a raw config object.
 * @returns {{config: object, warnings: string[]}}
 */
function normalizeConfig(raw) {
  const warnings = [];
  const warn = (m) => warnings.push(m);
  const input = isObj(raw) ? raw : {};
  const cfg = merge(JSON.parse(JSON.stringify(DEFAULTS)), input);

  // ---- server
  // 0 = let the OS pick a free port (used by tests)
  cfg.server.port = num(cfg.server.port, 9000, { min: 0, max: 65535, int: true }, warn, 'server.port');
  cfg.server.host = String(cfg.server.host || '127.0.0.1');
  cfg.server.token = String(cfg.server.token || '');
  cfg.server.allowedHosts = Array.isArray(cfg.server.allowedHosts) ? cfg.server.allowedHosts.map(String) : [];
  cfg.server.enabled = cfg.server.enabled !== false;
  // true: the browser version of the app (/app/) gets the full Settings too (headless server: the only screen)
  cfg.server.remoteSettings = cfg.server.remoteSettings === true;

  // ---- smooth
  const s = cfg.smooth;
  s.defaultDurationMs = num(s.defaultDurationMs, 4000, { min: 0, max: 120000 }, warn, 'smooth.defaultDurationMs');
  s.tickHz = num(s.tickHz, 20, { min: 2, max: 60 }, warn, 'smooth.tickHz');
  s.lookaheadMs = num(s.lookaheadMs, 150, { min: 0, max: 1000 }, warn, 'smooth.lookaheadMs');
  s.zoomLookaheadMs = num(s.zoomLookaheadMs, 60, { min: 0, max: 1000 }, warn, 'smooth.zoomLookaheadMs');
  s.speedHeadroom = num(s.speedHeadroom, 1.25, { min: 1, max: 4 }, warn, 'smooth.speedHeadroom');
  s.driveMode = ['velocity', 'velocity-pt', 'position'].includes(s.driveMode) ? s.driveMode : 'velocity';
  s.velocityLeadMs = num(s.velocityLeadMs, 80, { min: 0, max: 500 }, warn, 'smooth.velocityLeadMs');
  s.finalRepeatMs = num(s.finalRepeatMs, 150, { min: 0, max: 2000 }, warn, 'smooth.finalRepeatMs');
  s.autoExtendDuration = s.autoExtendDuration !== false;
  if (!EASINGS[s.defaultEasing]) {
    warn(`smooth.defaultEasing: unknown easing "${s.defaultEasing}", using ${DEFAULT_EASING}`);
    s.defaultEasing = DEFAULT_EASING;
  }

  cfg.testMode = cfg.testMode === true;

  const tk = cfg.tracking;
  tk.enabled = tk.enabled !== false;
  tk.model = tk.model === 'tiny' ? 'tiny' : 'nano';
  tk.detectFps = num(tk.detectFps, 8, { min: 1, max: 15 }, warn, 'tracking.detectFps');
  tk.minScore = num(tk.minScore, 0.45, { min: 0.1, max: 0.95 }, warn, 'tracking.minScore');
  tk.videoLatencyMs = num(tk.videoLatencyMs, 300, { min: 0, max: 3000 }, warn, 'tracking.videoLatencyMs');
  tk.responseSeconds = num(tk.responseSeconds, 0.6, { min: 0.2, max: 3 }, warn, 'tracking.responseSeconds');
  tk.leadSeconds = num(tk.leadSeconds, 0.25, { min: 0, max: 1.5 }, warn, 'tracking.leadSeconds');
  tk.deadbandPct = num(tk.deadbandPct, 4, { min: 0, max: 20 }, warn, 'tracking.deadbandPct');
  tk.maxPanDegPerSec = num(tk.maxPanDegPerSec, 30, { min: 2, max: 120 }, warn, 'tracking.maxPanDegPerSec');
  tk.maxTiltDegPerSec = num(tk.maxTiltDegPerSec, 15, { min: 2, max: 60 }, warn, 'tracking.maxTiltDegPerSec');
  tk.aimY = num(tk.aimY, 0.42, { min: 0.2, max: 0.8 }, warn, 'tracking.aimY');
  tk.aimHeight = num(tk.aimHeight, 0.3, { min: 0, max: 1 }, warn, 'tracking.aimHeight');
  tk.lostTimeoutMs = num(tk.lostTimeoutMs, 1500, { min: 300, max: 10000 }, warn, 'tracking.lostTimeoutMs');
  tk.autoZoomOut = tk.autoZoomOut !== false;
  if (!['keep', 'wide', 'medium', 'close'].includes(tk.framing)) {
    warn(`tracking.framing: unknown "${tk.framing}", using keep`);
    tk.framing = 'keep';
  }

  cfg.video.enabled = cfg.video.enabled !== false;
  cfg.video.ffmpegPath = String(cfg.video.ffmpegPath || '');
  cfg.video.fps = num(cfg.video.fps, 15, { min: 1, max: 30 }, warn, 'video.fps');
  cfg.video.width = num(cfg.video.width, 960, { min: 160, max: 1920, int: true }, warn, 'video.width');

  cfg.polling.intervalMs = num(cfg.polling.intervalMs, 300, { min: 100, max: 5000 }, warn, 'polling.intervalMs');

  // ---- update
  cfg.update.channel = cfg.update.channel === 'main' ? 'main' : 'release';
  cfg.update.repo = String(cfg.update.repo || '').trim();
  cfg.update.branch = String(cfg.update.branch || 'main').trim();
  cfg.update.token = String(cfg.update.token || '');
  cfg.update.fallbackToBranch = cfg.update.fallbackToBranch !== false;
  // GitHub Enterprise: https://<host>/api/v3
  cfg.update.apiBase = /^https?:\/\/[^\s]+$/.test(cfg.update.apiBase || '') ? cfg.update.apiBase.replace(/\/+$/, '') : 'https://api.github.com';

  // ---- cameras
  const camIds = new Set();
  const rawCameras = Array.isArray(input.cameras) ? input.cameras : [];
  cfg.cameras = [];
  rawCameras.forEach((c, i) => {
    if (!isObj(c)) return warn(`cameras[${i}] is not an object, skipped`);
    const label = `cameras[${i}]`;
    const id = uniqueId(slug(c.id || `cam${i + 1}`), camIds);
    const merged = merge(CAMERA_DEFAULTS, c);
    const protocol = PROTOCOLS[merged.protocol] ? merged.protocol : null;
    if (!protocol) warn(`${label}.protocol: unknown "${merged.protocol}", using ${CAMERA_DEFAULTS.protocol}`);
    const proto = protocol || CAMERA_DEFAULTS.protocol;
    const simulate = merged.simulate === true;
    if (!simulate && !String(merged.ip || '').trim() && merged.enabled !== false) {
      warn(`${label} (${id}): no "ip" set – camera disabled`);
      merged.enabled = false;
    }
    const limits = {};
    for (const axis of ['pan', 'tilt', 'zoom']) {
      const l = merged.limits?.[axis];
      limits[axis] =
        Array.isArray(l) && l.length === 2 && l.every(Number.isFinite) && l[0] < l[1]
          ? [Math.round(l[0]), Math.round(l[1])]
          : CAMERA_DEFAULTS.limits[axis];
    }
    cfg.cameras.push({
      id,
      name: String(merged.name || `Cam ${i + 1}`),
      enabled: merged.enabled !== false,
      simulate,
      ip: String(merged.ip || '').trim(),
      protocol: proto,
      port: num(merged.port, PROTOCOLS[proto].defaultPort, { min: 1, max: 65535, int: true }, warn, `${label}.port`),
      viscaAddress: num(merged.viscaAddress, 1, { min: 1, max: 7, int: true }, warn, `${label}.viscaAddress`),
      limits,
      motion: merge(cfg.motion, isObj(c.motion) ? c.motion : {}),
      pollIntervalMs: cfg.polling.intervalMs,
      tracking: merge(cfg.tracking, isObj(c.tracking) ? c.tracking : {}),
      // e.g. rtsp://192.168.1.101:554/... – copy it from the camera's web page
      videoUrl: typeof merged.videoUrl === 'string' && /^[a-z][a-z0-9+.-]*:\/\//i.test(merged.videoUrl.trim()) ? merged.videoUrl.trim() : '',
      videoUser: String(merged.videoUser || ''),
      videoPassword: String(merged.videoPassword || ''),
    });
  });

  // ---- scenes
  const sceneIds = new Set();
  const rawScenes = Array.isArray(input.scenes) ? input.scenes : [];
  cfg.scenes = [];
  rawScenes.forEach((sc, i) => {
    if (!isObj(sc)) return warn(`scenes[${i}] is not an object, skipped`);
    const name = String(sc.name || `Scene ${i + 1}`);
    const id = uniqueId(slug(sc.id || name), sceneIds);
    const label = `scene "${name}"`;
    const targets = {};
    for (const [camId, t] of Object.entries(isObj(sc.cameras) ? sc.cameras : {})) {
      if (!camIds.has(camId)) {
        warn(`${label}: unknown camera "${camId}" (known: ${[...camIds].join(', ') || 'none'}), skipped`);
        continue;
      }
      if (!isObj(t)) continue;
      const cam = cfg.cameras.find((c) => c.id === camId);
      const entry = {};
      if (t.preset !== undefined) {
        entry.preset = num(t.preset, 0, { min: 0, max: 254, int: true }, warn, `${label}.${camId}.preset`);
      }
      for (const axis of ['pan', 'tilt', 'zoom']) {
        if (t[axis] === undefined) continue;
        const [lo, hi] = cam.limits[axis];
        entry[axis] = num(t[axis], 0, { min: lo, max: hi, int: true }, warn, `${label}.${camId}.${axis}`);
      }
      if (Object.keys(entry).length) targets[camId] = entry;
    }
    const scene = { id, name, color: /^#[0-9a-f]{6}$/i.test(sc.color || '') ? sc.color : null, cameras: targets };
    if (sc.durationMs !== undefined) scene.durationMs = num(sc.durationMs, undefined, { min: 0, max: 120000 }, warn, `${label}.durationMs`);
    if (sc.easing !== undefined) {
      if (EASINGS[sc.easing]) scene.easing = sc.easing;
      else warn(`${label}: unknown easing "${sc.easing}", ignored`);
    }
    cfg.scenes.push(scene);
  });

  // ---- iPad smooth paths + After Black (positions per camera)
  const positionsFor = (src, label) => {
    const out = {};
    for (const [camId, t] of Object.entries(isObj(src) ? src : {})) {
      const cam = cfg.cameras.find((c) => c.id === camId);
      if (!cam) {
        warn(`${label}: unknown camera "${camId}", skipped`);
        continue;
      }
      if (!isObj(t) || !['pan', 'tilt', 'zoom'].every((a) => Number.isFinite(Number(t[a])))) {
        warn(`${label}.${camId}: needs pan, tilt and zoom numbers, skipped`);
        continue;
      }
      out[camId] = {};
      for (const axis of ['pan', 'tilt', 'zoom']) {
        const [lo, hi] = cam.limits[axis];
        out[camId][axis] = num(t[axis], 0, { min: lo, max: hi, int: true }, warn, `${label}.${camId}.${axis}`);
      }
    }
    return out;
  };
  cfg.ipad.pathDurationMs = num(cfg.ipad.pathDurationMs, 5000, { min: 0, max: 120000 }, warn, 'ipad.pathDurationMs');
  if (!EASINGS[cfg.ipad.pathEasing]) {
    warn(`ipad.pathEasing: unknown easing "${cfg.ipad.pathEasing}", using ${DEFAULT_EASING}`);
    cfg.ipad.pathEasing = DEFAULT_EASING;
  }
  cfg.smoothPaths = positionsFor(input.smoothPaths, 'smoothPaths');
  const ab = cfg.afterBlack;
  ab.positions = positionsFor(input.afterBlack?.positions, 'afterBlack.positions');
  ab.darkLevel = num(ab.darkLevel, 0.1, { min: 0.01, max: 0.6 }, warn, 'afterBlack.darkLevel');
  ab.lightRise = num(ab.lightRise, 0.08, { min: 0.01, max: 0.8 }, warn, 'afterBlack.lightRise');
  ab.lightFrames = num(ab.lightFrames, 3, { min: 1, max: 30, int: true }, warn, 'afterBlack.lightFrames');
  ab.settleMs = num(ab.settleMs, 700, { min: 0, max: 10000 }, warn, 'afterBlack.settleMs');
  ab.detectTimeoutMs = num(ab.detectTimeoutMs, 5000, { min: 1000, max: 60000 }, warn, 'afterBlack.detectTimeoutMs');
  ab.armTimeoutMs = num(ab.armTimeoutMs, 300000, { min: 10000, max: 3600000 }, warn, 'afterBlack.armTimeoutMs');
  ab.toFullMs = num(ab.toFullMs, 1500, { min: 0, max: 30000 }, warn, 'afterBlack.toFullMs');
  ab.frameDurationMs = num(ab.frameDurationMs, 2500, { min: 0, max: 60000 }, warn, 'afterBlack.frameDurationMs');
  ab.marginPct = num(ab.marginPct, 12, { min: 0, max: 40 }, warn, 'afterBlack.marginPct');
  ab.headroomPct = num(ab.headroomPct, 4, { min: -20, max: 20 }, warn, 'afterBlack.headroomPct');
  ab.maxZoomFrac = num(ab.maxZoomFrac, 0.8, { min: 0, max: 1 }, warn, 'afterBlack.maxZoomFrac');
  ab.minPersonHeight = num(ab.minPersonHeight, 0.04, { min: 0, max: 0.5 }, warn, 'afterBlack.minPersonHeight');
  if (!EASINGS[ab.frameEasing]) {
    warn(`afterBlack.frameEasing: unknown easing "${ab.frameEasing}", using ${DEFAULT_EASING}`);
    ab.frameEasing = DEFAULT_EASING;
  }

  if (!cfg.cameras.length) warn('No cameras configured – add some under "cameras" in config.json');
  return { config: cfg, warnings };
}

// -------------------------------------------------------------------------------------------

/** Atomic write: temp file in the same folder, then rename over the target. */
function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

class ConfigStore extends EventEmitter {
  /**
   * @param {string} file     the config.json to use (created from `defaultFile` if missing)
   * @param {string} [defaultFile] template copied on first run (packaged apps keep it read-only)
   */
  constructor(file, defaultFile) {
    super();
    this.file = file;
    this.defaultFile = defaultFile;
    this.raw = {};
    this.config = null;
    this.warnings = [];
    this.loadError = null;
  }

  /** Read + normalise the file. Invalid JSON keeps the previous good config (or defaults). */
  load() {
    try {
      if (!fs.existsSync(this.file) && this.defaultFile && fs.existsSync(this.defaultFile)) {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        fs.copyFileSync(this.defaultFile, this.file);
      }
      const text = fs.readFileSync(this.file, 'utf8');
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (e) {
        throw new ConfigError(`${path.basename(this.file)} is not valid JSON: ${e.message}`);
      }
      this.raw = parsed;
      this.loadError = null;
    } catch (e) {
      this.loadError = e.message;
      if (!this.config) this.raw = {}; // first load failed: run on defaults so the UI can still show the problem
    }
    const { config, warnings } = normalizeConfig(this.raw);
    this.config = config;
    this.warnings = this.loadError ? [this.loadError, ...warnings] : warnings;
    this.emit('change', this.config);
    return this.config;
  }

  /**
   * Change the file through `mutator(raw)`. The change is validated first; if it would make
   * the config unusable it is rejected and nothing is written.
   */
  update(mutator) {
    const draft = JSON.parse(JSON.stringify(this.raw));
    mutator(draft);
    const { config, warnings } = normalizeConfig(draft);
    writeJsonAtomic(this.file, draft);
    this.raw = draft;
    this.config = config;
    this.warnings = warnings;
    this.loadError = null;
    this.emit('change', this.config);
    return this.config;
  }
}

module.exports = { DEFAULTS, CAMERA_DEFAULTS, ConfigError, ConfigStore, normalizeConfig, writeJsonAtomic, merge, slug };
