<p align="center"><img src="assets/icon.png" width="96" alt="CueTwin"></p>

# CueTwin

A Windows desktop video editor with an AI assistant that edits your timeline, and voice cloning that runs on your own computer. Built with Electron, React and Remotion. Open source under the [MIT License](LICENSE).

**[Download the latest installer](https://github.com/ar3emis/cuetwin/releases/latest)** · [Website](https://cuetwin.athiangames.com) · [All features](docs/FEATURES.md) · [Roadmap](docs/ROADMAP.md) · [Report a bug](https://github.com/ar3emis/cuetwin/issues/new)

![An AI agent building an edit in CueTwin through its local API](docs/media/agent-edit.gif)

*An external AI agent importing clips, trimming, adding titles and transitions. No mouse or screen control: it calls CueTwin's local API, and every step can be undone.*

If CueTwin is useful to you, a star helps other people find it.

## Highlights

- **Multi-track editing:** trim, split, ripple delete, magnet, clip speed, nested sections, several timelines per project.
- **AI assistant:** asks your chosen model to cut dead air, arrange clips, add titles and draft narration. Built-in local model, Ollama, Claude, Cursor, Grok, OpenAI, OpenRouter, Groq, DeepSeek or any OpenAI-compatible endpoint.
- **Local voice cloning:** instant and professional clones with Qwen3-TTS, a script editor and pronunciation dictionary. ElevenLabs is optional.
- **Titles and captions:** animated text presets, end cards, lower thirds, reusable templates, automatic captions (SRT/VTT export).
- **Picture:** transforms, keyframes, masks, filters, effects and transitions; 16:9, 9:16, 1:1, 4:5 and 21:9 up to 4K.
- **Screen recording:** display or window with system audio and mic, recovered after a crash.
- **Export:** H.264, H.265, ProRes and VP9 with hardware encoding and a background queue.
- **Automation:** MCP server, command-line client and local HTTP API so other AI tools can drive the editor.

The complete list is in [docs/FEATURES.md](docs/FEATURES.md). What is missing is in [docs/ROADMAP.md](docs/ROADMAP.md).

## Requirements

| | |
| --- | --- |
| OS | Windows 10 or 11, 64-bit |
| RAM | 16 GB |
| GPU | Optional; an NVIDIA GPU is recommended for voice cloning and the local model |
| Disk | About 1 GB for the app; several GB more for the optional local AI and voice models |

## Install

1. Open the [latest release](https://github.com/ar3emis/cuetwin/releases/latest) and download `CueTwin-Beta-Setup-x64.exe`.
2. Run it. The installer is not code-signed, so Windows SmartScreen may warn you: choose **More info**, then **Run anyway**.
3. Pick the install folder and finish. CueTwin installs for the current user and needs no administrator rights.
4. Start CueTwin and create a project. Updates are offered automatically (**Help > Check for Updates**).

### Optional setup

- **Built-in AI assistant:** the model downloads the first time you use it.
- **Other AI backends:** choose one above the chat box. CLI backends need that tool installed and signed in; API backends need your own key, entered in Settings.
- **Voice cloning:** install [Python 3.11 (64-bit)](https://www.python.org/downloads/release/python-3119/), then run the voice setup from the app. It downloads the Python packages and speech models.
- **ElevenLabs:** add your own API key in Settings.

Your keys, voices, recordings and projects stay on your computer. Nothing in this repository contains any.

### Uninstall

Windows **Settings > Apps > Installed apps > CueTwin > Uninstall**. Your projects are kept.

## Let your AI agent edit (MCP)

CueTwin ships an MCP server, so clients that can run local MCP servers can edit your timeline. You need Node.js 20 or newer, and CueTwin must be running. For Claude Code, in PowerShell:

```powershell
claude mcp add cuetwin -- node "$env:LOCALAPPDATA\Programs\CueTwin\resources\automation\automation-mcp.cjs"
```

Then ask, for example: *"In CueTwin, import the clips in D:\footage, cut them to 4 seconds each, add a title and dissolve between them."*

The server listens only on your own computer and uses a new access token each session. Details: [docs/external-ai-control.md](docs/external-ai-control.md).

![CueTwin editor](docs/media/screenshot.png)

## Build from source

Needs Node.js 22 and Git on Windows, plus `ffmpeg` and `ffprobe` on your `PATH`.

```powershell
git clone https://github.com/ar3emis/cuetwin.git
cd cuetwin
npm ci
npm run dev      # development mode (port 5273)
npm run build    # type check and production build
npm test         # tests
```

Large binaries (FFmpeg and the llama.cpp runtime) are not stored in the repository. To package an installer, first install a released CueTwin, then run `node scripts/restore-dev-assets.cjs` to copy them from it, and `npm run dist:beta`.

Optionally create `channel.local.json` (ignored by Git) to put your own links in the built-in end cards:

```json
{ "links": [{ "icon": "youtube", "label": "YouTube", "value": "youtube.com/@you" }],
  "creatorName": "You", "creatorTagline": "Tutorials", "patreon": "patreon.com/you" }
```

## Contributing

This repository is maintained by its owner, who is the only person able to change it. Bug reports and feature requests are welcome in [Issues](https://github.com/ar3emis/cuetwin/issues). Under the MIT License you may fork and modify your own copy.

Issues are public: never post licence keys, API keys, or private footage or recordings.

## Third-party components

See [THIRD-PARTY-NOTICES](assets/THIRD-PARTY-NOTICES.txt). The MIT License covers CueTwin's own code. **Remotion** has its own [licence](https://www.remotion.dev/license): free for individuals and companies of up to 3 people, paid for larger companies. FFmpeg is GPL v3 and runs as a separate program. Only clone voices you have permission to use.
