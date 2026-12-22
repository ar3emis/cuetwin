const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');
const { execFileSync } = require('child_process');
const { formatExportClock, normalizeExportFormat } = require('./renderProgress.cjs');
const { isCancelled } = require('./exportCancel.cjs');
const { filterScriptArgv } = require('./ffmpegCompat.cjs');
const { envelopeFilter } = require('./clipGain.cjs');
const { PICTURE_COLOR_ARGS, pictureColorFilter } = require('./pictureColor.cjs');
const { planTransitions, heldPicture, renderTransitionWindows, audioTransitionClips, transitionAudioFilters } = require('./renderTransitions.cjs');
const { keysToExport, transformPlan, channelExpression, planStyled, styleFilters, STYLE_PROPS } = require('./transformKeys.cjs');
const scratch = require('./renderScratch.cjs');

/** Rotation / opacity / crop static fields, carried alongside scale and position. */
function styleFields(c) {
  const out = {};
  for (const p of STYLE_PROPS) if (typeof c[p] === 'number' && Number.isFinite(c[p])) out[p] = c[p];
  return out;
}

/**
 * One clip's gain, with any ducking another clip asked for.
 *
 * The renderer works the spans out from the timeline and sends them in
 * seconds; here they only have to be shifted into the clip's own clock, which
 * at this point in the chain (after atempo) runs 1:1 with the timeline.
 * Without ducking this is the plain constant it always was.
 */
function volumeFilter(clip, fps) {
  const base = clip.volume ?? 1;
  const spans = (Array.isArray(clip.duckSpans) ? clip.duckSpans : [])
    .filter((s) => s && s.gain < 1 && s.endSeconds > s.startSeconds)
    // A long timeline can have hundreds; the deepest few are what is heard.
    .sort((a, b) => a.gain - b.gain)
    .slice(0, 32)
    .sort((a, b) => a.startSeconds - b.startSeconds);
  if (!spans.length) return `volume=${base}`;
  const origin = clip.start / fps;
  const terms = spans.map((s) => {
    const from = Math.max(0, s.startSeconds - origin).toFixed(3);
    const to = Math.max(0, s.endSeconds - origin).toFixed(3);
    return `*if(between(t,${from},${to}),${s.gain.toFixed(4)},1)`;
  }).join('');
  return `volume=volume='${base}${terms}':eval=frame`;
}

/** Fades and volume keys; an edge a transition owns keeps the transition's curve. */
function clipEnvelopeFilters(clip) {
  const envelopes = Array.isArray(clip.transitionEnvelopes) ? clip.transitionEnvelopes : [];
  const f = envelopeFilter(clip, {
    offsetSeconds: Number(clip.envelopeOffsetSeconds) || 0,
    skipIn: envelopes.some((e) => e.direction === 'in'),
    skipOut: envelopes.some((e) => e.direction === 'out'),
  });
  return f ? [f] : [];
}

/**
 * Timeline frames -> export frames when the export runs at a different rate
 * than the timeline (e.g. a 30 fps timeline exported "Same as video" at 60).
 * Start and end are converted from the integer timeline frames with the same
 * expression, so clips that touched on the timeline still touch - converting
 * seconds independently could leave a one-frame black gap at a cut.
 */
function exportFrameMapper(payload, fps) {
  const tfps = Number(payload.timelineFps);
  if (!(tfps > 0) || Math.abs(tfps - fps) < 1e-9) return null;
  return (frame) => Math.round((frame * fps) / tfps);
}

/** Text/card overlays are drawn per export frame, so their frame fields follow the export rate. */
function scaleOverlayClip(clip, toExport) {
  const start = Number(clip.startFrame) || 0;
  const s = toExport(start);
  const e = Math.max(s + 1, toExport(start + (Number(clip.durationFrames) || 0)));
  const next = { ...clip, startFrame: s, durationFrames: e - s };
  if (typeof clip.trimBefore === 'number') next.trimBefore = Math.max(0, toExport(clip.trimBefore));
  if (typeof clip.animationFrames === 'number') next.animationFrames = Math.max(1, toExport(clip.animationFrames));
  if (Array.isArray(clip.keyframes)) next.keyframes = clip.keyframes.map((k) => ({ ...k, at: Math.max(0, toExport(k.at)) }));
  return next;
}

