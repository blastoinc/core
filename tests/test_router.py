import sys
import threading
import time
import unittest
from collections import Counter
from concurrent.futures import ThreadPoolExecutor

from blasto_node.models import ProviderResult, QueueConfig, Task
from blasto_node.router import TaskRouter

TASK = Task("T-1", "x")


def config(**kwargs):
    providers = kwargs.pop("providers", {"a": {}, "b": {}, "c": {}})
    return QueueConfig.from_dict({"providers": providers, **kwargs})


def take(router, count, task=TASK):
    """Acquire and immediately release, like a sequential queue."""
    names = []
    for _ in range(count):
        names.append(router.acquire(task))
        router.release(names[-1])
    return names


class RoutingTests(unittest.TestCase):
    def test_first_matching_rule_wins(self):
        router = TaskRouter(config(
            routes=[
                {"stream": "SPEC", "role": "lead", "providers": ["c"]},
                {"stream": "SPEC", "providers": ["a"]},
                {"role": "writer", "providers": ["b"]},
                {"tags": ["ui", "css"], "providers": ["c"]},
            ],
            default_providers=["b"],
            default_fallback=["a"],
        ))
        cases = [
            (Task("1", "x", "SPEC", role="lead"), ["c"]),
            (Task("2", "x", "SPEC", role="writer"), ["a"]),
            (Task("3", "x", "OTHER", role="writer"), ["b"]),
            (Task("4", "x", tags=["css", "z"]), ["c"]),
            (Task("5", "x"), ["b", "a"]),
        ]
        for task, expected in cases:
            self.assertEqual(router.preview(task), expected, task.id)

    def test_invalid_config(self):
        for bad in (
            {"policy": "random"},
            {"routes": [{"providers": ["missing"]}]},
            {"routes": [{"providers": []}]},
            {"routes": [{"providers": ["a"], "steam": "X"}]},
            {"providers": {"a": {"max_concurrency": 0}}},
            {"providers": {"../a": {}}},
            {"max_jobs": "4"},
        ):
            with self.subTest(bad), self.assertRaises(ValueError):
                config(**bad)


class BalancingTests(unittest.TestCase):
    def test_round_robin(self):
        self.assertEqual(take(TaskRouter(config()), 5), ["a", "b", "c", "a", "b"])

    def test_weighted(self):
        providers = {"a": {"weight": 3}, "b": {"weight": 1}}
        router = TaskRouter(config(providers=providers, policy="weighted"))
        self.assertEqual(take(router, 8), ["a", "a", "b", "a"] * 2)

    def test_least_busy(self):
        providers = {name: {"max_concurrency": 5} for name in "ab"}
        router = TaskRouter(config(providers=providers, policy="least_busy"))
        self.assertEqual([router.acquire(TASK) for _ in range(4)], ["a", "b", "a", "b"])
        router.release("b")
        router.release("b")
        self.assertEqual([router.acquire(TASK) for _ in range(2)], ["b", "b"])

    def test_busy_provider_is_skipped_within_pool(self):
        router = TaskRouter(config())
        self.assertEqual(router.acquire(TASK), "a")
        self.assertEqual(take(router, 3), ["b", "c", "b"])


class ConcurrencyTests(unittest.TestCase):
    def test_caps_hold_under_contention(self):
        router = TaskRouter(config(providers={"a": {"max_concurrency": 2}, "b": {}}))
        lock, active, peak = threading.Lock(), Counter(), Counter()

        def work(_):
            name = router.acquire(TASK)
            with lock:
                active[name] += 1
                peak[name] = max(peak[name], active[name])
            time.sleep(0.005)
            with lock:
                active[name] -= 1
            router.release(name)

        with ThreadPoolExecutor(12) as pool:
            list(pool.map(work, range(60)))
        self.assertEqual(peak, {"a": 2, "b": 1})

    def test_waits_for_busy_pool_instead_of_using_fallback(self):
        router = TaskRouter(config(default_providers=["a"], default_fallback=["b"]))
        router.acquire(TASK)
        with ThreadPoolExecutor(1) as pool:
            future = pool.submit(router.acquire, TASK)
            time.sleep(0.05)
            self.assertFalse(future.done())
            router.release("a")
            self.assertEqual(future.result(timeout=5), "a")

    def test_cancel_interrupts_waiting(self):
        router = TaskRouter(config(providers={"a": {}}))
        router.acquire(TASK)
        cancel = threading.Event()
        with ThreadPoolExecutor(1) as pool:
            future = pool.submit(router.acquire, TASK, (), cancel)
            cancel.set()
            self.assertIsNone(future.result(timeout=5))

    def test_unbalanced_release(self):
        with self.assertRaises(RuntimeError):
            TaskRouter(config()).release("a")


class QuotaGateTests(unittest.TestCase):
    def test_callable(self):
        router = TaskRouter(config(), quota_gate=lambda provider, task: provider.name == "c")
        self.assertEqual(take(router, 2), ["c", "c"])
        self.assertEqual([s.active for s in router.states.values()], [0, 0, 0])

    def test_denied_everywhere(self):
        self.assertIsNone(TaskRouter(config(), quota_gate=lambda p, t: False).acquire(TASK))

    def test_broken_gate_denies(self):
        def gate(provider, task):
            raise OSError("unavailable")

        self.assertIsNone(TaskRouter(config(), quota_gate=gate).acquire(TASK))

    def test_commands(self):
        code = """import os
for field in ("PROVIDER", "MODEL", "TASK_ID", "STREAM"):
    assert os.environ["BLASTO_NODE_" + field] == os.environ["AGENT_FOREMAN_" + field]
assert os.environ["BLASTO_NODE_PROVIDER"] == "b"
"""
        for gate in ('test "$AGENT_FOREMAN_PROVIDER" = b', [sys.executable, "-c", code]):
            with self.subTest(gate):
                self.assertEqual(take(TaskRouter(config(quota_gate=gate)), 1), ["b"])


class FallbackTests(unittest.TestCase):
    def setUp(self):
        self.router = TaskRouter(config(default_providers=["a"], default_fallback=["b", "c"]))

    def test_order_after_errors(self):
        self.assertEqual(self.router.acquire(TASK, ["a"]), "b")
        self.assertEqual(self.router.acquire(TASK, ["a", "b"]), "c")
        self.assertIsNone(self.router.acquire(TASK, ["a", "b", "c"]))

    def test_capacity_failures_start_cooldown(self):
        for flag in ("quota_exceeded", "rate_limited"):
            with self.subTest(flag):
                self.setUp()
                self.router.report("a", ProviderResult(ok=False, **{flag: True}))
                self.assertEqual(self.router.states["a"].status, flag)
                self.assertEqual(take(self.router, 2), ["b", "b"])

    def test_plain_error_keeps_provider_available(self):
        self.router.report("a", ProviderResult(ok=False, error="boom"))
        self.assertEqual(self.router.states["a"].status, "error")
        self.assertEqual(take(self.router, 1), ["a"])

    def test_cooldown_expires(self):
        self.router.config.rate_limit_cooldown_s = 0
        self.router.report("a", ProviderResult(ok=False, rate_limited=True))
        self.assertEqual(take(self.router, 1), ["a"])


if __name__ == "__main__":
    unittest.main()
