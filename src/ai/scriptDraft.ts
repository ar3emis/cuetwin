/**
 * Spoken-script helpers for the chat surface: recover a draft the model
 * wrote in prose instead of handing to propose_script, keep product names
 * spelled the way the app spells them, and size a script to the length the
 * user asked for.
 *
 * None of this routes turns. Script mode is a button the user presses, so a
 * request that merely mentions a voiceover still goes through the editor.
 */

const SCRIPT_OFFER =
  /voice[\s-]?over|\bVO\b|narration|\bscript\b|spoken over|want (it|this) spoken|say if you want|~?\d+\s*-?\s*seconds?/i;

const META_PARA =
  /^(here'?s|here is|i(?:'|\u2019)ve written|i wrote|draft(?:ed)?|that'?s about|say if|want me|let me know|ready for|about \d+|~\d+|ok[,.]?\s|sure[,.]?\s)/i;

const META_ANY =
  /want (it|this|the script) spoken|approve|regenerate|written to what'?s on screen|for the opening|over the cut/i;

/**
 * Replies that open like a chat turn rather than a take. Everything after
 * the lead-in is the model talking about a script, not reading one, unless
 * it set the spoken words apart in a fence or in quotes.
 */
const CONVERSATIONAL_LEAD_IN =
  /^(?:sure|okay|ok|of course|certainly|absolutely|got it|here(?:'|\u2019)?s|here is|here are|i(?:'|\u2019)?d|i would|i(?:'|\u2019)?ve|i have|i can|i(?:'|\u2019)?ll|i will|let me)\b/i;

const COP_OUT_REPLY =
  /I did not stage a script|I did not change the project|^done\.?$|^finished\.?$/i;

/**
 * The model talking about the job instead of doing it: what the timeline
 * holds, why the draft missed its length, what it needs from the user, which
 * tool it could not call. Long enough, this used to pass as a take and Approve
 * read it out over the picture.
 */
