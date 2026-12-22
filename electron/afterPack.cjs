const fs = require('fs');
const path = require('path');

/**
 * Stamp the Windows icon onto the packaged exe.
 *
 * electron-builder does this itself, but through the rcedit that ships in its
 * winCodeSign cache - v0.2.0, which cannot commit a resource update to a
 * binary the size of a modern Electron exe (~190 MB) and fails with "Unable to
 * commit changes". It retries and then carries on regardless, so the build
 * still reports success while the exe keeps Electron's default atom icon; that
 * is what the Start menu shortcut ends up showing.
 *
 * Re-applying it here with a current rcedit makes the icon deterministic
 * instead of dependent on whether one of those retries happened to land. The
 * hook runs before the NSIS target packs the directory, so the installer picks
 * up the corrected exe.
 */
module.exports = async function afterPack(context) {
  const resourcesDir = context.electronPlatformName === 'darwin'
    ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : path.join(context.appOutDir, 'resources');
  const modelManifest = require('./builtin-model.json');
  // The installer ships the engine only; model weights download on first run
  // (modelStore.cjs). Verify the engine pins and refuse any bundled weights.
  const aiDir = path.join(resourcesDir, 'cuetwin-ai', modelManifest.bundleId);
  await require('./builtinRuntime.cjs').verifyRuntime(aiDir);
  const weights = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(?:gguf|safetensors|bin|pt|pth|ckpt|onnx)$/i.test(entry.name) && fs.statSync(full).size > 50 * 1024 * 1024) weights.push(full);
    }
  })(resourcesDir);
  if (weights.length) throw new Error(`Model weights must not be packaged (they download on first run):\n${weights.join('\n')}`);
  const { checkVoicePayload, listFiles, PRIVATE_PATH } = require('../scripts/check-beta-release.cjs');
  const voiceDir = path.join(resourcesDir, 'voice-runtime');
  const payloadErrors = checkVoicePayload(voiceDir);
  for (const file of listFiles(voiceDir)) {
    if (PRIVATE_PATH.test(file)) payloadErrors.push(`Private/generated voice payload refused: ${file}`);
  }
  if (payloadErrors.length) throw new Error(payloadErrors.join('\n'));
  const automationDir = path.join(resourcesDir, 'automation');
  fs.mkdirSync(automationDir, { recursive: true });
  for (const name of ['automation-client.cjs', 'automation-cli.cjs', 'automation-mcp.cjs']) {
    fs.copyFileSync(path.join(__dirname, name), path.join(automationDir, name));
  }
  if (context.electronPlatformName !== 'win32') return;

  const icon = path.join(__dirname, '..', 'assets', 'icon.ico');
  if (!fs.existsSync(icon)) {
    throw new Error(`Missing ${icon} - run "npm run icon" to generate it from assets/icon.png.`);
  }

  const exe = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.exe`);
  if (!fs.existsSync(exe)) throw new Error(`Packaged executable not found: ${exe}`);

  // rcedit 5 is ESM and exports a named binding; older versions export the
  // function itself. Node 22 can require() either, so just unwrap whichever.
  const mod = require('rcedit');
  const rcedit = typeof mod === 'function' ? mod : mod.rcedit || mod.default;
  if (typeof rcedit !== 'function') throw new Error('rcedit did not export a callable.');

  const resources = {
    icon,
    'version-string': {
      ProductName: 'CueTwin',
      FileDescription: 'CueTwin',
      CompanyName: 'Athian Games',
      InternalName: 'CueTwin',
      OriginalFilename: 'CueTwin.exe',
    },
  };
  try { await rcedit(exe, resources); }
  catch (error) {
    // Windows can briefly lock a newly written executable during scanning.
    if (!/Unable to commit changes/.test(error.message)) throw error;
    await new Promise(resolve => setTimeout(resolve, 1000));
    await rcedit(exe, resources);
  }
  console.log(`  stamped icon+version  file=${path.basename(exe)} product=CueTwin`);
};
