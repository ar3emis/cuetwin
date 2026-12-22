# CueTwin features

What the app does today. CueTwin is a desktop video editor built with Electron, React and Remotion, targeting 64-bit Windows 10/11. Missing and partial features are listed in [ROADMAP.md](ROADMAP.md).

Some features need extra downloads, separate software, a GPU or your own account with a third party. These are noted where they apply.

## Timeline editing

- Multiple video, audio and text tracks, with lock, mute, hide, rename and delete
- Move, trim, split, delete and ripple delete clips
- Multi-selection, select all, select all on a track, nudge
- Cut, copy and paste clips; copy and paste effects and transforms between clips
- Magnet (snapping and gap closing), globally or per track; hold Alt to bypass snapping
- Relink: linked video and audio move together, or independently when off
- Track dividers that hold later clips in place when a gap is closed
- Detach audio from video
- Freeze frame
- Constant clip speed from 0.01x upwards, with presets up to 16x
- Expand a trimmed clip back to its full source
- Trim silence from clips, with threshold, minimum length and padding controls
- Sync picture clips to audio, and audio to picture
- Several timelines per project, plus nested sections (compound clips)
- Undo and redo
- Selectable timeline frame rate; a new project can adopt the rate of its first video
- Zoom, zoom to fit, pan and playhead scrubbing

## Media

- Import video (MP4, WebM, MOV, MKV), images (PNG, JPEG, GIF, WebP) and audio (MP3, WAV, AAC, M4A, OGG)
- Drag and drop files onto the media library
- Media folders, grouping by type, "used on a timeline" markers, locate a clip's source
- Video thumbnails and audio waveforms
- Automatic remux or preview copy for sources the player cannot handle directly; originals are not modified
- Removing media from a project never deletes the file on disk

## Preview

- Live composited preview of the timeline
- Move and scale the picture, and edit text, directly on the preview
- Frame stepping, jump to start or end, timecode
- Adjustable preview resolution (does not affect export)
- Preview cache with size display and cleanup
- Choice of audio output device

## Picture, transforms and keyframes

- Canvas aspect ratios 16:9, 9:16, 1:1, 4:5 and 21:9; resolutions 720p, 1080p, 1440p and 4K
- Per-clip scale, position, rotation, opacity and crop
- Keyframes for transform, opacity, crop and clip volume, with linear, ease in, ease out and ease in-out
- Zoom regions, including automatic zoom that follows the cursor in CueTwin screen recordings
- Shape masks (rectangle or circle) with feather, rounded corners, rotation, invert, and hide or blur outside

## Effects and filters

- Colour filter presets: Vivid, Warm, Cool, Black & White, Noir, Sepia, Vintage, Matte, Cinematic, Dramatic, Bright, Moody, Golden Hour, Invert
- Video effects: Blur, Sharpen, Vignette, Film Grain, Colour Split, Cinema Bars, Old Film, Dreamy, Mirror, Flip Vertical
- Adjustable strength, stacking, drag onto clips

## Transitions

- Video: Dissolve, Fade through black, soft blurred "Morph", Box, Wipe, Slide, Zoom, Fast Zoom
- Audio: Crossfade and Fade
- Adjustable duration

## Titles, captions and templates

- Text clips with preset looks (title, captions, impact, neon, highlight, outline, cinematic, gradient, typewriter, handwritten, quote and more)
- Title layouts (plain, feature, hero) with rise, slide, scale or typewriter animation
- Designed cards: end card, link card, product call-out and lower third
- Text size, colour and accent colour controls, with card positioning
- Reusable title and card templates shared across projects
- Automatic captions transcribed on your computer (English), editable and restyled together
- Save captions as SRT or VTT

## Audio

- Per-clip volume in decibels, volume keyframes, fade in and fade out
- Ducking: lower other audio while a chosen clip plays
- Loudness targets (LUFS), normalise, or match the voice level already in the project
- "Improve voice" cleanup of takes (needs the local voice runtime)
- Voiceover recording with microphone selection
- Dead-air detection and removal

## Voice generation and cloning

- Local text-to-speech with cloned voices, using Qwen3-TTS (separate runtime and model download; GPU recommended)
- Instant voice cloning from a short reference recording
- Professional voice cloning: guided recording, local training and quality checks before a voice is published
- Voice Studio for creating and managing voices
- Script editor with pauses, per-voice pronunciation dictionary, delivery controls and repeatable seeds
- Optional ElevenLabs speech using your own API key

Only clone voices you have permission to use.

## Music

- Generate background music matched to the video or to a written direction
- Local ACE-Step 1.5 (installed separately) or ElevenLabs Music (your own API key)
- Optional video analysis through a local Ollama vision model
- Narration ducking baked into the generated track

## AI assistant

- Chat panel that edits the timeline through editor commands: inspect, cut, trim, arrange, add text and transitions, generate voice, build a trailer, and more
- Backends: built-in local model (llama.cpp, downloaded on first use), Ollama, Claude (CLI or API), Cursor CLI, Grok, OpenAI, OpenRouter, Groq, DeepSeek or a custom OpenAI-compatible endpoint
- Model and effort selection (effect depends on the backend)
- Narration script drafting and polishing with approval before generation
- Voice dictation, transcribed locally
- Edit, re-run or clear chat turns; history persists across restarts
- Style Studio: learn pacing and cut style from example videos
- Smart edit for screen recordings: keep, speed up or cut ranges based on on-screen activity (tuned for split-screen layouts)

Cloud backends send your prompts and relevant project information to the chosen provider.

## Automation and external AI control

- MCP (stdio) adapter, command-line client and local HTTP API so other tools can drive the editor
- Bound to 127.0.0.1 and protected by a per-session token
- Background and hidden-editor operation that leaves your current view alone
- See [external-ai-control.md](external-ai-control.md)

## Screen recording

- Record a display or a single window, with system audio and optional microphone
- Up to 4K, selectable frame rate and quality
- Pause and resume, with global hotkeys (Alt+Right record, Alt+P pause)
- Recording is written to disk as it goes and recovered after a crash
- Recordings land in the project and on the timeline

## Export

- MP4 (H.264, H.265), MOV (H.264, H.265, ProRes 422 HQ), WebM (VP9); formats other than H.264 appear when FFmpeg can encode them
- AAC, Opus or PCM audio depending on container; 44.1 or 48 kHz
- Automatic, preset, custom bitrate or constant quality
- Frame rate matching the source, or 24, 25, 30, 50 or 60 fps
- Hardware encoding (NVENC, Quick Sync, AMF) with software fallback
- Background export queue with progress and cancel
- Save generated voice takes as MP3

## Projects and workspaces

- Each project is a folder holding the edit, recordings, voiceover, media and exports
- Project tabs, recent projects and reopening of the last session
- Workspaces to organise projects
- Autosave and timestamped backups you can restore
- [`.CuePack` bundles](project-bundles.md) to move a complete project, media included, to another computer

## Shortcuts and app

- Customisable keyboard shortcuts with conflict detection
- Defaults include Space (play/pause), Ctrl+B (split), Delete, Shift+Delete (ripple delete), Ctrl+Z / Ctrl+Y, arrow keys (step), Shift+Z (fit timeline)
- Update checks and in-app bug reporting
