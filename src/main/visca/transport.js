'use strict';

/**
 * Network transports for VISCA messages.
 *
 * All transports expose the same tiny interface so the Camera class does not care how
 * bytes travel:
 *
 *   await t.open()      start (UDP: bind a socket, TCP: connect + auto-reconnect)
 *   t.send(message)     send ONE complete VISCA message (Buffer ending in 0xFF); returns boolean
 *   t.close()
 *   events: 'open' | 'close' | 'message' (Buffer, one VISCA reply) | 'error' (Error)
 *
 * Supported protocols (config.json -> cameras[].protocol):
 *
 *   visca-udp      UDP, Sony "VISCA over IP" 8-byte header, default port 52381
 *   visca-udp-raw  UDP, bare VISCA bytes (no header),        default port 1259
 *   visca-tcp      TCP, bare VISCA bytes,                    default port 5678
 *
 * The PTC-145T family advertises "VISCA over IP"; Datavideo does not publish which of the
 * variants above (or which port) a given firmware uses. `probe.js` can detect it.
 */

const dgram = require('node:dgram');
const net = require('node:net');
const dns = require('node:dns');
const { EventEmitter } = require('node:events');
const { MessageSplitter } = require('./commands');
const framing = require('./framing');

const PROTOCOLS = Object.freeze({
  'visca-udp': { transport: 'udp', framing: 'sony', defaultPort: 52381, label: 'UDP · VISCA over IP (Sony)' },
  'visca-udp-raw': { transport: 'udp', framing: 'raw', defaultPort: 1259, label: 'UDP · raw VISCA' },
  'visca-tcp': { transport: 'tcp', framing: 'raw', defaultPort: 5678, label: 'TCP · raw VISCA' },
});

class BaseTransport extends EventEmitter {
  constructor({ host, port }) {
    super();
    this.host = host;
    this.port = port;
    this.isOpen = false;
  }

  /** Emit 'error' only when somebody listens – an unhandled 'error' event would crash the app. */
  _fail(err) {
    if (this.listenerCount('error') > 0) this.emit('error', err);
  }
}

// ---------------------------------------------------------------------------------------------

/**
 * Some cameras send their replies to a FIXED port on the controller (the same number as their
 * own VISCA port) instead of back to the port the command came from. So every UDP transport
 * also listens on that fixed port. One socket per port is shared by all cameras and replies
 * are handed to the camera they come from (by source address).
 */
const fixedPortListeners = new Map(); // port -> {socket, subscribers:Set<UdpTransport>, failed}

function listenFixedPort(port, transport) {
  let l = fixedPortListeners.get(port);
  if (!l) {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    l = { socket, subscribers: new Set(), failed: null };
    fixedPortListeners.set(port, l);
    socket.on('message', (data, rinfo) => {
      for (const t of l.subscribers) if (t.remoteAddress === rinfo.address) t._onDatagram(data, rinfo);
    });
    socket.on('error', (err) => {
      l.failed = err.message;
      for (const t of l.subscribers) t.emit('note', `cannot also listen on UDP port ${port} (${err.code || err.message}) – only direct replies are received`);
      try {
        socket.close();
      } catch {
        /* not open */
      }
      fixedPortListeners.delete(port);
    });
    socket.bind(port);
  }
  l.subscribers.add(transport);
  return () => {
    l.subscribers.delete(transport);
    if (!l.subscribers.size && fixedPortListeners.get(port) === l) {
      fixedPortListeners.delete(port);
      try {
        l.socket.close();
      } catch {
        /* already closed */
      }
    }
  };
}

class UdpTransport extends BaseTransport {
  /** @param {{host:string, port:number, framing:'sony'|'raw'}} opts */
  constructor(opts) {
    super(opts);
    this.framing = opts.framing;
    this.replyPort = opts.replyPort; // undefined = same as the camera's port, 0 = disabled
    this.splitter = new MessageSplitter();
    this.socket = null;
    this.remoteAddress = null;
    this.sequence = 1;
  }

