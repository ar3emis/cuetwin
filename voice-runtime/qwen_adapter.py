"""Small local PyTorch LoRA adapter; original Qwen weights stay frozen."""
import math
import torch
from torch import nn
from torch.nn import functional as F


class VoiceLoRA(nn.Module):
    def __init__(self, base, rank=8, alpha=16):
        super().__init__()
        self.base = base
        self.scale = alpha / rank
        self.enabled = True
        # Keep the base module first in parameter traversal: Transformers uses
        # the first parameter's dtype to cast generation inputs. Adapter master
        # weights stay float32 without making a bfloat16 model report float32.
        self.factors = nn.ParameterDict({
            "a": nn.Parameter(torch.empty(rank, base.in_features, device=base.weight.device, dtype=torch.float32)),
            "b": nn.Parameter(torch.zeros(base.out_features, rank, device=base.weight.device, dtype=torch.float32)),
        })
        nn.init.kaiming_uniform_(self.a, a=math.sqrt(5))
        self.base.requires_grad_(False)

    @property
    def a(self):
        return self.factors["a"]

    @property
    def b(self):
        return self.factors["b"]

    def forward(self, x):
        out = self.base(x)
        if self.enabled:
            out = out + (F.linear(F.linear(x.float(), self.a), self.b) * self.scale).to(out.dtype)
        return out


def install(model, rank=8, alpha=16):
    targets = {"q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"}
    modules = {}
    for name, module in list(model.talker.named_modules()):
        if isinstance(module, nn.Linear) and name.rsplit(".", 1)[-1] in targets:
            parent, leaf = name.rsplit(".", 1)
            adapter = VoiceLoRA(module, rank, alpha)
            setattr(model.talker.get_submodule(parent), leaf, adapter)
            modules[name] = adapter
    return modules


def uninstall(model):
    """Put the original Linear layers back, e.g. before installing another rank."""
    for name, module in list(model.talker.named_modules()):
        if isinstance(module, VoiceLoRA):
            parent, leaf = name.rsplit(".", 1)
            setattr(model.talker.get_submodule(parent), leaf, module.base)


def adapter_state(modules):
    return {f"{name}.{key}": getattr(module, key).detach().cpu().contiguous()
            for name, module in modules.items() for key in ("a", "b")}


def load_adapter(modules, state):
    expected = {f"{name}.{key}" for name in modules for key in ("a", "b")}
    if set(state) != expected:
        raise ValueError("Adapter architecture does not match this voice model")
    with torch.no_grad():
        for name, module in modules.items():
            for key in ("a", "b"):
                getattr(module, key).copy_(state[f"{name}.{key}"])
