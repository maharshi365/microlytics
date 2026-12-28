// bun lab/clickhouse_cache.ts — requires the three lab images locally.
// Native stores one uncompressed Int64 column per object. Shard is the object
// number, i is the generation index. This measures server query time, including
// S3 discovery and aggregation. Client --time includes localhost transport and
// result handling, rounded to milliseconds. RustFS and OS page caches persist.
// Plain LRU lets a single fill use the entire budget (SLRU reserves a protected
// segment). QueryFinish.query_duration_ms is server time; QueryTimeMicroseconds
// was zero in the per-query ProfileEvents map on 25.8.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const shards = 32;
const batch = 32768;
const mib = 1024 ** 2;
const limits = { roomy: 16 * mib, small: mib };
const events = [
    "CachedReadBufferReadFromCacheBytes", "CachedReadBufferReadFromSourceBytes",
    "CachedReadBufferCacheWriteBytes", "FilesystemCacheEvictedBytes", "ReadBufferFromS3Bytes",
    "S3GetObject", "S3HeadObject", "S3ListObjects", "S3ReadRequestsCount",
] as const;

// The numerator exceeds JS safe integer precision. Compute prefix sums independently.
const sums = [0];
let sum = 0n;
for (let i = 0n; i < BigInt(shards * batch); i++) {
    sum += (i * i * 48271n + 12345n) % 2147483647n;
    if ((i + 1n) % BigInt(batch) === 0n) sums.push(Number(sum));
}
assert.equal(sums[shards], 1125221731806375);

function sales(files: string) {
    return `s3('http://store:9000/microlytics-lab/sales/${files}.native',
        'lab-local', 'lab-disposable-only', 'Native', 'units Int64', 'none')`;
}

type Trial = { rep: number; mode: "off" | "prefill" | "pressure"; warm: number; pass: number };

function workload() {
    const queries = [
        "SELECT version() AS version",
        `SELECT event FROM system.events WHERE event IN ('${events.join("','")}')
            SETTINGS system_events_show_zero_values=1`,
    ];
    for (let shard = 0; shard < shards; shard++) {
        queries.push(`INSERT INTO FUNCTION ${sales(String(shard))}
            WITH number + ${shard * batch} AS i
            SELECT toInt64((i * i * 48271 + 12345) % 2147483647) AS units FROM numbers(${batch})`);
    }
    const trials = new Map<string, Trial & { index: number }>();
    for (let rep = 1; rep <= 3; rep++) {
        for (const warm of [-1, 0, 8, 16, 24, 32, -2]) {
            const mode = warm === -1 ? "off" : warm === -2 ? "pressure" : "prefill";
            const cache = mode === "pressure" ? "small" : "roomy";
            const settings = `SETTINGS enable_filesystem_cache=${Number(mode !== "off")}, filesystem_cache_name='${cache}'`;
            if (mode !== "off") queries.push(`SYSTEM DROP FILESYSTEM CACHE '${cache}'`);
            if (warm > 0) {
                queries.push(`SELECT ${warm} AS warmed, sum(units) AS total
                    FROM ${sales(`{0..${warm - 1}}`)} ${settings}`);
            }
            for (let pass = 1; pass <= (mode === "pressure" ? 3 : 1); pass++) {
                const id = `scan_${trials.size}`;
                trials.set(id, { rep, mode, warm: Math.max(0, warm), pass, index: queries.length });
                queries.push(`SELECT '${id}' AS sample, sum(units) AS total FROM ${sales("*")}
                    ${settings}, log_comment='${id}'`);
                queries.push(`SELECT '${id}' AS after_scan, sum(downloaded_size) AS resident
                    FROM system.filesystem_cache WHERE cache_name='${cache}'`);
            }
        }
    }
    queries.push("SYSTEM FLUSH LOGS",
        `SELECT log_comment AS id, query_duration_ms, read_rows, ${events.map(e => `ProfileEvents['${e}'] AS ${e}`).join(", ")}
         FROM system.query_log WHERE type='QueryFinish' AND is_initial_query AND startsWith(log_comment,'scan_')`);
    return { trials, count: queries.length, sql: queries.join(";\n") + ";\n" };
}

