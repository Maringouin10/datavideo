'use strict';

/**
 * Person detector service: owns the worker thread and feeds it camera frames.
 *
 * Frames arrive faster than the network can process them (several cameras, ~70 ms each), so we
 * keep only the NEWEST frame per camera and serve cameras round-robin: tracking always works on
 * fresh pictures instead of building a growing delay.
 *
 * Emits: 'people' (cameraId, people[], frameTime, inferenceMs) and 'status'.
 */

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { EventEmitter } = require('node:events');

class Detector extends EventEmitter {
  /**
   * @param {{logger:object, ortDir:string, modelPath:string, minScore?:number, aspect?:number, workerFile?:string}} p
   */
  constructor({ logger, ortDir, modelPath, minScore = 0.45, aspect = 16 / 9, workerFile = path.join(__dirname, 'detector-worker.js') }) {
    super();
    this.log = logger.scope('detect');
    this.cfg = { ortDir, modelPath, minScore, aspect };
    this.workerFile = workerFile;
    this.worker = null;
    this.state = 'stopped'; // stopped | loading | ready | error
    this.error = null;
    this.pending = new Map(); // cameraId -> {buffer, t} (newest only)
    this.order = []; // round-robin
    this.inFlight = false;
    this.stats = { frames: 0, avgMs: 0, windowStart: Date.now(), fps: 0 };
    this.retryMs = 2000;
  }

  start() {
    if (this.worker) return;
    this.state = 'loading';
    this.error = null;
    this.emit('status');
    let worker;
    try {
      worker = new Worker(this.workerFile, { workerData: this.cfg });
    } catch (e) {
      return this._failed(e.message);
    }
    this.worker = worker;
    worker.on('message', (m) => this._onMessage(m));
    worker.on('error', (e) => this._failed(e.message));
    worker.on('exit', (code) => {
      if (this.worker === worker) {
        this.worker = null;
        if (this.state !== 'stopped') this._failed(`detector stopped (exit ${code})`);
      }
    });
    return undefined;
  }

  _onMessage(m) {
    if (m.type === 'ready') {
      this.state = 'ready';
      this.retryMs = 2000;
      this.log.info('person detector ready');
      this.emit('status');
      this._pump();
    } else if (m.type === 'result') {
      this.inFlight = false;
      this.stats.frames++;
      this.stats.avgMs = this.stats.avgMs ? this.stats.avgMs * 0.9 + m.ms * 0.1 : m.ms;
      const now = Date.now();
      if (now - this.stats.windowStart >= 2000) {
        this.stats.fps = (this.stats.frames * 1000) / (now - this.stats.windowStart);
        this.stats.frames = 0;
        this.stats.windowStart = now;
      }
      this.emit('people', m.camera, m.people, m.t, m.ms);
      this._pump();
    } else if (m.type === 'error') {
      this.inFlight = false;
      if (m.fatal) this._failed(m.message);
      else {
        this.log.warn(m.message);
        this._pump();
      }
    }
  }

  _failed(message) {
    this.error = message;
    this.state = 'error';
    this.inFlight = false;
    this.log.error(message);
    this.emit('status');
    const w = this.worker;
    this.worker = null;
    w?.terminate().catch(() => {});
    clearTimeout(this.retryTimer);
    if (!this.stopping) {
      this.retryTimer = setTimeout(() => this.start(), this.retryMs);
      this.retryTimer.unref?.();
      this.retryMs = Math.min(this.retryMs * 2, 30000);
    }
  }

  /** Offer a frame (the newest per camera is kept). @param {Buffer} buffer 416*416*3 RGB */
  submit(cameraId, buffer, t = performance.now()) {
    this.pending.set(cameraId, { buffer, t });
    if (!this.order.includes(cameraId)) this.order.push(cameraId);
    this._pump();
  }

  /** Forget a camera (tracking stopped). */
  drop(cameraId) {
    this.pending.delete(cameraId);
    this.order = this.order.filter((c) => c !== cameraId);
  }

  _pump() {
    if (this.inFlight || this.state !== 'ready' || !this.worker) return;
    const id = this.order.find((c) => this.pending.has(c));
    if (!id) return;
    const { buffer, t } = this.pending.get(id);
    this.pending.delete(id);
    this.order = [...this.order.filter((c) => c !== id), id]; // served: go to the back
    this.inFlight = true;
    const copy = new Uint8Array(buffer).buffer; // transfer a private copy; the caller keeps its own
    this.worker.postMessage({ type: 'frame', camera: id, t, buffer: copy }, [copy]);
  }

  status() {
    return { state: this.state, error: this.error, fps: Number(this.stats.fps.toFixed(1)), ms: Math.round(this.stats.avgMs), model: path.basename(this.cfg.modelPath) };
  }

  async stop() {
    this.stopping = true;
    this.state = 'stopped';
    clearTimeout(this.retryTimer);
    const w = this.worker;
    this.worker = null;
    this.pending.clear();
    await w?.terminate().catch(() => {});
  }
}

module.exports = { Detector };
