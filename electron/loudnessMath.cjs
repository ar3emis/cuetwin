/**
 * Loudness helpers shared by ffmpeg leveling and the timeline Normalize action.
 *
 * Dialogue should sit evenly without a follow-up boost. Short takes measure
 * quieter than they sound (pauses pull integrated LUFS down); boosting that
 * gap is what made Normalize slam the first word into the ear.
 */

function isUsableLufs(lufs) {
  const n = Number(lufs);
  return Number.isFinite(n) && n > -70;
}

/**
 * Extra gain (dB) after the first pass. Boost is capped near zero so a
 * quiet-looking measurement cannot turn speech into a peak. Cuts are allowed
 * when the take is still too hot.
 */
function compensationGainDb(measuredLufs, targetLufs, { epsilon = 0.6, maxBoost = 0, maxCut = 20 } = {}) {
  if (!isUsableLufs(measuredLufs) || !Number.isFinite(Number(targetLufs))) return 0;
  const delta = Number(targetLufs) - Number(measuredLufs);
  // Cuts (too loud) apply freely; boosts stay capped at 0 so pauses cannot
  // make a short take slam the first word.
  if (delta >= 0) {
    if (delta < epsilon) return 0;
    return Math.min(maxBoost, delta);
  }
  if (delta > -epsilon) return 0;
  return Math.max(-maxCut, delta);
}

function dbToLinear(db) {
  const n = Number(db);
  if (!Number.isFinite(n)) return 1;
  return Math.pow(10, n / 20);
}

function limiterLinear(truePeakDb) {
  const n = Number(truePeakDb);
  const db = Number.isFinite(n) ? Math.min(-0.1, Math.max(-6, n)) : -3;
  return dbToLinear(db);
}

/** Clip-slider gain toward a measured LUFS. Preview WebAudio accepts up to 2. */
function volumeTowardLufs(measuredLufs, targetLufs, { maxLinear = 2, minLinear = 0.05 } = {}) {
  if (!isUsableLufs(measuredLufs) || !Number.isFinite(Number(targetLufs))) return 1;
  const linear = dbToLinear(Number(targetLufs) - Number(measuredLufs));
  return Math.min(maxLinear, Math.max(minLinear, linear));
}

function loudnormOffsetDb(measured) {
  const n = Number(measured?.target_offset);
  return Number.isFinite(n) ? n : 0;
}

/** Dual-pass linear loudnorm with a large offset boosts spoken peaks. */
function canUseLinearLoudnorm(measured) {
  if (!measured || !isUsableLufs(measured.input_i)) return false;
  return Math.abs(loudnormOffsetDb(measured)) <= 3.5;
}

module.exports = {
  isUsableLufs,
  compensationGainDb,
  dbToLinear,
  limiterLinear,
  volumeTowardLufs,
  loudnormOffsetDb,
  canUseLinearLoudnorm,
};
