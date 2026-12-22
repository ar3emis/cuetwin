const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const scratch = require('../electron/renderScratch.cjs');

const GB = 1024 ** 3;
const win = { skip: process.platform !== 'win32' && 'drive letters are Windows-only' };

/** A 4K60 timeline of `seconds`, exported at a fixed bitrate like the Export dialog's default. */
function payload(seconds, extra = {}) {
  return {
    width: 3840, height: 2160, fps: 60, videoBitrateMbps: 60, audioBitrateK: 320,
    clips: [{ kind: 'video', timelineStartSeconds: 0, durationSeconds: seconds, playbackRate: 1 }],
    ...extra,
  };
}

/** Fake volumes: { 'G:\\': { free, total } } looked up by drive. */
function fakeSpace(volumes) {
  return (dir) => volumes[scratch.volumeOf(dir)] || null;
}

function drives(volumes) {
  return Object.entries(volumes).map(([root, v]) => ({ root, format: 'NTFS', free: v.free, total: v.total }));
}

test('the estimate covers about three pictures of scratch and one for the output', () => {
  const est = scratch.estimateExport(payload(600));
  assert.equal(est.seconds, 600);
  // 60 Mbps for 10 minutes is 4.5 GB; 10% over for rate overshoot.
  assert.ok(est.picture > 4.5e9 && est.picture < 5.2e9, `picture ${est.picture}`);
  assert.ok(est.scratch > est.picture * 3, 'segments + joined + titled copy');
  assert.ok(est.output > est.picture && est.output < est.picture * 1.05);
});

test('the programme ends at the last clip, title or still, after speed changes', () => {
  assert.equal(scratch.programmeSeconds({ fps: 30, clips: [{ timelineStartSeconds: 10, durationSeconds: 20, playbackRate: 2 }] }), 20);
  assert.equal(scratch.programmeSeconds({ fps: 30, clips: [], overlays: [{ startFrame: 900, durationFrames: 300 }] }), 40);
  assert.equal(scratch.programmeSeconds({ fps: 30, clips: [], imageOverlays: [{ startSeconds: 50, durationSeconds: 5 }] }), 55);
});

test('constant quality is guessed from bits per pixel, ProRes from its fixed rate', () => {
  const q70 = scratch.estimateExport(payload(60, { videoBitrateMbps: undefined, quality: 70 })).picture;
  const q90 = scratch.estimateExport(payload(60, { videoBitrateMbps: undefined, quality: 90 })).picture;
  const prores = scratch.estimateExport(payload(60, { videoBitrateMbps: undefined, videoCodec: 'prores' })).picture;
  assert.ok(q90 > q70, 'higher quality, bigger guess');
  assert.ok(prores > q90 * 5, 'ProRes is far bigger than H.264');
});

test('scratch goes to the output drive when it has room for the work and the file', win, async () => {
  const volumes = { 'C:\\': { free: 200 * GB, total: 500 * GB }, 'G:\\': { free: 400 * GB, total: 1000 * GB } };
  const pick = await scratch.chooseWorkBase({
    key: 'job-roomy', folder: 'job-roomy', payload: payload(600), preferred: 'C:\\Users\\x\\AppData\\Roaming\\CueTwin',
    outputPath: 'G:\\Video\\out.mp4', drives: drives(volumes), space: fakeSpace(volumes),
  });
  scratch.release('job-roomy');
  assert.equal(pick.ok, true);
  assert.equal(pick.baseDir, 'G:\\CueTwin');
  assert.equal(pick.note, '');
});

test('2026-10-08: C: and the output drive nearly full sends the work to the emptiest drive', win, async () => {
  // The day three 4K exports filled C: in the title pass.
  const volumes = {
    'C:\\': { free: 7.5 * GB, total: 885 * GB },
    'G:\\': { free: 9.1 * GB, total: 991 * GB },
    'F:\\': { free: 950 * GB, total: 1953 * GB },
    'L:\\': { free: 1100 * GB, total: 1862 * GB },
  };
  const pick = await scratch.chooseWorkBase({
    key: 'job-full', folder: 'job-full', payload: payload(14.5 * 60), preferred: 'C:\\Users\\x\\AppData\\Roaming\\CueTwin',
    outputPath: 'G:\\Video Files\\CueTwin\\HoloPix and ManusAI\\exports\\HoloPix.mp4', drives: drives(volumes), space: fakeSpace(volumes),
  });
  scratch.release('job-full');
  assert.equal(pick.ok, true);
  assert.equal(pick.baseDir, 'L:\\CueTwin');
  // G: cannot hold the working files, but still fits the finished output.
  assert.equal(pick.note, '');
});

