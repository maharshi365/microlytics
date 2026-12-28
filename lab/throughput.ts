import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";

const args = Bun.argv.slice(2);
const writers = Number(args[0]);
const events = Number(args[1]);
const sessionLength = Number(args[2] ?? 1);
const format = args[3] ?? "bulk";
const clients = Number(args[4] ?? 2);
const memtable = process.env.MICROLYTICS_MEMTABLE_MIB;
const perWriter = process.env.MICROLYTICS_LAB_MEMTABLES?.split(",");
if (perWriter) {
    assert(!memtable && perWriter.length === writers &&
        perWriter.every(x => /^\d+$/.test(x) && Number(x) >= 16 && Number(x) <= 256),
        "expected one memtable size in MiB per writer, without a global override");
}
const total = writers * events;
assert(args.length <= 5 && [writers, events, sessionLength, clients].every(n => Number.isSafeInteger(n) && n > 0)
    && writers <= 16 && clients <= 16 && events % 10000 === 0 && events <= 1000000 && total <= 16000000
    && (format === "bulk" || format === "columns"),
    "expected WRITERS (1..16) EVENTS_PER_WRITER (10000..1000000 in steps of 10000) " +
    "[SESSION_LENGTH=1] [FORMAT=bulk|columns] [CLIENTS_PER_WRITER=2 (1..16)]");

const sequence = events / 500;
const path = `events/${format}`;
const expected = new Map<number, number>();
function payload(index: number) {
    const ids = Array.from({ length: 10000 }, (_, i) => index * 10000 + i + 1);
    const sessions = ids.map(id => Math.floor((id - 1) / sessionLength) + 1);
    const actors = sessions.map(session => session % 1000 + 1);
    for (const actor of actors) expected.set(actor, (expected.get(actor) ?? 0) + 1);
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

async function request(server: Writer, route: string, body?: string, signal = deadline(60000)) {
    signal.throwIfAborted();
    const res = await fetch(`http://127.0.0.1:${server.port}/v1/${route}`, {
        method: body ? "POST" : "GET", body, signal, redirect: "error",
        headers: {
            Authorization: `Bearer ${route === path ? token : admin}`,
            "Content-Type": "application/json",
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
    return { cpu_ms, rss_kib };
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

async function measure(bodies: string[]) {
    const latency: number[] = [];
    const perSecond: number[] = [];
    const baseline = servers.map(sample);
    const begin = now();
    let end = begin;
    await Promise.all(servers.flatMap(server =>
        Array.from({ length: Math.min(clients, bodies.length) }, async (_, client) => {
            for (let i = client; i < bodies.length; i += clients) {
                const sent = now();
                const result = await request(server, path, bodies[i]);
                end = now();
                latency.push(end - sent);
                verify(server, result.receipts);
                const second = Math.floor((end - begin) / 1000);
                while (perSecond.length <= second) perSecond.push(0);
                perSecond[second] += 10000;
            }
        })));
    let cpu_ms = 0, rss_kib = 0;
    for (const [i, server] of servers.entries()) {
        const sampleEnd = sample(server);
        cpu_ms += sampleEnd.cpu_ms - baseline[i].cpu_ms;
        rss_kib += sampleEnd.rss_kib;
        assert.equal(server.seen.size, sequence);
    }
    assert(Number.isFinite(cpu_ms) && cpu_ms >= 0 && rss_kib > 0);
    assert.equal(perSecond.reduce((sum, n) => sum + n, 0), total);
    const elapsed = end - begin;
    latency.sort((a, b) => a - b);
    return {
        elapsed_ms: round(elapsed), eps: round(total * 1000 / elapsed), per_second: perSecond,
        p95_ms: round(latency[Math.ceil(latency.length * .95) - 1]),
        p99_ms: round(latency[Math.ceil(latency.length * .99) - 1]), max_ms: round(latency.at(-1)!),
        cpu_ms, rss_mib: round(rss_kib / 1024),
    };
}

async function recover(server: Writer, root: string, bodies: string[]) {
    await start(server, root, true);
    const sql = "SELECT actor, count(*) FROM events GROUP BY actor";
    const result = await request(server, "sql", JSON.stringify({ sql }), deadline(120000));
    assert.equal(result.sequence, sequence);
    assert(Array.isArray(result.groups) && result.groups.length === expected.size);
    const remaining = new Map(expected);
    for (const { actor, count } of result.groups) {
        assert.equal(count, remaining.get(actor), `project ${server.project}: actor ${actor}`);
        assert(remaining.delete(actor));
    }
    assert.equal(remaining.size, 0);
    for (const body of bodies) verify(server, (await request(server, path, body)).receipts, true);
}

async function run() {
    const bodies = Array.from({ length: events / 10000 }, (_, i) => payload(i));
    const root = mkdtempSync("/tmp/microlytics-throughput-");
    try {
        await Promise.all(servers.map(server => start(server, root, false)));
        const metrics = await measure(bodies);
        await stop(true);
        await Promise.all(servers.map(server => recover(server, root, bodies)));
        aborted.signal.throwIfAborted();
        return { ...metrics, replayed_duplicates: total, payload_bytes: writers * bodies.reduce((sum, body) => sum + body.length, 0) };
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
        ok: true, writers, events_per_writer: events, session_length: sessionLength, format,
        clients_per_writer: clients, memtable_mib: perWriter ?? memtable, total_events: total, ...metrics, recovered_writers: writers,
    }));
} finally {
    clearTimeout(timer);
}
