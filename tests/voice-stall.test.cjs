/**
 * "The voice engine stopped making progress. Stop the take and generate again."
 *
 * That fired whenever one part of a take took more than three minutes - which
 * a part routinely does: several candidate reads plus a speech check, on a GPU
 * shared with everything else on the machine. It blamed the engine, blamed the
 * user, and threw the take away. These check the rule that replaced it.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  STALL_GRACE_MS,
  STALL_HARD_MS,
  stallBudgetMs,
  stallVerdict,
  stuckMessage,
} = require('../electron/voiceStall.cjs');

const minutes = (n) => n * 60 * 1000;

test('a take with no finished parts still gets four minutes a step', () => {
  assert.equal(stallBudgetMs([]), STALL_GRACE_MS);
  assert.equal(stallBudgetMs(undefined), STALL_GRACE_MS);
});

test('the budget follows what this take has actually cost', () => {
  // A machine where each part takes two minutes gets eight before anyone worries.
  assert.equal(stallBudgetMs([44.8, 120, 90]), 120 * 1000 * 4);
  // A fast machine never drops below the floor.
  assert.equal(stallBudgetMs([44.8, 12]), STALL_GRACE_MS);
});

test('a slow part is left alone, not failed', () => {
  // The exact case the user hit: 45s parts measured on this machine, one part
  // taking three and a half minutes because the GPU is busy.
  const verdict = stallVerdict({
    waitedMs: minutes(3.5), chunkTimes: [44.8], engineAlive: true, generating: true,
  });
  assert.equal(verdict, 'ok', 'three and a half minutes used to be a failed take');
});

test('past the budget, a live engine gets patience and the user gets told', () => {
  assert.equal(stallVerdict({ waitedMs: minutes(6), chunkTimes: [44.8], engineAlive: true, generating: true }), 'waiting');
  assert.equal(stallVerdict({ waitedMs: minutes(19), chunkTimes: [44.8], engineAlive: true, generating: true }), 'waiting');
});

test('an engine that is not answering is reported straight away', () => {
  assert.equal(stallVerdict({ waitedMs: minutes(5), chunkTimes: [44.8], engineAlive: false, generating: true }), 'dead');
});

test('a part that has gone nowhere for twenty minutes does stop', () => {
  const verdict = stallVerdict({
    waitedMs: STALL_HARD_MS + 1000, chunkTimes: [400], engineAlive: true, generating: true,
  });
  assert.equal(verdict, 'stuck');
});

test('nothing is judged while the take is not generating', () => {
  assert.equal(stallVerdict({ waitedMs: minutes(30), chunkTimes: [], engineAlive: true, generating: false }), 'ok');
});

test('the message says where it stopped and what to do about it', () => {
  const message = stuckMessage({ waitedMs: minutes(21), chunksDone: 2, chunksTotal: 5 });
  assert.match(message, /part 3 of 5/);
  assert.match(message, /21 minutes/);
  assert.match(message, /no progress/);
  assert.match(message, /Completed clips are preserved/);
  assert.doesNotMatch(message, /probably|free it|Fast/);
  // A single-part take has no part numbers to quote.
  assert.match(stuckMessage({ waitedMs: minutes(21) }), /this take/);
});
