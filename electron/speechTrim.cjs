/**
 * Speech-aware dead-air cuts: keep actual words, drop leftover hush and pops.
 *
 * The envelope pass (planEnergyTrim) cuts only stretches that stay quiet for
 * the minimum silence, measured against the take's own room tone, and stops
 * short of every word's soft onset and decay. Optional Whisper word
 * timestamps (breathCuts) also cut breaths between words, never a stretch as
 * loud as speech.
 */
'use strict';

const FILLER_RE = /^(uh+|um+|uhm+|erm+|er+|hmm+|mm+|mhm+|huh+)$/i;
const NAMED_NOISE_RE =
  /^(breath|breathe|breathing|gulp|inhale|exhale|sigh|cough|sniff|click|noise|silence|blank?.audio|inaudible|music|laughter|laugh)$/i;

function normalizeToken(text) {
  return String(text || '')
    .replace(/^[\s"'.,!?;:]+|[\s"'.,!?;:]+$/g, '')
    .trim();
}

function isNonSpeechToken(text) {
  const raw = String(text || '').trim();
  if (!raw) return true;
  // Whisper / whisper.cpp non-speech markers: [BLANK_AUDIO], (breath), [_BEG_].
  if (/^\[.*]$/.test(raw) || /^\(.*\)$/.test(raw) || /^\[_/.test(raw)) return true;
  const token = normalizeToken(raw);
  if (!token) return true;
  if (NAMED_NOISE_RE.test(token) || FILLER_RE.test(token)) return true;
  return false;
}

function secondsFromStamp(value) {
  if (value == null || value === '') return NaN;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const text = String(value).trim().replace(',', '.');
  const hms = text.match(/^(\d+):(\d+):(\d+(?:\.\d+)?)$/);
  if (hms) return Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3]);
  const n = Number(text);
  return Number.isFinite(n) ? n : NaN;
}

function wordTiming(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const start =
    entry.start != null
      ? secondsFromStamp(entry.start)
      : entry.offsets
        ? Number(entry.offsets.from) / 1000
        : secondsFromStamp(entry.timestamps?.from);
  const end =
    entry.end != null
      ? secondsFromStamp(entry.end)
      : entry.offsets
        ? Number(entry.offsets.to) / 1000
        : secondsFromStamp(entry.timestamps?.to);
  const text = entry.word || entry.text || '';
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  return { start, end, text: String(text).trim() };
}

function extractWordsFromTranscript(json, { offsetSeconds = 0 } = {}) {
  const words = [];
  const push = (entry) => {
    const word = wordTiming(entry);
    if (!word) return;
    words.push({
      start: word.start + offsetSeconds,
      end: word.end + offsetSeconds,
      text: word.text,
    });
  };

  const segments = json?.segments || json?.transcription || [];
  for (const seg of segments) {
    if (Array.isArray(seg?.words) && seg.words.length) {
      for (const w of seg.words) push(w);
      continue;
    }
    if (Array.isArray(seg?.tokens) && seg.tokens.length) {
      for (const tok of seg.tokens) {
        const text = String(tok.text || tok.word || '').trim();
        if (/^\[_/.test(text) || /^<\|/.test(text)) continue;
        push(tok);
      }
      continue;
    }
    push(seg);
  }

  words.sort((a, b) => a.start - b.start || a.end - b.end);
  return words;
}

function unionIntervals(ranges) {
  const sorted = (ranges || [])
    .filter((r) => r && Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start)
    .map((r) => ({ start: r.start, end: r.end }))
    .sort((a, b) => a.start - b.start);
  const out = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end + 0.01) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

function clampKeepToWindow(keep, windowStart, windowEnd) {
  return (keep || [])
    .map((k) => ({
      start: Math.max(windowStart, k.start),
      end: Math.min(windowEnd, k.end),
    }))
    .filter((k) => k.end - k.start > 0.02);
}

function padAndMergeKeep(keep, { windowStart, windowEnd, padSeconds, endPadSeconds, internalPadSeconds, minKeepSeconds, mergePad = 0.05 }) {
  const startPad = padSeconds;
  const endPad = endPadSeconds != null ? endPadSeconds : padSeconds;
  // Mid-clip edges use a tighter pad so generous leading/trailing pads do not
  // glue neighbouring takes across a real hush (pad*2 used to erase ~0.4-0.6s gaps).
  const midPad =
    internalPadSeconds != null ? internalPadSeconds : Math.min(startPad, 0.12);
  const n = keep.length;
  const padded = keep
    .map((k, i) => {
      const lead = i === 0 ? startPad : midPad;
      const trail = i === n - 1 ? endPad : midPad;
      return {
        start: Math.max(windowStart, k.start - lead),
        end: Math.min(windowEnd, k.end + trail),
      };
    })
    .filter((k) => k.end - k.start > minKeepSeconds);

  const merged = [];
  for (const seg of padded) {
    const last = merged[merged.length - 1];
    if (last && seg.start <= last.end + mergePad) last.end = Math.max(last.end, seg.end);
    else merged.push({ ...seg });
  }
  return merged;
}

/**
 * Merge neighbouring spoken words. A gap at least `minNonSpeechSeconds` long
 * (breath, gulp, filled pause) becomes a cut; shorter gaps stay inside a take.
 */
function keepSegmentsFromWords(
  words,
  {
    windowStart = 0,
    windowEnd,
    minNonSpeechSeconds = 0.28,
    padSeconds = 0.2,
    endPadSeconds,
    internalPadSeconds,
    minKeepSeconds = 0.12,
  } = {},
) {
  const end = windowEnd;
  const speech = (words || [])
    .filter((w) => !isNonSpeechToken(w.text))
    .map((w) => ({
      start: Math.max(windowStart, w.start),
      end: Math.min(end, w.end),
    }))
    .filter((w) => w.end > w.start)
    .sort((a, b) => a.start - b.start);

  const islands = [];
  for (const w of speech) {
    const last = islands[islands.length - 1];
    if (last && w.start - last.end < minNonSpeechSeconds) last.end = Math.max(last.end, w.end);
    else islands.push({ start: w.start, end: w.end });
  }

  return padAndMergeKeep(islands, {
    windowStart,
    windowEnd: end,
    padSeconds,
    endPadSeconds: endPadSeconds != null ? endPadSeconds : Math.max(padSeconds, 0.22),
    internalPadSeconds,
    minKeepSeconds,
  });
}

function keepFromCuts(
  cuts,
  { windowStart = 0, windowEnd, padSeconds = 0.2, endPadSeconds, internalPadSeconds, minKeepSeconds = 0.15 } = {},
) {
  const silences = unionIntervals(cuts)
    .map((s) => ({
      start: Math.max(windowStart, s.start),
      end: Math.min(windowEnd, s.end),
    }))
    .filter((s) => s.end > s.start);

  const keep = [];
  let cursor = windowStart;
  for (const s of silences) {
    if (s.start > cursor + 0.05) keep.push({ start: cursor, end: s.start });
    cursor = Math.max(cursor, s.end);
  }
  if (windowEnd - cursor > 0.05) keep.push({ start: cursor, end: windowEnd });

  return padAndMergeKeep(keep, {
    windowStart,
    windowEnd,
    padSeconds,
    endPadSeconds: endPadSeconds != null ? endPadSeconds : Math.max(padSeconds, 0.22),
    internalPadSeconds,
    minKeepSeconds,
  });
}

function silencesFromKeep(keep, windowStart, windowEnd) {
  const silences = [];
  let cursor = windowStart;
  for (const k of keep) {
    if (k.start > cursor + 0.02) silences.push({ start: cursor, end: k.start });
    cursor = Math.max(cursor, k.end);
  }
  if (windowEnd - cursor > 0.02) silences.push({ start: cursor, end: windowEnd });
  return silences;
}

function formatSegments(keep) {
  return (keep || []).map((s) => ({
    start: Number(s.start.toFixed(3)),
    end: Number(s.end.toFixed(3)),
    duration: Number((s.end - s.start).toFixed(3)),
  }));
}

function keptSeconds(keep) {
  return (keep || []).reduce((sum, s) => sum + (s.end - s.start), 0);
}

function percentileSorted(sorted, p) {
  if (!sorted.length) return -100;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))));
  return sorted[i];
}

