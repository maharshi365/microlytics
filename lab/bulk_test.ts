import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";

const admin = randomUUID();
const writer = randomUUID();
const env = {
    PATH: process.env.PATH,
    MICROLYTICS_ROLE: "combined",
    MICROLYTICS_TOKEN: admin,
    MICROLYTICS_WRITE_TOKEN: writer,
    MICROLYTICS_BULK: "1",
    MICROLYTICS_BINARY_WRITES: process.env.MICROLYTICS_BINARY_WRITES ?? "0",
    MICROLYTICS_COMPACT_MS: "0",
};
const aborted = new AbortController();
let child: Bun.Subprocess | undefined;
let port = 8080;
const bulk = "events/bulk";
const url = (path: string) => `http://127.0.0.1:${port}/v1/${path}`;
const deadline = (ms: number) => AbortSignal.any([aborted.signal, AbortSignal.timeout(ms)]);

function abort(reason: string) {
    aborted.abort(new Error(reason));
    child?.kill("SIGKILL");
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => abort(signal));
}

async function request(path: string, data?: object, token: string = admin, expected = 200,
    signal = deadline(15000)) {
    const response = await fetch(url(path), {
        method: data ? "POST" : "GET", body: JSON.stringify(data),
        signal, redirect: "error", keepalive: false,
        headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
    });
    const text = await response.text();
    assert.equal(response.status, expected, `${path}: ${response.status} ${text.slice(0, 256)}`);
    if (expected === 200) return JSON.parse(text);
}

async function serve(dir: string) {
    const signal = deadline(15000);
    signal.throwIfAborted();
    port++;
    child = Bun.spawn(["microlytics", "serve", dir, "1", "1", String(port)], {
        env, stdin: "ignore", stdout: 2, stderr: "inherit",
    });
    while (true) {
        signal.throwIfAborted();
        assert(child.exitCode === null && !child.signalCode, "server exited during startup");
        try {
            assert.deepEqual(await request("scope", undefined, admin, 200, signal), { project: 1, environment: 1 });
            break;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw error;
            await Bun.sleep(50);
        }
    }
    const status = await request("status", undefined, admin, 200, signal);
    assert.equal(status.role, "combined");
    assert.equal(status.local.durability, "local_wal");
    assert.equal(status.remote.enabled, false);
}

async function stop() {
    if (!child) return;
    const server = child;
    child = undefined;
    if (server.exitCode === null && !server.signalCode) server.kill("SIGKILL");
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("SIGKILL timeout")), 5000);
    });
    try {
        await Promise.race([server.exited, timeout]);
    } finally {
        clearTimeout(timer!);
        server.unref();
    }
    assert.equal(server.signalCode, "SIGKILL", `unexpected server exit: ${server.exitCode}`);
}

const occurred_ms = Date.now();
const event = (id: number) => ({ id, actor: id, session: id, occurred_ms, name: "click" });
const batch = (...ids: number[]) => ({ events: ids.map(event) });
function full(offset: number) {
    return { batches: Array.from({ length: 20 }, (_, i) => ({
        events: Array.from({ length: 500 }, (_, j) => event(offset + i * 500 + j + 1)),
    })) };
}

type Receipt = { sequence: number; accepted: number; duplicates: number };
function check(result: { receipts: Receipt[] }, expected: number[][]) {
    assert.deepEqual(result.receipts.map(r => [r.sequence, r.accepted, r.duplicates]), expected);
}

async function ingest(body: ReturnType<typeof full>, prior: number, retry: boolean) {
    const result = await request(bulk, body, writer);
    check(result, body.batches.map((_, i) => retry ? [prior + 20, 0, 500] : [prior + i + 1, 500, 0]));
}

async function verify(...allowed: number[]) {
    const { sequence, groups } = await request("sql", { sql: "SELECT actor, count(*) FROM events GROUP BY actor" });
    assert(allowed.includes(sequence), `unexpected recovered sequence ${sequence}, expected ${allowed}`);
    const count = sequence === 43 ? 20004 : sequence === 42 ? 20002 : sequence * 500;
    assert.equal(groups.length, count);
    for (let i = 0; i < count; i++) {
        assert.deepEqual(groups[i], { actor: i + 1, count: 1 });
    }
    return sequence;
}

