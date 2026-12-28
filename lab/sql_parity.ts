import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";

const seed = Number(Bun.argv[2] ?? 42);
assert(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff);
let state = seed;
function random(limit: number) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * limit);
}

const batches = 72;
const batchSize = 192;
const epoch = 1750000000000;
const minute = 60000;
const env = {
    PATH: Bun.env.PATH,
    MICROLYTICS_TOKEN: randomUUID(),
    MICROLYTICS_WRITE_TOKEN: randomUUID(),
    MICROLYTICS_BINARY_WRITES: Bun.env.MICROLYTICS_BINARY_WRITES ?? "0",
    MICROLYTICS_COMPACT_MS: "0",
};
const aborted = new AbortController();
let child: Bun.Subprocess | undefined;
let port: number;

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
        aborted.abort(new Error(signal));
        child?.kill("SIGKILL");
    });
}

async function request(path: string, data?: object) {
    const token = path === "events" ? env.MICROLYTICS_WRITE_TOKEN : env.MICROLYTICS_TOKEN;
    const body = JSON.stringify(data);
    if (body) assert(Buffer.byteLength(body) <= (path === "sql" ? 4096 : 65536), `${path}: request too large`);
    const response = await fetch(`http://127.0.0.1:${port}/v1/${path}`, {
        method: body ? "POST" : "GET", body, redirect: "error", keepalive: false,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        signal: AbortSignal.any([aborted.signal, AbortSignal.timeout(30000)]),
    });
    const chunks: Uint8Array[] = [];
    let length = 0;
    for await (const chunk of response.body!) {
        length += chunk.byteLength;
        assert(length <= 1024 * 1024, `${path}: response too large`);
        chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString();
    assert.equal(response.status, 200, `${path}: ${response.status} ${text.slice(0, 256)} ${path === "sql" ? body : ""}`);
    return JSON.parse(text);
}

async function start(dir: string) {
    aborted.signal.throwIfAborted();
    const socket = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    port = socket.port;
    socket.stop(true);
    child = Bun.spawn(["microlytics", "serve", dir, "1", "1", String(port)], {
        env, stdin: "ignore", stdout: 2, stderr: "inherit",
    });
    const deadline = performance.now() + 15000;
    while (true) {
        aborted.signal.throwIfAborted();
        assert(child.exitCode === null && !child.signalCode, "server exited during startup");
        try {
            assert.deepEqual(await request("scope"), { project: 1, environment: 1 });
            return;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ECONNREFUSED" || performance.now() >= deadline) throw error;
            await Bun.sleep(50);
        }
    }
}

async function stop() {
    if (!child) return;
    const server = child;
    server.kill("SIGKILL");
    await server.exited;
    child = undefined;
    assert.equal(server.signalCode, "SIGKILL", `unexpected server exit: ${server.exitCode}`);
}

async function ingest(db: Database) {
    db.run("CREATE TABLE events (id INTEGER PRIMARY KEY, actor INTEGER, session INTEGER, occurred_ms INTEGER, name TEXT)");
    const insert = db.prepare("INSERT INTO events VALUES (?, ?, ?, ?, ?)");
    for (let batch = 0; batch < batches; batch++) {
        const events = [];
        for (let i = 0; i < batchSize; i++) {
            const id = batch * batchSize + i + 1;
            const actor = random(5) === 0 ? 1 + random(16) : 17 + random(944);
            const session = (1 + Math.floor(batch / 10)) * 1000 + actor;
            const roll = random(100);
            const name = roll < 62 ? "view" : roll < 84 ? "checkout" : roll < 96 ? "cart" : "purchase";
            // Late arrivals in the unsealed tail overlap the first block.
            const late = batch >= 12 && random(12) === 0 ? 12 : 0;
            const occurred_ms = epoch + (batch - late) * minute + (i === 0 ? 0 : random(minute));
            events.push({ id, actor, session, occurred_ms, name });
            insert.run(id, actor, session, occurred_ms, name);
        }
        const receipt = await request("events", { events });
        assert.equal(receipt.accepted, batchSize);
        assert.equal(receipt.sequence, batch + 1);
    }
}

function group(where = "") {
    return `SELECT actor, count(*) FROM events${where ? ` WHERE ${where}` : ""} GROUP BY actor`;
}

function join(left: string, right: string) {
    return "SELECT a.actor, count(*) FROM events a JOIN events b ON a.actor = b.actor " +
        `WHERE a.name = '${left}' AND b.name = '${right}' GROUP BY a.actor`;
}

const filters = [
    "",
    "name = 'view'",
    "name = 'checkout'",
    "actor = 1",
    "actor = 123",
    "actor = 99999",
    "name = 'view' AND actor IN (1,2,123,99999)",
    `name = 'purchase' AND occurred_ms >= ${epoch} AND occurred_ms < ${epoch + minute}`,
    `name = 'checkout' AND actor IN (1,2,99999) AND occurred_ms >= ${epoch + 52 * minute} AND occurred_ms < ${epoch + 64 * minute}`,
    `occurred_ms >= ${epoch + 64 * minute} AND occurred_ms < ${epoch + batches * minute}`,
];

const queries = [
    ...filters.map(group),
    join("view", "purchase"),
    join("checkout", "purchase"),
    join("purchase", "view"),
    join("view", "missing"),
];

type Group = { actor: number; count: number };
const byActor = (a: Group, b: Group) => a.actor - b.actor;

async function compare(db: Database, phase: string, sql: string, expectedSequence: number) {
    const begin = performance.now();
    const result = await request("sql", { sql });
    const http_ms = performance.now() - begin;
    const reference = performance.now();
    const rows = db.prepare(sql).values() as [number, number][];
    const sqlite_ms = performance.now() - reference;
    const expected = rows.map(([actor, count]) => ({ actor, count }));
    const { groups, scanned, bytes_supplied, blocks_skipped, sequence } = result;
    assert.equal(sequence, expectedSequence, `${phase}: ${sql}`);
    for (const value of [scanned, bytes_supplied, blocks_skipped]) {
        assert(Number.isSafeInteger(value) && value >= 0, `${phase}: invalid counters for ${sql}`);
    }
    if (!sql.includes(" ORDER BY ")) {
        groups.sort(byActor);
        expected.sort(byActor);
    }
    assert.deepEqual(groups, expected, `${phase}: ${sql}`);
    return {
        seed, phase, sql, http_ms, sqlite_ms, groups: groups.length,
        matches: expected.reduce((total, row) => total + row.count, 0),
        scanned, bytes_supplied, blocks_skipped, sequence,
    };
}

function percentiles(samples: number[]) {
    samples.sort((a, b) => a - b);
    const at = (p: number) => samples[Math.ceil(samples.length * p) - 1];
    return { p50: at(0.5), p95: at(0.95) };
}

async function verifyIndex(db: Database, phase: string, sequence: number) {
    const lookups = [group("actor = 1"), group("actor = 99999"), group("actor IN (1,2,123,99999)")];
    for (const sql of lookups) {
        const warmup = await compare(db, phase, sql, sequence);
        const http: number[] = [];
        const sqlite: number[] = [];
        for (let i = 0; i < 21; i++) {
            const sample = await compare(db, phase, sql, sequence);
            assert.equal(sample.scanned, 0, `${phase}: warm scan ${i + 1}: ${sql}`);
            assert.equal(sample.bytes_supplied, 0, `${phase}: warm read ${i + 1}: ${sql}`);
            http.push(sample.http_ms);
            sqlite.push(sample.sqlite_ms);
        }
        console.log(JSON.stringify({
            seed, phase, sql, sequence, warm_lookups: http.length,
            groups: warmup.groups, matches: warmup.matches,
            http_ms: percentiles(http), sqlite_ms: percentiles(sqlite),
            scanned: 0, bytes_supplied: 0,
        }));
    }
}

async function verify(db: Database, phase: string) {
    for (const sql of queries) {
        console.log(JSON.stringify(await compare(db, phase, sql, batches)));
    }
    await verifyIndex(db, phase, batches);
    for (const where of filters) {
        for (const suffix of ["HAVING count(*) >= 2 ORDER BY count(*) DESC, actor ASC LIMIT 10 OFFSET 1", "ORDER BY actor DESC"]) {
            const sql = `${group(where)} ${suffix}`;
            console.log(JSON.stringify(await compare(db, phase, sql, batches)));
        }
        for (const aggregate of ["count(*)", "count(DISTINCT actor)", "min(actor)", "max(actor)"]) {
            const sql = `SELECT ${aggregate} FROM events${where ? ` WHERE ${where}` : ""}`;
            const { value, sequence } = await request("sql", { sql });
            assert.equal(sequence, batches, `${phase}: ${sql}`);
            assert.equal(value, db.prepare(sql).values()[0][0], `${phase}: ${sql}`);
        }
    }
}

async function verifyRefresh(db: Database) {
    const events = [1, 1, 99999].map((actor, i) => ({
        id: batches * batchSize + i + 1, actor, session: 100000 + actor,
        occurred_ms: epoch + batches * minute + i, name: "view",
    }));
    const receipt = await request("events", { events });
    assert.equal(receipt.accepted, events.length);
    assert.equal(receipt.sequence, batches + 1);
    for (const e of events) {
        db.run("INSERT INTO events VALUES (?, ?, ?, ?, ?)", [e.id, e.actor, e.session, e.occurred_ms, e.name]);
    }
    await verifyIndex(db, "refreshed", receipt.sequence);
}

const db = new Database(":memory:");
const dir = mkdtempSync("/tmp/microlytics-sql-");
try {
    await start(dir);
    await ingest(db);
    assert.equal((await request("compaction")).sealed_batches, 0);
    await verify(db, "before");
    const compact = await request("compact", {});
    assert.equal(compact.blocks, 1);
    assert.equal(compact.through, 64);
    await verify(db, "compacted");
    await stop();
    await start(dir);
    assert.equal((await request("compaction")).sealed_batches, 64);
    await verify(db, "restarted");
    await verifyRefresh(db);
} finally {
    try {
        await stop();
    } finally {
        db.close();
        rmSync(dir, { recursive: true, force: true });
    }
}