test('warns when the output drive cannot fit the finished file either', win, async () => {
  const volumes = {
    'C:\\': { free: 7.5 * GB, total: 885 * GB },
    'G:\\': { free: 5 * GB, total: 991 * GB },
    'L:\\': { free: 1100 * GB, total: 1862 * GB },
  };
  const pick = await scratch.chooseWorkBase({
    key: 'job-output-full', payload: payload(14.5 * 60), preferred: 'C:\\Users\\x\\AppData\\Roaming\\CueTwin',
    outputPath: 'G:\\Video\\out.mp4', drives: drives(volumes), space: fakeSpace(volumes),
  });
  scratch.release('job-output-full');
  assert.equal(pick.ok, true);
  assert.equal(pick.baseDir, 'L:\\CueTwin');
  assert.match(pick.note, /G: has .* free/);
});

test('the system drive keeps its own folder and is never written at the root', win, async () => {
  const volumes = { 'C:\\': { free: 300 * GB, total: 500 * GB } };
  const pick = await scratch.chooseWorkBase({
    key: 'job-c', folder: 'job-c', payload: payload(60), preferred: 'C:\\Users\\x\\AppData\\Roaming\\CueTwin',
    outputPath: 'C:\\Users\\x\\Videos\\out.mp4', drives: drives(volumes), space: fakeSpace(volumes),
  });
  scratch.release('job-c');
  assert.equal(pick.baseDir, 'C:\\Users\\x\\AppData\\Roaming\\CueTwin');
});

test('a cloud or FAT32 volume is never used, even when it is the output drive', win, async () => {
  // listDrives drops anything that is not local NTFS/ReFS, so O: is unknown here.
  const volumes = { 'C:\\': { free: 2 * GB, total: 885 * GB }, 'O:\\': { free: 900 * GB, total: 900 * GB }, 'D:\\': { free: 400 * GB, total: 3700 * GB } };
  const pick = await scratch.chooseWorkBase({
    key: 'job-o', folder: 'job-o', payload: payload(300), preferred: 'C:\\Users\\x\\AppData\\Roaming\\CueTwin',
    outputPath: 'O:\\My Drive\\out.mp4',
    drives: drives({ 'C:\\': volumes['C:\\'], 'D:\\': volumes['D:\\'] }), space: fakeSpace(volumes),
  });
  scratch.release('job-o');
  assert.equal(pick.baseDir, 'D:\\CueTwin');
});

test('an export that fits nowhere fails before it starts, naming the emptiest drive', win, async () => {
  const volumes = { 'C:\\': { free: 3 * GB, total: 500 * GB }, 'G:\\': { free: 5 * GB, total: 1000 * GB } };
  const pick = await scratch.chooseWorkBase({
    key: 'job-none', payload: payload(1800), preferred: 'C:\\Users\\x\\AppData\\Roaming\\CueTwin',
    outputPath: 'G:\\out.mp4', drives: drives(volumes), space: fakeSpace(volumes),
  });
  assert.equal(pick.ok, false);
  assert.match(pick.error, /Not enough disk space to export/);
  assert.match(pick.error, /G:, has 5\.0 GB free/);
  assert.equal(scratch.reservedOn('G:\\'), 0, 'a refused export reserves nothing');
});

test('parallel exports see each other\'s reservations and spread out', win, async () => {
  // D: holds one 10-minute export's work comfortably, not two.
  const volumes = { 'C:\\': { free: 5 * GB, total: 500 * GB }, 'D:\\': { free: 40 * GB, total: 1000 * GB }, 'E:\\': { free: 35 * GB, total: 1000 * GB } };
  const common = { payload: payload(600), preferred: 'C:\\Users\\x\\AppData\\Roaming\\CueTwin', outputPath: 'C:\\out.mp4', drives: drives(volumes), space: fakeSpace(volumes) };
  const first = await scratch.chooseWorkBase({ ...common, key: 'job-a' });
  const second = await scratch.chooseWorkBase({ ...common, key: 'job-b' });
  scratch.release('job-a');
  scratch.release('job-b');
  assert.equal(first.baseDir, 'D:\\CueTwin');
  assert.equal(second.baseDir, 'E:\\CueTwin');
});