/**
 * Room tone and speech level of a 10 ms dB envelope.
 *
 * Room tone is a low percentile of EVERY frame, digital silence included. A
 * gated or denoised mic (NVIDIA Broadcast, the Improve voice pass) sits at
 * -90..-120 dB between words; leaving those frames out made the "room tone"
 * the take's own soft speech, and the gate then rose to -30 dB and cut quiet
 * syllables out of the owner's takes as if they were hiss (2026-09-28).
 */
function levelStats(framesDb) {
  const all = (framesDb || []).filter((d) => Number.isFinite(d));
  if (!all.length) return { floorDb: -100, speechDb: -100 };
  const sorted = all.slice().sort((a, b) => a - b);
  const floorDb = Math.max(-100, percentileSorted(sorted, 0.05));
  const active = sorted.filter((d) => d > floorDb + 15);
  const speechDb = active.length >= 10 ? percentileSorted(active, 0.9) : percentileSorted(sorted, 0.95);
  return { floorDb, speechDb };
}

/**
 * Silence gate: the user's threshold, moved only when the take demands it.
 * Room tone at or above the threshold (a noisy mic, a leveled TTS take) would
 * make every pause "speech", so the gate follows the room. A quiet, unleveled
 * take gets a gate at least 12 dB under its own speech.
 */