const JOB_COMMENTARY =
  /propose_script|generate_voice|\btool\b|\btarget\b|\bseconds?\b[^.\n]*\b(?:shorten|lengthen|trim|cut)\b|too (?:long|short)|\b(?:the|this|that|your|my|a|an)\s+(?:draft|take|script|timeline|sequence|track)s?\b|\b(?:clips?|tracks?)\s+on\s+[AV]\d\b|\bon the (?:timeline|sequence)\b|\b(?:tell|let) me\b|\bwhich (?:lines?|parts?|version)\b|\b(?:would|do) you (?:like|want|prefer)\b|\bI (?:can(?:'|’)?t|cannot|could(?:n(?:'|’)?t| not)|did(?:n(?:'|’)?t| not)|was(?:n(?:'|’)?t| not) able|need|am unable|(?:'|’)m unable)\b/i;

/** The patterns above, exported so a sanity test can pin their behaviour. */
export const SCRIPT_DRAFT_PATTERNS = {
  SCRIPT_OFFER,
  META_PARA,
  META_ANY,
  CONVERSATIONAL_LEAD_IN,
  COP_OUT_REPLY,
  JOB_COMMENTARY,
} as const;

/**
 * Only the user's own words: the live selection footer goes (so
 * `voice_script=?` cannot steer parsing), and so do the hidden Polish
 * instruction and whatever sits under `Current draft:`. A number inside the
 * draft - "in just 5 seconds you can..." - is copy, not a length they asked for.
 */
function userFacingText(text: string): string {
  return String(text || '')
    .split(/\[Timeline selection/i)[0]
    .split(/\[Project state/i)[0]
    .split(/The user pressed the Polish script button/i)[0]
    .split(/Current draft:/i)[0]
    .trim();
}

/**
 * Names the voice engine hears in the user's raw text and how the app spells
 * them. Local models drift ("hyper 3d", "chat gpt"), and a misspelt product
 * in a take means re-recording it.
 */
export const PRODUCT_SPELLINGS: Array<{ canonical: string; variants: RegExp }> = [
  { canonical: 'CueTwin', variants: /\bcue[\s-]?twin\b/gi },
  { canonical: 'Hyper3D', variants: /\bhyper[\s-]?3[\s-]?d\b/gi },
  { canonical: 'WorldGen', variants: /\bworld[\s-]?gen\b/gi },
  { canonical: 'Unreal Engine', variants: /\bunreal[\s-]?engine\b/gi },
  { canonical: 'World Labs', variants: /\bworld[\s-]?labs\b/gi },
  // No trailing boundary: "splats" and "splatting" keep their ending.
  { canonical: 'Gaussian splat', variants: /\bgaussian[\s-]?splat/gi },
  { canonical: 'Athian Games', variants: /\bathian[\s-]?games\b/gi },
  { canonical: 'ChatGPT', variants: /\bchat[\s-]?gpt\b/gi },
  { canonical: 'GPT-4o', variants: /\bgpt[\s-]?4[\s-]?o\b/gi },
  { canonical: 'Meshy', variants: /\bmeshy\b/gi },
  { canonical: 'Tripo', variants: /\btripo\b/gi },
];

export function normalizeProductSpellings(text: string): string {
  let out = String(text || '');
  for (const { canonical, variants } of PRODUCT_SPELLINGS) {
    out = out.replace(variants, canonical);
  }
  return out;
}

/** Conversational narration lands near 150 wpm - 2.5 words a second. */
export function estimateSpeechSeconds(text: string): number {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean).length;
  return words / 2.5;
}

const SECONDS_ASK = /(\d+(?:\.\d+)?)\s*-?\s*(?:seconds?|secs?|s)\b/i;
const MINUTES_ASK = /(\d+(?:\.\d+)?|half a|an?|one|two|three|four|five)\s*-?\s*(?:minutes?|mins?)\b/i;
const MINUTE_WORDS: Record<string, number> = {
  'half a': 0.5,
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
};
/** Longer than this is not a voiceover request, it is a number in passing. */
const MAX_TARGET_SECONDS = 30 * 60;

/**
 * The spoken length the user asked for - "~30 seconds", "a minute", "20s VO".
 * Null when the request names no length, so the caller keeps its default.
 */
export function targetSecondsFromRequest(userText: string): number | null {
  const t = userFacingText(userText).toLowerCase();
  const secs = t.match(SECONDS_ASK);
  const mins = t.match(MINUTES_ASK);
  // Whichever came first is the length; a later one is usually a beat inside
  // it ("a minute long, hook in the first 5 seconds").
  const useMinutes =
    !!mins && (!secs || (mins.index ?? Infinity) < (secs.index ?? Infinity));
  let seconds: number | null = null;
  if (useMinutes && mins) {
    const word = mins[1].trim();
    const value = MINUTE_WORDS[word] ?? Number(word);
    if (Number.isFinite(value)) seconds = value * 60;
  } else if (secs) {
    const value = Number(secs[1]);
    if (Number.isFinite(value)) seconds = value;
  }
  if (seconds == null || seconds <= 0 || seconds > MAX_TARGET_SECONDS) return null;
  return Math.round(seconds);
}

export function looksLikeScriptOffer(reply: string): boolean {
  return SCRIPT_OFFER.test(reply) || /here'?s a|here is a|i(?:'|\u2019)ve written/i.test(reply);
}

function isMetaParagraph(p: string): boolean {
  const t = p.trim();
  if (!t) return true;
  if (META_PARA.test(t)) return true;
  if (META_ANY.test(t) && t.length < 280) return true;
  // Short framing lines that aren't the spoken take.
  if (t.length < 90 && /voice[\s-]?over|\bVO\b|narration|opening|on screen/i.test(t)) return true;
  return false;
}

export function isCopOutReply(text: string): boolean {
  return COP_OUT_REPLY.test(String(text || '').trim());
}

export function isJobCommentary(text: string): boolean {
  return JOB_COMMENTARY.test(String(text || ''));
}

function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function scriptFromJson(text: string): string | null {
  const m = text.match(/"script"\s*:\s*"((?:\\.|[^"\\])*)"/);
  if (!m) return null;
  try {
    const script = JSON.parse(`"${m[1]}"`);
    return typeof script === 'string' && script.trim().length > 20 ? script.trim() : null;
  } catch {
    return null;
  }
}

