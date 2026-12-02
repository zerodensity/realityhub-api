const MAGIC = new Uint8Array([82, 72, 66, 73, 78, 49]); // RHBIN1
const PREFIX_BYTES = MAGIC.length + 4;
const CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_EVENT_BYTES = 1024 * 1024 * 1024;
const encoder = typeof TextEncoder === 'undefined'
  ? { encode: value => Buffer.from(value, 'utf8') } : new TextEncoder();
const decoder = typeof TextDecoder === 'undefined'
  ? { decode: value => Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('utf8') } : new TextDecoder();
const socketWrites = new WeakMap();

function asBytes(value) {
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new TypeError('A binary payload must be an ArrayBuffer or a byte view.');
}

function isBinaryFrame(value) {
  if (!(value instanceof ArrayBuffer) && !ArrayBuffer.isView(value)) return false;
  const bytes = asBytes(value);
  return bytes.length >= MAGIC.length && MAGIC.every((byte, index) => bytes[index] === byte);
}

function encodeBinaryFrame(header, payload) {
  const json = encoder.encode(JSON.stringify(header));
  const bytes = asBytes(payload);
  const frame = new Uint8Array(PREFIX_BYTES + json.length + bytes.length);
  frame.set(MAGIC);
  new DataView(frame.buffer).setUint32(MAGIC.length, json.length);
  frame.set(json, PREFIX_BYTES);
  frame.set(bytes, PREFIX_BYTES + json.length);
  return frame;
}

function parseBinaryFrame(value) {
  const bytes = asBytes(value);
  if (bytes.length < PREFIX_BYTES || !isBinaryFrame(bytes)) {
    throw new Error('Invalid binary frame prefix.');
  }
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(MAGIC.length);
  if (!length || length > bytes.length - PREFIX_BYTES) {
    throw new Error('Invalid binary frame header length.');
  }
  return {
    header: JSON.parse(decoder.decode(bytes.subarray(PREFIX_BYTES, PREFIX_BYTES + length))),
    payload: bytes.subarray(PREFIX_BYTES + length),
  };
}

function validateEvent(header, payload, maxEventBytes = MAX_EVENT_BYTES) {
  const { type, id, moduleName, eventName, offset, totalBytes, excludedClients, clientIds } = header;
  if (type !== 'event' || typeof id !== 'string' || !id
    || typeof moduleName !== 'string' || !moduleName
    || typeof eventName !== 'string' || !eventName.startsWith(`${moduleName}.`)
    || !Number.isSafeInteger(offset) || offset < 0
    || !Number.isSafeInteger(totalBytes) || totalBytes < 0 || totalBytes > maxEventBytes
    || offset + payload.length > totalBytes || payload.length > CHUNK_BYTES
    || (totalBytes > 0 && payload.length === 0)
    || (excludedClients !== undefined && (!Array.isArray(excludedClients)
      || excludedClients.some(clientId => typeof clientId !== 'string')))
    || (clientIds !== undefined && (!Array.isArray(clientIds)
      || clientIds.some(clientId => typeof clientId !== 'string')))) {
    throw new Error('Invalid binary event metadata or size.');
  }
}

module.exports = {
  CHUNK_BYTES, MAX_EVENT_BYTES, asBytes, isBinaryFrame, encodeBinaryFrame, parseBinaryFrame, validateEvent,
};
