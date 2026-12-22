/**
 * Reusable overlay templates, stored one JSON file each under the CueTwin data
 * folder so every project sees the same list. Built-ins never touch disk.
 */
const fs = require('fs');
const path = require('path');

const MAX_BYTES = 2 * 1024 * 1024;

function templatesDir(userData) {
  return path.join(userData, 'templates');
}

function safeId(id) {
  const cleaned = String(id || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  return cleaned;
}

function isTemplate(value) {
  return Boolean(
    value && typeof value === 'object' && typeof value.name === 'string' && Array.isArray(value.clips) && value.clips.length > 0
      && Number.isFinite(value.durationFrames) && value.clips.every((c) => c && typeof c === 'object' && c.kind === 'text'),
  );
}

function listTemplates(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.json'));
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    try {
      const raw = fs.readFileSync(path.join(dir, name), 'utf8');
      if (raw.length > MAX_BYTES) continue;
      const parsed = JSON.parse(raw);
      if (!isTemplate(parsed)) continue;
      const id = safeId(parsed.id || path.basename(name, '.json'));
      if (!id) continue;
      out.push({ ...parsed, id, builtin: false });
    } catch {
      /* skip a broken file rather than losing the whole panel */
    }
  }
  return out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

/** Write atomically: a crash mid-write must not leave a half template that hides the rest. */
function saveTemplate(dir, template) {
  if (!isTemplate(template)) throw new Error('A template needs a name and at least one title or card clip.');
  const id = safeId(template.id) || safeId(`${template.name}-${Date.now().toString(36)}`) || `template-${Date.now().toString(36)}`;
  if (id.startsWith('builtin-')) throw new Error('That name is reserved for built-in templates.');
  const record = {
    ...template,
    id,
    builtin: false,
    createdAt: Number.isFinite(template.createdAt) ? template.createdAt : Date.now(),
  };
  const json = JSON.stringify(record, null, 2);
  if (json.length > MAX_BYTES) throw new Error('Template is too large to save.');
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${id}.json`);
  const part = `${target}.part`;
  fs.writeFileSync(part, json, 'utf8');
  fs.renameSync(part, target);
  return record;
}

function deleteTemplate(dir, id) {
  const clean = safeId(id);
  if (!clean) throw new Error('Unknown template.');
  if (clean.startsWith('builtin-')) throw new Error('Built-in templates cannot be deleted.');
  const target = path.join(dir, `${clean}.json`);
  if (!fs.existsSync(target)) return false;
  fs.unlinkSync(target);
  return true;
}

module.exports = { templatesDir, safeId, isTemplate, listTemplates, saveTemplate, deleteTemplate };
