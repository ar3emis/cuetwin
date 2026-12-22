"""Render matched scripts/seeds for the original clone and trained checkpoints."""
import argparse
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
os.environ.setdefault('HF_HOME', str(ROOT/'models/hf'))
os.environ.setdefault('HF_HUB_OFFLINE', '1')
os.environ.setdefault('TRANSFORMERS_OFFLINE', '1')
import numpy as np
import soundfile as sf
import torch
from safetensors.torch import load_file
from qwen_tts import Qwen3TTSModel
from qwen_tts.inference.qwen3_tts_model import VoiceClonePromptItem
from qwen_adapter import install, load_adapter
from qwen3_service import join_pieces, trim_edges, split_sentences, pack_chunks
from clone_quality import fingerprint, tokens, write_json
from qwen_languages import language_name


def phrase_chunks(text, max_words):
    out = []
    for paragraph in text.splitlines():
        current = ''
        for sentence in split_sentences(paragraph):
            if current and len((current+' '+sentence).split()) <= max_words and len(current)+len(sentence)+1 <= 280:
                current += ' '+sentence
            else:
                if current:
                    out.extend(pack_chunks(current, 280))
                current = sentence
        if current:
            out.extend(pack_chunks(current, 280))
    return out


def run(args):
    work = args.work
    config = json.loads((work/'calibration.json').read_text())
    selection = json.loads((work/'selection.json').read_text()) if args.test else None
    scripts = json.loads((work/('test-prompts.json' if args.test else 'prompts.json')).read_text())
    retry = json.loads((work/'retry.json').read_text()) if args.retry else None
    checkpoints = sorted((work/'checkpoints').glob('epoch-*.safetensors'))
    training_report = json.loads((work/'checkpoints/report.json').read_text())
    candidates = [dict(id='baseline', file=None, reference=True)]
    for checkpoint in checkpoints:
        candidates += [
            dict(id=checkpoint.stem, file=checkpoint, reference=False),
            dict(id=f'{checkpoint.stem}-icl', file=checkpoint, reference=True),
        ]
    if selection:
        candidates = [c for c in candidates if c['id'] == selection['candidate']]
    if not candidates:
        raise RuntimeError('No selected candidate checkpoint exists')
    torch.set_num_threads(6)
    model = Qwen3TTSModel.from_pretrained(str(ROOT/'models/Qwen3-TTS-12Hz-1.7B-Base'), device_map='cuda:0', dtype=torch.bfloat16, attn_implementation='sdpa', local_files_only=True)
    model.model.requires_grad_(False)
    reference = config['reference']
    base_prompt = model.create_voice_clone_prompt(ref_audio=reference['audio'], ref_text=reference['text'], x_vector_only_mode=False)
    modules = None
    for candidate in candidates:
        cid = candidate['id']
        if retry is not None and cid not in retry:
            continue
        if candidate['file']:
            modules = modules or install(model.model, rank=int(training_report['rank']), alpha=int(training_report['alpha']))
            load_adapter(modules, load_file(str(candidate['file'])))
            speaker = load_file(str(work/'checkpoints/speaker.safetensors'))['speaker']
            if candidate['reference']:
                original = base_prompt[0]
                prompt = [VoiceClonePromptItem(ref_code=original.ref_code, ref_spk_embedding=speaker,
                    x_vector_only_mode=False, icl_mode=True, ref_text=original.ref_text)]
            else:
                prompt = [VoiceClonePromptItem(ref_code=None, ref_spk_embedding=speaker, x_vector_only_mode=True, icl_mode=False, ref_text=None)]
        else:
            prompt = base_prompt
        directory = work/('test-audio' if args.test else 'auditions')/cid
        directory.mkdir(parents=True, exist_ok=True)
        for i, row in enumerate(scripts):
            if retry is not None and row['id'] not in retry[cid]:
                continue
            seed = 41000+i+(1000 if args.retry else 0)+(2000 if args.test else 0)
            pieces = []
            chunks = phrase_chunks(row['text'], config['max_utterance_words'])
            for j, chunk in enumerate(chunks):
                torch.manual_seed(seed+j)
                audio, sr = model.generate_voice_clone(text=chunk, language=language_name(row.get('language', config['primary_language'])), voice_clone_prompt=prompt,
                    non_streaming_mode=True, temperature=.5, top_k=30, top_p=.9, repetition_penalty=1.05,
                    max_new_tokens=128+len(tokens(chunk))*24)
                pieces.append(trim_edges(np.asarray(audio[0], dtype=np.float32), sr, floor_db=-60, keep_ms=240))
            out = join_pieces(pieces, sr, config['pause_ms'])
            if not np.isfinite(out).all():
                raise RuntimeError('Candidate produced invalid audio')
            path = directory/f"{row['id']}.wav"
            sf.write(path, out, sr, subtype='PCM_16')
            write_json(path.with_suffix('.json'), dict(text=row['text'], language=row.get('language', config['primary_language']), chunks=chunks, seed=seed,
                checkpoint_sha256=fingerprint(candidate['file']) if candidate['file'] else None, sha256=fingerprint(path)))
            print(json.dumps(dict(stage='audition', detail=f"{cid}: {i+1}/{len(scripts)} test phrases")), flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--work', type=Path, required=True)
    parser.add_argument('--retry', action='store_true')
    parser.add_argument('--test', action='store_true')
    run(parser.parse_args())
