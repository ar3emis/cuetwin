const fs = require('node:fs');
const path = require('node:path');

const KINDS = new Set(['dissolve', 'fade', 'morph', 'box', 'wipe', 'slide', 'zoom', 'fastzoom']);
const heldPicture = clip => clip.kind !== 'audio' && (clip.still || clip.freeze || /[.](png|jpe?g|webp|bmp|gif|tiff?)$/i.test(String(clip.sourcePath || '')));

/** Validate before encoding: a join must start on real source frames. */
function planTransitions(transitions, clips, fps) {
  if (transitions == null || (Array.isArray(transitions) && !transitions.length)) return [];
  if (!Array.isArray(transitions) || !Number.isFinite(fps) || fps <= 0) throw new Error('Invalid transition export settings.');
  const byId = new Map(clips.filter(c => c.id).map(c => [c.id, c]));
  const plans = [];
  for (const join of transitions) {
    if (!join || typeof join !== 'object') throw new Error('A transition is invalid.');
    const a = byId.get(join.fromClipId), b = byId.get(join.toClipId);
    if (!a || !b) throw new Error('A transition endpoint is missing from this export.');
    const frames = Number(join.durationFrames);
    if (!KINDS.has(join.kind) || !Number.isInteger(frames) || frames < 2 || frames % 2) throw new Error('A transition has an invalid kind or duration.');
    const half = frames / 2, cut = b.start, start = cut - half, end = cut + half;
    const audio = a.kind === 'audio' && b.kind === 'audio';
    if ((a.kind === 'audio') !== (b.kind === 'audio') || (audio && !['dissolve', 'fade'].includes(join.kind))) throw new Error('This transition cannot join these clip types.');
    if (a.start + a.frames !== cut || (a.trackRow !== b.trackRow && !join.compoundBoundary) || a.frames < half || b.frames < half || start < 0) throw new Error('Transition export needs adjacent clips on one track and enough clip length.');
    if (a.overlayPicture || b.overlayPicture) throw new Error('Transitions on layered clips (mask, opacity, rotation or crop over another track) cannot be exported yet.');
    if (audio && !heldPicture(b) && (b.startSeconds || 0) + 1e-6 < half / fps * b.rate) throw new Error('The incoming audio transition clip has insufficient source handles.');
    // The picture renderer clones the last frame when a source ends. Keep that
    // behavior in the borrowed window, provided its first frame still exists.
    if (!heldPicture(a) && Number.isFinite(a.sourceDurationSeconds) && a.sourceDurationSeconds > 0 && (a.startSeconds || 0) + (a.frames - half) / fps * a.rate >= a.sourceDurationSeconds) throw new Error('The outgoing transition starts beyond the end of its source.');
    // Same-track picture overlaps are the timeline bug. Stacked V-rows (different
    // trackRow) are intentional compositing and must not block export.
    if (!audio && clips.some(c => c !== a && c !== b && c.kind !== 'audio' && !c.overlayPicture
      && c.trackRow === a.trackRow && c.trackRow === b.trackRow
      && c.start < end && c.start + c.frames > start)) {
      throw new Error('Overlapping picture clips cross this transition. Move the overlapping clip before exporting.');
    }
    if (plans.some(p => p.audio === audio && p.a.trackRow === a.trackRow && p.start < end && p.end > start)) throw new Error('Overlapping transition windows cannot be exported yet.');
    plans.push({ ...join, a, b, audio, frames, half, cut, start, end });
  }
  return plans.sort((a, b) => a.start - b.start);
}

// xfade's P runs from 1 to 0. Use the preview's smoothstep easing in RGB,
// where black is zero on every plane (YUV chroma is not zero at black).
function transitionExpression(kind) {
  const p = '(1-P)', e = `(${p}*${p}*(3-2*${p}))`;
  const sample = (which, x, y) => `if(eq(PLANE,0),${which}0(${x},${y}),if(eq(PLANE,1),${which}1(${x},${y}),${which}2(${x},${y})))`;
  if (kind === 'fade') return `A*max(0,1-2*${e})+B*max(0,2*${e}-1)`;
  if (kind === 'wipe') return `if(lt(X,W*${e}),B,A)`;
  if (kind === 'box') return `if(lt(abs(X-W/2),W*${e}/2)*lt(abs(Y-H/2),H*${e}/2),B,A)`;
  if (kind === 'slide') return `if(gte(X,W*(1-${e})),${sample('b', `X-W*(1-${e})`, 'Y')},A)`;
  if (kind === 'fastzoom') {
    // Punch ease-out matching preview: 1-(1-p)^2.5
    const f = `(1-pow(1-${p},2.5))`;
    const outScale = `(1+0.95*${f})`;
    const inScale = `(1.28-0.28*${f})`;
    const behind = `${sample('a', `(X-W/2)/${outScale}+W/2`, `(Y-H/2)/${outScale}+H/2`)}`;
    const front = `${sample('b', `(X-W/2)/${inScale}+W/2`, `(Y-H/2)/${inScale}+H/2`)}`;
    const fo = `min(1,${f}*1.15)`;
    const bo = `max(0,1-${f})`;
    return `if(lt(abs(X-W/2),W*${inScale}/2)*lt(abs(Y-H/2),H*${inScale}/2),${behind}*${bo}+${front}*${fo},${behind}*${bo})`;
  }
  if (kind === 'zoom') {
    const scale = `(0.72+0.28*${e})`;
    const behind = `${sample('a', `(X-W/2)/(1+0.16*${e})+W/2`, `(Y-H/2)/(1+0.16*${e})+H/2`)}*(1-${e})`;
    return `if(lt(abs(X-W/2),W*${scale}/2)*lt(abs(Y-H/2),H*${scale}/2),${behind}*(1-${e})+${sample('b', `(X-W/2)/${scale}+W/2`, `(Y-H/2)/${scale}+H/2`)}*${e},${behind})`;
  }
  return `A*(1-${e})+B*${e}`;
}

