import { useProjectStore } from '../store/projectStore';
import { captureVoiceDestination } from '../media/voicePlacement';
import type {
  ActivityAnalysis,
  AspectPreset,
  ClipKind,
  MediaAsset,
  MotionAnalysis,
  ProgressKind,
  ResolutionPreset,
  ScriptDraftMeta,
  SilenceAnalysis,
  SilenceSegment,
  TimelineClip,
  TitleBarAnalysis,
  VoiceScriptSource,
} from '../types';
import { planEdit } from '../edit/smartEdit';
import {
  deleteStyle,
  getActiveStyle,
  getActiveStyleId,
  listStyleVideos,
  listStyles,
  setActiveStyleId,
  trainStyleFromVideos,
} from '../edit/editStyle';
import {
  VOICE_DEFAULTS,
  qualityTable,
  fetchAudioAsBase64,
  fetchChunkAsBase64,
  nextVoiceChunkStartFrame,
  shouldStreamVoiceChunks,
  displayedVoiceProgress,
  startGeneration,
  waitForJob,
  cancelJob,
  type VoiceJobStatus,
} from '../media/voiceClone';
import {
  buildVoiceGeneration,
  chunkScriptsForTake,
  saveVoiceScriptManifest,
  scriptForClipEditor,
  scriptForVoiceRegenerate,
  wavSecondsFromBase64,
  voiceGenerationOf,
} from '../media/voiceGeneration';
import {
  SELECTED_VOICE_KEY,
  chooseVoice,
  getSelectedVoiceId,
  getVoiceLibrary,
  openProjectPath,
  waitForVoiceReady,
} from '../media/voiceLibrary';
import {
  TARGET_PARAMS,
  addTransitionTool,
  deleteClipsTool,
  describeSelection,
  detachAudioTool,
  inspectTimelineTool,
  removeTransitionsTool,
  selectClipsTool,
  selectedClips,
  setClipVolumeTool,
  splitClipTool,
  syncAudioToVideoTool,
  syncClipsToAudioTool,
  deleteEmptyTracksTool,
} from './timelineTools';
import {
  applyArgAliases,
  coerceToolArgs,
  parseToolArgs,
  validateToolArgs,
  type JsonSchema,
} from './toolArgs';
import { estimateSpeechSeconds, normalizeProductSpellings } from './scriptDraft';
import { v4 as uuid } from 'uuid';
import { loadElevenLabsPrefs } from '../media/elevenLabs';
import { getAudioMixSettings } from '../media/audioMixSettings';

export type ToolProgress = (message: string, kind?: ProgressKind) => void;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Draft produced by propose_script during a turn - UI claims it after the agent finishes. */
export type PendingScriptProposal = ScriptDraftMeta & { note?: string };

const pendingScriptByRun = new Map<string, PendingScriptProposal>();
const runIdBySignal = new WeakMap<AbortSignal, string>();
/** Last staged draft - claimed if runId lookup misses (JSON fallback / missing signal). */
let latestScriptProposal: { runId: string; proposal: PendingScriptProposal } | null = null;

export function bindScriptRun(signal: AbortSignal | undefined, runId: string) {
  if (signal) runIdBySignal.set(signal, runId);
}

export function takePendingScriptProposal(runId?: string): PendingScriptProposal | null {
  if (runId && pendingScriptByRun.has(runId)) {
    const next = pendingScriptByRun.get(runId) || null;
    pendingScriptByRun.delete(runId);
    if (latestScriptProposal?.runId === runId) latestScriptProposal = null;
    return next;
  }
  if (latestScriptProposal) {
    const { runId: rid, proposal } = latestScriptProposal;
    latestScriptProposal = null;
    pendingScriptByRun.delete(rid);
    return proposal;
  }
  if (runId) return null;
  const first = pendingScriptByRun.keys().next();
  if (first.done) return null;
  const next = pendingScriptByRun.get(first.value) || null;
  pendingScriptByRun.delete(first.value);
  return next;
}

export function peekPendingScriptProposal(): PendingScriptProposal | null {
  if (latestScriptProposal) return latestScriptProposal.proposal;
  const first = pendingScriptByRun.values().next();
  return first.done ? null : first.value;
}

/** Canvas presets the store knows how to size; the schema enums and set_canvas check against the same lists. */
const ASPECT_PRESETS: AspectPreset[] = ['16:9', '9:16', '1:1', '4:5', '21:9'];
const RESOLUTION_PRESETS: ResolutionPreset[] = ['720p', '1080p', '1440p', '4K'];

