const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { fileURLToPath, pathToFileURL } = require('node:url');

// Stored media is already compressed. Stream it unchanged, including files >4 GB.
// v1: magic, uint32 manifest length, manifest JSON, SHA-256, then each file + SHA-256.
const MAGIC = Buffer.from('CuePack\n');
const MAX_MANIFEST = 64 * 1024 * 1024;
const BLOCK_SIZE = 1024 * 1024;
const FILE_KEYS = new Set(['path', 'url', 'src', 'sourcePath', 'playablePath', 'playableUrl', 'proxyPath', 'proxyUrl', 'thumbnailUrl']);
const OPTIONAL_KEYS = new Set(['thumbnailUrl', 'proxyPath', 'proxyUrl', 'playablePath', 'playableUrl']);
const SIDECARS = ['.script.json', '.cursor.json'];
const digest = (buffer) => createHash('sha256').update(buffer).digest();
const keyOf = (file) => process.platform === 'win32' ? file.toLowerCase() : file;

function abort(signal) {
  if (signal?.aborted) throw new Error('CuePack cancelled.');
}

function safeName(value) {
  const clean = String(value || 'Untitled project').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 100).replace(/[. ]+$/, '');
  return !clean || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(clean) ? `Project ${clean}` : clean;
}

function validateProject(project) {
  if (!project || project.version !== 1 || !Array.isArray(project.assets) || !Array.isArray(project.clips)
      || !Array.isArray(project.tracks) || !project.settings) throw new Error('This is not a supported CueTwin project.');
}

function validRelative(file) {
  if (typeof file !== 'string' || !file || file.includes('\\')) throw new Error('Invalid CuePack file path.');
  for (const part of file.split('/')) {
    if (!part || part === '.' || part === '..' || /[<>:"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part)
        || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) throw new Error(`Unsafe CuePack path: ${file}`);
  }
  return file;
}

function localPath(value, root) {
  if (/^file:/i.test(value)) return fileURLToPath(value);
  if (/^(data):/i.test(value)) return null; // Embedded images already travel in the project JSON.
  if (/^[a-z][a-z\d+.-]*:/i.test(value) && !/^[a-z]:[/\\]/i.test(value)) {
    throw new Error(`Media must be saved locally before bundling: ${value.slice(0, 160)}`);
  }
  if (!path.isAbsolute(value) && !root) throw new Error(`Save the project before bundling relative media: ${value}`);
  return path.resolve(root || '.', value.replace(/[/\\]/g, path.sep));
}

async function statFile(file) {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile()) throw new Error(`Not a media file: ${file}`);
    return stat;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function requireSpace(directory, bytes) {
  const stat = await fs.statfs(directory, { bigint: true });
  const available = stat.bavail * stat.bsize;
  const required = BigInt(bytes);
  if (available < required) {
    const gib = value => (Number(value) / 1024 ** 3).toFixed(2);
    throw new Error(`Not enough free space in ${directory}. CuePack needs ${gib(required)} GB; ${gib(available)} GB available. Choose another drive.`);
  }
}

function progressReporter(onProgress, totalBytes, phase) {
  let done = 0, last = 0;
  return (bytes, fileName, force = false) => {
    done += bytes;
    const now = Date.now();
    if (force || now - last >= 150) {
      last = now;
      onProgress?.({ phase, progress: totalBytes ? Math.min(99, done / totalBytes * 100) : 0, fileName });
    }
  };
}

async function collectProject(project, projectPath, signal) {
  validateProject(project);
  const snapshot = JSON.parse(JSON.stringify(project));
  const root = projectPath ? path.dirname(path.resolve(projectPath)) : null;
  const files = [], references = [], bySource = new Map(), destinations = new Map();
  const missing = new Set();
  const assets = new Map(snapshot.assets.map(asset => [asset.id, asset]));
  let externalRoot = '_external';
  while (root && await fs.stat(path.join(root, externalRoot)).then(() => true, () => false)) externalRoot += '_';

  async function addFile(source) {
    abort(signal);
    const key = keyOf(source);
    if (bySource.has(key)) return bySource.get(key);
    const stat = await statFile(source);
    if (!stat) throw new Error(`Missing media: ${source}\nRelink this file before exporting the project.`);
    const relative = root ? path.relative(root, source) : '..';
    const inside = relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    const volume = path.parse(source).root;
    const destination = inside ? relative.split(path.sep).join('/')
      : `${externalRoot}/${safeName(volume.replace(/[:/\\]+/g, '-') || 'root')}/${source.slice(volume.length).split(path.sep).join('/')}`;
    validRelative(destination);
    if (destinations.has(destination.toLowerCase())) throw new Error(`Two media files have conflicting names: ${destination}`);
    const index = files.length;
    destinations.set(destination.toLowerCase(), index);
    bySource.set(key, index);
    files.push({ source, path: destination, size: stat.size, mtimeMs: stat.mtimeMs });
    // Adjacent narration recovery and recorded cursor data are part of the asset.
    for (const suffix of SIDECARS) {
      if (!SIDECARS.some(s => source.endsWith(s)) && await statFile(source + suffix)) await addFile(source + suffix);
    }
    return index;
  }

  async function walk(node, pointer) {
    if (!node || typeof node !== 'object') return;
    if (node.recordingStatus) throw new Error('Finish recording and saving media before exporting a CuePack.');
    for (const [key, value] of Object.entries(node)) {
      abort(signal);
      const next = [...pointer, key];
      if (typeof value === 'string' && value && FILE_KEYS.has(key)) {
        let source;
        try {
          source = localPath(value, root);
          if (source && !await statFile(source)) throw new Error(`Missing media: ${source}\nRelink this file before exporting the project.`);
        } catch (error) {
          if (OPTIONAL_KEYS.has(key)) { delete node[key]; continue; }
          // A deleted preview proxy can be rebuilt from the original on the other PC.
          const fallback = key === 'url' ? node.path : key === 'src' ? assets.get(node.assetId)?.path : null;
          if (!fallback) {
            if (error.message.startsWith('Missing media:')) { missing.add(source); continue; }
            throw error;
          }
          source = localPath(fallback, root);
          if (source && !await statFile(source)) { missing.add(source); continue; }
        }
        if (source) references.push({ pointer: next, file: await addFile(source), url: /url$|^src$/i.test(key) });
      } else if (value && typeof value === 'object') await walk(value, next);
    }
  }
  // Do not interpret chat messages or spoken scripts as file references.
  for (const key of ['assets', 'clips', 'sequences']) await walk(snapshot[key], [key]);
  if (missing.size) {
    const paths = [...missing];
    throw new Error(`Missing media: ${paths.length} file(s)\n${paths.slice(0, 10).join('\n')}${paths.length > 10 ? `\n...and ${paths.length - 10} more.` : ''}\nRelink these files before exporting the project. Unused media-bin assets are included too.`);
  }
  return { snapshot, files, references };
}

async function writeAll(handle, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
    if (!bytesWritten) throw new Error('Could not write CuePack data.');
    offset += bytesWritten;
  }
}

