const { test } = require('node:test');
const assert = require('node:assert/strict');
const { score } = require('../scripts/polish-eval.cjs');

test('a Polish gate rejects unresolved casual filler even when facts are preserved', () => {
  const draft = 'Okay so here I am gonna import the file and then I am gonna preview the clip.';
  const fixture = { draft, keep: ['import', 'file', 'preview', 'clip'] };
  assert.equal(score(fixture, draft).ok, false);
  assert.equal(score(fixture, "Here, I'm going to import the file.\n\nThen I'm going to preview the clip.").ok, true);
});

test('two separate Download actions must both survive', () => {
  const fixture = { draft: 'Click Download here, choose a size, then click Download to save the file.', keep: ['download', 'size'], downloadTwice: true };
  const result = score(fixture, 'Here, choose a size in the panel and click Download to save the file.');
  assert.equal(result.missingRepeatedDownload, true);
  assert.equal(result.ok, false);
});