export const AGENT_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'get_project_status',
      description: 'Get current project status: media library, timeline clips, playhead, settings.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'list_media',
      description: 'List imported media assets with ids, names, and kinds.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'build_trailer',
      description:
        'Build a paced trailer on the timeline step-by-step from imported media. Use when the user wants a trailer, montage, promo, or cinematic edit. Does NOT dump every clip - selects and sequences them.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Main title card text' },
          themes: {
            type: 'array',
            items: { type: 'string' },
            description: 'Act labels in order, e.g. ["City","Traffic","Crowds"]',
          },
          max_shots: { type: 'number', description: 'Max visual shots to use (4-8 typical)' },
          play_when_done: { type: 'boolean', description: 'Start preview after assembly' },
        },
        required: ['title'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'analyze_media',
      description:
        'Inspect a media file with ffmpeg: real duration, resolution, fps, and where the dead air (silence) is. Call this BEFORE cutting a long recording so you know what you are working with.',
      parameters: {
        type: 'object',
        properties: {
          asset_id: { type: 'string' },
          name_query: { type: 'string', description: 'Substring match against media name' },
          silence_threshold_db: {
            type: 'number',
            description: 'Loudness below this (dBFS) counts as silence. Default -32.',
          },
          min_silence_seconds: {
            type: 'number',
            description: 'Ignore quiet stretches shorter than this. Default 1.0.',
          },
          include_video: {
            type: 'boolean',
            description: 'Also scan the picture for visual activity. Default true.',
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'transcribe_media',
      description:
        'Transcribe the speech in an existing media file to text, on-device via Whisper. If the file already has a saved voice_script from generation or approval, that exact text is returned and Whisper is not run. Use this to find out what was said on recordings that were not synthesized, to write captions, or to polish a script FROM footage already on the timeline. This does NOT generate new speech - for that, use generate_voice.',
      parameters: {
        type: 'object',
        properties: {
          asset_id: { type: 'string' },
          name_query: { type: 'string', description: 'Substring match against media name' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'list_voices',
      description:
        'List the voices in this user\'s local library (id, name, engine, whether they are ready). Call this when the user asks which voices exist, or before propose_script / generate_voice if you are unsure. Pass provider "elevenlabs" to list the ElevenLabs account voices instead (id, name, category, own voice or not) plus the plan and remaining credits.',
      parameters: {
        type: 'object',
        properties: {
          provider: { type: 'string', enum: ['local', 'elevenlabs'], description: 'Which voices to list. Default local.' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'propose_script',
      description:
        'Propose a voiceover / narration script for the user to approve, regenerate, or cancel in the chat UI. The script box is already editable - there is no Edit button. Use this whenever you WRITE a script that should later be spoken. Do NOT call generate_voice in the same turn - speech only runs after they press Approve. Pass the exact speakable words in script, and the voice id they named (or omit to use the selected local voice).',
      parameters: {
        type: 'object',
        properties: {
          script: {
            type: 'string',
            description: 'The exact words that will be spoken if the user approves. Required.',
          },
          voice: {
            type: 'string',
            description: 'Voice id from list_voices. Defaults to the selected local voice.',
          },
          note: {
            type: 'string',
            description: 'Optional short note shown above the script (tone, length, beat).',
          },
          add_to_timeline: {
            type: 'boolean',
            description: 'If approved, place the take on an audio track. Default true.',
          },
          target_seconds: {
            type: 'number',
            description:
              'How long the spoken take should run, when the user asked for a length ("~30 seconds", "a minute"). The tool estimates the script at 2.5 words per second and refuses drafts outside 0.5x-1.5x of this.',
          },
        },
        required: ['script'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'generate_voice',
      description:
        'Synthesize speech NOW with a ready voice, save each sentence WAV into the media library, and place lines on an audio track as they finish (the user can play the start while later lines still generate). Use ONLY when the user already gave the exact words to speak, or explicitly said to skip review / just speak it. When a selected audio clip already has voice_script, pass that exact text - do not transcribe_media first. When you are writing a new script for them, call propose_script instead and wait for Approve.',
      parameters: {
        type: 'object',
        properties: {
          text: {
            type: 'string',
            description:
              'The exact words to speak. If omitted and the selected audio clip has voice_script, that saved script is used.',
          },
          voice: {
            type: 'string',
            description: 'Voice id from list_voices. Defaults to the selected local voice.',
          },
          add_to_timeline: {
            type: 'boolean',
            description: 'Place the take on an audio track. Default true.',
          },
          start_seconds: {
            type: 'number',
            description:
              'Timeline time to place the take. Omit to put a new take at the playhead, or a replacement where the old take was.',
          },
          replace_clip_ids: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Audio clip ids to overwrite. Omit to replace the selected audio-only take. Pass an empty list to add a new clip at the playhead.',
          },
          candidates: {
            type: 'number',
            description:
              'Takes to try before keeping the cleanest. Omit to use Accurate (most re-rolls). 1 is fastest.',
          },
          provider: {
            type: 'string',
            enum: ['local', 'elevenlabs'],
            description:
              'Where to synthesize. "elevenlabs" uses the ElevenLabs voice, model and settings saved in the Voice tab (the user\'s own account); `voice` may name another ElevenLabs voice id. Default local.',
          },
          model_id: {
            type: 'string',
            description: 'ElevenLabs model id (e.g. eleven_v4). Defaults to the model saved in the Voice tab.',
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'list_edit_styles',
      description:
        'List the user\'s trained editorial styles (pacing learned from their finished videos) and which one is active. "none" means the agent should use its own judgement.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'train_edit_style',
      description:
        'Learn a named editorial style from videos uploaded in Style Studio (not the project media library). Measures shot length, cut rate, and how much talking they keep. Tell the user to open Style Studio to upload or drop a folder if the style library is empty. Re-training the same name overwrites it. After training, it becomes the active style unless activate is false.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Style name, e.g. "Tutorial walkthrough" or "Shorts".' },
          asset_ids: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Style Studio videos (ids or paths) to learn from. Omit to use every video uploaded in Style Studio.',
          },
          name_query: {
            type: 'string',
            description: 'If set, only Style Studio videos whose filename contains this substring.',
          },
          activate: {
            type: 'boolean',
            description: 'Make this the active style after training. Default true.',
          },
        },
        required: ['name'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'set_edit_style',
      description:
        'Choose which trained editorial style the agent should follow, or turn styles off. Pass style_id "none" (or empty) for no preferred style - the agent then edits with its own intelligence.',
      parameters: {
        type: 'object',
        properties: {
          style_id: {
            type: 'string',
            description: 'Id from list_edit_styles, or "none" to clear.',
          },
        },
        required: ['style_id'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'delete_edit_style',
      description: 'Delete a trained editorial style. Does not touch the source videos.',
      parameters: {
        type: 'object',
        properties: { style_id: { type: 'string' } },
        required: ['style_id'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'smart_edit',
      description:
        'Edit a screen recording of an AI agent driving another app (Blender, a DAW, an IDE). Scores the two halves of the screen separately, then keeps the parts where the app viewport is actually changing at full speed, SPEEDS UP the parts where the agent is only writing text, and cuts dead air plus any stretch where an unrelated app (browser, chat client, inbox) is fullscreen. Use this instead of remove_dead_air whenever the recording has little or no narration, or when the user asks to "speed up the boring parts", "show it working without the waiting", or complains that irrelevant windows are still on screen.',
      parameters: {
        type: 'object',
        properties: {
          asset_id: { type: 'string' },
          name_query: { type: 'string' },
          split_x: {
            type: 'number',
            description:
              'Where the screen divides, as a fraction of width 0-1. Default 0.48 (app on the left, agent chat on the right). Set ~0.5 for an even split, or lower if the viewport is narrower.',
          },
          speed_rate: {
            type: 'number',
            description:
              'Playback rate for stretches where only the agent is writing. Default 4. Use 2-3 for a gentler feel, 6-8 for very long generations.',
          },
          viewport_threshold: {
            type: 'number',
            description: 'How much the viewport half must change to count as real work. Default 0.8.',
          },
          pane_threshold: {
            type: 'number',
            description: 'How much the agent half must change to count as writing. Default 0.35.',
          },
          off_topic_luma: {
            type: 'number',
            description:
              'Mean brightness (0-255) above which the viewport half is assumed to be an unrelated fullscreen app and is cut. Default 125. Lower it if off-topic screens are surviving; raise it if a bright viewport is being cut.',
          },
          keep_dead_air: {
            type: 'boolean',
            description:
              'Ramp idle stretches at dead_rate instead of cutting them. Default false.',
          },
          detect_wrong_app: {
            type: 'boolean',
            description:
              'Also cut stretches where the right-hand pane is showing a DIFFERENT project or a browser rather than the one being worked on. Default true. Region activity cannot catch this on its own - a different project\'s chat and the right one move identically - so this samples the pane\'s title strip instead. Turn off only if legitimate content is being cut.',
          },
          title_bright_min: {
            type: 'number',
            description:
              'Below this mean brightness (0-255) the title strip is not the expected app. Default 210, tuned for a near-white chat header against darker/coloured browser toolbars.',
          },
          off_app_yields_to_viewport: {
            type: 'boolean',
            description:
              'Keep a stretch when the app viewport is genuinely changing, even if the title strip says the wrong app. Default true - when the editor goes fullscreen there is no chat header to read, and without this the most valuable footage gets cut. Set false only if off-project screens are surviving.',
          },
          title_sat_max: {
            type: 'number',
            description:
              'Above this mean saturation (0-255) the strip is a coloured toolbar, not the expected app. Default 12.',
          },
          pane_dilation_seconds: {
            type: 'number',
            description:
              'Bridge gaps up to this long between bursts of agent output so one long generation stays a single sped-up run instead of being chopped into fragments and cut. Default 4. Raise it (6-10) if long thinking pauses are still being cut instead of sped up.',
          },
          viewport_dilation_seconds: {
            type: 'number',
            description: 'Same bridging for viewport activity. Default 1.5.',
          },
          dead_rate: { type: 'number', description: 'Rate for idle stretches when keep_dead_air. Default 8.' },
          pad_seconds: { type: 'number', description: 'Realtime kept around each surviving run. Default 0.4.' },
          min_segment_seconds: { type: 'number', description: 'Drop survivors shorter than this. Default 0.8.' },
          sample_fps: {
            type: 'number',
            description: 'Analysis sample rate. Default 2. Raise to 4 for finer cuts on fast-moving material.',
          },
          replace_timeline: { type: 'boolean', description: 'Clear the timeline first. Default true.' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'view_timeline',
      description:
        'LOOK AT the footage. Grabs still frames from the timeline (or one media file) and returns them as images you can actually see, each labelled with its timeline timecode and the clip it came from. Use this whenever the user refers to what is on screen - "remove the Unreal parts", "cut the bit where I open the tree editor", "what is in this recording" - instead of asking them for filenames. Sample broadly first, then zoom into a range to find exact cut points.',
      parameters: {
        type: 'object',
        properties: {
          start_seconds: { type: 'number', description: 'Timeline start of the range. Default 0.' },
          end_seconds: { type: 'number', description: 'Timeline end. Defaults to the end of the timeline.' },
          count: {
            type: 'number',
            description: 'How many frames to sample across the range. Default 12, max 24.',
          },
          asset_id: {
            type: 'string',
            description: 'Look at a media file directly instead of the timeline. Times are then source times.',
          },
          name_query: {
            type: 'string',
            description: 'Like asset_id, but by a substring of the media name.',
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'delete_range',
      description:
        'Remove a time range from the timeline and close the gap. Use after view_timeline has shown you which stretch is unwanted.',
      parameters: {
        type: 'object',
        properties: {
          start_seconds: { type: 'number', description: 'Timeline time where the cut begins, in seconds.' },
          end_seconds: {
            type: 'number',
            description: 'Timeline time where the cut ends, in seconds. Must be after start_seconds.',
          },
          track_id: { type: 'string', description: 'Only cut this track (from inspect_timeline). Defaults to every track.' },
        },
        required: ['start_seconds', 'end_seconds'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'remove_dead_air',
      description:
        'Cut the useless parts out of a recording and rebuild the timeline from only what is worth keeping. Keeps a stretch if there is speech OR the picture is visibly changing, so quiet-but-active screen work survives. Refuses and reports back if the result would remove more than max_remove_percent. This is the tool for "edit out the boring bits", "remove silence", "professionally cut this down", "tighten this recording".',
      parameters: {
        type: 'object',
        properties: {
          asset_id: { type: 'string' },
          name_query: { type: 'string' },
          silence_threshold_db: { type: 'number', description: 'Default -32 dBFS.' },
          min_silence_seconds: {
            type: 'number',
            description: 'Only silences longer than this are cut. Default 1.2.',
          },
          pad_seconds: {
            type: 'number',
            description: 'Breathing room kept around each surviving segment. Default 0.25.',
          },
          min_keep_seconds: {
            type: 'number',
            description: 'Discard surviving fragments shorter than this. Default 0.6.',
          },
          merge_gap_seconds: {
            type: 'number',
            description:
              'Join neighbouring keeps separated by less than this. Default 1.5. Raise it (3-5) for a calmer, more professional cut with fewer jump cuts.',
          },
          use_video: {
            type: 'boolean',
            description:
              'Also keep stretches where the picture changes even if nobody is talking. Default true. Only set false for audio-only material.',
          },
          scene_threshold: {
            type: 'number',
            description: 'How much the picture must change to count as activity (0-1). Default 0.03.',
          },
          motion_window_seconds: {
            type: 'number',
            description:
              'How many seconds each visual change vouches for around it. Default 4. Lower it (2) for tighter cuts on busy screens.',
          },
          max_remove_percent: {
            type: 'number',
            description:
              'Refuse the edit if it would cut more than this share of the recording. Default 80. Only raise to 100 if the user explicitly confirms they want an extreme cut.',
          },
          max_clips: { type: 'number', description: 'Safety cap on clip count. Default 400.' },
          replace_timeline: { type: 'boolean', description: 'Clear the timeline first. Default true.' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'set_clip_range',
      description:
        'Trim a timeline clip to a source in/out range in seconds (relative to the original media).',
      parameters: {
        type: 'object',
        properties: {
          clip_id: { type: 'string', description: 'Clip to trim (from inspect_timeline). Omit to use the selected clip.' },
          in_seconds: {
            type: 'number',
            description: 'Source time the clip should start from, in seconds into the original file.',
          },
          out_seconds: {
            type: 'number',
            description: 'Source time the clip should end at, in seconds into the original file. Must be after in_seconds.',
          },
        },
        required: ['in_seconds', 'out_seconds'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'sync_clips_to_audio',
      description:
        'Retime EXISTING selected video/image clips in place so they start with the selected audio and fill its duration. Never adds clips. Use when they say "fit the video to the voiceover" or "make the picture match the music". Defaults to the selected video and selected audio. Speeds the picture, not the target audio. Do not fake this with set_clip_range or add_media_to_timeline.',
      parameters: {
        type: 'object',
        properties: {
          ...TARGET_PARAMS,
          audio_clip_id: { type: 'string', description: 'The audio clip to fit to. Omit to use selected / overlapping / longest audio.' },
          audio_track_id: { type: 'string', description: 'Use every audio clip on this track as the span.' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'sync_audio_to_video',
      description:
        'Retime EXISTING selected audio in place so it starts with the selected video and covers those frames. Never adds or duplicates clips. Use when they say "sync the audio to the video", "match the audio to these frames", "edit the selected video with the selected audio", or "lock this sound to this picture". Defaults to the selected audio and selected video. One call does the whole job; do not call add_media_to_timeline.',
      parameters: {
        type: 'object',
        properties: {
          ...TARGET_PARAMS,
          audio_clip_id: { type: 'string', description: 'The audio clip to retime. Omit to use the selected audio.' },
          audio_track_id: { type: 'string', description: 'Use every audio clip on this track.' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'add_text_clip',
      description: 'Add a text/title overlay to the timeline.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'The words shown on screen.' },
          start_seconds: {
            type: 'number',
            description: 'Timeline time the title appears, in seconds. Default: the playhead.',
          },
          duration_seconds: {
            type: 'number',
            description: 'How long it stays on screen, in seconds. Default 3.',
          },
        },
        required: ['text'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'add_media_to_timeline',
      description:
        'Add a NEW clip from the media library. FORBIDDEN when the user asked to edit, sync, match, or work on clips already on the timeline, or when that file is already a selected clip. Those jobs use sync_audio_to_video, sync_clips_to_audio, set_clip_range, split_clip, or delete_clips - never this. Only use this when they explicitly want another copy added (e.g. "put this file on the timeline").',
      parameters: {
        type: 'object',
        properties: {
          asset_id: { type: 'string' },
          name_query: { type: 'string', description: 'Substring match against media name' },
          start_seconds: { type: 'number' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'clear_timeline',
      description: 'Remove all clips from the timeline.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'inspect_timeline',
      description:
        'List the clips on the timeline with their ids, tracks, timeline in/out, source in/out, speed, volume and whether they are selected - plus every transition. Use this when you need ids for a named clip, a track, a cut, or "the second one". If the user already has a clip selected, you already know the target from Selection - do not inspect just to ask them which clip.',
      parameters: {
        type: 'object',
        properties: {
          start_seconds: { type: 'number', description: 'Only clips overlapping this range.' },
          end_seconds: { type: 'number' },
          track_id: { type: 'string' },
          selected_only: { type: 'boolean', description: 'Only what the user has selected.' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'select_clips',
      description:
        'Change what is selected in the timeline, so the user can see what you mean or act on it themselves: "select everything after 2 minutes", "select the clips on A1", "select the intro". Also the way to stage a set of clips before telling the user what you would do to them.',
      parameters: {
        type: 'object',
        properties: {
          ...TARGET_PARAMS,
          mode: {
            type: 'string',
            enum: ['replace', 'add', 'clear'],
            description: 'replace (default) / add to the current selection / clear it.',
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'split_clip',
      description:
        'Cut the clip under a point in two. Defaults to the playhead; pass seconds to split somewhere else ("split at 1:23", "cut here"). Linked picture and sound split together.',
      parameters: {
        type: 'object',
        properties: {
          seconds: { type: 'number', description: 'Timeline time to split at. Default: the playhead.' },
          clip_id: { type: 'string', description: 'Prefer this clip when several stack under the point.' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'delete_clips',
      description:
        'Delete clips from the timeline. With no target it deletes what the user has selected - "delete this", "remove these". Target a range, a track or names to delete other things. Gaps close when Magnet is on.',
      parameters: { type: 'object', properties: { ...TARGET_PARAMS }, additionalProperties: false },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'delete_empty_tracks',
      description:
        'Remove empty timeline tracks. Never deletes a track that still has clips. Pass track_id to delete one empty track, or omit it to delete every extra empty track (keeps at least one video, audio, and text track).',
      parameters: {
        type: 'object',
        properties: {
          track_id: { type: 'string', description: 'Delete this empty track only. Omit to delete all extra empty tracks.' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'detach_audio',
      description:
        'Detach the audio from video clips: the sound moves onto an audio track as its own clip and the picture goes silent, so they can be trimmed, slipped or deleted independently - "detach the audio", "separate the sound", "split audio and video", "mute the video but keep the audio". Defaults to the selection, or every video clip when nothing is selected.',
      parameters: { type: 'object', properties: { ...TARGET_PARAMS }, additionalProperties: false },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'set_clip_volume',
      description:
        'Mute, unmute or set the gain of clips: "mute this", "turn the music down to 30%", "silence the video track". Defaults to the selection.',
      parameters: {
        type: 'object',
        properties: {
          ...TARGET_PARAMS,
          volume: { type: 'number', description: '0 = silent, 1 = original, up to 2. Values over 2 are read as a percentage.' },
          duck: { type: 'number', description: 'Ducking: while these clips play, every other audio clip they overlap (music, even in another section) is pulled down by this fraction, 0.6 = 60% quieter. 0 turns it off. Alone it leaves volume unchanged.' },
          mute: { type: 'boolean', description: 'true mutes, false restores to 1.' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'add_transition',
      description:
        'Put a transition on the cut(s) between video clips that touch on the same track. Target one cut with from_clip_id+to_clip_id or at_seconds, the cuts inside a selection/range/track, or target:"all" for every cut ("add dissolves between all the clips"). A cut is skipped when a clip has no spare footage beyond it - the result says which, so you can trim or pick a shorter duration. Defaults to the cuts inside the selection, else every cut.',
      parameters: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['fade', 'dissolve', 'morph', 'box', 'wipe', 'slide', 'zoom', 'fastzoom'],
            description: 'Default dissolve. fade = dip to black. fastzoom = snappy zip punch-zoom.',
          },
          duration_seconds: { type: 'number', description: 'Default about 1s. Clamped to what the clips can lend.' },
          from_clip_id: { type: 'string', description: 'With to_clip_id: exactly this cut.' },
          to_clip_id: { type: 'string' },
          at_seconds: { type: 'number', description: 'The cut nearest this timeline time.' },
          ...TARGET_PARAMS,
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'remove_transitions',
      description:
        'Remove transitions. Same targeting as add_transition, or transition_id from inspect_timeline. Defaults to the cuts inside the selection, else all.',
      parameters: {
        type: 'object',
        properties: {
          transition_id: { type: 'string' },
          from_clip_id: { type: 'string' },
          to_clip_id: { type: 'string' },
          at_seconds: { type: 'number' },
          ...TARGET_PARAMS,
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'set_canvas',
      description: 'Set aspect ratio and/or resolution.',
      parameters: {
        type: 'object',
        properties: {
          aspect: { type: 'string', enum: ASPECT_PRESETS, description: 'Frame shape. 9:16 is portrait/vertical.' },
          resolution: { type: 'string', enum: RESOLUTION_PRESETS, description: 'Output size on the long edge.' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'set_playhead',
      description: 'Move the playhead to a time in seconds.',
      parameters: {
        type: 'object',
        properties: { seconds: { type: 'number' } },
        required: ['seconds'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'playback',
      description: 'Play or pause the preview. "stop" pauses and returns the playhead to the start.',
      parameters: {
        type: 'object',
        properties: { action: { type: 'string', enum: ['play', 'pause', 'stop'] } },
        required: ['action'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'restore_original',
      description:
        'Rebuild the timeline from the untouched source files, full length, in chronological ' +
        'order. The imported media on disk is never modified by cutting, so nothing is ever ' +
        'lost: use this to get back to the raw footage when the user says the edit went wrong, ' +
        'too much was cut, or they want to start over. Never claim removed footage is ' +
        'unrecoverable - it is not.',
      parameters: {
        type: 'object',
        properties: {
          asset_names: {
            type: 'array',
            items: { type: 'string' },
            description: 'Restore only these files. Omit to restore every imported file.',
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'undo',
      description:
        'Undo the last timeline edit(s). Use this whenever the user says a cut was wrong, ' +
        'asks to undo, revert, go back, or restore what you removed - do not tell them to ' +
        'press Ctrl+Z themselves. Returns what was undone and what is left to undo.',
      parameters: {
        type: 'object',
        properties: {
          steps: {
            type: 'number',
            description: 'How many edits to step back. Defaults to 1.',
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'redo',
      description: 'Re-apply edits that were just undone.',
      parameters: {
        type: 'object',
        properties: {
          steps: { type: 'number', description: 'How many edits to step forward. Defaults to 1.' },
        },
        additionalProperties: false,
      },
    },
  },
];

function sortChronological(assets: MediaAsset[]): MediaAsset[] {
  return [...assets].sort((a, b) => {
    const ka = timeKey(a.name);
    const kb = timeKey(b.name);
    return ka - kb || a.name.localeCompare(b.name);
  });
}

function timeKey(name: string): number {
  const m = name.match(/(\d{4})[-_.]?(\d{2})[-_.]?(\d{2}).*?(\d{2})[-_.]?(\d{2})[-_.]?(\d{2})/);
  if (!m) return 0;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
}

function pickSpread(list: MediaAsset[], count: number): MediaAsset[] {
  if (list.length <= count) return list;
  const out: MediaAsset[] = [];
  for (let i = 0; i < count; i++) {
    const idx = Math.round((i * (list.length - 1)) / Math.max(1, count - 1));
    out.push(list[idx]);
  }
  const seen = new Set<string>();
  return out.filter((a) => (seen.has(a.id) ? false : (seen.add(a.id), true)));
}

function splitContiguous<T>(arr: T[], parts: number): T[][] {
  const n = Math.max(1, parts);
  const size = Math.ceil(arr.length / n);
  const chunks: T[][] = [];
  for (let i = 0; i < n; i++) {
    const slice = arr.slice(i * size, (i + 1) * size);
    if (slice.length) chunks.push(slice);
  }
  return chunks;
}

function makeText(
  text: string,
  startFrame: number,
  durationFrames: number,
  trackId: string,
  opts?: { fontSize?: number; color?: string },
): TimelineClip {
  return {
    id: uuid(),
    kind: 'text',
    trackId,
    name: text.slice(0, 28),
    startFrame,
    durationFrames,
    trimBefore: 0,
    volume: 1,
    text,
    color: opts?.color || '#f4f7fb',
    fontSize: opts?.fontSize || 72,
  };
}

function makeMedia(
  asset: MediaAsset,
  startFrame: number,
  durationFrames: number,
  trackId: string,
  trimBefore: number,
  volume = 1,
): TimelineClip {
  return {
    id: uuid(),
    assetId: asset.id,
    linkId: `link-${asset.id}`,
    kind: asset.kind as TimelineClip['kind'],
    trackId,
    name: asset.name,
    startFrame,
    durationFrames,
    trimBefore,
    volume,
    src: asset.url,
    color: asset.thumbColor,
  };
}

async function buildTrailerTool(
  args: {
    title?: string;
    themes?: string[];
    max_shots?: number;
    play_when_done?: boolean;
  },
  onProgress: ToolProgress,
): Promise<string> {
  const store = useProjectStore.getState();
  const visualsAll = sortChronological(
    store.assets.filter((a) => a.kind === 'video' || a.kind === 'image'),
  );
  const audios = store.assets.filter((a) => a.kind === 'audio');

  if (!visualsAll.length) {
    return JSON.stringify({
      ok: false,
      error: 'No video/image media imported. Ask the user to click Import first.',
    });
  }

  const title = (args.title || 'Trailer').trim();
  const themes =
    args.themes && args.themes.length
      ? args.themes.map((t) => t.trim()).filter(Boolean)
      : ['Highlights'];
  const maxShots = Math.min(8, Math.max(4, Math.round(args.max_shots || 6)));
  const picked = pickSpread(visualsAll, Math.min(maxShots, visualsAll.length));
  const styleShot = getActiveStyle()?.trailerShotSeconds;

  store.setPlaying(false);
  store.clearTimeline();
  onProgress(`Planning "${title}" with ${picked.length}/${visualsAll.length} shots...`);
  await wait(400);

  const fps = store.settings.fps;
  const videoTrack = store.tracks.find((t) => t.kind === 'video')!.id;
  const audioTrack = store.tracks.find((t) => t.kind === 'audio')!.id;
  const textTrack = store.tracks.find((t) => t.kind === 'text')!.id;

  let cursor = 0;
  const pacing = styleShot
    ? new Array(8).fill(Number(styleShot.toFixed(1)))
    : [2.2, 2.4, 2.0, 1.6, 2.4, 1.8, 2.2, 1.5];

  // cold open
  if (picked[0]) {
    onProgress(`1. Cold open - ${picked[0].name}`);
    await wait(550);
    const dur = Math.round(pacing[0] * fps);
    store.appendClips([makeMedia(picked[0], cursor, dur, videoTrack, Math.round(0.5 * fps))]);
    cursor += dur;
    store.setPlayhead(cursor);
  }

  // title
  onProgress(`2. Title card - ${title}`);
  await wait(550);
  const titleDur = Math.round(2.4 * fps);
  store.appendClips([
    makeText(title, cursor, titleDur, textTrack, { fontSize: 78 }),
    makeText(themes.join(' - '), cursor + Math.round(0.5 * fps), titleDur - Math.round(0.5 * fps), textTrack, {
      fontSize: 32,
      color: '#3dd6c6',
    }),
  ]);
  cursor += titleDur;

  const rest = picked.slice(1);
  const chunks = splitContiguous(rest, themes.length);
  let step = 3;
  let paceIdx = 1;

  for (let i = 0; i < chunks.length; i++) {
    const theme = themes[i] || themes[themes.length - 1];
    const sectionDur = Math.round(1.3 * fps);
    onProgress(`${step}. Act - ${theme}`);
    step += 1;
    await wait(450);
    store.appendClips([makeText(theme.toUpperCase(), cursor, sectionDur, textTrack, { fontSize: 56, color: '#3dd6c6' })]);
    cursor += sectionDur;

    for (const asset of chunks[i]) {
      const sec = pacing[paceIdx % pacing.length];
      paceIdx += 1;
      const dur = Math.round(sec * fps);
      const trim = Math.round((0.4 + ((paceIdx * 1.3) % 3.5)) * fps);
      onProgress(`${step}. Cut - ${asset.name} (${sec.toFixed(1)}s)`);
      step += 1;
      await wait(600);
      store.appendClips([makeMedia(asset, cursor, Math.min(dur, asset.durationFrames), videoTrack, trim)]);
      cursor += dur;
      store.setPlayhead(Math.max(0, cursor - 1));
    }
  }

  onProgress(`${step}. Outro`);
  await wait(450);
  const outroDur = Math.round(2.2 * fps);
  store.appendClips([
    makeText(title, cursor, outroDur, textTrack, { fontSize: 64 }),
    makeText('CueTwin', cursor + Math.round(0.4 * fps), outroDur - Math.round(0.4 * fps), textTrack, {
      fontSize: 28,
      color: '#3dd6c6',
    }),
  ]);
  cursor += outroDur;

  if (audios[0]) {
    onProgress('Laying audio bed...');
    await wait(350);
    store.appendClips([makeMedia(audios[0], 0, cursor, audioTrack, 0, 0.7)]);
  }

  store.setPlayhead(0);
  if (args.play_when_done !== false) store.setPlaying(true);

  return JSON.stringify({
    ok: true,
    title,
    themes,
    shots_used: picked.map((p) => p.name),
    duration_seconds: Number((cursor / fps).toFixed(1)),
    canvas: `${store.settings.aspect} ${store.settings.resolution}`,
  });
}

// ---------------------------------------------------------------------------
// ffmpeg-backed analysis + auto-cut
// ---------------------------------------------------------------------------

const analysisCache = new Map<string, SilenceAnalysis>();
const motionCache = new Map<string, MotionAnalysis>();
// Region scans decode the whole file, so re-tuning thresholds must not re-scan.
const activityCache = new Map<string, ActivityAnalysis>();
const titleCache = new Map<string, TitleBarAnalysis>();

/**
 * Turn the timestamps where the picture changed into "the screen was busy here"
 * intervals. Keyframes land every couple of seconds, so each change vouches for
 * the span around it rather than a single instant.
 */
function motionIntervals(changes: number[], window: number, duration: number): KeepSegment[] {
  const out: KeepSegment[] = [];
  for (const t of changes) {
    const start = Math.max(0, t - window / 2);
    const end = Math.min(duration, t + window / 2);
    const last = out[out.length - 1];
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else out.push({ start, end });
  }
  return out;
}

function unionSegments(a: KeepSegment[], b: KeepSegment[]): KeepSegment[] {
  const all = [...a, ...b].sort((x, y) => x.start - y.start);
  const out: KeepSegment[] = [];
  for (const seg of all) {
    const last = out[out.length - 1];
    if (last && seg.start <= last.end) last.end = Math.max(last.end, seg.end);
    else out.push({ ...seg });
  }
  return out;
}

function assetQueryOf(args: Record<string, unknown>): string {
  if (typeof args.asset_id === 'string' && args.asset_id.trim()) return args.asset_id.trim();
  if (typeof args.name_query === 'string' && args.name_query.trim()) return args.name_query.trim();
  return '';
}

/**
 * The media file a tool call means. With no asset_id/name_query the longest
 * video is the recording the user almost always means; but a query that
 * matches nothing must NOT quietly fall through to it - the model would then
 * cut the wrong file and report success.
 */
function resolveAsset(args: Record<string, unknown>): MediaAsset | null {
  const store = useProjectStore.getState();
  if (typeof args.asset_id === 'string' && args.asset_id.trim()) {
    const byId = store.assets.find((a) => a.id === args.asset_id);
    if (byId) return byId;
  }
  if (typeof args.name_query === 'string' && args.name_query.trim()) {
    const q = args.name_query.trim().toLowerCase();
    const byName = store.assets.find((a) => a.name.toLowerCase().includes(q));
    if (byName) return byName;
  }
  if (assetQueryOf(args)) return null;
  const videos = store.assets.filter((a) => a.kind === 'video');
  if (videos.length) {
    return videos.reduce((best, a) => (a.durationFrames > best.durationFrames ? a : best), videos[0]);
  }
  return store.assets[store.assets.length - 1] || null;
}

/** Why resolveAsset came back empty, with the names the model can pick from. */
function assetNotFound(args: Record<string, unknown>): string {
  const store = useProjectStore.getState();
  if (!store.assets.length) {
    return JSON.stringify({ ok: false, error: 'No media imported yet - ask the user to click Import.' });
  }
  const query = assetQueryOf(args);
  return JSON.stringify({
    ok: false,
    error: query ? `No asset matched "${query}".` : 'No asset matched.',
    candidates: store.assets.slice(0, 10).map((a) => ({ id: a.id, name: a.name, kind: a.kind })),
  });
}

function bridgeMissing(): string {
  return JSON.stringify({
    ok: false,
    error:
      'ffmpeg analysis is only available in the desktop app (the Electron bridge is not present in this window).',
  });
}

const transcriptCache = new Map<string, { ok: true; text: string; segments: Array<{ start: number; end: number; text: string }> }>();

async function transcribeMediaTool(
  args: Record<string, unknown>,
  onProgress: ToolProgress,
): Promise<string> {
  const bridge = window.cuetwin;
  if (!bridge?.transcribeMedia) return bridgeMissing();

  const asset = resolveAsset(args);
  if (!asset) return assetNotFound(args);
  if (!asset.path || !/[\\/]/.test(asset.path)) {
    return JSON.stringify({ ok: false, error: `No file path for "${asset.name}". Re-import it through the Import button.` });
  }
  if (asset.kind === 'video' && asset.hasAudio === false) {
    return JSON.stringify({ ok: false, error: `${asset.name} has no audio track to transcribe.` });
  }

  const cached = transcriptCache.get(asset.path);
  if (cached) return JSON.stringify({ ...cached, asset: asset.name, asset_id: asset.id, cached: true });

  const saved = scriptForVoiceRegenerate(asset.voiceGeneration);
  if (saved) {
    return JSON.stringify({
      ok: true,
      text: saved,
      source: 'saved_script',
      voice_id: asset.voiceGeneration?.voiceId,
      asset: asset.name,
      asset_id: asset.id,
      hint: `Saved ${asset.voiceGeneration?.scriptSource || 'audio'} script for this asset.`,
    });
  }

  onProgress(`Transcribing ${asset.name} locally with Whisper...`);
  const result = await bridge.transcribeMedia(asset.path, { jobId: asset.path });
  if (!result.ok) return JSON.stringify({ ok: false, error: result.error });

  const payload = { ok: true as const, text: result.text || '', segments: result.segments || [] };
  transcriptCache.set(asset.path, payload);
  return JSON.stringify({ ...payload, asset: asset.name, asset_id: asset.id });
}

function getAudioDuration(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const el = new Audio();
    el.preload = 'metadata';
    el.onloadedmetadata = () => {
      const d = el.duration;
      Number.isFinite(d) && d > 0 ? resolve(d) : reject(new Error('No duration.'));
    };
    el.onerror = () => reject(new Error('Could not decode audio.'));
    el.src = url;
  });
}

async function listVoicesTool(args: Record<string, unknown> = {}): Promise<string> {
  if (args.provider === 'elevenlabs') {
    const catalog = await window.cuetwin?.elevenLabsCatalog?.().catch((err: unknown) => ({
      ok: false as const, error: err instanceof Error ? err.message : 'Could not reach ElevenLabs.',
    }));
    if (!catalog) return JSON.stringify({ ok: false, error: 'ElevenLabs voices need the desktop app.' });
    if (!catalog.ok) return JSON.stringify({ ok: false, error: catalog.error });
    return JSON.stringify({
      ok: true,
      provider: 'elevenlabs',
      selected: loadElevenLabsPrefs().voiceId || null,
      plan: catalog.usage,
      voices: catalog.voices.map((v) => ({ id: v.id, name: v.name, category: v.category, group: v.group, own: v.isOwner })),
    });
  }
  try {
    const library = await getVoiceLibrary();
    return JSON.stringify({
      ok: true,
      default: library.default,
      voices: library.voices.map((v) => ({
        id: v.id,
        name: v.name,
        engine: v.engine,
        mode: v.mode,
        ready: v.ready,
      })),
    });
  } catch (err) {
    return JSON.stringify({
      ok: false,
      error: err instanceof Error ? err.message : 'Could not reach the voice engine.',
    });
  }
}

const countWords = (text: string) => text.split(/\s+/).filter(Boolean).length;

/** Fewer words than this is a title or a refusal, not a voiceover. */
const MIN_SCRIPT_WORDS = 8;

async function proposeScriptTool(args: Record<string, unknown>, runId?: string): Promise<string> {
  // The voice engine reads whatever gets staged, so product names are fixed
  // before the draft is shown - not after the user hears "hyper three dee".
  const script = normalizeProductSpellings(String(args.script || '').trim());
  if (!script) return JSON.stringify({ ok: false, error: 'Need a script to propose.' });
  const words = countWords(script);
  if (words < MIN_SCRIPT_WORDS) {
    return JSON.stringify({
      ok: false,
      error: `That is ${words} word(s), not a voiceover. Pass the full spoken script (at least ${MIN_SCRIPT_WORDS} words) in script.`,
    });
  }
  const estimatedSeconds = Number(estimateSpeechSeconds(script).toFixed(1));
  const targetSeconds =
    typeof args.target_seconds === 'number' && Number.isFinite(args.target_seconds) && args.target_seconds > 0
      ? args.target_seconds
      : undefined;
  if (targetSeconds && (estimatedSeconds < targetSeconds * 0.5 || estimatedSeconds > targetSeconds * 1.5)) {
    return JSON.stringify({
      ok: false,
      error: `script is ${estimatedSeconds}s, target is ${targetSeconds}s - ${estimatedSeconds < targetSeconds ? 'lengthen' : 'shorten'} it and call propose_script again.`,
      estimated_seconds: estimatedSeconds,
      target_seconds: targetSeconds,
      words,
    });
  }

  // Stage immediately. Do not wait on the voice engine - a cold start used to
  // freeze the chat for minutes after the model had already written the script.
  const preferred =
    (typeof args.voice === 'string' && args.voice.trim()) ||
    getSelectedVoiceId() ||
    '';
  let voiceId: string | undefined = preferred || undefined;
  let voiceName: string | undefined = preferred || undefined;
  let voiceWarning: string | undefined;
  const library = await Promise.race([
    getVoiceLibrary().catch(() => null),
    wait(1500).then(() => null),
  ]);
  if (library) {
    voiceId = chooseVoice(library, preferred || library.default || '') || voiceId;
    const preset = library.voices.find((v) => v.id === voiceId);
    voiceName = preset?.name || voiceId;
    if (!preset?.ready) {
      voiceWarning =
        'No cloned voice is ready yet - Approve will need a ready voice in Voice Studio.';
    }
  } else if (!voiceId) {
    voiceWarning = 'Approve will use the Voice dropdown selection when you generate speech.';
  }

  const note = typeof args.note === 'string' ? args.note.trim() : '';
  const proposal: PendingScriptProposal = {
    status: 'pending',
    script,
    voiceId,
    voiceName,
    addToTimeline: args.add_to_timeline !== false,
    // New takes always land on the playhead. Agents often pass start_seconds: 0.
    startSeconds: undefined,
    ...(note ? { note } : {}),
  };
  const key = runId || `anon-${Date.now()}`;
  pendingScriptByRun.set(key, proposal);
  latestScriptProposal = { runId: key, proposal };

  return JSON.stringify({
    ok: true,
    awaiting_approval: true,
    script,
    words,
    estimated_seconds: estimatedSeconds,
    target_seconds: targetSeconds,
    voice: voiceName,
    voice_id: voiceId,
    note: note || undefined,
    warning: voiceWarning,
    hint: 'Stop here. Tell the user the draft is ready in chat for Approve / Regenerate / Cancel. The script box is already editable. Do not call generate_voice until they approve.',
  });
}

async function persistGeneratedWav(dataBase64: string, projectPath: string): Promise<{
  path: string;
  url: string;
  name: string;
  seconds: number;
  probed: boolean;
}> {
  const res = await window.cuetwin?.saveRecording({
    dataBase64,
    extension: 'wav',
    projectPath,
    kind: 'voiceover',
  });
  if (!res?.ok || !res.path || !res.url) {
    throw new Error(res?.error || 'Could not save the generated audio.');
  }
  const headerSeconds = wavSecondsFromBase64(dataBase64);
  let seconds = headerSeconds || res.durationSeconds || 0;
  let probed = seconds > 0;
  if (!probed) {
    try {
      seconds = await getAudioDuration(res.url);
      probed = seconds > 0;
    } catch {
      seconds = 0;
    }
  }
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error('Could not read this take\'s duration. The line was not placed.');
  }
  return { path: res.path, url: res.url, name: res.name || 'voice.wav', seconds, probed };
}

function voiceProgressLine(s: VoiceJobStatus, signal: AbortSignal | undefined, onProgress: ToolProgress) {
  if (signal?.aborted) return;
  if ((s.candidates_total ?? 1) > 1 && s.candidate) {
    onProgress(`Generating take ${s.candidate} of ${s.candidates_total}...`, 'tool');
    return;
  }
  if (typeof s.phase === 'string' && s.phase.startsWith('line ')) {
    onProgress(`${s.phase === 'verifying' ? 'Checking' : 'Generating'} ${s.phase}`, 'tool');
    return;
  }
  onProgress(displayedVoiceProgress(s).label, 'tool');
}

function placedVoiceResult(
  ok: boolean,
  cancelled: boolean,
  fps: number,
  voice: string,
  voiceId: string,
  assets: MediaAsset[],
  clips: TimelineClip[],
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  const seconds = assets.reduce((sum, asset) => sum + asset.durationFrames, 0) / fps;
  return {
    ok,
    cancelled: cancelled || undefined,
    voice,
    voice_id: voiceId,
    seconds: assets.length ? Number(seconds.toFixed(2)) : undefined,
    chunks: assets.length || undefined,
    asset_id: assets[0]?.id,
    asset_ids: assets.length ? assets.map((a) => a.id) : undefined,
    asset_name: assets[0]?.name,
    added_to_timeline: clips.length > 0,
    clip_id: clips[0]?.id,
    clip_ids: clips.length ? clips.map((c) => c.id) : undefined,
    start_seconds: clips[0] ? Number((clips[0].startFrame / fps).toFixed(2)) : undefined,
    ...extra,
  };
}

/** Shared TTS path used by the generate_voice tool and the chat Approve button. */
export async function synthesizeVoiceFromScript(
  args: {
    text: string;
    voice?: string;
    add_to_timeline?: boolean;
    start_seconds?: number;
    candidates?: number;
    scriptSource?: VoiceScriptSource;
    replaceClipIds?: string[];
  },
  onProgress: ToolProgress,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const text = String(args.text || '').trim();
  if (!text) return { ok: false, error: 'Need the script text to speak.' };
  if (signal?.aborted) return { ok: false, cancelled: true, error: 'Stopped.' };

  const destination = captureVoiceDestination(args);

  const preferred =
    (typeof args.voice === 'string' && args.voice.trim()) ||
    localStorage.getItem(SELECTED_VOICE_KEY) ||
    '';

  const ready = await waitForVoiceReady(preferred, (msg) => onProgress(msg, 'status'));
  if (signal?.aborted) return { ok: false, cancelled: true, error: 'Stopped.' };
  if (!ready.ok) {
    return { ok: false, error: ready.error };
  }

  const library = ready.library;
  const voiceId = ready.voiceId;
  const preset = library.voices.find((v) => v.id === voiceId);
  if (!preset?.ready) {
    return {
      ok: false,
      error: 'No cloned voice is ready in this app.',
      voices: library.voices,
    };
  }

  const trained =
    preset.engine === 'gptsovits' || preset.engine === 'qwen3' || preset.mode === 'professional';

  const placedAssets: MediaAsset[] = [];
  const placedClips: TimelineClip[] = [];
  const generationGroupId = uuid();
  const quality = qualityTable(preset.engine).accurate;
  const voiceParams = {
    temperature: preset.engine === 'qwen3' ? VOICE_DEFAULTS.temperature : trained ? Math.min(VOICE_DEFAULTS.temperature, VOICE_DEFAULTS.temperature) : VOICE_DEFAULTS.temperature,
    speed: trained ? 1.0 : VOICE_DEFAULTS.speed,
    pauseMs: VOICE_DEFAULTS.pauseMs,
    seed: null as number | null,
    candidates: quality.candidates,
    chunkRetries: quality.chunkRetries,
    language: 'English',
    cfgStrength: VOICE_DEFAULTS.cfgStrength,
    nfeStep: VOICE_DEFAULTS.nfeStep,
    topK: VOICE_DEFAULTS.topK,
    topP: VOICE_DEFAULTS.topP,
    repetitionPenalty: VOICE_DEFAULTS.repetitionPenalty,
  };
  let chunkScripts = chunkScriptsForTake(text, 1);

  try {
    const rawCandidates = Number(args.candidates);
    if (Number.isFinite(rawCandidates)) {
      voiceParams.candidates = Math.max(1, Math.min(5, Math.round(rawCandidates)));
      // Candidate count controls whole takes, not pronunciation checking.
      // A single take must still retry misread words in Accurate mode.
      if (preset.engine !== 'qwen3') {
        voiceParams.chunkRetries = Math.min(3, voiceParams.candidates);
      }
    }
    onProgress(`Generating ${preset.name} voice (Accurate)...`, 'tool');

    let job = '';
    let requireFinalVerification = false;
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        const started = await startGeneration({
          text,
          voice: voiceId,
          ...voiceParams,
        });
        job = started.job;
        requireFinalVerification = started.require_final_verification !== false;
        chunkScripts = chunkScriptsForTake(text, started.chunks || 1, started.chunk_scripts);
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const transient = /failed to fetch|network|503|not running|ECONNREFUSED/i.test(msg);
        if (!transient || attempt === 7) {
          return { ok: false, error: msg || 'Could not start voice generation.' };
        }
        onProgress('Voice engine still warming - retrying...', 'status');
        await waitForVoiceReady(voiceId, (m) => onProgress(m, 'status'));
        await new Promise((r) => setTimeout(r, 1200));
      }
    }
    if (!job) return { ok: false, error: 'Could not start voice generation.' };
    if (signal?.aborted) {
      await cancelJob(job);
      return { ok: false, cancelled: true, error: 'Stopped.' };
    }

    const addToTimeline = args.add_to_timeline !== false;
    const fps = destination.fps;
    const replaceIds = Array.isArray(args.replaceClipIds)
      ? args.replaceClipIds.map(String).filter(Boolean)
      : [];
    const resolveStart = () => Math.round(destination.startSeconds * fps);
    const slug = text.replace(/\s+/g, ' ').slice(0, 36);
    const estimatedTotalFrames = Math.max(
      fps,
      Math.round((text.split(/\s+/).filter(Boolean).length / 2.5) * fps),
    );
    let nextStartFrame: number | null = null;
    let historyCommitted = false;
    let streamChunks = !requireFinalVerification;

    const placeSavedTake = async (
      saved: { path: string; url: string; name: string; seconds: number; probed: boolean },
      label: string,
      startFrame: number,
      stripSpanFrames: number,
      script: string,
      chunkCount = 1,
    ) => {
      const durationFrames = Math.max(1, Math.ceil(saved.seconds * fps));
      const chunkIndex = chunkCount > 1 ? placedAssets.length : 0;
      const generation = buildVoiceGeneration({
        script,
        fullScript: script,
        voiceId,
        voiceName: preset.name,
        scriptSource: args.scriptSource || 'generated',
        chunkIndex,
        chunkCount,
        generationGroupId,
        params: voiceParams,
      });
      const asset: MediaAsset = {
        id: uuid(),
        name: label,
        kind: 'audio',
        path: saved.path,
        url: saved.url,
        durationFrames,
        hasAudio: true,
        probed: saved.probed,
        thumbColor: '#c084fc',
        voiceGeneration: generation,
      };
      const clip: TimelineClip = {
        id: uuid(), assetId: asset.id, kind: 'audio',
        trackId: destination.trackId,
        name: asset.name, startFrame, durationFrames, trimBefore: 0, volume: 1,
        src: asset.url, color: '#c084fc', voiceGeneration: generation,
      };
      await saveVoiceScriptManifest(asset, addToTimeline ? clip : undefined);
      const placed = destination.place(asset, addToTimeline ? clip : null, fps, stripSpanFrames,
        historyCommitted ? undefined : replaceIds.length ? 'Regenerate voice take' : 'Add generated voice line');
      historyCommitted = true;
      placedAssets.push(placed.asset);
      if (placed.clip) placedClips.push(placed.clip);
      return placed.clip;
    };

    const ingestReadyChunks = async (s: VoiceJobStatus) => {
      if (!streamChunks) return;
      if (!shouldStreamVoiceChunks(s)) {
        streamChunks = false;
        return;
      }
      const done = Math.max(0, s.chunks_done || 0);
      const total = Math.max(0, s.chunks_total || 0);
      if (total < 1 || chunkScripts.length !== total || chunkScripts.some(script => !script.trim())) {
        // An old service without authoritative chunk text gets one complete take.
        streamChunks = false;
        return;
      }
      while (placedAssets.length < done) {
        if (signal?.aborted) return;
        const index = placedAssets.length;
        const saved = await persistGeneratedWav(await fetchChunkAsBase64(job, index), destination.projectPath);
        const startFrame =
          nextStartFrame == null ? resolveStart() : nextStartFrame;
        const label =
          total > 1
            ? `${preset.name} (${index + 1}/${total})`
            : saved.name || `${preset.name} - ${slug}`;
        const stripSpan =
          index === 0
            ? Math.max(estimatedTotalFrames, Math.round(saved.seconds * fps))
            : Math.round(saved.seconds * fps);
        const clip = await placeSavedTake(saved, label, startFrame, stripSpan, chunkScripts[index], total);
        const endFrame = startFrame + Math.max(1, Math.ceil(saved.seconds * fps));
        const gapMs = Array.isArray(s.gaps_ms) ? s.gaps_ms[index] : s.pause_ms;
        nextStartFrame = nextVoiceChunkStartFrame(endFrame, VOICE_DEFAULTS.pauseMs, fps, gapMs);
        if (addToTimeline && index === 0) {
          onProgress(
            total > 1
              ? `Line 1 of ${total} is on the timeline - you can play it while the rest generate.`
              : 'Voice line is on the timeline - you can play it now.',
            'status',
          );
        } else if (addToTimeline && total > 1) {
          onProgress(`Placed line ${index + 1} of ${total}.`, 'tool');
        }
      }
    };

    const final = await waitForJob(
      job,
      async (s) => {
        voiceProgressLine(s, signal, onProgress);
        if (s.chunk_scripts?.length) {
          chunkScripts = chunkScriptsForTake(text, s.chunks_total || chunkScripts.length, s.chunk_scripts);
        }
        try {
          await ingestReadyChunks(s);
        } catch {
          // Next poll retries the same chunk index.
        }
      },
      signal,
    );
    if (signal?.aborted) {
      return placedVoiceResult(false, true, fps, preset.name, voiceId, placedAssets, placedClips, {
        error: 'Stopped.',
      });
    }
    try {
      await ingestReadyChunks(final);
    } catch {
      for (let attempt = 0; attempt < 4; attempt++) {
        await wait(250);
        try {
          await ingestReadyChunks(final);
          break;
        } catch {
          /* keep waiting for the last sentence file */
        }
      }
    }
    if (final.acceptedWithReview) {
      onProgress('Speech flagged for review - using the best candidate anyway.', 'status');
    }

    if (streamChunks && placedAssets.length > 0) {
      return placedVoiceResult(true, false, fps, preset.name, voiceId, placedAssets, placedClips, {
        needs_review: !!final.acceptedWithReview,
        warning: final.acceptedWithReview
          ? 'Read-back still flagged this take; the best candidate was kept for you to listen to.'
          : undefined,
      });
    }

    if (!final.file) return { ok: false, error: 'Generation finished without a file.' };

    const saved = await persistGeneratedWav(await fetchAudioAsBase64(final.file), destination.projectPath);
    const startFrame =
      nextStartFrame == null ? resolveStart() : nextStartFrame;
    const clip = await placeSavedTake(
      saved,
      saved.name || `${preset.name} - ${slug}`,
      startFrame,
      Math.max(estimatedTotalFrames, Math.round(saved.seconds * fps)),
      chunkScripts.length ? chunkScripts.join(' ') : text,
    );

    return {
      ok: true,
      voice: preset.name,
      voice_id: voiceId,
      seconds: Number(saved.seconds.toFixed(2)),
      asset_id: placedAssets[placedAssets.length - 1]?.id,
      asset_name: placedAssets[placedAssets.length - 1]?.name,
      added_to_timeline: !!clip,
      clip_id: clip?.id,
      start_seconds: clip ? Number((clip.startFrame / fps).toFixed(2)) : undefined,
      needs_review: !!final.acceptedWithReview,
      warning: final.acceptedWithReview
        ? 'Read-back still flagged this take; the best candidate was kept for you to listen to.'
        : undefined,
    };
  } catch (err) {
    if (
      (err instanceof DOMException && err.name === 'AbortError') ||
      (err instanceof Error && (err.name === 'AbortError' || /cancelled/i.test(err.message)))
    ) {
      return placedVoiceResult(
        false,
        true,
        destination.fps,
        preset.name,
        voiceId,
        placedAssets,
        placedClips,
        { error: 'Stopped.' },
      );
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Generation failed.',
    };
  } finally {
    try {
      await window.cuetwin?.finishVoiceGeneration?.();
    } catch {
      /* audio is already saved */
    }
  }
}

/**
 * One ElevenLabs take through the same voice-job queue the Voice tab uses (the user's own key, voice, model and
 * voice settings from the tab's saved prefs). The job writes `voiceover/elevenlabs-<id>.<ext>` with its script
 * sidecar and places the take itself: live in the front editor, or into the project file when that project is not
 * in front - so from a background lane, generate into a scratch copy and import the file.
 */
async function generateElevenLabsTake(
  text: string,
  args: Record<string, unknown>,
  onProgress: ToolProgress,
  signal?: AbortSignal,
): Promise<string> {
  const api = window.cuetwin;
  if (!api?.enqueueVoiceJob || !api.listVoiceJobs) return JSON.stringify({ ok: false, error: 'ElevenLabs takes need the desktop app.' });
  if (!text) return JSON.stringify({ ok: false, error: 'Need the exact words to speak.' });
  const projectPath = openProjectPath();
  if (!projectPath) return JSON.stringify({ ok: false, error: 'Save the project before generating audio.' });
  const prefs = loadElevenLabsPrefs();
  const voiceId = typeof args.voice === 'string' && args.voice.trim() ? args.voice.trim() : prefs.voiceId;
  if (!voiceId) return JSON.stringify({ ok: false, error: 'Choose an ElevenLabs voice in the Voice tab first.' });
  const modelId = typeof args.model_id === 'string' && args.model_id.trim() ? args.model_id.trim() : prefs.modelId;
  const catalog = await api.elevenLabsCatalog?.().catch(() => null);
  const models = catalog && catalog.ok ? catalog.models : [];
  const model = models.find((item) => item.id === modelId);
  if (catalog && catalog.ok && !model) return JSON.stringify({ ok: false, error: `Unknown ElevenLabs model "${modelId}".` });
  if (model?.maxTextLength && text.length > model.maxTextLength) {
    return JSON.stringify({ ok: false, error: `This model accepts at most ${model.maxTextLength} characters.` });
  }
  const voiceName = catalog && catalog.ok ? catalog.voices.find((voice) => voice.id === voiceId)?.name : undefined;
  const s = useProjectStore.getState();
  const fps = s.settings.fps;
  const startFrame = typeof args.start_seconds === 'number' ? Math.max(0, Math.round(args.start_seconds * fps)) : s.playhead;
  const id = uuid();
  const queued = await api.enqueueVoiceJob({
    id,
    provider: 'elevenlabs',
    projectPath,
    sequenceId: s.activeSequenceId,
    replaceClipId: null,
    startFrame,
    trackId: s.tracks.find((track) => track.kind === 'audio')?.id || '',
    volume: 1,
    fps,
    text,
    voiceId,
    voiceName,
    elevenLabsOptions: {
      ...prefs,
      modelId,
      canUseStyle: model?.canUseStyle,
      canUseSpeakerBoost: model?.canUseSpeakerBoost,
    },
    audioMix: getAudioMixSettings(),
  });
  if (!queued?.ok) return JSON.stringify({ ok: false, error: queued?.error || 'Could not start the ElevenLabs take.' });
  let lastMessage = '';
  const deadline = Date.now() + 10 * 60 * 1000;
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      await api.cancelVoiceJob?.(id).catch(() => undefined);
      return JSON.stringify({ ok: false, error: 'Cancelled.' });
    }
    await wait(1500);
    const job = (await api.listVoiceJobs(projectPath).catch(() => []))?.find((item) => item.id === id);
    if (!job) continue;
    if (job.statusMessage && job.statusMessage !== lastMessage) {
      lastMessage = job.statusMessage;
      onProgress(lastMessage);
    }
    if (job.status === 'done') {
      return JSON.stringify({
        ok: true,
        provider: 'elevenlabs',
        voice_id: voiceId,
        voice: voiceName || voiceId,
        model_id: modelId,
        file: job.resultFile || job.wavPath,
        clip_id: job.placedClipId,
        asset_id: job.placed?.asset?.id || null,
        seconds: job.placed?.durationSeconds ?? null,
        request_id: (job as { requestId?: string | null }).requestId ?? null,
        credit_cost: (job as { creditCost?: number | null }).creditCost ?? null,
      });
    }
    if (job.status === 'error' || job.status === 'cancelled') {
      return JSON.stringify({ ok: false, error: job.error || `ElevenLabs take ${job.status}.`, file: job.resultFile || job.wavPath || null });
    }
  }
  return JSON.stringify({ ok: false, error: 'The ElevenLabs take did not finish within 10 minutes; check the Voice tab.' });
}

async function generateVoiceTool(
  args: Record<string, unknown>,
  onProgress: ToolProgress,
  signal?: AbortSignal,
): Promise<string> {
  const store = useProjectStore.getState();
  let text = String(args.text || '').trim();
  let scriptSource: VoiceScriptSource = 'generated';
  const rawReplace = args.replaceClipIds ?? args.replace_clip_ids;
  if (!text) {
    const audio = (Array.isArray(rawReplace) && rawReplace.length
      ? rawReplace.map(id => store.clips.find(clip => clip.id === String(id))).filter((clip): clip is TimelineClip => !!clip)
      : selectedClips()).filter((clip) => clip.kind === 'audio');
    if (audio.length > 1) return JSON.stringify({ ok: false, error: 'Select one take or provide an explicit script; selected clips may contain different words.' });
    const selected = audio[0];
    const mapped = voiceGenerationOf(selected, store.assets);
    text = scriptForClipEditor(selected, store.assets, store.settings.fps);
    if (text) {
      scriptSource = mapped?.scriptSource || 'generated';
    } else if (selected) {
      return JSON.stringify({ ok: false, error: 'This audio region needs Detect script in Audio or an explicit script before regeneration.' });
    }
  }
  if (args.provider === 'elevenlabs') return generateElevenLabsTake(text, args, onProgress, signal);
  const selected = selectedClips();
  const selectedAudio = selected.filter((c) => c.kind === 'audio');
  const replaceClipIds = Array.isArray(rawReplace)
    ? rawReplace.map(String).filter(Boolean)
    : selectedAudio.length && selectedAudio.length === selected.length
      ? selectedAudio.map((c) => c.id)
      : undefined;
  const result = await synthesizeVoiceFromScript(
    {
      text,
      voice: typeof args.voice === 'string' ? args.voice : undefined,
      add_to_timeline: args.add_to_timeline !== false,
      start_seconds: typeof args.start_seconds === 'number' ? args.start_seconds : undefined,
      candidates: typeof args.candidates === 'number' ? args.candidates : undefined,
      scriptSource,
      replaceClipIds,
    },
    onProgress,
    signal,
  );
  return JSON.stringify(result);
}

function listEditStylesTool(): string {
  const active = getActiveStyleId();
  return JSON.stringify({
    ok: true,
    active_style_id: active || 'none',
    styles: listStyles().map((s) => ({
      id: s.id,
      name: s.name,
      videos: s.sources.length,
      median_shot_seconds: s.medianShotSec,
      cuts_per_minute: s.cutsPerMinute,
      summary: s.summary,
    })),
  });
}

async function trainEditStyleTool(
  args: Record<string, unknown>,
  onProgress: ToolProgress,
): Promise<string> {
  const name = String(args.name || '').trim();
  if (!name) return JSON.stringify({ ok: false, error: 'Give the style a name.' });
  let videos = listStyleVideos();
  if (Array.isArray(args.asset_ids) && args.asset_ids.length) {
    const wanted = new Set(args.asset_ids.map((id) => String(id)));
    videos = videos.filter((a) => wanted.has(a.id) || wanted.has(a.path));
  } else if (typeof args.name_query === 'string' && args.name_query.trim()) {
    const q = args.name_query.toLowerCase();
    videos = videos.filter((a) => a.name.toLowerCase().includes(q));
  }
  try {
    const style = await trainStyleFromVideos(name, videos, onProgress);
    if (args.activate !== false) setActiveStyleId(style.id);
    return JSON.stringify({
      ok: true,
      style_id: style.id,
      name: style.name,
      active: getActiveStyleId() === style.id,
      videos: style.sources.map((s) => s.name),
      summary: style.summary,
      defaults: {
        merge_gap_seconds: style.mergeGapSeconds,
        min_silence_seconds: style.minSilenceSeconds,
        pad_seconds: style.padSeconds,
        min_keep_seconds: style.minKeepSeconds,
        trailer_shot_seconds: style.trailerShotSeconds,
      },
    });
  } catch (err) {
    return JSON.stringify({
      ok: false,
      error: err instanceof Error ? err.message : 'Could not train the style.',
    });
  }
}

function setEditStyleTool(args: Record<string, unknown>): string {
  const raw = String(args.style_id || '').trim();
  if (!raw || raw.toLowerCase() === 'none') {
    setActiveStyleId('');
    return JSON.stringify({ ok: true, active_style_id: 'none' });
  }
  const hit = listStyles().find((s) => s.id === raw || s.name.toLowerCase() === raw.toLowerCase());
  if (!hit) {
    return JSON.stringify({
      ok: false,
      error: `No style named "${raw}".`,
      styles: listStyles().map((s) => ({ id: s.id, name: s.name })),
    });
  }
  setActiveStyleId(hit.id);
  return JSON.stringify({ ok: true, active_style_id: hit.id, name: hit.name, summary: hit.summary });
}

function deleteEditStyleTool(args: Record<string, unknown>): string {
  const id = String(args.style_id || '').trim();
  if (!id) return JSON.stringify({ ok: false, error: 'Need a style_id.' });
  const hit = listStyles().find((s) => s.id === id || s.name.toLowerCase() === id.toLowerCase());
  if (!hit) return JSON.stringify({ ok: false, error: `No style "${id}".` });
  deleteStyle(hit.id);
  return JSON.stringify({ ok: true, deleted: hit.id, name: hit.name, active_style_id: getActiveStyleId() || 'none' });
}

async function analyzeMediaTool(
  args: Record<string, unknown>,
  onProgress: ToolProgress,
): Promise<string> {
  const bridge = window.cuetwin;
  if (!bridge?.analyzeSilence) return bridgeMissing();

  const asset = resolveAsset(args);
  if (!asset) return assetNotFound(args);
  if (!asset.path || !/[\\/]/.test(asset.path)) {
    return JSON.stringify({ ok: false, error: `No file path for "${asset.name}". Re-import it through the Import button.` });
  }

  const thresholdDb = typeof args.silence_threshold_db === 'number' ? args.silence_threshold_db : -32;
  const minSilenceSeconds =
    typeof args.min_silence_seconds === 'number' ? args.min_silence_seconds : 1.0;

  onProgress(`Probing ${asset.name}...`);
  const probe = await bridge.probeMedia(asset.path);
  if (probe.ok && probe.durationSeconds) {
    useProjectStore.getState().updateAsset(asset.id, {
      durationFrames: Math.max(1, Math.round(probe.durationSeconds * useProjectStore.getState().settings.fps)),
      width: probe.width,
      height: probe.height,
      fps: probe.fps,
      frameRate: probe.frameRate,
      hasAudio: probe.hasAudio,
      probed: true,
    });
  }

  const cacheKey = `${asset.path}|${thresholdDb}|${minSilenceSeconds}`;
  let analysis = analysisCache.get(cacheKey);
  if (!analysis) {
    onProgress(`Analysing ${asset.name} for dead air (this scans the whole audio track)...`);
    analysis = await bridge.analyzeSilence(asset.path, {
      jobId: cacheKey,
      thresholdDb,
      minSilenceSeconds,
      padSeconds: 0.25,
    });
    if (analysis.ok) analysisCache.set(cacheKey, analysis);
  }

  if (!analysis.ok) return JSON.stringify({ ok: false, error: analysis.error });

  // Also look at the picture, so "analyse it" reports what is on screen and not
  // just what is audible.
  let motion: MotionAnalysis | undefined;
  if (args.include_video !== false && bridge.analyzeMotion && asset.kind === 'video') {
    const motionKey = `${asset.path}|scene0.03`;
    motion = motionCache.get(motionKey);
    if (!motion) {
      onProgress(`Checking where the picture changes in ${asset.name}...`);
      motion = await bridge.analyzeMotion(asset.path, { jobId: motionKey, sceneThreshold: 0.03 });
      if (motion.ok) motionCache.set(motionKey, motion);
    }
  }

  const segments = analysis.segments || [];
  return JSON.stringify({
    ok: true,
    asset: asset.name,
    asset_id: asset.id,
    visual_change_points: motion?.ok ? motion.changeCount : undefined,
    note: motion?.ok
      ? 'Silence alone is not "useless" - remove_dead_air also keeps stretches where the picture is changing.'
      : undefined,
    duration_seconds: Number((analysis.durationSeconds || 0).toFixed(1)),
    resolution: probe.width ? `${probe.width}x${probe.height}` : undefined,
    source_fps: probe.fps,
    has_audio: probe.hasAudio,
    silence_threshold_db: thresholdDb,
    talking_segments: segments.length,
    kept_seconds: analysis.keptSeconds,
    removed_seconds: analysis.removedSeconds,
    first_segments: segments.slice(0, 12),
  });
}

type KeepSegment = { start: number; end: number };

function refineSegments(
  raw: SilenceSegment[],
  { mergeGap, minKeep }: { mergeGap: number; minKeep: number },
): KeepSegment[] {
  const merged: KeepSegment[] = [];
  for (const seg of raw) {
    const last = merged[merged.length - 1];
    if (last && seg.start - last.end <= mergeGap) last.end = Math.max(last.end, seg.end);
    else merged.push({ start: seg.start, end: seg.end });
  }
  return merged.filter((s) => s.end - s.start >= minKeep);
}

async function removeDeadAirTool(
  args: Record<string, unknown>,
  onProgress: ToolProgress,
): Promise<string> {
  const bridge = window.cuetwin;
  if (!bridge?.analyzeSilence) return bridgeMissing();

  const asset = resolveAsset(args);
  if (!asset) return assetNotFound(args);
  if (!asset.path || !/[\\/]/.test(asset.path)) {
    return JSON.stringify({ ok: false, error: `No file path for "${asset.name}". Re-import it through the Import button.` });
  }

  // Small local models routinely hand numbers back as strings ("0.6"), so
  // coerce rather than silently falling back to the default they meant to override.
  const num = (key: string, fallback: number) => {
    const raw = args[key];
    const value = typeof raw === 'string' ? Number(raw.trim()) : raw;
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  };

  const style = getActiveStyle();
  const thresholdDb = num('silence_threshold_db', -32);
  const minSilenceSeconds = num('min_silence_seconds', style?.minSilenceSeconds ?? 1.2);
  const padSeconds = num('pad_seconds', style?.padSeconds ?? 0.35);
  const minKeepSeconds = num('min_keep_seconds', style?.minKeepSeconds ?? 0.6);
  // Generous by default: stitching neighbours together is what separates an
  // edit from a machine-gun of jump cuts. A trained style overrides this.
  const mergeGapSeconds = num('merge_gap_seconds', style?.mergeGapSeconds ?? 1.5);
  const maxClips = Math.max(1, Math.round(num('max_clips', 400)));
  const replace = args.replace_timeline !== false;
  const useVideo = args.use_video !== false;
  const sceneThreshold = num('scene_threshold', 0.03);
  const motionWindow = num('motion_window_seconds', 4);
  // Refuse to hand back a husk of the recording unless explicitly told to.
  const maxRemovePercent = Math.min(100, num('max_remove_percent', 80));

  const cacheKey = `${asset.path}|${thresholdDb}|${minSilenceSeconds}`;
  let analysis = analysisCache.get(cacheKey);
  if (!analysis) {
    onProgress(`Analysing ${asset.name} for dead air...`);
    analysis = await bridge.analyzeSilence(asset.path, {
      jobId: cacheKey,
      thresholdDb,
      minSilenceSeconds,
      padSeconds,
    });
    if (analysis.ok) analysisCache.set(cacheKey, analysis);
  }
  if (!analysis.ok) return JSON.stringify({ ok: false, error: analysis.error });

  const duration = analysis.durationSeconds || 0;

  // Silence is only half the story. A stretch with no talking but a screen that
  // is visibly changing is someone working, not dead air - keep it.
  let motion: MotionAnalysis | undefined;
  let visualSegments: KeepSegment[] = [];
  if (useVideo && bridge.analyzeMotion && asset.kind === 'video') {
    const motionKey = `${asset.path}|scene${sceneThreshold}`;
    motion = motionCache.get(motionKey);
    if (!motion) {
      onProgress(`Checking where the picture actually changes in ${asset.name}...`);
      motion = await bridge.analyzeMotion(asset.path, { jobId: motionKey, sceneThreshold });
      if (motion.ok) motionCache.set(motionKey, motion);
    }
    if (motion.ok && motion.changes?.length) {
      visualSegments = motionIntervals(motion.changes, motionWindow, duration);
    }
  }

  const spokenSegments: KeepSegment[] = (analysis.segments || []).map((s) => ({
    start: s.start,
    end: s.end,
  }));
  const combined = visualSegments.length
    ? unionSegments(spokenSegments, visualSegments)
    : spokenSegments;

  const refined = refineSegments(
    combined.map((s) => ({ ...s, duration: s.end - s.start })),
    { mergeGap: mergeGapSeconds, minKeep: minKeepSeconds },
  );

  if (!refined.length) {
    return JSON.stringify({
      ok: false,
      error:
        'Nothing survived the filter - the whole file reads as silence at this threshold. Try a lower silence_threshold_db (e.g. -45).',
    });
  }

  // Guard rail: if this would gut the recording, report instead of doing it.
  const keptBefore = refined.reduce((sum, s) => sum + (s.end - s.start), 0);
  const removedPercent = duration ? ((duration - keptBefore) / duration) * 100 : 0;
  if (removedPercent > maxRemovePercent) {
    return JSON.stringify({
      ok: false,
      refused: true,
      reason: 'would_remove_too_much',
      error: `This would cut ${removedPercent.toFixed(0)}% of the recording (keeping only ${Math.round(keptBefore)}s of ${Math.round(duration)}s), which is almost certainly not what "cut the useless parts" means. Nothing was changed.`,
      suggestion:
        'Tell the user what was found and let them choose. To keep more, lower silence_threshold_db (e.g. -45), raise min_silence_seconds (e.g. 3), or raise merge_gap_seconds (e.g. 4). To go ahead anyway, call again with max_remove_percent: 100.',
      would_keep_seconds: Number(keptBefore.toFixed(1)),
      would_remove_percent: Number(removedPercent.toFixed(1)),
      source_seconds: Number(duration.toFixed(1)),
      visual_activity_used: visualSegments.length > 0,
    });
  }

  let segments = refined;
  let capped = false;
  if (segments.length > maxClips) {
    // Keep the longest segments, then restore chronological order.
    segments = [...segments]
      .sort((a, b) => b.end - b.start - (a.end - a.start))
      .slice(0, maxClips)
      .sort((a, b) => a.start - b.start);
    capped = true;
  }

  const store = useProjectStore.getState();
  const fps = store.settings.fps;
  const videoTrack = store.tracks.find((t) => t.kind === 'video')!.id;

  store.setPlaying(false);
  store.commit('AI: cut dead air');
  if (replace) store.replaceClips([]);

  onProgress(`Building ${segments.length} clips from ${Math.round(duration)}s of source...`);

  const clips: TimelineClip[] = [];
  let cursor = replace ? 0 : store.totalDuration();
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const trimBefore = Math.round(seg.start * fps);
    const durationFrames = Math.max(1, Math.round((seg.end - seg.start) * fps));
    clips.push({
      id: uuid(),
      assetId: asset.id,
      linkId: `link-${asset.id}-${i}`,
      kind: asset.kind as TimelineClip['kind'],
      trackId: videoTrack,
      name: `${asset.name} - ${formatClock(seg.start)}`,
      startFrame: cursor,
      durationFrames,
      trimBefore,
      volume: 1,
      src: asset.url,
      color: asset.thumbColor,
    });
    cursor += durationFrames;
    if (i % 25 === 0) {
      onProgress(`Placed ${i + 1}/${segments.length} clips...`);
      await wait(0);
    }
  }

  useProjectStore.getState().updateAsset(asset.id, {
    durationFrames: Math.max(1, Math.round(duration * fps)),
    probed: true,
  });
  useProjectStore.getState().appendClips(clips);
  useProjectStore.getState().setPlayhead(0);

  const keptSeconds = segments.reduce((sum, s) => sum + (s.end - s.start), 0);

  return JSON.stringify({
    ok: true,
    asset: asset.name,
    source_seconds: Number(duration.toFixed(1)),
    result_seconds: Number(keptSeconds.toFixed(1)),
    removed_seconds: Number((duration - keptSeconds).toFixed(1)),
    removed_percent: duration ? Number((((duration - keptSeconds) / duration) * 100).toFixed(1)) : 0,
    clips_created: clips.length,
    capped_to_max_clips: capped,
    visual_activity_used: visualSegments.length > 0,
    visual_change_points: motion?.changeCount ?? 0,
    undoable: 'The user can press Ctrl+Z to restore the previous timeline.',
    settings: {
      silence_threshold_db: thresholdDb,
      min_silence_seconds: minSilenceSeconds,
      pad_seconds: padSeconds,
      min_keep_seconds: minKeepSeconds,
      merge_gap_seconds: mergeGapSeconds,
      use_video: useVideo,
    },
  });
}

async function smartEditTool(
  args: Record<string, unknown>,
  onProgress: ToolProgress,
): Promise<string> {
  const bridge = window.cuetwin;
  if (!bridge?.analyzeActivity) return bridgeMissing();

  const asset = resolveAsset(args);
  if (!asset) return assetNotFound(args);
  if (!asset.path || !/[\\/]/.test(asset.path)) {
    return JSON.stringify({ ok: false, error: `No file path for "${asset.name}". Re-import it through the Import button.` });
  }
  if (asset.kind !== 'video') {
    return JSON.stringify({ ok: false, error: `"${asset.name}" is not a video.` });
  }

  // Small local models routinely hand numbers back as strings ("0.6"), so
  // coerce rather than silently falling back to the default they meant to override.
  const num = (key: string, fallback: number) => {
    const raw = args[key];
    const value = typeof raw === 'string' ? Number(raw.trim()) : raw;
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  };

  const splitX = Math.min(0.95, Math.max(0.05, num('split_x', 0.48)));
  const sampleFps = Math.min(10, Math.max(1, num('sample_fps', 2)));

  const cacheKey = `${asset.path}|act|${splitX}|${sampleFps}`;
  let analysis = activityCache.get(cacheKey);
  if (!analysis) {
    onProgress(`Scanning ${asset.name} - comparing viewport activity against agent activity...`);
    analysis = await bridge.analyzeActivity(asset.path, { jobId: cacheKey, splitX, sampleFps });
    if (analysis.ok) activityCache.set(cacheKey, analysis);
  }
  if (!analysis.ok) return JSON.stringify({ ok: false, error: analysis.error });

  // Layout activity cannot tell "the agent is working on THIS project" from
  // "the agent is showing a different project" or "a browser is in that pane" - 
  // all three move the same way. The title strip can.
  let offApp: boolean[] = [];
  let offAppSeconds = 0;
  if (args.detect_wrong_app !== false && bridge.analyzeTitleBar) {
    const brightMin = num('title_bright_min', 210);
    const satMax = num('title_sat_max', 12);
    const tKey = `${asset.path}|title`;
    let bar = titleCache.get(tKey);
    if (!bar) {
      onProgress('Checking which app is on screen...');
      bar = await bridge.analyzeTitleBar(asset.path, { jobId: tKey, sampleFps: 1 });
      if (bar.ok) titleCache.set(tKey, bar);
    }
    if (bar.ok && bar.brightness?.length) {
      const tFps = bar.sampleFps || 1;
      const n = analysis.left?.length || 0;
      offApp = new Array(n);
      for (let i = 0; i < n; i++) {
        // activity samples run at sampleFps; map each onto its title sample
        const ti = Math.min(
          bar.brightness.length - 1,
          Math.floor((i / sampleFps) * tFps),
        );
        offApp[i] = bar.brightness[ti] < brightMin || (bar.saturation?.[ti] ?? 0) > satMax;
      }
      offAppSeconds = offApp.filter(Boolean).length / sampleFps;
    }
  }

  const { segments, stats } = planEdit(analysis, {
    offApp,
    offAppYieldsToViewport: args.off_app_yields_to_viewport !== false,
    viewportThreshold: num('viewport_threshold', 0.8),
    paneThreshold: num('pane_threshold', 0.35),
    offTopicLuma: num('off_topic_luma', 125),
    speedRate: Math.max(1, num('speed_rate', 4)),
    deadRate: Math.max(1, num('dead_rate', 8)),
    keepDeadAir: args.keep_dead_air === true,
    paneDilationSeconds: num('pane_dilation_seconds', 4),
    viewportDilationSeconds: num('viewport_dilation_seconds', 1.5),
    padSeconds: num('pad_seconds', 0.4),
    minSegmentSeconds: num('min_segment_seconds', 0.8),
  });

  if (!segments.length) {
    return JSON.stringify({
      ok: false,
      error:
        'Nothing survived the filter. The thresholds may be too high for this recording - try lowering viewport_threshold (e.g. 0.3) and pane_threshold (e.g. 0.15).',
      stats,
    });
  }

  const store = useProjectStore.getState();
  const fps = store.settings.fps;
  const videoTrack = store.tracks.find((t) => t.kind === 'video')!.id;
  const replace = args.replace_timeline !== false;

  store.setPlaying(false);
  store.commit('AI: smart edit');
  if (replace) store.replaceClips([]);

  onProgress(`Building ${segments.length} clips...`);

  const clips: TimelineClip[] = [];
  let cursor = replace ? 0 : store.totalDuration();
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const sourceFrames = Math.max(1, Math.round((seg.end - seg.start) * fps));
    // durationFrames is timeline length, so divide the source span by the rate.
    const durationFrames = Math.max(1, Math.round(sourceFrames / seg.rate));
    clips.push({
      id: uuid(),
      assetId: asset.id,
      linkId: `link-${asset.id}-${i}`,
      kind: 'video',
      trackId: videoTrack,
      name: `${asset.name} - ${formatClock(seg.start)}${seg.rate !== 1 ? ` (${seg.rate}x)` : ''}`,
      startFrame: cursor,
      durationFrames,
      trimBefore: Math.round(seg.start * fps),
      volume: 1,
      playbackRate: seg.rate,
      speedReason: seg.reason,
      src: asset.url,
      color: asset.thumbColor,
    });
    cursor += durationFrames;
    if (i % 25 === 0) {
      onProgress(`Placed ${i + 1}/${segments.length} clips...`);
      await wait(0);
    }
  }

  useProjectStore.getState().updateAsset(asset.id, {
    durationFrames: Math.max(1, Math.round((analysis.durationSeconds || 0) * fps)),
    probed: true,
  });
  useProjectStore.getState().appendClips(clips);
  useProjectStore.getState().setPlayhead(0);

  const spedClips = clips.filter((c) => (c.playbackRate || 1) !== 1).length;

  return JSON.stringify({
    ok: true,
    asset: asset.name,
    ...stats,
    clips_created: clips.length,
    clips_at_realtime: clips.length - spedClips,
    clips_sped_up: spedClips,
    wrong_app_seconds_cut: Number(offAppSeconds.toFixed(1)),
    settings: { split_x: splitX, sample_fps: sampleFps, speed_rate: num('speed_rate', 4) },
    undoable: 'The user can press Ctrl+Z to restore the previous timeline.',
    note: 'Speeds are live in the preview. Scrub the timeline to check them before exporting.',
  });
}

function formatClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(sec).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
}

/**
 * Frames produced by the most recent view_timeline call.
 *
 * The tool protocol only carries text, so the agent layer drains this after
 * each tool round and attaches the images to the next model turn.
 */
export type PendingFrame = { seconds: number; label: string; path: string; dataBase64?: string };
let pendingFrames: PendingFrame[] = [];

export function takePendingFrames(): PendingFrame[] {
  const out = pendingFrames;
  pendingFrames = [];
  return out;
}

/** Map a timeline second to the clip playing there, and the source time inside it. */
function resolveTimelinePoint(seconds: number) {
  const store = useProjectStore.getState();
  const fps = store.settings.fps;
  const frame = Math.round(seconds * fps);

  const candidates = store.clips
    .filter(
      (c) =>
        (c.kind === 'video' || c.kind === 'image') &&
        frame >= c.startFrame &&
        frame < c.startFrame + c.durationFrames,
    )
    .sort((a, b) => a.trackId.localeCompare(b.trackId));

  const clip = candidates[0];
  if (!clip) return null;

  const asset = store.assets.find((a) => a.id === clip.assetId);
  if (!asset?.path) return null;

  const into = frame - clip.startFrame;
  const rate = clip.playbackRate && clip.playbackRate > 0 ? clip.playbackRate : 1;
  const sourceSeconds = (clip.trimBefore + into * rate) / fps;
  return { clip, asset, sourceSeconds };
}

async function viewTimelineTool(
  args: Record<string, unknown>,
  onProgress: ToolProgress,
): Promise<string> {
  const bridge = window.cuetwin;
  if (!bridge?.extractFrames) return bridgeMissing();

  const store = useProjectStore.getState();
  const fps = store.settings.fps;
  const count = Math.max(1, Math.min(24, Math.round(Number(args.count) || 12)));

  // Looking at one media file directly.
  if (assetQueryOf(args)) {
    const asset = resolveAsset(args);
    if (!asset) return assetNotFound(args);
    if (!asset.path) return JSON.stringify({ ok: false, error: `No file path for "${asset.name}". Re-import it through the Import button.` });
    const total = asset.durationFrames / fps;
    const start = Number(args.start_seconds) || 0;
    const end = Number(args.end_seconds) || total;
    const times = Array.from({ length: count }, (_, i) =>
      start + ((end - start) * (i + 0.5)) / count,
    );

    onProgress(`Looking at ${asset.name}...`);
    const res = await bridge.extractFrames(asset.path, times, { width: 512 });
    if (!res.ok || !res.frames) return JSON.stringify({ ok: false, error: res.error });

    pendingFrames = res.frames.map((f) => ({
      seconds: f.seconds,
      label: `${asset.name} @ ${formatClock(f.seconds)}`,
      path: f.path,
      dataBase64: f.dataBase64,
    }));

    return JSON.stringify({
      ok: true,
      looked_at: asset.name,
      frames: pendingFrames.map((f) => ({ source_seconds: Number(f.seconds.toFixed(2)), label: f.label })),
      note: 'The frames are attached as images in this turn - describe what you actually see.',
    });
  }

  // Looking at the timeline.
  const timelineEnd = store.totalDuration() / fps;
  if (timelineEnd <= 0) {
    return JSON.stringify({ ok: false, error: 'The timeline is empty - nothing to look at.' });
  }
  const start = Math.max(0, Number(args.start_seconds) || 0);
  const end = Math.min(timelineEnd, Number(args.end_seconds) || timelineEnd);
  if (!(end > start)) return JSON.stringify({ ok: false, error: 'end_seconds must be after start_seconds.' });

  const wanted = Array.from({ length: count }, (_, i) => start + ((end - start) * (i + 0.5)) / count);

  // Group the requests by source file so each file is opened once.
  const byAsset = new Map<string, { path: string; name: string; points: Array<{ timeline: number; source: number }> }>();
  for (const t of wanted) {
    const point = resolveTimelinePoint(t);
    if (!point) continue;
    const entry = byAsset.get(point.asset.id) || {
      path: point.asset.path,
      name: point.asset.name,
      points: [],
    };
    entry.points.push({ timeline: t, source: point.sourceSeconds });
    byAsset.set(point.asset.id, entry);
  }

  if (!byAsset.size) {
    return JSON.stringify({ ok: false, error: 'No video clips found in that range.' });
  }

  onProgress(`Looking at ${formatClock(start)}-${formatClock(end)} of the timeline...`);

  const collected: PendingFrame[] = [];
  for (const entry of byAsset.values()) {
    const res = await bridge.extractFrames(
      entry.path,
      entry.points.map((p) => p.source),
      { width: 512 },
    );
    if (!res.ok || !res.frames) continue;
    res.frames.forEach((f, i) => {
      const timeline = entry.points[i]?.timeline ?? f.seconds;
      collected.push({
        seconds: timeline,
        label: `timeline ${formatClock(timeline)} - ${entry.name} @ ${formatClock(f.seconds)}`,
        path: f.path,
        dataBase64: f.dataBase64,
      });
    });
  }

  collected.sort((a, b) => a.seconds - b.seconds);
  pendingFrames = collected;

  if (!collected.length) return JSON.stringify({ ok: false, error: 'Could not grab any frames.' });

  return JSON.stringify({
    ok: true,
    range: `${formatClock(start)}-${formatClock(end)}`,
    frame_count: collected.length,
    frames: collected.map((f) => ({ timeline_seconds: Number(f.seconds.toFixed(2)), label: f.label })),
    note: 'These frames are attached as images in this turn. Describe what is actually visible, then use delete_range to cut the unwanted stretches.',
  });
}

function deleteRangeTool(args: Record<string, unknown>): string {
  const store = useProjectStore.getState();
  const fps = store.settings.fps;
  const start = Math.max(0, Number(args.start_seconds) || 0);
  const end = Number(args.end_seconds) || 0;
  if (!(end > start)) return JSON.stringify({ ok: false, error: 'end_seconds must be after start_seconds.' });

  const startFrame = Math.round(start * fps);
  const endFrame = Math.round(end * fps);
  const trackFilter = typeof args.track_id === 'string' ? args.track_id : null;

  store.commit(`Delete ${formatClock(start)}-${formatClock(end)}`);

  const kept: TimelineClip[] = [];
  let removed = 0;
  for (const clip of store.clips) {
    if (trackFilter && clip.trackId !== trackFilter) {
      kept.push(clip);
      continue;
    }
    const clipStart = clip.startFrame;
    const clipEnd = clip.startFrame + clip.durationFrames;

    // Entirely inside the cut.
    if (clipStart >= startFrame && clipEnd <= endFrame) {
      removed += 1;
      continue;
    }
    // Entirely outside.
    if (clipEnd <= startFrame || clipStart >= endFrame) {
      kept.push(clip);
      continue;
    }
    // Overlaps the head of the cut - keep the part before it.
    if (clipStart < startFrame && clipEnd > startFrame && clipEnd <= endFrame) {
      kept.push({ ...clip, durationFrames: startFrame - clipStart });
      continue;
    }
    // Overlaps the tail - keep the part after it, advancing the trim.
    if (clipStart >= startFrame && clipStart < endFrame && clipEnd > endFrame) {
      const dropped = endFrame - clipStart;
      const rate = clip.playbackRate && clip.playbackRate > 0 ? clip.playbackRate : 1;
      kept.push({
        ...clip,
        startFrame: endFrame,
        durationFrames: clipEnd - endFrame,
        trimBefore: clip.trimBefore + Math.round(dropped * rate),
      });
      continue;
    }
    // The cut sits inside the clip - split around it.
    const rate = clip.playbackRate && clip.playbackRate > 0 ? clip.playbackRate : 1;
    kept.push({ ...clip, durationFrames: startFrame - clipStart });
    kept.push({
      ...clip,
      id: uuid(),
      startFrame: endFrame,
      durationFrames: clipEnd - endFrame,
      trimBefore: clip.trimBefore + Math.round((endFrame - clipStart) * rate),
    });
  }

  // Close the gap left behind.
  const gap = endFrame - startFrame;
  const shifted = kept.map((c) =>
    c.startFrame >= endFrame ? { ...c, startFrame: c.startFrame - gap } : c,
  );

  store.replaceClips(shifted.sort((a, b) => a.startFrame - b.startFrame));

  return JSON.stringify({
    ok: true,
    removed_range: `${formatClock(start)}-${formatClock(end)}`,
    removed_seconds: Number((end - start).toFixed(2)),
    clips_deleted: removed,
    clips_remaining: shifted.length,
    undoable: 'Ctrl+Z restores the previous timeline.',
  });
}


/** Older names some prompts still emit; they share the canonical tool's schema and handler. */
const TOOL_NAME_ALIASES: Readonly<Record<string, string>> = {
  split_at_playhead: 'split_clip',
  delete_selected: 'delete_clips',
};

const toolSchemaByName = new Map<string, JsonSchema>(
  AGENT_TOOLS.map((t) => [t.function.name, t.function.parameters as unknown as JsonSchema]),
);

function schemaForTool(name: string): JsonSchema | undefined {
  return toolSchemaByName.get(TOOL_NAME_ALIASES[name] || name);
}

/**
 * Tools that can change the project. Their results carry a `post` snapshot so
 * the model reads the real state instead of assuming its edit landed, and the
 * agent loop uses the list to decide when "Timeline unchanged." is owed.
 */
export const MUTATING_TOOL_NAMES: ReadonlySet<string> = new Set([
  'build_trailer',
  'generate_voice',
  'smart_edit',
  'remove_dead_air',
  'delete_range',
  'set_clip_range',
  'add_text_clip',
  'add_media_to_timeline',
  'clear_timeline',
  'split_clip',
  'split_at_playhead',
  'delete_clips',
  'delete_selected',
  'delete_empty_tracks',
  'detach_audio',
  'set_clip_volume',
  'sync_clips_to_audio',
  'sync_audio_to_video',
  'add_transition',
  'remove_transitions',
  'set_canvas',
  'set_playhead',
  'restore_original',
  'undo',
  'redo',
]);

function postState() {
  const s = useProjectStore.getState();
  const fps = s.settings.fps;
  return {
    clip_count: s.clips.length,
    duration_seconds: Number((s.totalDuration() / fps).toFixed(2)),
    transition_count: s.transitions.length,
    playhead_seconds: Number((s.playhead / fps).toFixed(2)),
  };
}

function withPostState(result: string): string {
  try {
    const parsed: unknown = JSON.parse(result);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return JSON.stringify({ ...(parsed as Record<string, unknown>), post: postState() });
    }
  } catch {
    /* a tool answered in prose - leave it alone */
  }
  return result;
}

const stopped = () => JSON.stringify({ ok: false, cancelled: true, error: 'Stopped.' });

/**
 * Run one tool call and always come back with a JSON string - never a throw.
 *
 * Arguments are parsed, coerced toward the schema, de-aliased, coerced once
 * more (an alias can carry a "1:30" that only now sits under a *_seconds
 * key) and then validated strictly. A call that fails any of those steps is
 * reported back with `expected` so the model can fix it on the next round
 * rather than having its mistake run as `{}`.
 */
export async function executeTool(
  name: string,
  rawArgs: string,
  onProgress: ToolProgress,
  signal?: AbortSignal,
): Promise<string> {
  const parsed = parseToolArgs(rawArgs);
  if (!parsed.ok) return JSON.stringify({ ok: false, error: parsed.error, raw: parsed.raw });

  let args = parsed.args;
  const schema = schemaForTool(name);
  if (schema) {
    args = coerceToolArgs(schema, args) as Record<string, unknown>;
    args = applyArgAliases(schema, args);
    args = coerceToolArgs(schema, args) as Record<string, unknown>;
    const valid = validateToolArgs(schema, args);
    if (!valid.ok) return JSON.stringify({ ok: false, error: valid.error, expected: valid.expected });
  }

  if (signal?.aborted) return stopped();

  let result: string;
  try {
    result = await runTool(name, args, onProgress, signal);
  } catch (err) {
    if (signal?.aborted) return stopped();
    result = JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
  return MUTATING_TOOL_NAMES.has(name) ? withPostState(result) : result;
}

async function runTool(
  name: string,
  args: Record<string, unknown>,
  onProgress: ToolProgress,
  signal?: AbortSignal,
): Promise<string> {
  const store = useProjectStore.getState();

  switch (name) {
    case 'get_project_status': {
      const s = store.settings;
      return JSON.stringify({
        media_count: store.assets.length,
        clip_count: store.clips.length,
        playhead_seconds: Number((store.playhead / s.fps).toFixed(2)),
        duration_seconds: Number((store.totalDuration() / s.fps).toFixed(2)),
        aspect: s.aspect,
        resolution: s.resolution,
        size: `${s.width}x${s.height}`,
        fps: s.fps,
        selected_clip: store.clips.find((c) => c.id === store.selectedClipId)?.name || null,
        selected_count: selectedClips().length,
        selection: describeSelection(),
        tracks: store.tracks.map(
          (t) => `${t.name} (${t.kind}, ${store.clips.filter((c) => c.trackId === t.id).length} clips)`,
        ),
        transition_count: store.transitions.length,
        magnet: store.magnet,
        relink: store.relink,
        can_undo: store.canUndo(),
        last_edit: store.undoLabel(),
        active_edit_style: getActiveStyle()?.name || 'none',
        edit_styles: listStyles().map((s) => s.name),
        voices: await Promise.race([
          listVoicesTool().then((raw) => {
            try {
              const parsed = JSON.parse(raw) as { ok?: boolean; voices?: unknown };
              return parsed.ok ? parsed.voices : [];
            } catch {
              return [];
            }
          }),
          new Promise((resolve) => setTimeout(() => resolve([]), 1500)),
        ]),
      });
    }
    case 'list_media': {
      return JSON.stringify({
        assets: store.assets.map((a) => ({
          id: a.id,
          name: a.name,
          kind: a.kind,
          duration_seconds: Number((a.durationFrames / store.settings.fps).toFixed(1)),
          duration_is_estimate: !a.probed,
          resolution: a.width ? `${a.width}x${a.height}` : undefined,
          has_audio: a.hasAudio,
          voice_script: a.voiceGeneration?.script || undefined,
          voice_id: a.voiceGeneration?.voiceId,
        })),
      });
    }
    case 'view_timeline':
      return viewTimelineTool(args, onProgress);
    case 'delete_range':
      return deleteRangeTool(args);
    case 'analyze_media':
      return analyzeMediaTool(args, onProgress);
    case 'transcribe_media':
      return transcribeMediaTool(args, onProgress);
    case 'list_voices':
      return listVoicesTool(args);
    case 'propose_script':
      return proposeScriptTool(args, signal ? runIdBySignal.get(signal) : undefined);
    case 'generate_voice':
      return generateVoiceTool(args, onProgress, signal);
    case 'list_edit_styles':
      return listEditStylesTool();
    case 'train_edit_style':
      return trainEditStyleTool(args, onProgress);
    case 'set_edit_style':
      return setEditStyleTool(args);
    case 'delete_edit_style':
      return deleteEditStyleTool(args);
    case 'remove_dead_air':
      return removeDeadAirTool(args, onProgress);
    case 'smart_edit':
      return smartEditTool(args, onProgress);
    case 'set_clip_range': {
      const clipId = typeof args.clip_id === 'string' ? args.clip_id : store.selectedClipId;
      const clip = store.clips.find((c) => c.id === clipId);
      if (!clip) return JSON.stringify({ ok: false, error: 'No clip selected or found.' });
      const fps = store.settings.fps;
      const inSec = Number(args.in_seconds || 0);
      const outSec = Number(args.out_seconds || 0);
      if (!(outSec > inSec)) {
        return JSON.stringify({ ok: false, error: 'out_seconds must be greater than in_seconds.' });
      }
      store.updateClip(clip.id, {
        trimBefore: Math.max(0, Math.round(inSec * fps)),
        durationFrames: Math.max(1, Math.round((outSec - inSec) * fps)),
      });
      return JSON.stringify({ ok: true, clip: clip.name, in_seconds: inSec, out_seconds: outSec });
    }
    case 'build_trailer':
      return buildTrailerTool(
        {
          title: String(args.title || 'Trailer'),
          themes: Array.isArray(args.themes) ? (args.themes as string[]) : undefined,
          max_shots: typeof args.max_shots === 'number' ? args.max_shots : undefined,
          play_when_done: args.play_when_done !== false,
        },
        onProgress,
      );
    case 'add_text_clip': {
      const fps = store.settings.fps;
      const text = String(args.text || '').trim();
      if (!text) return JSON.stringify({ ok: false, error: 'text must not be blank.' });
      const start =
        typeof args.start_seconds === 'number' && Number.isFinite(args.start_seconds)
          ? Math.round(Math.max(0, args.start_seconds) * fps)
          : undefined;
      const clip = store.addTextClip(text, start);
      const wanted = Number(args.duration_seconds);
      if (Number.isFinite(wanted) && wanted > 0) {
        useProjectStore.getState().updateClip(clip.id, { durationFrames: Math.max(1, Math.round(wanted * fps)) });
      }
      const placed = useProjectStore.getState().clips.find((c) => c.id === clip.id) || clip;
      return JSON.stringify({
        ok: true,
        clip_id: placed.id,
        text,
        start_seconds: Number((placed.startFrame / fps).toFixed(2)),
        duration_seconds: Number((placed.durationFrames / fps).toFixed(2)),
      });
    }
    case 'add_media_to_timeline': {
      let asset =
        (typeof args.asset_id === 'string' && store.assets.find((a) => a.id === args.asset_id)) ||
        null;
      if (!asset && typeof args.name_query === 'string' && args.name_query.trim()) {
        const q = args.name_query.trim().toLowerCase();
        asset = store.assets.find((a) => a.name.toLowerCase().includes(q)) || null;
      }
      // No "whatever was imported last" guess: a wrong file on the timeline
      // reported as success is worse than asking the model to name one.
      if (!asset) return assetNotFound(args);
      const selected = selectedClips();
      const alreadyOnTimeline = store.clips.filter((c) => c.assetId === asset.id);
      if (selected.length && alreadyOnTimeline.length) {
        const selectedHit = selected.find((c) => c.assetId === asset.id);
        return JSON.stringify({
          ok: false,
          added: false,
          error: selectedHit
            ? `"${asset.name}" is already the selected clip "${selectedHit.name}" (id=${selectedHit.id}). Edit that clip in place with sync_audio_to_video, sync_clips_to_audio, set_clip_range, or split_clip. Do not add another copy.`
            : `"${asset.name}" is already on the timeline (${alreadyOnTimeline.length} clip(s)) and the user has a selection. Edit the selected clips in place. Do not add duplicates.`,
        });
      }
      const start =
        asset.kind === 'audio'
          ? undefined
          : typeof args.start_seconds === 'number'
            ? Math.round(args.start_seconds * store.settings.fps)
            : undefined;
      const clip = store.addClipFromAsset(asset.id, start);
      if (!clip) {
        return JSON.stringify({ ok: false, added: false, error: `Could not place "${asset.name}" - no free track of its kind.` });
      }
      return JSON.stringify({
        ok: true,
        added: true,
        name: clip.name,
        id: clip.id,
        start_seconds: Number((clip.startFrame / store.settings.fps).toFixed(2)),
        duration_seconds: Number((clip.durationFrames / store.settings.fps).toFixed(2)),
      });
    }
    case 'clear_timeline': {
      store.clearTimeline();
      return JSON.stringify({ ok: true });
    }
    case 'inspect_timeline':
      return inspectTimelineTool(args);
    case 'select_clips':
      return selectClipsTool(args);
    case 'split_clip':
    case 'split_at_playhead':
      return splitClipTool(args);
    case 'delete_clips':
    case 'delete_selected':
      return deleteClipsTool(args);
    case 'delete_empty_tracks':
      return deleteEmptyTracksTool(args);
    case 'detach_audio':
      return detachAudioTool(args);
    case 'set_clip_volume':
      return setClipVolumeTool(args);
    case 'sync_clips_to_audio':
      return syncClipsToAudioTool(args);
    case 'sync_audio_to_video':
      return syncAudioToVideoTool(args);
    case 'add_transition':
      return addTransitionTool(args);
    case 'remove_transitions':
      return removeTransitionsTool(args);
    case 'set_canvas': {
      const before = store.settings;
      const aspect = typeof args.aspect === 'string' ? (args.aspect as AspectPreset) : undefined;
      const resolution = typeof args.resolution === 'string' ? (args.resolution as ResolutionPreset) : undefined;
      if (!aspect && !resolution) {
        return JSON.stringify({ ok: false, error: 'Pass aspect and/or resolution.', aspects: ASPECT_PRESETS, resolutions: RESOLUTION_PRESETS });
      }
      if (aspect && !ASPECT_PRESETS.includes(aspect)) {
        return JSON.stringify({ ok: false, error: `Unknown aspect "${aspect}".`, aspects: ASPECT_PRESETS });
      }
      if (resolution && !RESOLUTION_PRESETS.includes(resolution)) {
        return JSON.stringify({ ok: false, error: `Unknown resolution "${resolution}".`, resolutions: RESOLUTION_PRESETS });
      }
      if ((!aspect || aspect === before.aspect) && (!resolution || resolution === before.resolution)) {
        return JSON.stringify({
          ok: false,
          error: `The canvas is already ${before.aspect} ${before.resolution}.`,
          aspect: before.aspect,
          resolution: before.resolution,
          size: `${before.width}x${before.height}`,
        });
      }
      if (aspect) store.setAspect(aspect);
      if (resolution) useProjectStore.getState().setResolution(resolution);
      const s = useProjectStore.getState().settings;
      return JSON.stringify({ ok: true, aspect: s.aspect, resolution: s.resolution, size: `${s.width}x${s.height}` });
    }
    case 'set_playhead': {
      const seconds = Number(args.seconds);
      if (!Number.isFinite(seconds) || seconds < 0) {
        return JSON.stringify({ ok: false, error: 'seconds must be a finite number of seconds, 0 or more.' });
      }
      store.setPlayhead(Math.round(seconds * store.settings.fps));
      return JSON.stringify({ ok: true, seconds: Number((useProjectStore.getState().playhead / store.settings.fps).toFixed(2)) });
    }
    case 'playback': {
      const action = String(args.action || '').toLowerCase();
      if (action === 'play' || action === 'pause') {
        const want = action === 'play';
        if (store.isPlaying === want) {
          return JSON.stringify({ ok: false, error: `The preview is already ${want ? 'playing' : 'paused'}.`, action, playing: store.isPlaying });
        }
        store.setPlaying(want);
        return JSON.stringify({ ok: true, action, playing: useProjectStore.getState().isPlaying });
      }
      if (action === 'stop') {
        if (!store.isPlaying && store.playhead === 0) {
          return JSON.stringify({ ok: false, error: 'The preview is already stopped at the start.', action, playing: false });
        }
        store.setPlaying(false);
        store.setPlayhead(0);
        return JSON.stringify({ ok: true, action, playing: false, seconds: 0 });
      }
      return JSON.stringify({ ok: false, error: `Unknown playback action "${action}". Use play, pause or stop.` });
    }
    case 'restore_original': {
      const fps = store.settings.fps;
      const wanted = Array.isArray(args.asset_names)
        ? (args.asset_names as string[]).map((n) => String(n).toLowerCase())
        : null;
      const sources = sortChronological(
        store.assets.filter(
          (a) =>
            (a.kind === 'video' || a.kind === 'audio') &&
            (!wanted || wanted.some((w) => a.name.toLowerCase().includes(w))),
        ),
      );
      if (!sources.length) {
        return JSON.stringify({ ok: false, error: 'No source media to restore from.' });
      }

      const videoTrack = store.tracks.find((t) => t.kind === 'video')!.id;
      const audioTrack = store.tracks.find((t) => t.kind === 'audio')!.id;
      const rebuilt: TimelineClip[] = [];
      let cursor = 0;
      for (const asset of sources) {
        rebuilt.push({
          id: uuid(),
          assetId: asset.id,
          linkId: `restore-${asset.id}`,
          kind: asset.kind as ClipKind,
          trackId: asset.kind === 'audio' ? audioTrack : videoTrack,
          name: asset.name,
          startFrame: cursor,
          durationFrames: asset.durationFrames,
          trimBefore: 0,
          volume: 1,
          src: asset.url,
          color: asset.thumbColor,
        });
        cursor += asset.durationFrames;
      }

      store.commit('Restore original footage');
      store.replaceClips(rebuilt);
      store.setPlayhead(0);
      return JSON.stringify({
        ok: true,
        restored: sources.map((a) => a.name),
        clipCount: rebuilt.length,
        durationSeconds: Number((cursor / fps).toFixed(1)),
      });
    }
    case 'undo':
    case 'redo': {
      const forward = name === 'redo';
      const steps = Math.max(1, Math.round(Number(args.steps) || 1));
      const fps = store.settings.fps;
      const undone: string[] = [];
      for (let i = 0; i < steps; i++) {
        const live = useProjectStore.getState();
        // The label describes the edit being stepped over, so it has to be read
        // before the step - afterwards it belongs to a different entry.
        const label = forward ? live.redoLabel() : live.undoLabel();
        if (forward ? !live.canRedo() : !live.canUndo()) break;
        if (label) undone.push(label);
        if (forward) live.redo();
        else live.undo();
      }
      const after = useProjectStore.getState();
      return JSON.stringify({
        ok: undone.length > 0,
        [forward ? 'redone' : 'undone']: undone,
        error: undone.length ? undefined : `Nothing left to ${name}.`,
        clipCount: after.clips.length,
        durationSeconds: Number((after.totalDuration() / fps).toFixed(1)),
        canUndo: after.canUndo(),
        canRedo: after.canRedo(),
        nextUndo: after.undoLabel(),
      });
    }
    default:
      return JSON.stringify({ ok: false, error: `Unknown tool: ${name}` });
  }
}
