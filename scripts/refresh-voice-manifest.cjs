const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = path.resolve(__dirname, '..', 'voice-runtime');
const files = ['qwen3_service.py', 'qwen_adapter.py', 'design_voice.py', 'requirements-backend.txt', 'requirements-qwen.txt',
  ...fs.readdirSync(path.join(root, 'backend')).filter(name => /\.py$/.test(name) && !/^(test|smoke_test)/.test(name)).map(name => `backend/${name}`),
  ...fs.readdirSync(path.join(root, 'wheels')).filter(name => /\.(whl|tar\.gz)$|^LICENSE.*\.txt$/.test(name)).map(name => `wheels/${name}`)];
const manifest = { version: 1, files: {} };
for (const file of files.sort()) manifest.files[file] = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex');
fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log(`Recorded ${files.length} allowlisted voice payload hashes.`);
