import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { validateMetrics } from "./full/metrics";

const engines = ["clickhouse", "microlytics"] as const;
type Engine = typeof engines[number];
type Phase = Engine | "prepare";
type Timings = Record<Engine, Record<string, number[]>>;
type Counters = Record<string, number | null>;
type Proc = { name: string; pid: number; start: number } & Partial<Record<
    "ut" | "sys" | "peak_kib" | "read" | "write" | "rchar" | "wchar" | "minor" | "major", number | null>>;
type Sample = {
    epoch: number; monotonic: number; phase: Phase; ps: Proc[];
    cpu: Counters; mem: Counters; events: Counters; nvme: string;
};
type Interval = { a: Sample; b: Sample; dt: number };
type Window = {
    engine: Engine; query: string; trial: number; elapsed: number; start: number; end: number;
    server?: { pid: number; startTicks: number };
};

function metricsWindows(dir: string, timings: Timings): Window[] {
    return engines.flatMap(engine => {
        const csv = Array.from({ length: 129 }, (_, i) => {
            const query = `Q${Math.floor(i / 3) + 1}`;
            return `${query},${i % 3 + 1},${timings[engine][query][i % 3]}`;
        });
        const output = join(dir, engine);
        validateMetrics(output, engine, csv);
        return readFileSync(join(output, "metrics.jsonl"), "utf8").trimEnd().split("\n").map(line => {
            const { query, attempt, seconds, startEpochMs, endEpochMs, server } = JSON.parse(line);
            return {
                engine, query, trial: attempt, elapsed: seconds, start: startEpochMs / 1000, end: endEpochMs / 1000,
                server: { pid: Number(server.pid), startTicks: Number(server.startTicks) },
            };
        });
    });
}

function processAt(s: Sample) {
    const matches = s.ps.filter(p => s.phase === "clickhouse"
        ? ["clickhouse", "clickhouse-serv", "clickhouse-server"].includes(p.name)
        : s.phase === "microlytics" && p.name === "analytics");
    const p = matches[0];
    return matches.length === 1 && Number.isInteger(p.pid) && Number.isInteger(p.start) ? p : undefined;
}

function paired({ a, b }: Interval) {
    const p = processAt(a), q = processAt(b);
    return p && q && p.pid === q.pid && p.start === q.start;
}

function totals(intervals: Interval[], hz: number, spanSeconds: number) {
    const duration = (xs: Interval[]) => xs.reduce((sum, x) => sum + x.dt, 0);
    const seconds = duration(intervals);
    const proc = intervals.filter(paired);
    const processSeconds = duration(proc);
    // A missing or reset counter invalidates its total, never count it as zero.
    function delta(xs: Interval[], get: (s: Sample) => number | null | undefined, scale = 1) {
        if (!xs.length) return null;
        let sum = 0;
        for (const { a, b } of xs) {
            const x = get(a), y = get(b);
            if (x == null || y == null || !Number.isFinite(y - x) || y < x) return null;
            sum += y - x;
        }
        return sum * scale;
    }
    const field = (key: Exclude<keyof Proc, "name">) => delta(proc, s => processAt(s)![key]);
    const user = field("ut"), system = field("sys");
    const peaks = proc.flatMap(({ a, b }) => [processAt(a)!.peak_kib, processAt(b)!.peak_kib])
        .filter((v): v is number => v != null);
    const disk = (index: number, scale = 1) => delta(intervals, s => Number(s.nvme?.trim().split(/\s+/)[index]), scale);
    return {
        spanSeconds, observedSeconds: seconds, intervals: intervals.length,
        process: {
            observedSeconds: processSeconds, coverage: spanSeconds ? processSeconds / spanSeconds : null,
            meanCores: user == null || system == null ? null : (user + system) / hz / processSeconds,
            lifetimeRssHwmKiB: peaks.length ? Math.max(...peaks) : null,
            logicalReadBytes: field("rchar"), logicalWriteBytes: field("wchar"),
            blockReadBytes: field("read"), blockWriteBytes: field("write"),
            minorFaults: field("minor"), majorFaults: field("major"),
        },
        cgroup: {
            meanCores: delta(intervals, s => s.cpu.usage_usec, 1e-6 / seconds),
            pgmajfault: delta(intervals, s => s.mem.pgmajfault),
            oom: delta(intervals, s => s.events.oom), oomKill: delta(intervals, s => s.events.oom_kill),
        },
        hostNvme1n1: { readBytes: disk(2, 512), writeBytes: disk(6, 512), busyMs: disk(9) },
    };
}

