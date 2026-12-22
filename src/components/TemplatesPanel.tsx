import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Thumbnail } from '@remotion/player';
import { useProjectStore } from '../store/projectStore';
import { OverlayComposition } from '../remotion/Composition';
import type { TimelineClip, TimelineTemplate } from '../types';
import {
  deleteTemplate,
  getTemplates,
  instantiateTemplate,
  loadTemplates,
  saveTemplate,
  subscribeTemplates,
  templateFromClips,
} from '../templates/templateStore';
import { TEMPLATE_MIME, beginTemplateDrag, endTemplateDrag } from '../templates/templateDrag';

/** A still of the template a little way in, once its entrance has settled. */
function previewFrame(template: TimelineTemplate) {
  return Math.min(template.durationFrames - 1, Math.round(template.fps * 1.6));
}

const TemplateThumb: React.FC<{ template: TimelineTemplate; width: number; height: number }> = ({ template, width, height }) => {
  const clips = useMemo<TimelineClip[]>(
    () =>
      instantiateTemplate(template, template.fps).map((c, i) => ({
        ...c,
        id: `${template.id}-${i}`,
        trackId: 'preview',
      })),
    [template],
  );
  return (
    <div className="template-thumb" style={{ background: 'linear-gradient(135deg,#1d2a3a,#0b0f14)' }}>
      <Thumbnail
        component={OverlayComposition}
        inputProps={{ clips, canvasWidth: width }}
        frameToDisplay={previewFrame(template)}
        durationInFrames={Math.max(1, template.durationFrames)}
        compositionWidth={width}
        compositionHeight={height}
        fps={template.fps}
        style={{ width: '100%', height: '100%' }}
      />
    </div>
  );
};

export const TemplatesPanel: React.FC = () => {
  const templates = useSyncExternalStore(subscribeTemplates, getTemplates, getTemplates);
  const clips = useProjectStore((s) => s.clips);
  const selectedClipIds = useProjectStore((s) => s.selectedClipIds);
  const selectedClipId = useProjectStore((s) => s.selectedClipId);
  const settings = useProjectStore((s) => s.settings);
  const addTemplateClips = useProjectStore((s) => s.addTemplateClips);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    void loadTemplates();
  }, []);

  const selectedText = useMemo(() => {
    const ids = new Set(selectedClipIds.length ? selectedClipIds : selectedClipId ? [selectedClipId] : []);
    return clips.filter((c) => ids.has(c.id) && c.kind === 'text');
  }, [clips, selectedClipIds, selectedClipId]);

  const place = (template: TimelineTemplate) => {
    const placed = addTemplateClips(instantiateTemplate(template, settings.fps), undefined, undefined, `Add ${template.name}`);
    if (!placed.length) setError('This template has no title or card clips.');
  };

  const save = async () => {
    try {
      const template = templateFromClips(name, selectedText, settings.fps);
      await saveTemplate(template);
      setNaming(false);
      setName('');
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const remove = async (template: TimelineTemplate) => {
    try {
      await deleteTemplate(template.id);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const thumbW = settings.width || 1920;
  const thumbH = settings.height || 1080;

  return (
    <div className="panel-body templates-body">
      <div className="templates-toolbar">
        {naming ? (
          <form
            className="templates-name-form"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <input
              className="prop-text"
              autoFocus
              value={name}
              placeholder="Template name"
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setNaming(false);
              }}
            />
            <button type="submit" className="btn primary" disabled={!name.trim()}>
              Save
            </button>
            <button type="button" className="btn" onClick={() => setNaming(false)}>
              Cancel
            </button>
          </form>
        ) : (
          <button
            type="button"
            className="btn"
            disabled={!selectedText.length}
            title={
              selectedText.length
                ? `Save ${selectedText.length} selected title/card clip(s) as a template for every project`
                : 'Select one or more title or card clips on the timeline first'
            }
            onClick={() => {
              setNaming(true);
              setName('');
            }}
          >
            Save selection as template
          </button>
        )}
        <div className="templates-hint">Drag a template onto the timeline, or add it at the playhead.</div>
      </div>
      {error && <div className="templates-error">{error}</div>}
      <div className="media-grid templates-grid">
        {templates.map((template) => (
          <div
            key={template.id}
            className="media-card template-card"
            draggable
            tabIndex={0}
            role="button"
            title={template.description || template.name}
            onDragStart={(e) => {
              e.dataTransfer.setData(TEMPLATE_MIME, template.id);
              e.dataTransfer.effectAllowed = 'copy';
              beginTemplateDrag(template.id);
            }}
            onDragEnd={() => endTemplateDrag()}
            onDoubleClick={() => place(template)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') place(template);
            }}
          >
            <TemplateThumb template={template} width={thumbW} height={thumbH} />
            <div className="media-meta">
              <div className="name">{template.name}</div>
              <div className="kind">
                {template.builtin ? 'built-in' : 'mine'} · {(template.durationFrames / (template.fps || 30)).toFixed(1)}s ·{' '}
                {template.clips.length} clip{template.clips.length === 1 ? '' : 's'}
              </div>
            </div>
            <div className="template-actions">
              <button type="button" className="btn" title="Add at the playhead" onClick={() => place(template)}>
                Add
              </button>
              {!template.builtin && (
                <button type="button" className="btn danger" title="Delete this template" onClick={() => void remove(template)}>
                  Delete
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};
