/**
 * Turn region-aware activity into an edit plan.
 *
 * The insight this encodes: on a screen recording of an AI agent driving another
 * app, "something changed" is not the same as "something worth watching". Three
 * different situations all look like activity to a naive scene detector:
 *
 *   1. The target app's viewport is changing - the payoff. Keep at 1x.
 *   2. Only the agent's chat pane is changing - it is writing. True to show
 *                                                 that work is happening, but
 *                                                 dull in realtime. Speed it up.
 *   3. Neither is changing - dead air. Cut.
 *
 * Plus a fourth the others miss: an unrelated app (browser, chat client, inbox)
 * fullscreened over the layout. The normally-dark viewport half turns bright, so
 * `leftLuma` catches it - and it should be cut regardless of how much it moves.
 */
import type { ActivityAnalysis } from '../types';

export type EditAction = 'keep' | 'speed' | 'cut';

export interface EditSegment {
  start: number;
  end: number;
  action: EditAction;
  /** Playback rate for `speed` segments; 1 for `keep`. */
  rate: number;
  reason: string;
}

export interface SmartEditOptions {
  /** Mean abs pixel change in the viewport region that counts as "rebuilding". */
  viewportThreshold?: number;
  /** Same, for the agent/chat region. */
  paneThreshold?: number;
  /** Mean luma above which the viewport half is assumed to be another app. */
  offTopicLuma?: number;
  /** Speed applied to agent-only stretches. */
  speedRate?: number;
  /** Speed applied to long dead stretches instead of cutting, if keepDeadAir. */
  deadRate?: number;
  /** Cut dead air outright (default) or ramp it hard. */
  keepDeadAir?: boolean;
  /**
   * Bridge gaps between bursts of agent activity. Streamed text arrives in
   * bursts with still frames between them, so without this a single long
   * generation is scored as many short writes separated by dead air - and gets
   * chopped up and cut instead of being kept and sped up.
   */
  paneDilationSeconds?: number;
  /** Same idea for the viewport, which changes more continuously. */
  viewportDilationSeconds?: number;
  /**
   * Per-sample "the wrong app is on screen ?? mask, indexed at the analysis
   * sample rate. Cut wins over everything else when set - layout-based activity
   * cannot tell a different project's chat from the right one, because both
   * move identically.
   */
  offApp?: boolean[];
  /**
   * Let genuine viewport activity outrank the wrong-app mask. Needed because
   * the identifying strip is only meaningful while the expected layout is up - 
   * when the editor goes fullscreen there is no chat header to read, and the
   * strip reports "wrong app" for what is actually the most valuable footage.
   * Uses raw (undilated) activity, so only real work overrides, not the tail of
   * a bridged gap.
   */
  offAppYieldsToViewport?: boolean;
  /**
   * Floor for "this really is the editor viewport" when overriding the
   * wrong-app mask. A 3D viewport is mid-grey; a dark web page is near-black
   * and would otherwise pass the same darkness test.
   */
  viewportLumaMin?: number;
  /** Runs shorter than this get absorbed into their neighbour (anti-flicker). */
  minRunSeconds?: number;
  /** Never emit a kept/sped segment shorter than this. */
  minSegmentSeconds?: number;
  /** Seconds of realtime kept either side of a kept run, so cuts breathe. */
  padSeconds?: number;
}

const DEFAULTS: Required<SmartEditOptions> = {
  viewportThreshold: 0.8,
  paneThreshold: 0.35,
  offTopicLuma: 125,
  speedRate: 4,
  deadRate: 8,
  keepDeadAir: false,
  offApp: [],
  offAppYieldsToViewport: true,
  viewportLumaMin: 32,
  paneDilationSeconds: 4,
  viewportDilationSeconds: 1.5,
  minRunSeconds: 1.5,
  minSegmentSeconds: 0.8,
  padSeconds: 0.4,
};

type Label = { action: EditAction; rate: number; reason: string };

const L_KEEP: Label = { action: 'keep', rate: 1, reason: 'viewport changing' };
const L_CUT_DEAD: Label = { action: 'cut', rate: 1, reason: 'nothing happening' };
const L_CUT_OFF: Label = { action: 'cut', rate: 1, reason: 'unrelated app on screen' };
const L_CUT_APP: Label = { action: 'cut', rate: 1, reason: 'wrong app / project on screen' };

/** Morphological dilation: true if anything within `radius` samples is true. */
function dilate(flags: boolean[], radius: number): boolean[] {
  if (radius <= 0) return flags;
  const n = flags.length;
  const out = new Array<boolean>(n).fill(false);
  // Track distance to the nearest true in one forward and one backward pass,
  // so this stays linear rather than n*radius.
  let last = -Infinity;
  for (let i = 0; i < n; i++) {
    if (flags[i]) last = i;
    if (i - last <= radius) out[i] = true;
  }
  last = Infinity;
  for (let i = n - 1; i >= 0; i--) {
    if (flags[i]) last = i;
    if (last - i <= radius) out[i] = true;
  }
  return out;
}

function sameLabel(a: Label, b: Label) {
  return a.action === b.action && a.rate === b.rate;
}

/**
 * Collapse a per-sample label stream into runs, then clean it up:
 * short runs are absorbed by their neighbours (a single frame of stillness
 * inside continuous work is not a cut), kept runs are padded, and anything
 * left too short to read is dropped.
 */
