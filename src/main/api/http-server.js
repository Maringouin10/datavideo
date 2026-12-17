'use strict';

/**
 * Local control server for Stream Deck / Bitfocus Companion / scripts.
 *
 *   HTTP       GET or POST http://<host>:<port>/api/...      (see routes.js, docs/STREAMDECK.md)
 *   WebSocket  ws://<host>:<port>/ws
 *              -> {"id":1,"action":"recallScene","params":{"id":"full"}}
 *              <- {"id":1,"ok":true,"result":{...}}
 *              <- {"event":"state","data":{...}}    pushed whenever something changes (max 10/s)
 *
 * Safety
 *   - binds to 127.0.0.1 by default (set server.host to "0.0.0.0" to accept LAN clients)
 *   - optional token: header "Authorization: Bearer <token>", "X-API-Key", or ?token=
 *   - Host header check against DNS-rebinding (a web page in a browser cannot drive the
 *     cameras through a hostname that points at this machine)
 *   - no CORS headers: other web pages cannot read the responses
 *   - settings / update actions are not reachable remotely (routes.REMOTE_ACTIONS), unless
 *     server.remoteSettings is on (headless server): then the WebSocket accepts every action except
 *     the desktop-only ones, and the update source (update.repo / update.token) stays local-only
 */

const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { WsServer } = require('./ws');
const { matchRoute, endpointCatalog, REMOTE_ACTIONS } = require('./routes');

const MAX_BODY = 64 * 1024;

/**
 * The iPad control page (src/web). These files hold no data and no secret, so they are served
 * without the token (the page reads the token from its own URL and needs it for the WebSocket,
 * which is where every action and every bit of state goes through). The Host check still applies.
 */
const WEB_DIR = path.join(__dirname, '..', '..', 'web');
const WEB_FILES = {
  '/ipad': { file: 'ipad.html', type: 'text/html; charset=utf-8' },
  '/ipad/': { file: 'ipad.html', type: 'text/html; charset=utf-8' },
  '/ipad.js': { file: 'ipad.js', type: 'text/javascript; charset=utf-8' },
  '/ipad.css': { file: 'ipad.css', type: 'text/css; charset=utf-8' },
  '/ipad-icon.svg': { file: 'ipad-icon.svg', type: 'image/svg+xml' },
  '/app-shim.js': { file: 'app-shim.js', type: 'text/javascript; charset=utf-8' },
};
const WEB_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self' ws: wss:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * The app's own window, for a browser (iPad): /app/ serves src/renderer as it is (same page, same
 * code), with app-shim.js standing in for Electron's preload (window.ptz over the WebSocket).
 * Only .js / .css files inside src/renderer, plus the page itself. Like the iPad page, these hold
 * no data and no secret; every action and the video still need the token.
 */
const APP_DIR = path.join(__dirname, '..', '..', 'renderer');
const APP_TYPES = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

function appFile(pathname) {
  if (pathname === '/app/' || pathname === '/app/index.html') return { page: true };
  if (!pathname.startsWith('/app/')) return null;
  const rel = decodeURIComponent(pathname.slice(5));
  const type = APP_TYPES[path.extname(rel)];
  if (!type || rel.includes('..') || rel.includes('\\') || rel.startsWith('/')) return null;
  const file = path.join(APP_DIR, rel);
  if (!file.startsWith(APP_DIR + path.sep)) return null;
  return { file, type };
}

/** index.html for the browser: the Electron-only CSP is replaced by the header CSP, and the shim loads first. */
function appPage(html) {
  return html
    .replace(/<meta\s+http-equiv="Content-Security-Policy"[\s\S]*?\/>\s*/i, '')
    .replace('<head>', '<head>\n    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover" />\n    <meta name="apple-mobile-web-app-capable" content="yes" />\n    <meta name="theme-color" content="#070b16" />\n    <script src="/app-shim.js"></script>');
}

/** One live-video frame on the wire: 4-byte big-endian length, then the JPEG. */
function videoPacket(jpeg) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(jpeg.length, 0);
  return Buffer.concat([head, jpeg]);
}

/** This computer's IPv4 addresses on the local network (what to type on the iPad). */
function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if ((a.family === 'IPv4' || a.family === 4) && !a.internal) out.push(a.address);
  }
  return out;
}

