"""Normalise input text into the character space the voice was trained on.

The training transcripts (Whisper output) use plain ASCII punctuation only —
straight apostrophes, no smart quotes. Text pasted from Word, Docs or a web
page carries U+2019 curly apostrophes instead, which aren't in the model's
vocabulary at all, so "I've" lost its apostrophe and came out mispronounced.
Numbers and abbreviations get spelled out for the same reason: the model can
only say what it has characters for.
"""

import re

# Smart punctuation -> the ASCII the model was trained on.
CHAR_MAP = {
    "‘": "'", "’": "'", "‚": "'", "‛": "'",   # single quotes
    "“": '"', "”": '"', "„": '"', "‟": '"',   # double quotes
    "′": "'", "‵": "'",                                   # primes
    "–": ", ", "—": ", ", "―": ", ",                 # en/em dash -> a beat
    "‐": "-", "‑": "-", "‒": "-", "−": "-",
    "…": ".",                                                  # ellipsis
    " ": " ", " ": " ", " ": " ", " ": " ",     # nbsp variants
    "​": "", "‌": "", "‍": "", "﻿": "",         # zero width
    "«": '"', "»": '"',
    "⁄": "/", "×": " by ", "°": " degrees",
    "€": " euros", "£": " pounds", "¥": " yen",
    "™": "", "®": "", "©": "",
}

# Respellings for the F5 engine, which is character-level over a vocabulary
# built from the speaker's own transcripts: a brand name it never saw in
# training gets sounded out, and gets it wrong. Measured by generating the name
# three times and transcribing it back, not by guessing (`qa/` has the harness):
#
#   "Midjourney"  1/3 correct  -> "Mijani", "Mijoni", "Mijerni"
#   "Midjourny"   0/3
#   "Midjurney"   1/3
#   "MidJourney"  3/3          <- the interior capital cues the syllable break
#   "Mid-journey" 3/3          (also works, but a hyphen invites a micro-pause)
#
# GPT-SoVITS does not work this way and nothing here should be extended for its
# sake: it runs English through a CMUdict-backed g2p frontend, so the fix for a
# name it says wrong is explicit phonemes in that engine's own
# `GPT_SoVITS/text/engdict-hot.rep`, not a respelling here. Tripo was fixed
# there (`TRIPO T R IY1 P OW0`); respelling could never have fixed it, because
# the frontend guesses from the whole CMUdict neighbourhood — "tripod",
# "Tripoli", "triple" — rather than letter by letter.
PRONOUNCE = {
    r"\bmid\s*-?\s*journey\b": "MidJourney",
}

# Unlike PRONOUNCE (F5-only respelling of one-token names, which cannot steer
# the SoVITS g2p), these split OOV tokens into words the CMUdict frontend
# already knows — which bypasses its neighbourhood guesser entirely, so they
# fix BOTH engines. Every replacement below was verified at the phoneme layer
# (2026-08-21): the raw form garbles (RGBA -> "breeba", keyframe ->
# "keh-frame", ngon -> "gone", viewport -> "view-purt"), the respelt form
# renders correctly.
RESPELL = {
    r"\bVRAM\b": "V RAM",
    r"\bRGBA\b": "R G B A",
    r"\bJPE?G\b": "J PEG",
    r"\bUVs\b": "UV's",
    r"\b[Nn]-?gons\b": "engons",
    r"\b[Nn]-?gon\b": "engon",
    r"\bkeyframes\b": "key frames",
    r"\bkeyframe\b": "key frame",
    r"\bviewports\b": "view ports",
    r"\bviewport\b": "view port",
    r"\bretopo\b": "ree topo",
    # The g2p reads "LODs" as the word "lods" (L AA1 D Z); developers spell
    # it out. Heard as "Antelope DS" on job b4d557ee95fe (2026-08-23).
    r"\bLODs\b": "L O D's",
    r"\bLOD\b": "L O D",
    # Three-letter file formats: the g2p already spells them as letters, but
    # as one token the vocoder blends neighbouring stops (FBX -> "FPX" on
    # job 0714adc2da98, 2026-08-23). Spaced letters are separate words.
    r"\bFBX(es)?\b": "F B X",
    r"\bOBJ\b": "O B J",
    r"\bGLB\b": "G L B",
    r"\bGLTF\b": "G L T F",
    r"\bPNG\b": "P N G",
    r"\bUSDZ\b": "U S D Z",
    r"\bUSD\b": "U S D",
}

