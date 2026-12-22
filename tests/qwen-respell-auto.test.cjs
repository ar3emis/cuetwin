const test = require('node:test');
const assert = require('node:assert/strict');

function softenQwenRespell(dst) {
  return String(dst).replace(/\b[A-Z]{2,3}\b/g, (word) => word[0] + word.slice(1).toLowerCase());
}

function applyRespell(text, table) {
  const items = Object.entries(table || {}).sort((a, b) => b[0].length - a[0].length);
  for (const [src, raw] of items) {
    if (!src || !raw) continue;
    const dst = softenQwenRespell(raw);
    const escaped = src.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(`\\b${escaped}\\b`, 'gi'), (word) => (
      word[0] === word[0].toUpperCase() && dst[0] === dst[0].toLowerCase()
        ? dst[0].toUpperCase() + dst.slice(1)
        : dst
    ));
  }
  return text;
}

const SCRIPT = 'From here, I can use auto extract option to automatically identify and extract the objects in the image.';

test('all-caps AW-toe is folded so auto is not letter-spelled', () => {
  const spoken = applyRespell(SCRIPT, {
    'Auto Extract': 'AW-toe EX-tract',
    auto: 'AW-toe',
  });
  assert.doesNotMatch(spoken, /\bAW\b/);
  assert.doesNotMatch(spoken, /\bEX\b/);
  assert.match(spoken, /Aw-toe/);
  assert.match(spoken, /automatically/);
});

test('Awtoh respell says auto extract without touching automatically', () => {
  const spoken = applyRespell(SCRIPT, {
    'Auto Extract': 'Awtoh extract',
    auto: 'Awtoh',
  });
  assert.equal(
    spoken,
    'From here, I can use Awtoh extract option to automatically identify and extract the objects in the image.',
  );
});
