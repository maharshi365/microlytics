import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: { "watch-memory": { type: "boolean" }, rows: { type: "string", default: "100000" }, engine: { type: "boolean" } },
});
const rows = Number(values.rows);
assert(Number.isInteger(rows) && rows > 0 && rows <= 100000, "--rows must be an integer from 1 to 100000");
const root = resolve(import.meta.dir, "../..");
const cache = join(tmpdir(), "microlytics-clickbench");
const run = `${values.engine ? "full-engine" : "full"}-${crypto.randomUUID()}`;
const results = join(cache, run);
const helper = join(import.meta.dir, "full-data.ts");

function command(args: string[]) {
    const result = Bun.spawnSync(args, { cwd: root, stdout: "pipe", stderr: "inherit" });
    assert.equal(result.exitCode, 0, `${args[0]} ${args[1]} failed`);
    return result.stdout.toString().trim();
}

const docker = command(["docker", "info", "--format", "{{.OSType}} {{.MemoryLimit}}"]);
const watch = docker === "linux false" && values["watch-memory"];
assert(watch || docker === "linux true", "Requires Linux Docker with hard memory limits or explicit --watch-memory");
const revision = command(["git", "rev-parse", "HEAD"]);
const manifest = {
    revision, dirty: Boolean(command(["git", "status", "--porcelain"])),
    microlyticsPath: values.engine ? "Engine.sql" : "preloaded Relation",
    clickbench: "cb4612030073ce5afb3f2ca6ec1cc58d45230260",
    started: new Date().toISOString(), finished: "", verified: false,
    versions: { bun: Bun.version, docker: command(["docker", "version", "--format", "{{.Server.Version}}"]) },
    cpu: cpus()[0].model, cpuQuota: 2, memoryGiB: 3, memoryMode: watch ? "sampled RSS watchdog only" : "hard limit and RSS watchdog",
    dataset: "hits_0.parquet, first rows in file order", rows, columns: 105,
    queries: 43, tries: 3, startupTries: 3, concurrent: false, timezone: "UTC",
    clickhouse: { max_threads: 2, use_query_cache: 0, format: "JSONCompactStringsEachRow", engine: "MergeTree" },
    caveats: [
        ...(values.engine ? ["Engine.sql on every request; typed 10,000-row imports. Try 1 after restart, tries 2 and 3 warm."] : []),
        "Scaled local run, no ranking. Sequential isolated containers, ClickHouse first.",
        "Restart before each query; OS cache retained. No cache drops or global sync.",
        "Startup is the driver median of three readiness measurements after import.",
        "HTTP seconds include fetch through response.text(), excluding parsing, result capture and verification.",
        "ClickHouse Q4 uses AVG(toInt128(UserID)) to prevent Int64 overflow.",
        "Load includes schema and import from different JSON layouts. Microlytics imports offline before server start.",
        "Storage sums regular file lengths in the table or database directory, including WAL and inactive parts.",
        "250 ms RSS samples can miss peaks and count shared pages twice. Total includes client processes.",
    ],
    engines: {} as Record<string, Record<string, unknown>>,
};
mkdirSync(results, { recursive: true });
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

function execute(engine: string, image: string, inputFile: string) {
    console.log(`Running ${engine}: ${rows} rows, 43 queries, 3 tries`);
    const output = join(results, engine);
    mkdirSync(output);
    // The ClickHouse image runs as uid 101. Only this new result directory is writable.
    chmodSync(output, 0o777);
    const result = Bun.spawnSync(["docker", "run", "--rm", "--init", "--name", run, "--network", "none",
        "--cpus", "2", ...(watch ? [] : ["--memory", "3g", "--memory-swap", "3g"]), "-e", "TZ=UTC",
        ...(engine === "microlytics" && values.engine ? ["-e", "ANALYTICS_ENGINE=1"] : []),
        "-v", `${import.meta.dir}:/src:ro`, "-v", `${input}:/input:ro`, "-v", `${output}:/results`,
        "--entrypoint", "timeout", image, "-k", "5", "1200", "bash", "/src/watch-memory.sh",
        "bash", "/src/full/benchmark.sh", engine], { stdout: "pipe", stderr: "pipe" });
    const stdout = result.stdout.toString();
    const log = stdout + "\n" + result.stderr.toString();
    writeFileSync(join(results, `${engine}.driver.log`), log);
    const csv = stdout.split(/\r?\n/).filter(line => /^Q\d+,/.test(line));
    writeFileSync(join(results, `${engine}.log`), csv.join("\n") + "\n");
    const metrics = {
        image, exitCode: result.exitCode, verified: false, inputBytes: statSync(join(input, inputFile)).size,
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
    if (result.exitCode !== 0) console.error(values.engine ? log : log.slice(-3000));
    assert.equal(result.exitCode, 0, `${engine} driver failed; see ${engine}.driver.log`);
    assert.equal(csv.length, 129, `${engine}: incomplete trial timings`);
    assert(metrics.storageBytes > 0 && metrics.loadSeconds >= 0 && metrics.startupSeconds >= 0, "Missing driver metrics");
    const verification = Bun.spawnSync([process.execPath, helper, "verify", input, output],
        { cwd: root, stdout: "pipe", stderr: "pipe" });
    const report = verification.stdout.toString() + verification.stderr.toString();
    writeFileSync(join(results, `${engine}.verify.log`), report);
    console.log(report.trim());
    assert.equal(verification.exitCode, 0, `${engine} verification failed`);
    metrics.verified = true;
    save();
}

try {
    save();
    chmodSync(input, 0o755);
    console.log(command([process.execPath, helper, "prepare", input, String(rows)]));
    const driver = await Bun.file(join(input, "benchmark-common.sh")).arrayBuffer();
    assert.equal(Bun.SHA256.hash(driver, "hex"), "9ed67bc33f06423dad24f3db6874e2d3067de75095d4f79b08c0194928876c43");
    const clickhouse = build("clickhouse", ["lab/clickbench"]);
    const microlytics = build("microlytics", ["-f", "lab/Dockerfile", "--target", "lab", "."]);
    execute("clickhouse", clickhouse, "rows.jsonl");
    execute("microlytics", microlytics, "input.json");
    manifest.finished = new Date().toISOString();
    manifest.verified = true;
    save();
    writeFileSync(join(results, "VERIFIED"), `${revision}\n`, { flag: "wx" });
    console.log(`Both engines verified: ${results}`);
} finally {
    Bun.spawnSync(["docker", "rm", "-fv", run]);
    if (images.length) Bun.spawnSync(["docker", "image", "rm", ...images]);
    rmSync(input, { recursive: true, force: true });
}
