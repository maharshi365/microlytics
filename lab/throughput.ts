import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { encodeNative } from "../clients/typescript/native";

const args = Bun.argv.slice(2);
const writers = Number(args[0]);
const events = Number(args[1]);
const sessionLength = Number(args[2] ?? 1);
const format = args[3] ?? "bulk";
const dense = process.env.MICROLYTICS_DENSE === "1";
const binary = process.env.MICROLYTICS_BINARY_WRITES === "1";
const actorCount = Number(process.env.MICROLYTICS_LAB_ACTORS ?? 1000);
assert(Number.isSafeInteger(actorCount) && actorCount >= 1 && actorCount <= 20000);
assert(!dense || format === "columns" || format === "native", "dense ingestion requires columns or native");
const clients = Number(args[4] ?? 2);
const memtable = process.env.MICROLYTICS_MEMTABLE_MIB;
const perWriter = process.env.MICROLYTICS_LAB_MEMTABLES?.split(",");
if (perWriter) {
    assert(!memtable && perWriter.length === writers &&
        perWriter.every(x => /^\d+$/.test(x) && Number(x) >= 16 && Number(x) <= 256),
        "expected one memtable size in MiB per writer, without a global override");
}
const total = writers * events;
const longRun = writers === 1 && dense && sessionLength >= 10;
assert(args.length <= 5 && [writers, events, sessionLength, clients].every(n => Number.isSafeInteger(n) && n > 0)
    && writers <= 16 && clients <= 16 && events % 10000 === 0 &&
    ((events <= 10000000 && total <= 16000000) || (longRun && total <= 50000000))
    && (format === "bulk" || format === "columns" || format === "native"),
    "expected WRITERS (1..16) EVENTS_PER_WRITER (10000..10000000 in steps of 10000, at most 16M total) " +
    "[SESSION_LENGTH=1] [FORMAT=bulk|columns|native] [CLIENTS_PER_WRITER=2 (1..16)]; " +
    "one dense writer with >=10 events/session permits 50M events");

const sequence = events / 500;
const path = `events/${format}`;
const expected = new Map<number, number>();
function payload(index: number) {
    const ids = Array.from({ length: 10000 }, (_, i) => index * 10000 + i + 1);
    const sessions = ids.map(id => Math.floor((id - 1) / sessionLength) + 1);
    const actors = sessions.map(session => session % actorCount + 1);
    for (const actor of actors) expected.set(actor, (expected.get(actor) ?? 0) + 1);
    if (format === "native") return encodeNative({ ids, sessions, actors, occurred_ms: ids, name: "click" });
    if (format === "columns") return JSON.stringify({ ids, sessions, actors, occurred_ms: ids, name: "click" });
    const batches = Array.from({ length: 20 }, (_, batch) => ({
        events: Array.from({ length: 500 }, (_, j) => {
            const i = batch * 500 + j;
            return { id: ids[i], session: sessions[i], actor: actors[i], occurred_ms: ids[i], name: "click" };
        }),
    }));
    return JSON.stringify({ batches });
}

type Writer = {
    project: number;
    port: number;
    child?: Bun.Subprocess;
    seen: Set<number>;
};
const servers: Writer[] = Array.from({ length: writers }, (_, i) => ({
    project: i + 1, port: 8080 + i, seen: new Set<number>(),
}));
const admin = randomUUID();
const token = randomUUID();
const aborted = new AbortController();
const now = () => performance.now();
const round = (x: number) => Number(x.toFixed(3));
const deadline = (ms: number) => AbortSignal.any([aborted.signal, AbortSignal.timeout(ms)]);
function abort(reason: string) {
    aborted.abort(new Error(reason));
    for (const server of servers) server.child?.kill("SIGKILL");
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => abort(signal));

type Payload = string | Uint8Array;
async function request(server: Writer, route: string, body?: Payload, signal = deadline(60000)) {
    signal.throwIfAborted();
    const res = await fetch(`http://127.0.0.1:${server.port}/v1/${route}`, {
        method: body ? "POST" : "GET", body, signal, redirect: "error",
        headers: {
            Authorization: `Bearer ${route === path ? token : admin}`,
            "Content-Type": body instanceof Uint8Array ? "application/octet-stream" : "application/json",
        },
    });
    if (res.status !== 200) {
        throw new Error(`project ${server.project} ${route}: ${res.status} ${(await res.text()).slice(0, 256)}`);
    }
    return await res.json() as any;
}

