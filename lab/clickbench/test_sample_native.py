import contextlib
import importlib.util
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("sampler", Path(__file__).with_name("sample-native.py"))
sampler = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sampler)


class NativeSampler(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        self.results = root / "results"
        self.results.mkdir()
        self.proc = root / "proc"
        self.group = root / "cgroup" / "test.service"
        self.group.mkdir(parents=True)
        self.enterContext(patch.multiple(sampler, PROC=self.proc, CGROUP=self.group.parent))
        if os.name == "nt":
            self.enterContext(patch.object(sampler, "directory", contextlib.nullcontext))
            self.enterContext(patch.multiple(os, create=True, O_NOFOLLOW=0, O_NONBLOCK=0))
        self.output = self.enterContext(contextlib.redirect_stdout(io.StringIO()))

    def records(self):
        return [json.loads(line) for line in self.output.getvalue().splitlines()]

    def test_phase_changes_and_partial_trials(self):
        last = {}
        uid = self.results.stat().st_uid
        self.assertEqual(sampler.progress(self.results, uid, last), ("prepare", 0))
        folder = self.results / "clickhouse"
        folder.mkdir()
        result = folder / "result-29.jsonl"
        result.write_bytes(b"[]\n[")
        (folder / "result-other.jsonl").write_bytes(b"ignore\n")
        for _ in range(2):
            self.assertEqual(sampler.progress(self.results, uid, last), ("clickhouse", 1))
        result.write_bytes(b"[]\n[]\n")
        self.assertEqual(sampler.progress(self.results, uid, last), ("clickhouse", 2))
        (self.results / "microlytics").mkdir()
        self.assertEqual(sampler.progress(self.results, uid, last), ("microlytics", 0))
        self.assertEqual([r["trials"] for r in self.records()], [1, 2])
        self.assertEqual(self.records()[-1]["mtime_ns"], result.stat().st_mtime_ns)

    def test_rejects_shared_groups_and_linked_results(self):
        for name in (None, "/", "/../test.service", "//test.service", "/system.slice", "/session-1.scope"):
            with self.assertRaises((ValueError, OSError)):
                sampler.group_path(name)
        folder = self.results / "microlytics"
        folder.mkdir()
        outside = self.results.parent / "outside"
        outside.write_bytes(b"private\n")
        os.link(outside, folder / "result-1.jsonl")
        with self.assertRaises(ValueError):
            sampler.progress(self.results, self.results.stat().st_uid, {})
        self.assertEqual(self.records(), [])

    def test_one_capture_then_runner_exits(self):
        for pid, name, group in [(1, "bun", "test"), (2, "analytics", "other"), (3, "unrelated", "test")]:
            proc = self.proc / str(pid)
            proc.mkdir(parents=True)
            (proc / "stat").write_text(f"{pid} ({name}) S " + " ".join(map(str, range(1, 22))))
            (proc / "cgroup").write_text(f"0::/{group}.service")
        (self.proc / "stat").write_text("cpu 10 20\ncpu0 1 2")
        runner = self.proc / "1"
        (runner / "cmdline").write_bytes(b"bun\0lab/clickbench/full.ts\0--native\0--rows=123\0")
        (runner / "status").write_text("VmRSS:\nVmHWM: 42 kB\n")
        (self.results / "manifest.json").write_text(json.dumps(dict(
            runtime="native", rows=123, memoryGiB=3, cpuQuota=2, started="2026-01-01T00:00:00Z")))
        for key, value in {"memory.max": str(3 << 30), "memory.swap.max": "0", "memory.peak": "",
                           "cgroup.procs": "1\n2\n3\n", "cpu.stat": "usage_usec 123"}.items():
            (self.group / key).write_text(value)
        self.enterContext(patch.multiple(os, create=True, sysconf=lambda key: 100 if key == "SC_CLK_TCK" else 4096,
                                         uname=lambda: SimpleNamespace(release="test")))
        self.enterContext(patch.multiple(sampler.time, create=True, CLOCK_BOOTTIME=7, clock_gettime=lambda _: 1,
                                         time=lambda: 1767225600, sleep=lambda _: (runner / "stat").unlink()))
        sampler.sample(1, self.results, None)
        metadata, sample = self.records()
        self.assertEqual((metadata["hz"], metadata["pagesize"], metadata["period"]), (100, 4096, 0.5))
        self.assertEqual([p["pid"] for p in sample["ps"]], [1])
        process = sample["ps"][0]
        self.assertEqual((process["ut"], process["start"], process["peak_kib"]), (11, 19, 42))
        self.assertIsNone(process["read"])
        self.assertIsNone(process["rss_kib"])
        self.assertIsNone(sample["io"])
        self.assertIsNone(sample["mem_peak"])
        self.assertEqual(sample["cpu"], {"usage_usec": 123})


if __name__ == "__main__":
    unittest.main()
