import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const [n, batch, clients] = Bun.argv.slice(2).map(Number);
const table = `default.microlytics_lab_${randomUUID().replaceAll("-", "")}`;
const now = () => performance.now();
const round = (x: number) => Number(x.toFixed(3));
const aborted = new AbortController();
let stage = "setup";

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => aborted.abort(new Error(signal)));
}

function sample(base = 0) {
    const stat = readFileSync("/proc/1/stat", "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" "); // starts at field 3
    const cpu_ms = (Number(fields[11]) + Number(fields[12])) * 10 - base;
    const status = readFileSync("/proc/1/status", "utf8");
    const mib = (key: string) => round(Number(status.match(new RegExp(`^${key}:\\s+(\\d+) kB`, "m"))![1]) / 1024);
    assert(Number.isFinite(cpu_ms) && cpu_ms >= 0);
    return { cpu_ms, hwm_mib: mib("VmHWM"), rss_mib: mib("VmRSS") };
}

function latency(ms: number[]) {
    ms.sort((a, b) => a - b);
    const p = (q: number) => round(ms[Math.ceil(ms.length * q) - 1]);
    return { p50: p(.5), p95: p(.95), p99: p(.99) };
}

async function request(body: string, cleanup = false) {
    const timeout = AbortSignal.timeout(30000);
    const res = await fetch("http://127.0.0.1:8123/?database=default&user=default&async_insert=0&use_query_cache=0&max_threads=2&wait_end_of_query=1&output_format_json_quote_64bit_integers=0", {
        method: "POST", body, redirect: "error",
        signal: cleanup ? timeout : AbortSignal.any([aborted.signal, timeout]),
    });
    const text = await res.text();
    if (res.status !== 200 || res.headers.has("X-ClickHouse-Exception-Code")) {
        throw new Error(`ClickHouse: ${res.status} ${text.slice(0, 200)}`);
    }
    return text;
}

async function run() {
    assert.equal(Bun.env.MICROLYTICS_CLICKHOUSE_LAB, "1",
        "set MICROLYTICS_CLICKHOUSE_LAB=1 only for an isolated test server");
    assert(Bun.argv.length === 5 && [n, batch, clients].every(x => Number.isSafeInteger(x) && x > 0) &&
        n >= 1000 && n <= 250000 && batch <= 10000 && n % batch === 0,
        "expected N BATCH CLIENTS with 1000 <= N <= 250000 divisible by BATCH <= 10000");
    const expected = Array.from({ length: 1000 }, (_, i) => ({ actor: i + 1, count: 0 }));
    const bodies = Array.from({ length: n / batch }, (_, i) => {
        const rows = Array.from({ length: batch }, (_, j) => {
            const id = i * batch + j + 1;
            const actor = 1 + id % 1000;
            expected[actor - 1].count++;
            return JSON.stringify({ id, session: id, actor, name: "click", occurred_ms: id });
        });
        return `INSERT INTO ${table} FORMAT JSONEachRow\n${rows.join("\n")}\n`;
    });
    const sql = `SELECT actor, count(*) AS count FROM ${table} GROUP BY actor ORDER BY actor FORMAT JSON`;
    async function query() {
        return JSON.parse(await request(sql)).data;
    }

    sample();
    try {
        assert.equal(await request(`CREATE TABLE ${table} (
            id UInt64, session UInt64, actor UInt64, name String, occurred_ms UInt64
        ) ENGINE = MergeTree ORDER BY (actor, occurred_ms)
        SETTINGS fsync_after_insert=1, fsync_part_directory=1`), "");
        stage = "ingest";
        const ingest: number[] = [];
        const baseline = sample().cpu_ms;
        const begin = now();
        const workers = await Promise.allSettled(Array.from({ length: Math.min(clients, bodies.length) }, async (_, client) => {
            for (let i = client; i < bodies.length; i += clients) {
                const t = now();
                assert.equal(await request(bodies[i]), "");
                ingest.push(now() - t);
            }
        }));
        const end = now();
        const ingestion = sample(baseline);
        for (const worker of workers) if (worker.status === "rejected") throw worker.reason;
        assert.equal(ingest.length, bodies.length);

        stage = "first query";
        const start = now();
        const first = await query();
        const cold = round(now() - start);
        assert.deepEqual(first, expected);
        stage = "warm queries";
        const ms: number[] = [];
        const base = sample().cpu_ms;
        for (let i = 0; i < 200; i++) {
            const t = now();
            const result = await query();
            ms.push(now() - t);
            assert.deepEqual(result, expected);
        }
        return {
            n, batch, clients, shape: "click",
            ingest: { eps: Math.round(n * 1000 / (end - begin)), latency_ms: latency(ingest), ...ingestion },
            cold: { ms: cold },
            warm: { ...sample(base), latency_ms: latency(ms) },
        };
    } finally {
        assert.equal(await request(`DROP TABLE IF EXISTS ${table} SYNC`, true), "");
    }
}

const timer = setTimeout(() => aborted.abort(new Error("benchmark deadline exceeded")), 600000);
try {
    const result = await run();
    aborted.signal.throwIfAborted();
    console.log(JSON.stringify({ ok: true, ...result }));
} catch (error) {
    console.log(JSON.stringify({ ok: false, stage, error: String(error) }));
    process.exitCode = 1;
} finally {
    clearTimeout(timer);
}
