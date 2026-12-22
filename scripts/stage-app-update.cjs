const asar = require('@electron/asar');
const fs = require('fs');
const path = require('path');
const { execSync, execFileSync } = require('child_process');
const {
  pendingDir,
  spawnApplyHelper,
  stageApplyScript,
} = require('../electron/appUpdate.cjs');

const src = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
function flag(name, fallback = '') {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 ? String(args[idx + 1] || '') : fallback;
}

const id = flag('id', `cuetwin-${new Date().toISOString().replace(/\D/g, '')}`);
const title = flag('title', 'CueTwin update');
const notes = flag('notes', 'A new build is ready and will install when CueTwin closes.');
const extractDir = path.join(src, 'scratch', 'asar-root-pending-update');
const stagedAsar = path.join(src, 'scratch', 'app-pending-update.asar');
const installDir = require('node:path').join(process.env.LOCALAPPDATA || '', 'Programs', 'CueTwin');
const installAsar = path.join(installDir, 'resources', 'app.asar');
const stagedNew = path.join(installDir, 'resources', 'app.asar.new');
const exe = path.join(installDir, 'CueTwin.exe');
const userData = path.join(process.env.APPDATA || '', 'CueTwin');
const pending = pendingDir(userData);

function rmrf(p) {
  const resolved = path.resolve(p);
  if (!resolved.startsWith(path.join(src, 'scratch') + path.sep)) throw new Error('Cleanup target is outside the staging folder.');
  fs.rmSync(resolved, { recursive: true, force: true });
}
function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const ent of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, ent.name);
    const b = path.join(to, ent.name);
    if (ent.isDirectory()) copyDir(a, b);
    else fs.copyFileSync(a, b);
  }
}

/**
 * Backup copies (`*.bak*`) and scratch folders are never part of the app. The
 * staged tree starts from the installed asar, so anything an older build
 * shipped by mistake is removed here, and new copies can never slip in.
 */
function isLeftover(name, isDir) {
  return /\.bak/i.test(name) || (isDir && /^scratch$/i.test(name));
}
function pruneLeftovers(root) {
  const removed = [];
  const walk = (dir, rel) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      const relPath = rel ? `${rel}/${ent.name}` : ent.name;
      if (isLeftover(ent.name, ent.isDirectory())) {
        rmrf(full);
        removed.push(relPath);
      } else if (ent.isDirectory() && ent.name !== 'node_modules') {
        walk(full, relPath);
      }
    }
  };
  walk(root, '');
  return removed;
}

function cueTwinRunning() {
  try {
    const out = execSync('tasklist /FI "IMAGENAME eq CueTwin.exe"', { encoding: 'utf8' });
    return /CueTwin\.exe/i.test(out);
  } catch {
    return false;
  }
}

