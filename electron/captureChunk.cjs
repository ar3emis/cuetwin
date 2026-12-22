/**
 * Turn a capture-chunk IPC payload into bytes on disk.
 *
 * Chunks used to travel as base64. Encoding a 1s 1080p blob with string
 * concat blocked the renderer long enough that Stop could fire `finish`
 * before any chunk had been sent - the part file stayed empty.
 *
 * Prefer ArrayBuffer (memcpy). Never rebuild a typed array from a
 * `{0: byte, length: n}` clone - that walks every byte as an object property
 * and is what made Stop wait on the whole take.
 */
function chunkToBuffer(payload) {
  if (!payload) return null;
  const raw = payload.buffer != null ? payload.buffer : payload.bytes;
  const offset = Math.max(0, Number(payload.byteOffset) || 0);
  const explicitLen = Number(payload.byteLength);

  if (Buffer.isBuffer(raw)) {
    if (Number.isFinite(explicitLen) && explicitLen >= 0) {
      return Buffer.from(raw.buffer, raw.byteOffset + offset, explicitLen);
    }
    return offset ? raw.subarray(offset) : raw;
  }
  if (raw instanceof ArrayBuffer) {
    const size = Number.isFinite(explicitLen) && explicitLen >= 0
      ? explicitLen
      : raw.byteLength - offset;
    if (size < 0) return null;
    return Buffer.from(raw, offset, size);
  }
  if (ArrayBuffer.isView(raw)) {
    const viewOffset = raw.byteOffset + offset;
    const size = Number.isFinite(explicitLen) && explicitLen >= 0
      ? explicitLen
      : raw.byteLength - offset;
    if (size < 0) return null;
    return Buffer.from(raw.buffer, viewOffset, size);
  }
  // Structured-clone of a Node Buffer across contextIsolation.
  if (raw && typeof raw === 'object' && Array.isArray(raw.data)) {
    return Buffer.from(raw.data);
  }
  if (typeof payload.dataBase64 === 'string' && payload.dataBase64.length) {
    return Buffer.from(payload.dataBase64, 'base64');
  }
  // Last-resort clone shape. The live path sends ArrayBuffer so this is only
  // for tiny leftover payloads - never the 1s video chunks.
  if (raw && typeof raw === 'object' && typeof raw.length === 'number' && raw.length > 0 && raw[0] != null) {
    return Buffer.from(Uint8Array.from(raw));
  }
  return null;
}

module.exports = { chunkToBuffer };
