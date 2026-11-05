'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');
const bootstrap = require('../bootstrap');
const { extractTarGz } = require('../src/main/updater/tar');
const { Updater } = require('../src/main/updater/updater');
const { Logger } = require('../src/main/logger');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

/** A git repo that looks like a newer release of this app, archived exactly like GitHub does. */
function makeReleaseTarball(version, { shellLevel = 1, withIndex = true } = {}) {
  const repo = tmp('ptz-rel-');
  const git = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' });
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'ptz-director', version, ptzDirector: { shellLevel } }));
  fs.mkdirSync(path.join(repo, 'src', 'main'), { recursive: true });
  if (withIndex) fs.writeFileSync(path.join(repo, 'src', 'main', 'index.js'), `module.exports = { start() {}, version: '${version}' };\n`);
  const deep = path.join(repo, 'src', 'renderer', 'a-very-long-directory-name-to-force-pax-headers', 'and-another-long-segment-here');
  fs.mkdirSync(deep, { recursive: true });
  fs.writeFileSync(path.join(deep, 'some-file-with-a-long-name-as-well.js'), '// deep\n');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'release');
  return execFileSync('git', ['archive', '--format=tar.gz', `--prefix=owner-repo-abc123/`, 'HEAD'], { cwd: repo });
}

/** Minimal tar writer for hostile archives. */
function tarEntry(name, body = '', type = '0', linkname = '') {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100);
  h.write('0000644\0', 100);
  h.write(`${Buffer.byteLength(body).toString(8).padStart(11, '0')}\0`, 124);
  h.write(type, 156);
  h.write(linkname, 157, 100);
  h.write('ustar\0', 257);
  const data = Buffer.alloc(Math.ceil(Buffer.byteLength(body) / 512) * 512);
  data.write(body);
  return Buffer.concat([h, data]);
}

// ---------------------------------------------------------------------------------------------

test('tar: extracts a real git-archive tarball (pax long names), stripping the top folder', () => {
  const dest = tmp('ptz-x-');
  const r = extractTarGz(makeReleaseTarball('2.0.0'), dest, { strip: 1 });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dest, 'package.json'))).version, '2.0.0');
  assert.ok(fs.existsSync(path.join(dest, 'src', 'main', 'index.js')));
  assert.ok(fs.existsSync(path.join(dest, 'src/renderer/a-very-long-directory-name-to-force-pax-headers/and-another-long-segment-here/some-file-with-a-long-name-as-well.js')));
  assert.equal(r.files, 3);
});

test('tar: hostile entries (../, absolute paths, symlinks, hard links) are never written', () => {
  const outer = tmp('ptz-evil-');
  const dest = path.join(outer, 'dest');
  const archive = zlib.gzipSync(Buffer.concat([
    tarEntry('top/../../escape.txt', 'pwned'),
    tarEntry('/etc/evil.txt', 'pwned'),
    tarEntry('top/link', '', '2', '/etc/passwd'),
    tarEntry('top/hard', '', '1', 'top/ok.txt'),
    tarEntry('top/ok.txt', 'fine'),
    Buffer.alloc(1024),
  ]));
  const r = extractTarGz(archive, dest, { strip: 1 });
  assert.deepEqual(fs.readdirSync(dest), ['ok.txt']);
  assert.ok(!fs.existsSync(path.join(outer, 'escape.txt')));
  assert.equal(r.skipped.length, 4);
});

// ---------------------------------------------------------------------------------------------

function fakeApp(version = '1.0.0') {
  const root = tmp('ptz-app-');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version }));
  return root;
}

function installOverlay(userData, version, { withIndex = true, shellLevel = 1 } = {}) {
  const dir = path.join(bootstrap.updatesDir(userData), `v${version}`);
  fs.mkdirSync(path.join(dir, 'src', 'main'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version, ptzDirector: { shellLevel } }));
  if (withIndex) fs.writeFileSync(path.join(dir, 'src', 'main', 'index.js'), '');
  bootstrap.writeActive(userData, { version, dir });
  return dir;
}

test('bootstrap: runs a newer downloaded update, otherwise the installed code', () => {
  const app = fakeApp('1.0.0');
  const ud = tmp('ptz-ud-');
  assert.equal(bootstrap.resolveRoot({ bundledRoot: app, userDataDir: ud }).root, app);
  const dir = installOverlay(ud, '1.2.0');
  const r = bootstrap.resolveRoot({ bundledRoot: app, userDataDir: ud });
  assert.equal(r.root, dir);
  assert.equal(r.overlay.version, '1.2.0');
  assert.equal(bootstrap.resolveRoot({ bundledRoot: app, userDataDir: ud, env: { PTZ_NO_OVERLAY: '1' } }).root, app);
});

