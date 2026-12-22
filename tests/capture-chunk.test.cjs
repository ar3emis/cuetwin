const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chunkToBuffer } = require('../electron/captureChunk.cjs');

test('capture chunks accept raw bytes, not only base64', () => {
  const raw = Buffer.from('webm-header-and-frames');
  assert.equal(chunkToBuffer({ bytes: raw }).equals(raw), true);
  assert.equal(chunkToBuffer({ bytes: Uint8Array.from(raw) }).equals(raw), true);
  assert.equal(chunkToBuffer({ dataBase64: raw.toString('base64') }).equals(raw), true);
  const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  assert.equal(chunkToBuffer({ buffer: ab }).equals(raw), true);
  const padded = new Uint8Array(raw.length + 4);
  padded.set(raw, 2);
  assert.equal(
    chunkToBuffer({ buffer: padded.buffer, byteOffset: 2, byteLength: raw.length }).equals(raw),
    true,
  );
  const cloned = { 0: raw[0], 1: raw[1], length: raw.length };
  for (let i = 0; i < raw.length; i++) cloned[i] = raw[i];
  assert.equal(chunkToBuffer({ bytes: cloned }).equals(raw), true);
  assert.equal(chunkToBuffer({}), null);
  assert.equal(chunkToBuffer(null), null);
});
