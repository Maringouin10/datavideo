'use strict';

/**
 * The controller is the single place where "things the user can do" live.
 *
 * Every action (recall a scene, Smooth-to-Point, jog, stop, save a scene, ...) is a named
 * method in ACTIONS. The Electron UI calls them over IPC, the Stream Deck / Companion calls
 * them over HTTP or WebSocket – same code, same validation, same result. That is what
 * guarantees every button in the app can also be put on a Stream Deck key.
 *
 * It also owns the cameras (created from config.json) and the motion engine, and publishes a
 * throttled `state` snapshot for the UI and WebSocket clients.
 */

const { EventEmitter } = require('node:events');
const { Camera } = require('./camera/camera');
const { MotionEngine } = require('./motion/engine');
const { listEasings, EASINGS } = require('./motion/easing');
const { probeCamera } = require('./camera/probe');
const { findCameras } = require('./camera/discovery');
const { TrackingManager } = require('./tracking/manager');
const { AfterBlackManager } = require('./afterblack/afterblack');
const { FRAMING } = require('./tracking/follow');
const { PROTOCOLS } = require('./visca/transport');
const { slug } = require('./config');

class ActionError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const isNum = (v) => v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v));
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const yes = (v) => v === true || v === 'true' || v === '1' || v === 1 || v === 'on';
const rounded = (pos) => ({ pan: Math.round(pos.pan), tilt: Math.round(pos.tilt), zoom: Math.round(pos.zoom) });

class Controller extends EventEmitter {
  /**
   * @param {{configStore:import('./config').ConfigStore, logger:import('./logger').Logger,
   *          appInfo:object, forceSimulate?:boolean, hooks?:object}} deps
   *   hooks: optional platform actions supplied by the Electron shell / updater
   *   ({checkUpdate, installUpdate, revertUpdate, updateStatus, openConfigFolder, serverStatus})
   */
  constructor({ configStore, logger, appInfo, forceSimulate = false, hooks = {} }) {
    super();
    this.store = configStore;
    this.logger = logger;
    this.log = logger.scope('app');
    this.appInfo = appInfo;
    this.forceSimulate = forceSimulate;
    this.hooks = hooks;
    this.cameras = new Map();
    this.activeSceneId = null;
    this.transition = null; // set in init() from config
    this.dirty = true;

    this.engine = new MotionEngine({
      getCamera: (id) => this.cameras.get(id),
      getSettings: () => this.config.smooth,
      logger,
    });
    for (const ev of ['start', 'tick', 'end']) this.engine.on(ev, () => this.markDirty());

    this.tracking = new TrackingManager({ getCamera: (id) => this.cameras.get(id), logger });
    this.tracking.on('change', () => this.markDirty());
    this.tracking.on('boxes', (b) => this.emit('boxes', b));
    this.tracking.on('stopped', (n) => this.emit('notice', { level: 'warn', text: `${this.cameras.get(n.camera)?.config.name || n.camera}: tracking stopped – ${n.reason}` }));

    // After Black: its own moves go straight to the engine (they must not cancel After Black itself)
    this.afterBlack = new AfterBlackManager({
      getCamera: (id) => this.cameras.get(id),
      getSettings: () => this.config.afterBlack,
      getFull: (id) => this.config.afterBlack.positions[id] || null,
      moveTo: (camera, target, opts) => {
        this.activeSceneId = null;
        return this.engine.moveTo([{ camera, ...target }], opts);
      },
      cancelMove: (id) => this.engine.cancel({ cameraIds: [id], stop: true }),
      world: this.tracking.world,
      worldStart: () => this.tracking.worldStart,
      logger,
    });
    this.afterBlack.on('change', () => this.markDirty());
    this.afterBlack.on('finished', (n) => this.emit('notice', { level: n.result === 'framed' ? 'info' : 'warn', text: `${this.cameras.get(n.camera)?.config.name || n.camera} – After Black: ${n.text}` }));
  }

  get config() {
    return this.store.config;
  }

  async init() {
    const s = this.config.smooth;
    this.transition = { durationMs: s.defaultDurationMs, easing: s.defaultEasing, useSceneTiming: true };
    this.store.on('change', () => this._syncCameras().catch((e) => this.log.error(e.message)));
    await this._syncCameras();
    this.stateTimer = setInterval(() => {
      // simulated heads move without telling anyone: keep the preview fluid while any is moving
      for (const c of this.cameras.values()) if (c.config.simulate && c.transport?.camera && (c.transport.camera.pan.moving || c.transport.camera.tilt.moving || c.transport.camera.zoom.moving)) this.dirty = true;
      if (!this.dirty) return;
      this.dirty = false;
      this.emit('state', this.getState());
    }, 100);
    this.stateTimer.unref?.();
    for (const w of this.store.warnings) this.log.warn(`config: ${w}`);
  }