(async () => {
  if (!fs.existsSync(installAsar) || !fs.existsSync(exe)) {
    console.error('CueTwin install not found', installDir);
    process.exit(4);
  }

  if (!args.includes('--skip-build')) {
    console.log('npm run build...');
    execSync('npm run build', { cwd: src, stdio: 'inherit' });
  } else if (!fs.existsSync(path.join(src, 'dist', 'index.html'))) {
    throw new Error('No built renderer exists.');
  }

  // Versioned bundle lives outside ASAR: the native engine must execute it.
  // Copy it before publishing the update manifest, so the new renderer never
  // advertises an assistant whose model has not finished copying.
  const aiManifest = require('../electron/builtin-model.json');
  const aiSource = path.join(src, 'bundled-ai');
  await require('../electron/builtinRuntime.cjs').verifyBundle(aiSource);
  const aiTarget = path.join(installDir, 'resources', 'cuetwin-ai', aiManifest.bundleId);
  fs.mkdirSync(aiTarget, { recursive: true });
  // Every tier in the manifest, with its license; a missing tier would only
  // show up later as the engine refusing to start on the machines it fits.
  const aiFiles = [...aiManifest.models.flatMap((m) => [m.modelFile, m.licenseFile]), 'manifest.json', 'LICENSE-runtime.txt'];
  for (const name of aiFiles) {
    const target = path.join(aiTarget, name);
    if (!fs.existsSync(target) || fs.statSync(target).size !== fs.statSync(path.join(aiSource, name)).size) {
      const temp = `${target}.part`;
      fs.copyFileSync(path.join(aiSource, name), temp);
      fs.renameSync(temp, target);
    }
  }
  // Copy only what differs: the app's own engine may be running and holding
  // its DLLs open, and re-copying an identical file just fails with EBUSY.
  const binSource = path.join(aiSource, 'bin');
  const binTarget = path.join(aiTarget, 'bin');
  fs.mkdirSync(binTarget, { recursive: true });
  for (const name of fs.readdirSync(binSource)) {
    const from = path.join(binSource, name);
    const to = path.join(binTarget, name);
    if (fs.statSync(from).isDirectory()) { copyDir(from, to); continue; }
    let same = false;
    try { same = fs.statSync(to).size === fs.statSync(from).size; } catch { same = false; }
    if (same) continue;
    try {
      fs.copyFileSync(from, to);
    } catch (err) {
      if (err.code !== 'EBUSY' && err.code !== 'EPERM') throw err;
      throw new Error(`${name} is in use - close CueTwin (its AI engine holds this file) and stage again.`);
    }
  }
  await require('../electron/builtinRuntime.cjs').verifyBundle(aiTarget);

  const distSrc = path.join(src, 'dist');
  rmrf(extractDir);
  asar.extractAll(installAsar, extractDir);
  // Never inherit a damaged launch manifest from the installed archive.
  fs.copyFileSync(path.join(src, 'package.json'), path.join(extractDir, 'package.json'));
  rmrf(path.join(extractDir, 'dist'));
  copyDir(distSrc, path.join(extractDir, 'dist'));
  const electronSrc = path.join(src, 'electron');
  const electronDest = path.join(extractDir, 'electron');
  fs.mkdirSync(electronDest, { recursive: true });
  // A syntax error in a main-process file is not caught by tsc or vite, and it
  // does not fail until the installed app tries to boot - at which point the
  // only UI left is Electron's crash dialog. Refuse to stage one.
  for (const name of fs.readdirSync(electronSrc)) {
    if (/\.bak/i.test(name)) continue;
    const file = path.join(electronSrc, name);
    if (/\.cjs$/i.test(name)) {
      try {
        execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
      } catch (error) {
        const detail = String(error.stderr || error.message).trim().split('\n').slice(0, 3).join(' ');
        throw new Error(`electron/${name} does not parse, so staging it would brick the installed app: ${detail}`);
      }
    } else if (/\.json$/i.test(name)) {
      try { JSON.parse(fs.readFileSync(file, 'utf8')); }
      catch (error) { throw new Error(`electron/${name} is not valid JSON: ${error.message}`); }
    }
    if (!/\.(cjs|json|ps1)$/i.test(name)) continue;
    fs.copyFileSync(file, path.join(electronDest, name));
  }
  if (!fs.existsSync(path.join(electronDest, 'speechTrim.cjs'))) {
    console.error('VERIFY_FAIL missing speechTrim.cjs');
    process.exit(3);
  }
  if (!fs.existsSync(path.join(electronDest, 'projectWriteGuard.cjs'))) {
    console.error('VERIFY_FAIL missing projectWriteGuard.cjs');
    process.exit(3);
  }
  if (!fs.existsSync(path.join(electronDest, 'applyPendingUpdate.ps1'))) {
    console.error('VERIFY_FAIL missing applyPendingUpdate.ps1');
    process.exit(3);
  }

  const stamp = {
    id,
    title,
    notes,
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(electronDest, 'build-stamp.json'), JSON.stringify(stamp, null, 2));

  const pruned = pruneLeftovers(extractDir);
  if (pruned.length) console.log(`removed ${pruned.length} backup/scratch item(s) from the package:`, pruned.slice(0, 20).join(', '));

  rmrf(stagedAsar);
  await asar.createPackage(extractDir, stagedAsar);
  require('./verify-app-archive.cjs').verifyAppArchive(stagedAsar);

  // Python services execute outside ASAR. Update their source atomically for
  // their next natural start; existing workers keep their loaded code.
  const voiceRoot = require('../electron/voiceRuntime.cjs').getVoiceRoot();
  // qwen3_service.py imports qwen_adapter.py, so the two always travel together.
  for (const name of ['backend/server.py', 'backend/textnorm.py', 'backend/training.py', 'backend/clone_pipeline.py',
    'backend/qwen_train.py', 'backend/qwen_audition.py',
    'backend/qwen_delivery.py', 'qwen3_service.py', 'qwen_adapter.py']) {
    const from = path.join(src, 'voice-runtime', name);
    const to = path.join(voiceRoot, name);
    if (!fs.existsSync(to)) throw new Error(`Voice runtime file missing: ${to}`);
    const source = fs.readFileSync(from);
    if (source.equals(fs.readFileSync(to))) continue;
    fs.copyFileSync(to, `${to}.before-update`);
    fs.writeFileSync(`${to}.pending`, source);
    fs.renameSync(`${to}.pending`, to);
  }

  fs.mkdirSync(pending, { recursive: true });
  const pendingAsar = path.join(pending, 'app.asar');
  const part = `${pendingAsar}.part`;
  fs.copyFileSync(stagedAsar, part);
  try {
    fs.renameSync(part, pendingAsar);
  } catch (err) {
    // Windows holds pending app.asar open while CueTwin or the installer is
    // running; overwrite in place so we can still stage without killing it.
    fs.copyFileSync(part, pendingAsar);
    try { fs.unlinkSync(part); } catch {}
    console.warn('pending asar was locked; copied in place', err.message);
  }
  fs.writeFileSync(path.join(pending, 'manifest.json'), JSON.stringify(stamp, null, 2));
  try { fs.unlinkSync(path.join(pending, 'applied.json')); } catch {}
  try { fs.unlinkSync(path.join(pending, 'go.json')); } catch {}
  stageApplyScript(pending);
  // Never leave a looping apply.cmd that relaunches CueTwin from a console.
  fs.writeFileSync(
    path.join(pending, 'apply.cmd'),
    '@echo off\r\nexit /b 0\r\n',
  );

  try {
    fs.copyFileSync(stagedAsar, stagedNew);
    console.log('background copy', stagedNew);
  } catch (err) {
    console.warn('could not pre-copy app.asar.new', err.message);
  }
  try {
    fs.copyFileSync(stagedAsar, `${installAsar}.incoming`);
    console.log('background copy', `${installAsar}.incoming`);
  } catch (err) {
    console.warn('could not pre-copy app.asar.incoming', err.message);
  }

  fs.copyFileSync(stagedAsar, path.join(src, 'app.asar'));
  const automationDir = path.join(installDir, 'resources', 'automation');
  fs.mkdirSync(automationDir, { recursive: true });
  for (const name of ['automation-client.cjs', 'automation-cli.cjs', 'automation-mcp.cjs']) {
    fs.copyFileSync(path.join(electronSrc, name), path.join(automationDir, name));
  }
  console.log('staged', pendingAsar);

  const running = cueTwinRunning();
  spawnApplyHelper({
    exe,
    pending: pendingAsar,
    target: installAsar,
    stagedNew: fs.existsSync(stagedNew) ? stagedNew : '',
    manifest: path.join(pending, 'manifest.json'),
    mode: 'OnExit',
  });
  // The app stays open. Its red bell reports the update until the user closes it.
  if (running) {
    console.log('Update staged. CueTwin will apply it after the user closes the app.');
  } else {
    console.log('Update staged. It will apply without launching CueTwin.');
  }

  console.log(JSON.stringify({ ok: true, id, pending, running }, null, 2));
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
