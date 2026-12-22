/**

 * Which tools a model is offered for a given request.

 *

 * Cloud and CLI models get the whole catalog: their context windows are large

 * and the schemas cost them nothing that matters. A local model runs in a

 * window we pay for in VRAM, and the full catalog alone is ~8k tokens, so it

 * gets the core editing set plus whichever extra tools the user's own words

 * ask for. Schemas are never trimmed: a tool without its parameters is a tool

 * the model cannot call correctly, and a wrong call costs more than the tokens

 * the schema would have.

 */

import { AGENT_TOOLS } from './tools';

import { isLocalProvider } from './config';



export type AgentTool = (typeof AGENT_TOOLS)[number];



/** Always offered to local models. Every name here is a real entry in AGENT_TOOLS. */

export const CORE_TOOL_NAMES = [

  'get_project_status',

  'list_media',

  'inspect_timeline',

  'view_timeline',

  'split_clip',

  'delete_range',

  'delete_clips',

  'set_clip_range',

  'add_media_to_timeline',

  'add_text_clip',

  'remove_dead_air',

  'set_clip_volume',

  'add_transition',

  'detach_audio',

  'undo',

  'set_playhead',

  'select_clips',

  'generate_voice',

  'propose_script',

  'transcribe_media',

  'list_voices',

] as const;



/**

 * Words in the request that pull a non-core tool into a local model's catalog.

 * Matched as case-insensitive substrings, so 'analy' covers analyse/analyze

 * and 'transition' covers transitions.

 */

export const EXPANSION_KEYWORDS: Record<string, string[]> = {

  build_trailer: ['trailer', 'teaser', 'montage', 'promo', 'sizzle'],

  analyze_media: ['analy', 'scene', 'activity', 'dead air', 'silence', 'boring'],

  train_edit_style: ['style'],

  list_edit_styles: ['style'],

  set_edit_style: ['style'],

  delete_edit_style: ['style'],

  smart_edit: ['smart edit', 'auto edit', 'tidy', 'clean up the recording', 'auto-edit'],

  sync_clips_to_audio: ['sync', 'align', 'match', 'fit'],

  sync_audio_to_video: ['sync', 'align', 'match'],

  clear_timeline: ['clear', 'empty', 'start over', 'start again', 'wipe'],

  delete_empty_tracks: ['empty track', 'unused track', 'tracks'],

  remove_transitions: ['transition'],

  set_canvas: ['aspect', 'resolution', 'canvas', 'portrait', 'vertical', '4k', '1080', 'landscape', 'square', '9:16', '16:9'],

  playback: ['play', 'pause', 'stop', 'preview'],

  restore_original: ['restore', 'original', 'put back', 'bring back', 'revert'],

  redo: ['redo'],

};



/**

 * Tools whose success means the timeline should now look different. The loop

 * uses this to tell "the model edited nothing" apart from "the model only

 * looked" when the before/after snapshots match.

 */

const TIMELINE_MUTATING_TOOLS = new Set<string>([

  'split_clip',

  'delete_range',

  'delete_clips',

  'set_clip_range',

  'add_media_to_timeline',

  'add_text_clip',

  'remove_dead_air',

  'set_clip_volume',

  'add_transition',

  'remove_transitions',

  'detach_audio',

  'undo',

  'redo',

  'generate_voice',

  'build_trailer',

  'smart_edit',

  'sync_clips_to_audio',

  'sync_audio_to_video',

  'clear_timeline',

  'delete_empty_tracks',

  'restore_original',

]);



export function isTimelineMutatingTool(name: string): boolean {

  return TIMELINE_MUTATING_TOOLS.has(name);

}



const CORE = new Set<string>(CORE_TOOL_NAMES);



export function toolByName(name: string): AgentTool | undefined {

  return AGENT_TOOLS.find((t) => t.function.name === name);

}



/** Non-core tools whose keywords appear in the request, in catalog order. */

export function expansionsFor(userText: string): string[] {

  const text = String(userText || '').toLowerCase();

  const picked: string[] = [];

  for (const tool of AGENT_TOOLS) {

    const name = tool.function.name;

    if (CORE.has(name)) continue;

    const words = EXPANSION_KEYWORDS[name] || [];

    if (words.some((w) => text.includes(w.toLowerCase()))) picked.push(name);

  }

  return picked;

}



/**

 * Local script revision exposes only script tools, avoiding unrelated schemas.

 */

export function toolsForRequest(provider: string, userText: string, _scriptMode: boolean): AgentTool[] {
  if (provider === 'builtin') {
    // A Polish turn is answered as prose and staged by agent.ts: no tools, one
    // round trip, and the narration never has to fit inside a JSON string.
    if (_scriptMode) return [];
    const tools = AGENT_TOOLS;
    // All editing tools remain callable. Shorten prose only, retaining every
    // parameter, required field and enum so the bundled model gets valid schemas.
    return tools.map(tool => JSON.parse(JSON.stringify(tool, (key, value) =>
      key === 'description' && typeof value === 'string' ? value.slice(0, 260) : value)) as AgentTool);
  }


  if (!isLocalProvider({ provider: provider as Parameters<typeof isLocalProvider>[0]['provider'] })) {

    return AGENT_TOOLS;

  }

  if (_scriptMode) return AGENT_TOOLS.filter(t => ['propose_script', 'list_voices', 'transcribe_media'].includes(t.function.name));

  // Unstructured pasted narration needs clarification, not 21 edit schemas.

  if (/^(hi|hello|hey|thanks|thank you)[.! ]*$/i.test(userText.trim())) return [];
  if (userText.trim().split(/\s+/).length > 20 && !/\b(cut|trim|split|delete|remove|add|insert|move|mute|volume|fade|transition|title|caption|sync|fit|align|undo|redo|restore|clear|generate|speak|voice|voiceover|narration|script|trailer|montage|edit|media|timeline|project|play|pause|stop|preview|style|canvas|resolution|aspect|transcribe|analy[sz]e|silence|audio|video|footage)\b/i.test(userText)) return [];

  const wanted = new Set<string>([...CORE, ...expansionsFor(userText)]);

  return AGENT_TOOLS.filter((t) => wanted.has(t.function.name));

}

