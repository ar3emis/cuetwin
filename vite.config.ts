import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import fs from 'fs';

// Optional, untracked: personal channel links for the built-in end cards.
const channelFile = path.resolve(__dirname, 'channel.local.json');
const channel = fs.existsSync(channelFile) ? JSON.parse(fs.readFileSync(channelFile, 'utf8')) : null;

export default defineConfig({
  plugins: [react()],
  base: './',
  define: { __CHANNEL__: JSON.stringify(channel) },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
    dedupe: ['remotion', '@remotion/player', '@remotion/media', 'react', 'react-dom'],
  },
  optimizeDeps: {
    include: ['remotion', '@remotion/player', '@remotion/media'],
  },
  server: {
    // Not Vite's default 5173 — that port is heavily contended, and because
    // Electron loads the dev URL by number, a neighbour holding 5173 would get
    // its app loaded into the CueTwin window. Keep this in sync with
    // electron/main.cjs (both read CUETWIN_DEV_PORT, with DOPPELCUT_DEV_PORT as fallback).
    port: Number(process.env.CUETWIN_DEV_PORT || process.env.DOPPELCUT_DEV_PORT) || 5273,
    strictPort: true,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
