import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sampledSummary } from "./sampled-summary";

function sample(i: number, phase = "microlytics") {
    return {
        phase, epoch: 100 + i / 2, monotonic: i / 2,
        ps: [{
            pid: 934567, start: 15, name: phase === "microlytics" ? "analytics" : "clickhouse-serv",
            ut: 80 * i, sys: 20 * i, peak_kib: 1000 + i, minor: 12 * i, major: i,
            rchar: 100 * i, wchar: 40 * i, read: 10 * i, write: 2 * i,
        }],
        cpu: { usage_usec: i * 1500000 }, mem: { pgmajfault: i * 2 }, events: { oom: i, oom_kill: 0 },
        nvme: `0 0 ${i} 0 0 0 ${i * 4} 0 0 ${10 * i} 0`,
    };
}

function result(engine = "microlytics", end = 103, trials = 3) {
    return { engine, file: "result-1.jsonl", trials, mtime_ns: end * 1e9 };
}

function summarize(...rows: unknown[]) {
    const text = [{ hz: 100, period: 0.5 }, ...rows].map(x => JSON.stringify(x)).join("\n");
    const times = { Q1: [0.5, 3, 3] };
    return sampledSummary(text, { clickhouse: times, microlytics: times });
}

test("uses only observed interior time and separates process, cgroup and host counters", () => {
    const report = summarize(...Array.from({ length: 7 }, (_, i) => sample(i)), result(), { error: "private" });
    expect(report.trials).toHaveLength(1);
    expect(report.windowSource).toBe("result-mtime");
    expect(report.trials[0]).toMatchObject({
        query: "Q1", trial: 3, spanSeconds: 3, observedSeconds: 2,
        process: {
            coverage: 2 / 3, meanCores: 2, lifetimeRssHwmKiB: 1005, minorFaults: 48, majorFaults: 4,
            logicalReadBytes: 400, logicalWriteBytes: 160, blockReadBytes: 40, blockWriteBytes: 8,
        },
        cgroup: { meanCores: 3, pgmajfault: 8, oom: 4, oomKill: 0 },
        hostNvme1n1: { readBytes: 2048, writeBytes: 8192, busyMs: 40 },
    });
    expect(report.phases[2].process.logicalReadBytes).toBe(600);
    expect(JSON.stringify(report)).not.toMatch(/934567|private/);
});

