// bun lab/parallel_scan.ts. Only worker caches start cold; RustFS and OS caches persist.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, freemem, tmpdir } from "node:os";
import { dirname, join } from "node:path";

const expected = [["1048576", "1125221731806375"]];
const now = () => Bun.nanoseconds();
const gib = 1024 ** 3;

// Same compiler inputs as object_restart.prepare. Build just the interactive lab binary.
function prepare(context: string) {
    const root = dirname(import.meta.dir);
    function copy(path: string) {
        const target = join(context, path);
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(join(root, path), target);
    }
    for (const file of ["workspace.blood", "package.blood", "package.lock"]) copy(file);
    for (const dir of ["core", "custom", "storage", "logs", "otlp", "remote", "product", "server", "lab"]) {
        for (const file of new Bun.Glob("**/*.blood").scanSync({ cwd: join(root, dir), onlyFiles: true })) {
            copy(join(dir, file));
        }
    }
    const source = readFileSync(join(import.meta.dir, "Dockerfile"), "utf8");
    const end = source.indexOf("RUN blood --frozen check");
    assert(end > 0 && !source.slice(0, end).includes("\nFROM "));
    writeFileSync(join(context, "Dockerfile"), source.slice(0, end) +
        "RUN blood --frozen build microlytics.lab.parallel_scan.main -o /usr/local/bin/parallel-scan\n");
}

async function* replies(stream: ReadableStream<Uint8Array>) {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of stream) {
        buffer += decoder.decode(chunk, { stream: true });
        assert(buffer.length < 65536, "oversized worker output");
        while (buffer.includes("\n")) {
            const end = buffer.indexOf("\n");
            const line = buffer.slice(0, end);
            buffer = buffer.slice(end + 1);
            yield JSON.parse(line);
        }
    }
    assert.equal(buffer, "");
}

type Task = { id: number, start_ns: string, elapsed_ns: number, partial: string,
    data_gets: number, data_bytes: number, cache_hits: number };

export function summarize(tasks: Task[], warm: boolean, projected: number) {
    const starts = tasks.map(t => BigInt(t.start_ns));
    const ends = tasks.map((t, i) => starts[i] + BigInt(t.elapsed_ns));
    const durations = tasks.map(t => t.elapsed_ns);
    let data_gets = 0, data_bytes = 0, cache_hits = 0, partial_bytes = 0;
    const workers = tasks.map(({ partial, ...t }, id) => {
        assert.equal(t.id, id);
        assert(Number.isSafeInteger(t.elapsed_ns) && t.elapsed_ns > 0);
        assert.equal(t.data_gets, warm ? 0 : 32 / tasks.length);
        assert.equal(t.cache_hits, warm ? 32 / tasks.length : 0);
        assert(Number.isSafeInteger(t.data_bytes) && (warm ? t.data_bytes === 0 : t.data_bytes > 0));
        const bytes = Buffer.byteLength(partial);
        assert(bytes > 0 && bytes < 4096);
        partial_bytes += bytes;
        data_gets += t.data_gets;
        data_bytes += t.data_bytes;
        cache_hits += t.cache_hits;
        return { ...t, partial_bytes: bytes };
    });
    assert.equal(data_bytes, warm ? 0 : projected);
    // Linux containers share CLOCK_MONOTONIC on the same Docker host.
    const overlap = ends.reduce((a, b) => a < b ? a : b) - starts.reduce((a, b) => a > b ? a : b);
    return { workers, data_gets, data_bytes, cache_hits, partial_bytes,
        common_overlap_ns: tasks.length === 1 || overlap < 0n ? 0 : Number(overlap),
        skew_ns: Math.max(...durations) - Math.min(...durations) };
}

