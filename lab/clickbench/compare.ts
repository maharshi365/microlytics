import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const baseline = join(import.meta.dir, "baselines", "100k-2e0dd72");
const queries = Array.from({ length: 43 }, (_, i) => `Q${i + 1}`);
const engines = ["microlytics", "clickhouse"] as const;

function readRun(dir: string, label: string) {
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    const { seconds, summary } = JSON.parse(readFileSync(join(dir, "timings.json"), "utf8"));
    assert(manifest.dirty === false && /^[a-f0-9]{40}$/.test(manifest.revision), `${label}: need a clean source revision`);
    assert(manifest.verified === true, `${label}: run not verified`);
    const hot = { microlytics: [] as number[], clickhouse: [] as number[] };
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
            hot[engine].push(Math.min(trials[1], trials[2]) * 1000);
        }
        assert(Object.keys(times).length === queries.length, `${label}: unexpected ${engine} query IDs`);
    }
    return { manifest, summary, hot };
}

function compare(dir: string) {
    const before = readRun(baseline, "baseline");
    const after = readRun(dir, "current");
    const marker = readFileSync(join(dir, "VERIFIED"), "utf8").trim();
    assert(marker === after.manifest.revision, "VERIFIED does not match the current manifest revision");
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

    console.log(`Verified 100k local comparison: ${before.manifest.revision} -> ${after.manifest.revision}`);
    console.log("Microlytics hot ms = min(tries 2, 3). Ratios = after/before; >1 is slower.");
    console.log("Query      Before       After      Ratio");
    let faster = 0, slower = 0, flagged = 0;
    for (const [i, q] of queries.entries()) {
        const a = before.hot.microlytics[i], b = after.hot.microlytics[i];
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
    console.log("Hot totals and geometric mean of (after ms + 10) / (before ms + 10):");
    for (const engine of engines) {
        const a = before.hot[engine], b = after.hot[engine];
        const logs = b.map((ms, i) => Math.log(ms + 10) - Math.log(a[i] + 10));
        console.log(`${engine}: ${sum(a).toFixed(3)} -> ${sum(b).toFixed(3)} ms; ` +
            `geomean ${Math.exp(sum(logs) / queries.length).toFixed(6)}`);
    }
    console.log("Single runs with OS caches retained. ClickHouse drift can indicate noise. Flags need confirmation.");
}

try {
    assert(Bun.argv.length === 3, "Usage: bun lab/clickbench/compare.ts RESULTS_DIR");
    compare(Bun.argv[2]);
} catch (error) {
    console.error(`FAIL: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
}
