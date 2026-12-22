// Launch the actual package with a fresh profile and no developer PATH entries.
// This is a packaging smoke on the development host, not clean-PC acceptance.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { request } = require('../electron/automation-client.cjs');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const exe = path.resolve(process.argv[2] || 'scratch/beta-preview/win-unpacked/CueTwin.exe');
  const personal = process.argv.includes('--personal');
  assert(fs.statSync(exe).isFile(), 'Packaged CueTwin.exe required');
  const scratch = path.resolve('scratch');
  fs.mkdirSync(scratch, { recursive: true });
  const dir = fs.mkdtempSync(path.join(scratch, 'packaged-beta-'));
  const profile = path.join(dir, 'profile');
  const resources = path.join(path.dirname(exe), 'resources');
  const ffmpeg = path.join(resources, 'ffmpeg', 'ffmpeg.exe');
  const ffprobe = path.join(resources, 'ffmpeg', 'ffprobe.exe');
  const project = (name, width, height) => {
    const file = path.join(dir, `${name}.cuetwin.json`);
    fs.writeFileSync(file, JSON.stringify({ version: 1, savedAt: Date.now(), name,
      settings: { width, height, fps: 30, aspect: width > height ? '16:9' : '9:16', resolution: height > 2000 ? '4K' : '1080p', plan: 'creator' },
      assets: [], clips: [], tracks: [], transitions: [], playhead: 0, zoom: 1, magnet: true, relink: false }));
    return file;
  };
  const landscape = project('Landscape', 1920, 1080);
  const portrait = project('Portrait', 1080, 1920);
  const paid = project('Paid resolution', 3840, 2160);
  const source = path.join(dir, 'source.mp4');
  execFileSync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=30:d=0.5', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', source], { windowsHide: true, stdio: 'ignore' });
  const logo = path.join(dir, 'logo.png');
  execFileSync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'color=c=yellow:s=64x64', '-frames:v', '1', logo], { windowsHide: true, stdio: 'ignore' });
  process.env.CUETWIN_AUTOMATION_FILE = path.join(profile, 'automation.json');
  const env = { ...process.env, CUETWIN_AUTOMATION_FILE: process.env.CUETWIN_AUTOMATION_FILE,
    CUETWIN_USER_DATA: profile, CUETWIN_DATA_ROOT: path.join(dir, 'data'), CUETWIN_OPEN_PROJECT: landscape };
  for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATH') delete env[key];
  env.Path = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(exe, ['--cuetwin-headless'], { cwd: path.dirname(exe), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = fs.createWriteStream(path.join(dir, 'app.log'));
  child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false });
  let spawnError;
  child.once('error', error => { spawnError = error; });
  let number = 0;
  let activeProject = landscape;
  const projectState = () => request(`/v1/state?project=${encodeURIComponent(activeProject)}`);
  const call = async (name, args = {}) => {
    const state = await projectState();
    let job = await request('/v1/call', { name, arguments: args, session: state.session, context: state.context, requestId: `package-${++number}` });
    const deadline = Date.now() + 90000;
    while (job.status === 'running' && Date.now() < deadline) { await delay(100); job = await request(`/v1/jobs/${job.id}`); }
    assert.notEqual(job.status, 'running', `${name} timed out`);
    return job;
  };
  const report = { ok: false, exe, profile, personal, cleanMachine: false, checks: [], exports: [] };
  try {
    let state;
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null) throw new Error(`Packaged app exited ${child.exitCode}`);
      try { state = await request('/v1/state'); if (state.context.projectPath === landscape) break; } catch {}
      await delay(200);
    }
    assert.equal(state?.context.projectPath, landscape);
    report.checks.push('actual packaged app starts with fresh profile and system-only PATH');
    for (const [file, width, height] of [[landscape, 1920, 1080], [portrait, 1080, 1920], [paid, 3840, 2160]]) {
      activeProject = file;
      assert.equal((await call('open_project', { path: file })).status, 'completed');
      const imported = await call('import_media', { paths: [source] });
      assert.equal(imported.status, 'completed', JSON.stringify(imported));
      assert.equal((await call('add_media_to_timeline', { asset_id: imported.result.assetIds[0], start_seconds: 0 })).status, 'completed');
      if (file === landscape) {
        const image = await call('import_media', { paths: [logo] });
        assert.equal(image.status, 'completed');
        assert.equal((await call('add_media_to_timeline', { asset_id: image.result.assetIds[0], start_seconds: 0 })).status, 'completed');
        const imageClip = (await projectState()).clips.find(clip => clip.kind === 'image');
        assert(imageClip);
        assert.equal((await call('set_clip_props', { clip_id: imageClip.id, props: { duration_seconds: .5 } })).status, 'completed');
        assert.equal((await call('place_clips', { clips: [{ clip_id: imageClip.id, start_seconds: 0 }] })).status, 'completed');
        assert.equal((await call('add_text_clip', { text: 'BETA', start_seconds: 0, duration_seconds: .5 })).status, 'completed');
        const textClip = (await projectState()).clips.find(clip => clip.kind === 'text');
        assert.equal((await call('set_clip_props', { clip_id: textClip.id, props: { text_motion: 'none', font_size: 100 } })).status, 'completed');
      }
      const output = path.join(dir, `${width}x${height}.mp4`);
      const exported = await call('export_timeline', { path: output });
      if (width === 3840 && !personal) {
        assert.equal(exported.status, 'failed');
        assert.match(JSON.stringify(exported), /Creator|1080p/i);
        assert(!fs.existsSync(output), 'Paid export must not create output');
        report.checks.push('4K rejected before output creation');
        continue;
      }
      assert.equal(exported.status, 'completed', JSON.stringify(exported));
      const probe = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-show_streams', '-of', 'json', output], { encoding: 'utf8', windowsHide: true }));
      const video = probe.streams.find(stream => stream.codec_type === 'video');
      assert.equal(video.width, width); assert.equal(video.height, height);
      assert(probe.streams.some(stream => stream.codec_type === 'audio'));
      execFileSync(ffmpeg, ['-v', 'error', '-i', output, '-f', 'null', '-'], { windowsHide: true, stdio: 'ignore' });
      if (file === landscape) {
        const pixels = execFileSync(ffmpeg, ['-v', 'error', '-ss', '0.25', '-i', output, '-frames:v', '1', '-vf', 'scale=320:180', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { windowsHide: true });
        let yellow = 0, white = 0;
        for (let index = 0; index < pixels.length; index += 3) {
          if (pixels[index] > 150 && pixels[index + 1] > 150 && pixels[index + 2] < 100) yellow++;
          if (pixels[index] > 200 && pixels[index + 1] > 200 && pixels[index + 2] > 200) white++;
        }
        assert(yellow > 10, 'Export dropped the yellow image overlay');
        assert(white > 3, 'Export dropped the white title');
        report.checks.push('decoded frame contains the image overlay and title');
      }
      report.exports.push({ output, width, height, sha256: createHash('sha256').update(fs.readFileSync(output)).digest('hex') });
      assert.equal((await call('save_project')).status, 'completed');
      assert(JSON.parse(fs.readFileSync(file)).clips.some(clip => clip.kind === 'video'));
      report.checks.push(`${width}x${height} export has audio/video, decodes, and project saves`);
    }
    report.ok = true;
  } finally {
    if (child.pid && child.exitCode === null) {
      execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    }
    log.end();
    fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