ABBREV = {
    # The acoustic model drops the final /t/ of "can't" and says "can" — a
    # meaning inversion — on 8 of 9 renders (2026-08-23, 3 seeds x 3
    # sentences); "cannot" rendered correctly every time. Every other
    # negative contraction (don't, doesn't, isn't, didn't, won't, couldn't,
    # wouldn't, hasn't, aren't) was fine, so only this one is rewritten.
    r"\bcan't\b": "cannot",
    r"\bCan't\b": "Cannot",
    r"\be\.g\.": "for example",
    r"\bi\.e\.": "that is",
    r"\betc\.": "et cetera",
    r"\bvs\.(?=\s)": "versus",
    r"\bvs\b": "versus",
    r"\bDr\.": "Doctor",
    r"\bMr\.": "Mister",
    r"\bMrs\.": "Missus",
    r"\bMs\.": "Miss",
    r"\bProf\.": "Professor",
    r"\bSt\.": "Saint",
    r"\bFig\.": "Figure",
    r"\bApprox\.": "Approximately",
    r"\bapprox\.": "approximately",
    r"\bvia\b": "via",
}

# Units the g2p frontend garbles. "300ms" was doubly broken: digits joined to
# letters never match the number expander (no \b between "0" and "m"), so the
# phoneme frontend dropped the "300" token outright — and read "ms" from
# CMUdict as the title Ms, "miz". Measured with the g2p directly (2026-08-21).
# Digit-unit joins are split apart first (see normalize), then units spelled
# out. Lowercase-only where the capitalised form is something else (MS, Ms.).
UNITS = {
    r"\bms\b": "milliseconds",
    r"\b[Kk][Bb]\b": "kilobytes",
    r"\b[Mm][Bb]\b": "megabytes",
    r"\b[Gg][Bb]\b": "gigabytes",
    r"\b[Tt][Bb]\b": "terabytes",
    r"\bk[Hh]z\b": "kilohertz",
    r"\bM[Hh]z\b": "megahertz",
    r"\bG[Hh]z\b": "gigahertz",
    r"\b[Ff]ps\b|\bFPS\b": "frames per second",
    r"\bpx\b": "pixels",
    # Initialisms the frontend mangles as a word ('HDRI' came back "d-hor").
    # Spaced letters hit the single-letter dictionary entries instead.
    r"\bHDRI\b": "H D R I",
}

# Safe only next to a number — these are real words or other abbreviations on
# their own ("min" = minimum), but after a digit the unit reading is the only
# sensible one.
NUM_UNITS = {
    r"mm\b": "millimeters",
    r"cm\b": "centimeters",
    r"km\b": "kilometers",
    r"kg\b": "kilograms",
    r"min\b": "minutes",
    r"sec\b": "seconds",
    r"hrs?\b": "hours",
}

ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight",
        "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen",
        "sixteen", "seventeen", "eighteen", "nineteen"]
TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy",
        "eighty", "ninety"]


