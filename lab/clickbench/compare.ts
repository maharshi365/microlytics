import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { verificationRecord } from "./full-verification";

const queries = Array.from({ length: 43 }, (_, i) => `Q${i + 1}`);
const engines = ["microlytics", "clickhouse"] as const;
type Times = Record<typeof engines[number], number[]>;

function readRun(dir: string, label: string, engineMode: boolean) {
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    const { seconds, summary } = JSON.parse(readFileSync(join(dir, "timings.json"), "utf8"));
    assert(manifest.dirty === false && /^[a-f0-9]{40}$/.test(manifest.revision), `${label}: need a clean source revision`);
    assert(manifest.verified === true, `${label}: run not verified`);
    const path = manifest.microlyticsPath === undefined ? "preloaded Relation" : manifest.microlyticsPath;
    assert.equal(path, engineMode ? "Engine.sql" : "preloaded Relation", `${label}: incompatible microlyticsPath`);
    const first: Times = { microlytics: [], clickhouse: [] };
    const hot: Times = { microlytics: [], clickhouse: [] };
    for (const engine of engines) {
        const info = manifest.engines?.[engine];
        assert(info?.verified === true && info.exitCode === 0, `${label}: ${engine} failed or unverified`);
        const times = seconds?.[engine];
        for (const q of queries) {
            const trials = times?.[q];
            assert(Array.isArray(trials) && trials.length === 3, `${label}: ${engine} ${q} needs three timings`);
            for (const [i, value] of trials.entries()) {
                assert(Number.isFinite(value) && value > 0 && Number.isFinite(value * 1000),
                    `${label}: invalid ${engine} ${q} try ${i + 1}`);
            }
            first[engine].push(trials[0] * 1000);
            hot[engine].push(Math.min(trials[1], trials[2]) * 1000);
        }
        assert(Object.keys(times).length === queries.length, `${label}: unexpected ${engine} query IDs`);
    }
    return { manifest, summary, first, hot };
}

function verification(dir: string) {
    return JSON.parse(readFileSync(join(dir, "verification.json"), "utf8"));
}

function checkSettings(before: ReturnType<typeof readRun>, after: ReturnType<typeof readRun>) {
    for (const key of ["clickbench", "dataset", "rows", "columns", "cpu", "cpuQuota", "memoryGiB", "memoryMode",
        "queries", "tries", "startupTries", "concurrent", "timezone", "versions", "clickhouse", "caveats"]) {
        assert.deepEqual(after.manifest[key], before.manifest[key], `Incompatible manifest: ${key}`);
    }
    for (const engine of engines) {
        for (const key of ["inputBytes", "bun", "clickhouseVersion"]) {
            assert.equal(after.manifest.engines[engine][key], before.manifest.engines[engine][key],
                `Incompatible ${engine} ${key}`);
        }
    }
    for (const key of ["queries", "method", "offsetMs"]) {
        assert.equal(after.summary?.[key], before.summary[key], `Incompatible timing summary: ${key}`);
    }
}

function compare(dir: string, engineMode: boolean, baseline?: string) {
    const pinned = join(import.meta.dir, "baselines", engineMode ? "engine-100k-4e0c905" : "100k-2e0dd72");
    const before = readRun(baseline ?? pinned, "baseline", engineMode);
    const custom = baseline !== undefined && engineMode && before.manifest.runtime;
    if (custom) {
        assert.equal(readFileSync(join(baseline, "VERIFIED"), "utf8").trim(), before.manifest.revision, "Invalid baseline VERIFIED");
        assert.deepEqual(verification(baseline), verificationRecord(baseline, "Engine.sql"), "Invalid baseline verification.json");
    } else if (baseline !== undefined) {
        checkSettings(readRun(pinned, "reference", engineMode), before);
        assert.deepEqual(verification(baseline), verification(pinned), "Incompatible baseline verification.json");
    }
    const after = readRun(dir, "current", engineMode);
    const marker = readFileSync(join(dir, "VERIFIED"), "utf8").trim();
    assert(marker === after.manifest.revision, "VERIFIED does not match the current manifest revision");
    checkSettings(before, after);
    if (custom) {
        for (const key of ["runtime", "cpuList", "timeoutSeconds", "queryTimeoutSeconds"]) {
            assert.deepEqual(after.manifest[key], before.manifest[key], `Incompatible manifest: ${key}`);
        }
        assert.deepEqual(verification(dir), verification(baseline), "Incompatible verification.json");
    }
    const empty = engineMode ? verificationRecord(dir, "Engine.sql").emptyResultQueriesOnBothEngines : undefined;
    if (empty) assert.deepEqual(empty, verification(baseline ?? pinned).emptyResultQueriesOnBothEngines, "Different empty matches");
    console.log(`Verified ${before.manifest.rows} row comparison: ${before.manifest.revision} -> ${after.manifest.revision}`);
    if (empty) {
        console.log(`Engine.sql; matched empty queries: ${empty.join(", ") || "none"}`);
        console.log("Times in ms. Ratios = current Microlytics / reference; >1 is slower. Geomeans add 10 ms to each time.");
        console.log("First after restart (try 1)");
        report(before.first, after.first, empty);
        console.log("Warm (min of tries 2, 3)");
    } else {
        console.log("Microlytics hot ms = min(tries 2, 3). Ratios = after/before; >1 is slower.");
    }
    report(before.hot, after.hot, empty);
    console.log("Single runs with OS caches retained. ClickHouse drift can indicate noise. Flags need confirmation.");
}

