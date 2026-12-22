export function decodedFrameMatches(
  time: number,
  clock: number,
  start: number,
  end: number,
  seeking: boolean,
  slack = 0.25,
) {
  // Inclusive end: HTML5 reports the last picture at `duration` / sourceEnd.
  // Treating that as exclusive hid the last frame while a trim handle was down.
  if (!Number.isFinite(time) || time < start - 0.001 || time > end + 0.04) return false;
  if (Math.abs(time - clock) >= slack) return false;
  // Chromium often leaves `seeking` true after the decoder already has the
  // right frame. Reject only the file-start poster while the clock is elsewhere.
  if (seeking && time < 0.05 && clock > slack) return false;
  return true;
}

/**
 * Is a decoded picture the one the tag legitimately shows for a settled playhead?
 *
 * `decodedFrameMatches` wants the picture to sit close to the clock and inside
 * the clip's source range. That holds for a constant-frame-rate file and is
 * wrong for a screen capture: those are variable-frame-rate, a frame exists only
 * where the screen changed, so the picture on screen at any moment is the LAST
 * frame at or before it. That frame is routinely a fraction of a second before
 * the clip's in-point (every cut), and in today's 92-minute capture it is up to
 * 60 s old (a static stretch). The strict test threw those frames away, and a
 * tag that has been hidden for a cut then never gets revealed - a paused video
 * produces no further frames - so the monitor stayed black until the playhead
 * moved on.
 *
 * Once the seek has finished (`!seeking`, current data present) and the tag's
 * clock sits on the playhead's media time, whatever it is showing IS the right
 * picture, so long as it is not a frame from the future. The file-start poster
 * cannot pass: it is shown while the clock is still elsewhere or mid-seek.
 */
export function heldFrameMatches(
  time: number,
  clock: number,
  expected: number,
  end: number,
  seeking: boolean,
  readyState: number,
  tolerance = 0.05,
) {
  if (!Number.isFinite(time) || !Number.isFinite(clock) || !Number.isFinite(expected)) return false;
  if (seeking || readyState < 2) return false;
  if (Math.abs(clock - expected) > tolerance) return false;
  if (time > clock + tolerance || time > end + 0.04) return false;
  return true;
}
