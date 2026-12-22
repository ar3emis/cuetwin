import React, { useEffect, useMemo, useRef, useState } from 'react';
import { StudioAiStatus } from './StudioAiStatus';
import { NoticeTray } from './NoticeTray';
import {
  EDIT_STYLES_CHANGED,
  STYLE_VIDEOS_CHANGED,
  addStyleVideos,
  deleteStyle,
  getActiveStyleId,
  listStyleVideos,
  listStyles,
  removeStyleVideo,
  setActiveStyleId,
  trainStyleFromVideos,
  type EditStyle,
  type StyleVideo,
} from '../edit/editStyle';

interface Props {
  onBack: () => void;
  onOpenVoiceStudio: () => void;
}

const VIDEO_FILTERS = [{
  name: 'Video',
  extensions: ['mp4', 'mov', 'mkv', 'webm', 'm4v', 'avi', 'wmv', 'mpg', 'mpeg'],
}];

const VIDEO_EXT = /\.(mp4|mov|mkv|webm|m4v|avi|wmv|mpg|mpeg)$/i;

async function posterForVideo(filePath: string): Promise<string> {
  const grab = async (seconds: number) => {
    const res = await window.cuetwin?.extractFrames(filePath, [seconds], { width: 480 });
    const frame = res?.ok ? res.frames?.[0] : undefined;
    if (frame?.dataBase64) return `data:image/jpeg;base64,${frame.dataBase64}`;
    return frame?.url || '';
  };
  return (await grab(1.2)) || (await grab(0.4));
}

const TrashIcon: React.FC = () => (
  <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden focusable="false">
    <path
      fill="currentColor"
      d="M9 3h6l1 2h4v2H4V5h4l1-2zm1 6h2v9h-2V9zm4 0h2v9h-2V9zM7 9h2v9H7V9z"
    />
  </svg>
);

