'use strict';

/**
 * In-process transport that connects a Camera object straight to a VirtualCamera
 * (no sockets). This is what `"simulate": true` in config.json uses.
 *
 * A small fixed latency is applied in both directions to behave like a LAN. Delivery order
 * is preserved (UDP on a LAN practically never reorders, and the control code relies on that).
 */

const { EventEmitter } = require('node:events');
const { VirtualCamera } = require('./virtual-camera');

class SimTransport extends EventEmitter {
  /**
   * @param {{camera?: VirtualCamera, latencyMs?: number}} [opts]
   */
  constructor({ camera, latencyMs = 3 } = {}) {
    super();
    this.camera = camera || new VirtualCamera();
    this.latencyMs = latencyMs;
    this.isOpen = false;
    this.nextOut = 0;
    this.nextIn = 0;
  }

  async open() {
    this.camera.start();
    this.isOpen = true;
    this.emit('open');
  }

  send(message) {
    if (!this.isOpen) return false;
    const msg = Buffer.from(message); // copy: the caller may reuse its buffer
    this._later('nextOut', () => {
      if (!this.isOpen) return;
      this.camera.receive(msg, (reply) => this._later('nextIn', () => this.isOpen && this.emit('message', reply)));
    });
    return true;
  }

  close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.camera.stop();
    this.emit('close');
  }

  /** Deliver `fn` after the latency, never earlier than the previous delivery on that path. */
  _later(slot, fn) {
    const now = performance.now();
    const at = Math.max(now + this.latencyMs, this[slot]);
    this[slot] = at;
    const wait = at - now;
    if (wait <= 0.5) setImmediate(fn);
    else setTimeout(fn, wait);
  }
}

module.exports = { SimTransport };
