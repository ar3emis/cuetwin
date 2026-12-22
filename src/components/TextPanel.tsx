import React from 'react';
import { useProjectStore } from '../store/projectStore';
import { TEXT_LOOKS, type TextLookSpec } from '../effects/textLooks';
import { beginTextLookDrag, endLookDrag } from '../effects/effectDrag';
import { CaptionsPanel } from './CaptionsPanel';

/** A tile draws the style itself, at tile size, on a dark card. */
const TextTile: React.FC<{ look: TextLookSpec }> = ({ look }) => {
  const style = look.style(look.color, look.accent);
  const words = look.tile;
  return (
    <div className="text-thumb">
      <div style={{ fontSize: 17, lineHeight: 1.1, textAlign: 'center', whiteSpace: 'nowrap', ...style.box }}>
        <span style={style.text}>{words}</span>
      </div>
    </div>
  );
};

/**
 * The Text tab: title styles. Dropped on the preview or the timeline, a title
 * goes in at the playhead (on the preview, centred where it was dropped), on
 * its own text row so it never covers another title.
 */
export const TextPanel: React.FC = () => {
  const addTextFromLook = useProjectStore((s) => s.addTextFromLook);
  return (
    <div className="transitions-panel effects-panel">
      <CaptionsPanel />
      <p className="panel-hint">
        Drag a style onto the preview or the timeline - it goes in at the playhead, on its own text row. Then drag it
        on the preview to move it, pull a corner to resize, and double-click it to type the words.
      </p>
      <div className="effect-grid">
        {TEXT_LOOKS.map((look) => (
          <div
            key={look.id}
            className="effect-tile"
            draggable
            title={look.describe}
            onDragStart={(e) => beginTextLookDrag(e, look.id)}
            onDragEnd={endLookDrag}
            onDoubleClick={() => addTextFromLook(look.id)}
          >
            <TextTile look={look} />
            <span className="effect-label">{look.label}</span>
          </div>
        ))}
      </div>
    </div>
  );
};
