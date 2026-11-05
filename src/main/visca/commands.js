'use strict';

/**
 * VISCA command encoders and reply decoders.
 *
 * A VISCA message looks like:   [header] [category] [...payload...] [0xFF]
 *
 *   header   = 0x80 | cameraAddress   (controller -> camera; address 1..7, 8 = broadcast)
 *   category = 0x01 command, 0x09 inquiry
 *   0xFF     = terminator (never appears inside the payload)
 *
 * Replies from camera #1 start with 0x90 and are one of:
 *   ACK          90 4s FF            command accepted (s = socket 1|2)
 *   Completion   90 5s FF            command finished
 *   Error        90 6s ee FF         ee = error code (see ERROR_NAMES)
 *   Inquiry      90 50 <data> FF     answer to an inquiry
 *
 * Position values are 16-bit numbers sent one nibble per byte: 0x1234 -> 01 02 03 04.
 * Pan/tilt are signed (two's complement), zoom is unsigned.
 *
 * Everything here is a pure function: no I/O, easy to unit test.
 */

const TERMINATOR = 0xff;

/** Speed ranges defined by the VISCA spec (cameras may support less). */
const SPEED = Object.freeze({ panMax: 0x18, tiltMax: 0x14, zoomMax: 0x07 });

const ERROR_NAMES = Object.freeze({
  0x01: 'message length error',
  0x02: 'syntax error',
  0x03: 'command buffer full',
  0x04: 'command canceled',
  0x05: 'no socket',
  0x41: 'command not executable',
});

const clampInt = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(Number(v) || 0)));

/** Header byte for a controller -> camera message. */
function header(address = 1) {
  return 0x80 | (address & 0x0f);
}

/** 16-bit value -> four nibble bytes (accepts negative numbers, two's complement). */
function toNibbles(value) {
  const v = Math.round(value) & 0xffff;
  return [(v >> 12) & 0xf, (v >> 8) & 0xf, (v >> 4) & 0xf, v & 0xf];
}

/** Four nibble bytes -> unsigned 16-bit value. */
function readNibbles(buf, offset) {
  return (
    ((buf[offset] & 0xf) << 12) |
    ((buf[offset + 1] & 0xf) << 8) |
    ((buf[offset + 2] & 0xf) << 4) |
    (buf[offset + 3] & 0xf)
  );
}

const toSigned16 = (u) => (u >= 0x8000 ? u - 0x10000 : u);

// ---------------------------------------------------------------------------
// Commands (controller -> camera)
// ---------------------------------------------------------------------------

/**
 * Pan-tiltDrive AbsolutePosition: move to an absolute pan/tilt at the given speeds.
 * Each axis moves at its own speed, which is what makes synchronized arrival possible
 * (the motion engine picks per-axis speeds so both axes finish together).
 */
function panTiltAbsolute({ address = 1, panSpeed, tiltSpeed, pan, tilt }) {
  return Buffer.from([
    header(address), 0x01, 0x06, 0x02,
    clampInt(panSpeed, 1, SPEED.panMax),
    clampInt(tiltSpeed, 1, SPEED.tiltMax),
    ...toNibbles(clampInt(pan, -0x8000, 0x7fff)),
    ...toNibbles(clampInt(tilt, -0x8000, 0x7fff)),
    TERMINATOR,
  ]);
}

/**
 * Pan-tiltDrive (joystick style): continuous move until stopped.
 * panDir: -1 left, 0 stop, +1 right.  tiltDir: -1 down, 0 stop, +1 up.
 */
function panTiltDrive({ address = 1, panSpeed = 1, tiltSpeed = 1, panDir = 0, tiltDir = 0 }) {
  const p = panDir < 0 ? 0x01 : panDir > 0 ? 0x02 : 0x03;
  const t = tiltDir > 0 ? 0x01 : tiltDir < 0 ? 0x02 : 0x03;
  return Buffer.from([
    header(address), 0x01, 0x06, 0x01,
    clampInt(panSpeed, 1, SPEED.panMax),
    clampInt(tiltSpeed, 1, SPEED.tiltMax),
    p, t, TERMINATOR,
  ]);
}

/** Pan-tilt stop (halts an absolute move or a drive wherever the head currently is). */
function panTiltStop(address = 1) {
  return panTiltDrive({ address, panSpeed: 1, tiltSpeed: 1, panDir: 0, tiltDir: 0 });
}

/** Zoom position direct (0x0000 = wide end). Note: VISCA has no speed parameter here. */
function zoomDirect({ address = 1, zoom }) {
  return Buffer.from([
    header(address), 0x01, 0x04, 0x47,
    ...toNibbles(clampInt(zoom, 0, 0xffff)),
    TERMINATOR,
  ]);
}

