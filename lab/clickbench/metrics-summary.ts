import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { validateMetrics } from "./full/metrics";
import { verificationRecord } from "./full-verification";

type Engine = "clickhouse" | "microlytics";
type Trial = {
    query: string; attempt: number; seconds: number; resultRows: number; startEpochMs: number; endEpochMs: number;
    server: { delta: Record<string, number>; after: { hwmKiB: number } };
    clickhouse: Record<string, number>;
};
const queries = Array.from({ length: 43 }, (_, i) => `Q${i + 1}`);

export function metricsSummary(dir: string) {
    const read = (file: string) => readFileSync(join(dir, file), "utf8");
    const lines = (file: string) => read(file).replace(/\r?\n$/, "").split(/\r?\n/);
    const m = JSON.parse(read("manifest.json"));
    assert(/^[a-f0-9]{40}$/.test(m.revision) && read("VERIFIED").trim() === m.revision, "Invalid VERIFIED marker");
    const hz = m.metrics?.clockTicksPerSecond;
    assert(m.verified === true && m.runtime === "native" && m.microlyticsPath === "Engine.sql" &&
        m.queries === 43 && m.tries === 3 && m.concurrent === false && Number.isSafeInteger(m.rows) && m.rows > 0 &&
        Number.isSafeInteger(hz) && hz > 0 && m.metrics.trialsPerEngine === 129 && m.metrics.file === "metrics.jsonl" &&
        m.metrics.microlyticsTrace === "microlytics/engine-trace.jsonl", "Expected a verified native --metrics manifest");
    const verification = verificationRecord(dir, m.microlyticsPath);
    assert.deepEqual(JSON.parse(read("verification.json")), verification, "Invalid verification.json");
    const empty = verification.emptyResultQueriesOnBothEngines;
    const timings = existsSync(join(dir, "timings.json")) ? JSON.parse(read("timings.json")) : undefined;
    let earliest = Date.parse(m.started);
    function load(engine: Engine) {
        const info = m.engines?.[engine];
        assert(info?.verified === true && info.exitCode === 0, `${engine}: unverified engine`);
        const csv = lines(`${engine}.log`);
        assert(csv.every(line => /^Q\d+,[123],\d+(\.\d+)?$/.test(line)), `${engine}: invalid timing log`);
        validateMetrics(join(dir, engine), engine, csv);
        const trials: Trial[] = lines(`${engine}/metrics.jsonl`).map(line => JSON.parse(line));
        assert(trials[0].startEpochMs >= earliest && trials.at(-1)!.endEpochMs <= Date.parse(m.finished),
            `${engine}: trial times outside run`);
        earliest = trials.at(-1)!.endEpochMs;
        for (const t of trials) {
            assert(Number.isFinite(t.seconds) && (t.resultRows === 0) === empty.includes(t.query),
                `${engine} ${t.query}: inconsistent result or time`);
        }
        if (timings !== undefined) {
            const seconds = Object.fromEntries(queries.map((q, i) => [q, trials.slice(i * 3, i * 3 + 3).map(t => t.seconds)]));
            assert.deepEqual(timings.seconds?.[engine], seconds, `${engine}: inconsistent timings.json`);
        }
        return trials;
    }
    const ch = load("clickhouse"), ml = load("microlytics");
    const trace: Record<string, number>[] = lines("microlytics/engine-trace.jsonl").map(line => JSON.parse(line));

    function aggregate(engine: Engine, indices: number[]) {
        const trials = indices.map(i => engine === "clickhouse" ? ch[i] : ml[i]);
        const sum = (get: (t: Trial) => number) => trials.reduce((n, t) => n + Number(get(t)), 0);
        const delta = (key: string) => sum(t => t.server.delta[key]);
        const work = (key: string) => indices.reduce((n, i) =>
            n + Number((engine === "clickhouse" ? ch[i].clickhouse : trace[i])[key]), 0);
        const httpSeconds = sum(t => t.seconds);
        const cpuSeconds = (delta("userTicks") + delta("systemTicks")) / hz || null;
        return {
            attempt: trials.length === 1 ? trials[0].attempt : undefined,
            httpSeconds, serverSeconds: work("elapsed_ns") / 1e9, cpuSeconds,
            avgCores: cpuSeconds !== null && httpSeconds >= 1 / hz ? cpuSeconds / httpSeconds : null,
            zeroTickTrials: trials.filter(t => !Number(t.server.delta.userTicks) && !Number(t.server.delta.systemTicks)).length,
            maxLifetimeHwmKiB: Math.max(...trials.map(t => t.server.after.hwmKiB)),
            readBytes: delta("readBytes"), writeBytes: delta("writeBytes"), rchar: delta("rchar"), wchar: delta("wchar"),
            ...(engine === "clickhouse" ? { readRows: work("read_rows"), logicalBytes: work("read_bytes") }
                : { pageHits: work("page_cache_hits"), pageMisses: work("page_cache_misses"), kvBytes: work("bytes_read"),
                    batchesSkipped: work("batches_skipped"), batchesVisited: work("batches_visited") }),
        };
    }
    function phase(warm: boolean) {
        const select = (trials: Trial[]) => queries.map((_, i) => {
            const j = i * 3;
            return warm ? (trials[j + 2].seconds < trials[j + 1].seconds ? j + 2 : j + 1) : j;
        });
        const c = select(ch), a = select(ml);
        const rows = queries.map((query, i) => {
            const clickhouse = aggregate("clickhouse", [c[i]]), microlytics = aggregate("microlytics", [a[i]]);
            return { query, clickhouse, microlytics, ratio: microlytics.httpSeconds / clickhouse.httpSeconds };
        });
        const top = (score: (r: typeof rows[number]) => number, candidates = rows) =>
            [...candidates].sort((x, y) => score(y) - score(x)).slice(0, 3).map(r => r.query);
        return {
            totals: { clickhouse: aggregate("clickhouse", c), microlytics: aggregate("microlytics", a) },
            slowestML: top(r => r.microlytics.httpSeconds), slowestCH: top(r => r.clickhouse.httpSeconds),
            mlSlower: top(r => r.ratio, rows.filter(r => r.ratio > 1)),
            largestGaps: top(r => Math.max(r.ratio, 1 / r.ratio)), rows,
        };
    }
    return {
        revision: m.revision, rows: m.rows, clockTicksPerSecond: hz, empty, first: phase(false), warm: phase(true),
        notes: [
            "First = try 1 after restart, OS cache retained. Warm = lower HTTP time of tries 2 and 3 per engine; ties use 2.",
            "Gaps rank by larger/smaller HTTP time. Ratio = ML/CH, no offset. All 43 queries count, including empty results.",
            "Server times cover different work: CH summary elapsed vs ML engine execution. Instrumentation affects HTTP time.",
            `CPU = observed server ticks (${1000 / hz} ms each), including background work. Zero ticks means unobserved (NA), not idle.`,
            "Average cores = CPU seconds / HTTP seconds; NA below one tick or without observed CPU. Totals include all observed ticks.",
            "HWM is maximum process lifetime RSS through selected attempts, including earlier work. It cannot isolate query memory.",
            "Process read/write bytes reflect storage accounting; rchar/wchar include cached I/O. Writes may lag or include tracing.",
            "CH logical read bytes and ML encoded KV bytes on page misses measure different work. Neither measures disk traffic.",
        ],
    };
}

