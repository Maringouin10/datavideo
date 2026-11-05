#!/usr/bin/env node
'use strict';

/**
 * Download ffmpeg binaries to bundle with the installers (live RTSP video needs ffmpeg).
 *
 *   node tools/fetch-ffmpeg.js darwin-arm64 darwin-x64      # what the macOS build uses
 *   node tools/fetch-ffmpeg.js win32-x64
 *
 * Each lands in build/ffmpeg/<platform>-<arch>/ and electron-builder copies the matching one
 * into the app's Resources/ffmpeg (see "extraResources" in package.json).
 * Binaries come from the ffmpeg-static project (GPL-licensed ffmpeg builds); their licence
 * file is copied alongside.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const pkgDir = path.dirname(require.resolve('ffmpeg-static/package.json'));
const targets = process.argv.slice(2);
if (!targets.length) {
  console.error('usage: node tools/fetch-ffmpeg.js <platform-arch> [...]   e.g. darwin-arm64 darwin-x64');
  process.exit(2);
}

for (const target of targets) {
  const [platform, arch] = target.split('-');
  const exe = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const outDir = path.join(root, 'build', 'ffmpeg', target);
  // ffmpeg-static's installer does nothing if a binary is already there: clear it first
  for (const f of [exe, `${exe}.README`, `${exe}.LICENSE`]) fs.rmSync(path.join(pkgDir, f), { force: true });
  console.log(`Downloading ffmpeg for ${target}…`);
  execFileSync(process.execPath, [path.join(pkgDir, 'install.js')], {
    cwd: pkgDir,
    stdio: 'inherit',
    env: { ...process.env, npm_config_platform: platform, npm_config_arch: arch },
  });
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.copyFileSync(path.join(pkgDir, exe), path.join(outDir, exe));
  fs.chmodSync(path.join(outDir, exe), 0o755);
  for (const extra of ['LICENSE', 'README']) {
    const src = path.join(pkgDir, `${exe}.${extra}`);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(outDir, `ffmpeg-${extra}.txt`));
  }
  console.log(`  -> ${path.relative(root, path.join(outDir, exe))} (${(fs.statSync(path.join(outDir, exe)).size / 1e6).toFixed(1)} MB)`);
}
