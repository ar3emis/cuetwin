/**
 * Real timeline render.
 *
 * Export used to write a JSON stub, so producing an actual file meant leaving
 * the app. This cuts each clip straight from its *original* source (never the
 * preview proxy, which may be a lower-quality remux), applies per-clip speed,
 * and concatenates.
 *
 * Speed is applied with `setpts` on video and `atempo` on audio. atempo only
 * accepts 0.5-2.0 per instance, so larger factors are chained.
 */
const { spawnTracked } = require('./childJobs.cjs');
const { isCancelled } = require('./exportCancel.cjs');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { renderTimed } = require('./render-timed.cjs');
const scratch = require('./renderScratch.cjs');
const { randomUUID } = require('crypto');
const { transformPlan, channelExpression, planStyled, styleFilters } = require('./transformKeys.cjs');
const media = require('./media.cjs');
const { PICTURE_COLOR_ARGS, sourceMatrix, pictureColorFilter } = require('./pictureColor.cjs');
const {
  parseFfmpegTime,
  formatExportClock,
  clipExportPercent,
  normalizeExportFormat,
  withNoStdin,
  withProgressPipe,
} = require('./renderProgress.cjs');

async function ffmpegPath() {
  return media.ffmpegPath();
}

function run(bin, args, { onLine, onProgressTime, timeoutMs = 6 * 60 * 60 * 1000, tag } = {}) {
  return new Promise((resolve) => {
    const argv = onProgressTime ? withProgressPipe(args) : withNoStdin(args);
    // Ignore stdin. A piped stdin without -nostdin is why GUI ffmpeg sits
    // at 0% forever waiting for a keypress that never comes.
    // `tag` is the export job, so cancelling it can kill this child wherever
    // it is writing - a probe to NUL included.
    const child = spawnTracked(bin, argv, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], tag });
    let stdout = '';
    let stderr = '';
    let tail = '';
    let lastProgressAt = Date.now();
    let lastEmitAt = 0;
    let progressBuf = '';
    let exitFallback = null;
    let settled = false;
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, timeoutMs);
    const stall = onProgressTime
      ? setInterval(() => {
          if (Date.now() - lastProgressAt > 120000) {
            try { child.kill(); } catch { /* gone */ }
          }
        }, 5000)
      : null;
    const takeProgress = (chunk) => {
      lastProgressAt = Date.now();
      if (!onProgressTime) return;
      progressBuf += chunk;
      if (progressBuf.length > 4000) progressBuf = progressBuf.slice(-2000);
      const seconds = parseFfmpegTime(progressBuf);
      if (seconds == null) return;
      if (Date.now() - lastEmitAt < 50) return;
      lastEmitAt = Date.now();
      onProgressTime(seconds);
    };
    const onOut = (d) => {
      const chunk = d.toString();
      stdout += chunk;
      if (stdout.length > 200000) stdout = stdout.slice(-100000);
      takeProgress(chunk);
    };
    const onErr = (d) => {
      const chunk = d.toString();
      stderr += chunk;
      if (stderr.length > 200000) stderr = stderr.slice(-100000);
      takeProgress(chunk);
      if (!onLine) return;
      tail += chunk;
      const lines = tail.split(/\r?\n|\r/);
      tail = lines.pop() || '';
      for (const l of lines) onLine(l);
    };
    if (child.stdout) child.stdout.on('data', onOut);
    if (child.stderr) child.stderr.on('data', onErr);
    const finish = (code, extra = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (stall) clearInterval(stall);
      if (exitFallback) clearTimeout(exitFallback);
      resolve({ code, stdout, stderr: `${stderr}${extra}` });
    };
    child.on('error', (err) => finish(-1, `\n${err.message}`));
    child.on('exit', (code) => {
      if (settled) return;
      // On Windows a child can exit while an inherited pipe keeps 'close'
      // pending forever. The command is already finished at this point.
      exitFallback = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(code ?? -1);
      }, 5000);
    });
    child.on('close', (code) => finish(code ?? -1));
  });
}

/** atempo is clamped to [0.5, 2.0], so chain factors to reach the target. */
function atempoChain(rate) {
  const parts = [];
  let remaining = rate;
  while (remaining > 2.0001) { parts.push('atempo=2.0'); remaining /= 2; }
  while (remaining < 0.4999) { parts.push('atempo=0.5'); remaining /= 0.5; }
  if (Math.abs(remaining - 1) > 0.001) parts.push(`atempo=${remaining.toFixed(6)}`);
  return parts;
}

async function encoderWorks(bin, encoder, format = 'mp4') {
  const vArgs = encoderArgs(encoder, 70, format);
  const sink = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const res = await run(bin, [
    '-hide_banner', '-y',
    '-f', 'lavfi', '-i', 'color=c=black:s=256x144:r=30',
    '-frames:v', '2',
    ...vArgs,
    '-f', 'null', sink,
  ], { timeoutMs: 20000 });
  return res.code === 0;
}

let cachedHwEncoder = null;
let encoderListCache = null;