function tokenMatches(given, expected) {
  if (!expected) return true;
  if (typeof given !== 'string' || !given) return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

/** Hosts we accept in the Host header: IP literals, localhost, *.local, and anything configured. */
/** Actions only the computer itself can do (they act on its screen / files). */
const DESKTOP_ONLY = new Set(['openConfigFolder', 'openIpadWindow', 'copyText', 'openExternal', 'getEndpoints', 'getIpadLinks']);

function wsActionAllowed(action, serverCfg) {
  if (REMOTE_ACTIONS.has(action)) return true;
  return !!serverCfg.remoteSettings && typeof action === 'string' && !DESKTOP_ONLY.has(action);
}

/** Remote Settings may not change where updates come from (that would be running someone else's code). */
function remoteParams(action, params) {
  if (action !== 'updateSettings' || !params || typeof params.update !== 'object' || !params.update) return params;
  const { repo, token, ...update } = params.update; // eslint-disable-line no-unused-vars
  return { ...params, update };
}

/**
 * WebSocket from a browser: only pages served by this server (same origin). Browsers always send
 * Origin on a WebSocket, so a web page from elsewhere cannot drive the cameras, token or not.
 * Clients that are not browsers (Companion, scripts) send no Origin and are not affected.
 */
function originDenied(req) {
  const origin = req.headers.origin;
  if (!origin) return null;
  try {
    if (new URL(origin).host.toLowerCase() === String(req.headers.host || '').toLowerCase()) return null;
  } catch {
    /* fall through */
  }
  return { status: 403, text: 'Forbidden (WebSocket from another site)' };
}

function hostAllowed(hostHeader, allowed) {
  if (!hostHeader) return false;
  let host = hostHeader.trim().toLowerCase();
  if (host.startsWith('[')) host = host.slice(1, host.indexOf(']'));
  else host = host.replace(/:\d+$/, '');
  if (net.isIP(host)) return true;
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.localhost')) return true;
  return allowed.map((h) => h.toLowerCase()).includes(host);
}

class ApiServer {
  /**
   * @param {{controller:import('../controller').Controller, getConfig:()=>object, logger:object}} deps
   */
  constructor({ controller, getConfig, logger, video = null }) {
    this.controller = controller;
    this.video = video; // VideoManager: live pictures for /api/video/<camera> (browser version of the app)
    this.video?.setMaxListeners?.(0); // one listener per open video stream (iPads × cameras)
    this.getConfig = getConfig;
    this.log = logger.scope('api');
    this.server = null;
    this.ws = null;
    this.error = null;
    this.listening = null; // {host, port}
    this.requests = 0;
    this._onState = (state) => this.ws?.broadcast(JSON.stringify({ event: 'state', data: state }));
    this._onBoxes = (b) => this.ws?.broadcast(JSON.stringify({ event: 'boxes', data: b }));
    this._onNotice = (n) => this.ws?.broadcast(JSON.stringify({ event: 'notice', data: n }));
  }

  status() {
    const cfg = this.getConfig().server;
    const host = this.listening?.host;
    const shownHost = !host || host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
    return {
      enabled: cfg.enabled,
      listening: !!this.listening,
      host: host || cfg.host,
      port: this.listening?.port || cfg.port,
      baseUrl: this.listening ? `http://${shownHost}:${this.listening.port}` : null,
      lanAccess: host === '0.0.0.0' || host === '::',
      // the iPad page, with this computer's network address(es) when the server accepts the network
      // (without the token: the app adds it locally, see ipadLinks())
      ipadUrls: this.listening ? (host === '0.0.0.0' || host === '::' ? lanAddresses() : [shownHost]).map((ip) => `http://${ip}:${this.listening.port}/ipad`) : [],
      tokenRequired: !!cfg.token,
      remoteSettings: !!cfg.remoteSettings,
      clients: this.ws ? this.ws.clients.size : 0,
      requests: this.requests,
      error: this.error,
    };
  }

  /** iPad page links WITH the access token (only for the app itself, never broadcast). */
  ipadLinks() {
    const st = this.status();
    const token = this.getConfig().server.token;
    const add = (u) => (token ? `${u}?token=${encodeURIComponent(token)}` : u);
    return {
      listening: st.listening,
      lanAccess: st.lanAccess,
      tokenRequired: st.tokenRequired,
      urls: st.ipadUrls.map(add),
      local: st.listening ? add(`http://127.0.0.1:${st.port}/ipad`) : null,
    };
  }

  /** Start (or restart with new settings). Never throws: errors are reported in status(). */
  async start() {
    await this.stop();
    const cfg = this.getConfig().server;
    if (!cfg.enabled) return this.status();
    const server = http.createServer((req, res) => this._handle(req, res));
    this.ws = new WsServer(server, { path: '/ws', accept: (req, url) => this._authorize(req, url) || originDenied(req) });
    this.ws.on('connection', (client) => this._onWsClient(client));
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(cfg.port, cfg.host, () => {
          server.off('error', reject);
          resolve();
        });
      });
      server.on('error', (e) => this.log.error(e.message));
      this.server = server;
      const addr = server.address();
      this.listening = { host: cfg.host, port: addr.port };
      this.error = null;
      this.controller.on('state', this._onState);
      this.controller.on('boxes', this._onBoxes);
      this.controller.on('notice', this._onNotice);
      this.log.info(`Stream Deck API on http://${cfg.host}:${addr.port}  (WebSocket /ws)`);
    } catch (e) {
      this.error = e.code === 'EADDRINUSE' ? `port ${cfg.port} is already in use` : e.message;
      this.log.error(`API server not started: ${this.error}`);
      this.ws.close();
      this.ws = null;
    }
    return this.status();
  }

  async stop() {
    this.controller.off('state', this._onState);
    this.controller.off('boxes', this._onBoxes);
    this.controller.off('notice', this._onNotice);
    this.ws?.close();
    this.ws = null;
    const server = this.server;
    this.server = null;
    this.listening = null;
    if (server) {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(() => r()));
    }
  }

  /** @returns {null | {status:number, text:string}} null when allowed */
  _authorize(req, url) {
    const cfg = this.getConfig().server;
    if (!hostAllowed(req.headers.host, cfg.allowedHosts || [])) {
      return { status: 403, text: 'Forbidden (Host header not allowed; add it to server.allowedHosts)' };
    }
    if (cfg.token) {
      const auth = req.headers.authorization || '';
      const given = auth.startsWith('Bearer ') ? auth.slice(7) : req.headers['x-api-key'] || url.searchParams.get('token');
      if (!tokenMatches(given, cfg.token)) return { status: 401, text: 'Unauthorized (wrong or missing token)' };
    }
    return null;
  }

  _send(res, status, body, type = 'application/json; charset=utf-8') {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(text);
  }

  _sendAppPage(res) {
    fs.readFile(path.join(APP_DIR, 'index.html'), 'utf8', (err, html) => {
      if (err) return this._send(res, 404, { ok: false, error: 'not found' });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': WEB_CSP, 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
      return res.end(appPage(html));
    });
  }

  /**
   * Live video of one camera for the browser version of the app: an endless response of
   * [4-byte length][JPEG] packets. A slow client loses frames, never delays the others.
   */
  _streamVideo(req, res, cameraId) {
    if (!this.video) return this._send(res, 404, { ok: false, error: 'no video' });
    if (!this.controller.getState().cameras.some((c) => c.id === cameraId)) return this._send(res, 404, { ok: false, error: `unknown camera "${cameraId}"` });
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.flushHeaders?.();
    const onFrame = (id, jpeg) => {
      if (id !== cameraId || res.writableLength > 1_500_000) return;
      res.write(videoPacket(jpeg));
    };
    this.video.on('frame', onFrame);
    const done = () => this.video.off('frame', onFrame);
    req.on('close', done);
    res.on('close', done);
    return undefined;
  }

  _sendWebFile(res, { file, type }) {
    fs.readFile(path.isAbsolute(file) ? file : path.join(WEB_DIR, file), (err, data) => {
      if (err) return this._send(res, 404, { ok: false, error: 'not found' });
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': WEB_CSP, 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
      return res.end(data);
    });
  }

  async _handle(req, res) {
    this.requests++;
    const url = new URL(req.url, 'http://x');
    const denied = this._authorize(req, url);
    const web = req.method === 'GET' ? WEB_FILES[url.pathname] || appFile(url.pathname) || (url.pathname === '/app' ? { redirect: true } : null) : null;
    if (denied && !(web && denied.status === 401)) return this._send(res, denied.status, { ok: false, error: denied.text });
    if (req.method !== 'GET' && req.method !== 'POST') return this._send(res, 405, { ok: false, error: 'use GET or POST' });
    if (web?.redirect) {
      // relative paths in the page (app.js, styles.css) need the trailing slash
      res.writeHead(302, { Location: `/app/${url.search}`, 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (web?.page) return this._sendAppPage(res);
    if (web) return this._sendWebFile(res, web);
    const videoMatch = req.method === 'GET' && /^\/api\/video\/([^/]+)$/.exec(url.pathname);
    if (videoMatch) return this._streamVideo(req, res, decodeURIComponent(videoMatch[1]));

    if (url.pathname === '/' || url.pathname === '/index.html') return this._send(res, 200, this._indexPage(), 'text/html; charset=utf-8');
    if (url.pathname === '/api/endpoints') {
      return this._send(res, 200, { ok: true, groups: endpointCatalog(this.controller.getState(), this.status().baseUrl) });
    }

    const found = matchRoute(url.pathname);
    if (!found) return this._send(res, 404, { ok: false, error: `no route ${url.pathname} – see GET /api/endpoints` });

    let body = null;
    if (req.method === 'POST') {
      try {
        body = await readJson(req);
      } catch (e) {
        return this._send(res, 400, { ok: false, error: e.message });
      }
    }
    const query = Object.fromEntries(url.searchParams);
    delete query.token;
    const action = found.route.action || found.match.name;
    if (!REMOTE_ACTIONS.has(action)) return this._send(res, 403, { ok: false, error: `action "${action}" is not available remotely` });

    try {
      const params = found.route.params(found.match, query, body);
      let result = await this.controller.dispatch(action, params);
      if (found.route.pick) result = found.route.pick(result);
      this.log.debug(`${req.method} ${url.pathname} -> ok`);
      return this._send(res, 200, { ok: true, result });
    } catch (e) {
      this.log.warn(`${req.method} ${url.pathname}: ${e.message}`);
      return this._send(res, e.status || 500, { ok: false, error: e.message });
    }
  }

  _onWsClient(client) {
    client.send(JSON.stringify({ event: 'state', data: this.controller.getState() }));
    client.on('message', async (text) => {
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return client.send(JSON.stringify({ ok: false, error: 'invalid JSON' }));
      }
      const reply = (o) => client.send(JSON.stringify({ id: msg.id ?? null, ...o }));
      if (!wsActionAllowed(msg.action, this.getConfig().server)) return reply({ ok: false, error: `action "${msg.action}" is not available remotely` });
      try {
        return reply({ ok: true, result: await this.controller.dispatch(msg.action, remoteParams(msg.action, msg.params || {})) });
      } catch (e) {
        return reply({ ok: false, error: e.message });
      }
    });
  }

  /** A plain list of every URL, handy when setting up buttons from a browser. */
  _indexPage() {
    const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
    const groups = endpointCatalog(this.controller.getState(), this.status().baseUrl);
    const rows = groups
      .map((g) => `<h2>${esc(g.title)}</h2><ul>${g.items.map((i) => `<li><b>${esc(i.label)}</b><br><code>${esc(i.method)} ${esc(i.url)}</code>${i.body ? `<br><code>${esc(i.body)}</code>` : ''}</li>`).join('')}</ul>`)
      .join('');
    return `<!doctype html><meta charset="utf-8"><title>PTZ Director API</title><style>body{font:14px system-ui;background:#0b1020;color:#e2e8f0;max-width:900px;margin:2rem auto;padding:0 1rem}code{color:#7dd3fc;word-break:break-all}h2{font-size:15px;color:#a5b4fc;margin-top:1.6rem}li{margin:.5rem 0}</style><h1>PTZ Director – Stream Deck API</h1><p>Paste these URLs into Bitfocus Companion (Generic HTTP) or a Stream Deck web-request action.</p>${rows}`;
  }
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve(null);
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('body is not valid JSON'));
      }
      return undefined;
    });
    req.on('error', reject);
  });
}

module.exports = { ApiServer, hostAllowed, tokenMatches, lanAddresses, appFile, appPage, videoPacket, wsActionAllowed, remoteParams, originDenied };
