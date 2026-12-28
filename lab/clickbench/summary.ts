import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

function median(values: number[]) {
    const sorted = values.toSorted((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function stats(values: number[], digits: number) {
    const format = (n: number) => n.toFixed(digits);
    return `${format(median(values))} [${format(Math.min(...values))}, ${format(Math.max(...values))}]`;
}

function parseRun(block: string, queries: string[], label: string) {
    function field(pattern: RegExp, name: string) {
        const matches = [...block.matchAll(pattern)];
        assert(matches.length === 1, `${label}: expected one ${name}, found ${matches.length}`);
        return matches[0];
    }
    function positive(text: string, name: string) {
        const n = Number(text);
        assert(Number.isFinite(n) && n > 0, `${label}: invalid ${name}: ${text}`);
        return n;
    }
    const failure = block.match(/^FAILED:.*$/m);
    const failedTrials = block.match(/^Q\d+,\d+,null$/gm);
    if (failure || failedTrials) {
        const reason = block.match(/^AssertionError: .+$/m);
        throw new Error(`${label}: ${[failedTrials?.join("; "), reason?.[0], failure?.[0]].filter(Boolean).join("; ")}`);
    }
    const load = field(/^Durable HTTP load: ([\d.]+) s \((\d+) batches, (\d+) bytes\)$/gm, "durable load");
    const driver = field(/^Driver load including setup: ([\d.]+)$/gm, "driver load");
    const storage = field(/^Storage files \(bytes\): (\d+)$/gm, "storage size");
    const trials = new Map<string, number>();
    for (const line of block.split("\n")) {
        if (!line.startsWith("Q")) continue;
        const match = /^(Q\d+),([123]),([\d.]+)$/.exec(line);
        assert(match && queries.includes(match[1]), `${label}: invalid trial: ${line}`);
        const key = `${match[1]},${match[2]}`;
        assert(!trials.has(key), `${label}: duplicate trial ${key}`);
        trials.set(key, positive(match[3], key) * 1000);
    }
    function time(query: string, attempt: number) {
        const key = `${query},${attempt}`;
        const value = trials.get(key);
        assert(value !== undefined, `${label}: missing trial ${key}`);
        return value;
    }
    for (const query of queries) {
        for (const attempt of [1, 2, 3]) time(query, attempt);
    }
    const verified = field(/^Verified\b.*$/gm, "verification line")[0];
    const numeric = queries.includes("Q4");
    const match = /^Verified all (\d+) trials: (\d+) rows, (\d+) distinct users(?:, Q2 matched (\d+), Q8 groups (\d+), Q20 matched (\d+))?$/.exec(verified);
    assert(match && numeric === (match[4] !== undefined), `${label}: invalid verification for ${queries.join(", ")}: ${verified}`);
    const [, count, rows, distinct, matched, groups, hits] = match.map(Number);
    assert(count === trials.size, `${label}: verified ${count} trials, expected ${trials.size}`);
    assert(Number.isSafeInteger(rows) && rows > 0 && Number(load[2]) === Math.ceil(rows / 10000) &&
        Number(load[3]) === rows * (numeric ? 24 : 8), `${label}: ${rows} rows inconsistent with ${load[2]} batches, ${load[3]} bytes`);
    assert(distinct > 0 && distinct <= rows, `${label}: invalid distinct users: ${distinct}`);
    if (numeric) {
        assert(matched <= rows && groups <= matched && (groups === 0) === (matched === 0) && hits <= rows,
            `${label}: invalid numeric totals: ${verified}`);
    }
    return {
        count, time, totals: verified.split(": ")[1], input: `${load[2]} batches, ${load[3]} input bytes`,
        durable: positive(load[1], "durable load"),
        driver: positive(driver[1], "driver load"),
        storage: positive(storage[1], "storage size"),
    };
}

function summarize(path: string) {
    const log = readFileSync(path, "utf8").replaceAll("\r\n", "\n");
    const [preamble, ...blocks] = log.split(/^Round /m);
    const failure = preamble.match(/^FAILED:.*$/m);
    assert(!failure, failure?.[0]);
    assert(blocks.length, "no rounds found");
    const runs = new Map<string, ReturnType<typeof parseRun>>();
    let rounds = 0;
    let queries: string[] = [];
    let baseline: ReturnType<typeof parseRun> | undefined;
    let verified = 0;
    for (const block of blocks) {
        const header = /^(\d+)\/(\d+) (clickhouse|microlytics): (Q\d+(?:, *Q\d+)*) \(/.exec(block);
        assert(header, `invalid round header: ${block.split("\n")[0]}`);
        const [, round, total, engine, list] = header;
        const label = `Round ${round} ${engine}`;
        rounds ||= Number(total);
        assert(Number(total) === rounds && Number(round) >= 1 && Number(round) <= rounds, `${label}: invalid round or total`);
        assert(!runs.has(label), `${label}: duplicate run`);
        const names = list.split(/, */);
        if (!queries.length) {
            queries = names;
            const profiles = ["Q1,Q5,Q16", "Q1,Q2,Q3,Q4,Q8,Q20", "Q1,Q2,Q3,Q4,Q5,Q8,Q16,Q20"];
            assert(profiles.includes(queries.join(",")), `${label}: unknown query profile: ${list}`);
        }
        assert(new Set(names).size === queries.length && names.length === queries.length &&
            queries.every(q => names.includes(q)), `${label}: duplicate or inconsistent query list`);
        const run = parseRun(block, queries, label);
        baseline ??= run;
        assert(run.totals === baseline.totals, `${label}: got ${run.totals}; expected ${baseline.totals}`);
        verified += run.count;
        runs.set(label, run);
    }
    function engineRuns(engine: string) {
        const result = [];
        for (let i = 1; i <= rounds; i++) {
            const label = `Round ${i} ${engine}`;
            const run = runs.get(label);
            assert(run, `missing ${label}`);
            result.push(run);
        }
        return result;
    }
    const engines = { clickhouse: engineRuns("clickhouse"), microlytics: engineRuns("microlytics") };
    assert(baseline);
    const completion = log.match(/^Completed\b.*$/gm) ?? [];
    const numeric = queries.includes("Q4");
    if (numeric || completion.length) {
        assert(completion.length === 1 && log.trimEnd().endsWith(`\nCompleted ${rounds} verified paired rounds.`),
            `missing or invalid completion for ${rounds} verified paired rounds`);
    }
    const checks = [
        `${path} — PASS: ${verified}/${rounds * 2 * queries.length * 3} trials verified across both engines, ${rounds} paired rounds`,
        `Coverage: ${queries.length}/43 ClickBench query IDs verified: ${queries.join(", ")}`,
        `Verified totals: ${baseline.totals}; ${baseline.input}`,
        ...preamble.match(/^Scan subset: .+$/gm) ?? [],
    ];
    if (numeric) checks.push("Q4 adjusted: ClickHouse AVG(toInt128(UserID)) avoids Int64 overflow in AVG(UserID) on 25.8.");
    const lines = [
        `${path} — ${baseline.totals}`,
        "Median [min, max]. Try 1 after restart (OS cache retained); warm = pooled tries 2 and 3.",
    ];
    for (const [engine, runs] of Object.entries(engines)) {
        lines.push(`${engine}: durable HTTP load (s) ${stats(runs.map(r => r.durable), 6)}; ` +
            `driver including setup (s) ${stats(runs.map(r => r.driver), 4)}; storage (bytes) ${stats(runs.map(r => r.storage), 1)}`);
    }
    lines.push("Query\tEngine\tRestart (ms)\tWarm (ms)\tWarm wins/rounds (lower round median; ties excluded from wins)");
    for (const query of queries) {
        const warm = (run: ReturnType<typeof parseRun>) => [run.time(query, 2), run.time(query, 3)];
        // Compare the two-try sums in whole nanoseconds so equal medians stay tied.
        const total = (run: ReturnType<typeof parseRun>) => warm(run).reduce((sum, ms) => sum + Math.round(ms * 1e6), 0);
        for (const [engine, runs] of Object.entries(engines)) {
            const other = engine === "clickhouse" ? engines.microlytics : engines.clickhouse;
            const wins = runs.filter((run, i) => total(run) < total(other[i])).length;
            lines.push(`${query}\t${engine}\t${stats(runs.map(r => r.time(query, 1)), 6)}\t` +
                `${stats(runs.flatMap(warm), 6)}\t${wins}/${rounds}`);
        }
    }
    return { checks: checks.join("\n"), performance: lines.join("\n") };
}

const paths = Bun.argv.slice(2);
if (!paths.length) {
    console.error("Usage: bun lab/clickbench/summary.ts <log> [more logs]");
    process.exit(1);
}
const reports = [];
for (const path of paths) {
    try {
        const report = summarize(path);
        console.log(report.checks + "\n");
        reports.push(report.performance);
    } catch (error) {
        console.error(`FAIL: ${path}: ${error instanceof Error ? error.message : error}`);
        process.exitCode = 1;
    }
}
for (const report of reports) console.log(report + "\n");