function render(report: ReturnType<typeof metricsSummary>) {
    console.log(`Native Engine.sql (ML) vs ClickHouse (CH) | ${report.rows} rows | ${report.revision}`);
    console.log(`Empty: ${report.empty.join(", ") || "none"}\n${report.notes.join("\n")}`);
    for (const key of ["first", "warm"] as const) {
        const p = report[key];
        console.log(`\n${key} | slowest ML: ${p.slowestML.join(" ")} | slowest CH: ${p.slowestCH.join(" ")} | largest gaps: ${p.largestGaps.join(" ")}`);
        console.log(`Largest ML slowdowns vs CH: ${p.mlSlower.join(" ") || "none"}`);
        console.log("ID ratio engine/try HTTP_ms server_ms CPU_s cores zeroTicks HWM_KiB read/write_B rchar/wchar CH:rows/bytes or ML:hits/misses/KV_B/skipped/visited");
        function print(id: string, ratio: number, pair: typeof p.totals) {
            for (const name of ["clickhouse", "microlytics"] as const) {
                const t = pair[name];
                const work = "readRows" in t ? [t.readRows, t.logicalBytes] :
                    [t.pageHits, t.pageMisses, t.kvBytes, t.batchesSkipped, t.batchesVisited];
                console.log(id, ratio.toFixed(3), `${name === "clickhouse" ? "CH" : "ML"}/${t.attempt ?? "-"}`,
                    (t.httpSeconds * 1000).toFixed(3), (t.serverSeconds * 1000).toFixed(3),
                    t.cpuSeconds?.toFixed(3) ?? "NA", t.avgCores?.toFixed(2) ?? "NA", t.zeroTickTrials,
                    t.maxLifetimeHwmKiB, `${t.readBytes}/${t.writeBytes}`, `${t.rchar}/${t.wchar}`, work.join("/"));
            }
        }
        print("All", p.totals.microlytics.httpSeconds / p.totals.clickhouse.httpSeconds, p.totals);
        for (const id of new Set([...p.slowestML, ...p.slowestCH, ...p.largestGaps, ...p.mlSlower])) {
            const row = p.rows.find(r => r.query === id)!;
            print(id, row.ratio, row);
        }
    }
}

if (import.meta.main) {
    try {
        const args = Bun.argv.slice(2);
        const json = args[0] === "--json";
        if (json) args.shift();
        assert(args.length === 1, "Usage: bun lab/clickbench/metrics-summary.ts [--json] RESULTS_DIR");
        const report = metricsSummary(args[0]);
        if (json) console.log(JSON.stringify(report));
        else render(report);
    } catch (error) {
        console.error(`FAIL: ${error instanceof Error ? error.message : error}`);
        process.exitCode = 1;
    }
}
