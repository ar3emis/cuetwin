import React, { useSyncExternalStore } from 'react';
import { getChatTasks, stopChatTask, subscribeChatTasks } from '../ai/chatRuntime';
import { focusChatTask } from '../ai/chatTaskFocus';

export const StudioAiStatus: React.FC<{ onShowChat: () => void }> = ({ onShowChat }) => {
  const all = useSyncExternalStore(subscribeChatTasks, getChatTasks, getChatTasks);
  // A failed take stays in the chat list for its message; it is not "still working".
  const tasks = all.filter((task) => !task.settled);
  if (!tasks.length) return null;

  return (
    <div className="studio-ai-banner" role="status">
      <div className="studio-progress-banner">
        <span className="studio-spinner" aria-hidden />
        <div>
          <strong>
            {tasks.length === 1
              ? 'CueTwin is still working'
              : `${tasks.length} CueTwin tasks running`}
          </strong>
          {tasks.map((task) => (
            <small
              key={task.id}
              className="studio-ai-task"
              role="button"
              tabIndex={0}
              onClick={() => {
                focusChatTask(task);
                onShowChat();
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  focusChatTask(task);
                  onShowChat();
                }
              }}
            >
              {task.progress || task.title}
            </small>
          ))}
        </div>
        <div className="studio-ai-banner-actions">
          {tasks.map((task) => (
            <button
              key={task.id}
              type="button"
              className="btn ghost"
              onClick={() => stopChatTask(task.id)}
              title={`Stop: ${task.title}`}
            >
              Stop
            </button>
          ))}
          <button type="button" className="btn" onClick={onShowChat}>
            Show chat
          </button>
        </div>
      </div>
    </div>
  );
};
