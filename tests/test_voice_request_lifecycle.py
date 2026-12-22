"""A dropped HTTP request must not poison the serialized speech worker."""
import ast
import asyncio
import sys
import threading
import time
import types
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'voice-runtime/backend'))
import qwen_delivery
from qwen_delivery import GpuContended, check_render_request, generation_deadline, render_request


class HTTPException(Exception):
    def __init__(self, status_code, detail):
        self.status_code, self.detail = status_code, detail


class Request:
    def __init__(self, deadline=None, disconnected=False):
        self.headers = {} if deadline is None else {'X-CueTwin-Deadline': str(deadline)}
        self.disconnected = disconnected

    async def is_disconnected(self):
        return self.disconnected


async def run_in_threadpool(fn):
    return await asyncio.to_thread(fn)


scope = dict(asyncio=asyncio, threading=threading, time=time, Request=Request,
             render_request=render_request, HTTPException=HTTPException,
             run_in_threadpool=run_in_threadpool)
source = ROOT / 'voice-runtime/qwen3_service.py'
node = next(n for n in ast.parse(source.read_text(encoding='utf8')).body
            if isinstance(n, ast.AsyncFunctionDef) and n.name == 'run_connected')
exec(compile(ast.Module(body=[node], type_ignores=[]), str(source), 'exec'), scope)
run_connected = scope['run_connected']


class RequestLifecycleTests(unittest.IsolatedAsyncioTestCase):
    async def test_success_keeps_result(self):
        self.assertEqual(await run_connected(Request(time.time() + 1), lambda: 'wav'), 'wav')
        check_render_request()  # Request context must not leak onto another thread.

    async def test_already_expired_request_does_not_render(self):
        calls = []
        with self.assertRaises(HTTPException) as caught:
            await run_connected(Request(time.time() - 1), lambda: calls.append('render'))
        self.assertEqual(caught.exception.status_code, 504)
        self.assertEqual(calls, [])

    async def test_disconnected_client_interrupts_model_steps(self):
        def render():
            while True:
                check_render_request()
                time.sleep(.01)
        with self.assertRaises(HTTPException) as caught:
            await asyncio.wait_for(run_connected(Request(disconnected=True), render), 1)
        self.assertIn('cancelled', caught.exception.detail)

    async def test_expired_queued_request_never_starts_next_render(self):
        lock, queued_up, calls = threading.Lock(), threading.Event(), []
        def queued():
            queued_up.set()  # render_request has fixed the deadline; now wait for the running render.
            with lock:
                check_render_request()
                calls.append('render')
        # render_request anchors the deadline when the worker thread starts, which is tens of ms
        # late under heavy CPU load, so the render clock is stepped by hand instead of slept past.
        with mock.patch('qwen_delivery.time') as clock:
            clock.monotonic.return_value = 0.0
            with lock:
                task = asyncio.create_task(run_connected(Request(time.time() + 60), queued))
                self.assertTrue(await asyncio.to_thread(queued_up.wait, 30))
                clock.monotonic.return_value = 60.0
            with self.assertRaises(HTTPException) as caught:
                await task
        self.assertEqual(caught.exception.status_code, 504)
        self.assertIn('deadline expired', caught.exception.detail)
        self.assertEqual(calls, [])
        self.assertEqual(await run_connected(Request(), lambda: 'next take'), 'next take')


class ForwardDeadlineTests(unittest.TestCase):
    def test_cancellation_removes_hook_and_preserves_normal_deadline(self):
        class Talker:
            def register_forward_pre_hook(self, hook):
                self.hook, self.removed = hook, False
                return self
            def remove(self):
                self.removed = True
        talker = Talker()
        cancelled = threading.Event()
        with self.assertRaises(TimeoutError):
            with render_request(10, cancelled), generation_deadline(talker):
                cancelled.set()
                talker.hook()
        self.assertTrue(talker.removed)
        check_render_request()
        with self.assertRaises(TimeoutError):
            with generation_deadline(talker, seconds=0):
                self.fail('Expired generation must not start')
        self.assertTrue(talker.removed)


class GpuContentionTests(unittest.TestCase):
    """One talker hook call per codec frame, timed on a fake clock."""

    def decode(self, frame_seconds, contention_frame_s=0.75):
        class Talker:
            def register_forward_pre_hook(self, hook):
                self.hook, self.removed = hook, False
                return self
            def remove(self):
                self.removed = True
        talker, clock, frames = Talker(), [100.0], []
        with mock.patch.object(qwen_delivery, 'time', types.SimpleNamespace(monotonic=lambda: clock[0])):
            try:
                with generation_deadline(talker, contention_frame_s=contention_frame_s):
                    for seconds in frame_seconds:
                        talker.hook()
                        frames.append(clock[0])
                        clock[0] += seconds
            finally:
                self.assertTrue(talker.removed)
        return len(frames), clock[0] - 100.0

    def test_healthy_gpu_finishes_the_sentence(self):
        # RTX 4080, idle: 64 frames at 0.145 s.
        self.assertEqual(self.decode([0.145] * 64)[0], 64)

    def test_busy_card_gives_up_within_seconds_instead_of_the_deadline(self):
        # 2026-10-20: an Unreal editor at 100% made each frame take ~2 s.
        with self.assertRaises(GpuContended) as caught:
            self.decode([2.0] * 90)
        self.assertIn('per frame', str(caught.exception))

    def test_card_that_turns_busy_mid_sentence_is_caught(self):
        with self.assertRaises(GpuContended):
            self.decode([0.145] * 40 + [2.5] * 40)

    def test_cold_first_frames_inside_the_grace_period_are_forgiven(self):
        self.assertEqual(self.decode([3.0, 2.0] + [0.145] * 60)[0], 62)

    def test_cpu_decoding_is_never_judged_against_the_gpu_rate(self):
        self.assertEqual(self.decode([0.6] * 200, contention_frame_s=None)[0], 200)


if __name__ == '__main__':
    unittest.main()
