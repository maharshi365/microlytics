import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";

const [n, batch, clients] = Bun.argv.slice(2, 5).map(Number);
const shape = Bun.argv[5] ?? "click";
const project = randomInt(1, 2 ** 48 - 1);
const writeToken = randomUUID();
const admin = randomUUID();
const reader = randomUUID();
const sql = JSON.stringify({ sql: "SELECT actor, count(*) FROM events GROUP BY actor" });
const alternate = sql.replace("SELECT ", "SELECT  ");
const cache = new Map<string, number>();
const now = () => performance.now();
const round = (x: number) => Number(x.toFixed(3));
const aborted = new AbortController();
let child: Bun.Subprocess | undefined;
let stage = "setup";

function abort(reason: string) {
    aborted.abort(new Error(reason));
    child?.kill("SIGKILL");
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => abort(signal));

async function stop() {
    if (!child) return;
    child.kill("SIGKILL");
    await child.exited;
    child = undefined;
}

function sample(base = 0) {
    const proc = `/proc/${child!.pid}`;
    const stat = readFileSync(`${proc}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" "); // starts at field 3
    const cpu_ms = (Number(fields[11]) + Number(fields[12])) * 10 - base;
    const status = readFileSync(`${proc}/status`, "utf8");
    const mib = (key: string) => round(Number(status.match(new RegExp(`^${key}:\\s+(\\d+) kB`, "m"))![1]) / 1024);
    assert(Number.isFinite(cpu_ms) && cpu_ms >= 0);
    return { cpu_ms, hwm_mib: mib("VmHWM"), rss_mib: mib("VmRSS") };
}

function latency(ms: number[]) {
    ms.sort((a, b) => a - b);
    const p = (q: number) => round(ms[Math.ceil(ms.length * q) - 1]);
    return { p50: p(.5), p95: p(.95), p99: p(.99) };
}

async function request(path: string, body?: string) {
    const token = path === "events" ? writeToken : path === "sql" ? reader : admin;
    const res = await fetch(`http://127.0.0.1:${token === reader ? 8081 : 8080}/v1/${path}`, {
        method: body ? "POST" : "GET", body, redirect: "error",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        signal: AbortSignal.any([aborted.signal, AbortSignal.timeout(30000)]),
    });
    if (res.status !== 200) throw new Error(`${path}: ${res.status} ${(await res.text()).slice(0, 200)}`);
    const outcome = res.headers.get("X-Microlytics-Cache");
    if (path === "sql" && outcome) cache.set(outcome, (cache.get(outcome) ?? 0) + 1);
    return await res.json() as any;
}

function cacheCounts() {
    const counts = cache.size ? Object.fromEntries(cache) : undefined;
    cache.clear();
    return counts;
}

async function start(dir: string) {
    aborted.signal.throwIfAborted();
    const writer = dir !== "-";
    child = Bun.spawn(["microlytics", "serve", dir, String(project), "1", writer ? "8080" : "8081"], {
        env: {
            PATH: process.env.PATH,
            MICROLYTICS_RUSTFS_LAB: "1",
            MICROLYTICS_BUCKET: "microlytics-lab",
            AWS_ACCESS_KEY_ID: "lab-local",
            AWS_SECRET_ACCESS_KEY: "lab-disposable-only",
            MICROLYTICS_ROLE: writer ? "writer" : "reader",
            MICROLYTICS_TOKEN: writer ? admin : reader,
            ...(writer ? { MICROLYTICS_WRITE_TOKEN: writeToken, MICROLYTICS_CHECKPOINT_MS: "1000" } : {}),
        },
        stdin: "ignore", stdout: 2, stderr: "inherit",
    });
    const deadline = now() + 30000;
    while (true) {
        assert(child.exitCode === null && !child.signalCode, "server exited during startup");
        try {
            return await (writer ? request("scope") : request("sql", sql));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ECONNREFUSED" || now() >= deadline) throw error;
            await Bun.sleep(5);
        }
    }
}

async function catchup(sequence: number) {
    const deadline = now() + 120000;
    while (true) {
        const { local, remote } = await request("status");
        assert.equal(local.sequence, sequence);
        assert.equal(remote.enabled, true);
        if (now() >= deadline) throw new Error(`publication timeout: ${JSON.stringify(remote)}`);
        if (remote.backed_up === true && remote.sequence === sequence && !remote.last_error) {
            assert(Number.isSafeInteger(remote.bytes) && remote.bytes > 0);
            return remote.bytes;
        }
        await Bun.sleep(50);
    }
}

