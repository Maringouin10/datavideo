'use strict';

/**
 * Tiny logger: prints to the console AND keeps the last N entries in memory so the UI
 * ("Log" tab) and the HTTP API can show them.
 *
 * `debug` entries (raw VISCA traffic) are only recorded while `verbose` is on, because at
 * 20 updates/s per camera they would flush everything useful out of the ring buffer.
 */

const { EventEmitter } = require('node:events');

class Logger extends EventEmitter {
  constructor({ capacity = 400, console: toConsole = true } = {}) {
    super();
    this.capacity = capacity;
    this.toConsole = toConsole;
    this.verbose = false;
    this.nextId = 1;
    this.buffer = [];
  }

  log(level, scope, msg) {
    if (level === 'debug' && !this.verbose) return;
    const entry = { id: this.nextId++, ts: Date.now(), level, scope, msg: String(msg) };
    this.buffer.push(entry);
    if (this.buffer.length > this.capacity) this.buffer.shift();
    if (this.toConsole) {
      const line = `[${new Date(entry.ts).toISOString().slice(11, 23)}] ${level.toUpperCase().padEnd(5)} ${scope}: ${entry.msg}`;
      (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(line);
    }
    this.emit('entry', entry);
  }

  /** Logger bound to one scope, e.g. `const log = logger.scope('cam1')`. */
  scope(name) {
    return {
      debug: (m) => this.log('debug', name, m),
      info: (m) => this.log('info', name, m),
      warn: (m) => this.log('warn', name, m),
      error: (m) => this.log('error', name, m),
    };
  }

  entries(limit = this.capacity) {
    return this.buffer.slice(-limit);
  }
}

/** A logger that does nothing – handy default for tests and optional dependencies. */
const silent = new Logger({ console: false, capacity: 1 });

module.exports = { Logger, silent };
