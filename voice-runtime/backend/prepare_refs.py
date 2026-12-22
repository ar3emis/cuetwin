"""Extract clean voice-reference clips from long recordings.

For each source WAV: find continuous speech regions via ffmpeg silencedetect,
pick a solid stretch away from the file start, and export a ~20s mono 24kHz
loudness-normalized clip into the voices/ folder.
"""
import re
import subprocess
import sys
from pathlib import Path

VOICES_DIR = Path(__file__).resolve().parent.parent / "voices"
CLIP_SECONDS = 20.0
NOISE_DB = "-38dB"   # silence threshold
MIN_SILENCE = 0.45   # seconds of quiet that counts as a gap


def ffprobe_duration(path: Path) -> float:
    out = subprocess.run(
        ["ffprobe", "-v", "quiet", "-show_entries", "format=duration",
         "-of", "csv=p=0", str(path)],
        capture_output=True, text=True, check=True)
    return float(out.stdout.strip())


def speech_regions(path: Path, duration: float):
    """Return [(start, end), ...] of non-silent regions."""
    proc = subprocess.run(
        ["ffmpeg", "-hide_banner", "-i", str(path),
         "-af", f"silencedetect=noise={NOISE_DB}:d={MIN_SILENCE}",
         "-f", "null", "-"],
        capture_output=True, text=True)
    log = proc.stderr
    starts = [float(m) for m in re.findall(r"silence_start:\s*([\d.]+)", log)]
    ends = [float(m) for m in re.findall(r"silence_end:\s*([\d.]+)", log)]

    regions = []
    cursor = 0.0
    for s_start, s_end in zip(starts, ends):
        if s_start > cursor:
            regions.append((cursor, s_start))
        cursor = s_end
    if cursor < duration:
        regions.append((cursor, duration))
    return regions


def pick_window(regions, duration: float) -> float:
    """Pick the start of the best CLIP_SECONDS window: the window that is
    most densely filled with speech, skipping the first 5% of the file."""
    skip = min(duration * 0.05, 30.0)
    best_start, best_fill = skip, -1.0
    step = 2.0
    t = skip
    while t + CLIP_SECONDS <= duration:
        fill = sum(max(0.0, min(e, t + CLIP_SECONDS) - max(s, t))
                   for s, e in regions)
        if fill > best_fill:
            best_fill, best_start = fill, t
        t += step
    return best_start


def extract(path: Path, out_path: Path):
    duration = ffprobe_duration(path)
    regions = speech_regions(path, duration)
    start = pick_window(regions, duration)
    subprocess.run(
        ["ffmpeg", "-hide_banner", "-y", "-ss", f"{start:.2f}",
         "-t", f"{CLIP_SECONDS:.2f}", "-i", str(path),
         "-af", "loudnorm=I=-20:TP=-2:LRA=7,highpass=f=60",
         "-ac", "1", "-ar", "24000", "-sample_fmt", "s16", str(out_path)],
        capture_output=True, text=True, check=True)
    print(f"{path.name}: window {start:.1f}s -> {out_path.name}")


if __name__ == "__main__":
    VOICES_DIR.mkdir(exist_ok=True)
    sources = [Path(p) for p in sys.argv[1:]]
    for src in sources:
        name = src.stem.replace("_Voice", "").replace("_RawAudio", "")
        try:
            extract(src, VOICES_DIR / f"{name}.wav")
        except Exception as exc:  # keep going if one file is odd
            print(f"FAILED {src.name}: {exc}")