async function start(server: Writer, root: string, recovered: boolean) {
    const signal = deadline(120000);
    signal.throwIfAborted();
    const project = server.project;
    const size = perWriter?.[project - 1] ?? memtable;
    if (recovered) server.port += writers;
    const child = server.child = Bun.spawn([
        "microlytics", "serve", `${root}/db-${project}`, String(project), "1", String(server.port),
    ], {
        env: {
            PATH: process.env.PATH,
            MICROLYTICS_ROLE: "combined",
            MICROLYTICS_TOKEN: admin,
            MICROLYTICS_WRITE_TOKEN: token,
            MICROLYTICS_BULK: "1",
            MICROLYTICS_DENSE: dense && !recovered ? "1" : "0",
            MICROLYTICS_BINARY_WRITES: binary && !recovered ? "1" : "0",
            MICROLYTICS_COMPACT_MS: "0",
            ...(size !== undefined ? { MICROLYTICS_MEMTABLE_MIB: size } : {}),
        },
        stdin: "ignore", stdout: 2, stderr: "inherit",
    });
    while (true) {
        signal.throwIfAborted();
        assert(child.exitCode === null && !child.signalCode, `project ${project} exited during startup`);
        try {
            assert.deepEqual(await request(server, "scope", undefined, signal), { project, environment: 1 });
            break;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw error;
            await Bun.sleep(50);
        }
    }
    const status = await request(server, "status", undefined, signal);
    assert.equal(status.role, "combined");
    assert.equal(status.local.durability, "local_wal");
    assert.equal(status.local.sequence, recovered ? sequence : 0);
    assert.equal(status.remote.enabled, false);
}

async function stop(crash = false) {
    const children = servers.flatMap(server => server.child ? [server.child] : []);
    for (const child of children) {
        if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    }
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("SIGKILL timeout")), 10000);
    });
    try {
        await Promise.race([Promise.all(children.map(child => child.exited)), timeout]);
        for (const server of servers) server.child = undefined;
        if (crash) for (const child of children) assert.equal(child.signalCode, "SIGKILL");
    } finally {
        clearTimeout(timer!);
        for (const child of children) child.unref();
    }
}