// Start the crash timer only after the entire POST has been handed to the socket.
async function interrupt(body: ReturnType<typeof full>) {
    const payload = JSON.stringify(body);
    const signal = deadline(15000);
    const server = child!;
    await new Promise<void>((resolve, reject) => {
        let killed = false;
        const req = httpRequest(url(bulk), {
            method: "POST", signal, agent: false,
            headers: {
                Authorization: `Bearer ${writer}`, "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
            },
        });
        let timer: ReturnType<typeof setTimeout>;
        req.once("finish", () => {
            timer = setTimeout(() => {
                killed = true;
                server.kill("SIGKILL");
            }, 5);
        });
        req.once("response", response => {
            clearTimeout(timer);
            response.resume();
            reject(new Error(`bulk replied before interruption: ${response.statusCode}`));
        });
        req.once("error", (error: NodeJS.ErrnoException) => {
            clearTimeout(timer);
            if (killed && error.code === "ECONNRESET") resolve();
            else reject(error);
        });
        req.end(payload);
    });
    await stop();
}

async function run(dir: string) {
    const first = full(0);
    const second = full(10000);
    await serve(dir);
    const probe = { batches: [batch(1)] };
    await request(bulk, probe, "", 401);
    await request(bulk, probe, randomUUID(), 401);
    await request("sql", { sql: "SELECT actor, count(*) FROM events GROUP BY actor" }, writer, 403);
    await request(bulk, { batches: [...first.batches, batch(10001)] }, writer, 413);
    await request(bulk, { batches: [{ events: [...first.batches[0].events, event(501)] }] }, writer, 413);
    await verify(0);

    await ingest(first, 0, false);
    await stop();
    await serve(dir);
    await verify(20);
    await ingest(first, 0, true);
    // A client can replay across the original batch boundary after losing a receipt.
    const replay = await request("events", batch(499, 500, 501, 502), writer);
    assert.deepEqual([replay.sequence, replay.accepted, replay.duplicates], [20, 0, 4]);
    await verify(20);

    await interrupt(second);
    await serve(dir);
    const recovered = await verify(20, 40);
    await ingest(second, 20, recovered === 40);
    await verify(40);

    const conflict = { ...event(20001), name: "changed" };
    await request(bulk, { batches: [batch(20001), batch(20002), { events: [conflict] }] }, admin, 409);
    await verify(40);
    await stop();
    await serve(dir);
    await verify(40);
    const mixed = { batches: [batch(20001), batch(20001, 20002), batch(20002)] };
    check(await request(bulk, mixed), [[41, 1, 0], [42, 1, 1], [42, 0, 1]]);
    await stop();
    await serve(dir);
    await verify(42);
    check(await request(bulk, mixed, writer), [[42, 0, 1], [42, 0, 2], [42, 0, 1]]);
    await verify(42);
    // Two senders race to flush the same buffered events through different routes.
    const shared = batch(20003, 20004);
    const [single, grouped] = await Promise.all([
        request("events", shared, writer),
        request(bulk, { batches: [shared] }, writer),
    ]);
    const receipts = [single, ...grouped.receipts].sort((a, b) => b.accepted - a.accepted);
    check({ receipts }, [[43, 2, 0], [43, 0, 2]]);
    await stop();
    await serve(dir);
    await verify(43);
    return recovered;
}

const root = mkdtempSync("/tmp/microlytics-bulk-");
const timeout = setTimeout(() => abort("bulk test exceeded 120s"), 120000);
try {
    const recovered = await run(root);
    aborted.signal.throwIfAborted();
    console.log(JSON.stringify({ recovered_sequence: recovered, events: 20004, sequence: 43 }));
} finally {
    clearTimeout(timeout);
    try {
        await stop();
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}
