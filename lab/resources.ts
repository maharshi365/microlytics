import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";

const [n, batch, clients] = Bun.argv.slice(2, 5).map(Number);
const shape = Bun.argv[5] ?? "click";
const parts = process.env.MICROLYTICS_PARTS === "1";
const bulk = batch > 500;
const ingestPath = bulk ? "events/bulk" : "events";
const project = randomInt(1, 2 ** 48 - 1);
const writeToken = randomUUID();
const admin = randomUUID();
const reader = randomUUID();
const sql = JSON.stringify({ sql: "SELECT actor, count(*) FROM events GROUP BY actor" });
const alternate = sql.replace("SELECT ", "SELECT  ");
const cache = new Map<string, number>();
const partBytes: number[] = [];
const partObjects: number[] = [];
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
    const token = path === ingestPath ? writeToken : path === "sql" ? reader : admin;
    const res = await fetch(`http://127.0.0.1:${token === reader ? 8081 : 8080}/v1/${path}`, {
        method: body ? "POST" : "GET", body, redirect: "error",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        signal: AbortSignal.any([aborted.signal, AbortSignal.timeout(30000)]),
    });
    if (res.status !== 200) throw new Error(`${path}: ${res.status} ${(await res.text()).slice(0, 200)}`);
    if (path === "sql") {
        if (parts) assert.equal(res.headers.get("X-Microlytics-Plan"), "parts", "unexpected SQL plan");
        const outcome = res.headers.get("X-Microlytics-Cache");
        if (outcome) cache.set(outcome, (cache.get(outcome) ?? 0) + 1);
        for (const [name, values] of [["Bytes", partBytes], ["Objects", partObjects]] as const) {
            const value = res.headers.get(`X-Microlytics-Part-${name}`);
            if (value === null) continue;
            assert(/^\d+$/.test(value) && Number.isSafeInteger(Number(value)), `invalid part ${name}`);
            values.push(Number(value));
        }
    }
    return await res.json() as any;
}

function sqlMetrics(count: number) {
    const sum = (values: number[]) => values.length === count ? values.reduce((a, b) => a + b, 0) : undefined;
    const metrics = {
        cache: cache.size ? Object.fromEntries(cache) : undefined,
        part_bytes: sum(partBytes), part_objects: sum(partObjects),
    };
    cache.clear();
    partBytes.length = partObjects.length = 0;
    return metrics;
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
            ...(parts ? { MICROLYTICS_PARTS: "1" } : {}),
            ...(writer && bulk ? { MICROLYTICS_BULK: "1" } : {}),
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
        n <= 250000 && batch <= 10000 && (!bulk || batch % 500 === 0) &&
        n % batch === 0 && (shape === "click" || shape === "product"),
        "expected N BATCH CLIENTS [product] with N <= 250000 divisible by BATCH; BATCH <= 500 or a multiple of 500 up to 10000");
    const logicalSize = Math.min(batch, 500);
    const logicalCount = n / logicalSize;
    const perRequest = batch / logicalSize;
    const expected = new Map<number, number>();
    const bodies = Array.from({ length: n / batch }, (_, i) => {
        const events = Array.from({ length: batch }, (_, j) => {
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
        });
        if (!bulk) return JSON.stringify({ events });
        const batches = Array.from({ length: perRequest }, (_, k) => ({
            events: events.slice(k * logicalSize, (k + 1) * logicalSize),
        }));
        return JSON.stringify({ batches });
    });
    function verify({ sequence, groups, bytes_supplied, scanned }: {
        sequence: number; groups: { actor: number; count: number }[]; bytes_supplied: number; scanned: number;
    }) {
        assert.equal(sequence, logicalCount);
        assert(Number.isSafeInteger(bytes_supplied) && bytes_supplied >= 0);
        assert(Number.isSafeInteger(scanned) && scanned >= 0);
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
                const result = await request(ingestPath, bodies[i]);
                ingest.push(now() - t);
                const rows = bulk ? result.receipts : [result];
                assert(Array.isArray(rows) && rows.length === perRequest, "incorrect receipt count");
                for (const r of rows) {
                    assert.equal(r.accepted, logicalSize);
                    assert.equal(r.duplicates, 0);
                    assert(Number.isInteger(r.sequence) && r.sequence > 0 && r.sequence <= logicalCount);
                    assert(!receipts.has(r.sequence), `duplicate sequence ${r.sequence}`);
                    receipts.add(r.sequence);
                }
            }
        }));
        const end = now();
        const ingestion = sample(baseline);
        assert.equal(receipts.size, logicalCount);
        stage = "publication";
        const bytes = await catchup(logicalCount);
        const published = now();
        const publication = sample(baseline);
        await stop();

        stage = "cold reader";
        const launch = now();
        const first = await start("-");
        const cold = now() - launch;
        const startup = sample();
        verify(first);
        const coldMetrics = sqlMetrics(1);
        async function measure(alternating: boolean) {
            stage = alternating ? "alternating reader" : "warm reader";
            const ms: number[] = [];
            let supplied = 0, scanned = 0;
            const base = sample().cpu_ms;
            for (let i = 0; i < 200; i++) {
                const t = now();
                const result = await request("sql", alternating && i % 2 === 0 ? alternate : sql);
                ms.push(now() - t);
                verify(result);
                supplied += result.bytes_supplied;
                scanned += result.scanned;
            }
            if (alternating) assert.equal(cache.get("hit") ?? 0, 0, "alternating SQL cache hits");
            return {
                ...sample(base), latency_ms: latency(ms), ...sqlMetrics(ms.length),
                ...(alternating ? { avg_bytes_supplied: supplied / ms.length, avg_scanned: scanned / ms.length } : {}),
            };
        }
        const warm = await measure(false);
        const alternating = await measure(true);
        return {
            n, batch, clients, shape, parts,
            ingest: { eps: Math.round(n * 1000 / (end - begin)), latency_ms: latency(ingest), ...ingestion },
            through_publication: { eps: Math.round(n * 1000 / (published - begin)), catchup_ms: round(published - end), bytes, ...publication },
            cold: { ms: round(cold), ...startup, ...coldMetrics, bytes_supplied: first.bytes_supplied, scanned: first.scanned },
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
