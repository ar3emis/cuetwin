/**
 * Regression: drag/drop with magnet ON must not leave same-track overlaps,
 * and must not reverse non-dragged clip order (no left-pack flip).
 * Mirrors production rippleTrackAfterMove + Timeline moveClip/finishClipMove.
 */
function moveClipOnly(clips, clipId, targetStart, groupIds) {
  const moving = clips.find((c) => c.id === clipId);
  const delta = targetStart - moving.startFrame;
  return clips.map((c) => {
    if (!groupIds.has(c.id)) return { ...c };
    if (c.id === clipId) return { ...c, startFrame: Math.max(0, targetStart) };
    return { ...c, startFrame: Math.max(0, c.startFrame + delta) };
  });
}

/** Keep in sync with projectStore.rippleTrackAfterMove */
function rippleTrackAfterMove(clips, trackId, groupIds, magnet, _delta) {
  if (!magnet) return clips;

  const trackClips = clips
    .filter((c) => c.trackId === trackId)
    .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
  const groupClips = trackClips.filter((c) => groupIds.has(c.id));
  if (!groupClips.length) return clips;

  const gStart = Math.min(...groupClips.map((c) => c.startFrame));
  const gEnd = Math.max(...groupClips.map((c) => c.startFrame + c.durationFrames));

  const others = trackClips
    .filter((c) => !groupIds.has(c.id))
    .slice()
    .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
  if (!others.length) return clips;

  const preferred = new Map(others.map((c) => [c.id, c.startFrame]));
  const intersecting = others.filter((c) => {
    const s0 = c.startFrame;
    const e0 = c.startFrame + c.durationFrames;
    return s0 < gEnd && e0 > gStart;
  });
  if (!intersecting.length) return clips;

  const blockStart = Math.min(...intersecting.map((c) => c.startFrame));
  const shiftBy = gEnd - blockStart;
  if (shiftBy !== 0) {
    for (const c of intersecting) {
      preferred.set(c.id, Math.max(0, c.startFrame + shiftBy));
    }
  }

  const nextStarts = new Map();
  const placed = [];
  for (const c of others) {
    let sPos = preferred.get(c.id);
    const dur = c.durationFrames;
    if (sPos < gEnd && sPos + dur > gStart) sPos = gEnd;
    for (const p of placed) {
      const ps = nextStarts.get(p.id);
      const pe = ps + p.durationFrames;
      if (sPos < pe && sPos + dur > ps) sPos = pe;
    }
    if (placed.length) {
      const last = placed[placed.length - 1];
      const ls = nextStarts.get(last.id);
      if (sPos < ls) sPos = ls;
      const le = ls + last.durationFrames;
      if (sPos < le) sPos = le;
    }
    nextStarts.set(c.id, Math.max(0, sPos));
    placed.push(c);
  }

  return clips.map((c) => {
    if (c.trackId !== trackId || groupIds.has(c.id)) return c;
    const next = nextStarts.get(c.id);
    return next === undefined || next === c.startFrame ? c : { ...c, startFrame: next };
  });
}

function finishClipMove(clips, clipId, originStart, groupIds, trackIds, magnet = true) {
  const moving = clips.find((c) => c.id === clipId);
  const delta = moving.startFrame - originStart;
  let next = clips;
  for (const tid of trackIds) {
    next = rippleTrackAfterMove(next, tid, groupIds, magnet, delta);
  }
  return next;
}

function simulateRealDrag(clips, clipId, originStart, frames, groupIds, trackIds, magnet = true) {
  let cur = clips.map((c) => ({ ...c }));
  for (const t of frames) cur = moveClipOnly(cur, clipId, t, groupIds);
  return finishClipMove(cur, clipId, originStart, groupIds, trackIds, magnet);
}

function nonDraggedOrder(clips, trackId, groupIds) {
  return clips
    .filter((c) => c.trackId === trackId && !groupIds.has(c.id))
    .slice()
    .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id))
    .map((c) => c.id);
}

function startsMap(clips) {
  const m = {};
  for (const c of clips) m[c.id] = c.startFrame;
  return m;
}

function assertNoOverlap(clips, trackId, label) {
  const on = clips
    .filter((c) => c.trackId === trackId)
    .slice()
    .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
  for (let i = 1; i < on.length; i++) {
    const prev = on[i - 1];
    const cur = on[i];
    const prevEnd = prev.startFrame + prev.durationFrames;
    if (cur.startFrame < prevEnd) {
      throw new Error(
        label +
          ' overlap ' +
          prev.id +
          '@' +
          prev.startFrame +
          '+' +
          prev.durationFrames +
          ' vs ' +
          cur.id +
          '@' +
          cur.startFrame,
      );
    }
  }
}

function assertSame(a, b, label) {
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error(label + ' expected ' + JSON.stringify(b) + ' got ' + JSON.stringify(a));
  }
}

// A: 4 abutted — drag last left over previous → no overlap, 1–3 order kept
{
  const group = new Set(['4']);
  const before = [
    { id: '1', trackId: 'v1', startFrame: 0, durationFrames: 10 },
    { id: '2', trackId: 'v1', startFrame: 10, durationFrames: 10 },
    { id: '3', trackId: 'v1', startFrame: 20, durationFrames: 10 },
    { id: '4', trackId: 'v1', startFrame: 30, durationFrames: 10 },
  ];
  const originNon = nonDraggedOrder(before, 'v1', group);
  const after = simulateRealDrag(before, '4', 30, [29, 28, 27, 26, 25, 22, 20, 15, 10, 5], group, ['v1'], true);
  assertSame(nonDraggedOrder(after, 'v1', group), originNon, 'A non-dragged order');
  assertNoOverlap(after, 'v1', 'A');
  if (startsMap(after)['4'] !== 5) throw new Error('A drag not at 5 ' + JSON.stringify(startsMap(after)));
  console.log('A ok', startsMap(after));
}

