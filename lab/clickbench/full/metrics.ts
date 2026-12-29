import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

function count(value: unknown, name: string) {
    assert((typeof value === "string" && /^\d+$/.test(value)) || typeof value === "number", `Missing ${name}`);
    const n = Number(value);
    assert(Number.isSafeInteger(n) && n >= 0, `Invalid ${name}`);
    return n;
}

export function parseProcess(stat: string, io: string, status: string) {
    // Field 2 (comm) can contain spaces and closing parentheses. Index from field 3.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const counters = (text: string) => Object.fromEntries([...text.matchAll(/^(\w+):\s+(\d+)(?: kB)?$/gm)]
        .map(([, key, value]) => [key, value]));
    const bytes = counters(io), memory = counters(status);
    return {
        pid: count(stat.split(" ", 1)[0], "pid"), startTicks: count(fields[19], "starttime"),
        userTicks: count(fields[11], "utime"), systemTicks: count(fields[12], "stime"),
        minorFaults: count(fields[7], "minflt"), majorFaults: count(fields[9], "majflt"),
        readBytes: count(bytes.read_bytes, "read_bytes"), writeBytes: count(bytes.write_bytes, "write_bytes"),
        rchar: count(bytes.rchar, "rchar"), wchar: count(bytes.wchar, "wchar"),
        rssKiB: count(memory.VmRSS, "VmRSS"), hwmKiB: count(memory.VmHWM, "VmHWM"),
        threads: count(fields[17], "num_threads"),
    };
}

function snapshot() {
    const pid = count(readFileSync("server.pid", "utf8").trim(), "server.pid");
    const read = (name: string) => readFileSync(`/proc/${pid}/${name}`, "utf8");
    const data = parseProcess(read("stat"), read("io"), read("status"));
    assert.equal(data.pid, pid);
    return data;
}

const cumulative = ["userTicks", "systemTicks", "minorFaults", "majorFaults", "readBytes", "writeBytes", "rchar", "wchar"] as const;
const gauges = ["rssKiB", "hwmKiB", "threads"] as const;
type Snapshot = ReturnType<typeof parseProcess>;

export function serverMetrics(before: Snapshot, after: Snapshot) {
    assert(before.pid === after.pid && before.startTicks === after.startTicks, "Server changed during query");
    const delta = Object.fromEntries(cumulative.map(key => [key, count(after[key] - before[key], key)]));
    const values = (s: Snapshot) => ({ rssKiB: s.rssKiB, hwmKiB: s.hwmKiB, threads: s.threads });
    return { pid: before.pid, startTicks: before.startTicks, delta, before: values(before), after: values(after) };
}

export function summary(header: string | null) {
    assert(header, "Missing X-ClickHouse-Summary");
    return clickhouseCounters(JSON.parse(header));
}

function clickhouseCounters(data: Record<string, unknown>) {
    const fields = ["read_rows", "read_bytes", "elapsed_ns"];
    for (const key of ["written_rows", "written_bytes", "total_rows_to_read", "result_rows", "result_bytes", "memory_usage"]) {
        if (key in data) fields.push(key);
    }
    return Object.fromEntries(fields.map(key => [key, count(data[key], key)]));
}

export function prepareTrial(id: number, clickhouse: boolean) {
    const dir = process.env.BENCH_RESULTS!;
    const attempt = count(process.env.BENCH_ATTEMPT, "attempt");
    assert(id === Number(process.env.BENCH_QUERY_ID) && attempt >= 1 && attempt <= 3, "Driver trial mismatch");
    const before = snapshot();
    return (startEpochMs: number, endEpochMs: number, seconds: number, response: Response, text: string) => {
        const server = serverMetrics(before, snapshot());
        const record = {
            query: `Q${id}`, attempt, startEpochMs, endEpochMs, seconds: Number(seconds.toFixed(9)),
            resultBytes: Buffer.byteLength(text), server,
            clickhouse: clickhouse ? summary(response.headers.get("x-clickhouse-summary")) : undefined,
        };
        return (resultRows: number) => appendFileSync(join(dir, "metrics.jsonl"), JSON.stringify({ ...record, resultRows }) + "\n");
    };
}

function records(dir: string, file: string) {
    const lines = readFileSync(join(dir, file), "utf8").split("\n");
    assert(lines.pop() === "" && lines.length === 129, `${file}: expected 129 complete records`);
    return lines;
}

export function validateMetrics(dir: string, engine: string, csv: string[]) {
    assert.equal(csv.length, 129);
    const trace = engine === "microlytics" ? records(dir, "engine-trace.jsonl") : undefined;
    let end = 0, previous = "";
    for (const [i, line] of records(dir, "metrics.jsonl").entries()) {
        const trial = JSON.parse(line);
        const query = `Q${Math.floor(i / 3) + 1}`, attempt = i % 3 + 1;
        const label = `${engine} ${query} try ${attempt}`;
        const [q, n, seconds] = csv[i].split(",");
        assert(q === query && Number(n) === attempt && trial.query === query && trial.attempt === attempt &&
            trial.seconds > 0 && trial.seconds === Number(seconds), `${label}: timing mismatch`);
        for (const key of ["startEpochMs", "endEpochMs", "resultBytes", "resultRows"]) count(trial[key], key);
        assert(trial.startEpochMs > 0 && trial.startEpochMs >= end && trial.endEpochMs >= trial.startEpochMs,
            `${label}: invalid wall interval`);
        end = trial.endEpochMs;
        const server = trial.server;
        const identity = `${count(server.pid, "pid")}:${count(server.startTicks, "startTicks")}`;
        assert((attempt === 1) === (identity !== previous), `${label}: unexpected server restart pattern`);
        previous = identity;
        for (const key of cumulative) count(server.delta[key], key);
        for (const key of gauges) {
            count(server.before[key], key);
            count(server.after[key], key);
        }
        if (trace) {
            const entry = JSON.parse(trace[i]);
            assert(`Q${entry.query_id}` === query && entry.ordinal === attempt && entry.rows_returned === trial.resultRows,
                `${label}: engine trace mismatch`);
            for (const key of ["elapsed_ns", "page_cache_hits", "page_cache_misses", "bytes_read", "bounds_read",
                "batches_visited", "batches_skipped"]) count(entry[key], key);
        } else {
            clickhouseCounters(trial.clickhouse);
        }
    }
}
