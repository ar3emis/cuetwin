"""LoRA layers of any rank can replace each other in the resident voice model.

2026-09-29: the worker installed rank-8 layers once and loaded every trained
voice into them, so a voice trained at another rank could never load
("Adapter architecture does not match this voice model"). uninstall() puts the
original Linear layers back so the next voice installs its own size.

Needs torch (qwenvenv or backend venv):
    A:\\CueTwin\\voice-runtime\\qwenvenv\\Scripts\\python.exe -m unittest tests.test_qwen_adapter_rank
"""
import importlib.util
import unittest
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[1] / 'voice-runtime' / 'qwen_adapter.py'

try:
    import torch
    from torch import nn
except ImportError:  # pragma: no cover - skipped outside a torch venv
    torch = None


def load_adapter_module():
    spec = importlib.util.spec_from_file_location('qwen_adapter_under_test', SOURCE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Block(nn.Module if torch else object):
    def __init__(self):
        super().__init__()
        self.q_proj = nn.Linear(16, 16)
        self.gate_proj = nn.Linear(16, 24)
        self.down_proj = nn.Linear(24, 16)
        self.norm = nn.LayerNorm(16)

    def forward(self, x):
        return self.down_proj(torch.relu(self.gate_proj(self.q_proj(self.norm(x)))))


class Talker(nn.Module if torch else object):
    def __init__(self):
        super().__init__()
        self.layers = nn.ModuleList([Block(), Block()])

    def forward(self, x):
        for layer in self.layers:
            x = x + layer(x)
        return x


class FakeModel:
    def __init__(self):
        self.talker = Talker()


def random_state(qa, modules, seed):
    g = torch.Generator().manual_seed(seed)
    return {f'{name}.{key}': torch.randn(getattr(m, key).shape, generator=g) * 0.05
            for name, m in modules.items() for key in ('a', 'b')}


@unittest.skipIf(torch is None, 'needs torch')
class AdapterRankTests(unittest.TestCase):
    def setUp(self):
        torch.manual_seed(0)
        self.qa = load_adapter_module()
        self.model = FakeModel()
        self.x = torch.randn(3, 16)
        with torch.no_grad():
            self.base_out = self.model.talker(self.x)

    def test_uninstall_restores_the_original_layers(self):
        modules = self.qa.install(self.model, rank=8, alpha=16)
        self.assertEqual(len(modules), 6)
        self.qa.load_adapter(modules, random_state(self.qa, modules, 1))
        with torch.no_grad():
            self.assertFalse(torch.allclose(self.model.talker(self.x), self.base_out))
        self.qa.uninstall(self.model)
        self.assertIsInstance(self.model.talker.layers[0].q_proj, nn.Linear)
        with torch.no_grad():
            self.assertTrue(torch.allclose(self.model.talker(self.x), self.base_out))

    def test_a_rank_32_voice_loads_after_a_rank_8_voice(self):
        small = self.qa.install(self.model, rank=8, alpha=16)
        self.qa.load_adapter(small, random_state(self.qa, small, 2))
        big_shapes = {k: v for k, v in random_state(self.qa, self.qa.install(FakeModel(), rank=32, alpha=32), 3).items()}
        with self.assertRaises(Exception):
            self.qa.load_adapter(small, big_shapes)
        self.qa.uninstall(self.model)
        big = self.qa.install(self.model, rank=32, alpha=32)
        self.qa.load_adapter(big, big_shapes)
        layer = self.model.talker.layers[1].gate_proj
        self.assertEqual(layer.a.shape[0], 32)
        self.assertAlmostEqual(layer.scale, 1.0)
        # LoRA output equals base + scale * B(A x) for the loaded weights.
        x = torch.randn(2, 16)
        with torch.no_grad():
            want = layer.base(x) + (x @ layer.a.T @ layer.b.T) * layer.scale
            self.assertTrue(torch.allclose(layer(x), want, atol=1e-5))


if __name__ == '__main__':
    unittest.main()
