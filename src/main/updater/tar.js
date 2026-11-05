'use strict';

/**
 * Safe extraction of .tar.gz archives (GitHub "tarball" downloads), Node built-ins only.
 *
 * Supports ustar names (prefix + name), pax extended headers ('x', 'g') and GNU long names ('L').
 * Only regular files and directories are written. Symlinks, hard links and devices are skipped,
 * and every path is checked to stay inside the destination ("zip-slip" protection).
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const BLOCK = 512;

function readString(buf, start, len) {
  const slice = buf.subarray(start, start + len);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString('utf8');
}

function readOctal(buf, start, len) {
  if (buf[start] & 0x80) {
    // base-256 (GNU) for very large values
    let n = 0;
    for (let i = start + 1; i < start + len; i++) n = n * 256 + buf[i];
    return n;
  }
  const s = readString(buf, start, len).trim();
  return s ? parseInt(s, 8) : 0;
}

function parsePax(text) {
  const out = {};
  let i = 0;
  while (i < text.length) {
    const sp = text.indexOf(' ', i);
    if (sp === -1) break;
    const len = parseInt(text.slice(i, sp), 10);
    if (!(len > 0)) break;
    const record = text.slice(sp + 1, i + len - 1); // drop trailing \n
    const eq = record.indexOf('=');
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    i += len;
  }
  return out;
}

/** Normalise an archive path and refuse anything that would escape `dest`. */
function safeTarget(dest, name, strip) {
  // absolute ("/etc/x") or drive ("C:\\x") paths never occur in a genuine GitHub archive
  if (/^([/\\]|[a-zA-Z]:)/.test(name)) return null;
  const parts = name.replace(/\\/g, '/').split('/').filter((p) => p && p !== '.');
  if (parts.some((p) => p === '..')) return null;
  const rel = parts.slice(strip);
  if (!rel.length) return null;
  const target = path.resolve(dest, ...rel);
  const root = path.resolve(dest);
  return target.startsWith(root + path.sep) ? target : null;
}

/**
 * @param {Buffer} gz   the .tar.gz bytes
 * @param {string} dest destination folder (created)
 * @param {{strip?:number, maxFiles?:number, maxBytes?:number}} [opts]
 *   strip: leading path components to drop (GitHub tarballs have one: "owner-repo-sha/")
 * @returns {{files:number, bytes:number, skipped:string[]}}
 */
function extractTarGz(gz, dest, { strip = 1, maxFiles = 5000, maxBytes = 200 * 1024 * 1024 } = {}) {
  const tar = zlib.gunzipSync(gz, { maxOutputLength: maxBytes + 10 * 1024 * 1024 });
  fs.mkdirSync(dest, { recursive: true });
  const result = { files: 0, bytes: 0, skipped: [] };
  let offset = 0;
  let longName = null;
  let pax = {};
  let globalPax = {};

  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.every((b) => b === 0)) break; // end of archive
    const size = readOctal(header, 124, 12);
    const type = String.fromCharCode(header[156] || 0x30);
    const dataStart = offset + BLOCK;
    const data = tar.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;

    if (type === 'x' || type === 'g') {
      const fields = parsePax(data.toString('utf8'));
      if (type === 'x') pax = fields;
      else globalPax = { ...globalPax, ...fields };
      continue;
    }
    if (type === 'L') {
      longName = readString(data, 0, data.length);
      continue;
    }

    const prefix = readString(header, 345, 155);
    const name = pax.path || longName || (prefix ? `${prefix}/${readString(header, 0, 100)}` : readString(header, 0, 100));
    pax = {};
    longName = null;

    if (type !== '0' && type !== '\0' && type !== '5' && type !== '7') {
      result.skipped.push(`${name} (type ${type})`);
      continue;
    }
    const target = safeTarget(dest, name, strip);
    if (!target) {
      if (/^([/\\]|[a-zA-Z]:)/.test(name) || name.split('/').filter(Boolean).length > strip) result.skipped.push(`${name} (unsafe path)`);
      continue;
    }
    if (type === '5') {
      fs.mkdirSync(target, { recursive: true });
      continue;
    }
    result.files++;
    result.bytes += size;
    if (result.files > maxFiles) throw new Error(`archive has more than ${maxFiles} files`);
    if (result.bytes > maxBytes) throw new Error('archive is too large');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
  void globalPax; // (only carries the commit id on GitHub archives)
  return result;
}

module.exports = { extractTarGz, safeTarget, parsePax };
