import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
    closeSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statfsSync, writeSync,
} from "node:fs";

const db = "/scratch/db";
const filler = "/scratch/filler";
const capacity = 32 * 1024 * 1024;
const env = {
    PATH: process.env.PATH,
    MICROLYTICS_TOKEN: randomUUID(),
    MICROLYTICS_WRITE_TOKEN: randomUUID(),
};
const occurred_ms = Date.now();
const acknowledged = [1, 2, 3];
const maxProbes = 32;
const summary: Record<string, unknown> = {};
const abort = new AbortController();
let child: Bun.Subprocess | undefined;
let port = 8080;
let stage = "setup";

function cancel(reason: string) {
    abort.abort(new Error(reason));
    child?.kill("SIGKILL");
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => cancel(signal));
}

function setup() {
    assert.equal(process.platform, "linux");
    const mounts = readFileSync("/proc/self/mountinfo", "utf8").split("\n");
    assert(mounts.some(line => /^\d+ \d+ \d+:\d+ \/ \/scratch rw,.* - tmpfs tmpfs /.test(line)),
        "requires a dedicated /scratch tmpfs");
    const fs = statfsSync("/scratch");
    assert.equal(fs.type, 0x01021994);
    assert.equal(fs.blocks * fs.bsize, capacity);
    assert.deepEqual(readdirSync("/scratch"), []);
    mkdirSync(db, { mode: 0o700 });
}

function fill(fd: number) {
    const block = Buffer.alloc(65536, 1);
    let bytes = 0;
    while (bytes <= capacity) {
        try {
            const n = writeSync(fd, block, 0, Math.min(block.length, capacity + 1 - bytes));
            assert(n > 0, "filler write stalled");
            bytes += n;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOSPC") throw error;
            assert.equal(statfsSync("/scratch").bfree, 0);
            return bytes;
        }
    }
    throw new Error("tmpfs exceeded filler limit");
}

async function request(path: string, body?: object) {
    const token = path === "events" ? env.MICROLYTICS_WRITE_TOKEN : env.MICROLYTICS_TOKEN;
    const health = path === "healthz";
    const response = await fetch(`http://127.0.0.1:${port}/${health ? path : `v1/${path}`}`, {
        method: body ? "POST" : "GET", redirect: "error",
        headers: health ? {} : { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(3000)]),
        body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
}

async function ok(path: string, body?: object) {
    const result = await request(path, body);
    assert.equal(result.status, 200, `${path}: ${JSON.stringify(result)}`);
    return result.data;
}

async function serve() {
    abort.signal.throwIfAborted();
    child = Bun.spawn(["microlytics", "serve", db, "1", "1", String(port)], {
        env, stdin: "ignore", stdout: "ignore", stderr: "ignore",
    });
    const deadline = performance.now() + 10000;
    while (true) {
        assert(child.exitCode === null && !child.signalCode, "server exited during startup");
        try {
            assert.deepEqual(await ok("scope"), { project: 1, environment: 1 });
            return;
        } catch (error) {
            if (performance.now() >= deadline || (error as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw error;
            await Bun.sleep(100);
        }
    }
}

async function stop() {
    if (!child) return;
    child.kill("SIGKILL");
    await child.exited;
    const signal = child.signalCode;
    child = undefined;
    assert.equal(signal, "SIGKILL");
}

function batch(id: number) {
    return { events: [{ id, actor: 1, session: id, occurred_ms, name: "checkout" }] };
}

async function count(session?: number) {
    return (await ok("query", { start_ms: occurred_ms - 1, end_ms: occurred_ms + 1, session })).events;
}

async function ingest(id: number, duplicate: boolean) {
    const receipt = await ok("events", batch(id));
    assert.equal(receipt.accepted, duplicate ? 0 : 1);
    assert.equal(receipt.duplicates, duplicate ? 1 : 0);
    return receipt;
}

async function run() {
    setup();
    try {
        stage = "seed";
        await serve();
        assert.deepEqual(await ok("healthz"), { ok: true });
        for (const id of acknowledged) await ingest(id, false);
        summary.acknowledged = acknowledged;
        stage = "disk full";
        let pending: number | undefined;
        const fd = openSync(filler, "wx", 0o600);
        try {
            summary.filler_bytes = fill(fd);
            // The WAL may still have space in its last allocated page.
            for (let i = 0; i < maxProbes; i++) {
                const id = acknowledged.length + 1;
                const result = await request("events", batch(id));
                if (i === 0) summary.first_probe = result;
                if (result.status !== 200) {
                    pending = id;
                    summary.failure = { id, ...result };
                    assert.equal(result.status, 503);
                    assert(["storage", "unknown"].includes(result.data.code));
                    assert(!("accepted" in result.data), "unexpected receipt");
                    break;
                }
                assert.equal(result.data.accepted, 1);
                assert.equal(result.data.duplicates, 0);
                acknowledged.push(id);
            }
            assert(pending !== undefined, `no write failed in ${maxProbes} probes`);
            stage = "poisoned storage";
            summary.healthz = await request("healthz");
            const status = await request("status");
            summary.status = status;
            assert.deepEqual(summary.healthz, { status: 503, data: { ok: false } });
            assert.equal(status.status, 503);
            assert.equal(status.data.code, "poisoned");
            const denied = await request("events", batch(pending));
            summary.denied = denied;
            assert.equal(denied.status, 503);
            assert.equal(denied.data.code, "poisoned");
            assert(!("accepted" in denied.data), "poisoned storage acknowledged a write");
        } finally {
            closeSync(fd);
            rmSync(filler);
        }
        stage = "reopen";
        await stop();
        port++;
        await serve();
        summary.recovered_healthz = await request("healthz");
        assert.deepEqual(summary.recovered_healthz, { status: 200, data: { ok: true } });
        for (const id of acknowledged) {
            assert.equal(await count(id), 1, `lost acknowledged event ${id}`);
            await ingest(id, true);
        }
        stage = "retry";
        const recovered = await count(pending);
        assert(recovered === 0 || recovered === 1);
        summary.retry = await ingest(pending, recovered === 1);
        await ingest(pending, true);
        assert.equal(await count(pending), 1);
        summary.events = await count();
        assert.equal(summary.events, acknowledged.length + 1);
    } finally {
        try {
            await stop();
        } finally {
            rmSync(db, { recursive: true, force: true });
        }
    }
}

function report(result: object) {
    console.log(JSON.stringify(result)
        .replaceAll(env.MICROLYTICS_TOKEN, "[redacted]")
        .replaceAll(env.MICROLYTICS_WRITE_TOKEN, "[redacted]"));
}

const timer = setTimeout(() => cancel("test timeout"), 45000);
try {
    await run();
    abort.signal.throwIfAborted();
    report({ ok: true, ...summary });
} catch (error) {
    report({ ok: false, stage, ...summary, error: String(abort.signal.reason ?? error) });
    process.exitCode = 1;
} finally {
    clearTimeout(timer);
}
