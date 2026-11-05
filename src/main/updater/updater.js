'use strict';

/**
 * The "Update" button.
 *
 *   check()   ask GitHub for the newest version
 *               channel "release": latest published Release (tag vX.Y.Z), falling back to the
 *                                  branch when the repo has no releases yet
 *               channel "main":    version in package.json on the branch (default "main")
 *   install() download the source tarball, extract it next to the user's settings, verify it,
 *             activate it (bootstrap.js loads it on next start) and restart the app
 *   revert()  go back to the version that came with the installer
 *
 * Why not replace the installed program files? On macOS that breaks the code signature and
 * needs admin rights in /Applications; on Windows "Program Files" needs admin rights. The
 * application code is plain JavaScript, so it lives safely in the user folder instead. Updates
 * that need a new Electron runtime set package.json "ptzDirector.shellLevel" higher; those are
 * detected and the user is sent to the release page for the new installer.
 */

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { extractTarGz } = require('./tar');

class UpdateError extends Error {}

class Updater extends EventEmitter {
  /**
   * @param {{currentVersion:string, getConfig:()=>object, userDataDir:string, bootstrap:object,
   *          fetchImpl?:Function, relaunch?:()=>void, logger:object, apiBase?:string, overlay?:object}} deps
   */
  constructor({ currentVersion, getConfig, userDataDir, bootstrap, fetchImpl, relaunch, logger, apiBase, overlay }) {
    super();
    this.currentVersion = currentVersion;
    this.getConfig = getConfig;
    this.userDataDir = userDataDir;
    this.bootstrap = bootstrap;
    this.fetch = fetchImpl || globalThis.fetch;
    this.relaunch = relaunch || (() => {});
    this.log = logger.scope('update');
    this._apiBase = apiBase || null; // fixed base for tests; otherwise config.update.apiBase
    this.overlay = overlay || null;
    this.state = { phase: 'idle', progress: 0, message: '', latest: null };
  }

  get apiBase() {
    return this._apiBase || this.getConfig().update.apiBase || 'https://api.github.com';
  }

  status() {
    return {
      ...this.state,
      current: this.currentVersion,
      runningUpdate: this.overlay ? this.overlay.version : null,
      repo: this.getConfig().update.repo,
      channel: this.getConfig().update.channel,
    };
  }

  _set(patch) {
    this.state = { ...this.state, ...patch };
    this.emit('status', this.status());
  }

