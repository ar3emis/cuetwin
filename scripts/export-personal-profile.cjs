// Run with Electron. Credentials never enter stdout, source files or Git.
const { app, safeStorage, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { encryptProfile, sha256, containedFile, powershellEnv } = require('../electron/personalBundle.cjs');
const out = path.resolve(process.argv[2]);
const ownerProfile = process.env.CUETWIN_OWNER_PROFILE || path.join(process.env.APPDATA, 'CueTwin');
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
fs.mkdirSync(path.join(out, 'export-profile'), { recursive: true });
// Chromium's Windows wrapping key lives in Local State. Use a private copy,
// rather than opening or locking the owner's live browser profile.
fs.copyFileSync(path.join(ownerProfile, 'Local State'), path.join(out, 'export-profile', 'Local State'));
fs.cpSync(path.join(ownerProfile, 'Local Storage'), path.join(out, 'export-profile', 'Local Storage'),
  { recursive: true, filter: file => path.basename(file) !== 'LOCK' });
app.setPath('userData', path.join(out, 'export-profile'));

async function preferences() {
  const html = path.join(out, 'preferences.html');
  fs.writeFileSync(html, '<!doctype html><title>Preference export</title>');
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  try {
    await win.loadFile(html);
    return await win.webContents.executeJavaScript(`({ provider: localStorage.getItem('cuetwin_voice_provider') || 'local', elevenLabsPrefs: JSON.parse(localStorage.getItem('cuetwin_elevenlabs_voice_prefs') || '{}') })`);
  } finally { win.destroy(); }
}

app.whenReady().then(async () => {
  const source = path.join(require('../electron/voiceRuntime.cjs').getVoiceRoot(), 'voices', 'sameek');
  const dest = path.join(out, 'voice-stage');
  fs.mkdirSync(dest, { recursive: true });
  const profile = JSON.parse(fs.readFileSync(path.join(source, 'qwen3.json'), 'utf8'));
  const files = new Set(['voice.json', 'qwen3.json']);
  for (const name of ['ref_wav', 'expression_ref_wav']) {
    if (!profile[name]) continue;
    const sourceFile = path.resolve(source, profile[name]);
    let relative = path.relative(source, sourceFile);
    if (relative.startsWith('..') || path.isAbsolute(relative)) relative = `references/${path.basename(sourceFile)}`;
    fs.mkdirSync(path.dirname(containedFile(dest, relative)), { recursive: true });
    fs.copyFileSync(sourceFile, containedFile(dest, relative));
    profile[name] = relative.replace(/\\/g, '/');
    files.add(profile[name]);
  }
  profile.ref_source = profile.ref_wav;
  for (const name of ['weights', 'speaker']) {
    const relative = profile.adapter?.[name];
    if (!relative) throw new Error('Sameek trained adapter or speaker is missing.');
    containedFile(source, relative);
    files.add(relative.replace(/\\/g, '/'));
  }
  for (const name of ['asr_aliases.json', 'phone_prior.json', 'spectral.json', 'reference.wav', 'reference.txt', 'qwen3_ref.wav']) {
    if (fs.existsSync(path.join(source, name))) files.add(name);
  }
  for (const relative of files) {
    if (relative === 'qwen3.json' || fs.existsSync(containedFile(dest, relative))) continue;
    const file = containedFile(dest, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(containedFile(source, relative), file);
  }
  fs.writeFileSync(path.join(dest, 'qwen3.json'), JSON.stringify(profile, null, 2));
  const voice = JSON.parse(fs.readFileSync(path.join(dest, 'voice.json'), 'utf8'));
  voice.pending_recordings = 0;
  voice.note = 'Personal laptop copy of the active trained Sameek voice.';
  fs.writeFileSync(path.join(dest, 'voice.json'), JSON.stringify(voice, null, 2));
  const voiceFiles = {};
  for (const relative of files) voiceFiles[relative] = await sha256(containedFile(dest, relative));
  const quote = value => "'" + value.replace(/'/g, "''") + "'";
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `Compress-Archive -Path ${quote(path.join(dest, '*'))} -DestinationPath ${quote(path.join(out, 'sameek.zip'))} -CompressionLevel Optimal -Force`],
    { windowsHide: true, timeout: 120000, env: powershellEnv() });
  const keyFile = path.join(ownerProfile, 'elevenlabs-key.bin');
  const key = safeStorage.decryptString(fs.readFileSync(keyFile));
  const prefs = await preferences();
  if (!prefs.elevenLabsPrefs?.voiceId) throw new Error('Select your ElevenLabs voice in CueTwin before exporting its settings.');
  const bundle = encryptProfile({ voiceId: 'sameek', voiceVersion: voice.active_training_version,
    voiceFiles, archiveSha256: await sha256(path.join(out, 'sameek.zip')),
    pythonSha256: await sha256(path.join(out, 'python-3.11.9-amd64.exe')),
    preferences: prefs, elevenLabsKey: key });
  fs.writeFileSync(path.join(out, 'profile.bundle.json'), JSON.stringify(bundle));
  console.log(`Exported ${files.size} voice files, ${voice.active_training_version}, and ElevenLabs settings. No secrets logged.`);
  app.exit(0);
}).catch(error => { console.error(error.message); app.exit(1); });
