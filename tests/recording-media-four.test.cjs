/**
 * Lightweight regression checks for the four recording/media fixes.
 * Run: node tests/recording-media-four.test.cjs
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const root = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
const store = fs.readFileSync(path.join(root, 'src/store/projectStore.ts'), 'utf8');
const ml = fs.readFileSync(path.join(root, 'src/components/MediaLibrary.tsx'), 'utf8');
const preview = fs.readFileSync(path.join(root, 'src/components/PreviewPanel.tsx'), 'utf8');
const capture = fs.readFileSync(path.join(root, 'electron/capture.cjs'), 'utf8');
const screen = fs.readFileSync(path.join(root, 'src/media/screenCapture.ts'), 'utf8');

// 1) Duplicate labels
assert.ok(!app.includes('(recording)'), 'placeholder must not append (recording)');
assert.ok(app.includes('takeLabel'), 'Record uses takeLabel from source');
assert.ok(!preview.includes('${rec.sourceName}'), 'viewport must not stack sourceName under Recording');
assert.ok(ml.includes("? 'Recording'"), 'thumb status uses single Recording label');
assert.ok(ml.includes("asset.recordingStatus ? '' : asset.kind"), 'card kind line suppressed while live');

// 2) Live thumb folder
assert.ok(store.includes('selectedMediaFolderId'), 'store tracks selected media folder');
assert.ok(app.includes('pinRecordingFolderId'), 'placeholder pins folder from record start');
assert.ok(app.includes('store.selectedMediaFolderId'), 'placeholder uses selectedMediaFolderId');
assert.ok(ml.includes('setSelectedMediaFolderId(folderId)'), 'MediaLibrary syncs folder selection');

// 3) Per-project folders
assert.ok(app.includes('createEmptyProjectSnapshot') || /emptyProjectSnapshot[\s\S]*?mediaFolders:\s*\[\]/.test(app), 'blank snapshot clears mediaFolders');
assert.ok(app.includes('key={`${activeTabId}:${projectPath}`}'), 'MediaLibrary remounts per project tab and path');
assert.ok(store.includes('selectedMediaFolderId: null'), 'hydrate resets selected folder');

// 4) OBS-fast finalize: rename the spill file. Never remux or decode on Stop.
assert.ok(screen.includes('video/mp4;codecs=avc1'), 'prefer mp4/h264 MediaRecorder');
assert.ok(capture.includes('Never remux'), 'stop path must not remux');
assert.ok(capture.includes('decode the whole take'), 'stop path must not decode for duration');
assert.ok(!/media\.probe/.test(capture), 'stop path must not probe/decode the take');
assert.ok(!/remuxCopyArgs/.test(capture), 'stop path must not remux');
assert.ok(!/ffmpegArgsFor/.test(capture), 'stop path must not re-encode');
assert.ok(!/Converting the recording/.test(capture), 'no converting progress on stop path');
assert.ok(capture.includes('durationSeconds'), 'finish uses recorder wall-clock duration');
const recCtrl = fs.readFileSync(path.join(root, 'src/media/recorderController.ts'), 'utf8');
assert.ok(recCtrl.includes('durationSeconds: elapsedSec'), 'renderer passes wall-clock duration on stop');

console.log('recording-media-four.test.cjs OK');