export function validate(output: string, stderr: string) {
    const { trials, count } = workload();
    const times = stderr.split(/\r?\n/).filter(line => /^\d+\.\d{3}$/.test(line));
    assert.equal(times.length, count, "Expected one clickhouse-client --time result per statement");
    const rows = output.trim().split(/\r?\n/).map(line => JSON.parse(line));
    const version = rows.shift().version;
    assert.match(version, /^25\.8\./);
    assert.deepEqual(rows.filter(r => r.event).map(r => r.event).sort(), [...events].sort());
    const logs = rows.filter(r => r.id);
    assert.equal(logs.length, trials.size);
    const results = rows.filter(r => !r.event && !r.id);
    let workingSet = 0;
    const samples = [];
    for (const [id, { index, ...trial }] of trials) {
        const { mode, warm, pass } = trial;
        if (warm) assert.deepEqual(results.shift(), { warmed: warm, total: sums[warm] });
        assert.deepEqual(results.shift(), { sample: id, total: sums[shards] });
        const state = results.shift();
        assert.equal(state.after_scan, id);
        const log = logs.find(r => r.id === id);
        assert.equal(log?.read_rows, shards * batch, id);
        for (const event of events) assert(Number.isSafeInteger(log[event]) && log[event] >= 0, `${id}: ${event}`);
        assert(Number.isSafeInteger(log.query_duration_ms) && log.query_duration_ms > 0);
        const hits = log.CachedReadBufferReadFromCacheBytes;
        const misses = log.CachedReadBufferReadFromSourceBytes;
        const remote = log.ReadBufferFromS3Bytes;
        if (!workingSet) {
            workingSet = remote;
            assert(workingSet >= shards * batch * 8 && workingSet < limits.roomy);
        }
        assert.equal(hits + remote, workingSet, id);
        assert.equal(log.S3GetObject > 0, remote > 0, id);
        assert.equal(misses, mode === "off" ? 0 : remote, id);
        if (mode === "pressure") {
            assert(state.resident > 0 && state.resident <= limits.small);
            assert(hits <= limits.small && remote > 0);
            if (pass === 1) assert.equal(hits, 0);
            assert(log.FilesystemCacheEvictedBytes > 0);
        } else {
            assert.equal(hits, workingSet * warm / shards, id);
            if (mode === "prefill") assert.equal(state.resident, workingSet);
            else assert.equal(log.CachedReadBufferCacheWriteBytes, 0);
        }
        samples.push({ version, encoding: "Native uncompressed Int64", ...trial, ...log,
            client_wall_ms: Math.round(Number(times[index]) * 1000),
            total: sums[shards], working_set_bytes: workingSet,
            cache_limit_bytes: mode === "off" ? null : mode === "pressure" ? limits.small : limits.roomy,
            resident_after_bytes: mode === "off" ? null : state.resident });
    }
    assert.equal(results.length, 0);
    return samples;
}

function configure(dir: string) {
    const config = join(dir, "cache.xml");
    writeFileSync(config, `<clickhouse><filesystem_caches>
        ${Object.entries(limits).map(([name, bytes]) => `<${name}>
            <path>/var/lib/clickhouse/${name}/</path><max_size>${bytes}</max_size>
            <cache_policy>LRU</cache_policy>
            <background_download_threads>0</background_download_threads>
            <keep_free_space_size_ratio>0</keep_free_space_size_ratio>
        </${name}>`).join("\n")}
    </filesystem_caches></clickhouse>`);
    const service = { cpus: 2, pull_policy: "never" };
    writeFileSync(join(dir, "override.json"), JSON.stringify({ services: {
        store: { ...service, environment: { TZ: "UTC" } },
        init: { ...service, environment: { TZ: "UTC", AWS_EC2_METADATA_DISABLED: "true" } },
        ch: {
            ...service, image: "clickhouse/clickhouse-server:25.8",
            environment: { TZ: "UTC", AWS_EC2_METADATA_DISABLED: "true" },
            volumes: [{ type: "bind", source: config, target: "/etc/clickhouse-server/config.d/cache.xml", read_only: true }],
            healthcheck: { test: ["CMD", "clickhouse-client", "--query", "SELECT 1"], interval: "2s", timeout: "2s", retries: 30 },
        },
    }, networks: { default: { internal: true } } }), { mode: 0o600 });
    writeFileSync(join(dir, "empty.env"), "");
}

async function main() {
    assert.equal(Bun.argv.length, 2, "Expected no arguments");
    const project = `clickhouse-cache-${randomUUID()}`;
    const dir = mkdtempSync(join(tmpdir(), `${project}-`));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        !/^(AWS_|COMPOSE_|MICROLYTICS_|CLICKHOUSE_|DOCKER_HOST$|DOCKER_CONTEXT$)/i.test(key)));
    const compose = ["compose", "--project-name", project, "--env-file", join(dir, "empty.env"),
        "-f", join(import.meta.dir, "compose.yaml"), "-f", join(dir, "override.json")];
    let interrupted = false;
    let active: Bun.Subprocess | undefined;
    function interrupt() {
        interrupted = true;
        active?.kill();
    }
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    async function run(args: string[], input?: string) {
        const cleanup = args[0] === "down";
        if (!cleanup) assert(!interrupted, "Interrupted");
        const child = Bun.spawn(["docker", ...compose, ...args], {
            env, stdin: input ? new Blob([input]) : "ignore", stdout: "pipe", stderr: "pipe",
        });
        if (!cleanup) active = child;
        const [code, output, stderr] = await Promise.all([
            child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
        ]);
        active = undefined;
        if (code || !input) process.stderr.write(stderr);
        else process.stderr.write(stderr.replace(/^\d+\.\d{3}\r?\n/gm, ""));
        assert.equal(code, 0, `compose ${args[0]} failed`);
        return { output, stderr };
    }
    let started = false;
    try {
        configure(dir);
        started = true;
        await run(["up", "--no-build", "--wait", "store", "ch"]);
        await run(["run", "--rm", "--no-deps", "-T", "init"]);
        const { output, stderr } = await run(["exec", "-T", "ch", "clickhouse-client", "--multiquery", "--time", "--format=JSONEachRow",
            "--max_threads=2", "--use_query_cache=0", "--log_queries=1", "--log_profile_events=1",
            "--output_format_json_quote_64bit_integers=0"], workload().sql);
        for (const sample of validate(output, stderr)) console.log(JSON.stringify(sample));
    } finally {
        try {
            if (started) await run(["down", "--volumes"]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
            process.off("SIGINT", interrupt);
            process.off("SIGTERM", interrupt);
            if (interrupted) process.exitCode = 1;
        }
    }
}

if (import.meta.main) await main();
