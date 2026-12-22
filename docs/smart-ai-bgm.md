# Smart AI BGM

Open **Music** beside Chat and Audio. Choose **Local ACE-Step (offline)** or **ElevenLabs Music (online)** under **Music provider**. FFmpeg prepares a stereo 48 kHz WAV with scene crossfades, opening and ending fades, and optional narration ducking.

1. Save your video project. Choose the whole video timeline, selected clips, or a custom range in seconds.
2. For **Match music to video**, start Ollama with a downloaded vision model, such as `qwen3.5:4b`. Uncheck this option to compose from your musical direction without a video reader.
3. For local music, install ACE-Step 1.5 separately. CueTwin automatically finds its `music-runtime/ACE-Step-1.5` folder in the app, data root, or working folder, and repairs an empty or stale saved path. If needed, select **Locate music engine** and choose the folder containing `acestep` and `.venv`. Download its music model, shared VAE/text encoder, and `acestep-5Hz-lm-1.7B` before working offline.
4. For ElevenLabs, connect your API key in **Settings**, then select a music model in Music. This uses your account credits and sends the music prompt to ElevenLabs; ACE-Step is not required. Your key needs music access. API account and permission errors appear in the Music panel.
5. Choose **Musical direction**: melodic music matched to the video, cinematic melody, warm acoustic melody, or ambient atmosphere. Optionally describe your creative direction.
6. Select **Generate music**. CueTwin starts the local engine if needed, analyses the video when enabled, then composes. Review the mood, BPM, key and scene cues. You can edit the music prompt and generate another take. Listen to the preview, then select **Add to timeline**. A dedicated Smart BGM track preserves the requested position. One undo step removes the insertion.

Music is saved under the project's `music/bgm-…` folder with the source cues and `generation.json`. Unsaved projects use the app's generated-music folder. Regenerating makes a separate take. Changing the video, active project, sequence, range, or creative direction requires analysing again before insertion.

Choose **CPU** under **Local engine settings → Music device** when other apps occupy the GPU. Large SFT scores can take tens of minutes on CPU. Restart the music engine after changing its device. **Auto** uses the available accelerator; **NVIDIA GPU** explicitly selects CUDA. CueTwin allows longer CPU renders. If you launch a CPU server yourself, set `ACESTEP_GENERATION_TIMEOUT=7200` before starting it.

Turbo is the fast draft option. SFT and XL use more compute. ACE-Step recommends at least 12 GB VRAM with CPU offloading for XL and 20 GB or more without offloading. Download the selected model first. **Release music GPU**, then **Start engine** to switch models. This releases only the music process started by CueTwin. Voice Python environments are separate.

Analysis samples up to 24 source frames, including short shots where possible, respecting trims, speed, freeze frames, and hidden tracks. It infers mood from sampled pictures rather than continuously watching every frame. Scores up to 120 seconds are generated as one continuous performance, with scene changes described inside the arrangement. Exact musical beats are not guaranteed to land on every cut. Longer timelines group related scene cues into sections of at most 120 seconds with a shared tempo, key, and style reference. Ranges up to one hour are supported.

Narration ducking follows audible generated voice clips and tracks or clips named Voice, Narration, Dialogue, or Speech. Arbitrary source-video speech is not detected automatically. Ducking is baked into the WAV; regenerate after changing narration timing. Listen for cue continuity, unwanted vocals, and suitability before using the take.

**Cancel** stops analysis or waiting for generation. A cue already submitted to an ACE-Step server may finish there. **Release music GPU** stops a server owned by this app. Startup failures are recorded in `smart-music-engine.log` in CueTwin's app-data folder.

Sources: [ACE-Step 1.5](https://github.com/ace-step/ACE-Step-1.5), [installation guide](https://ace-step.github.io/ACE-Step-1.5/en/INSTALL), [local REST API](https://ace-step.github.io/ACE-Step-1.5/en/API), [ElevenLabs music API](https://elevenlabs.io/docs/api-reference/music/compose).