  async shutdown() {
    clearInterval(this.stateTimer);
    this.tracking.shutdown();
    this.afterBlack.shutdown();
    this.engine.cancel({ stop: false });
    for (const cam of this.cameras.values()) cam.stop();
    this.cameras.clear();
  }

  markDirty() {
    this.dirty = true;
  }

  /** Create / restart / remove Camera objects so they match config.cameras. */
  /** Test mode: every camera replaced by a simulator (--simulate flag, or the in-app toggle saved in config.json). */
  get simulateAll() {
    return this.forceSimulate || this.config.testMode === true;
  }

  async _syncCameras() {
    // In test mode a camera without an IP still gets a simulator, so the app can be tried out of the box.
    const asTest = (c) => ({ ...c, simulate: true, enabled: c.enabled || !c.ip });
    const wanted = new Map(this.config.cameras.map((c) => [c.id, this.simulateAll ? asTest(c) : c]));
    for (const [id, cam] of this.cameras) {
      const next = wanted.get(id);
      if (!next || JSON.stringify(next) !== JSON.stringify(cam.config)) {
        this.engine.cancel({ cameraIds: [id], stop: false });
        this.tracking.stop(id, 'camera settings changed');
        this.afterBlack.cancel(id, 'camera settings changed');
        cam.stop();
        this.cameras.delete(id);
      }
    }
    const starting = [];
    for (const [id, cfg] of wanted) {
      if (this.cameras.has(id)) continue;
      const cam = new Camera(cfg, { logger: this.logger });
      cam.on('change', () => this.markDirty());
      this.cameras.set(id, cam);
      if (cfg.enabled) starting.push(cam.start());
    }
    // keep config order
    this.cameras = new Map([...wanted.keys()].filter((id) => this.cameras.has(id)).map((id) => [id, this.cameras.get(id)]));
    await Promise.all(starting);
    this.markDirty();
  }

  // ----- helpers ------------------------------------------------------------------------------

  /** Accepts "cam2", "2" (1-based position) or the camera name. */
  resolveCamera(ref) {
    if (ref === undefined || ref === null || ref === '') throw new ActionError('camera is required');
    const key = String(ref).trim();
    if (this.cameras.has(key)) return this.cameras.get(key);
    const list = [...this.cameras.values()];
    if (/^\d+$/.test(key) && list[Number(key) - 1]) return list[Number(key) - 1];
    const byName = list.find((c) => c.config.name.toLowerCase() === key.toLowerCase());
    if (byName) return byName;
    throw new ActionError(`unknown camera "${ref}" (have: ${list.map((c) => c.id).join(', ')})`, 404);
  }

  resolveCameras(ref) {
    if (ref === undefined || ref === null || ref === '' || ref === 'all') return [...this.cameras.values()];
    const parts = Array.isArray(ref) ? ref : String(ref).split(',');
    return parts.map((p) => this.resolveCamera(p));
  }

  resolveScene(ref) {
    const key = String(ref ?? '').trim();
    const scenes = this.config.scenes;
    const scene =
      scenes.find((s) => s.id === key) ||
      (/^\d+$/.test(key) ? scenes[Number(key) - 1] : null) ||
      scenes.find((s) => s.name.toLowerCase() === key.toLowerCase());
    if (!scene) throw new ActionError(`unknown scene "${ref}" (have: ${scenes.map((s) => s.id).join(', ') || 'none'})`, 404);
    return scene;
  }

  /** Any manual action on a camera ends person tracking on it (the operator takes over). */
  _manual(cameraIds, reason) {
    for (const id of cameraIds) {
      this.tracking.stop(id, reason);
      this.afterBlack.cancel(id, reason);
    }
  }

  /** Read one camera's live position, for "save this point" buttons. */
  async _captureOne(cam) {
    const { positions } = await this._capture([cam.id]);
    if (!positions[cam.id]) throw new ActionError(`${cam.config.name} did not report its position – is it online?`, 409);
    return rounded(positions[cam.id]);
  }

  /** The checks a camera must pass before the person detector can work on its picture. */
  _needsDetector(cam, what) {
    if (!cam.config.enabled) throw new ActionError(`${cam.config.name} is disabled`);
    if (!cam.online && !cam.config.simulate) throw new ActionError(`${cam.config.name} is not answering – check the connection first`, 409);
    if (cam.config.simulate) return;
    const setup = this.hooks.trackingSetup?.();
    if (!setup?.enabled) throw new ActionError(`${what} needs the person detector, which is switched off in the settings (tracking.enabled)`, 409);
    if (!setup.ready) throw new ActionError(`the person detector is not installed – Settings → Tracking → Download (${(setup.downloadBytes / 1e6).toFixed(0)} MB)`, 409);
    if (!cam.config.videoUrl) throw new ActionError(`${cam.config.name} has no video address (Settings → Cameras → Video): ${what} needs its picture`, 409);
  }