async function listEncoders(bin) {
  if (encoderListCache) return encoderListCache;
  const res = await run(bin, ['-hide_banner', '-encoders'], { timeoutMs: 30000 });
  encoderListCache = `${res.stdout || ''}${res.stderr || ''}`;
  return encoderListCache;
}

async function detectEncoder(bin, onProgress) {
  if (cachedHwEncoder) return cachedHwEncoder;
  onProgress?.('Finding a video encoder...', 1);
  const out = await listEncoders(bin);
  const candidates = [];
  if (/h264_nvenc/.test(out)) candidates.push('h264_nvenc');
  if (/h264_qsv/.test(out)) candidates.push('h264_qsv');
  if (/h264_amf/.test(out)) candidates.push('h264_amf');
  candidates.push('libx264');
  for (const encoder of candidates) {
    if (encoder === 'libx264') {
      cachedHwEncoder = encoder;
      return encoder;
    }
    onProgress?.(`Checking ${encoder}...`, 1);
    if (await encoderWorks(bin, encoder, 'mp4')) {
      cachedHwEncoder = encoder;
      return encoder;
    }
  }
  cachedHwEncoder = 'libx264';
  return cachedHwEncoder;
}

async function detectWebmEncoder(bin) {
  const out = await listEncoders(bin);
  if (/libvpx-vp9/.test(out)) return 'libvpx-vp9';
  if (/libvpx/.test(out)) return 'libvpx';
  return null;
}

/** Export video codec for a container: WebM is always VP9, ProRes needs MOV. */
function normalizeVideoCodec(codec, format = 'mp4') {
  if (format === 'webm') return 'vp9';
  const c = String(codec || '').toLowerCase();
  if (c === 'hevc' || c === 'h265') return 'hevc';
  if (c === 'prores' && format === 'mov') return 'prores';
  return 'h264';
}

const codecEncoderCache = new Map();
/**
 * Working encoder for a codec, or null when this ffmpeg build cannot make it.
 * Hardware encoders are listed in every gyan build whether or not the GPU has
 * them, so each candidate is test-encoded once instead of trusted.
 */
async function detectEncoderFor(bin, codec, onProgress) {
  if (!codec || codec === 'h264') return detectEncoder(bin, onProgress);
  if (codec === 'vp9') return detectWebmEncoder(bin);
  if (codecEncoderCache.has(codec)) return codecEncoderCache.get(codec);
  const out = await listEncoders(bin);
  const has = (name) => new RegExp(`\\s${name}\\s`).test(out);
  let found = null;
  if (codec === 'hevc') {
    for (const hw of ['hevc_nvenc', 'hevc_qsv', 'hevc_amf']) {
      if (!has(hw)) continue;
      onProgress?.(`Checking ${hw}...`, 1);
      if (await encoderWorks(bin, hw, 'mp4')) { found = hw; break; }
    }
    if (!found && has('libx265') && await encoderWorks(bin, 'libx265', 'mp4')) found = 'libx265';
  } else if (codec === 'prores') {
    if (has('prores_ks') && await encoderWorks(bin, 'prores_ks', 'mov')) found = 'prores_ks';
    else if (has('prores') && await encoderWorks(bin, 'prores', 'mov')) found = 'prores';
  }
  codecEncoderCache.set(codec, found);
  return found;
}

/** Software encoder to retry a failed hardware segment with (same codec). */
function softwareEncoderFor(encoder) {
  if (/^h264_/.test(encoder)) return 'libx264';
  if (/^hevc_/.test(encoder)) return 'libx265';
  return encoder;
}

/** ProRes is 4:2:2 10-bit; everything else ships as 8-bit 4:2:0. */
function pixFmtFor(encoder) {
  return /^prores/.test(String(encoder || '')) ? 'yuv422p10le' : 'yuv420p';
}

/** Intermediate picture files: ProRes cannot live in .mp4. */
function pictureExtFor(format, encoder) {
  if (format === 'webm') return 'webm';
  return /^prores/.test(String(encoder || '')) ? 'mov' : 'mp4';
}

/** What the Export dialog may offer on this machine. */
async function exportCapabilities() {
  const bin = await ffmpegPath();
  if (!bin) return { ok: false, error: 'ffmpeg not found on PATH.' };
  const out = await listEncoders(bin);
  const h264 = await detectEncoderFor(bin, 'h264');
  const hevc = await detectEncoderFor(bin, 'hevc');
  const vp9 = await detectEncoderFor(bin, 'vp9');
  const prores = await detectEncoderFor(bin, 'prores');
  const entry = (encoder) => ({ available: !!encoder, encoder: encoder || null });
  return {
    ok: true,
    video: { h264: entry(h264), hevc: entry(hevc), vp9: entry(vp9), prores: entry(prores) },
    audio: {
      aac: /\saac\s/.test(out),
      opus: /\slibopus\s/.test(out),
      pcm: /\spcm_s16le\s/.test(out) && /\spcm_s24le\s/.test(out),
    },
  };
}

async function warmExportEncoder() {
  const bin = await ffmpegPath();
  if (!bin) return { ok: false, error: 'ffmpeg not found on PATH.' };
  const encoder = await detectEncoder(bin);
  return { ok: true, encoder };
}