/** Render picture in timeline order, then mix sound at its own sample offsets. */
async function renderTimed(payload, helpers) {
  const {
    run, ffmpegPath, detectEncoder, detectWebmEncoder, encoderArgs, audioArgs, containerFlags,
    atempoChain, renderPicture, onProgress, baseDir, renderOverlays, resumeCompositedPicturePath,
    effectFilters = () => [], maskGraph = () => [],
    normalizeVideoCodec = (codec, fmt) => (fmt === 'webm' ? 'vp9' : 'h264'),
    detectEncoderFor = (b, codec, progress) => (codec === 'vp9' ? detectWebmEncoder(b) : detectEncoder(b, progress)),
    codecMissingMessage = () => 'This ffmpeg build cannot encode WebM (needs libvpx / VP9). Use MP4 or MOV.',
    pixFmtFor = () => 'yuv420p',
    pictureExtFor = (fmt) => (fmt === 'webm' ? 'webm' : 'mp4'),
  } = helpers;
  const bin = await ffmpegPath();
  if (!bin) return { ok: false, error: 'ffmpeg not found on PATH.' };
  if (!payload.outputPath) return { ok: false, error: 'No output path given.' };
  const fps = payload.fps || 30;
  const width = Math.round(payload.width || 1920);
  const height = Math.round(payload.height || 1080);
  const format = normalizeExportFormat(payload.format, payload.outputPath);
  const toExport = exportFrameMapper(payload, fps);
  // Transform keys are clip-local timeline frames; the renderer counts export frames.
  const keyRatio = toExport ? fps / Number(payload.timelineFps) : 1;
  const clips = (payload.clips || []).map((c) => {
    const rate = Math.max(0.01, c.playbackRate || 1);
    let start = Math.round((c.timelineStartSeconds || 0) * fps);
    let frames = Math.round(c.durationSeconds / rate * fps);
    if (toExport && Number.isInteger(c.timelineStartFrame) && Number.isInteger(c.timelineFrames)) {
      start = toExport(c.timelineStartFrame);
      frames = toExport(c.timelineStartFrame + c.timelineFrames) - start;
    }
    // bodySeconds: the clip's own timeline length, which its fades are measured against.
    return { ...c, rate, start, frames, bodySeconds: frames / fps, layer: c.layer ?? -(c.trackRow ?? 0), keyframes: keysToExport(c.keyframes, keyRatio) };
  });
  if (toExport) {
    // Transition lengths are timeline frames; keep them even (half per side).
    payload = {
      ...payload,
      transitions: Array.isArray(payload.transitions)
        ? payload.transitions.map((t) => ({ ...t, durationFrames: Math.max(2, Math.round(toExport(Number(t.durationFrames) || 0) / 2) * 2),
          ...(Number.isFinite(t.fromHandleFrames) ? { fromHandleFrames: Math.floor(t.fromHandleFrames * keyRatio) } : {}),
          ...(Number.isFinite(t.toHandleFrames) ? { toHandleFrames: Math.floor(t.toHandleFrames * keyRatio) } : {}),
        }))
        : payload.transitions,
      overlays: Array.isArray(payload.overlays) ? payload.overlays.map((o) => scaleOverlayClip(o, toExport)) : payload.overlays,
    };
  }
  if (clips.some((c) => c.start < 0 || !Number.isFinite(c.frames) || c.frames < 1)) {
    return { ok: false, error: 'A clip has an invalid timeline position or duration.' };
  }
  // Footage that carries its own transparency (a WebM with an alpha channel,
  // e.g. a designed title rendered in another tool) stacked over other
  // footage is laid over the picture like masked footage, so what is
  // underneath shows through. FFmpeg's built-in VP8/VP9 decoders drop the
  // alpha plane, so such a file is read with libvpx (see alphaDecoder).
  const probeBin = path.join(path.dirname(bin), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
  let libvpxDecoders = null;
  const alphaCache = new Map();
  const alphaDecoder = (src) => {
    if (!src || !/\.(webm|mkv)$/i.test(String(src))) return null;
    if (alphaCache.has(src)) return alphaCache.get(src);
    let dec = null;
    try {
      const info = JSON.parse(execFileSync(probeBin, ['-v', 'error', '-select_streams', 'v:0',
        '-show_entries', 'stream=codec_name:stream_tags=alpha_mode', '-of', 'json', src],
      { encoding: 'utf8', windowsHide: true }));
      const st = (info.streams || [])[0] || {};
      const tags = st.tags || {};
      const alpha = String(tags.alpha_mode ?? tags.ALPHA_MODE ?? '') === '1';
      if (alpha && (st.codec_name === 'vp9' || st.codec_name === 'vp8')) {
        if (libvpxDecoders === null) {
          try {
            libvpxDecoders = execFileSync(bin, ['-hide_banner', '-decoders'], { encoding: 'utf8', windowsHide: true });
          } catch { libvpxDecoders = ''; }
        }
        const name = st.codec_name === 'vp9' ? 'libvpx-vp9' : 'libvpx';
        if (new RegExp(`\\s${name}\\s`).test(libvpxDecoders)) dec = name;
      }
    } catch { dec = null; }
    alphaCache.set(src, dec);
    return dec;
  };
  for (const c of clips) {
    if (c.kind !== 'video' || c.overlayPicture || c.freeze || !alphaDecoder(c.sourcePath)) continue;
    const row = c.trackRow ?? 0;
    const over = clips.some((o) => o !== c && o.kind !== 'audio' && (o.trackRow ?? 0) > row
      && o.start < c.start + c.frames && c.start < o.start + o.frames);
    if (over) c.overlayPicture = true;
  }
  // Clips the renderer marked as composited ride OVER the finished picture
  // with their mask as transparency, so what is underneath still shows through
  // the mask. They are not part of the picture run, but their sound is mixed
  // from `clips` exactly as before.
  const videoOverlays = clips.filter((c) => c.kind !== 'audio' && c.overlayPicture)
    .sort((a, b) => (b.trackRow || 0) - (a.trackRow || 0) || a.start - b.start);
  const ordered = clips.filter((c) => c.kind !== 'audio' && !c.overlayPicture)
    .sort((a, b) => a.start - b.start || (a.layer || 0) - (b.layer || 0));
  if (!ordered.length) return { ok: false, error: `${format.toUpperCase()} export needs at least one video clip.` };
  // Measure the programme before resolving, so trimming an overlap can never
  // shorten the export.
  const totalFrames = Math.max(
    ...clips.map((c) => c.start + c.frames),
    ...(payload.overlays || []).map((c) => (Number(c.startFrame) || 0) + (Number(c.durationFrames) || 0)),
    ...(payload.imageOverlays || []).map((c) => Math.round(((Number(c.startSeconds) || 0) + (Number(c.durationSeconds) || 0)) * fps)),
  );
  let transitions;
  try {
    transitions = planTransitions(payload.transitions, clips, fps);
    // Older projects and automation callers may omit source duration. Probe
    // their outgoing handles instead of silently padding missing footage.
    const durations = new Map();
    for (const { a } of transitions) {
      if (heldPicture(a) || (Number.isFinite(a.sourceDurationSeconds) && a.sourceDurationSeconds > 0)) continue;
      if (!durations.has(a.sourcePath)) {
        const info = await require('./media.cjs').probe(a.sourcePath);
        if (!info.ok || !(info.durationSeconds > 0)) throw new Error('Could not verify the outgoing transition source duration. Re-import this clip before exporting.');
        durations.set(a.sourcePath, info.durationSeconds);
      }
      a.sourceDurationSeconds = durations.get(a.sourcePath);
    }
    transitions = planTransitions(payload.transitions, clips, fps);
  }
  catch (error) { return { ok: false, error: error.message }; }

  // Overlapping picture used to abort the whole render, so one clip nudged a
  // few frames onto its neighbour cost a ten-minute export. Resolve it the way
  // the preview already reads - the clip that starts later sits on top - by
  // trimming the earlier clip's tail back to where the next one begins.
  // Trimming the tail rather than pushing clips right leaves every later clip
  // on its own timeline position, so the separately mixed sound stays in sync.
  const videos = [];
  let trimmedFrames = 0;
  let coveredClips = 0;
  for (const c of ordered) {
    const prev = videos[videos.length - 1];
    if (!prev) {
      videos.push(c);
      continue;
    }
    const prevEnd = prev.start + prev.frames;
    if (c.start >= prevEnd) {
      videos.push(c);
      continue;
    }
    if (c.start + c.frames <= prevEnd && (prev.layer || 0) >= (c.layer || 0)) {
      coveredClips += 1;          // nothing of it would ever be visible
      continue;
    }
    const keep = c.start - prev.start;
    trimmedFrames += Math.min(prevEnd - c.start, prev.frames);
    if (keep < 1) {
      videos[videos.length - 1] = c;   // the earlier clip is covered outright
    } else {
      prev.frames = keep;
      videos.push(c);
    }
  }
  if (trimmedFrames || coveredClips) {
    const notes = [];
    if (trimmedFrames) notes.push(`trimmed ${(trimmedFrames / fps).toFixed(2)}s where picture was stacked`);
    if (coveredClips) notes.push(`skipped ${coveredClips} hidden clip${coveredClips === 1 ? '' : 's'}`);
    onProgress?.(`Resolved overlapping clips: ${notes.join(', ')}.`, 2);
  }
  const seconds = totalFrames / fps;
  const samples = Math.round(seconds * 48000);
  const codec = normalizeVideoCodec(payload.videoCodec, format);
  const encoder = payload.encoder || await detectEncoderFor(bin, codec, onProgress);
  if (!encoder) return { ok: false, error: codecMissingMessage(codec) };
  onProgress?.(`Encoding with ${encoder}...`, 2);
  const vArgs = encoderArgs(encoder, payload.quality, format, payload);
  const aArgs = (typeof audioArgs === 'function' ? audioArgs(format, payload) : ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2']);
  const trail = (typeof containerFlags === 'function' ? containerFlags(format, { encoder }) : ['-movflags', '+faststart']);
  const pix = pixFmtFor(encoder);
  const picExt = pictureExtFor(format, encoder);
  const renderRoot = path.resolve(baseDir || os.tmpdir(), 'cuetwin-render');
  const folder = String(payload.jobId || `timed-${randomUUID()}`).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80)
    || `timed-${randomUUID()}`;
  const workDir = path.join(renderRoot, folder);
  fs.mkdirSync(workDir, { recursive: true });
  async function checked(args, label, timeProgress) {
    // A render is a run of separate ffmpeg passes. Checking here means a
    // cancelled export stops at the end of the current pass instead of
    // starting the next one behind the user's back.
    if (isCancelled(payload.jobId)) throw new Error('Export cancelled.');
    // Filter-graph scripts: "-/filter_complex file" on ffmpeg 7+, legacy flag on older builds.
    const argv = await filterScriptArgv(bin, args, run);
    const res = await run(bin, ['-hide_banner', '-y', ...argv], { onProgressTime: timeProgress, tag: payload.jobId });
    if (isCancelled(payload.jobId)) throw new Error('Export cancelled.');
    if (res.code !== 0) {
      // The last argument is the file this pass writes.
      throw new Error(scratch.diskFullMessage(res.stderr, args[args.length - 1], label)
        || `${label}: ${res.stderr.trim().slice(-700)}`);
    }
  }
  // Each pass writes a whole new copy of the picture. Drop the one it replaced
  // straight away, so a long 4K export holds two copies at most, not five.
  function discard(previous, next) {
    if (payload.keepIntermediates) return;
    if (!previous || previous === next || previous === resumeCompositedPicturePath) return;
    if (path.dirname(path.resolve(previous)) !== path.resolve(workDir)) return;
    try { fs.rmSync(previous, { force: true }); } catch { /* swept with the folder */ }
  }
  try {
    let picturePath = resumeCompositedPicturePath;
    let finishTitles;
    if (picturePath) {
      if (!fs.existsSync(picturePath)) throw new Error('The resumed export picture is missing.');
    } else {
    const picture = [];
    let cursor = 0;
    async function addGap(frames) {
      if (frames < 1) return;
      const target = path.join(workDir, `gap-${cursor}.${picExt}`);
      const gapDur = frames / fps;
      const origin = cursor / fps;
      await checked(['-f', 'lavfi', '-i', `color=c=black:s=${width}x${height}:r=${fps}`, '-vf', pictureColorFilter(),
        '-frames:v', String(frames), '-an', ...vArgs, '-pix_fmt', pix, ...PICTURE_COLOR_ARGS, target], 'Picture gap',
      (t) => {
        const at = origin + Math.min(gapDur, t);
        onProgress?.(`Rendering ${formatExportClock(at)} / ${formatExportClock(seconds)}`, 2 + (at / Math.max(0.01, seconds)) * 8);
      });
      picture.push({ sourcePath: target, startSeconds: 0, durationSeconds: frames / fps, hasAudio: false });
      cursor += frames;
    }
    for (let vi = 0; vi < videos.length; vi++) {
      const c = videos[vi];
      await addGap(c.start - cursor);
      let sourcePath = c.sourcePath;
      let startSeconds = c.startSeconds || 0;
      const isStill = c.still || /[.](png|jpe?g|webp|bmp|gif|tiff?)$/i.test(String(c.sourcePath || ''));
      if (isStill && !c.freeze) {
        // A still has no timeline of its own; hold it for as long as the clip runs.
        sourcePath = path.join(workDir, `still-${cursor}.${picExt}`);
        // Tagged BT.709 here, so the segment pass does not read it as untagged footage.
        await checked(['-loop', '1', '-i', c.sourcePath, '-r', String(fps), '-vf', pictureColorFilter(),
          '-frames:v', String(c.frames), '-an', ...vArgs, '-pix_fmt', pix, ...PICTURE_COLOR_ARGS, sourcePath], 'Still image');
        startSeconds = 0;
        picture.push({ sourcePath, startSeconds: 0, durationSeconds: c.frames / fps,
          playbackRate: 1, hasAudio: false, still: true, scale: c.scale, posX: c.posX, posY: c.posY, ...styleFields(c), keyframes: c.keyframes,
          effectFilters: c.effectFilters, mask: c.mask });
        cursor += c.frames;
        continue;
      }
      if (c.freeze) {
        sourcePath = path.join(workDir, `freeze-${cursor}.${picExt}`);
        const origin = cursor / fps;
        const hold = c.frames / fps;
        await checked(['-ss', String(startSeconds), '-i', c.sourcePath,
          '-vf', `trim=end_frame=1,setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=${hold},fps=${fps}`,
          '-frames:v', String(c.frames), '-an', ...vArgs, '-pix_fmt', pix, sourcePath], 'Freeze frame',
        (t) => {
          const at = origin + Math.min(hold, t);
          onProgress?.(`Rendering ${formatExportClock(at)} / ${formatExportClock(seconds)}`, 2 + (at / Math.max(0.01, seconds)) * 8);
        });
        startSeconds = 0;
      }
      // Deliberately omit kind and timelineStartSeconds for the picture-only renderer.
      picture.push({ sourcePath, startSeconds, durationSeconds: c.frames / fps * (c.freeze ? 1 : c.rate),
        playbackRate: c.freeze ? 1 : c.rate, hasAudio: false, scale: c.scale, posX: c.posX, posY: c.posY, ...styleFields(c), keyframes: c.keyframes,
        effectFilters: c.effectFilters, mask: c.mask });
      cursor += c.frames;
    }
    await addGap(totalFrames - cursor);
    picturePath = path.join(workDir, `picture.${picExt}`);
    const result = await renderPicture({ ...payload, clips: picture, outputPath: picturePath, encoder, format, keepIntermediates: false },
      { baseDir: workDir, onProgress: (message, percent) => onProgress?.(message, Math.max(3, 3 + (Number(percent) || 0) * 0.72)) });
    if (!result.ok) throw new Error(result.error);
    const joined = picturePath;
    picturePath = await renderTransitionWindows(transitions, picturePath, {
      payload, workDir, fps, format, picExt, encoder, renderPicture, checked, vArgs, pixFmt: pix, totalFrames, visiblePictureClips: videos, onProgress,
    });
    discard(joined, picturePath);

    // Titles and cards: drawn by a hidden window into PNG runs, then laid over
    // the picture in one pass. Nothing here touches the sound.
    finishTitles = async () => {
    const overlays = Array.isArray(payload.overlays) ? payload.overlays.filter((c) => c && c.kind === 'text') : [];
    if (overlays.length && typeof renderOverlays === 'function') {
      onProgress?.('Drawing titles and cards...', 75);
      const drawn = await renderOverlays({
        overlays, width, height, fps, canvasWidth: payload.canvasWidth, totalFrames, workDir,
        onProgress: (message, ratio) => onProgress?.(message, 75 + Math.min(1, Math.max(0, ratio)) * 4),
      });
      if (drawn.ranges.length) {
        const composited = path.join(workDir, `picture-titles.${picExt}`);
        const titleArgs = (fromSeconds = 0) => {
          const args = [...(fromSeconds ? ['-ss', String(fromSeconds)] : []), '-i', picturePath];
          const filters = [];
          let last = '0:v';
          drawn.ranges.forEach((r, i) => {
            if (r.static) {
              args.push('-loop', '1', '-framerate', String(fps), '-t', String(r.count / fps), '-i', r.imagePath);
            } else {
              args.push('-framerate', String(fps), '-start_number', String(r.start), '-i', r.pattern);
            }
            filters.push(`[${i + 1}:v]format=rgba,setpts=PTS-STARTPTS+${(r.start / fps - fromSeconds).toFixed(6)}/TB[o${i}]`);
            filters.push(`[${last}][o${i}]overlay=eof_action=pass:shortest=0:repeatlast=0[v${i}]`);
            last = `v${i}`;
          });
          return [...args, '-filter_complex', filters.join(';'), '-map', `[${last}]`, '-an', ...vArgs, '-pix_fmt', pix];
        };
        let spliced = false;
        const firstTitle = Math.min(...drawn.ranges.map((r) => r.start)) / fps;
        const lastTitleEnd = Math.max(...drawn.ranges.map((r) => r.start + r.count)) / fps;
        // A short opener should not force another encode of a long unchanged
        // programme. Restart the copied tail at a real keyframe after the title.
        if (format === 'mp4' && /^(h264_|libx264)/.test(encoder)
          && lastTitleEnd < seconds - 30 && lastTitleEnd < seconds - firstTitle) {
          try {
            const probe = path.join(path.dirname(bin), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
            const keyframes = execFileSync(probe, ['-v', 'error', '-select_streams', 'v:0', '-skip_frame', 'nokey',
              '-read_intervals', `${Math.max(0, lastTitleEnd - 1).toFixed(3)}%+30`,
              '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'csv=p=0', picturePath],
            { encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 })
              .split(/\r?\n/).map((line) => Number.parseFloat(line)).filter(Number.isFinite);
            const cutAt = keyframes.find((t) => t >= lastTitleEnd + 0.5);
            const cutFrame = Math.round(cutAt * fps);
            if (cutFrame > lastTitleEnd * fps && cutFrame < totalFrames - fps * 30) {
              const head = path.join(workDir, `picture-title-head.${picExt}`);
              const suffix = path.join(workDir, `picture-title-suffix.${picExt}`);
              const parts = path.join(workDir, 'picture-title-parts.txt');
              onProgress?.('Encoding the title section...', 79);
              await checked([...titleArgs(), '-frames:v', String(cutFrame), head], 'Title overlay',
                (t) => onProgress?.(`Laying titles over the first ${formatExportClock(cutAt)}`,
                  Math.min(85, 79 + (t / Math.max(0.01, cutAt)) * 6)));
              await checked(['-ss', String(cutAt), '-i', picturePath, '-map', '0:v:0',
                '-an', '-c:v', 'copy', suffix], 'Title suffix');
              const quote = (p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`;
              fs.writeFileSync(parts, `${quote(head)}\n${quote(suffix)}\n`);
              onProgress?.('Joining the title section...', 85);
              await checked(['-f', 'concat', '-safe', '0', '-i', parts, '-map', '0:v:0',
                '-an', '-c:v', 'copy', composited], 'Title join');
              const frames = Number.parseInt(execFileSync(probe, ['-v', 'error', '-select_streams', 'v:0',
                '-count_packets', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', composited],
              { encoding: 'utf8', timeout: 30000 }).trim(), 10);
              if (frames !== totalFrames) throw new Error(`Title join produced ${frames} of ${totalFrames} frames`);
              spliced = true;
              discard(head, composited);
              discard(suffix, composited);
            }
          } catch (error) {
            if (isCancelled(payload.jobId)) throw error;
            // A full disk will not get better by encoding the whole picture.
            if (scratch.isDiskFull(error.message) || /ran out of disk space/.test(error.message)) throw error;
            onProgress?.('Title shortcut unavailable; encoding the full picture...', 79);
          }
        }
        // A late end card must not re-encode the whole programme. Copy the
        // unchanged prefix, encode only from the preceding keyframe, then join.
        if (!spliced && format === 'mp4' && /^(h264_|libx264)/.test(encoder) && firstTitle > 60) {
          try {
            const probe = path.join(path.dirname(bin), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
            const keyframes = execFileSync(probe, ['-v', 'error', '-select_streams', 'v:0', '-skip_frame', 'nokey',
              '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'csv=p=0', picturePath],
            { encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 })
              .split(/\r?\n/).map((line) => Number.parseFloat(line)).filter(Number.isFinite);
            const cutAt = keyframes.filter((t) => t <= firstTitle - 0.5).at(-1);
            const cutFrame = Math.round(cutAt * fps);
            if (cutFrame > fps * 30 && cutFrame < totalFrames) {
              const prefix = path.join(workDir, `picture-title-prefix.${picExt}`);
              const tail = path.join(workDir, `picture-title-tail.${picExt}`);
              const parts = path.join(workDir, 'picture-title-parts.txt');
              onProgress?.('Copying the unchanged picture before the titles...', 79);
              await checked(['-i', picturePath, '-map', '0:v:0', '-frames:v', String(cutFrame),
                '-an', '-c:v', 'copy', prefix], 'Title prefix');
              await checked([...titleArgs(cutAt), '-frames:v', String(totalFrames - cutFrame), tail], 'Title overlay',
                (t) => onProgress?.(`Laying titles over the final ${formatExportClock(seconds - cutAt)}`,
                  Math.min(85, 79 + (t / Math.max(0.01, seconds - cutAt)) * 6)));
              const quote = (p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`;
              fs.writeFileSync(parts, `${quote(prefix)}\n${quote(tail)}\n`);
              onProgress?.('Joining the title section...', 85);
              await checked(['-f', 'concat', '-safe', '0', '-i', parts, '-map', '0:v:0',
                '-an', '-c:v', 'copy', composited], 'Title join');
              const frames = Number.parseInt(execFileSync(probe, ['-v', 'error', '-select_streams', 'v:0',
                '-count_packets', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', composited],
              { encoding: 'utf8', timeout: 30000 }).trim(), 10);
              if (frames !== totalFrames) throw new Error(`Title join produced ${frames} of ${totalFrames} frames`);
              spliced = true;
              discard(prefix, composited);
              discard(tail, composited);
            }
          } catch (error) {
            if (isCancelled(payload.jobId)) throw error;
            if (scratch.isDiskFull(error.message) || /ran out of disk space/.test(error.message)) throw error;
            onProgress?.('Title shortcut unavailable; encoding the full picture...', 79);
          }
        }
        if (!spliced) {
          await checked([...titleArgs(), composited], 'Title overlay',
            (t) => onProgress?.(`Laying titles over the picture ${formatExportClock(t)} / ${formatExportClock(seconds)}`,
              Math.min(85, 79 + (t / Math.max(0.01, seconds)) * 6)));
        }
        discard(picturePath, composited);
        picturePath = composited;
      }
      // The PNG runs are only read by the title pass (about 1 GB per minute of 4K titles).
      if (!payload.keepIntermediates) {
        try { fs.rmSync(path.join(workDir, 'overlays'), { recursive: true, force: true }); } catch { /* swept with the folder */ }
      }
    }
    };
    }

    // Stills stacked on footage - a logo or watermark, usually a PNG with
    // transparency. They are laid over the finished picture instead of joining
    // the picture run: in the run a still REPLACES the footage underneath for
    // its whole length, and `-pix_fmt yuv420p` flattens its alpha to black, so
    // a corner watermark used to black out seconds of programme.
    const stills = (Array.isArray(payload.imageOverlays) ? payload.imageOverlays : [])
      .filter((c) => c && c.sourcePath && (c.durationSeconds || 0) > 0);
    // Masked footage joins the stills here: both are laid over the finished
    // picture so that what is underneath still shows through their alpha.
    const layers = [
      ...stills.map((c) => ({
        sourcePath: c.sourcePath,
        loop: true,
        still: true,
        sourceInSeconds: 0,
        rate: 1,
        timelineStart: Math.max(0, c.startSeconds || 0),
        timelineLength: c.durationSeconds,
        scale: c.scale, posX: c.posX, posY: c.posY, ...styleFields(c), keyframes: keysToExport(c.keyframes, keyRatio),
        effectFilters: c.effectFilters, mask: c.mask,
      })),
      ...videoOverlays.map((c) => ({
        sourcePath: c.sourcePath,
        loop: false,
        sourceInSeconds: Math.max(0, c.startSeconds || 0),
        rate: c.rate,
        timelineStart: c.start / fps,
        timelineLength: c.frames / fps,
        scale: c.scale, posX: c.posX, posY: c.posY, ...styleFields(c), keyframes: c.keyframes,
        effectFilters: c.effectFilters, mask: c.mask,
      })),
    ];
    if (layers.length) {
      const what = videoOverlays.length
        ? (stills.length ? 'stills and masked clips' : 'masked clips')
        : 'stills';
      onProgress?.(`Laying ${what} over the picture...`, 79);
      const composited = path.join(workDir, `picture-stills.${picExt}`);
      const args = ['-i', picturePath];
      const filters = [];
      let last = '0:v';
      layers.forEach((c, i) => {
        // Match the preview: fit inside the canvas, scale about the centre,
        // then shift by a fraction of the canvas (same model as posX/posY).
        // Keyed channels follow their keys (see transformKeys.cjs).
        const { plan, animated: keyed } = transformPlan(c);
        const styled = planStyled(plan);
        // Rotation, opacity and crop take the per-frame branch too.
        const animated = keyed || styled;
        const scale = plan.scale.value > 0 ? plan.scale.value : 1;
        const posX = animated ? 0 : plan.posX.value;
        const posY = animated ? 0 : plan.posY.value;
        const start = c.timelineStart;
        const end = start + c.timelineLength;
        if (c.loop) {
          args.push('-loop', '1', '-t', String(c.timelineLength), '-i', c.sourcePath);
        } else {
          // Source seconds consumed, before speed - the same arithmetic the
          // picture run uses for a trimmed clip.
          const dec = alphaDecoder(c.sourcePath);
          args.push('-ss', String(c.sourceInSeconds), '-t', String(c.timelineLength * c.rate), ...(dec ? ['-c:v', dec] : []), '-i', c.sourcePath);
        }
        // The fit keeps the aspect; the pixels are
        // then placed by expression so the offset is exact at any aspect.
        // Same order as a picture clip: fit, effects, mask - on the layer
        // itself, so it keeps its transparency around whatever was applied.
        // A moving layer gets its look at the un-zoomed size, then is scaled
        // per frame, so blur and mask sizes do not pump with the zoom.
        const pictureWidth = animated ? width : Math.max(2, Math.round(width * scale));
        const pictureHeight = animated ? height : Math.max(2, Math.round(height * scale));
        const look = [...effectFilters(c.effectFilters, pictureWidth), ...maskGraph(c.mask, pictureWidth, { alpha: true })]
          .map((f) => f.replace(/\[mk/g, `[mk${i}_`));
        const speed = Math.abs(c.rate - 1) < 1e-6 ? '' : `/${c.rate.toFixed(6)}`;
        // Clip-local export frame of the frame being drawn: timeline seconds
        // (after the setpts shift) times the rate, less the clip's first frame.
        const local = `t*${fps}-${(start * fps).toFixed(6)}`;
        const s = animated ? channelExpression(plan.scale, local) : '';
        // Stills fit inside the box; footage fills it and crops its edges,
        // as the preview's object-fit does (render.cjs fitFilters).
        const fit = c.still
          ? `scale=${pictureWidth}:${pictureHeight}:force_original_aspect_ratio=decrease,`
          : `scale=${pictureWidth}:${pictureHeight}:force_original_aspect_ratio=increase,crop=${pictureWidth}:${pictureHeight},`;
        filters.push(
          `[${i + 1}:v]format=rgba,` +
          fit +
          (look.length ? `${look.join(',')},format=rgba,` : '') +
          (c.loop && !animated ? '' : `fps=${fps},`) +
          `setpts=(PTS-STARTPTS)${speed}+${start.toFixed(6)}/TB` +
          (styled ? `,${styleFilters(plan, (v) => `${v}*${fps}-${(start * fps).toFixed(6)}`, width, height, { still: !!c.still }).join(',')}` : '') +
          (animated ? `,scale=w='max(2,trunc(iw*(${s})/2+0.5)*2)':h='max(2,trunc(ih*(${s})/2+0.5)*2)':eval=frame` : '') +
          `[s${i}]`,
        );
        const x = animated ? `'(W-w)/2+(${channelExpression(plan.posX, local, width)})'` : `(W-w)/2+${(posX * width).toFixed(3)}`;
        const y = animated ? `'(H-h)/2+(${channelExpression(plan.posY, local, height)})'` : `(H-h)/2+${(posY * height).toFixed(3)}`;
        filters.push(
          `[${last}][s${i}]overlay=` +
          `x=${x}:y=${y}` +
          (animated ? ':eval=frame' : '') +
          `:enable='between(t,${start.toFixed(6)},${end.toFixed(6)})'` +
          `:eof_action=pass:shortest=0:repeatlast=0[w${i}]`,
        );
        last = `w${i}`;
      });
      await checked([...args, '-filter_complex', filters.join(';'), '-map', `[${last}]`, '-an',
        ...vArgs, '-pix_fmt', pix, composited], 'Layer overlay',
      (t) => onProgress?.(`Laying ${what} over the picture ${formatExportClock(t)} / ${formatExportClock(seconds)}`,
        Math.min(90, 85 + (t / Math.max(0.01, seconds)) * 5)));
      discard(picturePath, composited);
      picturePath = composited;
    }

    // Titles stay above stills and masked footage, as they do in the preview.
    if (finishTitles) await finishTitles();

    const sounds = audioTransitionClips(clips, transitions, fps).filter((c) => c.hasAudio !== false && !c.freeze && (c.volume ?? 1) > 0);
    const buses = [];
    // Bound Windows argument length and the number of simultaneous input decoders.
    for (let offset = 0; offset < sounds.length; offset += 48) {
      const group = sounds.slice(offset, offset + 48);
      const args = [], filters = [];
      group.forEach((c, i) => {
        args.push('-ss', String(c.startSeconds || 0), '-t', String(c.durationSeconds), '-i', c.sourcePath);
        const chain = ['asetpts=PTS-STARTPTS', 'aresample=48000', ...atempoChain(c.rate),
          volumeFilter(c, fps), ...transitionAudioFilters(c), ...clipEnvelopeFilters(c), 'apad', `atrim=end_sample=${Math.round(c.frames / fps * 48000)}`,
          `adelay=${Math.round(c.start / fps * 48000)}S:all=1`];
        filters.push(`[${i}:a]${chain.join(',')}[a${i}]`);
      });
      filters.push(group.map((_, i) => `[a${i}]`).join('') +
        `amix=inputs=${group.length}:normalize=0:dropout_transition=0,apad,atrim=end_sample=${samples}[mix]`);
      const script = path.join(workDir, `mix-${offset}.txt`);
      const bus = path.join(workDir, `mix-${offset}.wav`);
      fs.writeFileSync(script, filters.join(';\n'));
      onProgress?.(`Mixing audio ${formatExportClock(0)} / ${formatExportClock(seconds)}`, 90);
      await checked([...args, '-filter_complex_script', script, '-map', '[mix]',
        '-c:a', 'pcm_f32le', '-ar', '48000', '-ac', '2', bus], 'Audio mix',
      (t) => {
        onProgress?.(`Mixing audio ${formatExportClock(t)} / ${formatExportClock(seconds)}`, Math.min(96, 90 + (t / Math.max(0.01, seconds)) * 6));
      });
      buses.push(bus);
    }
    const mux = ['-i', picturePath];
    for (const bus of buses) mux.push('-i', bus);
    mux.push('-map', '0:v:0', '-c:v', 'copy');
    if (buses.length) {
      mux.push('-filter_complex', buses.map((_, i) => `[${i + 1}:a]`).join('') +
        `amix=inputs=${buses.length}:normalize=0:dropout_transition=0,atrim=end_sample=${samples}[audio]`,
      '-map', '[audio]', ...aArgs);
    } else mux.push('-an');
    // The heavy work is over; what this job still writes is the export itself.
    scratch.release(payload.jobId);
    // The finished size is known now. If the output drive filled up while this
    // rendered (other exports, recordings), save the video on a drive with room
    // rather than throwing away the whole render at the last step.
    let target = payload.outputPath;
    let note = '';
    const muxBytes = fs.statSync(picturePath).size + Math.ceil(seconds * scratch.audioBitsPerSecond(payload) / 8);
    const outputKey = `${payload.jobId || workDir}:output`;
    const moveAside = async (free) => {
      const alt = await scratch.fallbackOutputPath(payload.outputPath, muxBytes, { key: outputKey, workDir });
      const drive = scratch.driveLabel(payload.outputPath);
      if (!alt) {
        throw new Error(`${drive} is full: the finished video needs about ${scratch.gb(muxBytes)} and the drive has ${scratch.gb(free)} free, and no other drive has room. Free some space and export again.`);
      }
      note = `${drive} only had ${scratch.gb(free)} free, so the video was saved to ${alt}.`;
      onProgress?.(note, 97);
      return alt;
    };
    const room = scratch.hasRoom(target, muxBytes, outputKey);
    if (!room.ok) target = await moveAside(room.free);
    const writeExport = (file) => checked([...mux, ...trail, file], 'Export mux',
      (t) => onProgress?.('Writing synchronized export...', Math.min(99, 97 + (t / Math.max(0.01, seconds)) * 2)));
    onProgress?.('Writing synchronized export...', 97);
    scratch.reserve(outputKey, target, muxBytes);
    try {
      await writeExport(target);
    } catch (error) {
      if (note || !/ran out of disk space/.test(error.message)) throw error;
      try { fs.rmSync(target, { force: true }); } catch { /* ffmpeg may still hold it */ }
      const left = scratch.diskSpace(path.dirname(path.resolve(target)));
      target = await moveAside(left ? left.free : 0);
      scratch.reserve(outputKey, target, muxBytes);
      await writeExport(target);
    } finally {
      scratch.release(outputKey);
    }
    const sizeBytes = fs.statSync(target).size;
    if (!payload.keepIntermediates && path.dirname(path.resolve(workDir)) === renderRoot) {
      fs.rmSync(workDir, { recursive: true, force: true });
      scratch.tidyDriveFolder(workDir);
    }
    onProgress?.('Done.', 100);
    return { ok: true, outputPath: target, note, encoder, clipCount: clips.length, sizeBytes, durationSeconds: seconds };
  } catch (error) {
    return { ok: false, error: error.message, workDir };
  }
}

module.exports = { renderTimed, volumeFilter, exportFrameMapper };
