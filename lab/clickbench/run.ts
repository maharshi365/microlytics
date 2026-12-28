import assert from "node:assert/strict";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { parseArgs } from "node:util";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const cache = join(tmpdir(), "microlytics-clickbench");
const revision = "cb4612030073ce5afb3f2ca6ec1cc58d45230260";
const upstream = `https://raw.githubusercontent.com/ClickHouse/ClickBench/${revision}`;
const run = `clickbench-${crypto.randomUUID()}`;
const shards = [
    [122446530, "fa134fe101e68324e0de851146fda69624f5cbb707d387141d1c2a88a219a16d"],
    [174965044, "04f5af123af25d9a6e65584b8fd166fb9b651da11c777ed51379a79bcd52bee3"],
    [230595491, "089abaab27e608d1c201cdad0ef7b9e1cb8e84e662745d3e3a4372a7780d0ae0"],
    [192507052, "c28da906c92ee840400c52e29da1d50a9fd622911c8515b9ae30823bc72f2200"],
    [140929275, "42d8d0190a98a7b63a89461d13eec0d7cded44c34969d65c73bdb3fc3a5fc7ac"],
    [122286439, "0e00d3cdf0a0f6ccb5cbc78a2b241bf226725eb9a971bf82cda20d1d6e676e2f"],
    [122927935, "c96da6182478ec20035f14d67f51f4891fb6a3eb6913d5d465053aa2bf266226"],
    [123902333, "174d3dc0374ec5b369b7346a0096b6dc6a41502d6704212463962af8e9458b46"],
    [122735269, "0132c8c1be5a7d982fda1a165ab279cec7634ef1bb23131cf727da8278f0ec98"],
    [133629314, "a22bc7656b744537f259fe018f25bc52c4b06ecebd3ac96268fa2cb63f745f3f"],
] as const;

function command(args: string[], capture = false) {
    const result = Bun.spawnSync(args, { cwd: root, stdout: capture ? "pipe" : "inherit", stderr: "inherit" });
    assert.equal(result.exitCode, 0, `${args[0]} ${args[1]} failed`);
    return result.stdout?.toString().trim();
}

async function download(file: string, url: string, sha256: string, size?: number) {
    async function valid(path: string) {
        const source = Bun.file(path);
        if (!(await source.exists()) || (size && source.size !== size)) return false;
        const hash = new Bun.CryptoHasher("sha256");
        for await (const chunk of source.stream()) hash.update(chunk);
        return hash.digest("hex") === sha256;
    }
    if (await valid(file)) return;
    const temp = `${file}.${run}`;
    try {
        command(["curl", "-fsSL", "--retry", "3", "--max-filesize", String(size ?? 1000000), url, "-o", temp]);
        assert(await valid(temp), `Unexpected size or SHA-256: ${url}`);
        renameSync(temp, file);
    } finally {
        rmSync(temp, { force: true });
    }
}

const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
        "watch-memory": { type: "boolean" }, rounds: { type: "string", default: "3" },
        numeric: { type: "boolean" }, shards: { type: "string" },
    },
});
const count = Number(values.shards ?? 1);
assert(values.numeric || values.shards === undefined, "--shards requires --numeric");
assert(Number.isInteger(count) && count >= 1 && count <= shards.length, "--shards must be an integer from 1 to 10");
const rounds = Number(values.rounds);
assert(Number.isSafeInteger(rounds) && rounds >= 3, "--rounds must be an integer >= 3");
const docker = command(["docker", "info", "--format", "{{.OSType}} {{.MemoryLimit}}"], true);
const watch = docker === "linux false" && values["watch-memory"];
if (!watch && docker !== "linux true") {
    console.error(`Local ClickBench requires Linux Docker with hard memory limit support (received: ${docker}).`);
    process.exit(1);
}
mkdirSync(cache, { recursive: true });
const log = join(cache, `${run}.log`);
function report(text: string) {
    console.log(text);
    appendFileSync(log, text + "\n");
}
report(`Raw log: ${log}`);
report(`Local enthusiast subset ${revision}, ${count} shard(s) from hits_0.parquet; 2 CPUs; 3 GiB ${watch ? "RSS watchdog only" : "hard limit"}`);
report("RSS samples include clients and verification, may double-count shared pages and miss short peaks.");
const columns = values.numeric ? "UserID, AdvEngineID, ResolutionWidth" : "UserID";
report(`Signed Int64 ${columns}, insertion order (MergeTree ORDER BY tuple()); synchronous 10,000-row RowBinary batches.`);
if (values.numeric) report("Q4 adaptation: ClickHouse AVG(toInt128(UserID)); official AVG(UserID) overflows Int64 on 25.8.");
report("Storage = regular file lengths including WAL and inactive parts; excludes server logs and filesystem overhead.");
report("Use Durable HTTP load for acknowledged writes; driver load also includes setup. No global sync or cache drops.");
const input = mkdtempSync(join(cache, "input-"));
const images: string[] = [];
function build(label: string, args: string[]) {
    const image = `${run}:${label}`;
    command(["docker", "build", "-q", "-t", image, ...args]);
    images.push(image);
    return image;
}