async function run() {
    assert([n, batch, clients].every(x => Number.isSafeInteger(x) && x > 0) &&
        n <= 250000 && batch <= 500 && n % batch === 0 && (shape === "click" || shape === "product"),
        "expected N BATCH CLIENTS [product] with N <= 250000 divisible by BATCH <= 500");
    const expected = new Map<number, number>();
    const bodies = Array.from({ length: n / batch }, (_, i) => JSON.stringify({
        events: Array.from({ length: batch }, (_, j) => {
            const id = i * batch + j + 1;
            const session = shape === "product" ? 1 + Math.floor((id - 1) / 4) : id;
            const actor = 1 + session % (shape === "product" ? 10000 : 1000);
            expected.set(actor, (expected.get(actor) ?? 0) + 1);
            if (shape === "click") return { id, session, actor, name: "click", occurred_ms: id };
            const step = (id - 1) % 4;
            return {
                id, session, actor, occurred_ms: 1767225600000 + id,
                name: ["view", "cart", "begin_checkout", "purchase"][step],
                properties: {
                    channel: "search", mobile: session % 2 === 1, step,
                    product: { sku: `KIT-${session % 97}`, price_cents: 1900 + session % 8 * 500, currency: "USD" },
                },
            };
        }),
    }));
    function verify({ sequence, groups }: { sequence: number; groups: { actor: number; count: number }[] }) {
        assert.equal(sequence, bodies.length);
        assert.equal(groups.length, expected.size);
        const remaining = new Map(expected);
        for (const { actor, count } of groups) {
            assert.equal(count, remaining.get(actor), `actor ${actor}`);
            assert(remaining.delete(actor), `unexpected actor ${actor}`);
        }
    }

    const root = mkdtempSync("/tmp/microlytics-resources-");
    try {
        stage = "writer startup";
        assert.deepEqual(await start(`${root}/db`), { project, environment: 1 });
        stage = "ingest";
        const receipts = new Set<number>();
        const ingest: number[] = [];
        const baseline = sample().cpu_ms;
        const begin = now();
        await Promise.all(Array.from({ length: Math.min(clients, bodies.length) }, async (_, client) => {
            for (let i = client; i < bodies.length; i += clients) {
                const t = now();
                const r = await request("events", bodies[i]);
                ingest.push(now() - t);
                assert.equal(r.accepted, batch);
                assert.equal(r.duplicates, 0);
                assert(Number.isInteger(r.sequence) && r.sequence > 0 && r.sequence <= bodies.length);
                assert(!receipts.has(r.sequence), `duplicate sequence ${r.sequence}`);
                receipts.add(r.sequence);
            }
        }));
        const end = now();
        const ingestion = sample(baseline);
        assert.equal(receipts.size, bodies.length);
        stage = "publication";
        const bytes = await catchup(bodies.length);
        const published = now();
        const publication = sample(baseline);
        await stop();

        stage = "cold reader";
        const launch = now();
        const first = await start("-");
        const cold = now() - launch;
        const startup = sample();
        verify(first);
        const coldCache = cacheCounts();
        async function measure(alternating: boolean) {
            stage = alternating ? "alternating reader" : "warm reader";
            const ms: number[] = [];
            const base = sample().cpu_ms;
            for (let i = 0; i < 200; i++) {
                const t = now();
                const result = await request("sql", alternating && i % 2 === 0 ? alternate : sql);
                ms.push(now() - t);
                verify(result);
            }
            return { ...sample(base), latency_ms: latency(ms), cache: cacheCounts() };
        }
        const warm = await measure(false);
        const alternating = await measure(true);
        return {
            n, batch, clients, shape,
            ingest: { eps: Math.round(n * 1000 / (end - begin)), latency_ms: latency(ingest), ...ingestion },
            through_publication: { eps: Math.round(n * 1000 / (published - begin)), catchup_ms: round(published - end), bytes, ...publication },
            cold: { ms: round(cold), ...startup, cache: coldCache },
            warm, alternating,
        };
    } finally {
        await stop();
        rmSync(root, { recursive: true, force: true });
    }
}

const timer = setTimeout(() => abort("benchmark deadline exceeded"), 600000);
try {
    const result = await run();
    aborted.signal.throwIfAborted();
    console.log(JSON.stringify({ ok: true, project, ...result }));
} catch (error) {
    console.log(JSON.stringify({ ok: false, project, shape, stage, error: String(aborted.signal.reason ?? error) }));
    process.exitCode = 1;
} finally {
    clearTimeout(timer);
}
