/**
 * One colour signature for every piece of the export picture.
 *
 * The picture run is joined with `-c copy`, so each segment used to keep its
 * source's tags: full-range BT.601 renders sat next to limited-range BT.709
 * screen recordings. FFmpeg rebuilds a filter graph whenever its input's range
 * or matrix changes, and the title pass then lost its place mid-programme
 * (cards ran ahead and faded out early). Converting every segment to
 * limited-range BT.709 keeps the joined picture uniform.
 */

/** Output tags for every picture piece. */
const PICTURE_COLOR_ARGS = ['-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709'];

/** ffprobe color_space -> swscale matrix name. */
const SWS_MATRIX = {
  bt709: 'bt709', bt470bg: 'bt601', smpte170m: 'smpte170m', smpte240m: 'smpte240m', fcc: 'fcc', bt2020nc: 'bt2020', bt2020c: 'bt2020',
};

/**
 * The matrix a source's YUV was made with: its tag, else what players assume
 * for an untagged file (BT.709 from 720 lines up, BT.601 below). swscale alone
 * would read every untagged file as BT.601 and shift HD colours.
 */
function sourceMatrix(info) {
  if (!info || !info.ok) return null;
  return SWS_MATRIX[info.colorSpace] || ((Number(info.height) || 0) >= 720 ? 'bt709' : 'bt601');
}

/** Last filter of a picture piece: to limited-range BT.709 (RGB input ignores the input matrix). */
function pictureColorFilter(inMatrix) {
  return `scale=${inMatrix ? `in_color_matrix=${inMatrix}:` : ''}out_color_matrix=bt709:out_range=tv`;
}

module.exports = { PICTURE_COLOR_ARGS, sourceMatrix, pictureColorFilter };