  async open() {
    if (this.socket) return;
    const { address } = await dns.promises.lookup(this.host, { family: 4 });
    this.remoteAddress = address;

    const socket = dgram.createSocket('udp4');
    this.socket = socket;
    socket.on('message', (data, rinfo) => this._onDatagram(data, rinfo));
    socket.on('error', (err) => this._fail(err));
    await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(0, () => {
        socket.off('error', reject);
        resolve();
      });
    });

    this.isOpen = true;
    // replyPort: where a camera that ignores the source port sends its replies (default: its own port)
    if (this.replyPort !== 0) this.unlistenFixed = listenFixedPort(this.replyPort || this.port, this);
    if (this.framing === 'sony') {
      // Ask the camera to forget old sequence numbers; our real traffic then starts at 1.
      this._write(framing.encodeFrame(framing.PAYLOAD_TYPE.CONTROL_COMMAND, 0, framing.RESET_SEQUENCE_PAYLOAD));
      this.sequence = 1;
    }
    this.emit('open');
  }

  send(message) {
    if (!this.socket || !this.isOpen) return false;
    if (this.framing === 'sony') {
      const seq = this.sequence;
      this.sequence = (this.sequence + 1) >>> 0;
      return this._write(framing.encodeFrame(framing.payloadTypeFor(message), seq, message));
    }
    return this._write(message);
  }

  _write(data) {
    this.socket.send(data, this.port, this.remoteAddress, (err) => {
      if (err) this._fail(err);
    });
    return true;
  }

  _onDatagram(data, rinfo) {
    if (rinfo.address !== this.remoteAddress) {
      // something answered from another address (a camera with two network ports, NAT, …):
      // never act on it, but make it visible for diagnosis
      this.emit('ignored', data, `from ${rinfo.address}:${rinfo.port} (expected ${this.remoteAddress})`);
      return;
    }
    if (this.framing === 'sony') {
      const frames = framing.decodeFrames(data);
      const known = frames.filter((f) => Object.values(framing.PAYLOAD_TYPE).includes(f.type));
      if (known.length) {
        for (const frame of known) {
          if (frame.type === framing.PAYLOAD_TYPE.VISCA_REPLY) {
            for (const msg of new MessageSplitter().push(frame.payload)) this.emit('message', msg);
          }
          // CONTROL_REPLY (answer to the sequence reset) needs no handling.
        }
        return;
      }
      // Some cameras accept Sony-framed commands but answer with plain VISCA (no 8-byte header).
      if ((data[0] & 0x80) && data[data.length - 1] === 0xff) {
        if (!this.rawRepliesSeen) {
          this.rawRepliesSeen = true;
          this.emit('note', 'camera answers without the VISCA-over-IP header: accepting plain VISCA replies');
        }
        for (const msg of new MessageSplitter().push(data)) this.emit('message', msg);
        return;
      }
      this.emit('ignored', data, 'not a VISCA reply');
      return;
    }
    for (const msg of this.splitter.push(data)) this.emit('message', msg);
  }

  close() {
    const socket = this.socket;
    this.socket = null;
    this.isOpen = false;
    this.unlistenFixed?.();
    this.unlistenFixed = null;
    if (socket) {
      try {
        socket.close();
      } catch {
        /* already closed */
      }
      this.emit('close');
    }
  }
}

// ---------------------------------------------------------------------------------------------

class TcpTransport extends BaseTransport {
  constructor(opts) {
    super(opts);
    this.splitter = new MessageSplitter();
    this.socket = null;
    this.wantOpen = false;
    this.retryMs = 500;
    this.retryTimer = null;
  }

  async open() {
    this.wantOpen = true;
    this._connect();
  }

  _connect() {
    if (!this.wantOpen || this.socket) return;
    const socket = net.createConnection({ host: this.host, port: this.port });
    this.socket = socket;
    socket.setNoDelay(true); // tiny messages, latency matters more than packing
    socket.setKeepAlive(true, 5000);
    socket.setTimeout(3000, () => {
      if (!this.isOpen) socket.destroy(new Error(`connect timeout (${this.host}:${this.port})`));
    });

    socket.on('connect', () => {
      socket.setTimeout(0);
      this.isOpen = true;
      this.retryMs = 500;
      this.splitter.reset();
      this.emit('open');
    });
    socket.on('data', (data) => {
      for (const msg of this.splitter.push(data)) this.emit('message', msg);
    });
    socket.on('error', (err) => this._fail(err));
    socket.on('close', () => {
      const wasOpen = this.isOpen;
      this.isOpen = false;
      this.socket = null;
      if (wasOpen) this.emit('close');
      if (this.wantOpen) {
        this.retryTimer = setTimeout(() => this._connect(), this.retryMs);
        this.retryMs = Math.min(this.retryMs * 2, 8000); // back off while the camera is away
      }
    });
  }

  send(message) {
    if (!this.socket || !this.isOpen) return false;
    this.socket.write(message);
    return true;
  }

  close() {
    this.wantOpen = false;
    clearTimeout(this.retryTimer);
    if (this.socket) this.socket.destroy();
  }
}

// ---------------------------------------------------------------------------------------------

/**
 * Build a transport for a camera config entry.
 * @param {{ip:string, port?:number, protocol?:string}} cam
 */
function createNetworkTransport(cam) {
  const spec = PROTOCOLS[cam.protocol || 'visca-udp'];
  if (!spec) {
    throw new Error(`Unknown protocol "${cam.protocol}". Use one of: ${Object.keys(PROTOCOLS).join(', ')}`);
  }
  const opts = { host: cam.ip, port: cam.port || spec.defaultPort, framing: spec.framing };
  return spec.transport === 'udp' ? new UdpTransport(opts) : new TcpTransport(opts);
}

module.exports = { PROTOCOLS, UdpTransport, TcpTransport, createNetworkTransport };
