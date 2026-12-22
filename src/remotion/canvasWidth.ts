import React from 'react';

/**
 * The project canvas width titles were designed against. The preview renders
 * smaller than the export, so text sizes scale by `width / canvasWidth`.
 */
export const CanvasWidthContext = React.createContext(3840);
