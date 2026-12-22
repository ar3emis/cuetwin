/**
 * Live / Saving... takes, tracked outside React so a tab switch or hydrate
 * cannot drop the folder the user had open when they pressed Record.
 *
 * No DOM here - projectStore heals snapshots against this registry, and the
 * recorder writes into it as the capture starts.
 */

export type InflightStatus = 'recording' | 'saving';

export interface InflightRecording {
  captureId: string;
  projectPath: string;
  name: string;
  sourceName: string;
  partPath?: string;
  status: InflightStatus;
  /** Media-bin asset id while a placeholder is showing. */
  assetId?: string;
  /**
   * Media-bin folder the take landed in at record start. Stop / Saving... /
   * reattach must not move the card to whichever folder is selected later.
   */
  folderId?: string | null;
}

const inflightRecordings = new Map<string, InflightRecording>();

export function registerInflight(info: InflightRecording): void {
  const prev = inflightRecordings.get(info.captureId);
  inflightRecordings.set(info.captureId, {
    ...prev,
    ...info,
    folderId: info.folderId !== undefined ? info.folderId : prev?.folderId ?? null,
  });
}

export function updateInflight(
  captureId: string,
  patch: Partial<Omit<InflightRecording, 'captureId'>>,
): InflightRecording | undefined {
  const cur = inflightRecordings.get(captureId);
  if (!cur) return undefined;
  const next = { ...cur, ...patch, captureId };
  inflightRecordings.set(captureId, next);
  return next;
}

export function clearInflight(captureId: string): void {
  inflightRecordings.delete(captureId);
}

export function getInflight(captureId: string): InflightRecording | undefined {
  return inflightRecordings.get(captureId);
}

export function listInflightForProject(projectPath: string): InflightRecording[] {
  const key = (projectPath || '').toLowerCase();
  return [...inflightRecordings.values()].filter(
    (r) => (r.projectPath || '').toLowerCase() === key,
  );
}

export function listAllInflight(): InflightRecording[] {
  return [...inflightRecordings.values()];
}

export function isLiveInflightCapture(captureId?: string | null): boolean {
  return !!(captureId && inflightRecordings.has(captureId));
}

const discardedCaptureIds = new Set<string>();

export function discardInflightCapture(captureId?: string | null): void {
  const id = String(captureId || '');
  if (!id) return;
  discardedCaptureIds.add(id);
  inflightRecordings.delete(id);
}

export function isDiscardedCapture(captureId?: string | null): boolean {
  return !!(captureId && discardedCaptureIds.has(captureId));
}

export function resetInflightForTests(): void {
  inflightRecordings.clear();
  discardedCaptureIds.clear();
}

/**
 * Folder a recording card belongs in.
 *
 * Once a placeholder exists, keep its folder even if the media-bin selection
 * later becomes All / Videos / another folder (or hydrate resets it to null).
 * New takes use the inflight pin from Record, then the folder open at start.
 */
export function pinRecordingFolderId(opts: {
  existingFolderId?: string | null;
  hasExisting?: boolean;
  inflightFolderId?: string | null;
  selectedFolderId?: string | null;
  knownFolderIds?: Iterable<string>;
}): string | null {
  let folderId: string | null;
  if (opts.hasExisting) {
    folderId = opts.existingFolderId ?? null;
  } else if (opts.inflightFolderId !== undefined && opts.inflightFolderId !== null) {
    folderId = opts.inflightFolderId;
  } else if (opts.inflightFolderId === null) {
    folderId = null;
  } else {
    folderId = opts.selectedFolderId ?? null;
  }

  if (folderId && opts.knownFolderIds) {
    const known = opts.knownFolderIds instanceof Set
      ? opts.knownFolderIds
      : new Set(opts.knownFolderIds);
    if (known.size > 0 && !known.has(folderId)) {
      folderId = opts.hasExisting ? null : (opts.selectedFolderId ?? null);
      if (folderId && !known.has(folderId)) folderId = null;
    }
  }
  return folderId ?? null;
}
