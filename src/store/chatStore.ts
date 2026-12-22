import { create } from 'zustand';
import { v4 as uuid } from 'uuid';
import type { AIMessage } from '../types';
import { defaultAiMessages } from './projectStore';
import { normalizeProjectPath } from './projectScope';

export type ChatHistory = { version: 1; savedAt: number; messages: AIMessage[] };
type MessageExtra = Pick<AIMessage, 'kind' | 'meta' | 'composerAction' | 'projectPath'>;
type MessagePatch = Partial<Pick<AIMessage, 'content' | 'kind' | 'meta'>>;
type ChatPersistence = {
  load: () => Promise<ChatHistory | null>;
  save: (history: ChatHistory) => Promise<void>;
  projectPath: () => string;
};

export function messageBelongsToProject(message: AIMessage, path: string): boolean {
  return message.projectPath === undefined || normalizeProjectPath(message.projectPath) === normalizeProjectPath(path);
}

/** One conversation for the editor window; project snapshots keep their legacy transcripts. */
export function createChatStore(persistence: ChatPersistence) {
  let initialization: Promise<void> | undefined;
  let writes = Promise.resolve();
  let edited = false;
  let cleared = false;
  let savedAt = 0;
  const greeting = defaultAiMessages();
  const persist = (messages: AIMessage[]) => {
    const history: ChatHistory = { version: 1, savedAt: savedAt = Math.max(Date.now(), savedAt + 1), messages };
    writes = writes.then(() => persistence.save(history)).catch((error) => {
      console.warn('[chat] Could not save shared conversation', error);
    });
  };
  return create<{
    aiMessages: AIMessage[];
    initialize: (legacy: AIMessage[], projectPath: string) => Promise<void>;
    flush: () => Promise<void>;
    pushAIMessage: (role: AIMessage['role'], content: string, extra?: MessageExtra) => string;
    truncateAIMessagesFrom: (id: string) => AIMessage[];
    editAIMessage: (id: string, content: string) => void;
    updateAIMessage: (id: string, patch: MessagePatch) => void;
    clearAIChat: () => void;
  }>((set, get) => {
    const change = (aiMessages: AIMessage[]) => {
      edited = true;
      set({ aiMessages });
      // Initialization merges any messages sent while disk history was loading.
      if (initialization) void initialization.then(() => persist(get().aiMessages));
    };
    return {
      aiMessages: greeting,
      initialize: (legacy, projectPath) => {
        if (initialization) return initialization;
        initialization = (async () => {
          const saved = await persistence.load().catch(() => null);
          savedAt = saved?.savedAt || 0;
          const initial = saved?.messages ?? (legacy.length
            ? legacy.map((message) => ({ ...message, projectPath: message.projectPath ?? projectPath }))
            : greeting);
          if (!edited) set({ aiMessages: initial });
          else if (!cleared) {
            const messages = new Map(initial.map((message) => [message.id, message]));
            for (const message of get().aiMessages) {
              if (!greeting.some((entry) => entry.id === message.id)) messages.set(message.id, message);
            }
            set({ aiMessages: [...messages.values()] });
          }
          persist(get().aiMessages);
        })();
        return initialization;
      },
      flush: async () => { await initialization; await writes; },
      pushAIMessage: (role, content, extra) => {
        const id = uuid();
        change([...get().aiMessages, {
          id, role, content, timestamp: Date.now(), projectPath: persistence.projectPath(), ...extra,
        }]);
        return id;
      },
      truncateAIMessagesFrom: (id) => {
        const messages = get().aiMessages;
        const at = messages.findIndex((message) => message.id === id);
        if (at < 0) return [];
        change(messages.slice(0, at));
        return messages.slice(at);
      },
      editAIMessage: (id, content) => change(get().aiMessages.map((message) => {
        if (message.id !== id) return message;
        if (message.kind !== 'script_draft' || !message.meta) return { ...message, content };
        const intro = message.meta.intro?.trim();
        return { ...message, content: intro ? `${intro}\n\n${content}` : content,
          meta: { ...message.meta, script: content } };
      })),
      updateAIMessage: (id, patch) => change(get().aiMessages.map((message) => message.id === id ? { ...message, ...patch } : message)),
      clearAIChat: () => { cleared = true; change(defaultAiMessages()); },
    };
  });
}

const CHAT_KEY = 'cuetwin_shared_chat_v1';
function localHistory(): ChatHistory | null {
  try {
    const value = JSON.parse(localStorage.getItem(CHAT_KEY) || 'null');
    return value?.version === 1 && Array.isArray(value.messages) ? value : null;
  } catch { return null; }
}

export const useChatStore = createChatStore({
  projectPath: () => {
    try { return localStorage.getItem('cuetwin_opened_path') || ''; } catch { return ''; }
  },
  load: async () => {
    const local = localHistory();
    const result = await window.cuetwin?.loadChatHistory?.().catch(() => null);
    const disk = result?.ok ? result.history : null;
    return (local?.savedAt || 0) > (disk?.savedAt || 0) ? local : disk || local;
  },
  save: async (history) => {
    let localSaved = false;
    try { localStorage.setItem(CHAT_KEY, JSON.stringify(history)); localSaved = true; } catch { /* disk below */ }
    if (window.cuetwin?.saveChatHistory) {
      const result = await window.cuetwin.saveChatHistory(history);
      if (!result.ok && !localSaved) throw new Error(result.error || 'Could not save chat history.');
    } else if (!localSaved) throw new Error('Chat storage is unavailable.');
  },
});