const filterPath = value => value.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "'\\''");

/** Render only each borrowed-source window, then replace that span in the base. */
async function renderTransitionWindows(plans, picturePath, options) {
  const { payload, workDir, fps, format, picExt, encoder, renderPicture, checked, vArgs, pixFmt = 'yuv420p', totalFrames, visiblePictureClips = [], onProgress } = options;
  let output = picturePath;
  const rendered = [];
  for (let index = 0; index < plans.length; index++) {
    const plan = plans[index];
    if (plan.audio) continue;
    const duration = plan.frames / fps;
    const windows = [];
    onProgress?.(`Rendering ${plan.kind} transition ${index + 1} / ${plans.length}...`, 74);
    for (const [side, clip] of [['a', plan.a], ['b', plan.b]]) {
      const target = path.join(workDir, `transition-${index}-${side}.${picExt}`);
      let sourceStart = (clip.startSeconds || 0) + (plan.start - clip.start) / fps * clip.rate;
      let sourcePath = clip.sourcePath;
      let rate = clip.rate;
      const handle = Math.max(0, Math.min(plan.half, Number.isFinite(side === 'a' ? plan.fromHandleFrames : plan.toHandleFrames)
        ? (side === 'a' ? plan.fromHandleFrames : plan.toHandleFrames) : plan.half));
      const firstSource = side === 'b' ? Math.max(0, (clip.startSeconds || 0) - handle / fps * rate) : Math.max(0, sourceStart);
      const headHoldFrames = Math.max(0, Math.min(plan.frames - 1, Math.ceil((firstSource - sourceStart) / rate * fps - 1e-6)));
      let readDuration = (plan.frames - headHoldFrames) / fps * rate;
      if (side === 'a') readDuration = Math.min(readDuration, (plan.half + handle) / fps * rate);
      sourceStart = firstSource;
      if (heldPicture(clip)) {
        sourcePath = path.join(workDir, `transition-${index}-${side}-held.${picExt}`);
        const input = clip.freeze
          ? ['-ss', String(clip.startSeconds || 0), '-i', clip.sourcePath,
            '-vf', `trim=end_frame=1,setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=${duration},fps=${fps}`]
          : ['-loop', '1', '-i', clip.sourcePath, '-r', String(fps)];
        await checked([...input, '-frames:v', String(plan.frames), '-an', ...vArgs, '-pix_fmt', pixFmt, sourcePath], 'Transition held picture');
        sourceStart = 0;
        rate = 1;
      }
      const { kind, timelineStartSeconds, ...plain } = clip;
      const result = await renderPicture({ ...payload, transitions: undefined, overlays: undefined, imageOverlays: undefined,
        // keyOffset: the window starts this many frames into the clip (negative
        // for the incoming side's handle), so keyframed zooms stay on their curve.
        clips: [{ ...plain, sourcePath, startSeconds: sourceStart, durationSeconds: duration * rate, playbackRate: rate, hasAudio: false,
          ...(!heldPicture(clip) ? { sourceReadDurationSeconds: readDuration, headHoldFrames } : {}),
          keyOffset: plan.start - clip.start }],
        outputPath: target, encoder, format, keepIntermediates: false }, { baseDir: path.join(workDir, `join-${index}-${side}`) });
      if (!result.ok) throw new Error(result.error);
      windows.push(target);
    }
    const graph = [];
    for (const side of ['a', 'b']) {
      let blur = '';
      if (plan.kind === 'morph') {
        const commands = path.join(workDir, `blur-${index}-${side}.txt`);
        fs.writeFileSync(commands, Array.from({ length: plan.frames }, (_, frame) =>
          `${(frame / fps).toFixed(9)} gblur@${side} sigma ${Math.max(0.001, Math.sin(frame / plan.frames * Math.PI) * 14).toFixed(6)};`).join('\n'));
        blur = `,sendcmd=f='${filterPath(commands)}',gblur@${side}=sigma=0.001`;
      }
      graph.push(`[${side === 'a' ? 0 : 1}:v]settb=AVTB,setpts=PTS-STARTPTS,format=gbrp${blur}[${side}]`);
    }
    graph.push(`[a][b]xfade=transition=custom:duration=${duration}:offset=0:expr='${transitionExpression(plan.kind)}',format=yuv420p[join]`);
    const transition = path.join(workDir, `transition-${index}.${picExt}`);
    const script = path.join(workDir, `transition-${index}.ffgraph`);
    fs.writeFileSync(script, graph.join(';\n'));
    await checked(['-i', windows[0], '-i', windows[1], '-filter_complex_script', script, '-map', '[join]',
      '-frames:v', String(plan.frames), '-an', ...vArgs, '-pix_fmt', pixFmt, transition], 'Transition');
    rendered.push({ plan, path: transition });
  }
  // One whole-program encode per bounded group, rather than one for every cut.
  // Bounding decoders also keeps long projects within the 16 GB target.
  for (let offset = 0; offset < rendered.length; offset += 16) {
    const group = rendered.slice(offset, offset + 16);
    const args = ['-i', output], graph = [];
    let last = '0:v';
    group.forEach(({ plan, path: transition }, index) => {
      args.push('-i', transition);
      graph.push(`[${index + 1}:v]setpts=PTS-STARTPTS+${plan.start / fps}/TB[j${index}]`);
      const occlusion = visiblePictureClips.filter(c => c !== plan.a && c !== plan.b &&
        c.start < plan.end && c.start + c.frames > plan.start)
        .map(c => `*(1-gte(t,${Math.max(plan.start, c.start) / fps})*lt(t,${Math.min(plan.end, c.start + c.frames) / fps}))`).join('');
      graph.push(`[${last}][j${index}]overlay=eof_action=pass:repeatlast=0:enable='gte(t,${plan.start / fps})*lt(t,${plan.end / fps})${occlusion}'[v${index}]`);
      last = `v${index}`;
    });
    const script = path.join(workDir, `transition-composite-${offset}.ffgraph`);
    fs.writeFileSync(script, graph.join(';\n'));
    const composited = path.join(workDir, `picture-transition-${offset}.${picExt}`);
    await checked([...args, '-filter_complex_script', script,
      '-map', `[${last}]`, '-frames:v', String(totalFrames), '-an', ...vArgs, '-pix_fmt', pixFmt, composited], 'Transition composite');
    // Each group re-encodes the whole programme; keep only the newest copy
    // (the caller drops the original picture).
    if (output !== picturePath && !payload.keepIntermediates) {
      try { fs.rmSync(output, { force: true }); } catch { /* swept with the work folder */ }
    }
    output = composited;
  }
  return output;
}

