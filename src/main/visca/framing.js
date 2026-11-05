'use strict';

/**
 * VISCA over IP framing (Sony standard, UDP port 52381 by default).
 *
 * Every datagram carries an 8-byte header followed by one VISCA message:
 *
 *   bytes 0-1  payload type   (see PAYLOAD_TYPE)
 *   bytes 2-3  payload length (big endian)
 *   bytes 4-7  sequence number (big endian, camera replies echo the number of the request)
 *   bytes 8..  payload (a complete VISCA message including its 0xFF terminator)
 *
 * Example – "Home" command, sequence number 1:
 *   01 00 | 00 05 | 00 00 00 01 | 81 01 06 04 ff
 */

const PAYLOAD_TYPE = Object.freeze({
  VISCA_COMMAND: 0x0100,
  VISCA_INQUIRY: 0x0110,
  VISCA_REPLY: 0x0111,
  VISCA_DEVICE_SETTING: 0x0120,
  CONTROL_COMMAND: 0x0200,
  CONTROL_REPLY: 0x0201,
});

const HEADER_LENGTH = 8;

/** Payload of the "reset sequence number" control command. */
const RESET_SEQUENCE_PAYLOAD = Buffer.from([0x01]);

/** @param {number} type @param {number} sequence @param {Buffer} payload */
function encodeFrame(type, sequence, payload) {
  const frame = Buffer.alloc(HEADER_LENGTH + payload.length);
  frame.writeUInt16BE(type, 0);
  frame.writeUInt16BE(payload.length, 2);
  frame.writeUInt32BE(sequence >>> 0, 4);
  payload.copy(frame, HEADER_LENGTH);
  return frame;
}

/**
 * Decode every complete frame in a datagram (normally exactly one).
 * Malformed trailing bytes are ignored.
 * @returns {{type:number, sequence:number, payload:Buffer}[]}
 */
function decodeFrames(datagram) {
  const frames = [];
  let offset = 0;
  while (datagram.length - offset >= HEADER_LENGTH) {
    const type = datagram.readUInt16BE(offset);
    const length = datagram.readUInt16BE(offset + 2);
    const sequence = datagram.readUInt32BE(offset + 4);
    const end = offset + HEADER_LENGTH + length;
    if (end > datagram.length) break; // truncated
    frames.push({ type, sequence, payload: datagram.subarray(offset + HEADER_LENGTH, end) });
    offset = end;
  }
  return frames;
}

/** Commands and inquiries use different payload types; derive it from the VISCA category byte. */
function payloadTypeFor(viscaMessage) {
  return viscaMessage[1] === 0x09 ? PAYLOAD_TYPE.VISCA_INQUIRY : PAYLOAD_TYPE.VISCA_COMMAND;
}

module.exports = {
  PAYLOAD_TYPE,
  HEADER_LENGTH,
  RESET_SEQUENCE_PAYLOAD,
  encodeFrame,
  decodeFrames,
  payloadTypeFor,
};
