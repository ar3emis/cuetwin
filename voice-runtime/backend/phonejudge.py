"""Phoneme-level pronunciation judge for generated takes.

Word-level ASR (the verifier in server.py) cannot see two defects the
listener hears instantly: a garbled word that whisper's language model
repairs back into the right spelling ("perfect result" shipped as
poʊfʊ ʤʊðəd on job b4d557ee95fe, transcribed word-perfect), and a word
read in the base model's prior accent because the voice's training data
never contained it ("thousand" as ðoʊzɛn). This module gives the engine an
ear at the level the defect lives at: a wav2vec2 phone recognizer fine-tuned
on TIMIT (vitouphy/wav2vec2-xls-r-300m-timit-phoneme, 39-phone IPA set)
transcribes what was actually SAID, and that is aligned against the CMUdict
phones the synthesizer was TOLD to say (GPT-SoVITS's own g2p, via
g2p_server.py, hot dictionary included).

Two kinds of bad word are reported:
  garble  - most of the word's phones are wrong or missing (PER >= GARBLE_PER)
  accent  - the stressed vowel came out as a vowel the SPEAKER HIMSELF never
            produces for it. This is the part that makes the judge fair: the
            recognizer hears this speaker's own stressed ER as ɑ/oʊ/ʊ far more
            often than as ɝ ("first" -> fɑs, "work" -> woʊk in his real
            recordings), so "shirt" -> ʃɑt is his voice, not a defect. The
            per-voice confusion prior (voices/<id>/phone_prior.json, built by
            qa/calibrate_phone_prior.py over the training clips) lists what
            each stressed vowel is heard as in real speech; only substitutions
            that essentially never occur there count against a take.

CPU only (the synthesizer owns the GPU — see ASR_MODEL in server.py for the
CTranslate2 hang that rule comes from); ~1.5s per 10s chunk on this machine.
"""
from __future__ import annotations

import json
import re
import threading
from pathlib import Path

import numpy as np

MODEL_ID = "vitouphy/wav2vec2-xls-r-300m-timit-phoneme"

# CMUdict (stress stripped) -> the recognizer's TIMIT-39 IPA vocabulary.
# TIMIT folds AO into AA, ZH into SH, AH/AX into schwa; ER is the stressed
# rhotic vowel. Anything not listed maps to itself (b d f g k l m n p s t v w z).
ARPA_TO_TIMIT = {
    "AA": "ɑ", "AO": "ɑ", "AE": "æ", "AH": "ə", "AW": "aʊ", "AY": "aɪ",
    "CH": "ʧ", "DH": "ð", "EH": "ɛ", "ER": "ɝ", "EY": "eɪ", "G": "g",
    "HH": "h", "IH": "ɪ", "IY": "i", "JH": "ʤ", "NG": "ŋ", "OW": "oʊ",
    "OY": "ɔɪ", "R": "ɹ", "SH": "ʃ", "ZH": "ʃ", "TH": "θ", "UH": "ʊ",
    "UW": "u", "Y": "j",
}
VOWELS = set("ɑ æ ə aʊ aɪ ɛ ɝ eɪ ɪ i oʊ ɔɪ ʊ u".split())

# Substitutions the recognizer makes on perfectly good speech (allophones and
# TIMIT's own folding), charged at a fraction so they cannot flag a word.
FREE_SUBS = {
    ("t", "ɾ"), ("d", "ɾ"), ("ɾ", "t"), ("ɾ", "d"),   # flapped t/d
    ("ə", "ɪ"), ("ɪ", "ə"), ("ə", "ʊ"), ("ʊ", "ə"),    # reduced vowels
    ("ɑ", "ə"), ("ə", "ɑ"), ("ɛ", "ə"), ("ə", "ɛ"),
    ("æ", "ɛ"), ("ɛ", "æ"), ("i", "ɪ"), ("ɪ", "i"),
    ("u", "ʊ"), ("ʊ", "u"),
    ("z", "s"), ("s", "z"),                            # final devoicing
    ("ð", "d"), ("d", "ð"), ("θ", "t"), ("t", "θ"),    # dental stops
    ("ʧ", "ʃ"), ("ʤ", "ʃ"), ("ŋ", "n"), ("n", "ŋ"),
}
FREE_COST = 0.15