async function run() {
    assert(availableParallelism() >= 6 && freemem() >= 4 * gib, "insufficient local resources");
    const project = `parallel-scan-${randomUUID()}`;
    const image = `${project}:compiler`;
    const dir = mkdtempSync(join(tmpdir(), `${project}-`));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        !/^(AWS_|COMPOSE_|MICROLYTICS_|DOCKER_HOST$|DOCKER_CONTEXT$|BUILDX_BUILDER$)/i.test(key)));
    const override = join(dir, "limits.json");
    const client = join(dir, "client.env");
    const compose = ["compose", "--project-name", project, "--env-file", join(dir, "empty.env"),
        "-f", join(import.meta.dir, "compose.yaml"), "-f", override];
    const active = new Set<Bun.Subprocess>();
    let interrupted = false;
    function interrupt() {
        interrupted = true;
        for (const child of active) child.kill();
    }
    function spawn(args: string[], cleanup = false) {
        if (!cleanup) assert(!interrupted, "interrupted");
        const child = Bun.spawn(["docker", ...args], { env, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
        if (!cleanup) active.add(child);
        child.exited.then(() => active.delete(child));
        return child;
    }
    async function docker(args: string[], cleanup = false) {
        const child = spawn(args, cleanup);
        child.stdin.end();
        const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
        assert.equal(code, 0, `docker ${args[0]} failed`);
        return output.trim();
    }
    function compute(name: string, cpus: number, ...args: string[]) {
        const child = spawn(["run", "--rm", "-i", "--pull=never", "--network", `${project}_default`,
            "--label", `scan=${project}`, "--name", `${project}-${name}`, "--env-file", client,
            "--cpus", String(cpus), "--memory", "512m", "--pids-limit", "256",
            "--entrypoint", "/usr/local/bin/parallel-scan", image, ...args]);
        const lines = replies(child.stdout);
        return {
            async read() {
                const reply = await lines.next();
                assert(!reply.done, `${name} closed stdout early`);
                return reply.value;
            },
            async send(value: unknown) {
                child.stdin.write(`${JSON.stringify(value)}\n`);
                await child.stdin.flush();
            },
            async close() {
                child.stdin.end();
                assert((await lines.next()).done);
                assert.equal(await child.exited, 0, name);
            },
        };
    }
    async function trial(rep: number, count: number, manifest: string, single: { answer: string[][], data_bytes: number }) {
        const name = `r${rep}-${count}`;
        const start = now();
        const coordinator = compute(`${name}-plan`, 0.5, "coordinate", String(count));
        const plan = await coordinator.read();
        const launch = now();
        assert.equal(plan.manifest, manifest);
        assert.equal(plan.tasks, count);
        assert(plan.open_ns > 0 && plan.plan_ns > 0);
        const pool = Array.from({ length: count }, (_, id) =>
            compute(`${name}-${id}`, 2 / count, "worker", String(count), String(id), plan.manifest));
        const startup_ns = await Promise.all(pool.map(async (worker, id) => {
            assert.equal(await worker.read(), id);
            return now() - launch;
        }));
        const open_ns = await Promise.all(pool.map(async worker => {
            const info = await worker.read();
            assert.equal(info.manifest, manifest);
            assert(info.open_ns > 0);
            return info.open_ns;
        }));
        const ready = now();
        async function scan(pass: number) {
            const dispatch = now();
            await Promise.all(pool.map(worker => worker.send(pass)));
            const tasks: Task[] = await Promise.all(pool.map(worker => worker.read()));
            const received = now();
            await coordinator.send(tasks.map(t => t.partial));
            const result = await coordinator.read();
            const end = now();
            assert.deepEqual(result.answer, single.answer);
            assert(result.elapsed_ns > 0);
            return { ...summarize(tasks, pass === 1, single.data_bytes), answer: result.answer,
                dispatch_to_partials_ns: received - dispatch, merge_ns: result.elapsed_ns,
                merge_roundtrip_ns: end - received, wall_ns: end - (pass ? dispatch : start) };
        }
        const cold = await scan(0);
        const warm = await scan(1);
        await Promise.all([coordinator, ...pool].map(child => child.close()));
        console.log(JSON.stringify({ rep, count, plan, coordinator_wall_ns: launch - start,
            startup_ns, open_ns, launch_to_ready_ns: ready - launch, cold, warm }));
        if (count > 1) assert(cold.common_overlap_ns > 0, "cold workers did not overlap");
    }
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    let built = false;
    const deadline = setTimeout(interrupt, 15 * 60 * 1000);
    try {
        const endpoint = await docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]);
        assert.match(endpoint, /^(unix|npipe):\/\//, "local Docker required");
        const [cores, memory] = (await docker(["info", "--format", "{{.NCPU}} {{.MemTotal}}"])).split(" ").map(Number);
        assert(cores >= 5 && memory >= 4 * gib, "insufficient Docker resources");
        const context = join(dir, "build");
        prepare(context);
        writeFileSync(join(dir, "empty.env"), "");
        const limits = { cpus: 1, mem_limit: "512m", pull_policy: "never" };
        writeFileSync(override, JSON.stringify({ services: { store: limits, init: limits },
            networks: { default: { internal: true } } }));
        writeFileSync(client, ["AWS_ACCESS_KEY_ID=lab-local", "AWS_SECRET_ACCESS_KEY=lab-disposable-only",
            "AWS_REGION=us-east-1", "AWS_EC2_METADATA_DISABLED=true", "TZ=UTC",
            "MICROLYTICS_RUSTFS_LAB=1", "MICROLYTICS_BUCKET=microlytics-lab"].join("\n"), { mode: 0o600 });
        await docker(["build", "--pull=false", "--target", "compiler", "-t", image, context]);
        built = true;
        await docker([...compose, "up", "--no-build", "--wait", "store"]);
        await docker([...compose, "run", "--rm", "--no-deps", "-T", "--label", `scan=${project}`, "init"]);
        const writer = compute("writer", 2, "publish");
        const manifest = await writer.read();
        await writer.close();
        assert.match(manifest, /^[a-f0-9]{64}$/);
        for (let rep = 1; rep <= 3; rep++) {
            const start = now();
            const reader = compute(`single-${rep}`, 2, "single");
            const info = await reader.read();
            const cold = await reader.read();
            const cold_wall_ns = now() - start;
            const repeat = now();
            await reader.send(1);
            const warm = await reader.read();
            const warm_wall_ns = now() - repeat;
            await reader.close();
            assert.equal(info.manifest, manifest);
            assert(info.open_ns > 0 && cold.elapsed_ns > 0 && warm.elapsed_ns > 0);
            assert(cold_wall_ns >= info.open_ns + cold.elapsed_ns && warm_wall_ns >= warm.elapsed_ns);
            assert.deepEqual(cold.answer, expected);
            assert.deepEqual(warm.answer, expected);
            assert.equal(cold.data_gets, 32);
            assert(cold.data_bytes > 0 && cold.cache_hits === 0);
            assert(warm.data_gets === 0 && warm.data_bytes === 0 && warm.cache_hits === 32);
            console.log(JSON.stringify({ rep, single: { info, cold, warm, cold_wall_ns, warm_wall_ns } }));
            for (const count of [1, 2, 4]) await trial(rep, count, manifest, cold);
        }
    } finally {
        clearTimeout(deadline);
        interrupt();
        await Promise.all([...active].map(child => child.exited));
        async function cleanup(args: string[]) {
            try { return await docker(args, true); }
            catch (error) { console.error(error); process.exitCode = 1; return ""; }
        }
        if (built) {
            const ids = await cleanup(["ps", "-aq", "--filter", `label=scan=${project}`]);
            if (ids) await cleanup(["rm", "-f", ...ids.split(/\s+/)]);
            await cleanup([...compose, "down", "--volumes", "--remove-orphans"]);
            await cleanup(["image", "rm", image]);
        }
        rmSync(dir, { recursive: true, force: true });
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", interrupt);
    }
}

if (import.meta.main) await run();