def _under_1000(n: int) -> str:
    if n < 20:
        return ONES[n]
    if n < 100:
        return TENS[n // 10] + ("" if n % 10 == 0 else " " + ONES[n % 10])
    rest = n % 100
    return ONES[n // 100] + " hundred" + ("" if rest == 0 else " " + _under_1000(rest))


def num_to_words(n: int) -> str:
    if n < 0:
        return "minus " + num_to_words(-n)
    if n < 1000:
        return _under_1000(n)
    for div, name in ((1_000_000_000, "billion"), (1_000_000, "million"), (1000, "thousand")):
        if n >= div:
            rest = n % div
            return (num_to_words(n // div) + f" {name}"
                    + ("" if rest == 0 else " " + num_to_words(rest)))
    return str(n)


def _year(n: int) -> str:
    # 1998 -> "nineteen ninety eight"; 2005 -> "two thousand five"
    if 1100 <= n <= 1999 or 2010 <= n <= 2099:
        hi, lo = divmod(n, 100)
        if lo == 0:
            return num_to_words(hi) + " hundred"
        return num_to_words(hi) + " " + (f"oh {ONES[lo]}" if lo < 10 else _under_1000(lo))
    return num_to_words(n)


def _expand_number(m: re.Match) -> str:
    tok = m.group(0)
    if "." in tok:
        whole, frac = tok.split(".", 1)
        out = num_to_words(int(whole or 0)) + " point"
        return out + "".join(" " + ONES[int(d)] for d in frac if d.isdigit())
    n = int(tok.replace(",", ""))
    if 1100 <= n <= 2099 and len(tok) == 4:
        return _year(n)
    return num_to_words(n)


# Product / brand tokens that must NOT be split by the digit-letter joiner
# ("Hyper3D" was becoming "Hyper three D"). Restored after number expansion.
_PROTECT_TOKENS = [
    re.compile(r"\bHyper3D\b", re.I),
    re.compile(r"\bUnreal\s*Engine\b", re.I),
    re.compile(r"\bWorld\s*Labs\b", re.I),
    re.compile(r"\bChat\s*GPT\b", re.I),
    re.compile(r"\bGPT-?4o?\b", re.I),
]

# Collapse letter-spaced / hyphen-spelled tokens fed by Auto extract, OCR,
# markdown pronunciation notes ("A W T", "A-W-T", "F-B-X") back into one
# token so Qwen3 is not handed an already letter-by-letter prompt.
_LETTER_SPACED = re.compile(
    r"(?<![A-Za-z]['’])\b([A-Z])(?:[ \t\-]+([A-Z])){1,8}\b"
)


def collapse_letter_spaced(text: str) -> str:
    """Join uppercase acronym letters without merging ordinary words or contractions."""
    def _join(m: re.Match) -> str:
        parts = re.split(r"[\s\-]+", m.group(0))
        if parts and all(len(p) == 1 and p.isalpha() for p in parts):
            return "".join(parts)
        return m.group(0)
    return _LETTER_SPACED.sub(_join, text)


def strip_tts_junk(text: str) -> str:
    """Drop markdown / UI chrome that Auto extract or script paste can inject."""
    # ATX headers: "## H14 — Auto extract" should not become "H fourteen, …"
    text = re.sub(r"(?m)^\s{0,3}#{1,6}\s+", "", text)
    # Script beat labels at line start: "H14 — …" / "H14: …"
    text = re.sub(r"(?m)^\s*H\d{1,3}\s*[\u2014\u2013\-:]+\s*", "", text)
    # Emphasis / code fences leftovers
    text = re.sub(r"[`*_~]{1,3}", "", text)
    # HTML-ish tags if any slipped in
    text = re.sub(r"</?[a-zA-Z][^>]*>", " ", text)
    return text


def normalize(text: str, engine: str = "f5") -> str:
    """Make text safe for the model: ASCII punctuation, spoken numbers.

    engine:
      - gptsovits / f5: keep RESPELL letter-spacing (FBX -> "F B X") for the
        CMUdict g2p frontend.
      - qwen3: do NOT letter-space acronyms (that forces A-W-T style reads);
        collapse already-spaced letter prompts; protect brand tokens from the
        digit splitter.
    """
    if not text:
        return text

    engine = (engine or "f5").lower().strip()
    qwen = engine in ("qwen3", "qwen")

    text = strip_tts_junk(text)
    text = collapse_letter_spaced(text)

    for src, dst in CHAR_MAP.items():
        text = text.replace(src, dst)

    # A colon or semicolon mid-sentence renders as no pause at all, and
    # cutting a chunk there re-creates the utterance-final-lengthening
    # disease that killed comma chunks (tried 2026-08-21: the short fragment
    # "The article is the anomaly:" rendered "terminally"; 5 word errors
    # shipped past every retry). Map them to a comma instead — the model
    # renders comma beats itself mid-chunk (~200ms after gap compression),
    # no new seam, no exposed chunk start. "16:9" and URLs are untouched
    # (no whitespace after the colon).
    text = re.sub(r"[:;](?=\s)", ",", text)
    text = re.sub(r"[:;]\s*$", ".", text)

    for pat, rep in PRONOUNCE.items():
        text = re.sub(pat, rep, text, flags=re.IGNORECASE)

    # Letter-spacing RESPELL is for SoVITS/F5 g2p only. On Qwen3 it is the
    # root cause of acronyms being spoken A-W-T / F-B-X letter-by-letter.
    if not qwen:
        for pat, rep in RESPELL.items():
            text = re.sub(pat, rep, text, flags=re.IGNORECASE)

    for pat, rep in ABBREV.items():
        text = re.sub(pat, rep, text)

    # Protect brand tokens across the digit-letter split + number expander.
    protected: dict[str, str] = {}
    def _protect(m: re.Match) -> str:
        # Letter-only keys — digit placeholders get eaten by num_to_words.
        key = f"ZZPROT{chr(ord('A') + len(protected))}ZZ"
        protected[key] = m.group(0)
        return key
    for cre in _PROTECT_TOKENS:
        text = cre.sub(_protect, text)

    # Split digit-letter joins in both directions ("300ms", "60fps", "MP4",
    # "H264") so the digits reach the number expander below — joined, they
    # match nothing and the g2p frontend drops the whole digits token
    # silently ("MP4" was heard as just "em pee").
    text = re.sub(r"(\d)(?=[A-Za-z])", r"\1 ", text)
    text = re.sub(r"([A-Za-z])(?=\d)", r"\1 ", text)
    for pat, rep in UNITS.items():
        text = re.sub(pat, rep, text)
    for pat, rep in NUM_UNITS.items():
        text = re.sub(r"(?<=\d )" + pat, rep, text)

    # Product numbers after a short all-caps prefix read as two pairs:
    # "RTX 4080" is "forty eighty", never "four thousand eighty" (which is
    # what the model said, 2026-08-23); "GTX 1080" is "ten eighty",
    # "RX 7900" is "seventy nine hundred".
    def _pairs(m):
        d = m.group(2)
        hi, lo = int(d[:2]), int(d[2:])
        if hi < 10:
            return m.group(0)
        tail = "hundred" if lo == 0 else num_to_words(lo)
        return f"{m.group(1)} {num_to_words(hi)} {tail}"
    text = re.sub(r"\b([A-Z]{1,3}) (\d{4})\b", _pairs, text)

    # Currency and percentages read naturally only if reordered first.
    text = re.sub(r"\$\s*([\d,]+(?:\.\d+)?)", lambda m: _expand_number(
        re.match(r"[\d,.]+", m.group(1))) + " dollars", text)
    text = re.sub(r"([\d,]+(?:\.\d+)?)\s*%", lambda m: _expand_number(
        re.match(r"[\d,.]+", m.group(1))) + " percent", text)

    text = re.sub(r"\b\d[\d,]*(?:\.\d+)?\b", _expand_number, text)

    for key, original in protected.items():
        text = text.replace(key, original)

    # Second pass only for Qwen: do not undo SoVITS intentional "F B X".
    if qwen:
        text = collapse_letter_spaced(text)

    # "300 milliseconds" is right but "one milliseconds" is not.
    text = re.sub(
        r"\bone (milliseconds|seconds|minutes|hours|pixels|kilobytes"
        r"|megabytes|gigabytes|terabytes|millimeters|centimeters"
        r"|kilometers|kilograms)\b",
        lambda m: "one " + m.group(1)[:-1], text)

    # Anything still outside the trained character set would be dropped
    # silently mid-word, so strip it deliberately instead.
    text = re.sub(r"[^A-Za-z0-9 '\"\-,.!?;:()\n]", " ", text)

    text = re.sub(r"[ \t]+", " ", text)

    # An em dash becomes ", " above, so " — " leaves a comma with a space in
    # front of it ("your models , GPT Image"). That matters for more than
    # tidiness: GPT-SoVITS is chunked one clause per comma, so a stray comma
    # is a real seam in the delivery, and the orphaned space made the model
    # read the beat as its own fragment. Collapse any space before punctuation
    # and fold runs of commas the dash mapping can produce back into one.
    text = re.sub(r"\s+([,.!?;:])", r"\1", text)
    text = re.sub(r",(\s*,)+", ",", text)

    text = re.sub(r" *\n *", "\n", text)
    return text.strip()