# Function words: reduced in fluent speech ("going to" -> gʊn dɪ in the
# speaker's own clips) and merged into neighbours by the recognizer. Never
# judged. Everything else with >= MIN_PHONES phones is a content word.
STOP = set("""a an the and or but of to in on at for with from by as is are was
were be been being am i you he she it we they me him her us them my your his
its our their this that these those there here what which who whom whose
when where why how not no yes so if then than too very can could will would
shall should may might must do does did done have has had having just also
into onto up down out off over under again once about going gonna wanna
got get let let's""".split())
MIN_PHONES = 3
GARBLE_PER = 0.7
GARBLE_PER_LONG = 0.45     # words of 8+ phones
# A vowel substitution counts as accent drift only when the speaker produces
# it in under this share of that vowel's real occurrences; above it, the
# substitution is the speaker's own and costs the same as an allophone.
# "Essentially never" = under 1% of his real occurrences: at 3% the judge
# still flagged 18% of his own clips (project -> pɹoʊʤɛkt, geometry ->
# ʤʊmɪtɹi are things he says), at 6% it flagged 58%. Measured with
# qa/calibrate_phone_prior.py, which prints the floor for any voice.
ACCENT_MIN_PRIOR = 0.01

# Fallback prior when a voice has no phone_prior.json: the substitutions
# measured on this project's first trained voice over 200 real clips
# (2026-08-23). Non-rhotic stressed ER, short monophthongal EY, raised EH —
# a common Indian-English profile, and a reasonable default for any voice
# until qa/calibrate_phone_prior.py has measured it.
DEFAULT_PRIOR = {
    "ɛ": {"ɛ": 0.44, "ɪ": 0.35, "eɪ": 0.04},
    "ɪ": {"ɪ": 0.73, "i": 0.20},
    "ɑ": {"ɑ": 0.73, "ə": 0.14, "ʊ": 0.03},
    "æ": {"æ": 0.39, "ɛ": 0.24, "ɪ": 0.07, "ə": 0.06, "aɪ": 0.04, "ɑ": 0.03},
    "eɪ": {"ɪ": 0.44, "eɪ": 0.34, "i": 0.03},
    "i": {"i": 0.57, "ɪ": 0.30},
    "aɪ": {"aɪ": 0.77, "eɪ": 0.06},
    "ə": {"ə": 0.77, "ɛ": 0.11, "ɑ": 0.04, "ɪ": 0.03},
    "oʊ": {"oʊ": 0.72, "ɑ": 0.06, "ʊ": 0.04},
    "u": {"u": 0.91, "ʊ": 0.03},
    "ɝ": {"ɑ": 0.34, "ɝ": 0.15, "oʊ": 0.15, "ʊ": 0.12, "ə": 0.05},
    "ʊ": {"ʊ": 0.78, "u": 0.17},
    "aʊ": {"aʊ": 0.65, "oʊ": 0.09},
    "ɔɪ": {"ɔɪ": 0.67, "aɪ": 0.13},
}

_lock = threading.Lock()
_model = None
_priors: dict[str, dict] = {}


def arpa_to_timit(phones: list[str]) -> list[str]:
    out = []
    for p in phones:
        p = re.sub(r"\d", "", p.upper())
        if not p or p == "UNK":
            continue
        out.append(ARPA_TO_TIMIT.get(p, p.lower()))
    return out


def _load():
    global _model
    with _lock:
        if _model is None:
            import torch
            from transformers import Wav2Vec2ForCTC, Wav2Vec2Processor
            proc = Wav2Vec2Processor.from_pretrained(MODEL_ID)
            model = Wav2Vec2ForCTC.from_pretrained(MODEL_ID)
            model.to("cpu")
            model.eval()
            _model = (proc, model)
    return _model


