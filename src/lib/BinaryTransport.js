const MAGIC = new Uint8Array([82, 72, 66, 73, 78, 49]); // RHBIN1
const PREFIX_BYTES = MAGIC.length + 4;
const CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_EVENT_BYTES = 1024 * 1024 * 1024;
const TRANSFER_TIMEOUT_MS = 60000;
const PROGRESS_INTERVAL_MS = 100;
const MAX_BUFFERED_BYTES = 2 * CHUNK_BYTES;
const encoder = typeof TextEncoder === 'undefined'
  ? { encode: value => Buffer.from(value, 'utf8') } : new TextEncoder();
const decoder = typeof TextDecoder === 'undefined'
  ? { decode: value => Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('utf8') } : new TextDecoder();
const socketWrites = new WeakMap();
const detachedSockets = new WeakSet();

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

function cancelSocketWrites(socket) {
  detachedSockets.add(socket);
}

function assertSocketWritable(socket) {
  if (detachedSockets.has(socket)) throw new Error('The broker socket is detached.');
  if (socket.readyState !== 1) throw new Error('The broker socket is closed.');
}

// All logical clients sharing a socket use the same write order. An RPC's
// response wait belongs outside this queue, so callbacks can issue more RPCs.
function enqueueSocketWrite(socket, write) {
  const previous = socketWrites.get(socket);
  const run = () => {
    assertSocketWritable(socket);
    return write();
  };
  const result = previous ? previous.then(run) : Promise.resolve().then(run);
  const tail = result.catch(() => {});
  socketWrites.set(socket, tail);
  tail.then(() => {
    if (socketWrites.get(socket) === tail) socketWrites.delete(socket);
  });
  return result;
}

async function waitForSocketDrain(socket) {
  while (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
    assertSocketWritable(socket);
    // eslint-disable-next-line no-await-in-loop
    await new Promise(resolve => { setTimeout(resolve, 10); });
  }
  assertSocketWritable(socket);
}

function sendBinaryEvent(socket, header, value, drain) {
  const bytes = asBytes(value);
  validateEvent({ ...header, offset: 0, totalBytes: bytes.length }, bytes.subarray(0, CHUNK_BYTES));
  return enqueueSocketWrite(socket, async () => {
    let offset = 0;
    do {
      // eslint-disable-next-line no-await-in-loop
      await waitForSocketDrain(socket);
      // Detachment may happen before this continuation resumes.
      assertSocketWritable(socket);
      const chunk = bytes.subarray(offset, offset + CHUNK_BYTES);
      socket.send(encodeBinaryFrame({ ...header, offset, totalBytes: bytes.length }, chunk));
      offset += chunk.length;
      // Await relay backpressure without pausing the publisher's RPC/control reads.
      // eslint-disable-next-line no-await-in-loop
      if (drain) await drain();
    } while (offset < bytes.length);
  });
}

class BinaryEventReceiver {
  constructor({ deliver, isSubscribed = () => true, onError = () => {}, onProgress = () => {},
    maxEventBytes = MAX_EVENT_BYTES, timeoutMs = TRANSFER_TIMEOUT_MS }) {
    this.deliver = deliver;
    this.isSubscribed = isSubscribed;
    this.onError = onError;
    this.onProgress = onProgress;
    this.maxEventBytes = maxEventBytes;
    this.timeoutMs = timeoutMs;
    this.transfers = new Map();
    this.events = [];
    this.bufferedBytes = 0;
    this.flushing = false;
  }

  enqueueEvent(message) {
    if (!this.events.length) return this.deliver(message);
    this.events.push({ message, ready: true, bytes: 0 });
    return this.flush();
  }

  receive(header, payload) {
    try {
      validateEvent(header, payload, this.maxEventBytes);
      if (!this.isSubscribed(header.eventName)) {
        this.cancel(header.id);
        return;
      }
      let transfer = this.transfers.get(header.id);
      if (!transfer) {
        if (header.offset !== 0) return; // Unsubscribed or expired transfer.
        if (this.bufferedBytes + header.totalBytes > this.maxEventBytes) {
          throw new Error('The binary event assembly budget was exceeded.');
        }
        transfer = { header, offset: 0, ready: false, bytes: header.totalBytes,
          payload: payload.length === header.totalBytes ? payload : new Uint8Array(header.totalBytes) };
        this.bufferedBytes += transfer.bytes;
        this.transfers.set(header.id, transfer);
        this.events.push(transfer);
      }
      if (transfer.offset !== header.offset || transfer.header.totalBytes !== header.totalBytes
        || transfer.header.eventName !== header.eventName || transfer.header.moduleName !== header.moduleName) {
        throw new Error('Binary event chunks arrived out of order or changed metadata.');
      }
      if (transfer.payload !== payload) transfer.payload.set(payload, header.offset);
      transfer.offset += payload.length;
      const now = typeof performance === 'undefined' ? Date.now() : performance.now();
      if (transfer.lastProgressAt === undefined || transfer.offset === header.totalBytes
        || now - transfer.lastProgressAt >= PROGRESS_INTERVAL_MS) {
        transfer.lastProgressAt = now;
        this.onProgress(transfer.header, transfer.offset);
      }
      // A progress observer may cancel the transfer or clear the receiver.
      if (this.transfers.get(header.id) !== transfer) return;
      clearTimeout(transfer.timer);
      if (transfer.offset === header.totalBytes) {
        transfer.ready = true;
        this.transfers.delete(header.id);
        this.flush();
      } else {
        transfer.timer = setTimeout(() => {
          this.cancel(header.id);
          this.onError(header, new Error('The binary event transfer timed out.'));
        }, this.timeoutMs);
        transfer.timer.unref?.();
      }
    } catch (error) {
      this.cancel(header.id);
      this.onError(header, error);
    }
  }

  cancel(id) {
    const transfer = this.transfers.get(id);
    if (!transfer) return;
    clearTimeout(transfer.timer);
    this.transfers.delete(id);
    transfer.ready = true;
    transfer.cancelled = true;
    transfer.payload = null;
    this.bufferedBytes -= transfer.bytes;
    transfer.bytes = 0;
    this.flush();
  }

  cancelUnsubscribed() {
    for (const event of this.events) {
      if (event.header && !this.isSubscribed(event.header.eventName)) {
        clearTimeout(event.timer);
        this.transfers.delete(event.header.id);
        event.ready = true;
        event.cancelled = true;
        event.payload = null;
        this.bufferedBytes -= event.bytes;
        event.bytes = 0;
      }
    }
    this.flush();
  }

  flush() {
    if (this.flushing) return undefined;
    this.flushing = true;
    let result;
    try {
      while (this.events[0]?.ready) {
        const event = this.events.shift();
        this.bufferedBytes -= event.bytes;
        if (!event.cancelled) {
          result = this.deliver(event.message || event.header, event.payload);
        }
      }
    } finally {
      this.flushing = false;
    }
    return result;
  }

  clear() {
    for (const transfer of this.transfers.values()) clearTimeout(transfer.timer);
    this.transfers.clear();
    this.events = [];
    this.bufferedBytes = 0;
  }
}

module.exports = {
  CHUNK_BYTES, MAX_EVENT_BYTES, asBytes, isBinaryFrame, encodeBinaryFrame, parseBinaryFrame,
  validateEvent, enqueueSocketWrite, cancelSocketWrites, waitForSocketDrain, sendBinaryEvent, BinaryEventReceiver,
};
