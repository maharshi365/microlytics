import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const [n, batch, clients] = Bun.argv.slice(2).map(Number);
const format = Bun.argv[5] ?? "rows";
const sessionLength = Number(Bun.argv[6] ?? 1);
const actorCount = Number(process.env.MICROLYTICS_LAB_ACTORS ?? 1000);
assert(Number.isSafeInteger(actorCount) && actorCount >= 1 && actorCount <= 20000);
const projects = Number(Bun.argv[7] ?? 1);
const projected = Bun.env.MICROLYTICS_LAB_PROJECTION === "1";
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

// ClickHouse Native over HTTP: one block, four named UInt64 columns.
function nativeBlock(columns: Record<string, number[]>) {
    const header = [4];
    for (let n = batch; ; n >>>= 7) {
        header.push((n & 127) | (n >= 128 ? 128 : 0));
        if (n < 128) break;
    }
    const parts = [Buffer.from(header)];
    for (const [name, values] of Object.entries(columns)) {
        parts.push(Buffer.from([name.length]), Buffer.from(name), Buffer.from("\x06UInt64"));
        const data = Buffer.alloc(batch * 8);
        // All generated values fit in 32 bits. The high word stays zero.
        for (let i = 0; i < batch; i++) data.writeUInt32LE(values[i], i * 8);
        parts.push(data);
    }
    return Buffer.concat(parts);
}