test('a reservation shrinks as the job writes its files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-scratch-'));
  try {
    scratch.reserve('job-grow', dir, 10 * 1024 * 1024, dir);
    const before = scratch.reservedOn(scratch.volumeOf(dir));
    fs.writeFileSync(path.join(dir, 'seg.mp4'), Buffer.alloc(4 * 1024 * 1024));
    const after = scratch.reservedOn(scratch.volumeOf(dir));
    assert.equal(before - after, 4 * 1024 * 1024);
    assert.equal(scratch.reservedOn(scratch.volumeOf(dir), 'job-grow'), 0, 'a job does not count its own claim');
  } finally {
    scratch.release('job-grow');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('overwriting an earlier export counts the bytes it frees', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-room-'));
  try {
    const target = path.join(dir, 'out.mp4');
    const space = () => ({ free: 600 * 1024 * 1024, total: 10 * GB });
    assert.equal(scratch.hasRoom(target, 300 * 1024 * 1024, 'k', space).ok, false, '512 MB headroom is kept');
    fs.writeFileSync(target, Buffer.alloc(400 * 1024 * 1024));
    assert.equal(scratch.hasRoom(target, 300 * 1024 * 1024, 'k', space).ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a finished export that does not fit is saved on a drive with room', win, async () => {
  const home = scratch.volumeOf(os.homedir());
  const made = [];
  const mkdir = (dir) => made.push(dir);
  const volumes = { 'G:\\': { free: 1 * GB, total: 1000 * GB }, 'Q:\\': { free: 300 * GB, total: 900 * GB }, [home]: { free: 300 * GB, total: 900 * GB } };
  // The work folder's drive comes first; a data drive gets <root>\CueTwin\Exports.
  const onData = await scratch.fallbackOutputPath('G:\\Video Files\\exports\\Higgsfield.mp4', 2 * GB, {
    key: 'job-alt', drives: [], workDir: 'Q:\\CueTwin\\cuetwin-render\\job-alt', space: fakeSpace(volumes), mkdir,
  });
  assert.equal(onData, 'Q:\\CueTwin\\Exports\\Higgsfield.mp4');
  // On the system drive it is the user's Videos folder, never the drive root.
  const onSystem = await scratch.fallbackOutputPath('G:\\Video Files\\exports\\Higgsfield.mp4', 2 * GB, {
    key: 'job-alt', drives: [], workDir: path.join(os.homedir(), 'AppData', 'Roaming', 'CueTwin', 'cuetwin-render', 'job-alt'), space: fakeSpace(volumes), mkdir,
  });
  if (home === scratch.volumeOf(process.env.SystemDrive ? `${process.env.SystemDrive}\\` : os.homedir())) {
    assert.equal(path.dirname(onSystem), path.join(os.homedir(), 'Videos', 'CueTwin Exports'));
  }
  assert.match(path.basename(onSystem), /^Higgsfield(-\d+)?\.mp4$/);
  assert.equal(made.length, 2, 'nothing is created on a real drive by this test');
  // The output's own drive is never the fallback, and a full machine has none.
  const none = await scratch.fallbackOutputPath('G:\\x.mp4', 2 * GB, { drives: [], space: fakeSpace({ 'G:\\': { free: GB, total: 2 * GB } }), mkdir });
  assert.equal(none, null);
});

test('tidying only ever removes the empty app folder at a drive root', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuetwin-tidy-'));
  try {
    // Same folder names, but not at a drive root: userData and temp are left alone.
    const job = path.join(dir, 'CueTwin', 'cuetwin-render', 'export-1');
    fs.mkdirSync(path.dirname(job), { recursive: true });
    scratch.tidyDriveFolder(job);
    assert.equal(fs.existsSync(path.dirname(job)), true);
    // Other names are never touched either.
    const other = path.join(dir, 'Videos', 'exports', 'export-1');
    fs.mkdirSync(path.dirname(other), { recursive: true });
    scratch.tidyDriveFolder(other);
    assert.equal(fs.existsSync(path.dirname(other)), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ffmpeg\'s disk-full failure becomes one readable sentence', () => {
  const stderr = '[out#0/mp4 @ 0000021f176f4b80] Error muxing a packet\r\n'
    + '[out#0/mp4 @ 0000021f176f4b80] Task finished with error code: -28 (No space left on device)\r\n'
    + 'Conversion failed!';
  const message = scratch.diskFullMessage(stderr, path.join(os.tmpdir(), 'picture-titles.mp4'), 'Title overlay');
  assert.match(message, /^Title overlay ran out of disk space on .+ \(\d+(\.\d)? GB free\)\. Free some space and export again\.$/);
  assert.equal(scratch.diskFullMessage('Invalid data found when processing input', 'x.mp4'), null);
  assert.equal(scratch.isDiskFull("ENOSPC: no space left on device, write"), true);
});

test('drive listing keeps local NTFS/ReFS fixed drives only', win, async () => {
  const stdout = 'C:\\|NTFS|8000000000|950000000000\r\nG:\\|NTFS|9000000000|1064000000000\r\nO:\\|FAT32|11000000000|950000000000\r\nR:\\|ReFS|100|200\r\n';
  const list = await scratch.listDrives({ maxAgeMs: 0, runner: (cb) => cb(null, stdout) });
  assert.deepEqual(list.map((d) => d.root), ['C:\\', 'G:\\', 'R:\\']);
  assert.equal(list[1].free, 9000000000);
});
