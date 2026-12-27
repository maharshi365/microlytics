import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";

const lab = {
    MICROLYTICS_RUSTFS_LAB: "1",
    MICROLYTICS_BUCKET: "microlytics-lab",
    AWS_ACCESS_KEY_ID: "lab-local",
    AWS_SECRET_ACCESS_KEY: "lab-disposable-only",
};
const project = randomInt(1, 2 ** 48 - 1);
const writeToken = randomUUID();
type Instance = {
    role: "writer" | "reader";
    port: number;
    token: string;
    child?: Bun.Subprocess;
};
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

async function stop(instance: Instance, simulateCrash = false) {
    const child = instance.child;
    if (!child) return;
    child.kill("SIGKILL");
    await child.exited;
    instance.child = undefined;
    if (simulateCrash) assert.equal(child.signalCode, "SIGKILL", `${instance.role} exited before crash`);
}

async function request(instance: Instance, path: string, data?: object, token = instance.token,
    expected: number | "4xx" | "auth" | "refresh" = 200, headers: Record<string, string> = {}) {
    aborted.signal.throwIfAborted();
    const response = await fetch(`http://127.0.0.1:${instance.port}/v1/${path}`, {
        method: data ? "POST" : "GET", redirect: "error",
        signal: AbortSignal.any([aborted.signal, AbortSignal.timeout(5000)]),
        headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...headers,
        },
        body: JSON.stringify(data),
    });
    const text = await response.text();
    const status = response.status;
    if (expected === "refresh" && status === 503) return undefined;
    const valid = expected === "4xx" ? status >= 400 && status < 500 :
        expected === "auth" ? status === 401 || status === 403 : status === (expected === "refresh" ? 200 : expected);
    assert(valid, `${instance.role} ${path}: expected ${expected}, got ${status} ${text.slice(0, 256)}`);
    if (status === 200) return JSON.parse(text);
}

async function serve(instance: Instance, dir: string) {
    aborted.signal.throwIfAborted();
    const child = instance.child = Bun.spawn(["microlytics", "serve", dir, String(project), "1", String(instance.port)], {
        env: {
            ...lab, PATH: process.env.PATH,
            MICROLYTICS_ROLE: instance.role,
            MICROLYTICS_TOKEN: instance.token,
            ...(instance === writer ? { MICROLYTICS_WRITE_TOKEN: writeToken, MICROLYTICS_CHECKPOINT_MS: "1000" } : {}),
        },
        stdin: "ignore", stdout: 2, stderr: "inherit",
    });
    const deadline = performance.now() + 15000;
    while (true) {
        assert(child.exitCode === null && !child.signalCode, `${instance.role} exited during startup`);
        try {
            assert.deepEqual(await request(instance, "scope"), { project, environment: 1 });
            return;
        } catch (error) {
            if (performance.now() >= deadline || (error as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw error;
            await Bun.sleep(100);
        }
    }
}

const epoch = Date.now();
const filter = { start_ms: epoch - 1, end_ms: epoch + 10, session: 3 };
const analytics = [
    ["query", filter, "X-Microlytics-Min-Sequence"],
    ["sql", { sql: "SELECT actor, count(*) FROM events GROUP BY actor" }, "X-Microlytics-Min-Sequence"],
    ["logs/query", { ...filter, limit: 10 }, "X-Microlytics-Min-Log-Sequence"],
] as const;

function mutations(id: number) {
    const occurred_ms = epoch + id;
    return [
        ["events", { events: [{ id, actor: 2, session: 3, occurred_ms, name: "checkout" }] }, {}],
        ["logs/batch", { logs: [{ session: 3, occurred_ms, service: `checkout${id}` }] },
            { "Idempotency-Key": `instances-${id}` }],
    ] as const;
}

async function publish(sequence: number) {
    for (const [path, batch, headers] of mutations(sequence)) {
        const receipt = await request(writer, path, batch, writeToken, 200, headers);
        assert.equal(receipt.accepted, 1, `${path} accepted`);
        assert.equal(receipt.sequence, sequence, `${path} sequence`);
    }
    const deadline = performance.now() + 30000;
    while (true) {
        const status = await request(writer, "status");
        const { local, remote } = status;
        assert.equal(local.sequence, sequence);
        assert.equal(local.log_sequence, sequence);
        assert.equal(remote.enabled, true);
        if (remote.backed_up === true && !remote.last_error &&
            remote.sequence === sequence && remote.log_sequence === sequence) return remote.generation;
        if (performance.now() >= deadline) throw new Error(`checkpoint timeout: ${JSON.stringify(status)}`);
        await Bun.sleep(200);
    }
}

async function verify(sequence: number) {
    const deadline = performance.now() + 30000;
    for (const [path, body, header] of analytics) {
        let result;
        while (true) {
            result = await request(reader, path, body, reader.token, "refresh", { [header]: String(sequence) });
            if (result !== undefined) break;
            if (performance.now() >= deadline) throw new Error(`${path} did not reach sequence ${sequence}`);
            await Bun.sleep(200);
        }
        if (path === "query") assert.equal(result.events, sequence);
        if (path === "sql") assert.deepEqual(result.groups, [{ actor: 2, count: sequence }]);
        if (path === "logs/query") {
            assert.equal(result.matched, sequence);
            assert.deepEqual(result.logs.map((log: { service: string }) => log.service).sort(),
                Array.from({ length: sequence }, (_, i) => `checkout${i + 1}`));
        }
    }
}

async function run() {
    for (const [key, value] of Object.entries(lab)) {
        if (process.env[key] !== value) throw new Error(`RustFS lab configuration required: ${key}`);
    }
    const root = mkdtempSync("/tmp/microlytics-instances-");
    const volume = `${root}/writer`;
    try {
        stage = "writer authorization";
        await serve(writer, volume);
        for (const token of ["", reader.token, writeToken]) await request(writer, "status", undefined, token, "auth");
        for (const [path, batch, headers] of mutations(9)) {
            for (const token of ["", reader.token]) await request(writer, path, batch, token, "auth", headers);
        }
        for (const [path, body] of analytics) await request(writer, path, body, writer.token, "4xx");
        stage = "initial publication";
        const initial = await publish(1);
        await stop(writer, true);

        stage = "cold reader without writer";
        await serve(reader, "-");
        await verify(1);
        stage = "reader authorization and future sequences";
        for (const [path, batch, headers] of mutations(9)) {
            await request(reader, path, batch, reader.token, "4xx", headers);
        }
        for (const [path, body, header] of analytics) {
            for (const token of ["", writer.token, writeToken]) await request(reader, path, body, token, "auth");
            await request(reader, path, body, reader.token, 503, { [header]: "2" });
        }

        stage = "writer reboot and live reader refresh";
        await serve(writer, volume);
        const refreshed = await publish(2);
        await verify(2);
        await stop(reader, true);

        stage = "publication without reader";
        const latest = await publish(3);
        stage = "reader restart";
        await serve(reader, "-");
        await verify(3);
        return { initial, refreshed, latest };
    } finally {
        await Promise.all([stop(reader), stop(writer)]);
        rmSync(root, { recursive: true, force: true });
    }
}

const timer = setTimeout(() => abort("instances deadline exceeded"), 150000);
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
