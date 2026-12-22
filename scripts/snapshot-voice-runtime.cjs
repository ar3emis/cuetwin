// Release source payload only; never collect personal voices or recordings.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const root = process.env.CUETWIN_VOICE_ROOT || 'D:/Applications/VoiceStudio';
const out = path.resolve(__dirname, '../voice-runtime');
const files = [
  'qwen3_service.py', 'qwen_adapter.py',
  ...fs.readdirSync(path.join(root, 'backend')).filter(f => f.endsWith('.py')).map(f => `backend/${f}`),
];
const manifest = { version: 1, files: {} };
for (const file of files) {
  const contents = fs.readFileSync(path.join(root, file));
  const destination = path.join(out, file);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, contents);
  manifest.files[file] = crypto.createHash('sha256').update(contents).digest('hex');
}
fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log(`Saved ${files.length} voice runtime source files; no models or personal audio.`);