def load_prior(voice_dir: Path | None) -> dict:
    """Per-voice stressed-vowel confusion prior, else DEFAULT_PRIOR."""
    key = str(voice_dir) if voice_dir else ""
    if key in _priors:
        return _priors[key]
    prior = DEFAULT_PRIOR
    if voice_dir is not None:
        p = Path(voice_dir) / "phone_prior.json"
        if p.exists():
            try:
                prior = json.loads(p.read_text(encoding="utf-8"))
            except Exception as exc:
                print(f"[judge] {p} unreadable, default prior: {exc}", flush=True)
    _priors[key] = prior
    return prior


def recognize(x: np.ndarray, sr: int) -> list[tuple[str, float, float]]:
    """Greedy CTC phone sequence with (phone, start_s, end_s)."""
    import torch
    import torchaudio
    proc, model = _load()
    if x.ndim > 1:
        x = x.mean(axis=1)
    t = torch.from_numpy(np.ascontiguousarray(x)).float()
    if sr != 16000:
        t = torchaudio.functional.resample(t, sr, 16000)
    t = t / (t.abs().max() + 1e-6) * 0.5
    inputs = proc(t.numpy(), sampling_rate=16000, return_tensors="pt")
    with _lock, torch.no_grad():
        logits = model(inputs.input_values).logits[0]
    ids = logits.argmax(-1).tolist()
    vocab = {v: k for k, v in proc.tokenizer.get_vocab().items()}
    pad = proc.tokenizer.pad_token_id
    frame = 0.02
    out = []
    prev = None
    start = 0
    for i, tok in enumerate(ids + [pad]):
        if tok != prev:
            if prev is not None and prev != pad:
                sym = vocab.get(prev, "")
                if sym not in ("", " ", "|", "[UNK]", "[PAD]"):
                    out.append((sym, start * frame, i * frame))
            start = i
            prev = tok
    return out


def make_cost(prior: dict | None):
    prior = prior or {}

    def cost(e: str, g: str) -> float:
        if e == g:
            return 0.0
        if (e, g) in FREE_SUBS:
            return FREE_COST
        if e in VOWELS and g in VOWELS and prior.get(e, {}).get(g, 0.0) >= ACCENT_MIN_PRIOR:
            return FREE_COST
        return 1.0
    return cost


def align(exp: list[str], got: list[str], prior: dict | None = None) -> list[tuple[str, int, int]]:
    """Levenshtein alignment. Returns ops as (kind, i, j): kind in
    match/sub/free/del/ins; i indexes exp, j indexes got (or -1)."""
    _cost = make_cost(prior)
    n, m = len(exp), len(got)
    D = np.zeros((n + 1, m + 1), dtype=np.float32)
    D[:, 0] = np.arange(n + 1)
    D[0, :] = np.arange(m + 1)
    for i in range(1, n + 1):
        for j in range(1, m + 1):
            c = _cost(exp[i - 1], got[j - 1])
            D[i, j] = min(D[i - 1, j - 1] + c, D[i - 1, j] + 1.0, D[i, j - 1] + 1.0)
    ops = []
    i, j = n, m
    while i > 0 or j > 0:
        if i > 0 and j > 0:
            c = _cost(exp[i - 1], got[j - 1])
            if abs(D[i, j] - (D[i - 1, j - 1] + c)) < 1e-6:
                ops.append(("match" if c == 0 else ("free" if c < 1 else "sub"), i - 1, j - 1))
                i, j = i - 1, j - 1
                continue
        if i > 0 and abs(D[i, j] - (D[i - 1, j] + 1.0)) < 1e-6:
            ops.append(("del", i - 1, -1))
            i -= 1
        else:
            ops.append(("ins", -1, j - 1))
            j -= 1
    ops.reverse()
    return ops


