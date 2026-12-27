import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";

const lab = {
    MICROLYTICS_RUSTFS_LAB: "1",
    MICROLYTICS_BUCKET: "microlytics-lab",
    AWS_ACCESS_KEY_ID: "lab-local",
    AWS_SECRET_ACCESS_KEY: "lab-disposable-only",
};
const env = {
    ...lab,
    PATH: process.env.PATH,
    MICROLYTICS_TOKEN: randomUUID(),
    MICROLYTICS_WRITE_TOKEN: randomUUID(),
    MICROLYTICS_CHECKPOINT_MS: "1000",
    MICROLYTICS_RECORDINGS: "1",
};
const project = randomInt(1, 2 ** 48 - 1);
const scope = [String(project), "1"];
const aborted = new AbortController();
let child: Bun.Subprocess | undefined;
let port = 8080;
let stage = "setup";

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
        aborted.abort(new Error(signal));
        child?.kill("SIGKILL");
    });
}

function launch(...args: string[]) {
    aborted.signal.throwIfAborted();
    child = Bun.spawn(["microlytics", ...args], {
        env, stdin: "ignore", stdout: 2, stderr: "inherit",
    });
    return child;
}

async function stop() {
    if (!child) return;
    child.kill("SIGKILL");
    await child.exited;
    child = undefined;
}

async function request(path: string, method = "GET", data?: object, expected = 200) {
    const writer = ["events", "logs/batch"].includes(path) || method === "PUT";
    const token = writer ? env.MICROLYTICS_WRITE_TOKEN : env.MICROLYTICS_TOKEN;
    const binary = Buffer.isBuffer(data);
    const response = await fetch(`http://127.0.0.1:${port}/v1/${path}`, {
        method, redirect: "error",
        signal: AbortSignal.any([aborted.signal, AbortSignal.timeout(3000)]),
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": binary ? "application/octet-stream" : "application/json",
            ...(path === "logs/batch" ? { "Idempotency-Key": "recovery-log" } : {}),
        },
        body: binary ? data : JSON.stringify(data),
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, expected, `${method} ${path}: ${response.status} ${bytes.toString("utf8", 0, 256)}`);
    return bytes;
}

async function json(path: string, data?: object) {
    return JSON.parse((await request(path, data ? "POST" : "GET", data)).toString());
}

async function serve(dir: string) {
    const server = launch("serve", dir, ...scope, String(port));
    const deadline = performance.now() + 15000;
    while (true) {
        aborted.signal.throwIfAborted();
        assert(server.exitCode === null && !server.signalCode, `server exited on port ${port}`);
        try {
            assert.deepEqual(await json("scope"), { project, environment: 1 });
            return;
        } catch (error) {
            if (performance.now() >= deadline || (error as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw error;
            await Bun.sleep(100);
        }
    }
}

async function recover(dir: string) {
    const server = child;
    await stop();
    aborted.signal.throwIfAborted();
    assert.equal(server?.signalCode, "SIGKILL", "server exited before simulated host loss");
    const restore = launch("restore", dir, ...scope);
    const timer = setTimeout(() => restore.kill("SIGKILL"), 30000);
    try {
        assert.equal(await restore.exited, 0, `restore failed: ${restore.signalCode ?? restore.exitCode}`);
    } finally {
        clearTimeout(timer);
    }
    child = undefined;
    port++;
    await serve(dir);
}

const occurred_ms = Date.now();
const event = { id: 1, actor: 2, session: 3, occurred_ms, name: "checkout" };
const log = { session: 3, occurred_ms, service: "checkout" };
const recording = "recordings/3";
const chunk = `${recording}/0`;
const replay = Buffer.from([0, 255, 1, 128, 13, 10, 0, 42]);

async function ingest(retry: boolean) {
    for (const [path, batch] of [["events", { events: [event] }], ["logs/batch", { logs: [log] }]] as const) {
        const receipt = await json(path, batch);
        assert.equal(receipt.accepted, retry ? 0 : 1, `${path} accepted`);
        assert.equal(receipt.duplicates, retry ? 1 : 0, `${path} duplicates`);
        assert.equal(receipt.sequence, 1, `${path} sequence`);
    }
}

async function verify(erased: boolean) {
    const filter = { start_ms: occurred_ms - 1, end_ms: occurred_ms + 1, session: 3 };
    assert.equal((await json("query", filter)).events, 1);
    const result = await json("logs/query", { ...filter, limit: 10 });
    assert.equal(result.matched, 1);
    assert.equal(result.logs.length, 1);
    assert.equal(result.logs[0].service, log.service);
    const session = await json("sessions/3");
    assert.equal(session.erased, erased);
    assert.equal(session.chunks, erased ? 0 : 1);
    assert.equal(session.recording_bytes, erased ? 0 : replay.length);
    if (erased) {
        await request(chunk, "GET", undefined, 404);
    } else {
        assert.deepEqual(await request(chunk), replay);
    }
}

type Backup = { generation: string; recording_revision: number };

async function checkpoint(previous?: Backup): Promise<Backup> {
    const deadline = performance.now() + 30000;
    while (true) {
        const status = await json("status");
        const { local, remote } = status;
        assert.equal(remote.enabled, true);
        assert.equal(local.sequence, 1);
        assert.equal(local.log_sequence, 1);
        assert(Number.isSafeInteger(local.recording_revision) &&
            local.recording_revision > (previous?.recording_revision ?? 0), "recording revision did not advance");
        if (remote.backed_up === true && !remote.last_error &&
            remote.sequence === local.sequence && remote.log_sequence === local.log_sequence &&
            remote.recording_revision === local.recording_revision &&
            typeof remote.generation === "string" && remote.generation && remote.generation !== previous?.generation) {
            return { generation: remote.generation, recording_revision: remote.recording_revision };
        }
        if (performance.now() >= deadline) throw new Error(`checkpoint timeout: ${JSON.stringify(status)}`);
        await Bun.sleep(200);
    }
}

async function run() {
    for (const [key, value] of Object.entries(lab)) {
        if (process.env[key] !== value) throw new Error(`RustFS lab configuration required: ${key}`);
    }
    const root = mkdtempSync("/tmp/microlytics-recovery-");
    try {
        stage = "seed";
        await serve(`${root}/source`);
        await ingest(false);
        await request(chunk, "PUT", replay);
        await verify(false);
        stage = "initial checkpoint";
        const initial = await checkpoint();
        stage = "restore and deduplicate";
        await recover(`${root}/restored`);
        await verify(false);
        await ingest(true);
        await request(chunk, "PUT", replay);
        await verify(false);
        const before = await json("status");
        assert.equal(before.local.recording_revision, initial.recording_revision);
        stage = "recording deletion";
        await request(recording, "DELETE");
        await verify(true);
        const deleted = await checkpoint(initial);
        stage = "restore after deletion";
        await recover(`${root}/deleted`);
        await verify(true);
        await ingest(true);
        await request(chunk, "PUT", replay, 403);
        await verify(true);
        assert.equal((await json("status")).local.recording_revision, deleted.recording_revision);
        return { initial, deleted };
    } finally {
        await stop();
        rmSync(root, { recursive: true, force: true });
    }
}

try {
    const result = await run();
    aborted.signal.throwIfAborted();
    console.log(JSON.stringify({ ok: true, project, ...result }));
} catch (error) {
    console.log(JSON.stringify({ ok: false, project, stage, error: String(aborted.signal.reason ?? error) }));
    process.exitCode = 1;
}