async function readAll(handle, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset);
    if (!bytesRead) throw new Error('CuePack is truncated.');
    offset += bytesRead;
  }
  return buffer;
}

async function copyBytes(input, output, size, signal, onBytes) {
  const buffer = Buffer.allocUnsafe(Math.min(BLOCK_SIZE, size));
  const hash = createHash('sha256');
  for (let remaining = size; remaining > 0;) {
    abort(signal);
    const chunk = buffer.subarray(0, Math.min(buffer.length, remaining));
    await readAll(input, chunk);
    hash.update(chunk);
    await writeAll(output, chunk);
    remaining -= chunk.length;
    onBytes(chunk.length);
  }
  return hash.digest();
}

async function exportProjectPack({ project, projectPath, outputPath, signal, onProgress }) {
  if (!/\.cuepack$/i.test(outputPath)) throw new Error('Choose a .CuePack filename.');
  const notify = progress => onProgress?.({ ...progress, bundleName: path.basename(outputPath) });
  notify({ phase: 'preparing', progress: 0, fileName: path.basename(outputPath) });
  const { snapshot, files, references } = await collectProject(project, projectPath, signal);
  if (files.length > 100000) throw new Error('A CuePack supports up to 100,000 files.');
  if (files.some(file => keyOf(path.resolve(outputPath)) === keyOf(file.source))) throw new Error('The CuePack cannot replace a project asset.');
  const manifest = { format: 'CuePack', version: 1, project: snapshot, references, files: files.map(({ path: file, size }) => ({ path: file, size })) };
  const json = Buffer.from(JSON.stringify(manifest));
  if (json.length > MAX_MANIFEST) throw new Error('Project metadata is too large for a CuePack.');
  await requireSpace(path.dirname(path.resolve(outputPath)), MAGIC.length + 4 + json.length + 32 + files.reduce((n, f) => n + f.size + 32, 0));
  const size = Buffer.alloc(4); size.writeUInt32BE(json.length);
  const temporary = `${outputPath}.${randomUUID()}.partial`;
  const report = progressReporter(notify, files.reduce((n, f) => n + f.size, 0), 'exporting');
  let output;
  try {
    abort(signal);
    output = await fs.open(temporary, 'wx');
    await writeAll(output, Buffer.concat([MAGIC, size, json, digest(json)]));
    for (const file of files) {
      abort(signal);
      const input = await fs.open(file.source, 'r');
      try {
        const before = await input.stat();
        if (before.size !== file.size || before.mtimeMs !== file.mtimeMs) throw new Error(`Media changed during export: ${file.source}`);
        report(0, file.path, true);
        await writeAll(output, await copyBytes(input, output, file.size, signal, bytes => report(bytes, file.path)));
        const after = await input.stat();
        if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new Error(`Media changed during export: ${file.source}`);
      } finally { await input.close(); }
    }
    await output.sync();
    await output.close(); output = null;
    abort(signal);
    await fs.rename(temporary, outputPath);
    notify({ phase: 'done', progress: 100, fileName: path.basename(outputPath) });
    return { ok: true, path: outputPath, fileCount: files.length };
  } finally {
    await output?.close();
    await fs.unlink(temporary).catch(() => {});
  }
}

