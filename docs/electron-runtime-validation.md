# Electron runtime validation — 22 September 2026

Use Electron **44.4.3 x64** for this beta build. It is the current stable release, with Chromium 152.0.7977.130 and Node 24.21.0. Electron 34 reached end of support on 24 June 2025; the published schedule gives Electron 44 support through 2 March 2027, longer than Electron 43. Windows 10 and newer remain supported upstream. This is a runtime recommendation; clean Windows 10 acceptance remains separate.

Primary sources:

- [Electron 44.4.3 release](https://releases.electronjs.org/release/v44.4.3)
- [Official release and support schedule](https://releases.electronjs.org/schedule)
- [Electron 44 platform support](https://github.com/electron/electron/blob/v44.4.3/README.md#platform-support)
- [Electron security guidance](https://www.electronjs.org/docs/latest/tutorial/security)

## Observed validation

The standalone official Windows x64 archive was downloaded in `scratch/electron-runtime-check`, without changing the installed application. Its SHA-256 matches the official [release checksums](https://github.com/electron/electron/releases/download/v44.4.3/SHASUMS256.txt):

```text
790a355b684d5c7cc8dc3cdd8c4cca7c4b2d054685427c7554a956879a82e70b
```

Tests ran against the latest production renderer in `scratch/beta-build-workspace` on Windows 11 x64, OS build 10.0.26200. Each hidden test process used isolated application data and was awaited until exit. No active user app or voice service was stopped. The source app can discover an existing local voice service read-only while listing voices.

| Check | Result |
| --- | --- |
| Renderer security smoke | Passed: sandbox, context isolation, web security enabled, preload IPC, loopback model request, local file fetch/audio metadata, validated browser links, popup/navigation denial |
| Entitlement smoke | Passed: free status, all three 4K export entry points refused before creating output, professional training refused before backend request |
| Beta UI smoke | Passed: Free Setup modal, unavailable paid activation, Creator resolution explanation, return to free 1080p; both screenshots visually inspected |
| Automation smoke | Passed: 58-tool catalog, editing, undo/redo, save/reopen, media import, actual export, overwrite refusal, MCP initialize/list/state |

Evidence: [runtime/archive details](../scratch/electron-runtime-check/download.json), [complete smoke report](../scratch/electron-runtime-check/smoke-report.json), [security log](../scratch/electron-runtime-check/renderer-security.smoke.cjs.log), [UI log](../scratch/electron-runtime-check/beta-ui.smoke.cjs.log), [automation log](../scratch/electron-runtime-check/automation.smoke.cjs.log).

## Boundaries

The main editor now enables the Electron sandbox and web security. Its privileged preload remains attached to the canonical app document; other navigation, child frames and popup windows are denied, with validated credential-free HTTP(S) links opened in the system browser.

The editor still loads a `file://` document. The security smoke observed that it can read a loopback response without a CORS header; Electron documents special privileges for file origins. A custom application protocol and tighter CSP/IPC sender review remain separate hardening work. These changes are not a complete security audit, and do not claim isolation from arbitrary local processes or a user modifying their own installation.

Source runtime tests do not validate final archive signing, extraction, clean-machine installation, Windows 10, low-memory hardware or the final packaged artifact. Rebuild and verify the package after source or dependency changes.

## Final entitlement and voice review

Missing, unreadable, malformed or non-object commerce configuration now falls back to free access; Creator remains unavailable. Free export and instant cloning do not depend on encrypted license storage or the paid service being reachable.

Saved voice profiles decide professional access. Renderer mode/engine fields cannot downgrade a trained profile. Request capabilities are bound to the request body, route and a short expiry. Updated gateway and Qwen synthesis routes enforce them, and the app refuses paid requests to older services before sending a training POST. Direct local tampering with profiles, secrets or binaries is outside this access-control boundary; old separately running services are not retroactively secured.

Targeted tests cover production instant-worker profile creation with extraction/ASR stubbed, then acceptance by the real HTTP authorization dependency; unsigned professional synthesis/training refusal; signed route/body/expiry validation; and per-chunk scripts with recovery manifests. This is not an end-to-end clean-machine instant clone or paid training result. Only the shipped Qwen gateway/engine combination was reviewed for low-level authorization; legacy externally installed F5/GPT-SoVITS engines were not certified by this check.

Streamed clips use the backend's actual chunk scripts. If an older backend omits that mapping, CueTwin keeps the completed audio as one clip rather than assigning guessed per-chunk text. Each placed take receives a verified `.script.json` recovery copy beside its WAV. Script metadata cannot establish that synthesized speech pronounced every word correctly; listening and spoken-content checks remain required.

After trimming or splitting a take, Audio reuses a detected script only when its saved source window still matches the current clip at the project's frame rate. Otherwise it shows Detect script and refuses implicit regeneration from the stale text. Whole takes retain their mapping, and moving a clip or changing speed while preserving the same source region does not invalidate it. No proportional word slicing or automatic timed word alignment is claimed. Transcribed and typed text retains its source label; it is not presented as verified generated speech.

The additional [Audio Script integration smoke](../scratch/electron-runtime-check/script-manifest-report.json) passed on Electron 44.4.3: real preload IPC wrote a Unicode manifest beside a scratch WAV, the renderer read it back, and matching versus subsequently trimmed/split source windows were checked. It used synthetic test data and did not generate or verify spoken content.