function replaceVideoEncoder(args, nextVArgs) {
  const start = args.indexOf('-c:v');
  const end = args.indexOf('-pix_fmt');
  if (start < 0 || end < 0 || end <= start) return args;
  return [...args.slice(0, start), ...nextVArgs, ...args.slice(end)];
}

const mbpsText = (n) => `${Number(n.toFixed(2))}M`;

/**
 * Video encoder arguments. Two rate modes:
 *  - quality (default): the 0-100 slider mapped to CRF / CQ / QP per encoder;
 *  - bitrate: `opts.videoBitrateMbps` > 0 targets that average with a 1.5x
 *    peak and 2x buffer (VBR), the way upload guides specify it.
 * ProRes has neither - its profile fixes the rate (422 HQ).
 */
function encoderArgs(encoder, quality, format = 'mp4', opts = {}) {
  // quality: 0-100 slider, higher = better. Mapped per-encoder.
  const q = Math.max(0, Math.min(100, quality ?? 70));
  const wanted = Number(opts?.videoBitrateMbps);
  const mbps = Number.isFinite(wanted) && wanted > 0 ? Math.min(400, Math.max(0.5, wanted)) : 0;
  const vbr = mbps ? ['-b:v', mbpsText(mbps), '-maxrate', mbpsText(mbps * 1.5), '-bufsize', mbpsText(mbps * 2)] : null;
  if (encoder === 'prores_ks') return ['-c:v', 'prores_ks', '-profile:v', '3', '-vendor', 'apl0'];
  if (encoder === 'prores') return ['-c:v', 'prores', '-profile:v', '3'];
  if (format === 'webm' || /^libvpx/.test(String(encoder || ''))) {
    const crf = String(Math.round(36 - (q / 100) * 20));
    const name = encoder === 'libvpx' ? 'libvpx' : 'libvpx-vp9';
    const speed = encoder === 'libvpx' ? ['-deadline', 'good', '-cpu-used', '4'] : ['-row-mt', '1', '-deadline', 'good', '-cpu-used', '2'];
    if (mbps) return ['-c:v', name, '-b:v', mbpsText(mbps), '-maxrate', mbpsText(mbps * 1.5), '-bufsize', mbpsText(mbps * 2), ...speed];
    return ['-c:v', name, '-crf', crf, '-b:v', '0', ...speed];
  }
  const hwq = String(Math.round(34 - (q / 100) * 18));
  switch (encoder) {
    case 'h264_nvenc':
    case 'hevc_nvenc':
      return vbr
        ? ['-c:v', encoder, '-preset', 'p6', '-tune', 'hq', '-rc', 'vbr', ...vbr]
        : ['-c:v', encoder, '-preset', 'p6', '-tune', 'hq', '-rc', 'vbr', '-cq', hwq, '-b:v', '0'];
    case 'h264_qsv':
    case 'hevc_qsv':
      return vbr ? ['-c:v', encoder, ...vbr] : ['-c:v', encoder, '-global_quality', hwq];
    case 'h264_amf':
    case 'hevc_amf':
      return vbr
        ? ['-c:v', encoder, '-quality', 'quality', '-rc', 'vbr_peak', ...vbr]
        : ['-c:v', encoder, '-quality', 'quality', '-rc', 'cqp', '-qp_i', hwq, '-qp_p', hwq];
    case 'libx265':
      return vbr
        ? ['-c:v', 'libx265', '-preset', 'medium', ...vbr, '-x265-params', 'log-level=error']
        : ['-c:v', 'libx265', '-preset', 'medium', '-crf', String(Math.round(32 - (q / 100) * 16)), '-x265-params', 'log-level=error'];
    default:
      return vbr
        ? ['-c:v', 'libx264', '-preset', 'medium', ...vbr]
        : ['-c:v', 'libx264', '-preset', 'medium', '-crf', String(Math.round(30 - (q / 100) * 16))];
  }
}

/** Audio codec a container can carry: MP4 AAC; MOV AAC or PCM; WebM Opus. */
function normalizeAudioCodec(codec, format = 'mp4') {
  const c = String(codec || '').toLowerCase();
  if (format === 'webm') return 'opus';
  if (format === 'mov' && (c === 'pcm16' || c === 'pcm24')) return c;
  return 'aac';
}

function audioArgs(format = 'mp4', opts = {}) {
  const codec = normalizeAudioCodec(opts?.audioCodec, format);
  const rate = Number(opts?.sampleRate) === 44100 ? '44100' : '48000';
  const kbps = Number(opts?.audioBitrateK);
  if (codec === 'opus') {
    const k = Number.isFinite(kbps) && kbps > 0 ? Math.min(256, Math.max(64, Math.round(kbps))) : 160;
    // Opus only runs at 48 kHz; libopus would resample 44.1 back up anyway.
    return ['-c:a', 'libopus', '-b:a', `${k}k`, '-ar', '48000', '-ac', '2'];
  }
  if (codec === 'pcm16') return ['-c:a', 'pcm_s16le', '-ar', rate, '-ac', '2'];
  if (codec === 'pcm24') return ['-c:a', 'pcm_s24le', '-ar', rate, '-ac', '2'];
  const k = Number.isFinite(kbps) && kbps > 0 ? Math.min(320, Math.max(96, Math.round(kbps))) : 192;
  return ['-c:a', 'aac', '-b:a', `${k}k`, '-ar', rate, '-ac', '2'];
}