function referenceTarget(project, reference, count) {
  if (!reference || !Array.isArray(reference.pointer) || reference.pointer.length < 2 || reference.pointer.length > 100
      || !['assets', 'clips', 'sequences'].includes(reference.pointer[0])
      || !Number.isInteger(reference.file) || reference.file < 0 || reference.file >= count || typeof reference.url !== 'boolean') {
    throw new Error('Invalid CuePack media reference.');
  }
  let parent = project;
  for (const key of reference.pointer.slice(0, -1)) {
    if (typeof key !== 'string' || ['__proto__', 'constructor', 'prototype'].includes(key)
        || !parent || !Object.hasOwn(parent, key)) throw new Error('Invalid CuePack media reference.');
    parent = parent[key];
  }
  const key = reference.pointer.at(-1);
  if (!FILE_KEYS.has(key) || !parent || !Object.hasOwn(parent, key) || typeof parent[key] !== 'string') throw new Error('Invalid CuePack media reference.');
  return { parent, key };
}

async function readManifest(input) {
  const prefix = await readAll(input, Buffer.alloc(MAGIC.length + 4));
  if (!prefix.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('This file is not a CuePack.');
  const length = prefix.readUInt32BE(MAGIC.length);
  if (!length || length > MAX_MANIFEST) throw new Error('Invalid CuePack metadata size.');
  const json = await readAll(input, Buffer.alloc(length));
  if (!digest(json).equals(await readAll(input, Buffer.alloc(32)))) throw new Error('CuePack metadata is damaged.');
  const manifest = JSON.parse(json.toString('utf8'));
  if (manifest.format !== 'CuePack' || manifest.version !== 1) throw new Error('Unsupported CuePack version. Update CueTwin to import this bundle.');
  validateProject(manifest.project);
  if (!Array.isArray(manifest.files) || manifest.files.length > 100000 || !Array.isArray(manifest.references)) throw new Error('Invalid CuePack file list.');
  const names = new Set();
  let expectedSize = MAGIC.length + 4 + length + 32;
  for (const file of manifest.files) {
    const name = validRelative(file.path).toLowerCase();
    if (names.has(name) || !Number.isSafeInteger(file.size) || file.size < 0) throw new Error('Invalid or duplicate CuePack file.');
    names.add(name);
    expectedSize += file.size + 32;
    if (!Number.isSafeInteger(expectedSize)) throw new Error('CuePack is too large.');
  }
  for (const name of names) {
    const parts = name.split('/'); parts.pop();
    while (parts.length) {
      if (names.has(parts.join('/'))) throw new Error('CuePack file and folder paths conflict.');
      parts.pop();
    }
  }
  if ((await input.stat()).size !== expectedSize) throw new Error('CuePack is truncated or has unexpected data.');
  for (const reference of manifest.references) referenceTarget(manifest.project, reference, manifest.files.length);
  return manifest;
}

async function importProjectPack({ inputPath, destination, signal, onProgress }) {
  const notify = progress => onProgress?.({ ...progress, bundleName: path.basename(inputPath) });
  const input = await fs.open(inputPath, 'r');
  let staging;
  try {
    notify({ phase: 'preparing', progress: 0, fileName: path.basename(inputPath) });
    const manifest = await readManifest(input);
    abort(signal);
    const name = safeName(manifest.project.name);
    await fs.mkdir(destination, { recursive: true });
    await requireSpace(destination, Buffer.byteLength(JSON.stringify(manifest.project, null, 1)) + manifest.files.reduce((n, f) => n + f.size, 0));
    staging = await fs.mkdtemp(path.join(path.resolve(destination), '.cuepack-'));
    const report = progressReporter(notify, manifest.files.reduce((n, f) => n + f.size, 0), 'importing');
    for (const file of manifest.files) {
      abort(signal);
      const target = path.join(staging, ...file.path.split('/'));
      await fs.mkdir(path.dirname(target), { recursive: true });
      const output = await fs.open(target, 'wx');
      try {
        report(0, file.path, true);
        const hash = await copyBytes(input, output, file.size, signal, bytes => report(bytes, file.path));
        if (!hash.equals(await readAll(input, Buffer.alloc(32)))) throw new Error(`CuePack media is damaged: ${file.path}`);
      } finally { await output.close(); }
    }
    abort(signal);
    // Reserve a fresh directory. Existing projects are never overwritten.
    let finalDir;
    for (let suffix = 1; !finalDir; suffix++) {
      const candidate = path.join(path.resolve(destination), suffix === 1 ? name : `${name} ${suffix}`);
      try { await fs.mkdir(candidate); finalDir = candidate; }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    try {
      const project = manifest.project;
      for (const reference of manifest.references) {
        const { parent, key } = referenceTarget(project, reference, manifest.files.length);
        const target = path.join(finalDir, ...manifest.files[reference.file].path.split('/'));
        parent[key] = reference.url ? pathToFileURL(target).href : target;
      }
      for (const file of manifest.files.filter(f => f.path.endsWith('.script.json'))) {
        if (file.size > MAX_MANIFEST) continue;
        const target = path.join(staging, ...file.path.split('/'));
        let script;
        try { script = JSON.parse(await fs.readFile(target, 'utf8')); } catch { continue; }
        if (script && typeof script.audioPath === 'string') {
          script.audioPath = path.join(finalDir, ...file.path.slice(0, -'.script.json'.length).split('/'));
          await fs.writeFile(target, JSON.stringify(script, null, 2) + '\n');
        }
      }
      project.name = path.basename(finalDir);
      const projectName = `${project.name}.cuetwin.json`;
      await fs.writeFile(path.join(staging, projectName), JSON.stringify(project, null, 1), { flag: 'wx' });
      abort(signal);
      // Only remove our own empty reservation; rename publishes the verified tree.
      await fs.rmdir(finalDir);
      await fs.rename(staging, finalDir); staging = null;
      const projectPath = path.join(finalDir, projectName);
      notify({ phase: 'done', progress: 100, fileName: path.basename(inputPath) });
      return { ok: true, path: projectPath, dir: finalDir, project, fileCount: manifest.files.length };
    } catch (error) {
      await fs.rmdir(finalDir).catch(() => {});
      throw error;
    }
  } finally {
    await input.close();
    // staging is exclusively created by mkdtemp inside the selected destination.
    if (staging) await fs.rm(staging, { recursive: true, force: true });
  }
}

async function verifyProjectPack({ inputPath, signal, onProgress }) {
  const input = await fs.open(inputPath, 'r');
  try {
    const manifest = await readManifest(input);
    const report = progressReporter(onProgress, manifest.files.reduce((n, f) => n + f.size, 0), 'verifying');
    const buffer = Buffer.allocUnsafe(BLOCK_SIZE);
    for (const file of manifest.files) {
      const hash = createHash('sha256');
      report(0, file.path, true);
      for (let remaining = file.size; remaining > 0;) {
        abort(signal);
        const chunk = buffer.subarray(0, Math.min(buffer.length, remaining));
        await readAll(input, chunk);
        hash.update(chunk);
        remaining -= chunk.length;
        report(chunk.length, file.path);
      }
      if (!hash.digest().equals(await readAll(input, Buffer.alloc(32)))) throw new Error(`CuePack media is damaged: ${file.path}`);
    }
    abort(signal);
    onProgress?.({ phase: 'done', progress: 100, fileName: path.basename(inputPath) });
    return { ok: true, path: inputPath, fileCount: manifest.files.length };
  } finally { await input.close(); }
}

module.exports = { exportProjectPack, importProjectPack, verifyProjectPack };
