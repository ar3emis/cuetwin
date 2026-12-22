/**
 * Recording cards must stay in the media-bin folder selected at Record,
 * including through Stop → Saving… and a tab hydrate.
 * Run: node --test tests/recording-folder-pin.test.cjs
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('fs');
const path = require('path');
const { buildSync } = require('esbuild');

const root = path.join(__dirname, '..');

const bundled = buildSync({
  stdin: {
    contents: `
      export * from ${JSON.stringify('./src/media/inflightRecordings.ts')};
      export {
        healProjectSnapshot,
        useProjectStore,
        isDismissedRecording,
        normalizeMediaPath,
      } from ${JSON.stringify('./src/store/projectStore.ts')};
    `,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
});
const compiled = new Module(path.join(root, 'tests/recording-folder-pin.bundle.cjs'), module);
compiled.filename = path.join(root, 'tests/recording-folder-pin.bundle.cjs');
compiled._compile(bundled.outputFiles[0].text, compiled.filename);
const {
  pinRecordingFolderId,
  registerInflight,
  resetInflightForTests,
  isDiscardedCapture,
  healProjectSnapshot,
  useProjectStore,
  isDismissedRecording,
  normalizeMediaPath,
} = compiled.exports;
const app = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
const ml = fs.readFileSync(path.join(root, 'src/components/MediaLibrary.tsx'), 'utf8');
const rec = fs.readFileSync(path.join(root, 'src/media/recorderController.ts'), 'utf8');
const cap = fs.readFileSync(path.join(root, 'electron/capture.cjs'), 'utf8');

test('pin keeps an existing placeholder folder even if selection is now null', () => {
  const folderId = pinRecordingFolderId({
    hasExisting: true,
    existingFolderId: 'folder-takes',
    inflightFolderId: 'folder-takes',
    selectedFolderId: null,
    knownFolderIds: ['folder-takes'],
  });
  assert.equal(folderId, 'folder-takes');
});

test('pin uses inflight folder for a new card when selection moved', () => {
  const folderId = pinRecordingFolderId({
    hasExisting: false,
    inflightFolderId: 'folder-takes',
    selectedFolderId: null,
    knownFolderIds: ['folder-takes'],
  });
  assert.equal(folderId, 'folder-takes');
});

test('pin stays at library root when that is what Record used', () => {
  const folderId = pinRecordingFolderId({
    hasExisting: true,
    existingFolderId: null,
    inflightFolderId: null,
    selectedFolderId: 'folder-takes',
    knownFolderIds: ['folder-takes'],
  });
  assert.equal(folderId, null);
});

test('heal keeps a live Saving… placeholder that is still inflight', () => {
  resetInflightForTests();
  registerInflight({
    captureId: 'live-1',
    projectPath: 'C:/proj/p.cuetwin.json',
    name: 'Take',
    sourceName: 'Take',
    status: 'saving',
    folderId: 'folder-takes',
  });
  const { snapshot, healed } = healProjectSnapshot({
    version: 1,
    savedAt: 1,
    settings: { fps: 30, width: 1920, height: 1080, plan: 'free' },
    assets: [
      {
        id: 'card',
        name: 'Take',
        kind: 'video',
        url: '',
        path: '',
        durationFrames: 1,
        hasAudio: true,
        probed: false,
        thumbColor: '#f00',
        recordingStatus: 'saving',
        captureId: 'live-1',
        folderId: 'folder-takes',
      },
    ],
    mediaFolders: [{ id: 'folder-takes', name: 'Takes', parentId: null, order: 0 }],
    tracks: [{ id: 'v', name: 'V1', kind: 'video', locked: false, muted: false }],
    clips: [],
    transitions: [],
    playhead: 0,
    zoom: 1,
  });
  assert.equal(healed, false);
  assert.equal(snapshot.assets.length, 1);
  assert.equal(snapshot.assets[0].folderId, 'folder-takes');
  resetInflightForTests();
});

test('heal still strips a stuck placeholder with no live capture', () => {
  resetInflightForTests();
  const { snapshot, healed } = healProjectSnapshot({
    version: 1,
    savedAt: 1,
    settings: { fps: 30, width: 1920, height: 1080, plan: 'free' },
    assets: [
      {
        id: 'stuck',
        name: 'Take',
        kind: 'video',
        url: '',
        path: '',
        durationFrames: 1,
        hasAudio: true,
        probed: false,
        thumbColor: '#f00',
        recordingStatus: 'saving',
        captureId: 'dead-1',
      },
    ],
    tracks: [{ id: 'v', name: 'V1', kind: 'video', locked: false, muted: false }],
    clips: [],
    transitions: [],
    playhead: 0,
    zoom: 1,
  });
  assert.equal(healed, true);
  assert.equal(snapshot.assets.length, 0);
});

test('App pins folder instead of rewriting it on every Saving… upsert', () => {
  assert.match(app, /pinRecordingFolderId/);
  assert.match(app, /hasExisting: !!existingAsset/);
  assert.doesNotMatch(
    app,
    /store\.updateAsset\(existing,[\s\S]{0,200}folderId/,
    'must not patch folderId onto an existing live card',
  );
  assert.match(app, /toggleRecording\(settings, activeProjectPath\(\), takeLabel, folderId\)/);
});

test('media library restores the open folder and locate prefers it', () => {
  assert.match(ml, /cuetwin_media_view:/);
  assert.match(ml, /if \(asset\.folderId\) setViewId\(asset\.folderId\)/);
  assert.match(ml, /selectedMediaFolderId/);
});

test('capture sidecar remembers the media-bin folder', () => {
  assert.match(rec, /folderId: folderId \?\? null/);
  assert.match(cap, /folderId: folderId \|\| null/);
  assert.match(cap, /folderId: meta\.folderId \|\| null/);
});

test('removing a take remembers it so disk scan cannot resurrect it', () => {
  resetInflightForTests();
  const store = useProjectStore;
  store.getState().hydrate({
    version: 1,
    savedAt: 1,
    settings: { fps: 30, width: 1920, height: 1080, plan: 'free' },
    assets: [
      {
        id: 'rec-1',
        name: 'Take.mp4',
        kind: 'video',
        url: 'file:///C:/proj/recordings/cam-1.mp4',
        path: 'C:\\proj\\recordings\\cam-1.mp4',
        durationFrames: 30,
        hasAudio: true,
        probed: true,
        thumbColor: '#fff',
        captureId: 'cam-1',
      },
    ],
    tracks: [{ id: 'v', name: 'V1', kind: 'video', locked: false, muted: false }],
    clips: [
      {
        id: 'c1',
        kind: 'video',
        trackId: 'v',
        name: 'Take',
        startFrame: 0,
        durationFrames: 30,
        trimBefore: 0,
        volume: 1,
        assetId: 'rec-1',
        src: 'file:///C:/proj/recordings/cam-1.mp4',
      },
    ],
    transitions: [],
    playhead: 0,
    zoom: 1,
  });
  store.getState().removeAssets(['rec-1']);
  const s = store.getState();
  assert.equal(s.assets.length, 0);
  assert.equal(s.clips.length, 0);
  assert.ok(s.dismissedCaptureIds.includes('cam-1'));
  assert.ok(
    s.dismissedMediaPaths.some((p) => p.includes('cam-1.mp4')),
    s.dismissedMediaPaths.join(','),
  );
  assert.equal(isDiscardedCapture('cam-1'), true);
  assert.equal(
    isDismissedRecording(s.dismissedMediaPaths, s.dismissedCaptureIds, {
      path: 'C:/proj/recordings/cam-1.mp4',
      captureId: 'cam-1',
      name: 'cam-1.mp4',
    }),
    true,
  );
  assert.equal(
    isDismissedRecording(s.dismissedMediaPaths, s.dismissedCaptureIds, {
      path: 'C:/proj/recordings/cam-1.mp4',
      name: 'cam-1.mp4',
    }),
    true,
  );
  assert.equal(normalizeMediaPath('C:\\proj\\recordings\\cam-1.mp4').includes('cam-1.mp4'), true);
});

test('App skips dismissed takes on adopt and disk reconcile', () => {
  assert.match(app, /takeWasRemoved/);
  assert.match(app, /isDismissedRecording/);
  assert.match(app, /forgetCaptureRefs/);
});
