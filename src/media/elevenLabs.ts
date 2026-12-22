export const ELEVENLABS_KEY_CHANGED = 'cuetwin:elevenlabs-key-changed';

export interface ElevenLabsUsage {
  tier: string;
  status?: string;
  hasOpenInvoices?: boolean;
  used: number | null;
  limit: number | null;
  remaining: number | null;
  resetAt: number | null;
}

export function elevenLabsAccountWarning(usage: ElevenLabsUsage | null): string {
  if (!usage) return '';
  if (['past_due', 'unpaid', 'incomplete', 'incomplete_expired'].includes(usage.status || '')) {
    return 'Your ElevenLabs payment failed or is incomplete. Complete the outstanding invoice in ElevenLabs Billing to resume generation. Your API key is saved.';
  }
  if (usage.hasOpenInvoices) return 'ElevenLabs has an open invoice. Check ElevenLabs Billing if generation is blocked.';
  if (usage.remaining === 0) return 'No included ElevenLabs credits remain. Generation requires more credits or available usage-based billing.';
  return '';
}

export interface ElevenLabsVoice {
  id: string;
  name: string;
  category: string;
  group: 'preset' | 'mine' | 'library';
  isOwner: boolean;
  description: string;
  previewUrl: string;
  labels: Record<string, string>;
  settings: { stability?: number; similarity_boost?: number; style?: number; use_speaker_boost?: boolean; speed?: number } | null;
  fineTuningState?: Record<string, string> | null;
}

export function elevenLabsVoiceWarning(voice: ElevenLabsVoice | undefined, prefs: ElevenLabsPrefs): string {
  if (!voice) return 'The selected voice is unavailable in this ElevenLabs account. Choose a voice or reconnect the account that owns it.';
  if (voice.category === 'professional' && voice.fineTuningState && !prefs.usePvcAsIvc
    && !Object.values(voice.fineTuningState).includes('fine_tuned')) {
    return `${voice.name} is not ready: ElevenLabs reports no completed professional voice training. Complete or restore this clone in ElevenLabs, then Refresh. Your current audio is kept.`;
  }
  return '';
}

export interface ElevenLabsModel {
  id: string;
  name: string;
  description: string;
  canUseStyle: boolean;
  canUseSpeakerBoost: boolean;
  maxTextLength: number | null;
  languages: Array<{ id: string; name: string }>;
}

export interface ElevenLabsCatalog {
  voices: ElevenLabsVoice[];
  models: ElevenLabsModel[];
  dictionaries: Array<{ id: string; versionId: string; name: string }>;
  usage: ElevenLabsUsage;
}

export interface ElevenLabsOptions {
  modelId: string;
  canUseStyle?: boolean;
  canUseSpeakerBoost?: boolean;
  outputFormat: string;
  languageCode: string;
  normalization: 'auto' | 'on' | 'off';
  japaneseNormalization: boolean;
  usePvcAsIvc: boolean;
  zeroRetention: boolean;
  seed: number | null;
  previousText: string;
  nextText: string;
  previousRequestIds: string;
  nextRequestIds: string;
  dictionaries: Array<{ id: string; versionId: string }>;
  voiceSettings: {
    stability: number;
    similarityBoost: number;
    style: number;
    speakerBoost: boolean;
    speed: number;
  };
}

export interface ElevenLabsPrefs extends ElevenLabsOptions {
  voiceId: string;
}

export const ELEVENLABS_DEFAULTS: ElevenLabsPrefs = {
  voiceId: '',
  modelId: 'eleven_multilingual_v2',
  outputFormat: 'mp3_44100_128',
  languageCode: '',
  normalization: 'auto',
  japaneseNormalization: false,
  usePvcAsIvc: false,
  zeroRetention: false,
  seed: null,
  previousText: '',
  nextText: '',
  previousRequestIds: '',
  nextRequestIds: '',
  dictionaries: [],
  voiceSettings: { stability: 0.5, similarityBoost: 0.75, style: 0, speakerBoost: true, speed: 1 },
};

const PREFS_KEY = 'cuetwin_elevenlabs_voice_prefs';

export function loadElevenLabsPrefs(): ElevenLabsPrefs {
  try {
    const stored = localStorage.getItem(PREFS_KEY);
    const saved = (stored ? JSON.parse(stored) : window.cuetwin?.personalPreferences?.().elevenLabsPrefs || {}) as Partial<ElevenLabsPrefs>;
    return { ...ELEVENLABS_DEFAULTS, ...saved,
      dictionaries: Array.isArray(saved.dictionaries) ? saved.dictionaries : [],
      voiceSettings: { ...ELEVENLABS_DEFAULTS.voiceSettings, ...saved.voiceSettings } };
  } catch { return ELEVENLABS_DEFAULTS; }
}

export function saveElevenLabsPrefs(prefs: ElevenLabsPrefs): void {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* Generation still works without saved UI choices. */ }
}