test("verified metrics select HTTP windows for both engines and reject invalid records", () => {
    const dir = mkdtempSync(join(tmpdir(), "sampled-metrics-"));
    const path = join(dir, "samples.jsonl");
    const run = () => Bun.spawnSync([process.execPath, join(import.meta.dir, "sampled-summary.ts"), path, dir]);
    const jsonl = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
    try {
        const info = { verified: true, exitCode: 0 };
        writeFileSync(join(dir, "manifest.json"), JSON.stringify({
            revision: "test", runtime: "native", verified: true, engines: { clickhouse: info, microlytics: info },
            metrics: { clockTicksPerSecond: 100, trialsPerEngine: 129, file: "metrics.jsonl",
                microlyticsTrace: "microlytics/engine-trace.jsonl" },
        }));
        writeFileSync(join(dir, "VERIFIED"), "test");
        const times = Object.fromEntries(Array.from({ length: 43 }, (_, i) => [`Q${i + 1}`, [3, 3, 3]]));
        writeFileSync(join(dir, "timings.json"), JSON.stringify({ seconds: { clickhouse: times, microlytics: times } }));
        const gauges = { rssKiB: 1, hwmKiB: 1, threads: 1 };
        const delta = { userTicks: 1, systemTicks: 1, minorFaults: 1, majorFaults: 1,
            readBytes: 1, writeBytes: 1, rchar: 1, wchar: 1 };
        const records = Array.from({ length: 129 }, (_, i) => {
            const id = Math.floor(i / 3) + 1;
            const startEpochMs = 99900 + i * 4000;
            return {
                query: `Q${id}`, attempt: i % 3 + 1, seconds: 3, startEpochMs, endEpochMs: startEpochMs + 3000,
                resultRows: 0, resultBytes: 2, server: { pid: 934567, startTicks: id + 14, before: gauges, after: gauges, delta },
            };
        });
        for (const engine of ["clickhouse", "microlytics"]) mkdirSync(join(dir, engine));
        writeFileSync(join(dir, "clickhouse", "metrics.jsonl"), jsonl(records.map(r => ({
            ...r, clickhouse: { read_rows: 1, read_bytes: 1, elapsed_ns: 1 },
        }))));
        const ml = records.map(r => ({ ...r, startEpochMs: r.startEpochMs + 1e6, endEpochMs: r.endEpochMs + 1e6 }));
        const save = () => writeFileSync(join(dir, "microlytics", "metrics.jsonl"), jsonl(ml));
        save();
        writeFileSync(join(dir, "microlytics", "engine-trace.jsonl"), jsonl(ml.map(r => ({
            query_id: Number(r.query.slice(1)), ordinal: r.attempt, rows_returned: 0, elapsed_ns: 1,
            page_cache_hits: 1, page_cache_misses: 0, bytes_read: 1, bounds_read: 1, batches_visited: 1, batches_skipped: 0,
        }))));
        const rows = [0, 1, 2, 3, 4, 5, 6];
        writeFileSync(path, jsonl([{ hz: 100, period: 0.5 }, ...rows.map(i => sample(i, "clickhouse")),
            ...rows.map(i => sample(i + 2000)), result("microlytics", 1103, 3)]));
        const report = JSON.parse(run().stdout.toString());
        expect(report.windowSource).toBe("metrics");
        expect(report.trials).toMatchObject([
            { engine: "clickhouse", trial: 1, observedSeconds: 2.5 },
            { engine: "microlytics", trial: 1, observedSeconds: 2.5 },
        ]);
        expect(JSON.stringify(report)).not.toContain("934567");
        for (const r of ml.slice(0, 3)) r.server.startTicks = 1;
        save();
        expect(JSON.parse(run().stdout.toString()).coverage[1].estimated).toBe(0);
        ml[0].seconds = 2;
        save();
        expect(run().exitCode).toBe(1);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("ClickHouse estimates survive unavailable process IO", () => {
    const rows = [1, 2, 3].map(i => sample(i, "clickhouse"));
    const report = summarize(...rows.map(s => ({ ...s, ps: [{ ...s.ps[0], read: null }] })), result("clickhouse"));
    expect(report.trials[0].process).toMatchObject({ meanCores: 2, blockReadBytes: null });
});

test("does not bridge gaps, PID reuse or process changes", () => {
    for (const change of [{ start: 16 }, { pid: 7 }]) {
        const rows = [1, 2, 3, 4, 5].map(i => sample(i));
        Object.assign(rows[2].ps[0], change);
        const report = summarize(...rows, result());
        expect(report.trials).toHaveLength(0);
        expect(report.phases[2].process.observedSeconds).toBe(1);
    }
    const report = summarize(sample(1), sample(2), sample(4), sample(5), result());
    expect(report.trials).toHaveLength(0);
    expect(report.phases[2].observedSeconds).toBe(1);
});

test("rejects short, overlapping and duplicate windows", () => {
    const rows = [1, 2, 3, 4, 5].map(i => sample(i));
    expect(summarize(...rows, result("microlytics", 102, 1)).trials).toHaveLength(0);
    expect(summarize(...rows, result("microlytics", 102, 2), result()).trials).toHaveLength(0);
    expect(summarize(...rows, result(), result()).trials).toHaveLength(0);
});

test("CLI requires the verified native revision and complete timings", () => {
    const dir = mkdtempSync(join(tmpdir(), "sampled-summary-"));
    const path = join(dir, "samples.jsonl");
    const run = () => Bun.spawnSync([process.execPath, join(import.meta.dir, "sampled-summary.ts"), path, dir]);
    try {
        const info = { verified: true, exitCode: 0 };
        writeFileSync(join(dir, "manifest.json"), JSON.stringify({
            revision: "test", runtime: "native", verified: true, engines: { clickhouse: info, microlytics: info },
        }));
        const times = Object.fromEntries(Array.from({ length: 43 }, (_, i) => [`Q${i + 1}`, [1, 1, 3]]));
        const save = () => writeFileSync(join(dir, "timings.json"), JSON.stringify({
            seconds: { clickhouse: times, microlytics: times },
        }));
        save();
        writeFileSync(path, [{ hz: 100, period: 0.5 }, sample(1), sample(2), sample(3), result()]
            .map(x => JSON.stringify(x)).join("\n"));
        writeFileSync(join(dir, "VERIFIED"), "other");
        expect(run().exitCode).toBe(1);
        writeFileSync(join(dir, "VERIFIED"), "test");
        expect(JSON.parse(run().stdout.toString()).coverage[1]).toEqual({ engine: "microlytics", timed: 129, estimated: 1 });
        times.Q1.pop();
        save();
        expect(run().exitCode).toBe(1);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