test('bootstrap: a newer INSTALLER beats an older download', () => {
  const ud = tmp('ptz-ud-');
  installOverlay(ud, '1.2.0');
  const r = bootstrap.resolveRoot({ bundledRoot: fakeApp('1.3.0'), userDataDir: ud });
  assert.equal(r.overlay, null);
  assert.match(r.reason, /not older/);
});

test('bootstrap: incomplete updates and updates needing a newer shell are refused and set aside', () => {
  for (const [opts, why] of [[{ withIndex: false }, /index\.js/], [{ shellLevel: 99 }, /newer app installer/]]) {
    const ud = tmp('ptz-ud-');
    installOverlay(ud, '2.0.0', opts);
    const r = bootstrap.resolveRoot({ bundledRoot: fakeApp('1.0.0'), userDataDir: ud });
    assert.equal(r.overlay, null);
    assert.match(r.reason, why);
    assert.equal(bootstrap.readActive(ud), null, 'not retried on the next start');
  }
});

test('bootstrap: crash-loop guard falls back after two starts that never became healthy', () => {
  const app = fakeApp('1.0.0');
  const ud = tmp('ptz-ud-');
  installOverlay(ud, '1.1.0');
  assert.ok(bootstrap.resolveRoot({ bundledRoot: app, userDataDir: ud }).overlay); // start 1 (crashes)
  assert.ok(bootstrap.resolveRoot({ bundledRoot: app, userDataDir: ud }).overlay); // start 2 (crashes)
  const third = bootstrap.resolveRoot({ bundledRoot: app, userDataDir: ud });
  assert.equal(third.overlay, null);
  assert.match(third.reason, /failed to start 2 times/);
  assert.ok(fs.readdirSync(bootstrap.updatesDir(ud)).some((f) => f.startsWith('disabled-')), 'kept for diagnosis');

  // ...whereas a healthy start resets the counter
  const ud2 = tmp('ptz-ud-');
  installOverlay(ud2, '1.1.0');
  for (let i = 0; i < 5; i++) {
    assert.ok(bootstrap.resolveRoot({ bundledRoot: app, userDataDir: ud2 }).overlay);
    bootstrap.markHealthy(ud2);
  }
});

// ---------------------------------------------------------------------------------------------
// End to end against a mock GitHub
// ---------------------------------------------------------------------------------------------

async function mockGitHub({ release, branchVersion, tarball }) {
  const seen = [];
  const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  // "codeload": a different host:port, like codeload.github.com
  const codeload = http.createServer((req, res) => {
    seen.push({ host: 'codeload', url: req.url, auth: req.headers.authorization || null });
    res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': tarball.length });
    res.end(tarball);
  });
  const codeloadPort = await listen(codeload);
  const api = http.createServer((req, res) => {
    seen.push({ host: 'api', url: req.url, auth: req.headers.authorization || null, ua: req.headers['user-agent'] });
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/repos/o/r/releases/latest') {
      return release ? json(200, { tag_name: `v${release}`, body: 'Notes for this release', html_url: 'https://github.com/o/r/releases/tag/x', tarball_url: `http://127.0.0.1:${apiPort}/repos/o/r/tarball/v${release}`, published_at: '2026-11-01T00:00:00Z' }) : json(404, { message: 'Not Found' });
    }
    if (req.url.startsWith('/repos/o/r/contents/package.json')) return branchVersion ? json(200, { version: branchVersion }) : json(404, {});
    if (req.url.startsWith('/repos/o/r/commits/')) return json(200, { commit: { message: 'Latest commit message' } });
    if (req.url.startsWith('/repos/o/r/tarball/')) {
      res.writeHead(302, { Location: `http://127.0.0.1:${codeloadPort}/o/r/legacy.tar.gz/refs/x?token=signed` });
      return res.end();
    }
    return json(404, {});
  });
  const apiPort = await listen(api);
  return { base: `http://127.0.0.1:${apiPort}`, seen, close: () => { api.close(); codeload.close(); } };
}

function makeUpdater(base, update, { version = '1.0.0' } = {}) {
  const ud = tmp('ptz-ud-');
  let relaunched = 0;
  const updater = new Updater({
    currentVersion: version,
    getConfig: () => ({ update: { repo: 'o/r', channel: 'release', branch: 'main', fallbackToBranch: true, token: '', ...update } }),
    userDataDir: ud,
    bootstrap,
    apiBase: base,
    relaunch: () => relaunched++,
    logger: new Logger({ console: false }),
  });
  return { updater, ud, relaunched: () => relaunched };
}

