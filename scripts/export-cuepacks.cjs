// Usage: node scripts/export-cuepacks.cjs <output directory> <project.cuetwin.json> ...
const fs = require('node:fs/promises');
const path = require('node:path');
const { exportProjectPack, verifyProjectPack } = require('../electron/projectPack.cjs');

(async () => {
  const [destination, ...paths] = process.argv.slice(2);
  if (!destination || !paths.length) throw new Error('Provide an output directory and saved project paths.');
  await fs.mkdir(destination, { recursive: true });
  // Capture every project before a long export; later edits cannot change this batch.
  const inputs = await Promise.all(paths.map(async projectPath => ({ projectPath, project: JSON.parse(await fs.readFile(projectPath, 'utf8')) })));
  const results = [];
  for (const input of inputs) {
    const name = path.basename(input.projectPath).replace(/\.cuetwin\.json$/i, '');
    const outputPath = path.resolve(destination, `${name}.CuePack`);
    if (await fs.stat(outputPath).then(() => true, () => false)) throw new Error(`Output already exists: ${outputPath}`);
    let last = 0, lastPhase = '';
    const onProgress = progress => {
      if (progress.phase !== lastPhase || Date.now() - last >= 10000) {
        console.log(`${name}: ${progress.phase} ${progress.progress.toFixed(1)}% ${progress.fileName}`);
        last = Date.now(); lastPhase = progress.phase;
      }
    };
    await exportProjectPack({ ...input, outputPath, onProgress });
    const verified = await verifyProjectPack({ inputPath: outputPath, onProgress });
    results.push({ ...verified, bytes: (await fs.stat(outputPath)).size });
    await fs.writeFile(path.join(destination, 'export-results.json'), JSON.stringify(results, null, 2));
    console.log(`VERIFIED ${name}: ${verified.fileCount} files`);
  }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
