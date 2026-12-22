import type { CardItem, TemplateClip, TimelineClip, TimelineTemplate } from '../types';
import { BUILTIN_TEMPLATES } from './builtin';

/**
 * Templates live outside the project: built-ins from the app bundle plus the
 * user's own, saved through the main process into the CueTwin data folder so
 * every project sees the same list. This module keeps one cached copy for the
 * renderer and notifies panels when it changes.
 */

type Listener = () => void;

let cache: TimelineTemplate[] = BUILTIN_TEMPLATES.slice();
let loaded = false;
let loading: Promise<TimelineTemplate[]> | null = null;
const listeners = new Set<Listener>();

function notify() {
  for (const fn of listeners) fn();
}

function merge(user: TimelineTemplate[]): TimelineTemplate[] {
  const own = user
    .filter((t) => t && typeof t.id === 'string' && Array.isArray(t.clips))
    .map((t) => ({ ...t, builtin: false }))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return [...BUILTIN_TEMPLATES, ...own];
}

export function getTemplates(): TimelineTemplate[] {
  return cache;
}

export function subscribeTemplates(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** Fetch the user's templates once; later calls return the cache. */
export async function loadTemplates(force = false): Promise<TimelineTemplate[]> {
  if (loaded && !force) return cache;
  if (loading) return loading;
  loading = (async () => {
    try {
      const res = await window.cuetwin?.listTemplates?.();
      if (res?.ok) {
        cache = merge(res.templates || []);
      }
    } catch {
      /* keep built-ins */
    } finally {
      loaded = true;
      loading = null;
      notify();
    }
    return cache;
  })();
  return loading;
}

export async function saveTemplate(template: TimelineTemplate): Promise<TimelineTemplate> {
  const bridge = window.cuetwin;
  if (!bridge?.saveTemplate) throw new Error('Saving templates needs the desktop app.');
  const res = await bridge.saveTemplate({ ...template, builtin: false });
  if (!res?.ok || !res.template) throw new Error(res?.error || 'Could not save the template.');
  cache = merge([...cache.filter((t) => !t.builtin && t.id !== res.template!.id), res.template]);
  notify();
  return res.template;
}

export async function deleteTemplate(id: string): Promise<void> {
  const target = cache.find((t) => t.id === id);
  if (!target || target.builtin) throw new Error('Built-in templates cannot be deleted.');
  const bridge = window.cuetwin;
  if (!bridge?.deleteTemplate) throw new Error('Deleting templates needs the desktop app.');
  const res = await bridge.deleteTemplate(id);
  if (!res?.ok) throw new Error(res?.error || 'Could not delete the template.');
  cache = cache.filter((t) => t.id !== id);
  notify();
}

const TEMPLATE_CLIP_KEYS: (keyof TemplateClip)[] = [
  'kind', 'name', 'startFrame', 'durationFrames', 'trimBefore', 'trimAfter', 'volume', 'playbackRate', 'freeze',
  'scale', 'posX', 'posY', 'rotation', 'opacity', 'cropL', 'cropR', 'cropT', 'cropB', 'keyframes', 'text', 'subtitle', 'eyebrow', 'titleStyle', 'textMotion', 'animationFrames',
  'accentColor', 'color', 'fontSize', 'preset', 'items', 'cardPosition',
];

/** Strip project-only fields and rebase the clips so the earliest starts at frame 0. */
export function templateFromClips(name: string, clips: TimelineClip[], fps: number): TimelineTemplate {
  const text = clips.filter((c) => c.kind === 'text');
  if (!text.length) throw new Error('Select one or more title/card clips to save as a template.');
  const base = Math.min(...text.map((c) => c.startFrame));
  const out: TemplateClip[] = text.map((c) => {
    const copy: Partial<TemplateClip> = {};
    for (const key of TEMPLATE_CLIP_KEYS) {
      const value = (c as unknown as Record<string, unknown>)[key];
      if (value !== undefined) (copy as Record<string, unknown>)[key] = value;
    }
    copy.startFrame = c.startFrame - base;
    copy.trimBefore = 0;
    return copy as TemplateClip;
  });
  const durationFrames = Math.max(...out.map((c) => c.startFrame + c.durationFrames));
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '').slice(0, 40) || 'template';
  return {
    id: `${slug}-${Date.now().toString(36)}`,
    name: name.trim() || 'Template',
    builtin: false,
    createdAt: Date.now(),
    fps,
    durationFrames,
    clips: out,
  };
}

/** Clips ready to be placed: frames rescaled when the project runs at another fps. */
export function instantiateTemplate(template: TimelineTemplate, fps: number): TemplateClip[] {
  const ratio = template.fps && template.fps !== fps ? fps / template.fps : 1;
  const scale = (frames: number) => Math.max(1, Math.round(frames * ratio));
  return template.clips.map((c) => ({
    ...c,
    startFrame: Math.round(c.startFrame * ratio),
    durationFrames: scale(c.durationFrames),
    animationFrames: c.animationFrames ? scale(c.animationFrames) : c.animationFrames,
    items: c.items ? c.items.map((i) => ({ ...i })) : c.items,
  }));
}

/** "icon | label | value" per line, the way the Properties panel edits card rows. */
export function formatCardItems(items: CardItem[] | undefined): string {
  return (items || []).map((i) => [i.icon || '', i.label || '', i.value || ''].join(' | ')).join('\n');
}

export function parseCardItems(text: string): CardItem[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split('|').map((p) => p.trim());
      if (parts.length === 1) return { label: parts[0] };
      if (parts.length === 2) return { icon: parts[0] || undefined, label: parts[1] };
      return { icon: parts[0] || undefined, label: parts[1] || undefined, value: parts.slice(2).join(' | ') || undefined };
    });
}
