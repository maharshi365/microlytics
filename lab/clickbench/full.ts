import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { verificationRecord } from "./full-verification";
import { validateMetrics } from "./full/metrics";

const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
        "watch-memory": { type: "boolean" }, engine: { type: "boolean" }, native: { type: "boolean" }, metrics: { type: "boolean" },
        rows: { type: "string", default: "100000" }, cpus: { type: "string", default: "2" },
        "memory-gib": { type: "string", default: "3" }, "timeout-seconds": { type: "string", default: "1200" },
    },
});
function positive(key: "rows" | "cpus" | "memory-gib" | "timeout-seconds", max: number) {
    const raw = values[key];
    assert(/^[1-9]\d*$/.test(raw) && Number(raw) <= max, `--${key} must be an integer from 1 to ${max}`);
    return Number(raw);
}
const rows = positive("rows", 99_997_497);
const cpuQuota = positive("cpus", 65536);
const memoryGiB = positive("memory-gib", 1_048_576);
const timeoutSeconds = positive("timeout-seconds", 2_147_483_647);
const native = Boolean(values.native);
const collect = Boolean(values.metrics);
assert(native || !collect, "--metrics requires --native");
const archive = native ? process.env.MICROLYTICS_REVISION : undefined;
assert(archive === undefined || /^[a-f0-9]{40}$/.test(archive), "MICROLYTICS_REVISION must be a 40-character lowercase Git SHA");
const sql = native || values.engine;
assert(sql || rows <= 100000, "More than 100000 rows requires --engine");
assert(!values["watch-memory"] || (!native && rows <= 100000), "Native and large runs require hard memory limits");
const queryTimeoutSeconds = rows > 100000 || timeoutSeconds > 1200 ? timeoutSeconds : Math.min(120, timeoutSeconds);
const root = resolve(import.meta.dir, "../..");
const cache = resolve(tmpdir(), "microlytics-clickbench");
const run = `${sql ? "full-engine" : "full"}-${crypto.randomUUID()}`;
const results = join(cache, run);
const helper = join(import.meta.dir, "full-data.ts");

const settings = { BENCH_CPUS: String(cpuQuota), BENCH_MEMORY_GIB: String(memoryGiB), BENCH_TIMEOUT: String(timeoutSeconds),
    BENCH_QUERY_TIMEOUT: String(queryTimeoutSeconds), BENCH_CHECK_TIMEOUT: rows > 100000 ? "300" : "60" };
const env = { ...process.env, ...settings, MICROLYTICS_NATIVE: native ? "1" : "0", TZ: "UTC",
    BENCH_METRICS: collect ? "1" : "0", BENCH_ENGINE_TRACE: undefined };
function command(args: string[]) {
    const result = Bun.spawnSync(args, { cwd: root, env, stdout: "pipe", stderr: "inherit" });
    assert.equal(result.exitCode, 0, `${args[0]} ${args[1]} failed`);
    return result.stdout.toString().trim();
}

