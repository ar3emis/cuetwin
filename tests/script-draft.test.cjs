const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { transformSync } = require('esbuild');
const m = { exports: {} };
new Function(
  'module',
  'exports',
  transformSync(fs.readFileSync('src/ai/scriptDraft.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code,
)(m, m.exports);
const {
  SCRIPT_DRAFT_PATTERNS,
  PRODUCT_SPELLINGS,
  salvageSpokenScript,
  isCopOutReply,
  looksLikeScriptOffer,
  extractScriptDraftFromReply,
  estimateSpeechSeconds,
  normalizeProductSpellings,
  targetSecondsFromRequest,
} = m.exports;

test('free-text script routing is gone', () => {
  assert.equal(typeof m.exports.isScriptOnlyRequest, 'undefined');
  assert.equal(typeof m.exports.userAskedForScript, 'undefined');
  assert.equal(typeof m.exports.userAskedToChangeProject, 'undefined');
});

test('repaired regexes match the spellings they were written for', () => {
  assert.equal(looksLikeScriptOffer('a voice-over for the opening'), true);
  assert.equal(looksLikeScriptOffer('a voiceover for the opening'), true);
  assert.equal(SCRIPT_DRAFT_PATTERNS.META_PARA.test("here's your script:"), true);
  assert.equal(SCRIPT_DRAFT_PATTERNS.META_PARA.test('here is your script:'), true);
  assert.equal(SCRIPT_DRAFT_PATTERNS.META_ANY.test("written to what's on screen"), true);
  assert.equal(isCopOutReply('Done.'), true);
  assert.equal(isCopOutReply('Done'), true);
  assert.equal(isCopOutReply('Finished.'), true);
  assert.equal(isCopOutReply('Done, and I also trimmed the tail.'), false);
  for (const rx of Object.values(SCRIPT_DRAFT_PATTERNS)) {
    assert.doesNotMatch(rx.source, /\.\.\./, `${rx} still carries a mangled ellipsis`);
  }
  for (const { variants } of PRODUCT_SPELLINGS) {
    assert.doesNotMatch(variants.source, /\.\.\./);
  }
});

test('estimateSpeechSeconds counts 2.5 words a second', () => {
  const twentyFive = Array.from({ length: 25 }, (_, i) => `word${i}`).join(' ');
  assert.equal(estimateSpeechSeconds(twentyFive), 10);
  assert.equal(estimateSpeechSeconds('  five  words   on this line '), 2);
  assert.equal(estimateSpeechSeconds(''), 0);
});

test('normalizeProductSpellings uses the app spellings', () => {
  assert.equal(normalizeProductSpellings('hyper 3d and world gen'), 'Hyper3D and WorldGen');
  assert.equal(
    normalizeProductSpellings('cue twin, chat gpt, gpt 4o, meshy and tripo in unreal engine'),
    'CueTwin, ChatGPT, GPT-4o, Meshy and Tripo in Unreal Engine',
  );
  assert.equal(normalizeProductSpellings('gaussian splats from world labs'), 'Gaussian splats from World Labs');
  assert.equal(normalizeProductSpellings('the world generation step'), 'the world generation step');
  // Global regexes must not carry lastIndex between calls.
  assert.equal(normalizeProductSpellings('Hyper3D Hyper3D'), 'Hyper3D Hyper3D');
  assert.equal(normalizeProductSpellings('hyper3d hyper3d'), 'Hyper3D Hyper3D');
});

test('targetSecondsFromRequest reads the length the user asked for', () => {
  assert.equal(targetSecondsFromRequest('a ~30 second VO'), 30);
  assert.equal(targetSecondsFromRequest('write a 20s VO for the trailer'), 20);
  assert.equal(targetSecondsFromRequest('about a minute of narration'), 60);
  assert.equal(targetSecondsFromRequest('1.5 minutes long'), 90);
  assert.equal(targetSecondsFromRequest('half a minute, hook in the first 5 seconds'), 30);
  assert.equal(targetSecondsFromRequest('cut the dead air'), null);
  assert.equal(targetSecondsFromRequest('export at 1080p'), null);
  const annotated = 'polish this\n\n[Timeline selection - live]\nclip 0: duration 45 seconds';
  assert.equal(targetSecondsFromRequest(annotated), null);
});

test('targetSecondsFromRequest reads neither the Polish hint nor the draft body', () => {
  const POLISH_HINT =
    'The user pressed the Polish script button. They are sending a draft, not asking you what to do. ' +
    'You MUST call propose_script with the full polished spoken voiceover in the script argument.';
  const draft = 'In just 5 seconds you can turn a raw recording into a finished cut with CueTwin. Try it on your next take.';
  assert.equal(targetSecondsFromRequest(`${POLISH_HINT}\n\nCurrent draft:\n${draft}`), null);
  assert.equal(targetSecondsFromRequest(`${POLISH_HINT}\n\n${draft}`), null);
  assert.equal(
    targetSecondsFromRequest(
      `Regenerate the voiceover script draft for voice "Sam". Call propose_script with a fresh version.\n\nCurrent draft:\n${draft}`,
    ),
    null,
  );
  // The request part still counts when the user actually named a length.
  assert.equal(targetSecondsFromRequest(`a 20s VO please\n\nCurrent draft:\n${draft}`), 20);
});

test('salvageSpokenScript runs only in script mode', () => {
  const take = 'Welcome to the forest. Stay on the path through the trees and keep your torch lit tonight.';
  assert.equal(salvageSpokenScript(take), null);
  assert.equal(salvageSpokenScript(take, { mode: 'default' }), null);
  assert.equal(salvageSpokenScript(take, { mode: 'script' }), take);
});

test('salvageSpokenScript never stages a cop-out or the user draft', () => {
  assert.equal(salvageSpokenScript('Done.', { mode: 'script' }), null);
  assert.equal(
    salvageSpokenScript('I did not stage a script - send that again, or press Polish script.', { mode: 'script' }),
    null,
  );
  assert.equal(salvageSpokenScript('', { mode: 'script' }), null);
  assert.match(
    salvageSpokenScript(
      '{"say":"Done.","actions":[{"tool":"propose_script","args":{"script":"Stay on the path through the trees."}}]}',
      { mode: 'script' },
    ),
    /Stay on the path/,
  );
});

test('salvageSpokenScript refuses the model explaining itself', () => {
  for (const reply of [
    'The draft runs about 52 seconds, well over the five-second target; tell me which lines to cut.',
    'The timeline has three clips on V1 totalling two minutes and there is no audio track yet on the sequence.',
    'I could not call propose_script because the script is far too long for the target length.',
    'Your script is 130 words, about 52 seconds. Shorten it to around 12 words to hit 5 seconds.',
    'There are two clips on the timeline and no voice track; the take would land at 0:00 on A1.',
  ]) {
    assert.equal(salvageSpokenScript(reply, { mode: 'script' }), null, reply);
  }
  // Commentary wrapped around a set-apart take still yields the take.
  const take = 'Welcome to the forest. Stay on the path through the trees and keep your torch lit tonight.';
  assert.equal(salvageSpokenScript(`The draft ran long, so this is shorter:\n\n\`\`\`\n${take}\n\`\`\``, { mode: 'script' }), take);
  assert.equal(salvageSpokenScript(take, { mode: 'script' }), take);
  assert.equal(typeof SCRIPT_DRAFT_PATTERNS.JOB_COMMENTARY.test, 'function');
});

test('a conversational lead-in counts only when the take is set apart', () => {
  const take = 'Welcome to the forest. Stay on the path through the trees and keep your torch lit tonight.';
  assert.equal(salvageSpokenScript(`Sure! Here's the script:\n\n${take}`, { mode: 'script' }), null);
  assert.equal(salvageSpokenScript(`I would open with this. ${take}`, { mode: 'script' }), null);
  assert.equal(salvageSpokenScript(`Sure, here it is: "${take}"`, { mode: 'script' }), take);
  assert.equal(salvageSpokenScript(`Here is the polished take:\n\n\`\`\`\n${take}\n\`\`\``, { mode: 'script' }), take);
  assert.equal(salvageSpokenScript(`Sure, here it is: “${take}”`, { mode: 'script' }), take);
});

test('extractScriptDraftFromReply still splits intro from the spoken lines', () => {
  const reply = [
    "Here's a 20-second voiceover for the opening.",
    '',
    'Welcome to the forest. Stay on the path through the trees and keep your torch lit tonight.',
    '',
    'Say if you want it spoken.',
  ].join('\n');
  const out = extractScriptDraftFromReply(reply);
  assert.ok(out);
  assert.match(out.script, /^Welcome to the forest/);
  assert.doesNotMatch(out.script, /Say if/);
  assert.match(out.intro, /voiceover/);
});
