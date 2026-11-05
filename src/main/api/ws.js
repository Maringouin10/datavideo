'use strict';

/**
 * Minimal WebSocket server (RFC 6455) – just enough for JSON messages.
 *
 * Supports: handshake, masked client frames, fragmented messages, text frames, ping/pong,
 * close handshake, a payload size cap, and a heartbeat that drops dead connections.
 * Binary frames are refused (close 1003). No extensions (permessage-deflate is not offered).
 *
 * Written in-house so the app has no runtime npm dependencies (see README "Updates").
 */

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD = 1024 * 1024;

class WsClient extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.open = true;
    this.alive = true;
    socket.setNoDelay(true);
    socket.on('data', (d) => this._onData(d));
    socket.on('close', () => this._closed());
    socket.on('error', () => this._closed());
  }

  send(text) {
    if (!this.open) return;
    this._frame(0x1, Buffer.from(String(text), 'utf8'));
  }

  close(code = 1000, reason = '') {
    if (!this.open) return;
    const body = Buffer.alloc(2 + Buffer.byteLength(reason));
    body.writeUInt16BE(code, 0);
    body.write(reason, 2);
    this._frame(0x8, body);
    this.open = false;
    this.socket.end();
    setTimeout(() => this.socket.destroy(), 1000).unref();
  }

  _frame(opcode, payload) {
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    this.socket.write(Buffer.concat([header, payload]));
  }

  _onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.open) {
      const frame = this._parse();
      if (!frame) return;
      this._handle(frame);
    }
  }

  /** Take one complete frame off the buffer, or null if more bytes are needed. */
  _parse() {
    const b = this.buffer;
    if (b.length < 2) return null;
    const fin = (b[0] & 0x80) !== 0;
    const opcode = b[0] & 0x0f;
    const masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (b.length < 4) return null;
      len = b.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (b.length < 10) return null;
      const big = b.readBigUInt64BE(2);
      if (big > BigInt(MAX_PAYLOAD)) {
        this.close(1009, 'message too big');
        return null;
      }
      len = Number(big);
      offset = 10;
    }
    if (len > MAX_PAYLOAD) {
      this.close(1009, 'message too big');
      return null;
    }
    if (!masked) {
      this.close(1002, 'client frames must be masked');
      return null;
    }
    if (b.length < offset + 4 + len) return null;
    const mask = b.subarray(offset, offset + 4);
    const payload = Buffer.from(b.subarray(offset + 4, offset + 4 + len));
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    this.buffer = b.subarray(offset + 4 + len);
    return { fin, opcode, payload };
  }

  _handle({ fin, opcode, payload }) {
    this.alive = true;
    switch (opcode) {
      case 0x0: // continuation
      case 0x1: // text
      case 0x2: {
        // binary
        if (opcode !== 0x0) {
          this.fragmentOpcode = opcode;
          this.fragments = [];
        }
        this.fragments.push(payload);
        const total = this.fragments.reduce((n, p) => n + p.length, 0);
        if (total > MAX_PAYLOAD) return this.close(1009, 'message too big');
        if (!fin) return undefined;
        const data = Buffer.concat(this.fragments);
        this.fragments = [];
        if (this.fragmentOpcode === 0x2) return this.close(1003, 'binary messages are not supported');
        return this.emit('message', data.toString('utf8'));
      }
      case 0x8: // close: echo and finish
        if (this.open) {
          this._frame(0x8, payload.subarray(0, 2));
          this.open = false;
          this.socket.end();
        }
        return undefined;
      case 0x9: // ping
        return this._frame(0xa, payload);
      case 0xa: // pong
        return undefined;
      default:
        return this.close(1002, 'unknown opcode');
    }
  }

  _closed() {
    if (this.closedEmitted) return;
    this.closedEmitted = true;
    this.open = false;
    this.emit('close');
  }
}

/**
 * Attach to an http.Server. `accept(req)` decides whether the upgrade is allowed
 * (return an error string to refuse). New connections are emitted as 'connection'.
 */
class WsServer extends EventEmitter {
  constructor(httpServer, { path = '/ws', accept = () => null } = {}) {
    super();
    this.clients = new Set();
    httpServer.on('upgrade', (req, socket) => {
      const url = new URL(req.url, 'http://x');
      const refuse = (code, text) => {
        socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      };
      if (url.pathname !== path) return refuse(404, 'Not Found');
      const key = req.headers['sec-websocket-key'];
      if (String(req.headers.upgrade).toLowerCase() !== 'websocket' || !key || req.headers['sec-websocket-version'] !== '13') {
        return refuse(400, 'Bad Request');
      }
      const denied = accept(req, url);
      if (denied) return refuse(denied.status || 403, denied.text || 'Forbidden');
      const acceptKey = crypto.createHash('sha1').update(key + GUID).digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`,
      );
      const client = new WsClient(socket);
      this.clients.add(client);
      client.on('close', () => this.clients.delete(client));
      this.emit('connection', client, req);
      return undefined;
    });
    // heartbeat: ping every 30 s, drop clients that did not answer the previous ping
    this.heartbeat = setInterval(() => {
      for (const c of this.clients) {
        if (!c.alive) {
          c.socket.destroy();
          continue;
        }
        c.alive = false;
        c._frame(0x9, Buffer.alloc(0));
      }
    }, 30000);
    this.heartbeat.unref();
  }

  broadcast(text) {
    for (const c of this.clients) c.send(text);
  }

  close() {
    clearInterval(this.heartbeat);
    for (const c of this.clients) c.close(1001, 'server shutting down');
  }
}

module.exports = { WsServer, WsClient };
