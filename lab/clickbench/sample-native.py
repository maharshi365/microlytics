import argparse
import json
import os
import re
import stat
import sys
import time
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path


PROC = Path("/proc")
CGROUP = Path("/sys/fs/cgroup")
PERIOD = 0.5
NAMES = {"analytics", "clickhouse", "clickhouse-loca", "clickhouse-serv", "clickhouse-clie", "bun"}
MEMORY = ("anon", "file", "pgfault", "pgmajfault", "workingset_refault_file", "file_dirty")


def emit(**data):
    record = dict(epoch=time.time(), monotonic=time.monotonic(), **data)
    print(json.dumps(record, separators=(",", ":")), flush=True)


def read(path):
    try:
        return path.read_text(errors="replace").strip() or None
    except OSError:
        return None


def counters(path):
    result = {}
    for line in (read(path) or "").splitlines():
        fields = line.split()
        if len(fields) >= 2 and fields[1].isdecimal():
            result[fields[0].rstrip(":")] = int(fields[1])
    return result


def number(path):
    value = read(path)
    return int(value) if value and value.isdecimal() else None


@contextmanager
def directory(path):
    # Keep the original directory even if a PID, unit or result path is reused.
    fd = os.open(path, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
    try:
        yield Path("/proc/self/fd") / str(fd)
    finally:
        os.close(fd)


@contextmanager
def result_file(path, uid):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != uid or info.st_nlink != 1:
            raise ValueError("unsafe result file")
        yield stream, info


def group_name(proc):
    for line in (read(proc / "cgroup") or "").splitlines():
        if line.startswith("0::"):
            return line[3:]
    return None


def group_path(name):
    if not name or not name.startswith("/") or any(
        part in ("", ".", "..") for part in name[1:].split("/")
    ):
        raise ValueError("expected a non-root cgroup v2 path")
    path = CGROUP / name[1:]
    if (path.resolve(strict=True) != path or path.suffix not in (".service", ".scope")
            or path.name.startswith(("session-", "user@"))):
        raise ValueError("expected a dedicated native benchmark unit")
    return path


def identity(proc):
    raw = read(proc / "stat") or ""
    head, _, tail = raw.rpartition(")")
    fields = tail.split()
    if len(fields) < 22 or fields[0] in ("Z", "X") or not fields[19].isdecimal():
        return None
    return head.partition("(")[2], int(fields[19]), fields


def process(proc, pid, group, uid, started):
    if proc.stat().st_uid != uid or group_name(proc) != group:
        return None
    info = identity(proc)
    if not info:
        return None
    name, start, fields = info
    if name not in NAMES or start < started:
        return None
    io = counters(proc / "io")
    status = counters(proc / "status")
    if group_name(proc) != group:
        return None
    return dict(pid=pid, name=name, start=start, ut=int(fields[11]), sys=int(fields[12]),
                rss_kib=status.get("VmRSS"), peak_kib=status.get("VmHWM"), threads=int(fields[17]),
                minor=int(fields[7]), major=int(fields[9]), read=io.get("read_bytes"),
                write=io.get("write_bytes"), rchar=io.get("rchar"), wchar=io.get("wchar"),
                vol=status.get("voluntary_ctxt_switches"), invol=status.get("nonvoluntary_ctxt_switches"))


def progress(results, uid, last):
    for engine in ("microlytics", "clickhouse"):
        sub = results / engine
        try:
            sub_info = sub.lstat()
        except FileNotFoundError:
            continue
        if not stat.S_ISDIR(sub_info.st_mode) or sub_info.st_uid != uid:
            raise ValueError("unsafe engine directory")
        completed = 0
        with directory(sub) as folder:
            for item in folder.iterdir():
                if not re.fullmatch(r"result-([1-9]|[123][0-9]|4[0-3])\.jsonl", item.name):
                    continue
                key = (engine, item.name)
                info = item.lstat()
                if key not in last or last[key][0] != (info.st_size, info.st_mtime_ns):
                    with result_file(item, uid) as (stream, info):
                        trials = sum(chunk.count(b"\n") for chunk in iter(lambda: stream.read(65536), b""))
                        last[key] = (info.st_size, info.st_mtime_ns), trials
                        emit(engine=engine, file=item.name, trials=trials, mtime_ns=info.st_mtime_ns)
                completed += last[key][1]
        return engine, completed
    return "prepare", 0


def members(group):
    return {int(pid) for pid in (read(group / "cgroup.procs") or "").split() if pid.isdecimal()}


def capture(group, name, pids, uid, start, device, phase, completed):
    ps = []
    for pid in sorted(pids):
        try:
            with directory(PROC / str(pid)) as proc:
                sample = process(proc, pid, name, uid, start)
                if sample:
                    ps.append(sample)
        except (OSError, ValueError):
            continue  # Short-lived clients can exit between any two reads.
    mem = counters(group / "memory.stat")
    with (PROC / "stat").open() as host:
        cpu = host.readline().strip() or None
    emit(phase=phase, completed=completed, ps=ps, cpu=counters(group / "cpu.stat"),
         mem={key: mem.get(key) for key in MEMORY}, mem_current=number(group / "memory.current"),
         mem_peak=number(group / "memory.peak"), events=counters(group / "memory.events"),
         io=read(group / "io.stat"), nvme=read(device) if device else None, host=cpu)


def validate_run(runner, results, uid, started):
    args = (runner / "cmdline").read_bytes().rstrip(b"\0").split(b"\0")
    if not any(arg.endswith(b"/lab/clickbench/full.ts") or arg == b"lab/clickbench/full.ts"
               for arg in args) or b"--native" not in args:
        raise ValueError("PID must be running lab/clickbench/full.ts --native")
    if results.stat().st_uid != uid:
        raise ValueError("results must belong to the native runner")
    with result_file(results / "manifest.json", uid) as (stream, _):
        manifest = json.load(stream)
    options = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
    options.add_argument("--rows", type=int, default=100000)
    options.add_argument("--cpus", type=int, default=2)
    options.add_argument("--memory-gib", type=int, default=3)
    settings, _ = options.parse_known_args([os.fsdecode(arg) for arg in args[1:]])
    if (manifest.get("runtime") != "native" or manifest.get("finished")
            or manifest.get("rows") != settings.rows or manifest.get("cpuQuota") != settings.cpus
            or manifest.get("memoryGiB") != settings.memory_gib
            or datetime.fromisoformat(manifest["started"].replace("Z", "+00:00")).timestamp() < started - 1):
        raise ValueError("expected an active native run started by this runner")
    return manifest["memoryGiB"] * 2**30


def sample(pid, path, device):
    hz = os.sysconf("SC_CLK_TCK")
    with directory(PROC / str(pid)) as runner, directory(path) as results:
        info = identity(runner)
        if not info or info[0] != "bun":
            raise ValueError("expected a live Bun runner")
        uid = runner.stat().st_uid
        start = info[1]
        started = time.time() - time.clock_gettime(time.CLOCK_BOOTTIME) + start / hz
        limit = validate_run(runner, results, uid, started)
        name = group_name(runner)
        with directory(group_path(name)) as group:
            if (pid not in members(group) or group_name(PROC / "self") == name
                    or number(group / "memory.max") != limit or number(group / "memory.swap.max") != 0):
                raise ValueError("expected a separate, memory-limited native runner cgroup")
            emit(hz=hz, pagesize=os.sysconf("SC_PAGE_SIZE"), period=PERIOD,
                 cpus=os.cpu_count(), kernel=os.uname().release)
            last = {}
            while identity(runner) and group_name(runner) == name:
                tick = time.monotonic()
                pids = members(group)
                if pid not in pids:
                    break
                phase, completed = progress(results, uid, last)
                capture(group, name, pids, uid, start, device, phase, completed)
                time.sleep(max(0, PERIOD - (time.monotonic() - tick)))
            progress(results, uid, last)


def main():
    parser = argparse.ArgumentParser(description="Sample one native ClickBench run as JSONL on stdout.")
    parser.add_argument("--pid", type=int, required=True, help="PID of bun lab/clickbench/full.ts --native")
    parser.add_argument("--results", type=Path, required=True, help="run directory printed by full.ts")
    parser.add_argument("--device", help="optional block device name, e.g. nvme1n1")
    args = parser.parse_args()
    if args.pid <= 0 or (args.device is not None and not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", args.device)):
        parser.error("expected a positive PID and a plain block device name")
    if sys.platform != "linux":
        parser.error("native sampling requires Linux with cgroup v2")
    try:
        path = args.results.absolute()
        if path.resolve(strict=True) != path:
            raise ValueError("results path must not contain symlinks or '..'")
        device = Path("/sys/block") / args.device / "stat" if args.device else None
        sample(args.pid, path, device)
    except (OSError, ValueError, KeyError, TypeError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
