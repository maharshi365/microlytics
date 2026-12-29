import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { encodeNative } from "../clients/typescript/native";

const lab = {
    MICROLYTICS_RUSTFS_LAB: "1",
    MICROLYTICS_BUCKET: "microlytics-lab",
    AWS_ACCESS_KEY_ID: "lab-local",
    AWS_SECRET_ACCESS_KEY: "lab-disposable-only",
};
const project = randomInt(1, 2 ** 48 - 1);
const writeToken = randomUUID();
type Instance = { role: "writer" | "reader"; port: number; token: string; child?: Bun.Subprocess };
const writer: Instance = { role: "writer", port: 8080, token: randomUUID() };
const reader: Instance = { role: "reader", port: 8081, token: randomUUID() };
const aborted = new AbortController();
let stage = "setup";

function abort(reason: string) {
    aborted.abort(new Error(reason));
    for (const instance of [reader, writer]) instance.child?.kill("SIGKILL");
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => abort(signal));
}

async function stop(instance: Instance, crash = false) {
    const child = instance.child;
    if (!child) return;
    child.kill("SIGKILL");
    await child.exited;
    instance.child = undefined;
    if (crash) assert.equal(child.signalCode, "SIGKILL", `${instance.role} exited before crash`);
}

async function request(instance: Instance, path: string, data?: object, minimum?: number) {
    aborted.signal.throwIfAborted();
    const response = await fetch(`http://127.0.0.1:${instance.port}/v1/${path}`, {
        method: data ? "POST" : "GET", redirect: "error", body: data instanceof Uint8Array ? data : JSON.stringify(data),
        signal: AbortSignal.any([aborted.signal, AbortSignal.timeout(10000)]),
        headers: {
            Authorization: `Bearer ${path === "events" || path === "events/native" ? writeToken : instance.token}`,
            "Content-Type": data instanceof Uint8Array ? "application/octet-stream" : "application/json",
            ...(minimum === undefined ? {} : { "X-Microlytics-Min-Sequence": String(minimum) }),
        },
    });
    const text = await response.text();
    if (path === "sql" && response.status === 503) {
        assert.match(text, /"(behind|refresh)"/);
        return { headers: response.headers, body: undefined, error: text };
    }
    assert.equal(response.status, 200, `${instance.role} ${path}: ${response.status} ${text.slice(0, 256)}`);
    return { headers: response.headers, body: JSON.parse(text) };
}