function adaptiveGateDb(framesDb, userThresholdDb = -32) {
  const { floorDb, speechDb } = levelStats(framesDb);
  if (speechDb - floorDb < 6) return userThresholdDb;
  if (floorDb + 4 > userThresholdDb) {
    return Math.min(floorDb + 6, (floorDb + speechDb) / 2);
  }
  return Math.max(floorDb + 6, Math.min(userThresholdDb, speechDb - 12));
}

/**
 * Below this a frame is room tone; above it (but under the gate) it is a soft
 * onset or decay - a trailing s/f/th, a fading vowel - and belongs to the word.
 */
function softFloorDb(floorDb, gateDb) {
  return Math.max(floorDb + 3, gateDb - 20);
}

/** Room tone: the quiet percentile of the take (-100 when it is digital silence). */
function noiseFloorDb(framesDb) {
  const usable = (framesDb || []).filter((d) => Number.isFinite(d));
  if (!usable.length) return -100;
  const sorted = usable.slice().sort((a, b) => a - b);
  return Math.max(-100, percentileSorted(sorted, 0.15));
}

/**
 * Level below which a frame is a pause rather than a soft word edge: a little
 * above room tone, well below the speech gate, so decaying tails between the
 * two are never counted as dead air.
 */
function pauseLevelDb(framesDb, gateDb) {
  const floor = noiseFloorDb(framesDb);
  return Math.min(gateDb - 1, Math.max(floor + 3, gateDb - 12));
}

/**
 * Pauses in the 10 ms envelope: runs at or below the pause level lasting at
 * least `minSeconds`. A 3-frame median first, so one stray 10 ms blip does not
 * split a pause in two.
 */
function quietRuns(framesDb, { gateDb, frameSeconds = 0.01, windowStart = 0, windowEnd, minSeconds = 0.35 } = {}) {
  const frames = Array.isArray(framesDb) ? framesDb : [];
  const n = frames.length;
  if (!n) return [];
  const level = pauseLevelDb(frames, Number.isFinite(gateDb) ? gateDb : adaptiveGateDb(frames));
  const end = Number.isFinite(windowEnd) ? windowEnd : windowStart + n * frameSeconds;
  const med = (i) => {
    const a = frames[Math.max(0, i - 1)], b = frames[i], c = frames[Math.min(n - 1, i + 1)];
    return Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));
  };
  const runs = [];
  let startIdx = -1;
  for (let i = 0; i <= n; i++) {
    const quiet = i < n && !(med(i) > level);
    if (quiet && startIdx < 0) startIdx = i;
    if (!quiet && startIdx >= 0) {
      const a = windowStart + startIdx * frameSeconds;
      const b = Math.min(end, windowStart + i * frameSeconds);
      if (b - a >= minSeconds - 1e-9) runs.push({ start: a, end: b });
      startIdx = -1;
    }
  }
  return runs;
}

