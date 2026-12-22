# Automatic local voice cloning

Professional clone now routes to the Qwen adapter pipeline used by the better local voice, rather than the old F5 training command. Users add recordings once and start creation. Sampling variation and retry counts are managed automatically for newly validated voices.

## Workflow

1. Decode original recordings locally. Preserve unfiltered speech and word endings.
2. Transcribe with the installed English ASR model. Keep complete phrases, reject clipping, noise, uncertain transcripts, duplicate content and speaker outliers.
3. Reserve disjoint validation and final-test phrases before training. Prefer entire source recordings as holdouts when the upload permits it. At least ten minutes of usable training speech must remain.
4. Measure this speaker's cadence, pause lengths, pitch and ending contours. Build identity references from their training recordings.
5. Train three local adapter checkpoints. Compare each with the original reference clone on identical held-out and novel scripts and seeds.
6. Require acceptable wording, identity, pace, noise, clipping and ending measurements. High similarity cannot compensate for missing words or bad delivery. If no candidate passes, retry failed phrases once with another seed.
7. Run the selected candidate on a separate final test set that was not used for selection. Publish only after those checks pass. Otherwise retain diagnostic reports and keep the candidate unavailable.
8. Store a receipt tied to the installed voice assets and a generated preview. New synthesis also uses the speaker's own delivery checks with bounded retries.

## What the checks establish

These are engineering gates, not a certificate of perfect voice identity or natural speech. ASR can transcribe an incorrect vowel correctly; pitch summaries do not fully measure conversational prosody. The current release has not established ElevenLabs-level quality or first-run success across different speakers. Failed gates remain failures; do not relax thresholds simply to produce a passing badge.

The implementation needs broader testing on independent consenting speakers and matched listening comparisons before a release can claim that level of reliability. Current training support is English on the existing local Qwen CUDA runtime. Poor or insufficient recordings produce an actionable failure instead of an unchecked clone.

## Waveform fidelity

Local narration keeps the original microphone recording's cadence and speaker reference. Manual pitch cuts and softened delivery references are not substitutes for speaker identity. Default synthesis preserves the voice's validated sampling settings and retries rushed reads without stretching natural slow phrasing.

Checked narration is placed only after the final joined WAV passes verification. Provisional sentence chunks bypass the joined take's level matching, cleanup and ending protection, so they are not delivered for these jobs. Missing-word or incomplete-ending checks keep the original clip and report a failed take; review audio is not accepted automatically. Timeline duration includes the final fractional frame of audio.

Word-matched Qwen voices retain their bounded retries for uncertain words and repeated accent mismatches. Each cleaned, joined candidate passes through the final verifier before ranking or early completion; clean sentence chunks alone cannot stop the next requested take. The selected WAV retains its own verification result. Unchecked voices keep their existing accent tolerance. Retry counts and deadlines remain enforced.

Checked Qwen voices with native pacing generate and verify complete sentences separately. One or two word labels such as "Make Array" use the following sentence's context, or the preceding sentence when final, within the voice's word and character limits. Final three word phrases such as "Never on Tick" also retain preceding context. Three word sentences earlier in a take keep their own boundaries. Spoken words and their order stay unchanged. This retains natural delivery and sentence pauses while avoiding dropped endings from packed full sentences and garbled isolated labels. The verified sentences are joined into one final take before timeline placement.

The local worker keeps Qwen's waveform decoder in float32 while retaining the language model and reference encoder in their original inference precision. This avoids rounding the synthesized waveform to bfloat16. ICL decoding retains the complete reference codec context, then removes exactly the number of samples reported by the tokenizer's configured hop: 1,920 samples per frame at 24 kHz for the current model. The "12Hz" model name is not an exact frame rate.

The previous path decoded only nine silence frames and assumed 2,000 samples per frame. A controlled same-token comparison reproduced a 30 ms over-cut and changed audio beyond the opening. The corrected output matches the public Qwen decoding path on identical tokens, with only the possible one-sample proportional-cut rounding difference removed. These corrections address avoidable signal degradation; they do not establish perceptual parity or repair a mismatched speaker performance.

Reproduction scripts, raw comparisons and checks are in `VoiceSamples/local_quality_20260919/`. The `probe.py` script uses the saved pre-fix runtime for the old-path comparison; `validate.py` runs the current source. Neither edits the video project or applies noise removal.

## Runtime and distribution

The application uses the existing VoiceStudio runtime, models and Python environments. It adds no packages and does not download models during creation. `CUETWIN_VOICE_ROOT` can select the installed runtime directory; the current development installation defaults to `D:\Applications\VoiceStudio`. The Qwen worker resolves models relative to its own location.

`scripts/snapshot-voice-runtime.cjs` collects the Python source payload in `voice-runtime/` for release packaging. It excludes recordings, voice profiles, models, outputs and Python environments. This payload is not a replacement for a clean-machine runtime installer. The external runtime dependencies still need a distribution/install test before shipping to other users.

## Validation

- `tests/test_clone_pipeline.py`: gate, dispatch, cancellation, independent final-test ordering, bounded retry and tamper detection contracts.
- Existing native playback/voice-join tests cover complete tails, minimum pauses and pronunciation rerolls.
- `scratch/automatic-clone-smoke/`: isolated real-model training, checkpoint rendering and local acoustic/ASR evaluation. These are smoke artifacts, not a published voice.

Reference implementations and product boundaries: [Qwen single-speaker fine-tuning](https://github.com/QwenLM/Qwen3-TTS/blob/main/finetuning/README.md), [ElevenLabs cloning methods](https://elevenlabs.io/docs/eleven-api/concepts/voice-cloning). Neither source establishes quality parity for this implementation.
