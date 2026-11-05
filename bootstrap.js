'use strict';

/**
 * Boot-time code selection – part of the INSTALLED app and never replaced by an update.
 *
 * The "Update" button downloads newer application code into
 *     <userData>/updates/<version>/
 * and records it in <userData>/updates/active.json. At start-up this file decides whether to run
 * that newer code or the code that shipped with the installer:
 *
 *   - the downloaded version must be NEWER than the installed one (installing a newer
 *     installer automatically wins over an old download)
 *   - it must be complete (package.json + src/main/index.js) and not need a newer app shell
 *   - crash-loop guard: every start increments `bootAttempts`; the running app resets it once
 *     its window is up. If two starts in a row never got that far, the update is disabled and
 *     the installed version runs again – a broken release cannot brick the app.
 *
 * Only Node built-ins here, and keep the active.json format (schema 1) backwards compatible.
 */

const fs = require('node:fs');
const path = require('node:path');

/** What this installed shell can host. Bump when main.js/bootstrap.js/Electron change incompatibly. */
const SHELL_LEVEL = 1;
const MAX_BOOT_ATTEMPTS = 2;

function compareVersions(a, b) {
  const parse = (v) => String(v || '0').replace(/^v/i, '').split(/[.+-]/).slice(0, 3).map((n) => parseInt(n, 10) || 0);
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  return 0;
}

const updatesDir = (userDataDir) => path.join(userDataDir, 'updates');
const activeFile = (userDataDir) => path.join(updatesDir(userDataDir), 'active.json');

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

function readActive(userDataDir) {
  const a = readJson(activeFile(userDataDir));
  return a && a.schema === 1 && a.version && a.dir ? a : null;
}

/** Record a freshly installed update as the one to run next. */
function writeActive(userDataDir, { version, dir, source }) {
  writeJsonAtomic(activeFile(userDataDir), {
    schema: 1,
    version,
    dir: path.basename(dir), // stored relative to updates/, so the folder can move with the profile
    source: source || null,
    installedAt: new Date().toISOString(),
    bootAttempts: 0,
  });
}

/** Set aside active.json (kept for diagnosis) so the installed version runs next time. */
function disableOverlay(userDataDir, reason) {
  const file = activeFile(userDataDir);
  if (!fs.existsSync(file)) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const data = readJson(file) || {};
  data.disabledReason = reason;
  writeJsonAtomic(path.join(updatesDir(userDataDir), `disabled-${stamp}.json`), data);
  fs.rmSync(file, { force: true });
}

/** Called by the running app once it is healthy (window shown). */
function markHealthy(userDataDir) {
  const a = readActive(userDataDir);
  if (a && a.bootAttempts !== 0) writeJsonAtomic(activeFile(userDataDir), { ...a, bootAttempts: 0 });
}

/**
 * Decide which code to run.
 * @returns {{root:string, overlay:null|{version:string, dir:string}, reason:string}}
 */
function resolveRoot({ bundledRoot, userDataDir, env = {}, log = () => {} }) {
  const bundled = { root: bundledRoot, overlay: null };
  const bundledVersion = readJson(path.join(bundledRoot, 'package.json'))?.version || '0.0.0';
  if (env.PTZ_NO_OVERLAY) return { ...bundled, reason: 'PTZ_NO_OVERLAY is set' };

  const active = readActive(userDataDir);
  if (!active) return { ...bundled, reason: 'no update installed' };

  const dir = path.join(updatesDir(userDataDir), path.basename(active.dir));
  const pkg = readJson(path.join(dir, 'package.json'));
  const problem =
    compareVersions(active.version, bundledVersion) <= 0 ? `installed version ${bundledVersion} is not older than update ${active.version}` :
    !pkg || pkg.version !== active.version ? 'update folder is missing or incomplete' :
    !fs.existsSync(path.join(dir, 'src', 'main', 'index.js')) ? 'update has no src/main/index.js' :
    (pkg.ptzDirector?.shellLevel || 1) > SHELL_LEVEL ? 'update needs a newer app installer' :
    active.bootAttempts >= MAX_BOOT_ATTEMPTS ? `update ${active.version} failed to start ${active.bootAttempts} times` :
    null;

  if (problem) {
    log(`[bootstrap] not using downloaded update: ${problem}`);
    // a stale (older) download is harmless; anything else is set aside so we do not retry it forever
    if (!problem.startsWith('installed version')) disableOverlay(userDataDir, problem);
    return { ...bundled, reason: problem };
  }

  writeJsonAtomic(activeFile(userDataDir), { ...active, bootAttempts: (active.bootAttempts || 0) + 1 });
  log(`[bootstrap] running downloaded update ${active.version}`);
  return { root: dir, overlay: { version: active.version, dir }, reason: 'update active' };
}

module.exports = {
  SHELL_LEVEL,
  MAX_BOOT_ATTEMPTS,
  compareVersions,
  updatesDir,
  readActive,
  writeActive,
  disableOverlay,
  markHealthy,
  resolveRoot,
};