// B: deep overlap to 0
{
  const group = new Set(['4']);
  const before = [
    { id: '1', trackId: 'v1', startFrame: 0, durationFrames: 10 },
    { id: '2', trackId: 'v1', startFrame: 10, durationFrames: 10 },
    { id: '3', trackId: 'v1', startFrame: 20, durationFrames: 10 },
    { id: '4', trackId: 'v1', startFrame: 30, durationFrames: 10 },
  ];
  const originNon = nonDraggedOrder(before, 'v1', group);
  const after = simulateRealDrag(before, '4', 30, [20, 10, 0], group, ['v1'], true);
  assertSame(nonDraggedOrder(after, 'v1', group), originNon, 'B non-dragged order');
  assertNoOverlap(after, 'v1', 'B');
  if (startsMap(after)['4'] !== 0) throw new Error('B drag not at 0');
  console.log('B ok', startsMap(after));
}

// C: linked A/V
{
  const group = new Set(['v4', 'a4']);
  const before = [
    { id: 'v1', trackId: 'v1', startFrame: 0, durationFrames: 10, kind: 'video' },
    { id: 'v2', trackId: 'v1', startFrame: 10, durationFrames: 10, kind: 'video' },
    { id: 'v3', trackId: 'v1', startFrame: 20, durationFrames: 10, kind: 'video' },
    { id: 'v4', trackId: 'v1', startFrame: 30, durationFrames: 10, kind: 'video' },
    { id: 'a1', trackId: 'a1', startFrame: 0, durationFrames: 10, kind: 'audio' },
    { id: 'a2', trackId: 'a1', startFrame: 10, durationFrames: 10, kind: 'audio' },
    { id: 'a3', trackId: 'a1', startFrame: 20, durationFrames: 10, kind: 'audio' },
    { id: 'a4', trackId: 'a1', startFrame: 30, durationFrames: 10, kind: 'audio' },
  ];
  const after = simulateRealDrag(before, 'v4', 30, [28, 25, 20, 12], group, ['v1', 'a1'], true);
  assertNoOverlap(after, 'v1', 'C-v');
  assertNoOverlap(after, 'a1', 'C-a');
  assertSame(nonDraggedOrder(after, 'v1', group), ['v1', 'v2', 'v3'], 'C v order');
  assertSame(nonDraggedOrder(after, 'a1', group), ['a1', 'a2', 'a3'], 'C a order');
  if (startsMap(after).v4 !== 12 || startsMap(after).a4 !== 12) {
    throw new Error('C linked desync ' + JSON.stringify(startsMap(after)));
  }
  console.log('C ok', startsMap(after));
}

// D: multi-select 3+4 left over 2
{
  const group = new Set(['3', '4']);
  const before = [
    { id: '1', trackId: 'v1', startFrame: 0, durationFrames: 10 },
    { id: '2', trackId: 'v1', startFrame: 10, durationFrames: 10 },
    { id: '3', trackId: 'v1', startFrame: 20, durationFrames: 10 },
    { id: '4', trackId: 'v1', startFrame: 30, durationFrames: 10 },
  ];
  const originNon = nonDraggedOrder(before, 'v1', group);
  let cur = before.map((c) => ({ ...c }));
  for (const t of [18, 15, 12, 8]) cur = moveClipOnly(cur, '3', t, group);
  cur = finishClipMove(cur, '3', 20, group, ['v1'], true);
  assertSame(nonDraggedOrder(cur, 'v1', group), originNon, 'D non-dragged order');
  assertNoOverlap(cur, 'v1', 'D');
  console.log('D ok', startsMap(cur));
}

// E: drag middle right over next
{
  const group = new Set(['2']);
  const before = [
    { id: '1', trackId: 'v1', startFrame: 0, durationFrames: 10 },
    { id: '2', trackId: 'v1', startFrame: 10, durationFrames: 10 },
    { id: '3', trackId: 'v1', startFrame: 20, durationFrames: 10 },
    { id: '4', trackId: 'v1', startFrame: 30, durationFrames: 10 },
  ];
  const after = simulateRealDrag(before, '2', 10, [12, 15, 18, 22], group, ['v1'], true);
  assertNoOverlap(after, 'v1', 'E');
  assertSame(nonDraggedOrder(after, 'v1', group), ['1', '3', '4'], 'E non-dragged order');
  if (startsMap(after)['1'] !== 0) throw new Error('E left clip should stay');
  console.log('E ok', startsMap(after));
}

// F: magnet OFF — overlaps allowed
{
  const group = new Set(['4']);
  const before = [
    { id: '1', trackId: 'v1', startFrame: 0, durationFrames: 10 },
    { id: '2', trackId: 'v1', startFrame: 10, durationFrames: 10 },
    { id: '3', trackId: 'v1', startFrame: 20, durationFrames: 10 },
    { id: '4', trackId: 'v1', startFrame: 30, durationFrames: 10 },
  ];
  const freeze = startsMap(before.filter((c) => c.id !== '4'));
  const after = simulateRealDrag(before, '4', 30, [20, 15], group, ['v1'], false);
  for (const id of Object.keys(freeze)) {
    if (startsMap(after)[id] !== freeze[id]) throw new Error('F moved ' + id);
  }
  console.log('F ok (magnet off free overlap)', startsMap(after));
}

console.log('ALL OVERLAP-FIT / NO-FLIP DRAG TESTS PASSED');