/**
 * A take the model set apart from its own words: a code fence, or a quoted
 * block long enough to be lines rather than a title.
 */
function setApartBlock(text: string): { block: string; match: string } | null {
  const fence = text.match(/```(?:[\w-]*)?\n([\s\S]*?)```/);
  if (fence && wordCount(fence[1]) >= 8) return { block: fence[1].trim(), match: fence[0] };
  const quoted = text.match(/["\u201c]([\s\S]{40,}?)["\u201d]/);
  if (quoted && wordCount(quoted[1]) >= 8) return { block: quoted[1].trim(), match: quoted[0] };
  return null;
}

/** Tool names or the model refusing: never a take, however close to the draft. */
const STRONG_COMMENTARY =
  /propose_script|generate_voice|\btool\b|\b(?:would|do) you (?:like|want|prefer)\b|\blet me know\b|\bI (?:can(?:'|\u2019)?t|cannot|could(?:n(?:'|\u2019)?t| not)|was(?:n(?:'|\u2019)?t| not) able|am unable|(?:'|\u2019)m unable)\b/i;

function contentWords(text: string): string[] {
  return (String(text || '').toLowerCase().match(/[a-z0-9\u00c0-\u024f']{4,}/g) || []).map((w) => w.replace(/'s$/, ''));
}

/**
 * The reply as a take when it is a close rewrite of the draft the user sent:
 * a framing first line ("Sure, here's the polished script:") and a trailing
 * "let me know..." line are dropped, and most of what is left must be the
 * draft's own vocabulary at roughly the draft's length. Commentary about a
 * draft shares few of its words; a polish shares most of them.
 */
export function rewriteOfSource(reply: string, source?: string): string | null {
  const src = String(source || '').trim();
  if (!src) return null;
  const vocab = new Set(contentWords(src));
  const overlap = (text: string): number => {
    const mine = Array.from(new Set(contentWords(text)));
    return mine.length ? mine.filter((w) => vocab.has(w)).length / mine.length : 0;
  };
  // A framing line is dropped only when it is not the draft's own words:
  // "Ok, so now I want to..." can be the first spoken line.
  const framing = (line: string): boolean => {
    const t = line.trim();
    return !t || (t.length <= 160 && (/:\s*$/.test(t) || isMetaParagraph(t)) && overlap(t) < 0.3);
  };
  let lines = String(reply || '').replace(/\r\n/g, '\n').trim().split('\n');
  while (lines.length > 1 && framing(lines[0])) lines = lines.slice(1);
  while (lines.length > 1 && framing(lines[lines.length - 1])) lines = lines.slice(0, -1);
  let body = lines.join('\n').trim();
  // Same framing sentence inline: "Sure, here's the polished version: ..."
  body = body.replace(/^(?:sure|okay|ok|of course|certainly|absolutely|got it)[,.!]?\s+here(?:'|\u2019)?s[^:\n]{0,80}:\s*/i, '').trim();
  if (!body || STRONG_COMMENTARY.test(body) || isCopOutReply(body)) return null;
  const words = wordCount(body);
  const srcWords = wordCount(src);
  if (words < 8 || words < srcWords * 0.35 || words > srcWords * 2.5 + 20) return null;
  return overlap(body) >= 0.45 ? body : null;
}

/**
 * Last-chance spoken copy when the model forgot propose_script.
 *
 * Only the Polish / Regenerate path may ask for this: an ordinary reply that
 * happens to mention a voiceover is the model talking, not a take, and
 * promoting it to an Approve card put words on the timeline nobody asked for.
 * A reply that opens conversationally counts only if the take is fenced or
 * quoted - the rest of such a reply is commentary. Bare prose counts only
 * when it reads as spoken copy, not as the model explaining the timeline or
 * why the length did not work out. There is no fallback to the user's own
 * draft: if the model produced nothing, the chat says so.
 */
export function salvageSpokenScript(
  reply: string,
  opts?: { mode?: 'default' | 'script'; source?: string },
): string | null {
  if (opts?.mode !== 'script') return null;
  const raw = String(reply || '').trim();
  if (!raw || isCopOutReply(raw)) return null;
  const fromJson = scriptFromJson(raw);
  if (fromJson) return fromJson;
  if (CONVERSATIONAL_LEAD_IN.test(raw)) {
    const apart = setApartBlock(raw);
    if (apart) return apart.block;
    // Polish: spoken copy opens "Okay, so..." as often as chat does - the
    // owner's own drafts do. When the reply is plainly a rewrite of the draft
    // it was given, it is the take, not the model talking about one.
    return rewriteOfSource(raw, opts?.source);
  }
  const apart = setApartBlock(raw);
  if (apart) return apart.block;
  const extracted = extractScriptDraftFromReply(raw);
  if (isJobCommentary(extracted?.script || raw)) {
    // Narration about an editor legitimately says "the timeline" or "a
    // track"; a close rewrite of the draft is still the take.
    return STRONG_COMMENTARY.test(raw) ? null : rewriteOfSource(raw, opts?.source);
  }
  if (extracted?.script) return extracted.script;
  if (raw.length >= 40 && wordCount(raw) >= 8 && !/^\s*\{/.test(raw) && !/"actions"\s*:/.test(raw)) {
    return raw;
  }
  return null;
}

export function extractScriptDraftFromReply(
  reply: string,
): { intro: string; script: string } | null {
  const text = reply.replace(/\r\n/g, '\n').trim();
  if (!text || text.length < 40) return null;
  if (!looksLikeScriptOffer(text)) return null;

  const apart = setApartBlock(text);
  if (apart) {
    const intro = text
      .replace(apart.match, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return { intro: intro.slice(0, 600), script: apart.block };
  }

  const paras = text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paras.length >= 2) {
    let start = 0;
    let end = paras.length;
    while (start < end && isMetaParagraph(paras[start])) start += 1;
    while (end > start && isMetaParagraph(paras[end - 1])) end -= 1;
    if (start < end) {
      const script = paras.slice(start, end).join('\n\n').trim();
      const intro = paras.slice(0, start).join('\n\n').trim();
      if (script.length >= 25 && wordCount(script) >= 8) {
        return { intro, script };
      }
    }
  }

  // Single blob: drop a leading framing sentence and a trailing "say if..." sentence.
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length >= 2) {
    let start = 0;
    let end = lines.length;
    while (start < end && isMetaParagraph(lines[start])) start += 1;
    while (end > start && isMetaParagraph(lines[end - 1])) end -= 1;
    if (start < end) {
      const script = lines.slice(start, end).join('\n').trim();
      const intro = lines.slice(0, start).join(' ').trim();
      if (script.length >= 25 && wordCount(script) >= 8) {
        return { intro, script };
      }
    }
  }

  return null;
}

/**
 * Script mode that came back without a reviewable take. Shown as an error so
 * it is obvious nothing was staged, with whatever the model did say kept
 * underneath for context.
 */
export function polishMissNotice(reply: string, isPolish: boolean): string {
  const what = isPolish ? 'Polish script' : 'Regenerate';
  const said = String(reply || '').trim();
  return `Error: ${what} did not return a script to review, so there is nothing to Approve. Press ${what} again${
    said ? ' - the model replied:\n\n' + said : '.'
  }`;
}
