import React, { useEffect, useState } from 'react';
import { runToastAction, subscribeToasts, type ToastItem } from '../ui/toast';

export const ToastHost: React.FC = () => {
  const [items, setItems] = useState<ToastItem[]>([]);
  useEffect(() => subscribeToasts(setItems), []);
  if (!items.length) return null;
  return (
    <div className="toast-host" aria-live="polite">
      {items.map((t) => (
        <div key={t.id} className={`toast toast-${t.kind}${t.persist ? ' toast-persist' : ''}`} role="status">
          {t.title ? <strong className="toast-title">{t.title}</strong> : null}
          {t.message ? <p className="toast-message">{t.message}</p> : null}
          {t.actions?.length ? (
            <div className="toast-actions">
              {t.actions.map((action) => (
                <button
                  key={action.id}
                  type="button"
                  className={`btn${action.kind === 'primary' ? ' primary' : ' ghost'}`}
                  onClick={() => runToastAction(t.id, action.id)}
                >
                  {action.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
};