function containerFlags(format = 'mp4', opts = {}) {
  if (format === 'webm') return [];
  // hvc1 is the HEVC tag QuickTime / iOS / Premiere expect; ffmpeg defaults to hev1.
  const tag = /^(hevc_|libx265)/.test(String(opts?.encoder || '')) ? ['-tag:v', 'hvc1'] : [];
  return [...tag, '-movflags', '+faststart'];
}

/**
 * Video filter chain that frames one clip into the output canvas.
 *
 * The untransformed path fits the picture as the preview does (footage fills
 * the frame, stills fit inside it) and pads the rest black. A transformed clip has to reproduce what the preview's CSS did - 
 * `translate(x%, y%) scale(s)` about the element's centre - so the same
 * fitted size is multiplied by `scale`, then `pad` places it with the offset
 * measured as a fraction of the OUTPUT canvas, matching how posX/posY are
 * defined. Offsets are applied as `(W-w)/2 + posX*W`, i.e. centred first and
 * then shifted, which is exactly the CSS ordering.
 *
 * Scaling up overflows the canvas; pad cannot take a negative offset, so the
 * oversized case crops with `crop` instead. Both branches end at exactly
 * width x height, which the concat demuxer requires.
 */
/**
 * Fit a picture to a box the way the preview does. Footage fills the frame
 * (object-fit: cover - an off-aspect capture crops its edges rather than
 * growing bars, see src/media/coverDraw.ts); stills are shown whole
 * (object-fit: contain) and the rest of the frame stays black / transparent.
 */
function fitFilters(c, width, height) {
  if (c && c.still) return [`scale=${width}:${height}:force_original_aspect_ratio=decrease`];
  return [`scale=${width}:${height}:force_original_aspect_ratio=increase`, `crop=${width}:${height}`];
}

function buildFrameFilters(c, width, height, fps) {
  // Keyframed clips: a channel with keys follows them, exactly as the preview's
  // sampleTransformAt does; one that moves needs the per-frame chain below.
  const { plan, animated } = transformPlan(c);
  // Rotation, opacity and crop go through the same per-frame chain (constant
  // channels become constant expressions there).
  if (animated || planStyled(plan)) return buildAnimatedFrameFilters(c, plan, width, height, fps);
  const scale = plan.scale.value;
  const posX = plan.posX.value;
  const posY = plan.posY.value;
  const untouched = Math.abs(scale - 1) < 1e-6 && posX === 0 && posY === 0;

  if (untouched) {
    return [
      ...fitFilters(c, width, height),
      // Filters and video effects work on the fitted picture, before it is
      // placed on the canvas - the same layer the preview applies them to.
      ...effectFilters(c.effectFilters, width),
      ...maskGraph(c.mask, width),
      `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black`,
      `fps=${fps}`,
    ];
  }

  // Fit to the frame first (same as the untouched path), then apply the
  // user's scale on top of that fitted size. Even numbers because yuv420p
  // chroma subsampling requires them.
  const fitW = Math.max(2, Math.round((width * scale) / 2) * 2);
  const fitH = Math.max(2, Math.round((height * scale) / 2) * 2);
  const dx = Math.round(posX * width);
  const dy = Math.round(posY * height);

  // Pad out to a working canvas big enough that the crop window below always
  // lands inside it, then crop back to the real output size. The margin has
  // to cover both the overflow from scaling up and the shift from position;
  // computing it here in JS keeps every offset a plain non-negative number,
  // which is what ffmpeg's pad/crop actually want - an earlier version used
  // max(0\,...) expressions and ffmpeg rejected the escaped commas outright.
  const marginX = Math.ceil(Math.max(Math.abs(dx), Math.max(0, (fitW - width) / 2))) + 2;
  const marginY = Math.ceil(Math.max(Math.abs(dy), Math.max(0, (fitH - height) / 2))) + 2;
  const padW = Math.round((width + 2 * marginX) / 2) * 2;
  const padH = Math.round((height + 2 * marginY) / 2) * 2;

  // Picture sits centred in the padded canvas; cropping at (margin - offset)
  // slides it by exactly the requested amount, matching the preview's
  // translate() which also moves the picture relative to a fixed frame.
  const cropX = Math.max(0, Math.min(padW - width, Math.round((padW - width) / 2) - dx));
  const cropY = Math.max(0, Math.min(padH - height, Math.round((padH - height) / 2) - dy));

  return [
    ...fitFilters(c, fitW, fitH),
    ...effectFilters(c.effectFilters, fitW),
    ...maskGraph(c.mask, fitW),
    `pad=${padW}:${padH}:(ow-iw)/2:(oh-ih)/2:color=black`,
    `crop=${width}:${height}:${cropX}:${cropY}`,
    `fps=${fps}`,
  ];
}