async function serve(instance: Instance, dir: string) {
    aborted.signal.throwIfAborted();
    const child = instance.child = Bun.spawn(["microlytics", "serve", dir, String(project), "1", String(instance.port)], {
        env: {
            ...lab, PATH: process.env.PATH,
            MICROLYTICS_ROLE: instance.role,
            MICROLYTICS_TOKEN: instance.token,
            MICROLYTICS_PARTS: "1",
            ...(instance === writer ? { MICROLYTICS_WRITE_TOKEN: writeToken, MICROLYTICS_CHECKPOINT_MS: "1000",
                MICROLYTICS_BULK: "1", MICROLYTICS_DENSE: "1", MICROLYTICS_BINARY_WRITES: "1" } : {}),
        },
        stdin: "ignore", stdout: 2, stderr: "inherit",
    });
    const deadline = performance.now() + 15000;
    while (true) {
        assert(child.exitCode === null && !child.signalCode, `${instance.role} exited during startup`);
        try {
            assert.deepEqual((await request(instance, "scope")).body, { project, environment: 1 });
            return;
        } catch (error) {
            if (performance.now() >= deadline || (error as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw error;
            await Bun.sleep(100);
        }
    }
}

const epoch = 1750000000000;
const minute = 60000;
const batchSize = (batch: number) => batch % 64 >= 62 || batch % 64 < 2 ? 500 : 32;
const names = ["view", "checkout", "view", "purchase", "cart"];

async function publish(db: Database, volume: string, from: number, sequence: number) {
    stage = `publish ${sequence}`;
    await serve(writer, volume);
    const insert = db.prepare("INSERT INTO events VALUES (?, ?, ?, ?, ?)");
    for (let batch = from; batch < sequence; batch++) {
        const events = [];
        const native = batchSize(batch) === 500;
        for (let i = 0; i < batchSize(batch); i++) {
            const id = batch * 500 + i + 1;
            // Actor 1 spans all parts; the other actors occupy disjoint time ranges.
            const actor = i % 8 === 0 ? 1 : 2 + Math.floor(batch / 64) * 16 + (batch + i) % 16;
            const session = batch * 100 + actor;
            const occurred_ms = epoch + batch * minute + i * (native ? 100 : 1000);
            const name = native ? "purchase" : names[(batch + i) % names.length];
            events.push({ id, actor, session, occurred_ms, name });
            insert.run(id, actor, session, occurred_ms, name);
        }
        const body = native ? (await request(writer, "events/native", encodeNative({
            ids: events.map(e => e.id), sessions: events.map(e => e.session), actors: events.map(e => e.actor),
            occurred_ms: events.map(e => e.occurred_ms), name: "purchase",
        }))).body.receipts[0] : (await request(writer, "events", { events })).body;
        assert.equal(body.accepted, batchSize(batch));
        assert.equal(body.sequence, batch + 1);
    }
    const deadline = performance.now() + 30000;
    while (true) {
        const { body } = await request(writer, "status");
        assert.equal(body.local.sequence, sequence);
        const remote = body.remote;
        assert.equal(remote.enabled, true);
        if (remote.backed_up === true && !remote.last_error && remote.sequence === sequence && remote.generation) {
            await stop(writer, true);
            return { sequence, generation: remote.generation as string };
        }
        if (performance.now() >= deadline) throw new Error(`checkpoint timeout: ${JSON.stringify(body)}`);
        await Bun.sleep(200);
    }
}

function group(where = "") {
    return `SELECT actor, count(*) FROM events${where ? ` WHERE ${where}` : ""} GROUP BY actor`;
}

type Group = { actor: number; count: number };
async function verify(db: Database, checkpoint: { sequence: number; generation: string }) {
    const { sequence, generation } = checkpoint;
    async function compare(sql: string, cache: string | null = "miss", cold = false) {
        stage = `${sequence} ${cache}: ${sql}`;
        const deadline = performance.now() + 30000;
        let response;
        do {
            response = await request(reader, "sql", { sql }, sequence);
            if (response.body !== undefined) break;
            if (performance.now() >= deadline) throw new Error(`reader behind ${sequence}`);
            await Bun.sleep(200);
        } while (true);
        const { headers, body } = response;
        assert.equal(headers.get("X-Microlytics-Plan"), "parts");
        if (cache !== null) assert.equal(headers.get("X-Microlytics-Cache"), cache);
        if (cold || cache === "hit") {
            for (const header of ["X-Microlytics-Part-Bytes", "X-Microlytics-Part-Objects"]) {
                assert.match(headers.get(header) ?? "", cold ? /^[1-9]\d*$/ : /^0$/, header);
            }
        }
        assert.equal(headers.get("X-Microlytics-Generation"), generation);
        assert.equal(headers.get("X-Microlytics-Sequence"), String(sequence));
        assert.equal(body.sequence, sequence);
        const rows = db.prepare(sql).values();
        if (sql.includes(" GROUP BY ")) {
            const expected = (rows as [number, number][]).map(([actor, count]) => ({ actor, count }));
            if (!sql.includes(" ORDER BY ")) {
                const byActor = (a: Group, b: Group) => a.actor - b.actor;
                body.groups.sort(byActor);
                expected.sort(byActor);
            }
            assert.deepEqual(body.groups, expected);
        } else {
            assert.equal(body.value, rows[0][0]);
        }
        const { bytes_supplied, scanned, blocks_skipped } = body;
        for (const value of [bytes_supplied, scanned, blocks_skipped]) {
            assert(Number.isSafeInteger(value) && value >= 0);
            if (cache === "hit") assert.equal(value, 0);
        }
        return { bytes_supplied, scanned, blocks_skipped };
    }

    // This is also the last cached SQL from the previous generation.
    const full = await compare(group(), "miss", true);
    const rows = Array.from({ length: sequence }, (_, i) => batchSize(i)).reduce((a, b) => a + b, 0);
    assert(full.scanned <= rows);
    assert(full.bytes_supplied > 0);
    const purchases = (start: number, end: number) =>
        group(`name = 'purchase' AND occurred_ms >= ${start} AND occurred_ms < ${end}`);
    // Cut into the first batch so both plans need the timestamp column.
    const broad = await compare(purchases(epoch + 1, epoch + sequence * minute));
    assert.equal(broad.scanned, rows);
    assert.equal(broad.blocks_skipped, 0);
    const start = epoch + 70 * minute + 5000;
    const end = epoch + 73 * minute + 9000;
    const window = await compare(purchases(start, end));
    assert(window.blocks_skipped >= 2);
    assert(window.scanned > 0 && window.scanned < rows);
    assert(window.bytes_supplied > 0 && window.bytes_supplied < broad.bytes_supplied, JSON.stringify({window, broad}));
    const outside = await compare(purchases(epoch - minute, epoch));
    assert(outside.blocks_skipped >= 3);
    assert.equal(outside.scanned, 0);
    assert(outside.bytes_supplied < broad.bytes_supplied);
    await compare(group("actor = 1"));
    await compare(group("actor IN (2,19,34,99999)"));
    await compare(group("name = 'purchase'"));
    await compare(group("name = 'checkout' AND actor IN (1,2,19)"));
    await compare(group("name = 'missing'"));
    await compare("SELECT a.actor, count(*) FROM events a JOIN events b ON a.actor = b.actor " +
        "WHERE a.name = 'view' AND b.name = 'purchase' GROUP BY a.actor");
    for (const where of [
        "", "actor = 1", "actor IN (2,19,34,99999)", "name = 'purchase'",
        "name = 'checkout' AND actor IN (1,2,19)", "name = 'missing'",
        `occurred_ms >= ${epoch + 70 * minute} AND occurred_ms < ${epoch + 70 * minute + 21000}`,
        `name = 'purchase' AND occurred_ms >= ${start} AND occurred_ms < ${end}`,
    ]) {
        await compare(`${group(where)} HAVING count(*) >= 2 ORDER BY count(*) DESC, actor ASC LIMIT 10 OFFSET 1`);
        await compare(`${group(where)} ORDER BY actor DESC`);
        for (const aggregate of ["count(*)", "count(DISTINCT actor)", "min(actor)", "max(actor)"]) {
            await compare(`SELECT ${aggregate} FROM events${where ? ` WHERE ${where}` : ""}`, null);
        }
    }
    await compare(group());
    await compare(group(), "hit");
    stage = `future minimum ${sequence + 1}`;
    const future = await request(reader, "sql", { sql: group() }, sequence + 1);
    assert.match(future.error ?? "", /"behind"/);
    return { ...checkpoint, full, broad, window, outside };
}

async function run() {
    for (const [key, value] of Object.entries(lab)) {
        if (process.env[key] !== value) throw new Error(`RustFS lab configuration required: ${key}`);
    }
    const root = mkdtempSync("/tmp/microlytics-parts-");
    const volume = `${root}/writer`;
    const db = new Database(":memory:");
    try {
        db.run("CREATE TABLE events (id INTEGER PRIMARY KEY, actor INTEGER, session INTEGER, occurred_ms INTEGER, name TEXT)");
        const first = await publish(db, volume, 0, 130);
        stage = "cold reader";
        await serve(reader, "-");
        const initial = await verify(db, first);
        const next = await publish(db, volume, first.sequence, 194);
        assert.notEqual(next.generation, first.generation);
        const refreshed = await verify(db, next);
        return { initial, refreshed };
    } finally {
        await Promise.all([stop(reader), stop(writer)]);
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
}

const timer = setTimeout(() => abort("parts deadline exceeded"), 150000);
try {
    const result = await run();
    aborted.signal.throwIfAborted();
    console.log(JSON.stringify({ ok: true, project, ...result }));
} catch (error) {
    console.log(JSON.stringify({ ok: false, project, stage, error: String(aborted.signal.reason ?? error) }));
    process.exitCode = 1;
} finally {
    clearTimeout(timer);
}
