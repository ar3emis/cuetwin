/**
 * Shared browser-side audio capture helpers.
 *
 * Both the voice-over recorder and the chat dictation button record through
 * MediaRecorder and hand the result to the main process, so the container
 * choice and the base64 encoding live here rather than in each component.
 */

/** Pick the best container the browser will actually give us. */
export function pickAudioMimeType(): { mimeType?: string; extension: string } {
  const candidates: Array<{ mimeType: string; extension: string }> = [
    { mimeType: 'audio/webm;codecs=opus', extension: 'webm' },
    { mimeType: 'audio/webm', extension: 'webm' },
    { mimeType: 'audio/ogg;codecs=opus', extension: 'ogg' },
    { mimeType: 'audio/mp4', extension: 'm4a' },
  ];
  for (const c of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(c.mimeType)) return c;
  }
  return { extension: 'webm' };
}

/**
 * The IPC bridge only carries structured-cloneable data, so a recording blob
 * crosses as base64. Encoded in chunks - spreading a multi-megabyte Uint8Array
 * into String.fromCharCode in one call overflows the argument stack.
 */
export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}