/**
 * Frame chain for a clip whose transform moves (keyframes).
 *
 * The picture is fitted and given its look at the un-zoomed size (so blur and
 * mask sizes do not pump with the zoom), converted to the export rate, then
 * scaled per frame and laid onto a black canvas per frame - the same
 * `translate(x%, y%) scale(s)` about the frame centre the preview applies.
 * `t` x fps is the local export frame of this segment; `keyOffset` is where the segment starts inside the clip (a
 * transition window starts before or after the clip's own first frame).
 * Keys must already be in export frames.
 */
function buildAnimatedFrameFilters(c, plan, width, height, fps) {
  const offset = Number.isFinite(c.keyOffset) ? c.keyOffset : 0;
  const plus = offset ? `+${offset.toFixed(6)}` : '';
  // Local frame from each filter's clock (t x fps): both streams start at 0
  // and tick once per export frame. Frame counters are not safe here - scale's
  // n starts at 1 on some FFmpeg builds and overlay's runs ahead while it syncs.
  const local = `t*${fps}${plus}`;
  const s = channelExpression(plan.scale, local);
  const dx = channelExpression(plan.posX, local, width);
  const dy = channelExpression(plan.posY, local, height);
  const style = planStyled(plan)
    ? styleFilters(plan, (v) => `${v}*${fps}${plus}`, width, height, { still: !!c.still })
    : [];
  return [
    ...fitFilters(c, width, height),
    ...effectFilters(c.effectFilters, width),
    ...maskGraph(c.mask, width),
    // Start at pts 0 so frame n of the picture meets frame n of the canvas.
    'setpts=PTS-STARTPTS',
    `fps=${fps}`,
    // Crop, opacity, rotation (after the clock is local, before the zoom).
    ...style,
    // Even sizes: yuv420p output needs them; never below 2 px.
    `scale=w='max(2,trunc(iw*(${s})/2+0.5)*2)':h='max(2,trunc(ih*(${s})/2+0.5)*2)':eval=frame[kfpic];` +
      `color=c=black:s=${width}x${height}:r=${fps}[kfbg];` +
      `[kfbg][kfpic]overlay=x='(W-w)/2+(${dx})':y='(H-h)/2+(${dy})':eval=frame:shortest=1`,
  ];
}

const finiteOr = (n, fallback) => (Number.isFinite(Number(n)) ? Number(n) : fallback);
const clampTo = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/**
 * geq expression for a mask, 0-255, over a picture W x H (geq's own
 * variables, so nothing here needs the real size). Mirrors the SVG the
 * preview draws in src/effects/mask.ts: centre offset x/y and size w/h as
 * fractions of the picture, rotation in degrees clockwise, rectangle corner
 * radius as a fraction of the shorter side. A signed distance to the edge
 * gives a one-pixel anti-aliased rim, as the browser's rasteriser does.
 */
function maskExpression(mask) {
  const x = clampTo(finiteOr(mask.x, 0), -2, 2);
  const y = clampTo(finiteOr(mask.y, 0), -2, 2);
  const w = clampTo(finiteOr(mask.width, 0.5), 0.001, 4);
  const h = clampTo(finiteOr(mask.height, 0.5), 0.001, 4);
  const angle = (finiteOr(mask.rotation, 0) * Math.PI) / 180;
  const c = Math.cos(angle).toFixed(6);
  const s = Math.sin(angle).toFixed(6);
  const cx = `(W*${(0.5 + x).toFixed(6)})`;
  const cy = `(H*${(0.5 + y).toFixed(6)})`;
  const hw = `(W*${(w / 2).toFixed(6)})`;
  const hh = `(H*${(h / 2).toFixed(6)})`;
  // ld(0)/ld(1): the pixel in the shape's own, unrotated frame.
  const local = `st(0,(X-${cx})*${c}+(Y-${cy})*${s});st(1,(Y-${cy})*${c}-(X-${cx})*${s});`;
  let distance;
  if (mask.shape === 'circle') {
    distance = `(hypot(ld(0)/${hw},ld(1)/${hh})-1)*min(${hw},${hh})`;
  } else {
    const radius = clampTo(finiteOr(mask.radius, 0), 0, 0.5);
    const r = `(min(${hw},${hh})*${(radius * 2).toFixed(6)})`;
    const qx = `(abs(ld(0))-(${hw}-${r}))`;
    const qy = `(abs(ld(1))-(${hh}-${r}))`;
    distance = `(hypot(max(${qx},0),max(${qy},0))+min(max(${qx},${qy}),0)-${r})`;
  }
  const inside = `clip(0.5-${distance},0,1)`;
  return `${local}255*${mask.invert ? `(1-${inside})` : inside}`;
}

/**
 * The filter graph fragment that masks a picture: shape, feather and what
 * becomes of the outside (hidden to black, or blurred). It slots into a
 * comma-joined chain - one unlabelled input, one unlabelled output - so it
 * works inside -vf. The mask is computed once from the first frame; the merge
 * repeats that frame for the rest of the clip. `alpha` keeps transparency for
 * stills laid over footage, where hiding lowers alpha instead of painting black.
 */
