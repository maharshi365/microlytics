import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { metricsSummary } from "./metrics-summary";
import { verificationRecord } from "./full-verification";

let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function fixture() {
    dir = mkdtempSync(join(tmpdir(), "metrics-summary-"));
    const write = (file: string, text: string) => writeFileSync(join(dir, file), text);
    const jsonl = (file: string, rows: object[]) => write(file, rows.map(r => JSON.stringify(r) + "\n").join(""));
    const info = { verified: true, exitCode: 0 };
    const manifest = {
        revision: "a".repeat(40), verified: true, runtime: "native", microlyticsPath: "Engine.sql",
        started: new Date(0).toISOString(), finished: new Date(500000).toISOString(),
        queries: 43, tries: 3, rows: 100000, concurrent: false,
        metrics: { clockTicksPerSecond: 100, trialsPerEngine: 129, file: "metrics.jsonl",
            microlyticsTrace: "microlytics/engine-trace.jsonl" },
        engines: { clickhouse: { ...info }, microlytics: { ...info } },
    };
    write("VERIFIED", manifest.revision);
    write("manifest.json", JSON.stringify(manifest));
    const seconds: Record<string, Record<string, number[]>> = {};
    const trace = [];
    for (const engine of ["clickhouse", "microlytics"]) {
        const ml = engine === "microlytics";
        mkdirSync(join(dir, engine));
        write(`${engine}.verify.log`, `${engine}: verified all 129 trials; empty matches: none\n`);
        seconds[engine] = {};
        const metrics = [];
        for (let q = 1; q <= 43; q++) {
            const query = `Q${q}`;
            const times = q === 1 ? (ml ? [0.2, 0.08, 0.04] : [0.1, 0.02, 0.03]) : [0.001, 0.002, 0.002];
            if (q === 2 && !ml) times[0] = 0.3;
            seconds[engine][query] = times;
            for (const [i, elapsed] of times.entries()) {
                const attempt = i + 1, startEpochMs = (ml ? 200000 : 0) + (3 * q + i) * 1000;
                const gauges = { hwmKiB: 100 * q + attempt, rssKiB: 100, threads: 2 };
                const delta = { userTicks: q === 1 ? attempt : 0, systemTicks: q === 1 ? 1 : 0,
                    minorFaults: 0, majorFaults: 0, readBytes: attempt, writeBytes: 2, rchar: 32, wchar: 4 };
                metrics.push({ query, attempt, seconds: elapsed, resultBytes: 5, resultRows: 1,
                    startEpochMs, endEpochMs: startEpochMs + elapsed * 1000,
                    server: { pid: q, startTicks: q, delta, before: gauges, after: gauges },
                    clickhouse: ml ? undefined : { elapsed_ns: 1000 * attempt, read_rows: 10, read_bytes: 20 * attempt } });
                if (ml) trace.push({ query_id: q, ordinal: attempt, rows_returned: 1, elapsed_ns: 10000 * attempt,
                    page_cache_hits: attempt, page_cache_misses: 1, bytes_read: 4 * attempt,
                    bounds_read: 1, batches_visited: 2, batches_skipped: 1 });
            }
        }
        jsonl(`${engine}/metrics.jsonl`, metrics);
        write(`${engine}.log`, metrics.map(t => `${t.query},${t.attempt},${t.seconds}\n`).join(""));
    }
    write("verification.json", JSON.stringify(verificationRecord(dir, manifest.microlyticsPath)));
    jsonl("microlytics/engine-trace.jsonl", trace);
    return { manifest, write, seconds, trace, jsonl };
}

test("join by winning HTTP attempt independently, retain first and break warm ties with try 2", () => {
    fixture();
    const { first, warm } = metricsSummary(dir);
    expect(first.slowestML[0]).toBe("Q1");
    expect(first.slowestCH[0]).toBe("Q2");
    expect(first.largestGaps[0]).toBe("Q2");
    expect(first.mlSlower).toEqual(["Q1"]);
    expect(first.rows[0].microlytics).toMatchObject({ attempt: 1, httpSeconds: 0.2, kvBytes: 4 });
    expect(warm.rows[0]).toMatchObject({ ratio: 2,
        clickhouse: { attempt: 2, httpSeconds: 0.02, serverSeconds: 0.000002, readRows: 10, logicalBytes: 40 },
        microlytics: { attempt: 3, httpSeconds: 0.04, serverSeconds: 0.00003, cpuSeconds: 0.04, avgCores: 1,
            readBytes: 3, kvBytes: 12, pageHits: 3, pageMisses: 1, batchesSkipped: 1, batchesVisited: 2 },
    });
    expect(warm.rows[1].microlytics).toMatchObject({ attempt: 2, cpuSeconds: null, avgCores: null });
    expect(warm.totals.microlytics).toMatchObject({ zeroTickTrials: 42, maxLifetimeHwmKiB: 4302,
        pageHits: 87, pageMisses: 43, kvBytes: 348, batchesSkipped: 43, readBytes: 87, writeBytes: 86 });
    expect(warm.totals.microlytics.avgCores).toBeCloseTo(0.04 / 0.124, 8);
});

test("reject mismatched timing files, markers and incomplete or misplaced trials", () => {
    const { manifest, seconds, write, trace, jsonl } = fixture();
    const run = () => metricsSummary(dir);
    write("timings.json", JSON.stringify({ seconds }));
    expect(run().first.totals.clickhouse).toMatchObject({ readRows: 430, logicalBytes: 860 });
    seconds.microlytics.Q43[2] = 1;
    write("timings.json", JSON.stringify({ seconds }));
    expect(run).toThrow("inconsistent timings.json");
    rmSync(join(dir, "timings.json"));
    write("VERIFIED", "b".repeat(40));
    expect(run).toThrow("VERIFIED");
    write("VERIFIED", manifest.revision);
    write("manifest.json", JSON.stringify({ ...manifest, finished: new Date(200000).toISOString() }));
    expect(run).toThrow("outside run");
    write("manifest.json", JSON.stringify(manifest));
    jsonl("microlytics/engine-trace.jsonl", trace.slice(1));
    expect(run).toThrow("129 complete records");
    trace[1].ordinal = 3;
    jsonl("microlytics/engine-trace.jsonl", trace);
    expect(run).toThrow("Q1 try 2: engine trace mismatch");
});