/**
 * Make sure every real pause stays cut, whatever merged or snapped the keep
 * list around it. Whisper stretches the word before a pause across it (a
 * 1.1 s silence came back inside the word "in", 18.02-19.26 s), and snapping
 * to energy islands glued the two sides back together - which is how a take
 * with an obvious pause reported "no dead air". Each pause keeps `padSeconds`
 * of room on the speech side(s); pauses at the window edges keep the edge pads.
 */
function enforceCuts(keep, cuts, { windowStart = 0, windowEnd, padSeconds = 0.12, startPadSeconds, endPadSeconds, minCutSeconds = 0.05 } = {}) {
  const leadPad = startPadSeconds != null ? startPadSeconds : padSeconds;
  const tailPad = endPadSeconds != null ? endPadSeconds : padSeconds;
  const kept = keep || [];
  const cores = unionIntervals(cuts)
    .map((c) => {
      // An edge is the window edge, or a pause with no kept speech beyond it
      // (only a click or breath the other passes already dropped).
      const atStart = c.start <= windowStart + 0.01 || !kept.some((k) => k.start < c.start - 0.02);
      const atEnd = (Number.isFinite(windowEnd) && c.end >= windowEnd - 0.01) || !kept.some((k) => k.end > c.end + 0.02);
      return {
        start: atStart && c.start <= windowStart + 0.01 ? windowStart : c.start + (atEnd ? tailPad : padSeconds),
        end: atEnd && Number.isFinite(windowEnd) && c.end >= windowEnd - 0.01 ? windowEnd : c.end - (atStart ? leadPad : padSeconds),
      };
    })
    .filter((c) => c.end - c.start >= minCutSeconds);
  if (!cores.length) return kept;
  const out = [];
  for (const k of kept) {
    let pieces = [{ start: k.start, end: k.end }];
    for (const c of cores) {
      const next = [];
      for (const p of pieces) {
        if (c.end <= p.start || c.start >= p.end) { next.push(p); continue; }
        if (c.start > p.start) next.push({ start: p.start, end: c.start });
        if (c.end < p.end) next.push({ start: c.end, end: p.end });
      }
      pieces = next;
    }
    out.push(...pieces.filter((p) => p.end - p.start > 0.02));
  }
  return out;
}

/** Longest internal or edge pause in seconds (for the "nothing found" message). */
function longestRunSeconds(runs) {
  return (runs || []).reduce((m, r) => Math.max(m, r.end - r.start), 0);
}

/** Longest soft onset or decay walked back into a word before the pad starts. */
const SOFT_EDGE_MAX_SECONDS = 0.3;
/** A quiet dip this short inside a soft edge is a stop closure (word-final ones run long), still the word. */
const STOP_CLOSURE_SECONDS = 0.2;
/** A lone burst this short in the middle of a pause is a click, not a word. */
const CLICK_MAX_SECONDS = 0.03;
/** ...but only when this much quiet surrounds it on both sides. */
const CLICK_QUIET_SECONDS = 0.2;
/** A pop before the first word may be a little longer (mic bump, mouse click)... */
const LEAD_CLICK_MAX_SECONDS = 0.05;
/** ...when at least this much quiet separates it from the first word. */
const LEAD_CLICK_GAP_SECONDS = 0.1;
/** Room tone always kept past a word's soft edge, whatever the pad. */
const MIN_ROOM_SECONDS = 0.05;

function complementIntervals(cuts, windowStart, windowEnd, minSeconds = 0.02) {
  const keep = [];
  let cursor = windowStart;
  for (const c of unionIntervals(cuts)) {
    const a = Math.max(windowStart, c.start);
    const b = Math.min(windowEnd, c.end);
    if (b <= a) continue;
    if (a - cursor > minSeconds) keep.push({ start: cursor, end: a });
    cursor = Math.max(cursor, b);
  }
  if (windowEnd - cursor > minSeconds) keep.push({ start: cursor, end: windowEnd });
  return keep;
}

