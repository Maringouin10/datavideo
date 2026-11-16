'use strict';

/**
 * Glue between the video pictures, the neural network and the tracking manager.
 *
 *   VideoManager --detectionFrame--> Detector (worker thread) --people--> TrackingManager.ingestDetected
 *
 * It also knows whether the detector files are installed and can download them (used when the app
 * was updated with the Update button, or run from source).
 */

const { EventEmitter } = require('node:events');
const { findAssets, downloadAssets } = require('./assets');
const { Detector } = require('./detector');
const { frameBrightness } = require('../afterblack/afterblack');

class DetectionService extends EventEmitter {
  /**
   * @param {{logger:object, getConfig:()=>object, video:object, manager:object, afterBlack?:object,
   *          resourcesPath?:string, roots:string[], userDataDir:string, fetchImpl?:Function, workerFile?:string}} deps
   *   afterBlack: also wants pictures (their brightness, and the people in them) while it is armed
   */
  constructor({ logger, getConfig, video, manager, afterBlack = null, resourcesPath, roots, userDataDir, fetchImpl, workerFile }) {
    super();
    this.logger = logger;
    this.log = logger.scope('detect');
    this.getConfig = getConfig;
    this.video = video;
    this.manager = manager;
    this.afterBlack = afterBlack;
    this.users = new Map(); // cameraId -> Set of 'track' / 'afterblack': who needs its detection pictures
    this.paths = { resourcesPath, roots, userDataDir };
    this.fetchImpl = fetchImpl;
    this.workerFile = workerFile;
    this.detector = null;
    this.assets = null;
    this.download = { active: false, progress: 0, error: null };
    this.signature = '';

    // pictures from ffmpeg -> detector; results -> tracker
    video.on('detectionFrame', (id, frame, t) => {
      if (afterBlack?.isActive(id)) afterBlack.ingestBrightness(id, frameBrightness(frame, 416, video.options.aspect || 16 / 9), t - this._latency(id));
      this.detector?.submit(id, frame, t);
    });
    manager.on('wanted', (id, on) => this._want(id, 'track', on));
    afterBlack?.on('wanted', (id, on) => this._want(id, 'afterblack', on));
  }

  _latency(id) {
    return this.manager.getCamera(id)?.config.tracking.videoLatencyMs ?? 300;
  }

  /** Detection pictures are produced while tracking OR After Black needs them. */
  _want(id, user, on) {
    const set = this.users.get(id) || new Set();
    if (on) set.add(user);
    else set.delete(user);
    if (set.size) this.users.set(id, set);
    else this.users.delete(id);
    const wanted = set.size > 0;
    this.video.setDetectionWanted(id, wanted && !this._isSim(id));
    if (!wanted) this.detector?.drop(id);
  }

  _isSim(id) {
    return !!this.manager.getCamera(id)?.config.simulate;
  }

  /** Look for the files again (after a download, or a settings change) and (re)start the detector. */
  refresh() {
    const tk = this.getConfig().tracking;
    this.assets = findAssets({ model: tk.model, ...this.paths });
    const wanted = tk.enabled && this.assets.ready;
    const signature = wanted ? `${this.assets.modelPath}|${this.assets.ortDir}|${tk.minScore}` : '';
    if (signature !== this.signature) {
      this.signature = signature;
      this.detector?.stop();
      this.detector = null;
      if (wanted) {
        this.detector = new Detector({
          logger: this.logger,
          ortDir: this.assets.ortDir,
          modelPath: this.assets.modelPath,
          minScore: tk.minScore,
          workerFile: this.workerFile,
        });
        this.detector.on('people', (id, people, t) => {
          this.manager.ingestDetected(id, people, t);
          this.afterBlack?.ingestDetected(id, people, t);
        });
        this.detector.on('status', () => this.emit('status'));
        this.detector.start();
      }
    }
    this.video.options.detectAvailable = wanted;
    this.video.options.detectFps = tk.detectFps;
    this.emit('status');
    return this.status();
  }

  status() {
    const a = this.assets;
    const d = this.detector?.status();
    return {
      enabled: this.getConfig().tracking.enabled,
      ready: !!a?.ready,
      missing: a?.missing || [],
      downloadBytes: a?.downloadBytes || 0,
      model: a?.model || this.getConfig().tracking.model,
      detector: d || { state: 'stopped', error: null, fps: 0, ms: 0 },
      downloading: this.download.active,
      progress: this.download.progress,
      downloadError: this.download.error,
    };
  }

  /** Download the missing files into <userData>/ai (with checksums), then start the detector. */
  async downloadFiles() {
    if (this.download.active) return this.status();
    const tk = this.getConfig().tracking;
    const have = findAssets({ model: tk.model, ...this.paths });
    if (have.ready) return this.refresh();
    if (!have.downloadDir) throw new Error('nowhere to store the files');
    this.download = { active: true, progress: 0, error: null };
    this.emit('status');
    try {
      await downloadAssets({
        dir: have.downloadDir,
        model: tk.model,
        have: { ortDir: have.ortDir, modelPath: have.modelPath },
        fetchImpl: this.fetchImpl,
        onProgress: (p) => {
          this.download.progress = p.fraction;
          this.emit('status');
        },
      });
      this.log.info('detector files downloaded');
    } catch (e) {
      this.download.error = e.message;
      this.log.error(`download failed: ${e.message}`);
      throw e;
    } finally {
      this.download.active = false;
    }
    return this.refresh();
  }

  async stop() {
    await this.detector?.stop();
    this.detector = null;
  }
}

module.exports = { DetectionService };
