/**
 * A second Generate/Regenerate of the same take must replace the first.
 * The GPU still finishes the in-flight chunk, but the UI must not look
 * like this take is waiting in a queue behind the job we just cancelled.
 */

function isTerminalStatus(status) {
  return status === 'cancelled' || status === 'done' || status === 'error';
}

function isActiveStatus(status) {
  return ['queued', 'starting', 'generating', 'placing'].includes(String(status || ''));
}

/**
 * Drop updates from a superseded job so "Cancelled." cannot replace the
 * take that is already regenerating.
 */
function shouldApplyJobEvent(current, incoming) {
  if (!current || !current.id || !incoming || incoming.id === current.id) return true;
  if (isTerminalStatus(incoming.status) && isActiveStatus(current.status)) return false;
  const currentStarted = Number(current.startedAt) || 0;
  const incomingStarted = Number(incoming.startedAt) || 0;
  if (incomingStarted && currentStarted && incomingStarted < currentStarted) return false;
  return true;
}

function engineWaitStatusMessage(job, otherUnfinishedCount) {
  if (otherUnfinishedCount > 0) return 'Queued on the voice engine...';
  return job?.replaceClipId ? 'Stopping the previous take...' : 'Starting...';
}

/** True once every engine chunk has been written onto the timeline. */
function shouldFinishAfterStream(job, status) {
  if (!job || job.streamChunks === false || job.requireFinalVerification || status?.require_final_verification
      || status?.status === 'error' || status?.status === 'cancelled') return false;
  const total = Number(status?.chunks_total || job.chunksTotal || 0);
  const streamed = Number(job.streamedChunks || 0);
  return total > 0 && streamed >= total;
}

/** A segment remains generating until its read-back checks finish. */
function engineGenerationLabel(status) {
  const total = Math.max(0, Number(status?.chunks_total) || 0);
  if (!total) return 'Generating speech...';
  const done = Math.max(0, Number(status?.chunks_done) || 0);
  const active = Number.isFinite(status?.active_chunk) ? status.active_chunk : done;
  const segment = Math.min(total, Math.max(1, active + 1));
  return `Generating segment ${segment}/${total}...`;
}

function generatingProgressLabel(job) {
  const msg = String(job?.statusMessage || '');
  if (!/checking/i.test(msg) && /timeline|audio track|Line \d+ of|queued|starting|stopping|still |generating segment/i.test(msg)) return msg;
  return engineGenerationLabel({ chunks_total: job?.chunksTotal, chunks_done: job?.chunksDone });
}

module.exports = {
  isTerminalStatus,
  isActiveStatus,
  shouldApplyJobEvent,
  engineWaitStatusMessage,
  shouldFinishAfterStream,
  generatingProgressLabel,
  engineGenerationLabel,
};