/**
 * Where Trim silence may cut, from a 10 ms dB envelope.
 *
 * A stretch is cut only when it stays under the gate for `minSilenceSeconds`
 * (leading and trailing hush at the clip edges always qualifies). Each cut
 * then stops short of the speech on both sides: first by walking back over
 * soft onsets and decays (anything above the soft floor, up to 0.3 s), then by
 * the pad. So the only sound ever removed is room tone, a lone click of 30 ms
 * or less in the middle of a pause, or a pop before the first word.
 *
 * The old envelope pass called any burst under 60-120 ms with 80 ms of quiet
 * around it a click and dropped it, which deleted short words and the second
 * syllable of words like "sys-tem" from real takes.
 */
function planEnergyTrim(framesDb, opts = {}) {
  const frames = Array.isArray(framesDb) ? framesDb : [];
  const frameSeconds = Number(opts.frameSeconds) > 0 ? Number(opts.frameSeconds) : 0.01;
  const windowStart = Number(opts.windowStart) || 0;
  const windowEnd = Number.isFinite(Number(opts.windowEnd))
    ? Number(opts.windowEnd)
    : windowStart + frames.length * frameSeconds;
  const minSilenceSeconds = opts.minSilenceSeconds ?? 0.6;
  const padSeconds = opts.padSeconds ?? 0.2;
  const endPadSeconds = opts.endPadSeconds ?? Math.max(padSeconds, 0.22);
  const internalPadSeconds =
    opts.internalPadSeconds != null ? opts.internalPadSeconds : Math.min(padSeconds, 0.12);
  const { floorDb, speechDb } = levelStats(frames);
  const gateDb = Number.isFinite(opts.gateDb) ? opts.gateDb : adaptiveGateDb(frames, opts.thresholdDb ?? -32);
  const softDb = softFloorDb(floorDb, gateDb);
  const n = frames.length;
  const empty = { keep: [], cuts: [], pauses: [], longestPauseSeconds: 0, gateDb, floorDb, speechDb, softDb };
  if (!n) return empty;

  const t = (i) => Math.min(windowEnd, windowStart + i * frameSeconds);
  const frameCount = (sec) => Math.max(1, Math.round(sec / frameSeconds));

  // Alternating quiet/loud runs over [0, n).
  const loud = frames.map((d) => Number.isFinite(d) && d >= gateDb);
  let runs = [];
  for (let i = 0; i < n; ) {
    let j = i;
    while (j < n && loud[j] === loud[i]) j++;
    runs.push({ loud: loud[i], a: i, b: j, clicks: [] });
    i = j;
  }

  const isQuietOrEdge = (run, minFrames) => !run || (!run.loud && run.b - run.a >= minFrames);
  const clickFrames = frameCount(CLICK_MAX_SECONDS);
  const clickQuiet = frameCount(CLICK_QUIET_SECONDS);
  let heardSpeech = false;
  for (let k = 0; k < runs.length; k++) {
    const r = runs[k];
    if (!r.loud) continue;
    const len = r.b - r.a;
    const lonely = len <= clickFrames && isQuietOrEdge(runs[k - 1], clickQuiet) && isQuietOrEdge(runs[k + 1], clickQuiet);
    // A pop before the first word: nothing loud before it, a clear gap after.
    const leading = !heardSpeech &&
      len <= frameCount(LEAD_CLICK_MAX_SECONDS) && isQuietOrEdge(runs[k + 1], frameCount(LEAD_CLICK_GAP_SECONDS));
    if (lonely || leading) {
      r.loud = false;
      r.clicks.push({ a: r.a, b: r.b });
    } else {
      heardSpeech = true;
    }
  }
  // Merge neighbouring quiet runs (a bridged click joins the pause it sat in).
  const merged = [];
  for (const r of runs) {
    const last = merged[merged.length - 1];
    if (last && !last.loud && !r.loud) {
      last.b = r.b;
      last.clicks.push(...r.clicks);
    } else merged.push({ ...r, clicks: r.clicks.slice() });
  }
  runs = merged;

  if (!runs.some((r) => r.loud)) return empty;

  // A click is never a soft edge, so the walk below cannot carry it back in.
  const clickFrame = new Array(n).fill(false);
  for (const r of runs) for (const c of r.clicks) for (let i = c.a; i < c.b; i++) clickFrame[i] = true;
  const isSoft = (i) => frames[i] >= softDb && !clickFrame[i];

  const walkLimit = frameCount(SOFT_EDGE_MAX_SECONDS);
  const closureFrames = frameCount(STOP_CLOSURE_SECONDS);
  const cuts = [];
  const pauses = [];
  let longestPause = 0;
  for (const r of runs) {
    if (r.loud) continue;
    const leading = r.a === 0;
    const trailing = r.b === n;
    const seconds = (r.b - r.a) * frameSeconds;
    if (!leading && !trailing) {
      longestPause = Math.max(longestPause, seconds);
      if (seconds < minSilenceSeconds - 1e-9) continue;
      pauses.push({ start: t(r.a), end: t(r.b) });
    }
    // Walk in from each speech side over soft onsets / decays. A dip under the
    // soft floor shorter than a stop closure does not end the word: the release
    // of "le-t" or "whi-ch" comes up to 200 ms after the vowel, and cutting at the
    // dip clipped it.
    let coreA = r.a;
    if (!leading) {
      let last = r.a - 1;
      for (let i = r.a; i < r.b && i - r.a < walkLimit && i - last <= closureFrames; i++) {
        if (isSoft(i)) last = i;
      }
      coreA = last + 1;
    }
    let coreB = r.b;
    if (!trailing) {
      let first = r.b;
      for (let j = r.b - 1; j >= coreA && r.b - 1 - j < walkLimit && first - j <= closureFrames; j--) {
        if (isSoft(j)) first = j;
      }
      coreB = first;
    }
    if (coreB <= coreA) continue;
    // Pads count from where the speech crosses the gate, so a long soft decay
    // uses up the pad instead of adding to it - but a little room tone always
    // stays past the soft edge itself.
    const afterSpeech = (pad) => Math.max(t(r.a) + pad, t(coreA) + MIN_ROOM_SECONDS);
    const beforeSpeech = (pad) => Math.min(t(r.b) - pad, t(coreB) - MIN_ROOM_SECONDS);
    let start;
    let end;
    if (leading) {
      start = windowStart;
      const lastClick = r.clicks.length ? t(r.clicks[r.clicks.length - 1].b) : -Infinity;
      end = Math.min(t(coreB), Math.max(beforeSpeech(padSeconds), lastClick));
    } else if (trailing) {
      const firstClick = r.clicks.length ? t(r.clicks[0].a) : Infinity;
      start = Math.max(t(coreA), Math.min(afterSpeech(endPadSeconds), firstClick));
      end = windowEnd;
    } else {
      start = afterSpeech(internalPadSeconds);
      end = beforeSpeech(internalPadSeconds);
    }
    if (end - start >= (leading || trailing ? 0.02 : 0.05)) cuts.push({ start, end });
  }

  return {
    keep: complementIntervals(cuts, windowStart, windowEnd),
    cuts,
    pauses,
    longestPauseSeconds: longestPause,
    gateDb,
    floorDb,
    speechDb,
    softDb,
  };
}