  _headers(raw = false) {
    const h = { 'User-Agent': 'ptz-director-updater', Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json' };
    const token = this.getConfig().update.token || process.env.GITHUB_TOKEN;
    if (token) h.Authorization = `Bearer ${token}`;
    return h;
  }

  async _getJson(url, raw = false) {
    const res = await this.fetch(url, { headers: this._headers(raw) });
    if (res.status === 404) return null;
    if (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0') {
      throw new UpdateError('GitHub rate limit reached – try again in an hour or set update.token');
    }
    if (!res.ok) throw new UpdateError(`GitHub answered ${res.status} for ${url}`);
    return res.json();
  }

  /** @returns {Promise<object>} {available, current, latest:{version, notes, url, tarballUrl, publishedAt, source}} */
  async check() {
    const { repo, channel, branch, fallbackToBranch } = this.getConfig().update;
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '')) throw new UpdateError(`update.repo must look like "owner/name" (got "${repo}")`);
    this._set({ phase: 'checking', message: `Checking ${repo}…`, error: null });
    try {
      let latest = null;
      if (channel === 'release') latest = await this._latestRelease(repo);
      if (!latest && (channel === 'main' || fallbackToBranch)) latest = await this._branchHead(repo, branch);
      if (!latest) throw new UpdateError(`nothing found in ${repo} (no releases and no package.json on "${branch}")`);
      const available = this.bootstrap.compareVersions(latest.version, this.currentVersion) > 0;
      this._set({ phase: available ? 'available' : 'up-to-date', latest, message: available ? `Version ${latest.version} is available` : `You have the latest version (${this.currentVersion})` });
      return { available, current: this.currentVersion, latest };
    } catch (e) {
      this._set({ phase: 'error', message: e.message, error: e.message });
      throw e;
    }
  }

  async _latestRelease(repo) {
    const r = await this._getJson(`${this.apiBase}/repos/${repo}/releases/latest`);
    if (!r) return null;
    return {
      version: String(r.tag_name || '').replace(/^v/i, ''),
      notes: (r.body || '').slice(0, 4000),
      url: r.html_url,
      tarballUrl: r.tarball_url,
      publishedAt: r.published_at,
      source: `release ${r.tag_name}`,
    };
  }

  async _branchHead(repo, branch) {
    const pkg = await this._getJson(`${this.apiBase}/repos/${repo}/contents/package.json?ref=${encodeURIComponent(branch)}`, true);
    if (!pkg || !pkg.version) return null;
    let notes = '';
    try {
      const c = await this._getJson(`${this.apiBase}/repos/${repo}/commits/${encodeURIComponent(branch)}`);
      notes = c?.commit?.message || '';
    } catch {
      /* notes are optional */
    }
    return {
      version: pkg.version,
      notes: notes.slice(0, 4000),
      url: `https://github.com/${repo}/tree/${branch}`,
      tarballUrl: `${this.apiBase}/repos/${repo}/tarball/${encodeURIComponent(branch)}`,
      publishedAt: null,
      source: `branch ${branch}`,
    };
  }

  /** Download -> extract -> verify -> activate -> restart. */
  async install() {
    const info = this.state.latest && this.state.phase === 'available' ? { available: true, latest: this.state.latest } : await this.check();
    if (!info.available) return { installed: false, message: this.state.message };
    const { latest } = info;
    const updates = this.bootstrap.updatesDir(this.userDataDir);
    const staging = path.join(updates, `staging-${Date.now()}`);
    try {
      this._set({ phase: 'downloading', progress: 0, message: `Downloading ${latest.version}…` });
      const archive = await this._download(latest.tarballUrl);

      this._set({ phase: 'installing', progress: 1, message: 'Unpacking…' });
      const stats = extractTarGz(archive, staging, { strip: 1 });
      const pkg = JSON.parse(fs.readFileSync(path.join(staging, 'package.json'), 'utf8'));
      if (!fs.existsSync(path.join(staging, 'src', 'main', 'index.js'))) throw new UpdateError('the download does not contain the app (src/main/index.js missing)');
      if (pkg.version !== latest.version) throw new UpdateError(`version mismatch: expected ${latest.version}, archive says ${pkg.version}`);
      if ((pkg.ptzDirector?.shellLevel || 1) > this.bootstrap.SHELL_LEVEL) {
        this._set({ phase: 'needs-installer', message: `Version ${pkg.version} needs the new installer – download it from the release page.` });
        return { installed: false, needsInstaller: true, url: latest.url };
      }

      const finalDir = path.join(updates, `v${pkg.version}`);
      fs.rmSync(finalDir, { recursive: true, force: true });
      fs.renameSync(staging, finalDir);
      this.bootstrap.writeActive(this.userDataDir, { version: pkg.version, dir: finalDir, source: latest.source });
      this._prune(finalDir);
      this.log.info(`installed ${pkg.version} (${stats.files} files) – restarting`);
      this._set({ phase: 'restarting', message: `Installed ${pkg.version}. Restarting…` });
      setTimeout(() => this.relaunch(), 600);
      return { installed: true, version: pkg.version, files: stats.files };
    } catch (e) {
      fs.rmSync(staging, { recursive: true, force: true });
      this._set({ phase: 'error', message: e.message, error: e.message });
      throw e;
    }
  }

  /**
   * Stream the archive into memory with progress.
   *
   * GitHub answers the tarball URL with a redirect to a pre-signed codeload.github.com link.
   * Without a token we simply follow it. With a token we follow it by hand so the token is only
   * ever sent to the API host. (Electron's net.fetch refuses redirect:'manual', so that one hop
   * uses Node's built-in fetch, which is also available in Electron's main process.)
   */
  async _download(url) {
    const auth = this._headers().Authorization;
    let res;
    if (!auth) {
      res = await this.fetch(url, { headers: this._headers() });
    } else {
      const manualFetch = this.manualFetch || globalThis.fetch;
      const first = await manualFetch(url, { headers: this._headers(), redirect: 'manual' });
      const location = first.status >= 300 && first.status < 400 ? first.headers.get('location') : null;
      if (location) {
        const next = new URL(location, url);
        const headers = { 'User-Agent': 'ptz-director-updater' };
        if (next.host === new URL(url).host) headers.Authorization = auth;
        res = await this.fetch(next.toString(), { headers });
      } else {
        res = first;
      }
    }
    if (!res.ok) throw new UpdateError(`download failed: HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length')) || 0;
    const chunks = [];
    let got = 0;
    for await (const chunk of res.body) {
      chunks.push(Buffer.from(chunk));
      got += chunk.length;
      if (got > 200 * 1024 * 1024) throw new UpdateError('download is unexpectedly large');
      this._set({ progress: total ? got / total : 0, message: `Downloading… ${(got / 1024).toFixed(0)} KB` });
    }
    return Buffer.concat(chunks);
  }

  /** Keep the active version and the previous one; delete older downloads. */
  _prune(keepDir) {
    const dir = this.bootstrap.updatesDir(this.userDataDir);
    const versions = fs.readdirSync(dir).filter((d) => /^v\d/.test(d) && path.join(dir, d) !== keepDir);
    versions.sort((a, b) => this.bootstrap.compareVersions(b.slice(1), a.slice(1)));
    for (const old of versions.slice(1)) fs.rmSync(path.join(dir, old), { recursive: true, force: true });
    for (const d of fs.readdirSync(dir)) if (d.startsWith('staging-')) fs.rmSync(path.join(dir, d), { recursive: true, force: true });
  }

  /** Return to the version that came with the installer. */
  revert() {
    this.bootstrap.disableOverlay(this.userDataDir, 'reverted by user');
    this._set({ phase: 'restarting', message: 'Returning to the installed version…' });
    setTimeout(() => this.relaunch(), 300);
    return { reverted: true };
  }
}

module.exports = { Updater, UpdateError };
