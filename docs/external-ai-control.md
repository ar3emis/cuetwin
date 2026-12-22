# External AI control

CueTwin exposes its live editor tools through a local authenticated API and a dependency-free MCP stdio adapter. No mouse, keyboard, desktop capture, or remote debugging port is needed. Keep the editor open while you use other applications.

Start the updated app normally. `CueTwin.exe --cuetwin-headless` starts a hidden editor without recording shortcuts or voice-model warmup. Never run two instances against one profile. Set `CUETWIN_USER_DATA` to an isolated profile for tests or a separate automation session.

## Connect an MCP client

Use Node.js 20 or newer. Configure a local MCP client with command `node` and one argument: the absolute path to `CueTwin/resources/automation/automation-mcp.cjs` in your installation. For a source checkout use `electron/automation-mcp.cjs`.

The adapter implements the [MCP stdio transport](https://modelcontextprotocol.io/specification/2025-03-26/basic/transports). It needs no API key and makes no model calls. Cloud-only clients cannot reach this PC's loopback service.

Five tools: `cuetwin_state`, `cuetwin_tools`, `cuetwin_call`, `cuetwin_job`, `cuetwin_cancel`.

1. Read state for the actual project path, sequence, revision and session.
2. Read the command catalog for names and argument schemas. Commands cover timeline inspection, trim/split/delete, text, transitions, selection, undo/redo, voice tools, media import, project save/open, sequence switching, app preview capture and export.
3. Call a command with `name`, `arguments`, a unique `requestId` (8–100 letters/digits/dashes), plus `session` and `context` copied from state.
4. Poll its job ID until `completed` or `failed`. Long jobs expose progress. A disconnected client does not cancel an edit.
5. Read fresh state before the next edit. Reuse the exact same body/ID when retrying an uncertain request. IDs last for the current app session, up to 2,000 jobs.

Changes use the existing store and undo history. Saves use CueTwin's guarded writer. Save an untitled project in the app once to establish its folder. Pass `project` to state and commands to edit another project in its hidden background editor. `open_project` also accesses its target in the background and returns that project's context without switching the user's tab. Commands that omit `project` route using `context.projectPath`. Use fresh state for that target before further edits. Background changes save automatically and refresh parked tabs.

`replace_picture_range` applies a reviewed shot list as one undoable edit. Give the exact replaced clip IDs, source in/out seconds, and output duration in frames for each shot. Use `dry_run: true` to inspect the plan first. Narration inside the range stays untouched; optional ripple moves every following track together and adjusts the section's parent holder. The command rejects partial clips, shared links, transitions, and changes that would cut through other clips. Match the shot choices to the actual spoken cues before applying the plan.

Background commands never lock the visible editor. Commands on the timeline the user is currently viewing still hold its editing surface to prevent conflicting edits, with a **Request stop** button. Cancellation is cooperative; some operations finish their current step before stopping. Failed/cancelled jobs may have partial effects: inspect state and use Undo when appropriate.

## Other timelines of the open project

The API never changes what the user is looking at. When the project is open in front and you want a timeline of it other than the one on screen - a section while the user is on Main, or Main while they are in a section - `switch_sequence` gives you a hidden editor for that timeline instead of switching the user's view. Nothing in the visible editor moves: not the open timeline, the playhead, the selection, the zoom or the undo history, and it is not locked.

The usual loop works unchanged:

1. `GET /v1/state?project=P` (lane `front`), then `switch_sequence {id}` with that context. The job completes with the new `context`; its `lane` is `shadow:...`. The first switch takes a few seconds while the hidden editor starts.
2. Read state again **with `project=P`**. It now comes from the hidden editor: the timeline you switched to, plus `headless: { sequenceId, visibleSequenceId }`. A state read without `project` still shows what the user sees, with a `headless` hint that the hidden editor exists.
3. Run commands with that context, re-reading state between them. After every command that changed something, the timeline and any media it created are merged into the open project and saved by the editor window, which stays the only writer of the project file. A job completes only after that save; `saveError` in its result means the merge landed but the file did not.

Requests for the project stay on the hidden editor until it closes:

- You call `switch_sequence` with `headless.visibleSequenceId`, the timeline the user is viewing. You are back on the `front` lane.
- The user opens that timeline, or switches or closes the project tab. A command that is changing the timeline finishes and is merged first; the user's click waits for it with a notice. A read-only command in flight (a transcription, say) is dropped instead of making them wait. Your next command then fails with "read state again", and state shows the `front` lane.
- It sat idle for ten minutes. Read state, check `context.sequenceId`, and switch again if you still need it.

While the hidden editor exists, every command for the project goes to it, whether the project is named or only present in `context`. A command that still carries the visible timeline's context (you switched, then read state without `project`) is refused with a message saying so, rather than run on the timeline you thought you had left: read state with `project`, or switch to the visible timeline first. `switch_sequence` to another hidden timeline moves the same hidden editor there.

What changes for the user: the section's holder on its parent timeline follows the section's new length, and clips after the holder move with it on every track (when the section gets shorter, they stay put if another clip spans the join, rather than slide under it). Your steps are recorded on that section's own undo stack, so the user can undo them after opening it; undo and redo on their other timelines keep working as before and never roll your section back. Media you created shows up in the library.

A command that only added media (`import_media`) changes no timeline and adds no undo step. The editor finishing a preview proxy for media you used does not count as a change to your timeline.

If the user changes the same timeline while your command runs (an undo that reaches it, deleting it, a frame-rate change), their version wins: the job fails with a "read state" message, the timeline changes are dropped, and media the command made is kept in the library. A command sent with a context from before such a change fails the same way before it runs.

In a hidden section editor:

- `undo` / `redo` step through that hidden editor's own commands on its timeline.
- `create_section` adds the section at the end of the top timeline you are working under (not necessarily the one the user is viewing) without opening it, and moves you into it. It adds one ordinary "Create section" step to the undo history of the timeline the user is viewing. If the section was created but the hidden editor could not open it, the error names its id: switch to it, do not create it again.
- `rename_sequence` and `save_project` are carried out by the editor window.
- `delete_section`, `merge_sections`, `delete_timeline`, `set_canvas` and `propose_script` are refused: they change the parent timeline, the whole project, or the user's chat. Switch to the visible timeline first.
- `capture_preview`, `get_preview_status` and `playback` are refused: there is no preview player.
- `generate_voice` with the ElevenLabs provider is placed by the editor window itself rather than merged - the app's existing path for a take aimed at a section that is not open, which records it as an undo step on the timeline the user is viewing. The next command is told to read state again once. Takes from the local voice engine are merged like any other edit.

`view_timeline` supplies source-frame images to MCP clients. `capture_preview` writes a PNG of CueTwin's rendered window, including UI. Neither captures other apps. Capture still depends on normal media loading.

`export_timeline` uses the existing video/audio file renderer and license checks. Supply a new absolute `.mp4` path. Existing files are never overwritten. Text/image overlays and transitions are rejected because that renderer does not include them.

## Direct API and CLI

Discovery is in `automation.json` inside the selected profile: `%APPDATA%/CueTwin` on Windows, `~/Library/Application Support/CueTwin` on macOS, `$XDG_CONFIG_HOME/CueTwin` (default `~/.config/CueTwin`) on Linux. It contains a changing port, session and bearer token. Keep it private. Clients can set `CUETWIN_AUTOMATION_FILE` to use isolated profiles.

```powershell
node electron/automation-cli.cjs state
node electron/automation-cli.cjs tools
node electron/automation-cli.cjs call request.json
node electron/automation-cli.cjs job my-request-0001
```

`call` also accepts JSON on stdin. Routes: `GET /v1/state`, `GET /v1/tools`, `POST /v1/call`, `GET /v1/jobs/:id`, `DELETE /v1/jobs/:id`. All require `Authorization: Bearer <token>`. Calls require JSON. The service binds to 127.0.0.1, checks Host, rejects Origin headers, validates arguments and rejects stale editing context. It exposes no arbitrary JavaScript or shell execution.

## Verification

`node --test tests/automation.test.cjs` checks authentication, Origin/Host rejection, session checks, replay, concurrent edits and cancellation requests. `node --test tests/automation-workers.test.cjs tests/shadow-merge.test.cjs` checks background and hidden-section lanes: routing, stickiness and release, and that a merge leaves the visible timeline and its undo history alone. After `npm run build`, `electron tests/automation-shadow.electron.cjs <project.cuetwin.json>` runs the hidden section editor end to end on a copy of a project. After `npm run build`, run `electron tests/automation.smoke.cjs` to test the complete main/preload/renderer and MCP connection in a hidden isolated profile. Fixtures remain under `scratch/automation-smoke-*`.