function keepFromEnergyFrames(framesDb, opts = {}) {
  return planEnergyTrim(framesDb, opts).keep;
}

/**
 * Extra cuts for "Detect breaths too": gaps between Whisper words that the
 * silence gate still hears (breaths, gulps, lip noise). Every word keeps a
 * guard around it because Whisper's word edges run early and late, and a gap
 * is skipped outright when it holds anything as loud as speech - a word
 * Whisper missed is still a word.
 */
function breathCuts(framesDb, words, opts = {}) {
  const frames = Array.isArray(framesDb) ? framesDb : [];
  const frameSeconds = Number(opts.frameSeconds) > 0 ? Number(opts.frameSeconds) : 0.01;
  const windowStart = Number(opts.windowStart) || 0;
  const windowEnd = Number.isFinite(Number(opts.windowEnd))
    ? Number(opts.windowEnd)
    : windowStart + frames.length * frameSeconds;
  const minGap = opts.minNonSpeechSeconds ?? 0.28;
  const before = opts.guardBeforeSeconds ?? 0.1;
  const after = opts.guardAfterSeconds ?? 0.15;
  const speechDb = Number.isFinite(opts.speechDb) ? opts.speechDb : levelStats(frames).speechDb;
  const voicedDb = speechDb - 20;
  const spoken = (words || [])
    .filter((w) => !isNonSpeechToken(w.text) && Number.isFinite(w.start) && Number.isFinite(w.end))
    .sort((a, b) => a.start - b.start);
  const cuts = [];
  for (let i = 0; i + 1 < spoken.length; i++) {
    const gapStart = spoken[i].end;
    const gapEnd = spoken[i + 1].start;
    if (gapEnd - gapStart < minGap) continue;
    const start = Math.max(windowStart, gapStart + after);
    const end = Math.min(windowEnd, gapEnd - before);
    if (end - start < 0.08) continue;
    const a = Math.max(0, Math.floor((start - windowStart) / frameSeconds));
    const b = Math.min(frames.length, Math.ceil((end - windowStart) / frameSeconds));
    let run = 0;
    let voiced = false;
    for (let f = a; f < b; f++) {
      run = frames[f] >= voicedDb ? run + 1 : 0;
      if (run * frameSeconds >= 0.03) { voiced = true; break; }
    }
    if (!voiced) cuts.push({ start, end });
  }
  return cuts;
}

