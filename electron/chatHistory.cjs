const fs = require('fs');
const path = require('path');

function validHistory(history) {
  return history?.version === 1 && Number.isFinite(history.savedAt) && Array.isArray(history.messages)
    && history.messages.every((message) => message && typeof message.id === 'string'
      && ['user', 'assistant', 'system'].includes(message.role) && typeof message.content === 'string'
      && Number.isFinite(message.timestamp));
}

function read(userData) {
  const file = path.join(userData, 'chat-history.json');
  for (const target of [file, `${file}.bak`]) {
    try {
      const history = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (validHistory(history)) return { ok: true, history };
    } catch { /* First run or interrupted write: try the recovery copy. */ }
  }
  return { ok: true, history: null };
}

function write(userData, history) {
  if (!validHistory(history)) return { ok: false, error: 'Invalid chat history.' };
  try {
    const file = path.join(userData, 'chat-history.json');
    const current = read(userData).history;
    if (current && current.savedAt > history.savedAt) return { ok: true };
    fs.mkdirSync(userData, { recursive: true });
    fs.writeFileSync(`${file}.part`, JSON.stringify(history));
    if (current) fs.writeFileSync(`${file}.bak`, JSON.stringify(current));
    fs.renameSync(`${file}.part`, file);
    return { ok: true };
  } catch (error) { return { ok: false, error: String(error.message || error) }; }
}

module.exports = { read, write };
