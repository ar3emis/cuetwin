export type PictureRange = {
  id: string; url: string; start: number; duration: number; trim: number;
  rate: number; freeze?: boolean; movingDuration?: number;
};
type Slot = {
  video: HTMLVideoElement; clip: PictureRange | null; version: number;
  decoded: number | null; ready: boolean; job: Promise<void> | null;
};

// A hold stays in the same decoder; the saved timeline remains separate clips.
export function mergePictureHolds(clips: PictureRange[]) {
  const result: PictureRange[] = [];
  for (const clip of clips) {
    const previous = result.at(-1);
    if (previous && !previous.freeze && clip.freeze && clip.url === previous.url &&
        clip.start === previous.start + previous.duration &&
        Math.abs(clip.trim - (previous.trim + (previous.movingDuration ?? previous.duration) * previous.rate - 1)) < 2) {
      previous.movingDuration ??= previous.duration;
      previous.duration += clip.duration;
    } else result.push({ ...clip });
  }
  return result;
}

export class ContinuousVideo {
  private slots: Slot[];
  private ranges: PictureRange[] = [];
  private active: Slot | null = null;
  private serial = 0;
  private pending = false;
  private pendingClipId = '';
  private frame = 0;
  private playing = false;
  private fps = 30;
  private disposed = false;
  private rangeKey = '';
  constructor(videos: HTMLVideoElement[], private canvas: HTMLCanvasElement,
    private buffer: (waiting: boolean) => void, private error: (message: string) => void) {
    this.slots = videos.map(video => {
      video.muted = true; video.volume = 0; video.preload = 'auto';
      const slot: Slot = { video, clip: null, version: 0, decoded: null, ready: false, job: null };
      const decoded = (_now: number, metadata: VideoFrameCallbackMetadata) => {
        if (this.disposed) return;
        slot.decoded = metadata.mediaTime;
        if (slot === this.active && !this.pending) this.paint(slot);
        video.requestVideoFrameCallback(decoded);
      };
      video.requestVideoFrameCallback(decoded);
      return slot;
    });
  }
  setRanges(clips: PictureRange[], fps: number) {
    const key = JSON.stringify([fps, clips]);
    if (key === this.rangeKey) return;
    this.rangeKey = key;
    this.serial++; this.fps = fps; this.ranges = mergePictureHolds(clips);
    this.pending = false; this.active = null;
    this.buffer(false);
    for (const slot of this.slots) { slot.video.pause(); slot.version++; slot.clip = null; slot.ready = false; }
    // Do not clear the canvas while a new section loads.
  }
  private clipAt(frame: number) { return this.ranges.find(c => frame >= c.start && frame < c.start + c.duration); }
  private frozen(c: PictureRange, frame = this.frame) {
    return c.freeze || frame - c.start >= (c.movingDuration ?? c.duration);
  }
  private sourceTime(c: PictureRange, frame: number) {
    return (c.trim + (c.freeze ? 0 : Math.max(0, Math.min((c.movingDuration ?? c.duration) - 1, frame - c.start)) * c.rate)) / this.fps;
  }
  private paint(slot: Slot) {
    const c = this.clipAt(this.frame), v = slot.video;
    if (!c || slot.clip?.id !== c.id || v.seeking || slot.decoded === null || v.readyState < 2) return false;
    const target = this.sourceTime(c, this.frame);
    const tolerance = this.frozen(c) ? 1.5 / this.fps : Math.max(.16, c.rate * .08);
    if (Math.abs(slot.decoded - target) > tolerance) return false;
    // Reject frames outside the selected source range, including a later window.
    if (slot.decoded < c.trim / this.fps - 1 / this.fps ||
        slot.decoded > this.sourceTime(c, c.start + (c.movingDuration ?? c.duration) - 1) + 1 / this.fps) return false;
    const ctx = this.canvas.getContext('2d');
    if (!ctx || !v.videoWidth || !v.videoHeight) return false;
    const scale = Math.max(this.canvas.width / v.videoWidth, this.canvas.height / v.videoHeight);
    const w = v.videoWidth * scale, h = v.videoHeight * scale;
    ctx.drawImage(v, (this.canvas.width - w) / 2, (this.canvas.height - h) / 2, w, h);
    return true;
  }
  private ready(slot: Slot, version: number, check: () => boolean) {
    return new Promise<void>((resolve, reject) => {
      const deadline = performance.now() + 4000;
      const poll = () => {
        if (this.disposed || slot.version !== version) { resolve(); return; }
        if (slot.video.error) { reject(new Error('Could not decode this recording')); return; }
        if (check()) { resolve(); return; }
        if (performance.now() >= deadline) { reject(new Error('Recording is not responding')); return; }
        setTimeout(poll, 16);
      };
      poll();
    });
  }
  private async decodedSeek(slot: Slot, target: number) {
    const v = slot.video, version = slot.version;
    if (!v.seeking && v.readyState >= 2 && Math.abs(v.currentTime - target) <= .5 / this.fps) {
      slot.decoded = v.currentTime; return;
    }
    if (Math.abs(v.currentTime - target) > .5 / this.fps) v.currentTime = target;
    // Read state, not an event that may already have fired. Hidden/paused
    // decoders also need no compositor callback to supply a drawable frame.
    await this.ready(slot, version, () => !v.seeking && v.readyState >= 2 && Math.abs(v.currentTime - target) <= .5 / this.fps);
    if (slot.version === version) slot.decoded = v.currentTime;
  }
  private prepare(slot: Slot, c: PictureRange, frame: number) {
    if (slot.clip?.id === c.id && slot.job) return slot.job;
    const version = ++slot.version; slot.clip = c; slot.ready = false;
    const job = (async () => {
      const v = slot.video; v.pause();
      const url = new URL(c.url, document.baseURI).href;
      if (v.src !== url) {
        slot.decoded = null; v.src = url;
        v.load(); await this.ready(slot, version, () => v.readyState >= 1);
      }
      if (slot.version !== version) return;
      v.playbackRate = c.rate;
      await this.decodedSeek(slot, this.sourceTime(c, frame));
      if (slot.version === version) slot.ready = true;
    })();
    slot.job = job;
    job.finally(() => { if (slot.version === version) slot.job = null; }).catch(() => {});
    return job;
  }
  private prefetch(c: PictureRange) {
    const next = this.ranges.slice(this.ranges.indexOf(c) + 1, this.ranges.indexOf(c) + 3);
    const reserved = new Set([this.active]);
    for (const n of next) {
      const slot = this.slots.find(s => s.clip?.id === n.id) ||
        this.slots.find(s => !reserved.has(s) && !next.some(q => q.id === s.clip?.id));
      if (!slot) continue;
      reserved.add(slot);
      if (slot.clip?.id !== n.id) this.prepare(slot, n, n.start).catch(() => {});
    }
  }
  async update(frame: number, playing: boolean) {
    this.frame = frame; this.playing = playing;
    const c = this.clipAt(frame);
    if (!c || this.disposed) { this.slots.forEach(s => s.video.pause()); return; }
    if (this.pending) {
      if (this.pendingClipId === c.id) return;
      this.serial++; this.pending = false;
    }
    if (this.active?.clip?.id === c.id && this.active.ready && !this.active.video.seeking &&
        this.active.decoded !== null && Math.abs(this.active.video.currentTime - this.sourceTime(c, frame)) <
          (this.frozen(c) ? 1.5 / this.fps : playing ? Math.max(.5, c.rate * .25) : .5 / this.fps)) {
      if (playing && !this.frozen(c)) {
        if (this.active.video.paused) void this.active.video.play().catch(e => this.error(String(e)));
      } else this.active.video.pause();
      this.paint(this.active); return;
    }
    const token = ++this.serial; this.pending = true; this.pendingClipId = c.id;
    this.slots.forEach(s => s.video.pause());
    const slot = this.slots.find(s => s.clip?.id === c.id) || this.slots.find(s => s !== this.active)!;
    // Pictures catch up to the audio clock; seeking must never stop narration.
    const cold = !slot.ready || slot.clip?.id !== c.id || slot.decoded === null ||
      Math.abs(slot.decoded - this.sourceTime(c, frame)) > 1.5 / this.fps;
    if (cold && !playing) this.buffer(true);
    try {
      if (!slot.ready || slot.clip?.id !== c.id) await this.prepare(slot, c, frame);
      if (token !== this.serial || this.disposed) return;
      await this.decodedSeek(slot, this.sourceTime(c, this.frame));
      if (token !== this.serial || this.disposed) return;
      this.active = slot; this.pending = false;
      // During playback the audio clock can advance while a cold seek finishes.
      // Keep the last picture and catch up next tick; this is not an audio error.
      if (!this.paint(slot) && !this.playing) throw new Error('Decoded frame does not match the selected cut');
      this.buffer(false);
      if (this.playing && !this.frozen(c)) await slot.video.play();
      this.prefetch(c);
    } catch (e) {
      if (token === this.serial) { this.pending = false; this.buffer(false); this.error(String(e)); }
    }
  }
  pause() { this.playing = false; this.slots.forEach(s => s.video.pause()); }
  dispose() { this.disposed = true; this.serial++; this.pause(); this.buffer(false); }
}