export const StyleStudio: React.FC<Props> = ({ onBack, onOpenVoiceStudio }) => {
  const [styles, setStyles] = useState<EditStyle[]>(() => listStyles());
  const [videos, setVideos] = useState<StyleVideo[]>(() => listStyleVideos());
  const [activeId, setActiveId] = useState(() => getActiveStyleId());
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [name, setName] = useState('');
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [thumbs, setThumbs] = useState<Record<string, string>>({});
  const thumbsLoaded = useRef(new Set<string>());

  const refresh = () => {
    setStyles(listStyles());
    setVideos(listStyleVideos());
    setActiveId(getActiveStyleId());
  };

  useEffect(() => {
    const onChange = () => refresh();
    window.addEventListener(EDIT_STYLES_CHANGED, onChange);
    window.addEventListener(STYLE_VIDEOS_CHANGED, onChange);
    return () => {
      window.removeEventListener(EDIT_STYLES_CHANGED, onChange);
      window.removeEventListener(STYLE_VIDEOS_CHANGED, onChange);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const missing = videos.filter((video) => !thumbsLoaded.current.has(video.path));
    if (!missing.length) return undefined;

    const load = async () => {
      const limit = 3;
      let cursor = 0;
      const worker = async () => {
        while (cursor < missing.length && !cancelled) {
          const video = missing[cursor];
          cursor += 1;
          thumbsLoaded.current.add(video.path);
          const src = await posterForVideo(video.path);
          if (!cancelled && src) {
            setThumbs((current) => ({ ...current, [video.path]: src }));
          } else if (!src) {
            thumbsLoaded.current.delete(video.path);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(limit, missing.length) }, () => worker()));
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [videos]);

  const chosen = useMemo(
    () => videos.filter((v) => selected[v.id]),
    [videos, selected],
  );
  const trainFrom = chosen.length ? chosen : videos;

  const ingest = (incoming: Array<{ name: string; path: string }>) => {
    const before = listStyleVideos().length;
    addStyleVideos(incoming);
    const added = listStyleVideos().length - before;
    setError('');
    setStatus(added ? `Added ${added} video${added === 1 ? '' : 's'} to the style library.` : 'Those files were already in the library.');
  };

  const pickVideos = async () => {
    const picked = await window.cuetwin?.openMedia(VIDEO_FILTERS);
    if (picked?.length) ingest(picked);
  };

  const pickFolder = async () => {
    const listed = await window.cuetwin?.openFolder?.();
    if (listed?.length) ingest(listed);
    else if (listed) setError('No video files in that folder.');
  };

  const dropFiles = async (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    const files = Array.from(event.dataTransfer.files);
    const collected: Array<{ name: string; path: string }> = [];
    for (const file of files) {
      const filePath = window.cuetwin?.getPathForFile(file) || '';
      if (!filePath) continue;
      if (VIDEO_EXT.test(file.name)) {
        collected.push({ name: file.name, path: filePath });
        continue;
      }
      const nested = await window.cuetwin?.listVideos?.(filePath);
      if (nested?.length) collected.push(...nested);
    }
    if (collected.length) ingest(collected);
    else setError('Drop video files, or a folder of videos.');
  };

  const train = async () => {
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError('');
    setStatus('Training...');
    try {
      const style = await trainStyleFromVideos(trimmed, trainFrom, setStatus);
      setActiveStyleId(style.id);
      setName('');
      setStatus(`Learned "${style.name}" from ${style.sources.length} video${style.sources.length === 1 ? '' : 's'}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not train the style.');
      setStatus('');
    } finally {
      setBusy(false);
    }
  };

  const pickStyle = (id: string) => {
    setActiveStyleId(id);
    setError('');
    setStatus(id ? 'This style will drive the next chat edit.' : 'Chat will edit with no preferred style.');
  };

  return (
    <div className="voice-studio-shell">
      <header className="voice-studio-topbar">
        <div className="voice-studio-brand">
          <div className="brand-mark" aria-hidden />
          <div><strong>CueTwin</strong><span>Style Studio</span></div>
        </div>
        <nav className="studio-workspace-tabs" aria-label="Studios">
          <button type="button" onClick={onOpenVoiceStudio}>Voice Studio</button>
          <button type="button" className="active">Style Studio</button>
        </nav>
        <NoticeTray />
        <div className="voice-studio-top-actions">
          <span className="local-badge"><i /> 100% local</span>
          <button className="btn" type="button" onClick={onBack}>Back to editor</button>
        </div>
      </header>
      <StudioAiStatus onShowChat={onBack} />

      <div className="voice-studio-layout">
        <aside className="voice-library-sidebar">
          <div className="voice-library-title">
            <div>
              <span>Edit styles</span>
              <strong>{styles.length} saved</strong>
            </div>
          </div>
          <div className="voice-library-list">
            <button
              type="button"
              className={`voice-library-card${!activeId ? ' active' : ''}`}
              onClick={() => pickStyle('')}
            >
              <span className="voice-avatar trained">N</span>
              <span className="voice-card-copy">
                <strong>None</strong>
                <small>AI default judgement</small>
              </span>
            </button>
            {styles.map((style) => (
              <button
                type="button"
                key={style.id}
                className={`voice-library-card${style.id === activeId ? ' active' : ''}`}
                onClick={() => pickStyle(style.id)}
              >
                <span className="voice-avatar professional">{style.name.slice(0, 1).toUpperCase()}</span>
                <span className="voice-card-copy">
                  <strong>{style.name}</strong>
                  <small>{style.sources.length} videos - {style.medianShotSec.toFixed(1)}s shots</small>
                </span>
                <span className={`voice-ready-dot ${style.id === activeId ? 'ready' : 'waiting'}`} />
              </button>
            ))}
          </div>
          <div className="voice-library-foot">
            <span>Private by design</span>
            <small>Style videos stay on this PC. They are not the project media library.</small>
          </div>
        </aside>

        <main className="voice-studio-main">
          <section className="voice-studio-hero">
            <div>
              <span className="studio-eyebrow">Upload - train - reuse</span>
              <h1>Teach the editor your cut.</h1>
              <p>
                Upload the finished videos that already look the way you cut.
                Click to add files, or drag a whole folder. Train as many named
                styles as you want, then pick one in chat - or None for the AI's own judgement.
              </p>
            </div>
            <div className="studio-hero-orb" aria-hidden><span>STYLE</span><i /></div>
          </section>

          <div className="voice-studio-content">
            <div
              className={`voice-drop-zone${dragging ? ' dragging' : ''}`}
              onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => void dropFiles(e)}
            >
              <div className="voice-drop-icon" aria-hidden />
              <strong>Click to upload, or drop a folder of videos</strong>
              <span>MP4, MOV, MKV, WebM - files or a whole directory</span>
              <div className="style-drop-actions">
                <button className="btn primary" type="button" disabled={busy} onClick={() => void pickVideos()}>
                  Upload videos
                </button>
                <button className="btn" type="button" disabled={busy} onClick={() => void pickFolder()}>
                  Upload folder
                </button>
              </div>
            </div>

            {videos.length > 0 && (
              <div className="studio-form-row">
                <label>Style library - {trainFrom.length} of {videos.length} will be used</label>
                <div className="style-video-grid">
                  {videos.map((video) => {
                    const picked = !Object.values(selected).some(Boolean) || !!selected[video.id];
                    const poster = thumbs[video.path];
                    return (
                      <article
                        key={video.id}
                        className={`style-thumb-card${picked && Object.values(selected).some(Boolean) ? ' selected' : ''}`}
                        title={video.path}
                      >
                        <div className="style-thumb-media">
                          <button
                            type="button"
                            className="style-thumb-hit"
                            disabled={busy}
                            onClick={() => setSelected((cur) => ({ ...cur, [video.id]: !cur[video.id] }))}
                          >
                            <span className={`style-thumb-frame${poster ? '' : ' waiting'}`}>
                              {poster ? <img src={poster} alt="" /> : null}
                            </span>
                          </button>
                          <button
                            type="button"
                            className="style-thumb-delete"
                            disabled={busy}
                            title="Remove this video"
                            onClick={(event) => {
                              event.stopPropagation();
                              removeStyleVideo(video.id);
                            }}
                          >
                            <TrashIcon />
                          </button>
                        </div>
                        <span className="style-thumb-name">{video.name}</span>
                      </article>
                    );
                  })}
                </div>
                <p className="edit-style-note">Click a clip to include it. Leave all unselected to train on every uploaded video.</p>
              </div>
            )}

            <div className="studio-form-row">
              <label>New style name</label>
              <input
                value={name}
                disabled={busy}
                placeholder="Tutorial walkthrough"
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') void train(); }}
              />
            </div>

            {status && <p className="voice-clone-status">{status}</p>}
            {error && <p className="recorder-error">{error}</p>}

            <div className="style-studio-actions">
              <button className="btn" type="button" disabled={busy} onClick={() => pickStyle('')}>
                Use none
              </button>
              <button
                className="btn primary"
                type="button"
                disabled={busy || !name.trim() || !videos.length}
                onClick={() => void train()}
              >
                {busy ? 'Training...' : 'Train style'}
              </button>
            </div>

            {styles.length > 0 && (
              <div className="studio-form-row">
                <label>Saved styles</label>
                <ul className="edit-style-list">
                  {styles.map((style) => (
                    <li key={style.id} className={style.id === activeId ? 'active' : ''}>
                      <div>
                        <strong>{style.name}</strong>
                        <span>{style.summary}</span>
                      </div>
                      <div className="edit-style-actions">
                        <button className="btn" type="button" disabled={busy || style.id === activeId} onClick={() => pickStyle(style.id)}>
                          Use
                        </button>
                        <button className="btn" type="button" disabled={busy} onClick={() => deleteStyle(style.id)}>
                          Delete
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </main>
      </div>
    </div>
  );
};