/** Audio-only joins borrow handles and use the preview's gain envelopes. */
function audioTransitionClips(clips, plans, fps) {
  return clips.map(clip => {
    const incoming = plans.find(p => p.audio && p.b === clip), outgoing = plans.find(p => p.audio && p.a === clip);
    if (!incoming && !outgoing) return clip;
    const head = incoming?.half || 0, tail = outgoing?.half || 0;
    const envelopes = [];
    if (incoming) envelopes.push({ kind: incoming.kind, direction: 'in', start: 0, duration: incoming.frames / fps });
    if (outgoing) envelopes.push({ kind: outgoing.kind, direction: 'out', start: (head + clip.frames - outgoing.half) / fps, duration: outgoing.frames / fps });
    return { ...clip, start: clip.start - head, frames: clip.frames + head + tail, envelopeOffsetSeconds: head / fps,
      startSeconds: (clip.startSeconds || 0) - head / fps * clip.rate,
      durationSeconds: (clip.frames + head + tail) / fps * clip.rate, transitionEnvelopes: envelopes };
  });
}

function transitionAudioFilters(clip) {
  return (clip.transitionEnvelopes || []).map(envelope => {
    const p = `clip((t-${envelope.start})/${envelope.duration},0,1)`, e = `(${p}*${p}*(3-2*${p}))`;
    const gain = envelope.kind === 'fade'
      ? (envelope.direction === 'in' ? `max(0,2*${e}-1)` : `max(0,1-2*${e})`)
      : (envelope.direction === 'in' ? e : `(1-${e})`);
    return `volume=volume='${gain}':eval=frame`;
  });
}

module.exports = { planTransitions, heldPicture, transitionExpression, renderTransitionWindows, audioTransitionClips, transitionAudioFilters };