/**
 * Shrink word islands so a leading click Whisper glued to the first word
 * does not survive the pad.
 */
function snapKeepToEnergy(keep, energyKeep, { windowStart = 0, windowEnd, minKeepSeconds = 0.12 } = {}) {
  if (!energyKeep?.length) return keep || [];
  const end = windowEnd;
  const snapped = [];
  for (const k of keep || []) {
    const hits = energyKeep.filter((e) => e.end > k.start + 0.02 && e.start < k.end - 0.02);
    if (!hits.length) {
      // No island to trust here, so this word keeps the pad it always had -
      // Whisper's word ends often land just before a soft consonant.
      snapped.push({
        start: Math.max(windowStart, k.start - 0.12),
        end: Math.min(end, k.end + 0.32),
      });
      continue;
    }
    // The energy island already carries the pad the audio itself justified,
    // and its edges were chosen to exclude clicks. Padding again walks back
    // over the pop the energy pass had just cut off the front of the take.
    snapped.push({
      start: Math.max(windowStart, hits[0].start),
      end: Math.min(end, hits[hits.length - 1].end),
    });
  }
  return padAndMergeKeep(snapped, {
    windowStart,
    windowEnd: end,
    padSeconds: 0,
    endPadSeconds: 0,
    minKeepSeconds,
  });
}

/**
 * Whisper sometimes returns almost nothing on a take that energy analysis can
 * still hear. Trust the speech pass when it found a real utterance; otherwise
 * fall back so we do not delete the clip.
 */
function shouldTrustSpeechKeep(speechKeep, energyKeep, words) {
  const speechSec = keptSeconds(speechKeep);
  const energySec = keptSeconds(energyKeep);
  if ((words?.length || 0) >= 8) return true;
  if (speechSec >= 3) return true;
  if (speechSec > 0.4 && energySec > 0 && speechSec >= 0.35 * energySec) return true;
  return false;
}

module.exports = {
  FILLER_RE,
  isNonSpeechToken,
  secondsFromStamp,
  extractWordsFromTranscript,
  unionIntervals,
  clampKeepToWindow,
  padAndMergeKeep,
  keepSegmentsFromWords,
  keepFromCuts,
  silencesFromKeep,
  formatSegments,
  keptSeconds,
  shouldTrustSpeechKeep,
  levelStats,
  adaptiveGateDb,
  softFloorDb,
  complementIntervals,
  planEnergyTrim,
  keepFromEnergyFrames,
  breathCuts,
  snapKeepToEnergy,
  noiseFloorDb,
  pauseLevelDb,
  quietRuns,
  enforceCuts,
  longestRunSeconds,
};
