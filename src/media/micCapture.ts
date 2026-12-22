/** Shared microphone constraints so voiceover and dictation do not auto-pump. */

export const VOICE_MIC_AUDIO: MediaTrackConstraints = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: false,
  channelCount: 1,
};

/**
 * Route a live mic through a slow compressor so the first word cannot slam
 * louder than the rest. Browser auto-gain is what used to do that: it starts
 * wide open, then ducks after it hears you.
 */
export function levelLiveMic(
  context: AudioContext,
  stream: MediaStream,
): { stream: MediaStream; analyser: AnalyserNode } {
  const source = context.createMediaStreamSource(stream);
  const analyser = context.createAnalyser();
  analyser.fftSize = 512;
  analyser.smoothingTimeConstant = 0.72;
  source.connect(analyser);

  const compressor = context.createDynamicsCompressor();
  compressor.threshold.value = -22;
  compressor.knee.value = 10;
  compressor.ratio.value = 2.8;
  compressor.attack.value = 0.04;
  compressor.release.value = 0.25;

  const limiter = context.createDynamicsCompressor();
  limiter.threshold.value = -2.5;
  limiter.knee.value = 0.5;
  limiter.ratio.value = 12;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.08;

  const dest = context.createMediaStreamDestination();
  source.connect(compressor);
  compressor.connect(limiter);
  limiter.connect(dest);
  return { stream: dest.stream, analyser };
}