/** Variable-speed zoom. direction: +1 tele (zoom in), -1 wide (zoom out), 0 stop. speed 0..7. */
function zoomVariable({ address = 1, direction = 0, speed = 3 }) {
  const s = clampInt(speed, 0, SPEED.zoomMax);
  const byte = direction > 0 ? 0x20 | s : direction < 0 ? 0x30 | s : 0x00;
  return Buffer.from([header(address), 0x01, 0x04, 0x07, byte, TERMINATOR]);
}

/** Move to the home position (centre, wide). */
function home(address = 1) {
  return Buffer.from([header(address), 0x01, 0x06, 0x04, TERMINATOR]);
}

/** Camera memory presets. 0x00 = reset, 0x01 = store (set), 0x02 = recall. */
function preset({ address = 1, action, number }) {
  const mode = { reset: 0x00, store: 0x01, recall: 0x02 }[action];
  if (mode === undefined) throw new Error(`Unknown preset action "${action}"`);
  return Buffer.from([header(address), 0x01, 0x04, 0x3f, mode, clampInt(number, 0, 0xfe), TERMINATOR]);
}

// ---------------------------------------------------------------------------
// Inquiries
// ---------------------------------------------------------------------------

const inquirePanTilt = (address = 1) => Buffer.from([header(address), 0x09, 0x06, 0x12, TERMINATOR]);
const inquireZoom = (address = 1) => Buffer.from([header(address), 0x09, 0x04, 0x47, TERMINATOR]);

// ---------------------------------------------------------------------------
// Replies (camera -> controller)
// ---------------------------------------------------------------------------

/**
 * Decode one complete VISCA reply message.
 * @returns {{kind:'ack'|'completion'|'error'|'panTilt'|'zoom'|'unknown', [key:string]:any}}
 */
function parseReply(msg) {
  if (!msg || msg.length < 3 || msg[msg.length - 1] !== TERMINATOR) {
    return { kind: 'unknown', raw: msg };
  }
  const type = msg[1] & 0xf0;
  const socket = msg[1] & 0x0f;
  if (msg.length === 3 && type === 0x40) return { kind: 'ack', socket };
  if (msg.length === 3 && type === 0x50) return { kind: 'completion', socket };
  if (msg.length === 4 && type === 0x60) {
    const code = msg[2];
    return { kind: 'error', socket, code, name: ERROR_NAMES[code] || `error 0x${code.toString(16)}` };
  }
  if (msg.length === 11 && msg[1] === 0x50) {
    return {
      kind: 'panTilt',
      pan: toSigned16(readNibbles(msg, 2)),
      tilt: toSigned16(readNibbles(msg, 6)),
    };
  }
  if (msg.length === 7 && msg[1] === 0x50) {
    return { kind: 'zoom', zoom: readNibbles(msg, 2) };
  }
  return { kind: 'unknown', raw: msg };
}

/**
 * Splits a byte stream (TCP, or UDP without framing) into complete VISCA messages.
 * Messages end with 0xFF; partial messages are buffered until the rest arrives.
 */
class MessageSplitter {
  constructor(maxMessageLength = 64) {
    this.max = maxMessageLength;
    this.pending = [];
    this.discarding = false;
  }

  /** @param {Buffer} chunk @returns {Buffer[]} complete messages found in this chunk */
  push(chunk) {
    const out = [];
    for (const byte of chunk) {
      if (this.discarding) {
        // Lost sync (message longer than any VISCA message): skip up to and including the next
        // terminator so the message AFTER the garbage is parsed cleanly.
        if (byte === TERMINATOR) this.discarding = false;
        continue;
      }
      this.pending.push(byte);
      if (byte === TERMINATOR) {
        out.push(Buffer.from(this.pending));
        this.pending = [];
      } else if (this.pending.length > this.max) {
        this.pending = [];
        this.discarding = true;
      }
    }
    return out;
  }

  reset() {
    this.pending = [];
    this.discarding = false;
  }
}

/** "81 01 06 04 ff" – for logs. */
function toHex(buf) {
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join(' ');
}

module.exports = {
  TERMINATOR,
  SPEED,
  ERROR_NAMES,
  header,
  toNibbles,
  readNibbles,
  panTiltAbsolute,
  panTiltDrive,
  panTiltStop,
  zoomDirect,
  zoomVariable,
  home,
  preset,
  inquirePanTilt,
  inquireZoom,
  parseReply,
  MessageSplitter,
  toHex,
};