function container(image: string, options: string[], ...commandArgs: string[]) {
    const result = Bun.spawnSync(["docker", "run", "--rm", "--init", "--name", run, "--network", "none",
        "--cpus", "2", ...(watch ? [] : ["--memory", "3g", "--memory-swap", "3g"]),
        "-e", `NUMERIC=${values.numeric ? 1 : 0}`, "-v", `${import.meta.dir}:/src:ro`, ...options,
        "--entrypoint", "timeout", image, "-k", "5", "600",
        "bash", "/src/watch-memory.sh", ...commandArgs], { stdout: "pipe", stderr: "pipe" });
    report(result.stdout.toString().trimEnd());
    report(result.stderr.toString().trimEnd());
    if (result.exitCode !== 0) throw new Error(`Container ${image} exited ${result.exitCode}, signal ${result.signalCode}`);
}

try {
    const mounts = [];
    for (let i = 0; i < count; i++) {
        const name = `hits_${i}.parquet`;
        const file = join(cache, name);
        const [size, hash] = shards[i];
        await download(file, `https://datasets.clickhouse.com/hits_compatible/athena_partitioned/${name}`, hash, size);
        mounts.push("-v", `${file}:/${name}:ro`);
    }
    await download(join(input, "benchmark-common.sh"), `${upstream}/lib/benchmark-common.sh`,
        "9ed67bc33f06423dad24f3db6874e2d3067de75095d4f79b08c0194928876c43");
    await download(join(input, "check"), `${upstream}/clickhouse/check`,
        "ad8c458cdc63b7b8210bbff64c9d4e8223088c752f9b235e6223b39c1bd53961");
    await download(join(input, "queries.sql"), `${upstream}/clickhouse/queries.sql`,
        "a7d6673357348ee9680443216b6f26f30d1dce9f313b419d38502417b2c2a219");
    const clickhouse = build("clickhouse", ["lab/clickbench"]);
    const microlytics = build("microlytics", ["-f", "lab/Dockerfile", "--target", "lab", "."]);
    chmodSync(input, 0o755);
    container(clickhouse, [...mounts, "-v", `${input}:/data`, "--user", "0"], "bash", "/src/prepare.sh", String(count));
    assert.equal(Bun.file(join(input, "users.bin")).size, count * 1000000 * (values.numeric ? 24 : 8));
    const queries = values.numeric ? "Q1, Q2, Q3, Q4, Q5, Q8, Q16, Q20" : "Q1, Q5, Q16";
    const engines = Object.entries({ clickhouse, microlytics });
    for (let round = 1; round <= rounds; round++) {
        for (const [engine, image] of engines) {
            report(`Round ${round}/${rounds} ${engine}: ${queries} (seconds; restart before try 1, OS cache retained)`);
            container(image, ["-v", `${input}:/input:ro`], "bash", "/src/benchmark.sh", engine);
        }
        engines.reverse();
    }
    report(`Completed ${rounds} verified paired rounds.`);
} catch (error) {
    report(`FAILED: ${error}`);
    throw error;
} finally {
    Bun.spawnSync(["docker", "rm", "-fv", run]);
    if (images.length) Bun.spawnSync(["docker", "image", "rm", ...images]);
    rmSync(input, { recursive: true, force: true });
}