  _timing(params, scene) {
    const t = this.transition;
    let durationMs;
    if (isNum(params.durationMs)) durationMs = Number(params.durationMs);
    else if (isNum(params.duration)) durationMs = Number(params.duration) * 1000; // seconds, for friendly URLs
    else if (scene && t.useSceneTiming && scene.durationMs !== undefined) durationMs = scene.durationMs;
    else durationMs = t.durationMs;
    let easing = params.easing || (scene && t.useSceneTiming && scene.easing) || t.easing;
    if (!EASINGS[easing]) throw new ActionError(`unknown easing "${easing}" (have: ${Object.keys(EASINGS).join(', ')})`);
    return { durationMs: Math.max(0, Math.min(120000, durationMs)), easing };
  }

  /** Strip the internal promise so the result can be sent as JSON. */
  async _run(promise, wait) {
    const info = await promise;
    const { done, ...rest } = info;
    if (wait) {
      let timer;
      const timeout = new Promise((r) => (timer = setTimeout(() => r({ status: 'timeout' }), 120000)));
      rest.finished = await Promise.race([done, timeout]);
      clearTimeout(timer);
    }
    return rest;
  }

  /** Password typed in the dialog, or the saved one when the dialog still shows the mask. */
  _password(p) {
    if (p.password !== '••••••') return String(p.password || '');
    return this.config.cameras.find((c) => c.id === p.camera)?.videoPassword || '';
  }

  _saveScenes(mutator) {
    this.store.update((raw) => {
      raw.scenes = Array.isArray(raw.scenes) ? raw.scenes : [];
      mutator(raw.scenes);
    });
    this.markDirty();
  }

  /** Read live positions; cameras that do not answer are reported, not silently skipped. */
  async _capture(cameraRefs) {
    const cams = this.resolveCameras(cameraRefs);
    const out = {};
    const missing = [];
    await Promise.all(
      cams.map(async (cam) => {
        try {
          out[cam.id] = await cam.inquirePosition(500);
        } catch {
          if (cam.position) out[cam.id] = { ...cam.position };
          else missing.push(cam.id);
        }
      }),
    );
    return { positions: out, missing };
  }

  // ----- state --------------------------------------------------------------------------------

  getState() {
    const motion = this.engine.status();
    if (!motion.running && this.activeSceneId && !this.config.scenes.some((s) => s.id === this.activeSceneId)) {
      this.activeSceneId = null;
    }
    return {
      app: this.appInfo,
      configFile: this.store.file,
      configWarnings: this.store.warnings,
      simulateAll: this.simulateAll,
      testMode: { on: this.simulateAll, lockedByLaunchFlag: this.forceSimulate },
      cameras: [...this.cameras.values()].map((c) => ({
        ...c.snapshot(),
        moving: this.engine.isMoving(c.id),
        target: this.engine.targetOf(c.id),
        tracking: this.tracking.status(c.id),
        pathEnd: this.config.smoothPaths[c.id] || null,
        afterBlack: { ...this.afterBlack.status(c.id), full: this.config.afterBlack.positions[c.id] || null },
      })),
      ipad: { pathDurationMs: this.config.ipad.pathDurationMs, pathEasing: this.config.ipad.pathEasing },
      trackingSetup: this.hooks.trackingSetup?.() || { enabled: false, ready: false, missing: ['runtime'], detector: { state: 'stopped' } },
      framings: Object.keys(FRAMING),
      // the simulated studio: people's motion is a function of time, so the UI computes positions itself
      simWorld: [...this.cameras.values()].some((c) => c.config.simulate) ? { tSec: (performance.now() - this.tracking.worldStart) / 1000, people: this.tracking.world.people, lights: this.tracking.world.lights !== false } : null,
      scenes: this.config.scenes,
      activeSceneId: this.activeSceneId,
      motion,
      transition: this.transition,
      easings: listEasings(),
      protocols: Object.entries(PROTOCOLS).map(([id, p]) => ({ id, label: p.label, defaultPort: p.defaultPort })),
      // What config.json says (not the runtime --simulate override) – the Settings dialog edits this.
      cameraSettings: this.config.cameras.map((c) => ({ id: c.id, name: c.name, ip: c.ip, protocol: c.protocol, port: c.port, enabled: c.enabled, simulate: c.simulate, videoUrl: c.videoUrl, videoUser: c.videoUser, videoPassword: c.videoPassword ? '••••••' : '' })),
      settings: {
        server: { ...this.config.server, token: this.config.server.token ? '••••••' : '' },
        update: { ...this.config.update, token: this.config.update.token ? '••••••' : '' },
        smooth: this.config.smooth,
        tracking: this.config.tracking,
        afterBlack: (({ positions, ...rest }) => rest)(this.config.afterBlack),
      },
      server: this.hooks.serverStatus?.() || null,
      update: this.hooks.updateStatus?.() || null,
      verbose: this.logger.verbose,
      video: this.hooks.videoStatus?.() || { available: false, streams: {} },
    };
  }

