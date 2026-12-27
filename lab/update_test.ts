import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { closeSync, constants, copyFileSync, lstatSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";

const binary = "/usr/local/bin/microlytics";
const project = randomInt(1, 2 ** 48 - 1);
const admin = randomUUID();
const writer = randomUUID();
const updater = randomUUID();
const status = "/_update/status";
const chunk = "/v1/recordings/1/0";
const replay = Buffer.from([0, 255, 1, 128, 13, 10, 0, 42]);
const occurred_ms = Date.now();
const range = { start_ms: occurred_ms - 1, end_ms: occurred_ms + 1 };
const aborted = new AbortController();
const started = performance.now();
const latency: number[] = [];
let events = 0;
let logs = 0;
let reads = 0;
let running = false;
let stage = "setup";

function report(fields: object) {
    console.log(JSON.stringify({
        stage, elapsed_ms: Math.round(performance.now() - started), events, logs, reads, ...fields,
    }));
}

async function request(path: string, token: string, data?: object, key?: string, expected = [200]) {
    const binary = Buffer.isBuffer(data);
    const method = binary ? "PUT" : data ? "POST" : "GET";
    const begin = performance.now();
    const response = await fetch(`http://127.0.0.1:18080${path}`, {
        method, redirect: "error", keepalive: false,
        signal: AbortSignal.any([aborted.signal, AbortSignal.timeout(15000)]),
        headers: {
            ...(token && { Authorization: `Bearer ${token}` }),
            "Content-Type": binary ? "application/octet-stream" : "application/json",
            ...(key && { "Idempotency-Key": key }),
        },
        body: binary ? data : JSON.stringify(data),
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    if (running && path !== status) latency.push(performance.now() - begin);
    assert(expected.includes(response.status), `${method} ${path}: ${response.status} ${bytes.toString("utf8", 0, 200)}`);
    if (response.status !== 200) return;
    if (path === chunk && method === "GET") {
        assert.equal(response.headers.get("content-type")?.split(";")[0], "application/octet-stream");
        assert.deepEqual(bytes, replay);
        return;
    }
    return JSON.parse(bytes.toString());
}

async function checkGateway(port: number) {
    const info = await request(status, updater);
    assert.equal(info.paused, false);
    assert.equal(info.port, port);
    for (const count of [info.inflight, info.waiting]) assert(Number.isSafeInteger(count) && count >= 0);
    assert.deepEqual(await request("/v1/scope", admin), { project, environment: 1 });
    for (const token of ["", writer, admin]) await request(status, token, undefined, undefined, [401, 403]);
    await request("/v1/scope", updater, undefined, undefined, [401]);
    await request("/v1/scope", writer, undefined, undefined, [403]);
    await request(chunk, admin);
    report({ port });
}

function event(id: number) {
    return { id, actor: id, session: id, occurred_ms, name: "checkout", properties: { step: id } };
}

async function ingest(kind: "event" | "log") {
    const id = (kind === "event" ? events : logs) + 1;
    const receipt = kind === "event"
        ? await request("/v1/events", writer, { events: [event(id)] })
        : await request("/v1/logs/batch", writer, {
            logs: [{ session: id, occurred_ms, service: "checkout", body: `log-${id}` }],
        }, `update-log-${id}`);
    assert.equal(receipt.accepted, 1);
    assert.equal(receipt.duplicates, 0);
    assert.equal(receipt.sequence, id);
    if (kind === "event") events++;
    else logs++;
}

async function snapshot(live = true) {
    const floor = events;
    const result = await request("/v1/query", admin, { ...range, distinct: true });
    assert(result.events >= floor && result.events <= events + Number(live));
    assert.equal(result.sessions, result.events);
    assert.equal(result.sequence, result.events);
    const minLogs = logs;
    const page = await request("/v1/logs/query", admin, { ...range, limit: 1 });
    assert(page.matched >= minLogs && page.matched <= logs + Number(live));
    assert.equal(page.sequence, page.matched);
    await request(chunk, admin);
    reads++;
}

async function verify() {
    await snapshot(false);
    for (let session = 1; session <= events; session++) {
        const page = await request("/v1/timeline", admin, { session });
        assert.equal(page.more, false);
        assert.equal(page.events.length, 1);
        assert.deepEqual(page.events[0].event, event(session));
    }
    for (let session = 1; session <= logs; session++) {
        const page = await request("/v1/logs/query", admin, { ...range, session, limit: 2 });
        assert.equal(page.matched, 1);
        assert.equal(page.logs.length, 1);
        assert.equal(page.logs[0].body, `log-${session}`);
    }
}

async function continuous(work: () => Promise<void>) {
    try {
        while (running) {
            await work();
            await Bun.sleep(10);
        }
    } catch (error) {
        aborted.abort(error);
    }
}

async function progress() {
    const before = [events, logs, reads];
    while (events === before[0] || logs === before[1] || reads === before[2]) {
        aborted.signal.throwIfAborted();
        await Bun.sleep(5);
    }
}

async function run(root: string) {
    const data = `${root}/data`;
    const fifo = `${data}.update`;
    const next = `${root}/next`;
    const bad = `${root}/bad`;
    copyFileSync(binary, next);
    writeFileSync(bad, "#!/bin/sh\nexit 42\n", { mode: 0o755 });
    const child = Bun.spawn(["sh", "/tmp/update.sh", data, String(project), "1", binary], {
        env: {
            PATH: process.env.PATH, MICROLYTICS_TOKEN: admin, MICROLYTICS_WRITE_TOKEN: writer,
            MICROLYTICS_UPDATE_TOKEN: updater, MICROLYTICS_RECORDINGS: "1",
        },
        detached: true, stdin: "ignore", stdout: "pipe", stderr: "inherit",
    });
    function stop() {
        try {
            process.kill(-child.pid, "SIGKILL");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
    }
    aborted.signal.addEventListener("abort", stop, { once: true });
    const lines = createInterface({ input: Readable.fromWeb(child.stdout) })[Symbol.asyncIterator]();
    async function transition(state: string, port: number, path?: string) {
        stage = state;
        if (path) {
            assert(lstatSync(fifo).isFIFO());
            const fd = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
            try {
                writeFileSync(fd, `${path}\n`);
            } finally {
                closeSync(fd);
            }
        }
        const line = await lines.next();
        assert(!line.done, `supervisor exited before ${state}`);
        assert.equal(JSON.parse(line.value).state, state, line.value);
        if (!path) {
            await ingest("event");
            await ingest("log");
            await request(chunk, writer, replay);
        }
        await checkGateway(port);
    }
    let workers: Promise<void>[] = [];
    try {
        await transition("ready", 18081);
        running = true;
        workers = [continuous(() => ingest("event")), continuous(() => ingest("log")), continuous(snapshot)];
        await progress();
        await transition("updated", 18082, next);
        await progress();
        await transition("rolled_back", 18082, bad);
        await progress();
        running = false;
        await Promise.all(workers);
        aborted.signal.throwIfAborted();
        stage = "verify";
        await verify();
    } finally {
        running = false;
        aborted.signal.removeEventListener("abort", stop);
        stop();
        await Promise.all([child.exited, ...workers]);
    }
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => aborted.abort(new Error(signal)));
}
const timer = setTimeout(() => aborted.abort(new Error("update test exceeded 60s")), 60000);
const root = mkdtempSync("/tmp/microlytics-update-");
try {
    await run(root);
    aborted.signal.throwIfAborted();
    latency.sort((a, b) => a - b);
    report({
        ok: true, requests: latency.length, client_errors: 0,
        p95_ms: Math.ceil(latency[Math.ceil(latency.length * 0.95) - 1]),
        max_ms: Math.ceil(latency.at(-1)!),
    });
} catch (error) {
    report({ ok: false, error: String(aborted.signal.reason ?? error) });
    process.exitCode = 1;
} finally {
    clearTimeout(timer);
    rmSync(root, { recursive: true, force: true });
}
