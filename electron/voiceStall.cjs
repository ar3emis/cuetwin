/**
 * When is a take actually stuck?
 *
 * The old rule was "no change on the status line for three minutes = broken,
 * tell the user to start again". But one part of a take is several candidate
 * reads plus a speech check, and a GPU shared with anything else stretches
 * that well past three minutes - so ordinary slowness was reported as a
 * failure, and work already rendered was thrown away.
 *
 * The rule here: take the budget from what this take's own parts have cost,
 * check whether the engine is alive before blaming it, and only give up when
 * a single part has gone nowhere for a very long time.
 */

/** No change on one step for this long is worth checking the engine over. */
const STALL_GRACE_MS = 4 * 60 * 1000;
/** Alive but still nowhere after this long: stop, and say what to do. */
const STALL_HARD_MS = 20 * 60 * 1000;

/**
 * How long one step of this take may reasonably take, from the parts it has
 * already finished. Four times the slowest so far leaves room for a candidate
 * re-roll and a speech check on a machine that is busy.
 */
function stallBudgetMs(chunkTimes) {
  const times = (Array.isArray(chunkTimes) ? chunkTimes : [])
    .map(Number)
    .filter((n) => Number.isFinite(n) && n > 0);
  const slowest = times.length ? Math.max(...times) : 0;
  return Math.max(STALL_GRACE_MS, slowest * 1000 * 4);
}

/**
 * What to do about a step that has not advanced.
 *   'ok'      - within budget, carry on quietly
 *   'waiting' - over budget but the engine is working; tell the user
 *   'dead'    - the engine is not answering
 *   'stuck'   - alive, but this step has gone nowhere far too long
 */
function stallVerdict({ waitedMs, chunkTimes, engineAlive, generating }) {
  if (!generating) return 'ok';
  if (waitedMs > STALL_HARD_MS) return engineAlive ? 'stuck' : 'dead';
  if (waitedMs <= stallBudgetMs(chunkTimes)) return 'ok';
  if (!engineAlive) return 'dead';
  return waitedMs > STALL_HARD_MS ? 'stuck' : 'waiting';
}

/** What the user is told when a step really has gone nowhere. */
function stuckMessage({ waitedMs, chunksDone = 0, chunksTotal = 0 }) {
  const where = chunksTotal
    ? `part ${Math.min(chunksTotal, chunksDone + 1)} of ${chunksTotal}`
    : 'this take';
  return `The voice engine has been on ${where} for ${Math.round(waitedMs / 60000)} minutes. `
    + 'This take was stopped because the engine made no progress. Completed clips are preserved.';
}

module.exports = { STALL_GRACE_MS, STALL_HARD_MS, stallBudgetMs, stallVerdict, stuckMessage };
