"""Speaker adaptation with explicit next-code labels and held-out validation.

Uses Qwen's language-specific non-streaming prefill layout. Both talker and residual
codebook losses are computed explicitly; no second causal-label shift.
Only small LoRA matrices are optimized. Base checkpoint is never overwritten.
"""
import argparse
import json
import math
import os
import random
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
os.environ.setdefault("HF_HOME", str(ROOT / "models/hf"))

import numpy as np
import torch
from torch.nn import functional as F
from safetensors.torch import save_file, load_file
from qwen_tts import Qwen3TTSModel
from qwen_adapter import install, adapter_state, load_adapter
from qwen_languages import language_key


def read_split(name):
    return [json.loads(s) for s in (HERE / f"{name}_codes.jsonl").read_text().splitlines()]


def build_input(qwen, row, speaker):
    model, talker = qwen.model, qwen.model.talker
    c, tc = model.config, model.config.talker_config
    device = next(talker.parameters()).device
    ids = qwen.processor(text=f"<|im_start|>assistant\n{row['text']}<|im_end|>\n<|im_start|>assistant\n",
                         return_tensors="pt")["input_ids"].to(device)
    def codec(ids):
        return talker.get_input_embeddings()(torch.tensor([ids], device=device))
    def text(ids):
        return talker.text_projection(talker.get_text_embeddings()(ids))
    bos, eos, pad = text(torch.tensor([[c.tts_bos_token_id, c.tts_eos_token_id, c.tts_pad_token_id]],
                                      device=device)).chunk(3, dim=1)
    tags = codec([tc.codec_think_id, tc.codec_think_bos_id,
                  tc.codec_language_id[language_key(row.get('language', 'en'))], tc.codec_think_eos_id])
    prefix_codec = torch.cat([tags, speaker.view(1, 1, -1).to(tags), codec([tc.codec_pad_id])], dim=1)
    prefix_text = torch.cat([pad.expand(-1, prefix_codec.shape[1]-1, -1), bos], dim=1)
    words = torch.cat([text(ids[:, 3:-5]), eos], dim=1)
    prefix = torch.cat([text(ids[:, :3]), prefix_text + prefix_codec,
                        words + codec([tc.codec_pad_id]*words.shape[1]),
                        pad + codec([tc.codec_bos_id])], dim=1)
    codes = torch.tensor(row["audio_codes"], device=device, dtype=torch.long)
    audio = talker.get_input_embeddings()(codes[:, 0]).unsqueeze(0)
    for i in range(1, codes.shape[1]):
        audio = audio + talker.code_predictor.get_input_embeddings()[i-1](codes[:, i]).unsqueeze(0)
    full = torch.cat([prefix, audio + pad], dim=1)
    return full, prefix.shape[1], codes


def loss_for(qwen, row, speaker, frames=32):
    talker = qwen.model.talker
    # Frozen embeddings need no autograd graph. LoRA layers start the graph.
    with torch.no_grad():
        x, prefix, codes = build_input(qwen, row, speaker)
    out = talker.model(inputs_embeds=x, attention_mask=torch.ones(x.shape[:2], device=x.device),
                       use_cache=False, return_dict=True)
    h = out.last_hidden_state[:, prefix-1:, :]
    labels = torch.cat([codes[:, 0], codes.new_tensor([talker.config.codec_eos_token_id])])
    logits = talker.codec_head(h)[0].float()
    assert logits.shape[0] == labels.numel(), "next-code alignment mismatch"
    main_loss = F.cross_entropy(logits, labels)
    # Bound the residual predictor activation memory independently of duration.
    chosen = torch.linspace(0, len(codes)-1, min(frames, len(codes)), device=x.device).long()
    target = codes[chosen]
    hidden = h[0, chosen]
    emb = [hidden.unsqueeze(1), talker.get_input_embeddings()(target[:, :1])]
    emb += [talker.code_predictor.get_input_embeddings()[i-1](target[:, i:i+1]) for i in range(1, 15)]
    sub = talker.code_predictor.forward_finetune(inputs_embeds=torch.cat(emb, dim=1),
                                                use_cache=False, labels=None)
    sub_loss = F.cross_entropy(sub.logits.float().reshape(-1, sub.logits.shape[-1]), target[:, 1:].reshape(-1))
    return main_loss + .3*sub_loss, main_loss.detach(), sub_loss.detach()


def validate(qwen, rows, speaker):
    qwen.model.eval()
    values = []
    with torch.no_grad():
        for row in rows:
            loss, _, _ = loss_for(qwen, row, speaker)
            values.append(float(loss))
    qwen.model.train()
    return float(np.mean(values))


