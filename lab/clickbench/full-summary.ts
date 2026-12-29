import assert from "node:assert/strict";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verificationRecord } from "./full-verification";

const queries = Array.from({ length: 43 }, (_, i) => `Q${i + 1}`);
const offsetMs = 10;
type Trials = [number, number, number];

function readTrials(path: string): Record<string, Trials> {
    const lines = readFileSync(path, "utf8").replaceAll("\r\n", "\n").split("\n");
    if (lines.at(-1) === "") lines.pop();
    const times = new Map<string, number>();
    for (const [i, line] of lines.entries()) {
        const match = /^(Q[1-9]\d*),([123]),(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.exec(line);
        const label = `${path}:${i + 1}`;
        assert(match && queries.includes(match[1]), `${label}: invalid trial: ${line}`);
        const key = `${match[1]},${match[2]}`;
        const seconds = Number(match[3]);
        assert(seconds > 0 && Number.isFinite(seconds * 1000), `${label}: invalid seconds for ${key}: ${match[3]}`);
        assert(!times.has(key), `${label}: duplicate trial ${key}`);
        times.set(key, seconds);
    }
    function trial(key: string) {
        const seconds = times.get(key);
        assert(seconds !== undefined, `${path}: missing trial ${key}`);
        return seconds;
    }
    const results: Record<string, Trials> = {};
    for (const q of queries) results[q] = [trial(`${q},1`), trial(`${q},2`), trial(`${q},3`)];
    return results;
}

function summarize(dir: string) {
    const marker = join(dir, "VERIFIED");
    assert(statSync(marker, { throwIfNoEntry: false })?.isFile(), `Both engines must be verified; missing file ${marker}`);
    const seconds = {
        clickhouse: readTrials(join(dir, "clickhouse.log")),
        microlytics: readTrials(join(dir, "microlytics.log")),
    };
    const wins = {
        first: { clickhouse: 0, microlytics: 0, ties: 0 },
        hot: { clickhouse: 0, microlytics: 0, ties: 0 },
    };
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    assert(manifest.verified && readFileSync(marker, "utf8").trim() === manifest.revision, "Invalid VERIFIED marker");
    for (const name of Object.keys(seconds)) {
        const info = manifest.engines?.[name];
        assert(info?.verified === true && info.exitCode === 0, `${name}: unverified run`);
    }
    const record = verificationRecord(dir, manifest.microlyticsPath);
    if (manifest.runtime) {
        assert.deepEqual(JSON.parse(readFileSync(join(dir, "verification.json"), "utf8")), record, "Invalid verification.json");
    }
    const empty = record.emptyResultQueriesOnBothEngines;
    const baseline = `${manifest.runtime ?? "docker"} ${manifest.microlyticsPath ?? "preloaded Relation"} ` +
        `(${manifest.rows} rows, 43 queries); no true cold caches; no ranking.`;
    const method = "First = try 1 after process restart; hot = min(tries 2, 3). Lower time wins.";
    const ratio = `ClickBench official pairwise hot ratio: geometric mean of (Microlytics ms + ${offsetMs}) / (ClickHouse ms + ${offsetMs})`;
    const row = (id: string, cells: string[]) => [id.padEnd(5), ...cells.map(cell => cell.padStart(12))].join(" ");
    const lines = [
        baseline, method, `Matched empty queries: ${empty.join(", ") || "none"}`,
        "                ClickHouse (ms)          Microlytics (ms)",
        row("ID", ["first", "hot", "first", "hot"]),
    ];
    let logSum = 0;
    function timings([first, second, third]: Trials) {
        return { first: first * 1000, hot: Math.min(second, third) * 1000 };
    }
    for (const q of queries) {
        const ch = timings(seconds.clickhouse[q]);
        const ml = timings(seconds.microlytics[q]);
        for (const phase of ["first", "hot"] as const) {
            const winner = ch[phase] < ml[phase] ? "clickhouse" : ml[phase] < ch[phase] ? "microlytics" : "ties";
            wins[phase][winner]++;
        }
        logSum += Math.log(ml.hot + offsetMs) - Math.log(ch.hot + offsetMs);
        lines.push(row(q, [ch.first, ch.hot, ml.first, ml.hot].map(ms => ms.toFixed(3))));
    }
    const hotRatio = Math.exp(logSum / queries.length);
    for (const [phase, counts] of Object.entries(wins)) {
        lines.push(`${phase} wins: ClickHouse ${counts.clickhouse}, Microlytics ${counts.microlytics}, ties ${counts.ties}`);
    }
    lines.push(`${ratio} = ${hotRatio.toFixed(6)} (<1 favors Microlytics).`);
    const summary = { baseline, method, queries: queries.length, ratio, offsetMs, hotRatio, empty };
    for (const phase of ["first", "hot"] as const) {
        for (const ids of [queries, queries.filter(q => !empty.includes(q))]) {
            if (!ids.length) continue;
            const times = (engine: keyof typeof seconds) => ids.map(q => timings(seconds[engine][q])[phase]);
            const ch = times("clickhouse"), ml = times("microlytics");
            const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
            const mean = Math.exp(sum(ml.map((ms, i) => Math.log(ms + offsetMs) - Math.log(ch[i] + offsetMs))) / ids.length);
            lines.push(`${phase} ${ids === queries ? "all" : "nonempty"} (${ids.length}): ClickHouse ${sum(ch).toFixed(3)} ms, ` +
                `Microlytics ${sum(ml).toFixed(3)} ms, geomean ${mean.toFixed(6)}`);
            if (!empty.length) break;
        }
    }
    writeFileSync(join(dir, "timings.json"), JSON.stringify({ summary, wins, seconds }, null, 2) + "\n");
    console.log(lines.join("\n"));
}

try {
    assert(Bun.argv.length === 3, "Usage: bun lab/clickbench/full-summary.ts RESULTS_DIR");
    summarize(Bun.argv[2]);
} catch (error) {
    console.error(`FAIL: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
}