async function request(body: string | Uint8Array, cleanup = false, query = "") {
    const timeout = AbortSignal.timeout(30000);
    const res = await fetch("http://127.0.0.1:8123/?database=default&user=default&async_insert=0&use_query_cache=0&max_threads=2&wait_end_of_query=1&output_format_json_quote_64bit_integers=0" + query, {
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
    assert(Bun.argv.length <= 8 && [n, batch, clients, sessionLength, projects].every(x => Number.isSafeInteger(x) && x > 0) &&
        n >= 1000 && projects <= 16 && ((n <= 10000000 && n * projects <= 16000000) ||
            (projects === 1 && format !== "rows" && sessionLength >= 10 && n <= 50000000)) &&
        clients * projects <= 64 && batch <= 10000 && n % batch === 0 &&
        (format === "rows" || format === "columns" || format === "native"),
        "expected N BATCH CLIENTS [rows|columns|native] [SESSION_LENGTH] [PROJECTS], 1000 <= N <= 10000000 divisible by BATCH <= 10000, " +
        "at most 16M total; one column project with >=10 events/session permits 50M events");
    const tables = Array.from({ length: projects }, (_, i) => i ? `${table}_${i}` : table);
    const insert = format === "rows" ? "FORMAT JSONEachRow" :
        `(id, session, actor, occurred_ms) FORMAT ${format === "native" ? "Native" : "JSONColumns"}`;
    const expected = Array.from({ length: actorCount }, (_, i) => ({ actor: i + 1, count: 0 }));
    const bodies = Array.from({ length: n / batch }, (_, i) => {
        const rows = Array.from({ length: batch }, (_, j) => {
            const id = i * batch + j + 1;
            const session = 1 + Math.floor((id - 1) / sessionLength);
            const actor = 1 + session % actorCount;
            expected[actor - 1].count++;
            return { id, session, actor, name: "click", occurred_ms: id };
        });
        if (format !== "rows") {
            const id = rows.map(r => r.id);
            const columns = { id, session: rows.map(r => r.session), actor: rows.map(r => r.actor), occurred_ms: id };
            return format === "native" ? nativeBlock(columns) : JSON.stringify(columns);
        }
        return rows.map(r => JSON.stringify(r)).join("\n") + "\n";
    });
    const sql = `SELECT actor, count(*) AS count FROM ${table} GROUP BY actor ORDER BY actor`;
    const settings = projected ? ` SETTINGS force_optimize_projection_name='by_actor', log_comment='${table}'` : "";
    async function query(statement = sql + settings) {
        return JSON.parse(await request(statement + " FORMAT JSON")).data;
    }
    async function benchmark(statement: string, expectedRows: object[]) {
        const times: number[] = [];
        for (let i = 0; i < 200; i++) {
            const t = now();
            const result = await query(statement);
            times.push(now() - t);
            assert.deepEqual(result, expectedRows);
        }
        return times;
    }

    sample();
    try {
        for (const target of tables) assert.equal(await request(`CREATE TABLE ${target} (
            id UInt64, session UInt64, actor UInt64, name String DEFAULT 'click', occurred_ms UInt64
            ${projected ? ", PROJECTION by_actor (SELECT actor, count(*) GROUP BY actor)" : ""}
        ) ENGINE = MergeTree ORDER BY (actor, occurred_ms)
        SETTINGS fsync_after_insert=1, fsync_part_directory=1`), "");
        stage = "ingest";
        const ingest: number[] = [];
        const baseline = sample().cpu_ms;
        const begin = now();
        const workers = await Promise.allSettled(tables.flatMap(target => Array.from({ length: Math.min(clients, bodies.length) }, async (_, client) => {
            const query = "&query=" + encodeURIComponent(`INSERT INTO ${target} ${insert}`);
            for (let i = client; i < bodies.length; i += clients) {
                const t = now();
                assert.equal(await request(bodies[i], false, query), "");
                ingest.push(now() - t);
            }
        })));
        const end = now();
        const ingestion = sample(baseline);
        for (const worker of workers) if (worker.status === "rejected") throw worker.reason;
        assert.equal(ingest.length, bodies.length * projects);

        stage = "first query";
        const start = now();
        const first = await query();
        const cold = round(now() - start);
        const groups = expected.filter(r => r.count);
        assert.deepEqual(first, groups);
        stage = "warm queries";
        const base = sample().cpu_ms;
        const ms = await benchmark(sql + settings, groups);
        const warm = { ...sample(base), latency_ms: latency(ms) };
        let filtered, top10, distinct, window;
        if (process.env.MICROLYTICS_LAB_GROUPING === "1") {
            stage = "name-filtered grouping";
            const direct = sql.replace(" GROUP BY", " WHERE name = 'click' GROUP BY");
            filtered = latency(await benchmark(direct, groups));
            stage = "top 10 actors";
            const top = groups.filter(r => r.count >= 2).sort((a, b) => b.count - a.count || a.actor - b.actor).slice(0, 10);
            top10 = latency(await benchmark(`SELECT actor, count(*) AS count FROM ${table}
                GROUP BY actor HAVING count(*) >= 2 ORDER BY count(*) DESC, actor ASC LIMIT 10`, top));
            stage = "distinct actors";
            distinct = latency(await benchmark(`SELECT count(DISTINCT actor) AS count FROM ${table}`, [{ count: groups.length }]));
            stage = "one percent time window";
            const startMs = Math.floor(n * 0.47) + 13;
            const endMs = startMs + Math.floor(n / 100);
            const within = expected.map(({ actor }) => ({ actor, count: 0 }));
            for (let id = startMs; id < endMs; id++) within[Math.ceil(id / sessionLength) % actorCount].count++;
            window = latency(await benchmark(sql.replace(" GROUP BY",
                ` WHERE occurred_ms >= ${startMs} AND occurred_ms < ${endMs} GROUP BY`), within.filter(r => r.count)));
        }
        let projection;
        if (projected) {
            stage = "verify projection";
            await request("SYSTEM FLUSH LOGS");
            const [usage] = await query(`SELECT count() AS queries,
                countIf(arrayExists(p -> p IN ('by_actor', '${table}.by_actor'), projections)) AS selected
                FROM system.query_log WHERE type = 'QueryFinish' AND log_comment = '${table}'`);
            assert.deepEqual(usage, { queries: 201, selected: 201 });
            projection = { name: "by_actor", ...usage };
        }
        stage = "verify IDs";
        for (const target of tables) {
            const integrity = await request(`SELECT count(), uniqExact(id), countIf(
                id < 1 OR id > ${n} OR session != intDiv(id - 1, ${sessionLength}) + 1 OR
                actor != session % ${actorCount} + 1 OR occurred_ms != id OR name != 'click') FROM ${target}`);
            assert.equal(integrity.trim(), `${n}\t${n}\t0`);
        }
        return {
            n, batch, clients, projects, total_events: n * projects, format, sessionLength, shape: "click", elapsed_ms: round(end - begin),
            payload_bytes: projects * bodies.reduce((sum, body) => sum + body.length, 0),
            ingest: { eps: Math.round(n * projects * 1000 / (end - begin)), latency_ms: latency(ingest), ...ingestion },
            cold: { ms: cold },
            actorCount, warm, filtered, top10, distinct, window, projection,
        };
    } finally {
        for (const target of tables) assert.equal(await request(`DROP TABLE IF EXISTS ${target} SYNC`, true), "");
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