function maskGraph(mask, pictureWidth, { alpha = false } = {}) {
  if (!mask || (mask.shape !== 'rectangle' && mask.shape !== 'circle')) return [];
  const width = Math.max(1, Number(pictureWidth) || 1);
  const expr = maskExpression(mask);
  const planes = alpha ? `r='${expr}':g='${expr}':b='${expr}':a='${expr}'` : `r='${expr}':g='${expr}':b='${expr}'`;
  const feather = clampTo(finiteOr(mask.feather, 0), 0, 0.5) * width;
  const opacity = clampTo(finiteOr(mask.opacity, 1), 0, 1);
  // steps=6 matches the browser's Gaussian (see catalog.ts); one pass does not.
  const soften = feather >= 0.05 ? `,gblur=sigma=${feather.toFixed(3)}:steps=6` : '';
  let outside;
  if (mask.outside === 'blur') {
    const blur = Math.max(0.5, clampTo(finiteOr(mask.blur, 0.02), 0, 0.2) * width);
    outside = `gblur=sigma=${blur.toFixed(3)}:steps=6`;
  } else if (alpha) {
    outside = `colorchannelmixer=aa=${(1 - opacity).toFixed(6)}`;
  } else {
    // lutrgb, not drawbox: every filter here must run on planar RGB. drawbox
    // cannot, and ffmpeg would quietly move the whole merge to YUV, where the
    // mask only reaches the brightness plane and the outside shows through.
    const keep = (1 - opacity).toFixed(6);
    outside = `lutrgb=r=val*${keep}:g=val*${keep}:b=val*${keep}`;
  }
  return [
    `format=${alpha ? 'gbrap' : 'gbrp'}`,
    `split=3[mkp][mks][mkb];[mkp]trim=end_frame=1,geq=${planes}${soften}[mkm];` +
      `[mkb]${outside}[mko];[mko][mks][mkm]maskedmerge`,
  ];
}

/** Filters a clip's effects may use; src/effects/catalog.ts builds them. */
const EFFECT_FILTER_NAMES = new Set([
  'colorchannelmixer', 'lutrgb', 'gblur', 'vignette', 'noise', 'rgbashift',
  'hflip', 'vflip', 'drawbox', 'convolution', 'format',
]);
/** No commas, semicolons, brackets or quotes: one filter, never a new graph link. */
const EFFECT_FILTER_SAFE = /^[A-Za-z0-9_.:=()*+\- ]+$/;

/**
 * A clip's effect filters with the picture size filled in. The renderer
 * builds them from its catalog (`{W:k}` is k x picture width, `{Wi:k}` the
 * same in whole pixels) because blur and colour-split sizes are fractions of
 * the picture. Anything that is not one plain, known filter is refused, so a
 * hand-edited project cannot hand ffmpeg a filter graph of its own - a
 * `movie=` source, say, that reads some other file.
 */
function effectFilters(list, pictureWidth) {
  if (!Array.isArray(list) || !list.length) return [];
  const width = Math.max(1, Number(pictureWidth) || 1);
  return list.map((raw) => {
    const filled = String(raw).replace(/\{(W|Wi):([0-9.]+)\}/g, (_, kind, k) => {
      const px = Math.max(0, Number(k) * width);
      return kind === 'Wi' ? String(Math.round(px)) : px.toFixed(3);
    });
    const name = filled.split('=')[0];
    if (!EFFECT_FILTER_NAMES.has(name) || !EFFECT_FILTER_SAFE.test(filled)) {
      throw new Error(`Refusing an unknown effect filter: ${filled.slice(0, 80)}`);
    }
    return filled;
  });
}

/**
 * @param payload.clips  Ordered clips: { sourcePath, startSeconds, durationSeconds,
 *                       playbackRate, volume, hasAudio, scale, posX, posY }.
 *                       durationSeconds is the SOURCE duration consumed
 *                       (before speed is applied).
 */
/**
 * `onWorkDir(dir)` hears where a whole-timeline render keeps its working
 * files - a drive with room for them, which is not always `baseDir`
 * (renderScratch.cjs) - so the export queue can cancel and sweep it.
 */
