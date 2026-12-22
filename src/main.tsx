import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { AppErrorBoundary } from './components/AppErrorBoundary';
import { OverlayRenderRoot } from './remotion/OverlayRenderRoot';
import { bootAutomationWorker } from './ai/automationWorker';

// The export's hidden title window loads this same bundle with a hash and must
// not boot the editor (no project load, no automation, no voice runtime).
const overlayRender = window.location.hash.startsWith('#overlay-render');
// A hidden background editor that automation uses for a project the user is
// not looking at. It mounts no UI; see ai/automationWorker.ts.
const automationWorker = window.location.hash.startsWith('#automation-worker');

if (automationWorker) {
  void bootAutomationWorker();
} else ReactDOM.createRoot(document.getElementById('root')!).render(
  overlayRender ? (
    <OverlayRenderRoot />
  ) : (
    <React.StrictMode>
      <AppErrorBoundary>
        <App />
      </AppErrorBoundary>
    </React.StrictMode>
  ),
);