function nativeLimits() {
    assert(process.platform === "linux" && process.getuid!() !== 0, "--native requires nonroot Linux");
    for (const tool of ["analytics", "clickhouse-server", "clickhouse-client", "clickhouse-local", "bun", "taskset", "timeout"]) {
        assert(Bun.which(tool), `${tool} required on PATH`);
    }
    const group = readFileSync("/proc/self/cgroup", "utf8").match(/^0::(\/.+)$/m)?.[1];
    assert(group, "--native requires a dedicated cgroup v2 unit");
    const cgroup = join("/sys/fs/cgroup", group);
    const limit = (name: string) => readFileSync(join(cgroup, name), "utf8").trim();
    assert.equal(limit("memory.max"), String(memoryGiB * 2 ** 30), `Set MemoryMax=${memoryGiB}G`);
    assert.equal(limit("memory.swap.max"), "0", "Set MemorySwapMax=0");
    const allowed = readFileSync("/proc/self/status", "utf8").match(/^Cpus_allowed_list:\s*([\d,-]+)$/m)![1];
    const ids = allowed.split(",").flatMap(range => {
        const [first, last = first] = range.split("-").map(Number);
        return Array.from({ length: last - first + 1 }, (_, i) => first + i);
    });
    assert(ids.length >= cpuQuota, `Need ${cpuQuota} available CPUs`);
    for (const port of [8080, 8123, 9000]) {
        const listener = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
        listener.stop(true);
    }
    return { cgroup, cpuList: ids.slice(0, cpuQuota).join(",") };
}
const limits = native ? nativeLimits() : undefined;
const docker = native ? undefined : command(["docker", "info", "--format", "{{.OSType}} {{.MemoryLimit}}"]);
const watch = docker === "linux false" && values["watch-memory"];
assert(native || watch || docker === "linux true", "Requires Linux Docker with hard memory limits or explicit --watch-memory");
const revision = archive ?? command(["git", "rev-parse", "HEAD"]);
const ticks = collect ? Number(command(["getconf", "CLK_TCK"])) : undefined;
if (ticks !== undefined) assert(Number.isSafeInteger(ticks) && ticks > 0, "Invalid CLK_TCK");
const manifest = {
    revision, source: archive ? "git archive" : "git checkout",
    dirty: archive ? false : Boolean(command(["git", "status", "--porcelain"])),
    microlyticsPath: sql ? "Engine.sql" : "preloaded Relation",
    clickbench: "cb4612030073ce5afb3f2ca6ec1cc58d45230260",
    started: new Date().toISOString(), finished: "", verified: false,
    versions: { bun: Bun.version, docker: native ? undefined : command(["docker", "version", "--format", "{{.Server.Version}}"]) },
    runtime: native ? "native" : "docker", cpuList: limits?.cpuList, timeoutSeconds, queryTimeoutSeconds,
    metrics: collect ? { clockTicksPerSecond: ticks, trialsPerEngine: 129, file: "metrics.jsonl",
        microlyticsTrace: "microlytics/engine-trace.jsonl" } : undefined,
    cpu: cpus()[0].model, cpuQuota, memoryGiB, memoryMode: watch ? "sampled RSS watchdog only" : "hard limit and RSS watchdog",
    dataset: rows > 100000 ? "ClickBench hits, first rows in file order" : "hits_0.parquet, first rows in file order", rows, columns: 105,
    queries: 43, tries: 3, startupTries: 3, concurrent: false, timezone: "UTC",
    clickhouse: { max_threads: cpuQuota, use_query_cache: 0, format: "JSONCompactStringsEachRow", engine: "MergeTree" },
    caveats: [
        ...(sql ? ["Engine.sql on every request; typed 10,000-row imports. Try 1 after restart, tries 2 and 3 warm."] : []),
        native ? "Native run, no ranking. Sequential processes in one systemd unit, ClickHouse first."
            : "Scaled local run, no ranking. Sequential isolated containers, ClickHouse first.",
        "Restart before each query; OS cache retained. No cache drops or global sync.",
        "Startup is the driver median of three readiness measurements after import.",
        "HTTP seconds include fetch through response.text(), excluding parsing, result capture and verification.",
        "ClickHouse Q4 uses AVG(toInt128(UserID)) to prevent Int64 overflow.",
        "Load includes schema and import from different JSON layouts. Microlytics imports offline before server start.",
        "Storage sums regular file lengths in the table or database directory, including WAL and inactive parts.",
        "250 ms RSS samples can miss peaks and count shared pages twice. Total includes client processes.",
        ...(collect ? [
            "Instrumented run. Server tracing and summary generation can affect elapsed time. Client sampling is outside the timer.",
            "Epoch boundaries use millisecond wall time; seconds use a monotonic clock. Short trials can fall between sampler observations.",
            "Process counters include background work. CPU ticks are coarse. rchar/wchar include cached I/O; storage bytes can lag writes.",
            "RSS and threads are endpoint samples. VmHWM is the process lifetime high water mark across attempts.",
            "Result bytes count UTF-8 response text. ClickHouse summary counters are server estimates. Engine trace ordinals reset on restart.",
        ] : []),
    ],
    engines: {} as Record<string, Record<string, unknown>>,
};
mkdirSync(cache, { recursive: true });
mkdirSync(results, { mode: 0o700 });
console.log(`Results: ${results}`);
console.log(`Microlytics: ${manifest.microlyticsPath}`);
const input = mkdtempSync(join(cache, "full-input-"));
const images: string[] = [];
function save() {
    writeFileSync(join(results, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
}

function build(engine: string, args: string[]) {
    const name = `${run}:${engine}`;
    const id = command(["docker", "build", "-q", "-t", name, ...args]);
    images.push(name);
    return id;
}

function inputBytes(engine: string) {
    if (engine === "clickhouse") return statSync(join(input, "rows.jsonl")).size;
    const shards = join(input, "shards");
    if (!statSync(shards, { throwIfNoEntry: false })) return statSync(join(input, "input.json")).size;
    const files = readdirSync(shards).sort();
    assert(files.length && files.every((file, i) => file === `${String(i).padStart(6, "0")}.json`), "Invalid shard sequence");
    return files.reduce((sum, file) => sum + statSync(join(shards, file)).size, 0);
}

function drive(engine: string, output: string, verificationDir: string, image?: string) {
    const args = (src: string) => ["-k", "5", String(timeoutSeconds), "bash", `${src}/watch-memory.sh`,
        "bash", `${src}/full/benchmark.sh`, engine];
    const analytics = engine === "microlytics" && sql ? "1" : "0";
    if (limits) {
        const data = mkdtempSync(join(cache, `full-${engine}-`));
        try {
            return Bun.spawnSync(["taskset", "-c", limits.cpuList, "timeout", ...args(import.meta.dir)], {
                cwd: data, stdout: "pipe", stderr: "pipe",
                env: { ...env, ANALYTICS_ENGINE: analytics, BENCH_CGROUP: limits.cgroup, BENCH_DATA: data,
                    BENCH_INPUT: input, BENCH_RESULTS: output, BENCH_VERIFY_DIR: verificationDir,
                    HOME: data, TMPDIR: data, NO_PROXY: "127.0.0.1" },
            });
        } finally {
            rmSync(data, { recursive: true, force: true });
        }
    }
    assert(image);
    chmodSync(output, 0o777);
    const memory = `${memoryGiB}g`;
    return Bun.spawnSync(["docker", "run", "--rm", "--init", "--name", run, "--network", "none",
        "--cpus", String(cpuQuota), ...(watch ? [] : ["--memory", memory, "--memory-swap", memory]), "-e", "TZ=UTC",
        "-e", `ANALYTICS_ENGINE=${analytics}`, ...Object.entries(settings).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
        "-v", `${import.meta.dir}:/src:ro`, "-v", `${input}:/input:ro`, "-v", `${output}:/results`,
        "--entrypoint", "timeout", image, ...args("/src")],
        { stdout: "pipe", stderr: "pipe" });
}

function execute(engine: string, image?: string) {
    console.log(`Running ${engine}: ${rows} rows, 43 queries, 3 tries`);
    const output = join(results, engine);
    mkdirSync(output);
    const verificationDir = collect ? join(input, engine) : output;
    if (collect) mkdirSync(verificationDir);
    const bytes = inputBytes(engine);
    assert(bytes > 0, "Empty input");
    const result = drive(engine, output, verificationDir, image);
    const stdout = result.stdout.toString();
    const log = stdout + "\n" + result.stderr.toString();
    writeFileSync(join(results, `${engine}.driver.log`), log);
    const csv = stdout.split(/\r?\n/).filter(line => /^Q\d+,/.test(line));
    writeFileSync(join(results, `${engine}.log`), csv.join("\n") + "\n");
    const metrics = {
        image, exitCode: result.exitCode, verified: false, inputBytes: bytes,
        bun: log.match(/^Bun: (\S+)/m)?.[1],
        clickhouseVersion: log.match(/^ClickHouse server version ([\d.]+)/m)?.[1],
        analyticsSha256: log.match(/^([a-f0-9]{64}) +\S*\/analytics$/m)?.[1],
        loadSeconds: Number(log.match(/^Load time: ([\d.]+)$/m)?.[1]),
        startupSeconds: Number(log.match(/^Startup time: ([\d.]+)$/m)?.[1]),
        storageBytes: Number(log.match(/^Data size: (\d+)$/m)?.[1]),
        peakRssKiB: Number(log.match(/^Peak sampled RSS: (\d+) KiB$/m)?.[1]),
        peakServerRssKiB: Number(log.match(/^Peak sampled server RSS: (\d+) KiB$/m)?.[1]),
    };
    manifest.engines[engine] = metrics;
    save();
    if (result.exitCode !== 0) console.error(log.slice(-3000));
    assert.equal(result.exitCode, 0, `${engine} driver failed; see ${engine}.driver.log`);
    assert.equal(csv.length, 129, `${engine}: incomplete trial timings`);
    assert(metrics.storageBytes > 0 && metrics.loadSeconds >= 0 && metrics.startupSeconds >= 0, "Missing driver metrics");
    assert(metrics.peakRssKiB > 0 && metrics.peakRssKiB < memoryGiB * 1024 ** 2, "Invalid watchdog metrics");
    if (collect) validateMetrics(output, engine, csv);
    const verification = Bun.spawnSync([process.execPath, helper, "verify", input, verificationDir],
        { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    const report = collect && verification.exitCode !== 0 ? `${engine}: result verification failed\n`
        : verification.stdout.toString() + verification.stderr.toString();
    writeFileSync(join(results, `${engine}.verify.log`), report);
    console.log(report.trim());
    assert.equal(verification.exitCode, 0, `${engine} verification failed`);
    metrics.verified = true;
    save();
}

try {
    save();
    if (!native) chmodSync(input, 0o755);
    const prepare = Bun.spawnSync([process.execPath, helper, "prepare", input, String(rows)],
        { cwd: root, env, stdout: "inherit", stderr: "inherit" });
    assert.equal(prepare.exitCode, 0, "Input preparation failed");
    if (native || rows > 100000) copyFileSync(join(input, "provenance.json"), join(results, "provenance.json"));
    const driver = await Bun.file(join(input, "benchmark-common.sh")).arrayBuffer();
    assert.equal(Bun.SHA256.hash(driver, "hex"), "9ed67bc33f06423dad24f3db6874e2d3067de75095d4f79b08c0194928876c43");
    const clickhouse = native ? undefined : build("clickhouse", ["lab/clickbench"]);
    const microlytics = native ? undefined : build("microlytics", ["-f", "lab/Dockerfile", "--target", "lab", "."]);
    execute("clickhouse", clickhouse);
    execute("microlytics", microlytics);
    const record = verificationRecord(results, manifest.microlyticsPath);
    writeFileSync(join(results, "verification.json"), JSON.stringify(record, null, 2) + "\n", { flag: "wx" });
    manifest.finished = new Date().toISOString();
    manifest.verified = true;
    save();
    writeFileSync(join(results, "VERIFIED"), `${revision}\n`, { flag: "wx" });
    console.log(`Both engines verified: ${results}`);
} finally {
    if (!native) Bun.spawnSync(["docker", "rm", "-fv", run]);
    if (images.length) Bun.spawnSync(["docker", "image", "rm", ...images]);
    rmSync(input, { recursive: true, force: true });
}
