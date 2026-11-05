'use strict';

/**
 * Electron entry point (the installed "shell"). Keep this file tiny and stable: it is NOT
 * replaced by in-app updates. It only picks which application code to run (see bootstrap.js)
 * and starts it. Everything else lives in src/main/.
 */

const path = require('node:path');
const { app, dialog } = require('electron');
const bootstrap = require('./bootstrap');

// PTZ_USER_DATA: keep settings and downloaded updates in a custom folder (portable installs).
if (process.env.PTZ_USER_DATA) app.setPath('userData', path.resolve(process.env.PTZ_USER_DATA));
const userDataDir = app.getPath('userData');
let choice = bootstrap.resolveRoot({ bundledRoot: __dirname, userDataDir, env: process.env, log: console.log });

let entry;
try {
  entry = require(path.join(choice.root, 'src', 'main', 'index.js'));
  if (typeof entry.start !== 'function') throw new Error('src/main/index.js does not export start()');
} catch (err) {
  if (!choice.overlay) throw err;
  // The downloaded update cannot even be loaded: disable it and run the installed code.
  console.error(`[bootstrap] update ${choice.overlay.version} failed to load: ${err.stack || err}`);
  bootstrap.disableOverlay(userDataDir, `failed to load: ${err.message}`);
  choice = { root: __dirname, overlay: null, reason: `update failed to load: ${err.message}` };
  entry = require('./src/main/index.js');
  app.whenReady().then(() =>
    dialog.showMessageBox({ type: 'warning', message: 'The downloaded update could not be started.', detail: `The installed version is running instead.\n\n${err.message}` }),
  );
}

entry.start({
  appRoot: choice.root,
  bundledRoot: __dirname,
  userDataDir,
  overlay: choice.overlay,
  bootReason: choice.reason,
  bootstrap,
});