export function sampledSummary(text: string, timings: Timings, metrics?: Window[]) {
    const lines = text.trim().split(/\r?\n/);
    const { hz, period } = JSON.parse(lines[0]);
    assert(Number.isFinite(hz) && hz > 0 && Number.isFinite(period) && period > 0);
    const samples: Sample[] = [];
    const windows: Window[] = metrics ?? [];
    for (const line of lines.slice(1)) {
        const row = JSON.parse(line);
        if (["prepare", ...engines].includes(row.phase)) samples.push(row);
        if (metrics) continue;
        const match = /^result-([1-9]\d*)\.jsonl$/.exec(row.file);
        if (!match || !engines.includes(row.engine) || ![1, 2, 3].includes(row.trials)) continue;
        const engine: Engine = row.engine, query = `Q${match[1]}`, trial = row.trials;
        const elapsed = timings[engine][query]?.[trial - 1];
        const end = row.mtime_ns / 1e9;
        if (Number.isFinite(end) && Number.isFinite(elapsed) && elapsed > 0)
            windows.push({ engine, query, trial, elapsed, start: end - elapsed, end });
    }
    const intervals: Interval[] = [];
    for (let i = 1; i < samples.length; i++) {
        const a = samples[i - 1], b = samples[i], dt = b.monotonic - a.monotonic;
        if (a.phase === b.phase && dt > 0 && dt <= period * 1.5 &&
            Math.abs(b.epoch - a.epoch - dt) < period * 0.1) intervals.push({ a, b, dt });
    }
    const phases = (["prepare", ...engines] as const).map(phase => {
        const rows = samples.filter(s => s.phase === phase);
        const span = rows.length ? rows.at(-1)!.monotonic - rows[0].monotonic : 0;
        return { phase, samples: rows.length, ...totals(intervals.filter(x => x.a.phase === phase), hz, span) };
    });
    const trials = windows.flatMap(w => {
        if (windows.some(v => v !== w && ((v.start < w.end && w.start < v.end) ||
            (v.engine === w.engine && v.query === w.query && v.trial === w.trial)))) return [];
        // Date.now() has millisecond resolution. Estimated edges also include serialization delay.
        const margin = w.server ? 0.001 : period / 2;
        const inside = intervals.filter(({ a, b }) => a.phase === w.engine &&
            a.epoch > w.start + margin && b.epoch < w.end - margin);
        if (inside.length < 2 || inside.some((x, i) => !paired(x) || (i && inside[i - 1].b !== x.a))) return [];
        const first = processAt(inside[0].a)!;
        if (w.server && (first.pid !== w.server.pid || first.start !== w.server.startTicks)) return [];
        return [{ engine: w.engine, query: w.query, trial: w.trial, ...totals(inside, hz, w.elapsed) }];
    });
    return {
        windowSource: metrics ? "metrics" : "result-mtime",
        notes: [
            "Phase spans run from first to last sample and can include setup and verification.",
            metrics ? "HTTP windows use validated startEpochMs and endEpochMs with matching server identity."
                : "Trial windows estimate HTTP time from result mtime minus elapsed. Serialization can shift both edges.",
            "Only contiguous interior intervals with three or more matching process samples qualify. No extrapolation.",
            "Process counters include background work. RSS HWM covers process lifetime. Cgroup and host device activity are shared.",
            "Null means unavailable. Supply telemetry from the same run; the sampler has no run ID.",
        ],
        phases,
        coverage: engines.map(engine => ({
            engine, timed: Object.values(timings[engine]).flat().length,
            estimated: trials.filter(t => t.engine === engine).length,
        })),
        trials,
    };
}

if (import.meta.main) {
    const [, , path, dir] = Bun.argv;
    if (Bun.argv.length !== 4) {
        console.error("Usage: bun lab/clickbench/sampled-summary.ts samples.jsonl VERIFIED_NATIVE_RUN_DIR");
        process.exit(1);
    }
    try {
        const read = (file: string) => readFileSync(join(dir, file), "utf8");
        const manifest = JSON.parse(read("manifest.json"));
        const marker = read("VERIFIED").trim();
        assert(marker && marker === manifest.revision && manifest.runtime === "native" && manifest.verified === true);
        const { seconds } = JSON.parse(read("timings.json"));
        for (const engine of engines) {
            assert(manifest.engines[engine].verified === true && manifest.engines[engine].exitCode === 0);
            for (let i = 1; i <= 43; i++) {
                const times = seconds[engine][`Q${i}`];
                assert(Array.isArray(times) && times.length === 3 && times.every(t => Number.isFinite(t) && t > 0));
            }
        }
        const metrics = manifest.metrics;
        if (metrics !== undefined) {
            assert(metrics.file === "metrics.jsonl" && metrics.trialsPerEngine === 129 &&
                metrics.microlyticsTrace === "microlytics/engine-trace.jsonl");
        }
        const windows = metrics ? metricsWindows(dir, seconds) : undefined;
        console.log(JSON.stringify(sampledSummary(readFileSync(path, "utf8"), seconds, windows), null, 2));
    } catch {
        console.error("FAIL: check sampler JSONL, native manifest, VERIFIED marker, timings.json and declared metrics");
        process.exitCode = 1;
    }
}
