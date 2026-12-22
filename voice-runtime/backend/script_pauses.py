"""Explicit pauses written into a script as ``[P 0.5]`` (seconds).

The editor inserts these tokens; the voice model must never read them. The
text is cut at each token, every piece is chunked on its own, and the seam
where a token stood gets exactly that much silence instead of a sampled
sentence gap.
"""
import re

PAUSE_TOKEN_RE = re.compile(r"\[\s*[Pp]\s+(\d+(?:\.\d+)?)\s*\]")
MAX_PAUSE_MS = 10_000


def split_pause_segments(text: str) -> list[tuple[str, int]]:
    """``[(piece, pause_ms_after), ...]`` in order. Adjacent tokens add up.

    A script with no tokens comes back as one piece with no pause, so callers
    can take the same path for every script.
    """
    out: list[tuple[str, int]] = []
    pos = 0
    for m in PAUSE_TOKEN_RE.finditer(text or ""):
        piece = text[pos:m.start()]
        ms = int(round(min(float(m.group(1)) * 1000, MAX_PAUSE_MS)))
        if piece.strip() or not out:
            out.append((piece, ms))
        else:
            prev, prev_ms = out[-1]
            out[-1] = (prev, min(prev_ms + ms, MAX_PAUSE_MS))
        pos = m.end()
    out.append((text[pos:] if text else "", 0))
    return out


def strip_pause_tokens(text: str) -> str:
    """The words alone, for anything that reads or compares the script."""
    words = re.sub(r"[ \t]{2,}", " ", PAUSE_TOKEN_RE.sub(" ", text or ""))
    return re.sub(r"[ \t]+([,.!?;:])", r"\1", words).strip()


def chunk_with_pauses(text: str, split) -> tuple[list[str], list[str], dict[int, int]]:
    """Chunk each piece with ``split(piece) -> (chunks, breaks)`` and join them.

    Returns ``(chunks, breaks, forced)``: ``forced[i]`` is the exact pause in
    ms for the seam after chunk ``i``. A pause before the first word or after
    the last has no seam to land on and is dropped.
    """
    chunks: list[str] = []
    breaks: list[str] = []
    forced: dict[int, int] = {}
    for piece, pause_ms in split_pause_segments(text):
        if piece.strip():
            c, b = split(piece)
            chunks.extend(c)
            breaks.extend(b)
        if pause_ms > 0 and chunks:
            seam = len(chunks) - 1
            forced[seam] = min(forced.get(seam, 0) + pause_ms, MAX_PAUSE_MS)
    # Only seams between chunks can hold a pause; the take's tail is not one.
    forced = {i: ms for i, ms in forced.items() if i < len(chunks) - 1}
    for i in forced:
        breaks[i] = "pause"
    return chunks, breaks, forced


def apply_forced_gaps(gaps: list, forced: dict, n_seams: int, default_ms: int) -> list:
    """The seam gaps with every explicit pause written over its sampled value."""
    out = list(gaps[:n_seams]) + [int(default_ms)] * max(0, n_seams - len(gaps))
    for i, ms in (forced or {}).items():
        i = int(i)
        if 0 <= i < n_seams:
            out[i] = int(ms)
    return out