def run(args):
    global HERE
    HERE = Path(args.work).resolve()
    random.seed(9405)
    np.random.seed(9405)
    torch.manual_seed(9405)
    torch.set_num_threads(6)
    qwen = Qwen3TTSModel.from_pretrained(str(ROOT / "models/Qwen3-TTS-12Hz-1.7B-Base"),
        device_map="cuda:0", dtype=torch.bfloat16, attn_implementation="sdpa", local_files_only=True)
    train = read_split("train")
    valid = read_split("validation")
    if args.smoke:
        train, valid = train[:8], valid[:2]
    refs = []
    for source in sorted({r["source"] for r in train}):
        refs += sorted([r for r in train if r["source"] == source], key=lambda r: abs(r["duration"]-6))[:3]
    refs = sorted(refs, key=lambda r: abs(r["duration"]-6))[:12]
    with torch.no_grad():
        prompts = qwen.create_voice_clone_prompt(ref_audio=[r["audio"] for r in refs],
                                                 x_vector_only_mode=True)
        speaker = torch.stack([p.ref_spk_embedding for p in prompts]).mean(0).detach()
    qwen.model.requires_grad_(False)
    modules = install(qwen.model, rank=args.rank, alpha=args.alpha)
    params = [p for module in modules.values() for p in (module.a, module.b)]
    qwen.model.talker.model.gradient_checkpointing_enable(gradient_checkpointing_kwargs={"use_reentrant": False})
    qwen.model.talker.code_predictor.model.gradient_checkpointing_enable(gradient_checkpointing_kwargs={"use_reentrant": False})
    qwen.model.train()
    optimizer = torch.optim.AdamW(params, lr=args.lr, weight_decay=.01)
    start = time.time()
    base_loss = validate(qwen, valid, speaker)
    report = {"base_validation_loss": base_loss, "train_clips": len(train), "validation_clips": len(valid),
              "trainable_parameters": sum(p.numel() for p in params), "rank": args.rank, "alpha": args.alpha,
              "speaker_refs": [r["audio"] for r in refs], "epochs": []}
    print(json.dumps({"baseline": base_loss, "trainable": report["trainable_parameters"],
                      "gpu_gb": torch.cuda.memory_allocated()/1e9}), flush=True)
    output = HERE / ("smoke" if args.smoke else "checkpoints")
    output.mkdir(exist_ok=True)
    save_file({"speaker": speaker.detach().cpu().contiguous()}, str(output / "speaker.safetensors"))
    best = base_loss
    step = 0
    total_steps = math.ceil(len(train)/args.accumulate)*args.epochs
    for epoch in range(1, args.epochs+1):
        random.shuffle(train)
        losses = []
        optimizer.zero_grad(set_to_none=True)
        for i, row in enumerate(train):
            loss, main_loss, sub_loss = loss_for(qwen, row, speaker)
            if not torch.isfinite(loss):
                raise RuntimeError(f"Non-finite training loss at {row['audio']}")
            group_size = min(args.accumulate, len(train)-(i//args.accumulate)*args.accumulate)
            (loss/group_size).backward()
            losses.append(float(loss.detach()))
            if (i+1) % args.accumulate == 0 or i+1 == len(train):
                torch.nn.utils.clip_grad_norm_(params, 1)
                warmup = max(1, min(25, total_steps//10))
                factor = min(1., (step+1)/warmup) * (.3+.7*.5*(1+math.cos(math.pi*step/max(1,total_steps))))
                for group in optimizer.param_groups:
                    group["lr"] = args.lr*factor
                optimizer.step()
                optimizer.zero_grad(set_to_none=True)
                step += 1
            if i % 20 == 0:
                status = {"epoch": epoch, "clip": i+1, "clips": len(train), "loss": round(float(loss.detach()),4),
                          "main": round(float(main_loss),4), "residual": round(float(sub_loss),4),
                          "elapsed": round(time.time()-start), "gpu_gb": round(torch.cuda.max_memory_allocated()/1e9,2)}
                print(json.dumps(status), flush=True)
                (output / "progress.json").write_text(json.dumps(status, indent=2))
        val = validate(qwen, valid, speaker)
        state = adapter_state(modules)
        tmp = output / f"epoch-{epoch}.tmp.safetensors"
        save_file(state, str(tmp))
        checkpoint = output / f"epoch-{epoch}.safetensors"
        os.replace(tmp, checkpoint)
        result = {"epoch": epoch, "train_loss": float(np.mean(losses)), "validation_loss": val,
                  "file": str(checkpoint), "elapsed": time.time()-start}
        report["epochs"].append(result)
        if val < best:
            best = val
            report["best"] = result
        (output / "report.json").write_text(json.dumps(report, indent=2))
        print(json.dumps(result), flush=True)
    print("TRAINING_COMPLETE", flush=True)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--work", required=True)
    ap.add_argument("--smoke", action="store_true")
    ap.add_argument("--epochs", type=int, default=3)
    ap.add_argument("--lr", type=float, default=5e-5)
    ap.add_argument("--accumulate", type=int, default=4)
    ap.add_argument("--rank", type=int, default=8)
    ap.add_argument("--alpha", type=int, default=16)
    run(ap.parse_args())