test('update from the latest GitHub release: check, download, extract, activate, restart', async () => {
  const gh = await mockGitHub({ release: '1.4.0', tarball: makeReleaseTarball('1.4.0') });
  try {
    const { updater, ud, relaunched } = makeUpdater(gh.base, { token: 'ghp_secret' });
    const check = await updater.check();
    assert.equal(check.available, true);
    assert.equal(check.latest.version, '1.4.0');
    assert.equal(check.latest.notes, 'Notes for this release');

    const progress = [];
    updater.on('status', (s) => progress.push(s.phase));
    const r = await updater.install();
    assert.equal(r.installed, true);
    assert.deepEqual([...new Set(progress)], ['downloading', 'installing', 'restarting']);
    await new Promise((res) => setTimeout(res, 700));
    assert.equal(relaunched(), 1, 'app restarted');

    // the bootstrap will pick it up on the next start
    const boot = bootstrap.resolveRoot({ bundledRoot: fakeApp('1.0.0'), userDataDir: ud });
    assert.equal(boot.overlay.version, '1.4.0');
    assert.ok(fs.existsSync(path.join(boot.root, 'src', 'main', 'index.js')));

    // the token went to the API, never to the download host
    assert.ok(gh.seen.filter((s) => s.host === 'api').every((s) => s.auth === 'Bearer ghp_secret' && s.ua));
    const dl = gh.seen.find((s) => s.host === 'codeload');
    assert.equal(dl.auth, null);
  } finally {
    gh.close();
  }
});

test('no releases yet: falls back to package.json on the main branch', async () => {
  const gh = await mockGitHub({ release: null, branchVersion: '1.1.0', tarball: makeReleaseTarball('1.1.0') });
  try {
    const { updater } = makeUpdater(gh.base, {});
    const c = await updater.check();
    assert.equal(c.latest.version, '1.1.0');
    assert.equal(c.latest.source, 'branch main');
    assert.equal(c.latest.notes, 'Latest commit message');
    assert.equal((await updater.install()).installed, true);
  } finally {
    gh.close();
  }
});

test('already up to date: nothing is downloaded', async () => {
  const gh = await mockGitHub({ release: '1.0.0', tarball: makeReleaseTarball('1.0.0') });
  try {
    const { updater, relaunched } = makeUpdater(gh.base, {});
    assert.equal((await updater.check()).available, false);
    assert.equal((await updater.install()).installed, false);
    assert.equal(relaunched(), 0);
    assert.ok(!gh.seen.some((s) => s.host === 'codeload'));
  } finally {
    gh.close();
  }
});

test('an archive whose version does not match, or needing a new installer, is not activated', async () => {
  const gh = await mockGitHub({ release: '1.5.0', tarball: makeReleaseTarball('1.4.9') });
  try {
    const { updater, ud } = makeUpdater(gh.base, {});
    await assert.rejects(updater.install(), /version mismatch/);
    assert.equal(bootstrap.readActive(ud), null);
    assert.ok(!fs.readdirSync(bootstrap.updatesDir(ud)).some((d) => d.startsWith('staging-')), 'staging cleaned up');
  } finally {
    gh.close();
  }
  const gh2 = await mockGitHub({ release: '3.0.0', tarball: makeReleaseTarball('3.0.0', { shellLevel: 2 }) });
  try {
    const { updater, ud, relaunched } = makeUpdater(gh2.base, {});
    const r = await updater.install();
    assert.equal(r.needsInstaller, true);
    assert.equal(bootstrap.readActive(ud), null);
    assert.equal(relaunched(), 0);
  } finally {
    gh2.close();
  }
});

test('bad repo setting and missing repo give clear errors', async () => {
  const gh = await mockGitHub({ release: null, branchVersion: null, tarball: Buffer.alloc(0) });
  try {
    await assert.rejects(makeUpdater(gh.base, { repo: 'not a repo' }).updater.check(), /owner\/name/);
    await assert.rejects(makeUpdater(gh.base, {}).updater.check(), /nothing found/);
  } finally {
    gh.close();
  }
});

test('revert removes the active update', () => {
  const ud = tmp('ptz-ud-');
  installOverlay(ud, '1.9.0');
  const u = new Updater({ currentVersion: '1.9.0', getConfig: () => ({ update: {} }), userDataDir: ud, bootstrap, logger: new Logger({ console: false }) });
  u.revert();
  assert.equal(bootstrap.readActive(ud), null);
});

test("works with Electron's net.fetch, which refuses redirect:'manual' (regression)", async () => {
  const gh = await mockGitHub({ release: '1.6.0', tarball: makeReleaseTarball('1.6.0') });
  try {
    const electronLikeFetch = (url, init = {}) => {
      if (init.redirect === 'manual') return Promise.reject(new Error('Redirect was cancelled'));
      return fetch(url, init);
    };
    for (const token of ['', 'ghp_x']) {
      const { updater } = makeUpdater(gh.base, { token });
      updater.fetch = electronLikeFetch;
      assert.equal((await updater.install()).installed, true, `token: "${token}"`);
    }
    assert.ok(gh.seen.filter((s) => s.host === 'codeload').every((s) => s.auth === null), 'token never reaches the download host');
  } finally {
    gh.close();
  }
});