function sample(server: Writer) {
    const proc = `/proc/${server.child!.pid}`;
    const stat = readFileSync(`${proc}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    // Linux x86_64 exports utime and stime in 100 Hz ticks.
    const cpu_ms = (Number(fields[11]) + Number(fields[12])) * 10;
    const status = readFileSync(`${proc}/status`, "utf8");
    const rss_kib = Number(status.match(/^VmRSS:\s+(\d+) kB/m)![1]);
    const io = readFileSync(`${proc}/io`, "utf8");
    const written = Number(io.match(/^write_bytes:\s+(\d+)/m)![1]);
    return { cpu_ms, rss_kib, written };
}

type Receipt = { accepted: number; duplicates: number; sequence: number; received_ms: number };
function verify(server: Writer, receipts: Receipt[], retry = false) {
    assert(Array.isArray(receipts) && receipts.length === 20, `project ${server.project}: expected 20 receipts`);
    for (const r of receipts) {
        assert.equal(r.accepted, retry ? 0 : 500);
        assert.equal(r.duplicates, retry ? 500 : 0);
        assert(Number.isSafeInteger(r.received_ms) && r.received_ms > 0);
        if (retry) {
            assert.equal(r.sequence, sequence);
        } else {
            assert(Number.isInteger(r.sequence) && r.sequence >= 1 && r.sequence <= sequence);
            assert(!server.seen.has(r.sequence), `project ${server.project}: duplicate sequence ${r.sequence}`);
            server.seen.add(r.sequence);
        }
    }
}

async function measure(bodies: Payload[]) {
    const latency: number[] = [];
    const perSecond: number[] = [];
    const baseline = servers.map(sample);
    const begin = now();
    let gap = 0;
    let end = begin;
    await Promise.all(servers.flatMap(server =>
        Array.from({ length: Math.min(clients, bodies.length) }, async (_, client) => {
            for (let i = client; i < bodies.length; i += clients) {
                const sent = now();
                const result = await request(server, path, bodies[i]);
                const ack = now();
                gap = Math.max(gap, ack - end);
                end = ack;
                latency.push(end - sent);
                verify(server, result.receipts);
                const second = Math.floor((end - begin) / 1000);
                while (perSecond.length <= second) perSecond.push(0);
                perSecond[second] += 10000;
            }
        })));
    let cpu_ms = 0, rss_kib = 0, written = 0;
    for (const [i, server] of servers.entries()) {
        const sampleEnd = sample(server);
        cpu_ms += sampleEnd.cpu_ms - baseline[i].cpu_ms;
        written += sampleEnd.written - baseline[i].written;
        rss_kib += sampleEnd.rss_kib;
        assert.equal(server.seen.size, sequence);
    }
    assert(Number.isFinite(cpu_ms) && cpu_ms >= 0 && rss_kib > 0);
    assert.equal(perSecond.reduce((sum, n) => sum + n, 0), total);
    const elapsed = end - begin;
    latency.sort((a, b) => a - b);
    return {
        elapsed_ms: round(elapsed), eps: round(total * 1000 / elapsed), max_ack_gap_ms: round(gap), per_second: perSecond,
        p95_ms: round(latency[Math.ceil(latency.length * .95) - 1]),
        p99_ms: round(latency[Math.ceil(latency.length * .99) - 1]), max_ms: round(latency.at(-1)!),
        cpu_ms, rss_mib: round(rss_kib / 1024), write_bytes_per_event: round(written / total),
    };
}

async function measureGrouping(server: Writer) {
    assert(writers === 1 && (events <= 10000000 || binary));
    const grouped = JSON.stringify({ sql: "SELECT actor, count(*) FROM events GROUP BY actor" });
    const direct = JSON.stringify({ sql: "SELECT actor, count(*) FROM events WHERE name = 'click' GROUP BY actor" });
    let firstScanned = 0;
    async function query(body: string, scanned: number, first = false) {
        const start = now();
        const result = await request(server, "sql", body);
        const elapsed = now() - start;
        assert.equal(result.sequence, sequence);
        if (first && binary && expected.size > 4096 && sessionLength < 4) assert(result.scanned >= 0 && result.scanned <= events);
        else assert.equal(result.scanned, scanned);
        if (first) {
            firstScanned = result.scanned;
            assert(result.bytes_supplied > 0);
        }
        else if (scanned === 0) assert.equal(result.bytes_supplied, 0);
        assert.equal(result.groups.length, expected.size);
        assert.deepEqual(new Map(result.groups.map(({ actor, count }: { actor: number; count: number }) =>
            [actor, count] as const)), expected);
        return elapsed;
    }
    async function measureSeries(run: () => Promise<number>) {
        const times: number[] = [];
        for (let i = 0; i < 200; i++) times.push(await run());
        times.sort((a, b) => a - b);
        return { p50_ms: round(times[99]), p95_ms: round(times[189]), p99_ms: round(times[197]) };
    }
    const top = [...expected].map(([actor, count]) => ({ actor, count })).filter(r => r.count >= 2)
        .sort((a, b) => b.count - a.count || a.actor - b.actor).slice(0, 10);
    const ranked = JSON.stringify({ sql: "SELECT actor, count(*) FROM events GROUP BY actor " +
        "HAVING count(*) >= 2 ORDER BY count(*) DESC, actor ASC LIMIT 10" });
    const unique = JSON.stringify({ sql: "SELECT count(DISTINCT actor) FROM events" });
    const startMs = Math.floor(events * 0.47) + 13;
    const endMs = startMs + Math.floor(events / 100);
    const window = JSON.stringify({ sql: `SELECT actor, count(*) FROM events WHERE occurred_ms >= ${startMs} ` +
        `AND occurred_ms < ${endMs} GROUP BY actor` });
    const within = new Map<number, number>();
    for (let id = startMs; id < endMs; id++) {
        const actor = 1 + (1 + Math.floor((id - 1) / sessionLength)) % actorCount;
        within.set(actor, (within.get(actor) ?? 0) + 1);
    }
    async function check(body: string) {
        const start = now();
        const result = await request(server, "sql", body);
        const elapsed = now() - start;
        assert.equal(result.sequence, sequence);
        if (body !== window) assert.equal(result.scanned, 0);
        if (body === window) {
            assert(result.scanned >= endMs - startMs && result.scanned <= endMs - startMs + 1000);
            assert.equal(result.groups.length, within.size);
            assert.deepEqual(new Map(result.groups.map(({ actor, count }: { actor: number; count: number }) =>
                [actor, count] as const)), within);
        } else if (body === ranked) assert.deepEqual(result.groups, top);
        else assert.equal(result.value, expected.size);
        return elapsed;
    }
    return {
        first_ms: round(await query(grouped, binary ? 0 : events, true)),
        first_scanned: firstScanned,
        warm: await measureSeries(() => query(grouped, 0)),
        direct: events <= 10000000 ? await measureSeries(() => query(direct, events)) : undefined,
        top10: await measureSeries(() => check(ranked)),
        distinct: await measureSeries(() => check(unique)),
        window: await measureSeries(() => check(window)),
    };
}

async function recover(server: Writer, root: string, bodies: Payload[]) {
    await start(server, root, true);
    // Verify the first grouping after restart independently of the raw scan.
    if (binary) {
        const result = await request(server, "sql", JSON.stringify({ sql: "SELECT actor, count(*) FROM events GROUP BY actor" }));
        assert.equal(result.sequence, sequence);
        if (expected.size <= 4096 || sessionLength >= 4) assert.equal(result.scanned, 0);
        else assert(result.scanned >= 0 && result.scanned <= events);
        assert.equal(result.groups.length, expected.size);
        assert.deepEqual(new Map(result.groups.map(({ actor, count }: { actor: number; count: number }) =>
            [actor, count] as const)), expected);
    }
    // Force the event path even if totals are present. Each scan is capped at ten million rows.
    const totals = new Map<number, number>();
    for (let begin = 1; begin <= events; begin += 10000000) {
        const end = Math.min(events + 1, begin + 10000000);
        const filter = events <= 10000000 ? " WHERE name = 'click'" : ` WHERE occurred_ms >= ${begin} AND occurred_ms < ${end}`;
        const sql = `SELECT actor, count(*) FROM events${filter} GROUP BY actor`;
        const result = await request(server, "sql", JSON.stringify({ sql }), deadline(120000));
        assert.equal(result.sequence, sequence);
        assert.equal(result.scanned, end - begin);
        const seen = new Set<number>();
        let rows = 0;
        for (const { actor, count } of result.groups) {
            assert(!seen.has(actor) && expected.has(actor) && Number.isSafeInteger(count) && count > 0);
            seen.add(actor);
            rows += count;
            totals.set(actor, (totals.get(actor) ?? 0) + count);
        }
        assert.equal(rows, end - begin);
    }
    assert.deepEqual(totals, expected, `project ${server.project}: recovered actor counts`);
    // Check raw event reconstruction as well as the analytical counts.
    for (const session of new Set([1, Math.ceil(events / sessionLength)])) {
        const first = (session - 1) * sessionLength + 1;
        const rows = Math.min(sessionLength, events - first + 1);
        const page = await request(server, "timeline", JSON.stringify({ session, limit: 100, expected_events: rows }));
        assert.equal(page.more, rows > 100);
        assert.equal(page.events.length, Math.min(rows, 100));
        for (const [i, item] of page.events.entries()) {
            const id = first + i;
            assert.equal(item.event.id, id);
            assert.equal(item.event.actor, 1 + session % actorCount);
            assert.equal(item.event.session, session);
            assert.equal(item.event.occurred_ms, id);
            assert.equal(item.event.name, "click");
            assert.equal(item.microlytics.project, server.project);
            assert(item.microlytics.received_ms > 0);
        }
    }
    for (const body of bodies) verify(server, (await request(server, path, body)).receipts, true);
}

async function run() {
    const startEncoding = now();
    const bodies = Array.from({ length: events / 10000 }, (_, i) => payload(i));
    const prepare_ms = round(now() - startEncoding);
    const root = mkdtempSync("/tmp/microlytics-throughput-");
    try {
        await Promise.all(servers.map(server => start(server, root, false)));
        const metrics = await measure(bodies);
        const grouping = process.env.MICROLYTICS_LAB_GROUPING === "1" ? await measureGrouping(servers[0]) : undefined;
        await stop(true);
        await Promise.all(servers.map(server => recover(server, root, bodies)));
        aborted.signal.throwIfAborted();
        return { ...metrics, grouping, actorCount, prepare_ms, binary, replayed_duplicates: total, payload_bytes: writers * bodies.reduce((sum, body) => sum + body.length, 0) };
    } finally {
        aborted.abort();
        try {
            await stop();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }
}

const timer = setTimeout(() => abort("throughput deadline exceeded"), 900000);
try {
    const metrics = await run();
    console.log(JSON.stringify({
        ok: true, writers, events_per_writer: events, session_length: sessionLength, format, dense,
        clients_per_writer: clients, memtable_mib: perWriter ?? memtable, total_events: total, ...metrics, recovered_writers: writers,
    }));
} finally {
    clearTimeout(timer);
}
