"""One-off smoke test: load model, clone from a reference clip, save output."""
import time
from pathlib import Path

import soundfile as sf
from chatterbox.tts import ChatterboxTTS

ROOT = Path(__file__).resolve().parent.parent
ref = ROOT / "voices" / "IndianGameDev.wav"
out = ROOT / "output" / "smoke_test.wav"

t0 = time.time()
model = ChatterboxTTS.from_pretrained(device="cuda")
print(f"model loaded in {time.time() - t0:.1f}s")

t0 = time.time()
wav = model.generate(
    "Hey everyone, welcome back to the channel. Today we're diving into "
    "something really exciting, so let's jump straight in.",
    audio_prompt_path=str(ref),
    exaggeration=0.5,
    cfg_weight=0.5,
    temperature=0.8,
)
audio = wav.squeeze(0).cpu().numpy()
sf.write(out, audio, model.sr)
print(f"generated {len(audio) / model.sr:.1f}s of audio in {time.time() - t0:.1f}s -> {out}")