function report(before: Times, after: Times, empty?: string[]) {
    console.log("Query      Before       After      Ratio");
    let faster = 0, slower = 0, flagged = 0;
    for (const [i, q] of queries.entries()) {
        const a = before.microlytics[i], b = after.microlytics[i];
        if (b < a) faster++;
        if (b > a) slower++;
        // The driver records whole nanoseconds. Keep equality at either threshold unflagged.
        const ns = Math.round(a * 1e6), delta = Math.round(b * 1e6) - ns;
        const regression = delta > 500000 && delta * 10 > ns;
        if (regression) flagged++;
        console.log(`${q.padEnd(5)}${a.toFixed(3).padStart(12)}${b.toFixed(3).padStart(12)}` +
            `${(b / a).toFixed(4).padStart(11)}${regression ? "  REGRESSION" : ""}`);
    }
    console.log(`Microlytics: ${faster} faster, ${slower} slower, ${queries.length - faster - slower} tied; ` +
        `${flagged} flagged (>10% and >0.5 ms slower).`);
    const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
    function totals(label: string, a: number[], b: number[]) {
        const logs = b.map((ms, i) => Math.log(ms + 10) - Math.log(a[i] + 10));
        console.log(`${label}: ${sum(a).toFixed(3)} -> ${sum(b).toFixed(3)} ms; ` +
            `geomean ${Math.exp(sum(logs) / b.length).toFixed(6)}`);
    }
    if (empty) {
        const nonempty = (values: number[]) => values.filter((_, i) => !empty.includes(queries[i]));
        console.log(`All (${queries.length}), reference -> current Microlytics`);
        totals("vs baseline", before.microlytics, after.microlytics);
        totals("vs current ClickHouse", after.clickhouse, after.microlytics);
        console.log(`Nonempty (${queries.length - empty.length}), reference -> current Microlytics`);
        totals("vs baseline", nonempty(before.microlytics), nonempty(after.microlytics));
        totals("vs current ClickHouse", nonempty(after.clickhouse), nonempty(after.microlytics));
        totals("ClickHouse drift (all, baseline -> current)", before.clickhouse, after.clickhouse);
    } else {
        console.log("Hot totals and geometric mean of (after ms + 10) / (before ms + 10):");
        for (const engine of engines) totals(engine, before[engine], after[engine]);
    }
}

try {
    const args = Bun.argv.slice(2);
    const usage = "Usage: bun lab/clickbench/compare.ts [--engine] [--baseline DIR] RESULTS_DIR";
    let engineMode = false, baseline: string | undefined;
    while (args[0]?.startsWith("--")) {
        const option = args.shift();
        if (option === "--engine" && !engineMode) engineMode = true;
        else if (option === "--baseline" && baseline === undefined) {
            baseline = args.shift();
            assert(baseline && !baseline.startsWith("--"), usage);
        } else assert.fail(usage);
    }
    assert(args.length === 1, usage);
    compare(args[0], engineMode, baseline);
} catch (error) {
    console.error(`FAIL: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
}