  // ----- dispatch -----------------------------------------------------------------------------

  /** Run an action by name. Throws ActionError (with .status) on bad input. */
  async dispatch(action, params = {}) {
    const fn = Object.prototype.hasOwnProperty.call(ACTIONS, action) ? ACTIONS[action] : null;
    if (!fn) throw new ActionError(`unknown action "${action}"`, 404);
    const result = await fn.call(this, params || {});
    this.markDirty();
    return result;
  }
}

/** All actions. `this` is the Controller. Each receives one plain params object. */
const ACTIONS = {
  getState() {
    return this.getState();
  },

  /** Recall a scene: every camera in it moves at once, finishing together. */
  async recallScene(p) {
    const scene = this.resolveScene(p.id ?? p.scene);
    const targets = Object.entries(scene.cameras)
      .filter(([camId]) => this.cameras.has(camId))
      .map(([camera, t]) => ({ camera, ...t }));
    if (!targets.length) throw new ActionError(`scene "${scene.name}" has no camera positions yet – save some first`);
    const timing = this._timing(p, scene);
    this._manual(targets.map((t) => t.camera), 'scene recalled');
    this.activeSceneId = scene.id;
    this.log.info(`scene "${scene.name}" (${targets.length} cameras, ${(timing.durationMs / 1000).toFixed(1)} s, ${timing.easing})`);
    const result = await this._run(this.engine.moveTo(targets, { ...timing, label: scene.name, sceneId: scene.id }), p.wait);
    return { scene: scene.id, ...result };
  },

  /**
   * Smooth-to-Point to explicit coordinates.
   *   { camera: 'cam1', pan, tilt, zoom, durationMs?, easing? }        one camera
   *   { moves: [{camera, pan, tilt, zoom}, ...], durationMs?, easing? } several, synchronized
   */
  async smoothTo(p) {
    const list = Array.isArray(p.moves) ? p.moves : [p];
    const targets = list.map((m) => {
      const cam = this.resolveCamera(m.camera ?? m.cam);
      const t = { camera: cam.id };
      for (const axis of ['pan', 'tilt', 'zoom']) if (isNum(m[axis])) t[axis] = Number(m[axis]);
      if (isNum(m.preset)) t.preset = Number(m.preset);
      if (Object.keys(t).length === 1) throw new ActionError(`no pan/tilt/zoom given for ${cam.id}`);
      return t;
    });
    this.activeSceneId = null;
    this._manual(targets.map((t) => t.camera), 'Smooth-to-Point');
    return this._run(this.engine.moveTo(targets, { ...this._timing(p), label: 'Smooth-to-Point' }), p.wait);
  },

  /** Stop all motion (or only some cameras). */
  stop(p) {
    const cams = this.resolveCameras(p.camera ?? p.cameras);
    this._manual(cams.map((c) => c.id), 'stop');
    this.engine.cancel({ cameraIds: cams.map((c) => c.id), stop: true });
    return { stopped: cams.map((c) => c.id) };
  },

  home(p) {
    const cams = this.resolveCameras(p.camera ?? p.cameras);
    this._manual(cams.map((c) => c.id), 'home');
    this.engine.cancel({ cameraIds: cams.map((c) => c.id), stop: false });
    for (const c of cams) c.home();
    this.activeSceneId = null;
    return { homed: cams.map((c) => c.id) };
  },

  /** Joystick: analog pan/tilt/zoom in -1..1 (±1 = full deflection), speed 0..1 = maximum. Stops by itself after ttlMs without a refresh. */
  jog(p) {
    const cam = this.resolveCamera(p.camera);
    if (this.tracking.isTracking(cam.id) && !(Number(p.pan) || Number(p.tilt) || Number(p.zoom))) return { camera: cam.id }; // a joystick "release" must not stop the tracker
    this._manual([cam.id], 'manual control');
    this.engine.cancel({ cameraIds: [cam.id], stop: false });
    const dir = (v) => Math.max(-1, Math.min(1, Number(v) || 0)); // analog: -1..1
    cam.jog({
      pan: dir(p.pan),
      tilt: dir(p.tilt),
      zoom: dir(p.zoom),
      speed: isNum(p.speed) ? Number(p.speed) : 0.5,
      ttlMs: isNum(p.ttlMs) ? Math.min(30000, Math.max(100, Number(p.ttlMs))) : 600,
    });
    this.activeSceneId = null;
    return { camera: cam.id };
  },

  recallPreset(p) {
    const cam = this.resolveCamera(p.camera);
    const n = Number(p.preset);
    if (!Number.isInteger(n) || n < 0 || n > 254) throw new ActionError('preset must be 0..254');
    this._manual([cam.id], 'preset');
    this.engine.cancel({ cameraIds: [cam.id], stop: false });
    cam.recallPreset(n);
    return { camera: cam.id, preset: n };
  },

  storePreset(p) {
    const cam = this.resolveCamera(p.camera);
    const n = Number(p.preset);
    if (!Number.isInteger(n) || n < 0 || n > 254) throw new ActionError('preset must be 0..254');
    cam.storePreset(n);
    return { camera: cam.id, preset: n };
  },

  /** Global transition used by scene buttons (UI and Stream Deck alike). */
  setTransition(p) {
    const t = { ...this.transition };
    if (isNum(p.durationMs)) t.durationMs = Math.max(0, Math.min(120000, Number(p.durationMs)));
    if (p.easing !== undefined) {
      if (!EASINGS[p.easing]) throw new ActionError(`unknown easing "${p.easing}"`);
      t.easing = p.easing;
    }
    if (p.useSceneTiming !== undefined) t.useSceneTiming = p.useSceneTiming === true || p.useSceneTiming === 'true';
    this.transition = t;
    return t;
  },

  // ----- person tracking ----------------------------------------------------------------------

  /** The camera starts following a person it sees. {camera, framing?: keep|wide|medium|close} */
  startTracking(p) {
    const cams = this.resolveCameras(p.camera ?? p.cameras);
    const started = [];
    for (const cam of cams) {
      this._needsDetector(cam, 'tracking');
      this.afterBlack.cancel(cam.id, 'tracking started');
      this.engine.cancel({ cameraIds: [cam.id], stop: true });
      this.tracking.start(cam.id, { framing: p.framing });
      started.push(cam.id);
    }
    this.activeSceneId = null;
    return { tracking: started };
  },

  stopTracking(p) {
    const ids = p.camera === undefined || p.camera === 'all' ? [...this.cameras.keys()] : this.resolveCameras(p.camera).map((c) => c.id);
    return { stopped: ids.filter((id) => this.tracking.stop(id, 'user')) };
  },

  /** One key on a Stream Deck: on if off, off if on. */
  toggleTracking(p) {
    const cam = this.resolveCamera(p.camera);
    if (this.tracking.isTracking(cam.id)) return { ...ACTIONS.stopTracking.call(this, { camera: cam.id }), on: false };
    return { ...ACTIONS.startTracking.call(this, p), on: true };
  },

  /** Follow this person (id shown on the picture), or id=null for "automatic". */
  lockTarget(p) {
    const cam = this.resolveCamera(p.camera);
    if (!this.tracking.isTracking(cam.id)) throw new ActionError('tracking is not on for this camera', 409);
    const id = p.id === undefined || p.id === null || p.id === '' || p.id === 'auto' ? null : Number(p.id);
    if (id !== null && !Number.isInteger(id)) throw new ActionError('id must be a person number from the picture, or "auto"');
    this.tracking.lock(cam.id, id);
    return { camera: cam.id, locked: id };
  },

  setTrackingFraming(p) {
    const cam = this.resolveCamera(p.camera);
    if (!(p.framing in FRAMING)) throw new ActionError(`framing must be one of: ${Object.keys(FRAMING).join(', ')}`);
    if (this.tracking.isTracking(cam.id)) this.tracking.setFraming(cam.id, p.framing);
    return { camera: cam.id, framing: p.framing };
  },

  // ----- iPad: smooth path (one button per camera) --------------------------------------------

  /**
   * The camera's smooth-path button. No end point yet: store where the camera is now as the END.
   * End point stored: Smooth-to-Point from wherever the camera is now to that end.
   * {camera, duration?|durationMs?, easing?, wait?}
   */
  async pathPress(p) {
    const cam = this.resolveCamera(p.camera);
    const end = this.config.smoothPaths[cam.id];
    if (!end) return ACTIONS.pathSave.call(this, p);
    const q = { ...p };
    if (q.durationMs === undefined && q.duration === undefined) q.durationMs = this.config.ipad.pathDurationMs;
    if (!q.easing) q.easing = this.config.ipad.pathEasing;
    const timing = this._timing(q);
    this._manual([cam.id], 'smooth path');
    this.activeSceneId = null;
    this.log.info(`${cam.config.name}: smooth path to its end point (${(timing.durationMs / 1000).toFixed(1)} s, ${timing.easing})`);
    const result = await this._run(this.engine.moveTo([{ camera: cam.id, ...end }], { ...timing, label: `${cam.config.name} smooth path` }), p.wait);
    return { camera: cam.id, stage: 'moving', end, ...result };
  },

  /** (Re)store the camera's current position as the end of its smooth path (long press on the iPad). */
  async pathSave(p) {
    const cam = this.resolveCamera(p.camera);
    const end = await this._captureOne(cam);
    this.store.update((raw) => {
      raw.smoothPaths = isObj(raw.smoothPaths) ? { ...raw.smoothPaths } : {};
      raw.smoothPaths[cam.id] = end;
    });
    this.log.info(`${cam.config.name}: smooth path end point saved (pan ${end.pan}, tilt ${end.tilt}, zoom ${end.zoom})`);
    return { camera: cam.id, stage: 'saved', end };
  },

  pathClear(p) {
    const cam = this.resolveCamera(p.camera);
    this.store.update((raw) => {
      if (isObj(raw.smoothPaths)) {
        raw.smoothPaths = { ...raw.smoothPaths };
        delete raw.smoothPaths[cam.id];
      }
    });
    return { camera: cam.id, stage: 'cleared' };
  },

  /** Duration / curve of the smooth-path buttons (saved). {duration (s) | durationMs, easing} */
  setPathTiming(p) {
    let durationMs;
    if (isNum(p.durationMs)) durationMs = Number(p.durationMs);
    else if (isNum(p.duration)) durationMs = Number(p.duration) * 1000;
    if (durationMs !== undefined && (durationMs < 0 || durationMs > 120000)) throw new ActionError('duration must be 0..120 s');
    if (p.easing !== undefined && !EASINGS[p.easing]) throw new ActionError(`unknown easing "${p.easing}"`);
    this.store.update((raw) => {
      raw.ipad = isObj(raw.ipad) ? { ...raw.ipad } : {};
      if (durationMs !== undefined) raw.ipad.pathDurationMs = Math.round(durationMs);
      if (p.easing !== undefined) raw.ipad.pathEasing = p.easing;
    });
    return { pathDurationMs: this.config.ipad.pathDurationMs, pathEasing: this.config.ipad.pathEasing };
  },

  // ----- After Black --------------------------------------------------------------------------

  /** Store the camera's current position as its FULL shot (where it goes during the black). */
  async afterBlackSaveFull(p) {
    const cam = this.resolveCamera(p.camera);
    const full = await this._captureOne(cam);
    this.store.update((raw) => {
      raw.afterBlack = isObj(raw.afterBlack) ? { ...raw.afterBlack } : {};
      raw.afterBlack.positions = isObj(raw.afterBlack.positions) ? { ...raw.afterBlack.positions } : {};
      raw.afterBlack.positions[cam.id] = full;
    });
    this.log.info(`${cam.config.name}: After Black full position saved (pan ${full.pan}, tilt ${full.tilt}, zoom ${full.zoom})`);
    return { camera: cam.id, full };
  },

  /** Arm After Black on one camera: full shot now, frame everybody as soon as the light is back. */
  afterBlackArm(p) {
    const cam = this.resolveCamera(p.camera);
    if (!this.config.afterBlack.positions[cam.id]) throw new ActionError(`${cam.config.name} has no FULL position yet – frame the full shot and press "Save full" first`, 409);
    this._needsDetector(cam, 'After Black');
    this.tracking.stop(cam.id, 'After Black');
    this.engine.cancel({ cameraIds: [cam.id], stop: false });
    this.activeSceneId = null;
    try {
      return { camera: cam.id, ...this.afterBlack.arm(cam.id) };
    } catch (e) {
      throw new ActionError(e.message, 409);
    }
  },

  afterBlackCancel(p) {
    const ids = p.camera === undefined || p.camera === 'all' ? [...this.cameras.keys()] : this.resolveCameras(p.camera).map((c) => c.id);
    return { cancelled: ids.filter((id) => this.afterBlack.cancel(id, 'cancelled by the operator', { stopMove: true })) };
  },

  /** One button per camera: armed if off, off if armed. */
  afterBlackToggle(p) {
    const cam = this.resolveCamera(p.camera);
    if (this.afterBlack.isActive(cam.id)) return { ...ACTIONS.afterBlackCancel.call(this, { camera: cam.id }), on: false };
    return { ...ACTIONS.afterBlackArm.call(this, p), on: true };
  },

  /** Test mode only: switch the simulated studio lights off/on to rehearse After Black. */
  simLights(p) {
    if (!this.simulateAll) throw new ActionError('only in test mode (the studio lights are simulated there)', 409);
    const on = p.on === undefined ? this.tracking.world.lights === false : yes(p.on);
    this.tracking.world.lights = on;
    this.log.info(`test mode: studio lights ${on ? 'ON' : 'OFF'}`);
    return { lights: on };
  },

  /** Download the person detector files (for apps updated with the Update button or run from source). */
  downloadDetector() {
    if (!this.hooks.downloadDetector) throw new ActionError('not available here', 501);
    return this.hooks.downloadDetector();
  },

  // ----- scene editing (persisted to config.json) ---------------------------------------------

  /** Store the cameras' CURRENT positions into a scene ("teach" a scene). */
  async saveScene(p) {
    const scene = this.resolveScene(p.id ?? p.scene);
    // default: the cameras already in the scene; a brand-new (empty) scene captures all of them
    const inScene = Object.keys(scene.cameras).filter((id) => this.cameras.has(id));
    const { positions, missing } = await this._capture(p.cameras ?? (inScene.length ? inScene : 'all'));
    if (!Object.keys(positions).length) throw new ActionError('no camera reported its position – are they online?', 409);
    this._saveScenes((scenes) => {
      const raw = scenes.find((s) => slug(s.id || s.name) === scene.id) || scenes.find((s) => s.name === scene.name);
      raw.cameras = { ...(raw.cameras || {}) };
      for (const [id, pos] of Object.entries(positions)) {
        raw.cameras[id] = { pan: Math.round(pos.pan), tilt: Math.round(pos.tilt), zoom: Math.round(pos.zoom) };
      }
    });
    this.log.info(`scene "${scene.name}" updated from live positions (${Object.keys(positions).join(', ')})`);
    return { scene: scene.id, saved: positions, missing };
  },

  async createScene(p) {
    const name = String(p.name || '').trim() || `Scene ${this.config.scenes.length + 1}`;
    let cameras = {};
    let missing = [];
    if (p.capture !== false) {
      const cap = await this._capture('all');
      missing = cap.missing;
      for (const [id, pos] of Object.entries(cap.positions)) cameras[id] = { pan: Math.round(pos.pan), tilt: Math.round(pos.tilt), zoom: Math.round(pos.zoom) };
    }
    if (p.cameras && typeof p.cameras === 'object') cameras = p.cameras;
    const taken = new Set(this.config.scenes.map((s) => s.id));
    let id = slug(p.id || name);
    for (let i = 2; taken.has(id); i++) id = `${slug(p.id || name)}-${i}`;
    const entry = { id, name, cameras };
    if (/^#[0-9a-f]{6}$/i.test(p.color || '')) entry.color = p.color;
    this._saveScenes((scenes) => scenes.push(entry));
    return { scene: id, missing };
  },

  updateScene(p) {
    const scene = this.resolveScene(p.id);
    this._saveScenes((scenes) => {
      const raw = scenes.find((s) => slug(s.id || s.name) === scene.id) || scenes.find((s) => s.name === scene.name);
      if (p.name !== undefined) raw.name = String(p.name).trim() || raw.name;
      if (p.color !== undefined) raw.color = /^#[0-9a-f]{6}$/i.test(p.color) ? p.color : undefined;
      if (p.durationMs !== undefined) raw.durationMs = p.durationMs === null || p.durationMs === '' ? undefined : Number(p.durationMs);
      if (p.easing !== undefined) raw.easing = p.easing && EASINGS[p.easing] ? p.easing : undefined;
      if (p.cameras && typeof p.cameras === 'object') {
        raw.cameras = {};
        for (const [id, t] of Object.entries(p.cameras)) {
          if (!t) continue;
          const e = {};
          for (const k of ['pan', 'tilt', 'zoom', 'preset']) if (isNum(t[k])) e[k] = Math.round(Number(t[k]));
          if (Object.keys(e).length) raw.cameras[id] = e;
        }
      }
    });
    return { scene: scene.id };
  },

  deleteScene(p) {
    const scene = this.resolveScene(p.id);
    this._saveScenes((scenes) => {
      const i = scenes.findIndex((s) => slug(s.id || s.name) === scene.id);
      if (i >= 0) scenes.splice(i, 1);
    });
    if (this.activeSceneId === scene.id) this.activeSceneId = null;
    return { deleted: scene.id };
  },

  moveScene(p) {
    const scene = this.resolveScene(p.id);
    const delta = Number(p.delta) < 0 ? -1 : 1;
    this._saveScenes((scenes) => {
      const i = scenes.findIndex((s) => slug(s.id || s.name) === scene.id);
      const j = i + delta;
      if (i < 0 || j < 0 || j >= scenes.length) return;
      [scenes[i], scenes[j]] = [scenes[j], scenes[i]];
    });
    return { scene: scene.id };
  },

  // ----- settings -----------------------------------------------------------------------------

  /** Replace the camera list (Settings dialog). Positions inside scenes are kept. */
  updateCameras(p) {
    if (!Array.isArray(p.cameras)) throw new ActionError('cameras must be a list');
    this.store.update((raw) => {
      const old = new Map((raw.cameras || []).map((c) => [c.id, c]));
      raw.cameras = p.cameras.map((c, i) => {
        const prev = old.get(c.id) || {};
        const next = { ...prev, id: c.id || `cam${i + 1}`, name: c.name, ip: c.ip, protocol: c.protocol, port: isNum(c.port) ? Number(c.port) : undefined };
        if (c.viscaAddress !== undefined) next.viscaAddress = Number(c.viscaAddress) || 1;
        if (c.enabled !== undefined) next.enabled = c.enabled !== false;
        if (c.simulate !== undefined) next.simulate = c.simulate === true;
        if (c.videoUrl !== undefined) next.videoUrl = String(c.videoUrl || '').trim();
        if (c.videoUser !== undefined) next.videoUser = String(c.videoUser || '').trim();
        // the dialog shows a masked password: only overwrite it when the user typed a new one
        if (c.videoPassword !== undefined && c.videoPassword !== '••••••') next.videoPassword = String(c.videoPassword);
        return next;
      });
    });
    return { cameras: this.config.cameras.map((c) => c.id), warnings: this.store.warnings };
  },

  /** Change server / update / smooth sections (Settings dialog). Masked tokens are left alone. */
  updateSettings(p) {
    const keep = (v) => v === '••••••';
    this.store.update((raw) => {
      for (const section of ['server', 'update', 'smooth', 'tracking', 'afterBlack', 'ipad']) {
        if (!p[section] || typeof p[section] !== 'object') continue;
        raw[section] = { ...(raw[section] || {}) };
        for (const [k, v] of Object.entries(p[section])) if (!(k === 'token' && keep(v))) raw[section][k] = v;
      }
    });
    this.emit('settings-changed', this.config);
    return { warnings: this.store.warnings };
  },

  /** Mode test: replace every camera with a simulator (saved, survives a restart). */
  setTestMode(p) {
    const on = p.on === true || p.on === 'true' || p.on === '1';
    if (this.forceSimulate && !on) throw new ActionError('the app was started with --simulate; restart it normally to leave test mode', 409);
    this.tracking.stopAll('test mode changed');
    this.afterBlack.cancelAll('test mode changed');
    this.tracking.world.lights = true;
    this.engine.cancel({ stop: true });
    this.store.update((raw) => {
      if (on) raw.testMode = true;
      else delete raw.testMode;
    });
    this.log.info(on ? 'TEST MODE on: all cameras are simulated' : 'test mode off: using the real cameras');
    return { on: this.simulateAll };
  },

  reloadConfig() {
    this.store.load();
    return { warnings: this.store.warnings };
  },

  /** Scan the local network for PTZ cameras (ONVIF discovery + VISCA sweep). */
  async findCameras() {
    this.log.info('scanning the local network for cameras…');
    // PTZ_SCAN_HOSTS="10.1.2.3,10.1.2.4": scan these addresses instead (cameras on another network)
    const hosts = process.env.PTZ_SCAN_HOSTS ? process.env.PTZ_SCAN_HOSTS.split(',').map((h) => h.trim()).filter(Boolean) : undefined;
    const r = await findCameras({ timeoutMs: 2500, hosts });
    const configured = new Set(this.config.cameras.map((c) => c.ip));
    for (const c of r.cameras) c.configured = configured.has(c.ip);
    this.log.info(`scan done: ${r.cameras.length} camera(s) among ${r.scanned} addresses (${r.networks.join(', ') || 'no network'})`);
    return r;
  },

  async probeCamera(p) {
    if (!p.ip) throw new ActionError('ip is required');
    return probeCamera(String(p.ip).trim(), { timeoutMs: 900 });
  },

  getLog(p) {
    return this.logger.entries(isNum(p.limit) ? Number(p.limit) : 200);
  },

  setVerbose(p) {
    this.logger.verbose = p.verbose === true || p.verbose === 'true';
    return { verbose: this.logger.verbose };
  },

  // ----- provided by the Electron shell / updater ---------------------------------------------

  checkUpdate() {
    if (!this.hooks.checkUpdate) throw new ActionError('updates are not available here', 501);
    return this.hooks.checkUpdate();
  },
  installUpdate() {
    if (!this.hooks.installUpdate) throw new ActionError('updates are not available here', 501);
    this.engine.cancel({ stop: true }); // never restart with a camera mid-move
    return this.hooks.installUpdate();
  },
  revertUpdate() {
    if (!this.hooks.revertUpdate) throw new ActionError('updates are not available here', 501);
    return this.hooks.revertUpdate();
  },
  /** Grab one picture. {url, user, password, camera?}: a masked password means "the saved one". */
  testVideo(p) {
    if (!this.hooks.testVideo) throw new ActionError('not available here', 501);
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(String(p.url || ''))) throw new ActionError('enter a stream URL such as rtsp://192.168.1.101:554/...');
    return this.hooks.testVideo({ url: p.url, user: p.user, password: this._password(p) });
  },

  /** Try the usual RTSP paths on a camera IP with the given login. */
  findVideoPath(p) {
    if (!this.hooks.findVideoPath) throw new ActionError('not available here', 501);
    if (!String(p.ip || '').trim()) throw new ActionError('enter the camera IP address first');
    return this.hooks.findVideoPath({ ip: String(p.ip).trim(), port: Number(p.port) || 554, user: p.user, password: this._password(p) });
  },
  openConfigFolder() {
    if (!this.hooks.openConfigFolder) throw new ActionError('not available here', 501);
    return this.hooks.openConfigFolder();
  },
};

module.exports = { Controller, ActionError, ACTIONS };
