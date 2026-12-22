"""Line server exposing GPT-SoVITS's own English g2p to the backend.

Run with the SoVITS runtime interpreter, cwd = the GPT-SoVITS directory:

    runtime\\python.exe backend\\g2p_server.py

Reads one line of text per request on stdin and writes one JSON line:
    [["word", ["SH","ER1","T"]], ...]    (punctuation tokens omitted)

The phones are exactly what the synthesizer is told to say for that text,
hot dictionary included, so a pronunciation judge comparing audio against
them measures the acoustic model and nothing else.
"""
import json
import os
import sys

os.environ.setdefault("PYTHONUTF8", "1")
sys.path.insert(0, ".")
sys.path.insert(0, "GPT_SoVITS")

from GPT_SoVITS.text import english  # noqa: E402
from GPT_SoVITS.text.english import _g2p, text_normalize, word_tokenize  # noqa: E402


def words_phones(text: str):
    text = text_normalize(text)
    phones = _g2p(text)
    out, cur, tokens = [], [], []
    tokens = word_tokenize(text)
    groups = []
    for p in phones:
        if p == " ":
            groups.append(cur)
            cur = []
        else:
            cur.append(p)
    groups.append(cur)
    for tok, ph in zip(tokens, groups):
        ph = [p for p in ph if p not in ("<pad>", "</s>", "<s>", "UW")]
        if any(c.isalpha() for c in tok) and ph and all(p.isascii() and p[0].isalpha() for p in ph):
            out.append([tok, ph])
    return out


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stdin.reconfigure(encoding="utf-8")
    print(json.dumps({"ready": True}), flush=True)
    for line in sys.stdin:
        line = line.rstrip("\n")
        if not line:
            print("[]", flush=True)
            continue
        try:
            print(json.dumps(words_phones(line)), flush=True)
        except Exception as exc:  # never wedge the caller
            print(json.dumps({"error": str(exc)}), flush=True)


if __name__ == "__main__":
    main()
