/** Guided capture for Professional Clone (ElevenLabs-shaped local path). */
export const PRO_CLONE_TARGET_MINUTES = 12;
export const PRO_CLONE_MIN_SECONDS = 10 * 60; // hard floor before Start (pipeline needs ~10m after screening)
export const PRO_CLONE_SAMPLE_MIN_SECONDS = 4;

/** Spoken prompts - calm, varied, covers names/numbers/emotion for better adapters. */
export const PRO_CLONE_SCRIPTS: string[] = [
  'Every great tutorial starts with a clear voice people trust.',
  'Please speak naturally, the way you would explain this to a friend.',
  'My name is spoken clearly here, and so are product names like Unreal Engine and Hyper3D.',
  'Count slowly: one, two, three, four, five, six, seven, eight, nine, ten.',
  'Numbers matter too: twenty seven, one hundred forty, and version three point six.',
  'I am calm under pressure, even when the scene is still generating.',
  'Soft endings matter. Leave a little air after the last word.',
  'Questions keep the voice alive. Does this take sound like me?',
  'Excitement without shouting: that was a really clean extract.',
  'Now a longer thought: upload one reference image, extract each object, generate in max chain, refine the silhouettes, arrange against the JPEG, then export FBX for Blender and Unreal Engine.',
  'Whisper this line gently, as if the microphone is close.',
  'Project the next line a bit more, like you are talking across a quiet room.',
  'Brand words: CueTwin, Athian Games, World Labs, Gaussian splat, F B X.',
  'I reject clipped audio, fans, and busy rooms. Quiet input makes a professional clone.',
  'Closing line: this recording is for my local professional voice clone, trained only on my computer.',
];

export function totalSampleSeconds(files: Array<{ seconds?: number }>): number {
  return files.reduce((sum, file) => sum + (Number(file.seconds) > 0 ? Number(file.seconds) : 0), 0);
}

export function formatMinutes(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function captureProgress(seconds: number): number {
  return Math.max(0, Math.min(100, (seconds / (PRO_CLONE_TARGET_MINUTES * 60)) * 100));
}

export function nextScriptIndex(filesLength: number): number {
  if (filesLength <= 0) return 0;
  return filesLength % PRO_CLONE_SCRIPTS.length;
}
