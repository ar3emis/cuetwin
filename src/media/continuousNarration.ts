type NarrationSection = { audio: string; duration: number; audioClips?: Array<{ start: number; trim: number; duration: number; volume: number }> };

/** One sample clock across section boundaries; pictures never pause this clock. */
export class ContinuousNarration {
  private context = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
  private buffers: Array<AudioBuffer | undefined> = [];
  private loads: Promise<void>[] = [];
  private starts: number[] = [];
  private nodes: Array<{ source: AudioBufferSourceNode; gain: GainNode; start: number; end: number }> = [];
  private scheduled = new Set<string>();
  private anchorTime = 0;
  private anchorPosition = 0;
  private running = false;
  private generation = 0;
  constructor(private sections: NarrationSection[], private error: (e: unknown) => void) {
    let offset = 0;
    this.starts = sections.map(s => { const start = offset; offset += s.duration; return start; });
    // Fetch/decode before the boundary, not when the transport reaches it.
    this.loads = sections.map((s, i) => fetch(s.audio).then(async r => {
      if (!r.ok) throw new Error('Could not load narration');
      this.buffers[i] = await this.context.decodeAudioData(await r.arrayBuffer());
      if (this.running) this.schedule(i);
    }));
    this.loads.forEach(p => p.catch(error));
  }
  async ready(index: number) { await this.loads[index]; }
  position(index: number) {
    return this.anchorPosition + (this.running ? Math.max(0, this.context.currentTime - this.anchorTime) : 0) - this.starts[index];
  }
  get activeSources() {
    const now = this.context.currentTime;
    return this.running ? this.nodes.filter(n => n.start <= now && n.end > now).length : 0;
  }
  private schedule(i: number) {
    const buffer = this.buffers[i];
    if (!buffer) return;
    const clips = this.sections[i].audioClips ?? [{ start: 0, trim: 0, duration: this.sections[i].duration, volume: 1 }];
    clips.forEach((clip, j) => {
    const key = `${i}:${j}`;
    if (this.scheduled.has(key)) return;
    const start = this.starts[i] + clip.start;
    const elapsed = this.anchorPosition + Math.max(0, this.context.currentTime - this.anchorTime);
    const offset = Math.max(0, elapsed - start);
    const duration = Math.min(buffer.duration - clip.trim, clip.duration, this.sections[i].duration - clip.start) - offset;
    if (duration <= 0) return;
    const when = Math.max(this.context.currentTime, this.anchorTime + Math.max(0, start - this.anchorPosition));
    const source = this.context.createBufferSource(), gain = this.context.createGain();
    source.buffer = buffer; source.connect(gain); gain.connect(this.context.destination);
    const edge = Math.min(.005, duration / 2);
    gain.gain.setValueAtTime(0, when);
    gain.gain.linearRampToValueAtTime(clip.volume, when + edge);
    gain.gain.setValueAtTime(clip.volume, when + duration - edge);
    gain.gain.linearRampToValueAtTime(0, when + duration);
    source.addEventListener('ended', () => { source.disconnect(); gain.disconnect(); }, { once: true });
    source.start(when, clip.trim + offset, duration);
    this.nodes.push({ source, gain, start: when, end: when + duration }); this.scheduled.add(key);
    });
  }
  async play(index: number, time: number) {
    const generation = ++this.generation;
    await this.context.resume();
    await this.ready(index);
    if (index + 1 < this.sections.length) await this.ready(index + 1);
    if (generation !== this.generation) return;
    this.stopNodes();
    this.anchorPosition = this.starts[index] + time;
    this.anchorTime = this.context.currentTime + .01;
    this.running = true;
    this.sections.forEach((_, i) => this.schedule(i));
  }
  private stopNodes() {
    const now = this.context.currentTime;
    for (const { source, gain } of this.nodes) {
      gain.gain.cancelScheduledValues(now);
      gain.gain.setValueAtTime(gain.gain.value, now);
      gain.gain.linearRampToValueAtTime(0, now + .005);
      try { source.stop(now + .005); } catch { /* ended */ }
    }
    this.nodes = []; this.scheduled.clear();
  }
  pause() {
    this.generation++;
    if (this.running) this.anchorPosition += Math.max(0, this.context.currentTime - this.anchorTime);
    this.running = false; this.stopNodes();
  }
}
