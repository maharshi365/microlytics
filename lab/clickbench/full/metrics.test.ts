import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseProcess, serverMetrics, summary, validateMetrics } from "./metrics";

function sample(n: number) {
    return parseProcess(
        `53 (a ) b) S 1 2 3 4 5 6 ${7*n} 8 ${9*n} 10 ${11*n} ${12*n} 13 14 15 16 ${17*n} 18 19 20`,
        `rchar: ${21*n}\nwchar: ${22*n}\nread_bytes: ${23*n}\nwrite_bytes: ${24*n}\n`,
        `VmRSS:\t${25*n} kB\nVmHWM:\t${26*n} kB\n`,
    );
}

test("server deltas exclude prior CPU, faults and IO and retain endpoint gauges", () => {
    expect(serverMetrics(sample(2), sample(3))).toEqual({
        pid: 53, startTicks: 19,
        delta: { userTicks: 11, systemTicks: 12, minorFaults: 7, majorFaults: 9,
            readBytes: 23, writeBytes: 24, rchar: 21, wchar: 22 },
        before: { rssKiB: 50, hwmKiB: 52, threads: 34 },
        after: { rssKiB: 75, hwmKiB: 78, threads: 51 },
    });
    expect(() => serverMetrics(sample(1), { ...sample(2), startTicks: 23 })).toThrow("Server changed");
    expect(() => serverMetrics(sample(2), sample(1))).toThrow("userTicks");
});

test("summary keeps only counters and fails closed on absent or invalid telemetry", () => {
    expect(summary('{"read_rows":"15","read_bytes":"512","elapsed_ns":"1","result_rows":0,"sql":"private"}'))
        .toEqual({ read_rows: 15, read_bytes: 512, elapsed_ns: 1, result_rows: 0 });
    expect(() => summary(null)).toThrow("X-ClickHouse-Summary");
    expect(() => summary('{"read_rows":"15","read_bytes":"512"}')).toThrow("elapsed_ns");
    expect(() => summary('{"read_rows":-1}')).toThrow("read_rows");
});

test("match both engines to all 129 driver times and reject shifted or incomplete traces", () => {
    const dir = mkdtempSync(join(tmpdir(), "clickbench-metrics-"));
    const write = (name: string, rows: object[]) =>
        writeFileSync(join(dir, name), rows.map(row => JSON.stringify(row) + "\n").join(""));
    const trials = Array.from({ length: 129 }, (_, i) => ({
        query: `Q${Math.floor(i / 3) + 1}`, attempt: i % 3 + 1, seconds: 0.001,
        resultBytes: 2, resultRows: 0, startEpochMs: 100 + 2*i, endEpochMs: 101 + 2*i,
        server: { ...serverMetrics(sample(1), sample(2)), pid: 53 + Math.floor(i / 3) },
    }));
    const trace = trials.map(t => ({
        query_id: Number(t.query.slice(1)), ordinal: t.attempt, rows_returned: 0, elapsed_ns: 5,
        page_cache_hits: 1, page_cache_misses: 0, bytes_read: 0, bounds_read: 0, batches_visited: 1, batches_skipped: 1,
    }));
    const csv = trials.map(t => `${t.query},${t.attempt},0.001000000`);
    const check = () => validateMetrics(dir, "microlytics", csv);
    try {
        write("metrics.jsonl", trials.map(t => ({ ...t, clickhouse: { read_rows: 1, read_bytes: 2, elapsed_ns: 3 } })));
        expect(() => validateMetrics(dir, "clickhouse", csv)).not.toThrow();
        write("metrics.jsonl", trials);
        write("engine-trace.jsonl", trace);
        expect(check).not.toThrow();
        for (const change of [{ ordinal: 2 }, { query_id: 1 }, { rows_returned: 1 }]) {
            write("engine-trace.jsonl", [...trace.slice(0, -1), { ...trace.at(-1), ...change }]);
            expect(check).toThrow("Q43 try 3: engine trace mismatch");
        }
        write("engine-trace.jsonl", trace.slice(1));
        expect(check).toThrow("129 complete records");
        write("engine-trace.jsonl", trace);
        write("metrics.jsonl", trials.slice(1));
        expect(check).toThrow("129 complete records");
        write("metrics.jsonl", trials);
        csv[1] = "Q1,2,null";
        expect(check).toThrow("Q1 try 2: timing mismatch");
        csv[1] = "Q1,2,0.002";
        expect(check).toThrow("Q1 try 2: timing mismatch");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("metrics requires native before any external command", () => {
    const run = Bun.spawnSync([process.execPath, join(import.meta.dir, "../full.ts"), "--metrics"]);
    expect(run.stderr.toString()).toContain("--metrics requires --native");
});

test("native SQL adapter sends the trace ID and records only telemetry outside verification", () => {
    const dir = mkdtempSync(join(tmpdir(), "clickbench-client-"));
    const sql = "SELECT private_field FROM hits;";
    try {
        writeFileSync(join(dir, "queries.sql"), Array.from({ length: 43 }, (_, i) =>
            i === 42 ? sql : `SELECT ${i}`).join("\n"));
        writeFileSync(join(dir, "mock.ts"), `
            import { mock } from "bun:test";
            import fs from "node:fs";
            const files = {
                "server.pid": "73",
                "/proc/73/stat": "73 (analytics) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20",
                "/proc/73/status": "VmRSS: 12 kB\\nVmHWM: 25 kB\\n",
                "/proc/73/io": "rchar: 0\\nwchar: 0\\nread_bytes: 0\\nwrite_bytes: 0\\n",
            };
            mock.module("node:fs", () => ({ ...fs, readFileSync: name => files[name] }));
            globalThis.fetch = async (url, options) => {
                const req = new Request(url, options);
                if (req.headers.get("X-Bench-Query-Id") !== "43" || await req.text() !== ${JSON.stringify(sql)})
                    throw new Error("wrong trace request");
                return new Response('[["秘密"]]', { status: Number(process.env.STATUS) });
            };
        `);
        function request(status: string) {
            return Bun.spawnSync([process.execPath, "--preload", join(dir, "mock.ts"), join(import.meta.dir, "query")], {
                cwd: dir, stdin: Buffer.from(sql),
                env: { ...process.env, ENGINE: "microlytics", BENCH_METRICS: "1", BENCH_QUERY_ID: "43",
                    BENCH_ATTEMPT: "2", BENCH_RESULTS: dir, BENCH_VERIFY_DIR: dir, STATUS: status },
            });
        }
        const ok = request("200");
        expect(ok.exitCode).toBe(0);
        expect(ok.stdout.toString()).toBe("");
        expect(readFileSync(join(dir, "result-43.jsonl"), "utf8")).toBe('[["秘密"]]\n');
        const failure = request("500");
        expect(failure.exitCode).toBe(1);
        const metrics = readFileSync(join(dir, "metrics.jsonl"), "utf8");
        expect(JSON.parse(metrics)).toMatchObject({ query: "Q43", attempt: 2, resultBytes: 12, resultRows: 1,
            seconds: Number(ok.stderr.toString()), server: { pid: 73 } });
        expect(metrics + failure.stderr.toString() + failure.stdout.toString()).not.toMatch(/秘密|private_field/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
