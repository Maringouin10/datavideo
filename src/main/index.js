'use strict';

/**
 * Application main process. Started by main.js (the bootstrap) through `start(ctx)`.
 *
 * Wires together:
 *   ConfigStore  (config.json)
 *   Controller   (cameras + Smooth-to-Point engine + every user action)
 *   ApiServer    (HTTP/WebSocket for Stream Deck / Companion)
 *   Updater      ("Update" button)
 *   BrowserWindow + IPC for the UI in src/renderer
 */

const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, ipcMain, shell, Menu, clipboard, net } = require('electron');
const { Logger } = require('./logger');
const { ConfigStore } = require('./config');
const { Controller } = require('./controller');
const { ApiServer } = require('./api/http-server');
const { endpointCatalog } = require('./api/routes');
const { Updater } = require('./updater/updater');
const { VideoManager, findFfmpeg, buildVideoUrl } = require('./video/video');
const { DetectionService } = require('./tracking/service');

/**
 * @param {{appRoot:string, bundledRoot:string, userDataDir:string, overlay:object|null,
 *          bootReason:string, bootstrap:object}} ctx
 */
function start(ctx) {
  if (!app.requestSingleInstanceLock()) {
    // a second copy would fight the first one for the API port and the cameras
    app.quit();
    return;
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(ctx.appRoot, 'package.json'), 'utf8'));
  const logger = new Logger();
  const log = logger.scope('app');
  const simulate = process.argv.includes('--simulate') || process.env.PTZ_SIMULATE === '1';

  // Where config.json lives:
  //   PTZ_CONFIG env var          explicit override
  //   packaged app                <userData>/config.json (copied from the bundled default on first run)
  //   running from source         <project>/config.json
  const configFile =
    process.env.PTZ_CONFIG ||
    (app.isPackaged ? path.join(ctx.userDataDir, 'config.json') : path.join(ctx.bundledRoot, 'config.json'));
  const store = new ConfigStore(configFile, path.join(ctx.bundledRoot, 'config.json'));
  store.load();

  const appInfo = {
    name: pkg.productName || 'PTZ Director',
    version: pkg.version,
    installedVersion: app.getVersion(),
    runningUpdate: ctx.overlay ? ctx.overlay.version : null,
    bootReason: ctx.bootReason,
    platform: process.platform,
    packaged: app.isPackaged,
  };

  let win = null;
  const send = (type, data) => {
    if (win && !win.isDestroyed()) win.webContents.send('ptz:event', { type, data });
  };

  const relaunch = () => {
    app.relaunch();
    app.exit(0);
  };

  const updater = new Updater({
    currentVersion: pkg.version,
    getConfig: () => store.config,
    userDataDir: ctx.userDataDir,
    bootstrap: ctx.bootstrap,
    fetchImpl: (url, init) => net.fetch(url, init), // Chromium network stack: honours system proxies
    relaunch,
    logger,
    overlay: ctx.overlay,
  });

  let api = null;
  let detection = null;
  const video = new VideoManager({
    logger,
    ffmpeg: findFfmpeg({
      configured: store.config.video.ffmpegPath,
      resourcesPath: process.resourcesPath,
      sourceRoot: app.isPackaged ? null : ctx.bundledRoot,
    }),
    options: { fps: store.config.video.fps, width: store.config.video.width },
  });
  if (!video.ffmpeg) logger.scope('video').warn('ffmpeg not found: live video is off (install it, or use the .dmg/installer which includes it)');
  const controller = new Controller({
    configStore: store,
    logger,
    appInfo,
    forceSimulate: simulate,
    hooks: {
      serverStatus: () => api?.status() || null,
      videoStatus: () => video.status(),
      trackingSetup: () => detection?.status() || null,
      downloadDetector: async () => {
        await detection.downloadFiles();
        controller.markDirty();
        return detection.status();
      },
      testVideo: async ({ url, user, password }) => {
        const r = await video.snapshot(buildVideoUrl({ videoUrl: url, videoUser: user, videoPassword: password }));
        return r.ok ? { ok: true, ms: r.ms, image: `data:image/jpeg;base64,${r.jpeg.toString('base64')}` } : r;
      },
      findVideoPath: async (q) => {
        const r = await video.findPath(q);
        return r.ok ? { ok: true, url: r.url, tried: r.tried, image: `data:image/jpeg;base64,${r.jpeg.toString('base64')}` } : r;
      },
      updateStatus: () => updater.status(),
      checkUpdate: () => updater.check(),
      installUpdate: () => updater.install(),
      revertUpdate: () => updater.revert(),
      openConfigFolder: () => {
        shell.showItemInFolder(store.file);
        return { file: store.file };
      },
    },
  });
  api = new ApiServer({ controller, getConfig: () => store.config, logger, video });

  controller.on('state', (s) => send('state', s));
  controller.on('notice', (n) => send('notice', n)); // e.g. tracking stopped by its safety watchdog
  controller.on('boxes', (b) => send('boxes', b)); // person boxes for the picture overlay (~8 per second while tracking)

  // person detection: pictures from ffmpeg -> neural network (own thread) -> tracking
  detection = new DetectionService({
    logger,
    getConfig: () => store.config,
    video,
    manager: controller.tracking,
    afterBlack: controller.afterBlack,
    resourcesPath: process.resourcesPath,
    roots: [...new Set([ctx.appRoot, ctx.bundledRoot])],
    userDataDir: ctx.userDataDir,
    fetchImpl: (url, init) => net.fetch(url, init),
  });
  detection.on('status', () => controller.markDirty());
  store.on('change', () => detection.refresh());

  // ---- live video: one ffmpeg per camera with an RTSP URL (not in test mode: simulated view) ----
  const syncVideo = () =>
    video.sync(store.config.cameras.map((c) => ({
      id: c.id,
      url: buildVideoUrl(c),
      active: store.config.video.enabled && c.enabled && !controller.simulateAll,
    })));
  store.on('change', syncVideo);
  video.on('status', () => controller.markDirty());
  video.on('frame', (id, jpeg) => {
    if (win && !win.isDestroyed() && !win.isMinimized()) win.webContents.send('ptz:frame', id, jpeg);
  });
  logger.on('entry', (e) => send('log', e));
  updater.on('status', (s) => {
    send('update', s);
    controller.markDirty();
  });

  // Restart the API server only when its own settings changed.
  let serverKey = JSON.stringify(store.config.server);
  store.on('change', () => {
    const next = JSON.stringify(store.config.server);
    if (next !== serverKey) {
      serverKey = next;
      api.start().then(() => controller.markDirty());
    }
  });

  // ---- IPC: the renderer can only call controller actions and three UI helpers ----
  ipcMain.handle('ptz:invoke', async (event, action, params) => {
    if (!win || event.sender !== win.webContents) return { ok: false, error: 'unknown sender' };
    try {
      if (action === 'getEndpoints') {
        const st = api.status();
        return { ok: true, result: { baseUrl: st.baseUrl, groups: st.baseUrl ? endpointCatalog(controller.getState(), st.baseUrl, store.config.server.token) : [] } };
      }
      if (action === 'getIpadLinks') return { ok: true, result: api.ipadLinks() };
      if (action === 'openIpadWindow') {
        openIpadWindow();
        return { ok: true, result: true };
      }
      if (action === 'copyText') {
        clipboard.writeText(String(params?.text ?? ''));
        return { ok: true, result: true };
      }
      if (action === 'openExternal') {
        const url = String(params?.url || '');
        if (!/^https:\/\/github\.com\//.test(url)) throw new Error('only GitHub links can be opened');
        await shell.openExternal(url);
        return { ok: true, result: true };
      }
      return { ok: true, result: await controller.dispatch(action, params || {}) };
    } catch (e) {
      return { ok: false, error: e.message, status: e.status };
    }
  });

  // The iPad page, opened on this computer (same page, same buttons, e.g. on a second screen or a touch screen)
  let ipadWin = null;
  const openIpadWindow = () => {
    const links = api.ipadLinks();
    if (!links.local) throw new Error('the API server is not running (Settings → API server)');
    if (ipadWin && !ipadWin.isDestroyed()) {
      ipadWin.focus();
      return;
    }
    ipadWin = new BrowserWindow({
      width: 1180,
      height: 820,
      title: `${appInfo.name} – iPad mode`,
      backgroundColor: '#0a0f1c',
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
    });
    ipadWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    ipadWin.webContents.on('will-navigate', (e) => e.preventDefault());
    ipadWin.on('closed', () => {
      ipadWin = null;
    });
    ipadWin.loadURL(links.local);
  };

  const createWindow = () => {
    win = new BrowserWindow({
      width: 1440,
      height: 920,
      minWidth: 1100,
      minHeight: 720,
      title: appInfo.name,
      backgroundColor: '#0a0f1c',
      show: false,
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.once('ready-to-show', () => {
      win.show();
      // The new code started fine: tell the bootstrap so the crash-loop guard resets.
      setTimeout(() => ctx.bootstrap.markHealthy(ctx.userDataDir), 3000);
    });
    win.on('closed', () => {
      win = null;
      if (ipadWin && !ipadWin.isDestroyed()) ipadWin.close(); // the main window closing quits the app
    });
    win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  };

  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
      {
        label: 'File',
        submenu: [
          { label: 'Show config.json', click: () => shell.showItemInFolder(store.file) },
          { label: 'Reload config.json', accelerator: 'CmdOrCtrl+R', click: () => store.load() },
          { type: 'separator' },
          process.platform === 'darwin' ? { role: 'close' } : { role: 'quit' },
        ],
      },
      { role: 'editMenu' },
      { label: 'View', submenu: [{ role: 'toggleDevTools' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }] },
      { role: 'windowMenu' },
    ]),
  );

  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.whenReady().then(async () => {
    log.info(`${appInfo.name} ${pkg.version}${ctx.overlay ? ' (downloaded update)' : ''} – config: ${store.file}${simulate ? ' – SIMULATION MODE' : ''}`);
    await controller.init();
    await api.start();
    syncVideo();
    detection.refresh();
    createWindow();
    app.on('activate', () => {
      if (!BrowserWindow.getAllWindows().length) createWindow();
    });
  });

  app.on('window-all-closed', () => app.quit());

  let quitting = false;
  app.on('before-quit', (e) => {
    if (quitting) return;
    quitting = true;
    e.preventDefault();
    video.stop();
    detection.stop();
    Promise.allSettled([api.stop(), controller.shutdown()]).finally(() => app.exit(0));
  });
}

module.exports = { start };