def judge(x: np.ndarray, sr: int, words: list[tuple[str, list[str]]],
          prior: dict | None = None) -> list[dict]:
    """Score each (word, arpabet_phones) against the audio.

    One dict per word: word, expected/heard (IPA), per (phone error rate),
    garble (bool), accent (str: "ɝ->ɑ" when the stressed vowel came out as
    something the speaker never says, else ""), start/end/dur_ms from the
    recognizer's frames. Insertions are charged to the word whose phones
    they sit between.
    """
    prior = prior or DEFAULT_PRIOR
    exp, owner, stressed = [], [], []
    for wi, (_, ph) in enumerate(words):
        raw = [p for p in ph if re.sub(r"\d", "", p.upper()) not in ("", "UNK")]
        for p, tp in zip(raw, arpa_to_timit(raw)):
            exp.append(tp)
            owner.append(wi)
            stressed.append("1" in p)
    heard = recognize(x, sr)
    got = [h[0] for h in heard]
    ops = align(exp, got, prior)

    res = [{"word": w, "expected": "".join(arpa_to_timit(ph)), "heard": "",
            "errors": 0.0, "n": max(1, len(arpa_to_timit(ph))),
            "start": None, "end": None, "accent": "", "garble": False}
           for w, ph in words]
    last_owner = 0
    for kind, i, j in ops:
        wi = owner[i] if i >= 0 else last_owner
        last_owner = wi
        r = res[wi]
        if j >= 0:
            r["heard"] += got[j]
            s, e = heard[j][1], heard[j][2]
            r["start"] = s if r["start"] is None else min(r["start"], s)
            r["end"] = e if r["end"] is None else max(r["end"], e)
        if kind in ("sub", "del", "ins"):
            r["errors"] += 1.0
        elif kind == "free":
            r["errors"] += FREE_COST
        if (i >= 0 and stressed[i] and exp[i] in VOWELS and kind == "sub"
                and got[j] in VOWELS):
            e_v, g_v = exp[i], got[j]
            if prior.get(e_v, {}).get(g_v, 0.0) < ACCENT_MIN_PRIOR:
                r["accent"] = f"{e_v}->{g_v}"
    for r in res:
        r["per"] = round(r["errors"] / r["n"], 2)
        if r["start"] is not None:
            r["dur_ms"] = int((r["end"] - r["start"]) * 1000)
        content = r["word"].lower().strip("'") not in STOP and r["n"] >= MIN_PHONES
        # Heard as something else, not merely lost to a neighbour: an outright
        # deletion is the word-level verifier's business (whisper sees a
        # missing word), and the recognizer folds short words into their
        # neighbours often enough on real speech that "" must not count.
        # Long words garble by halves: "retopology" -> ɪdɪblɪʤu scored 0.55
        # and shipped (job b4d557ee95fe chunk 8), so an 8+ phone word is
        # garbled at a lower rate than a short one.
        is_name = (r["word"][:1].isupper()
                   and r["word"].lower().strip("'") not in STOP)
        per_max = GARBLE_PER_LONG if (r["n"] >= 8 or is_name) else GARBLE_PER
        # 8+ phone deletions (empty/tiny CTC) still garbled: Whisper can
        # repair the spelling so the word-level verifier never retries.
        heard_ok = len(r["heard"]) >= 2 or r["n"] >= 8
        truncated = content and len(r["heard"]) < 2
        rushed = (content and r.get("dur_ms") is not None
                  and r["dur_ms"] < 28 * r["n"])
        r["garble"] = bool(content and (
            (r["per"] >= per_max and heard_ok) or truncated or rushed))
        if not content:
            r["accent"] = ""
    # Overlapping timestamps: two words occupying the same time. CTC still
    # emits a sequential phone string (PER can look fine) while the listener
    # hears stacking. 40ms of overlap is past alignment jitter.
    for i in range(len(res) - 1):
        a, b = res[i], res[i + 1]
        if a["end"] is None or b["start"] is None:
            continue
        if a["end"] > b["start"] + 0.04:
            if a["word"].lower().strip("'") not in STOP:
                a["garble"] = True
            if b["word"].lower().strip("'") not in STOP:
                b["garble"] = True
    return res


def bad_words(results: list[dict]) -> list[dict]:
    return [r for r in results if r["garble"] or r["accent"]]


def describe(results: list[dict]) -> str:
    return " ".join(
        f"**{r['word']}**[{r['expected']}->{r['heard']}{' ' + r['accent'] if r['accent'] else ''}]"
        if (r["garble"] or r["accent"]) else r["word"] for r in results)