async function renderTimeline(payload, { baseDir, onProgress, onWorkDir } = {}) {
  if (payload?.clips?.some((clip) => clip.kind || clip.timelineStartSeconds != null)) {
    const jobId = payload.jobId || `timed-${randomUUID()}`;
    const folder = String(jobId).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80) || `timed-${randomUUID()}`;
    const space = await scratch.chooseWorkBase({
      key: jobId, folder, payload, preferred: baseDir || os.tmpdir(), outputPath: payload.outputPath,
    });
    if (!space.ok) return { ok: false, error: space.error };
    try {
      onWorkDir?.(path.join(space.baseDir, scratch.RENDER_FOLDER, folder));
      if (space.note) onProgress?.(space.note, 1);
      return await renderTimed({ ...payload, jobId }, {
        baseDir: space.baseDir, onProgress, renderPicture: renderTimeline,
        run, ffmpegPath, detectEncoder, detectWebmEncoder, detectEncoderFor, normalizeVideoCodec, codecMissingMessage,
        pixFmtFor, pictureExtFor, encoderArgs, audioArgs, containerFlags, atempoChain,
        renderOverlays: require('./overlayRender.cjs').renderOverlayFrames,
        effectFilters, maskGraph,
      });
    } finally {
      scratch.release(jobId);
    }
  }
  const bin = await ffmpegPath();
  if (!bin) return { ok: false, error: 'ffmpeg not found on PATH.' };

  const clips = Array.isArray(payload?.clips) ? payload.clips : [];
  if (!clips.length) return { ok: false, error: 'Timeline is empty - nothing to render.' };

  const outputPath = payload.outputPath;
  if (!outputPath) return { ok: false, error: 'No output path given.' };

  const width = Math.round(payload.width || 1920);
  const height = Math.round(payload.height || 1080);
  const fps = payload.fps || 30;
  const format = normalizeExportFormat(payload.format, outputPath);
  const codec = normalizeVideoCodec(payload.videoCodec, format);
  const encoder = payload.encoder || (await detectEncoderFor(bin, codec, onProgress));
  if (!encoder) return { ok: false, error: codecMissingMessage(codec) };
  const vArgs = encoderArgs(encoder, payload.quality, format, payload);
  const aArgs = audioArgs(format, payload);
  const trail = containerFlags(format, { encoder });
  const pix = pixFmtFor(encoder);
  if (onProgress) onProgress(`Encoding with ${encoder}...`, 2);

  const folder = String(payload.jobId || Date.now()).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80) || String(Date.now());
  const workDir = path.join(baseDir || os.tmpdir(), 'cuetwin-render', folder);
  fs.mkdirSync(workDir, { recursive: true });

  const segmentPaths = [];
  const totalWork = clips.reduce(
    (sum, c) => sum + (c.durationSeconds || 0) / Math.max(0.01, c.playbackRate || 1), 0,
  );
  let doneWork = 0;

  for (let i = 0; i < clips.length; i++) {
    const c = clips[i];
    const rate = Math.max(0.01, c.playbackRate || 1);
    const srcDur = Math.max(0.000001, c.durationSeconds || 0);
    const outDur = srcDur / rate;
    const ext = pictureExtFor(format, encoder);
    const target = path.join(workDir, `seg_${String(i).padStart(5, '0')}.${ext}`);

    const wantAudio = c.hasAudio !== false;
    const filters = buildFrameFilters(c, width, height, fps);
    const readDur = Math.min(srcDur, Number.isFinite(c.sourceReadDurationSeconds) && c.sourceReadDurationSeconds > 0
      ? c.sourceReadDurationSeconds : srcDur);
    // Bound the decoded window before padding: FFmpeg input -t alone can
    // include the frame at the next shot's boundary.
    const timing = ['setpts=PTS-STARTPTS'];
    if (c.sourceReadDurationSeconds !== undefined) timing.push(`trim=duration=${readDur}`, 'setpts=PTS-STARTPTS');
    if (Math.abs(rate - 1) > 0.001) timing.push(`setpts=${(1 / rate).toFixed(6)}*PTS`);
    if (c.headHoldFrames > 0) timing.push(`fps=${fps}`, `tpad=start_mode=clone:start_duration=${c.headHoldFrames / fps}`);
    filters.unshift(...timing);
    // Exactly the timeline length in frames. `-t` on the input is inclusive of
    // the frame at its boundary, so every segment used to come out one frame
    // long and a 280-clip export drifted almost five seconds against its
    // sound. Clone the last frame if the source runs short, cap if it runs over.
    const outFrames = Math.max(1, Math.round(outDur * fps));
    filters.push(`tpad=stop_mode=clone:stop_duration=${Math.max(0.5, outDur)}`);
    // Every segment leaves with the same colour tags (see pictureColor.cjs).
    filters.push(pictureColorFilter(sourceMatrix(await media.probe(c.sourcePath, { skipDurationDecode: true }).catch(() => null))));

    const args = [
      '-hide_banner', '-y',
      // Both -ss and -t must precede -i so they bound the SOURCE read. As output
      // options, -t would cap the post-speed-up result instead, and a 4x clip
      // would run four times too long.
      '-ss', String(c.startSeconds || 0),
      // A sub-frame source window still needs one decoded picture to hold.
      '-t', String(Math.max(1 / fps, readDur)),
      '-i', c.sourcePath,
      '-map', '0:v:0',
      '-vf', filters.join(','),
      '-frames:v', String(outFrames),
      ...vArgs,
      '-pix_fmt', pix,
      ...PICTURE_COLOR_ARGS,
    ];

    if (wantAudio) {
      const aFilters = atempoChain(rate);
      const vol = c.volume == null ? 1 : c.volume;
      if (Math.abs(vol - 1) > 0.001) aFilters.push(`volume=${vol.toFixed(3)}`);
      args.push('-map', '0:a:0?');
      if (aFilters.length) args.push('-af', aFilters.join(','));
      args.push(...aArgs);
    } else {
      args.push('-an');
    }
    args.push(...trail, target);

    const emit = (clipSeconds) => {
      const t = doneWork + Math.min(outDur, Math.max(0, clipSeconds));
      if (onProgress) {
        onProgress(
          `Rendering ${formatExportClock(t)} / ${formatExportClock(totalWork)}`,
          clipExportPercent(doneWork, outDur, totalWork, clipSeconds),
        );
      }
    };
    emit(0);

    const softwareFallback = softwareEncoderFor(encoder);
    if (isCancelled(payload.jobId)) return { ok: false, error: 'Export cancelled.' };
    let res = await run(bin, args, { onProgressTime: emit, tag: payload.jobId });
    // A cancelled export killed this ffmpeg, which looks exactly like a
    // hardware encoder failing - without this check the clip was immediately
    // re-encoded in software and the "cancelled" export ran on for minutes.
    if (isCancelled(payload.jobId)) return { ok: false, error: 'Export cancelled.' };
    if ((res.code !== 0 || !fs.existsSync(target)) && encoder !== softwareFallback && format !== 'webm') {
      if (onProgress) onProgress('Hardware encoder failed - retrying this clip in software...', clipExportPercent(doneWork, outDur, totalWork, 0));
      res = await run(bin, replaceVideoEncoder(args, encoderArgs(softwareFallback, payload.quality, format, payload)), {
        onProgressTime: emit, tag: payload.jobId,
      });
      if (isCancelled(payload.jobId)) return { ok: false, error: 'Export cancelled.' };
    }
    if (res.code !== 0 || !fs.existsSync(target)) {
      return { ok: false, error: scratch.diskFullMessage(res.stderr, target, `Rendering clip ${i + 1}`)
        || `Clip ${i + 1} failed: ${res.stderr.trim().slice(-500)}` };
    }
    segmentPaths.push(target);
    doneWork += outDur;
  }

  // A silent source yields segments with no audio stream; concat demuxer needs
  // every input to have the same streams, so fall back to re-encoding if the
  // stream layout is inconsistent.
  const listPath = path.join(workDir, 'concat.txt');
  fs.writeFileSync(
    listPath,
    segmentPaths.map((p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n') + '\n',
    'utf8',
  );

  if (onProgress) onProgress(`Joining ${formatExportClock(totalWork)}...`, 92);
  if (isCancelled(payload.jobId)) return { ok: false, error: 'Export cancelled.' };
  let res = await run(bin, [
    '-hide_banner', '-y', '-f', 'concat', '-safe', '0', '-i', listPath,
    '-c', 'copy', ...trail, outputPath,
  ], {
    tag: payload.jobId,
    onProgressTime: (seconds) => {
      if (onProgress) onProgress('Joining clips...', Math.min(98, 92 + Math.min(6, (seconds / Math.max(0.01, totalWork)) * 6)));
    },
  });

  if (isCancelled(payload.jobId)) return { ok: false, error: 'Export cancelled.' };
  if (res.code !== 0) {
    if (onProgress) onProgress('Joining clips (re-encoding pass)...', 93);
    res = await run(bin, [
      '-hide_banner', '-y', '-f', 'concat', '-safe', '0', '-i', listPath,
      ...vArgs, '-pix_fmt', pix, ...aArgs,
      ...trail, outputPath,
    ], {
      tag: payload.jobId,
      onProgressTime: (seconds) => {
        if (onProgress) onProgress('Joining clips (re-encoding pass)...', Math.min(98, 93 + Math.min(5, (seconds / Math.max(0.01, totalWork)) * 5)));
      },
    });
    if (isCancelled(payload.jobId)) return { ok: false, error: 'Export cancelled.' };
  }

  if (res.code !== 0 || !fs.existsSync(outputPath)) {
    return { ok: false, error: scratch.diskFullMessage(res.stderr, outputPath, 'Joining the picture')
      || `Join failed: ${res.stderr.trim().slice(-500)}`, workDir };
  }

  if (!payload.keepIntermediates) {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* leave it */ }
  }

  const size = fs.existsSync(outputPath) ? fs.statSync(outputPath).size : 0;
  if (onProgress) onProgress('Done.', 100);
  return {
    ok: true,
    outputPath,
    encoder,
    clipCount: clips.length,
    sizeBytes: size,
    durationSeconds: Number(totalWork.toFixed(2)),
  };
}

function codecMissingMessage(codec) {
  if (codec === 'vp9') return 'This ffmpeg build cannot encode WebM (needs libvpx / VP9). Use MP4 or MOV.';
  if (codec === 'hevc') return 'This ffmpeg build has no working H.265/HEVC encoder. Use H.264.';
  if (codec === 'prores') return 'This ffmpeg build cannot encode ProRes. Use H.264 or H.265.';
  return 'No working H.264 encoder was found.';
}

module.exports = {
  renderTimeline, run, ffmpegPath, warmExportEncoder, exportCapabilities, encoderArgs, audioArgs, containerFlags,
  atempoChain, pictureExtFor,
  normalizeVideoCodec, normalizeAudioCodec, pixFmtFor, buildFrameFilters, effectFilters, maskGraph,
};