export function planEdit(
  analysis: ActivityAnalysis,
  options: SmartEditOptions = {},
): { segments: EditSegment[]; stats: Record<string, number> } {
  const o = { ...DEFAULTS, ...options };
  const fps = analysis.sampleFps || 2;
  const n = analysis.left?.length || 0;
  if (!n) return { segments: [], stats: {} };

  // Raw per-sample activity, then bridge the gaps. Dilation is what turns a
  // burst-y stream of agent output into one continuous "it is writing" region
  // instead of a stutter of writes separated by cuttable dead air.
  const rawViewport: boolean[] = [];
  const rawPane: boolean[] = [];
  for (let i = 0; i < n; i++) {
    rawViewport.push((analysis.left?.[i] ?? 0) > o.viewportThreshold);
    rawPane.push((analysis.right?.[i] ?? 0) > o.paneThreshold);
  }
  const viewportActive = dilate(rawViewport, Math.round(o.viewportDilationSeconds * fps));
  const paneActive = dilate(rawPane, Math.round(o.paneDilationSeconds * fps));

  const labels: Label[] = [];
  for (let i = 0; i < n; i++) {
    // Checked first: an unrelated app is worth cutting however much it moves.
    // The override must also confirm the left region really is the editor
    // viewport. A fullscreen browser fills that half too and changes just as
    // much, so activity alone would let it veto its own removal. A 3D viewport
    // sits in a mid band - grey background plus UI chrome, never near-black - 
    // so a dark web page is excluded by the lower bound, a bright one by the
    // upper.
    const lum = analysis.leftLuma?.[i] ?? 0;
    const viewportIsEditor = lum >= o.viewportLumaMin && lum <= o.offTopicLuma;
    const wrongApp =
      o.offApp.length > 0 &&
      o.offApp[i] &&
      !(o.offAppYieldsToViewport && rawViewport[i] && viewportIsEditor);
    if (wrongApp) labels.push(L_CUT_APP);
    else if ((analysis.leftLuma?.[i] ?? 0) > o.offTopicLuma) labels.push(L_CUT_OFF);
    else if (viewportActive[i]) labels.push(L_KEEP);
    else if (paneActive[i]) {
      labels.push({ action: 'speed', rate: o.speedRate, reason: 'agent writing, viewport still' });
    } else if (o.keepDeadAir) {
      labels.push({ action: 'speed', rate: o.deadRate, reason: 'idle' });
    } else labels.push(L_CUT_DEAD);
  }

  // --- runs -------------------------------------------------------------
  type Run = { from: number; to: number; label: Label };
  const runs: Run[] = [];
  for (let i = 0; i < n; i++) {
    const last = runs[runs.length - 1];
    if (last && sameLabel(last.label, labels[i])) last.to = i + 1;
    else runs.push({ from: i, to: i + 1, label: labels[i] });
  }

  // --- absorb flicker ---------------------------------------------------
  // Priority decides who wins when a short run is swallowed: keeping real
  // content beats speeding it, which beats cutting it.
  const priority: Record<EditAction, number> = { keep: 3, speed: 2, cut: 1 };
  const minRun = Math.max(1, Math.round(o.minRunSeconds * fps));
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i];
      if (r.to - r.from >= minRun || runs.length === 1) continue;
      const prev = runs[i - 1];
      const next = runs[i + 1];
      const winner =
        !prev ? next
        : !next ? prev
        : priority[prev.label.action] >= priority[next.label.action] ? prev : next;
      if (!winner) continue;
      winner.from = Math.min(winner.from, r.from);
      winner.to = Math.max(winner.to, r.to);
      runs.splice(i, 1);
      changed = true;
      break;
    }
  }

  // Re-merge neighbours that became identical after absorbing.
  const merged: Run[] = [];
  for (const r of runs) {
    const last = merged[merged.length - 1];
    if (last && sameLabel(last.label, r.label)) last.to = Math.max(last.to, r.to);
    else merged.push({ ...r });
  }

  // --- to seconds, with padding around survivors ------------------------
  const duration = analysis.durationSeconds || n / fps;
  const segments: EditSegment[] = [];
  for (const r of merged) {
    if (r.label.action === 'cut') continue;
    let start = r.from / fps;
    let end = r.to / fps;
    if (r.label.action === 'keep') {
      start = Math.max(0, start - o.padSeconds);
      end = Math.min(duration, end + o.padSeconds);
    }
    if (end - start < o.minSegmentSeconds) continue;
    const last = segments[segments.length - 1];
    if (last && last.rate === r.label.rate && start <= last.end + 0.05) {
      last.end = Math.max(last.end, end);
      continue;
    }
    segments.push({
      start: Number(start.toFixed(3)),
      end: Number(end.toFixed(3)),
      action: r.label.action,
      rate: r.label.rate,
      reason: r.label.reason,
    });
  }

  // Padding can push a kept segment over the start of the next one.
  for (let i = 1; i < segments.length; i++) {
    if (segments[i].start < segments[i - 1].end) {
      segments[i].start = segments[i - 1].end;
    }
  }
  const cleaned = segments.filter((s) => s.end - s.start >= o.minSegmentSeconds);

  const sourceKept = cleaned.reduce((sum, s) => sum + (s.end - s.start), 0);
  const outputSeconds = cleaned.reduce((sum, s) => sum + (s.end - s.start) / s.rate, 0);
  const keptRealtime = cleaned.filter((s) => s.action === 'keep')
    .reduce((sum, s) => sum + (s.end - s.start), 0);
  const spedSource = sourceKept - keptRealtime;

  return {
    segments: cleaned,
    stats: {
      source_seconds: Number(duration.toFixed(1)),
      output_seconds: Number(outputSeconds.toFixed(1)),
      kept_realtime_seconds: Number(keptRealtime.toFixed(1)),
      sped_source_seconds: Number(spedSource.toFixed(1)),
      cut_seconds: Number((duration - sourceKept).toFixed(1)),
      segment_count: cleaned.length,
      compression_ratio: outputSeconds > 0
        ? Number((duration / outputSeconds).toFixed(2))
        : 0,
    },
  };
}
