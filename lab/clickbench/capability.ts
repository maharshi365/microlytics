import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

export const revision = "cb4612030073ce5afb3f2ca6ec1cc58d45230260";
export const cache = join(tmpdir(), "microlytics-clickbench");
const shard = join(cache, "hits_0.parquet");
const run = `capability-${crypto.randomUUID()}`;
const size = 8192;

function command(args: string[]) {
    const result = Bun.spawnSync(args, { cwd: resolve(import.meta.dir, "../.."), stderr: "inherit", stdout: "pipe" });
    assert.equal(result.exitCode, 0, `${args[0]} ${args[1]} failed`);
    return result.stdout.toString().trimEnd();
}

export async function checkRuntime(count: number, allowWatch: boolean) {
    const docker = command(["docker", "info", "--format", "{{.OSType}} {{.MemoryLimit}}"]);
    const watch = docker === "linux false" && allowWatch;
    assert(watch || docker === "linux true", "Requires Linux Docker with memory limits or explicit --watch-memory");
    console.log(`${revision} hits_0.parquet first ${count} rows; 2 CPUs, 3 GiB ${watch ? "RSS watchdog only" : "hard limit"}`);
    const hash = new Bun.CryptoHasher("sha256");
    for await (const chunk of Bun.file(shard).stream()) hash.update(chunk);
    assert.equal(hash.digest("hex"), "fa134fe101e68324e0de851146fda69624f5cbb707d387141d1c2a88a219a16d", shard);
    return watch;
}

export async function fetchMetadata(url: string) {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(30000) });
    assert(response.ok && response.body, `${url}: ${response.status}`);
    const bytes = new Uint8Array(1_000_000);
    let length = 0;
    for await (const chunk of response.body) {
        assert(length + chunk.length <= bytes.length, `Oversized response: ${url}`);
        bytes.set(chunk, length);
        length += chunk.length;
    }
    return bytes.subarray(0, length);
}

export async function pinned(name: string, digest: string, folder = "clickhouse") {
    const file = Bun.file(join(cache, `${revision}-${name}`));
    if (!(await file.exists())) {
        const bytes = await fetchMetadata(`https://raw.githubusercontent.com/ClickHouse/ClickBench/${revision}/${folder}/${name}`);
        assert.equal(Bun.SHA256.hash(bytes, "hex"), digest, name);
        await Bun.write(file, bytes);
    }
    const text = await file.text();
    assert.equal(Bun.SHA256.hash(text, "hex"), digest, name);
    return text;
}

export const schemaHash = "40c3d968ef778a6afaeea0312b2f298e35628c03500601f9ab9bcf8f50c1a96e";
export const queryHash = "a7d6673357348ee9680443216b6f26f30d1dce9f313b419d38502417b2c2a219";

export function relation(schema: string, count: number) {
    assert.equal(Bun.SHA256.hash(schema, "hex"), schemaHash);
    const fields = [...schema.matchAll(/^    (\w+) (\S+) NOT NULL,/gm)];
    assert.equal(fields.length, 105);
    const names = fields.map(field => field[1]);
    assert.equal(names[4], "EventTime");
    const kinds = fields.map(([, , type]) => {
        if (["BIGINT", "INTEGER", "SMALLINT"].includes(type)) return "int";
        if (type === "Date") return "date";
        if (type === "TIMESTAMP") return "datetime";
        assert(["TEXT", "VARCHAR(255)", "CHAR"].includes(type));
        return "text";
    });
    const projection = names.map((name, i) => kinds[i] === "text" ? `toValidUTF8(${name})` : name);
    const statements = [
        `CREATE TABLE hits (${fields.map(field => field[0].trim().slice(0, -1)).join(",")}) ENGINE=Memory`,
        `INSERT INTO hits SELECT ${projection.join(",")} FROM file('/hits.parquet', Parquet) LIMIT ${count}`,
    ];
    function validate(row: string[]) {
        assert(Array.isArray(row) && row.length === names.length);
        for (let i = 0; i < names.length; i++) {
            const value = row[i];
            assert.equal(typeof value, "string", names[i]);
            if (kinds[i] === "int") assert(/^-?\d+$/.test(value), names[i]);
            if (kinds[i] === "date") assert(/^\d{4}-\d\d-\d\d$/.test(value), names[i]);
            if (kinds[i] === "datetime") assert(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value), names[i]);
        }
    }
    return { names, kinds, statements, validate };
}

function cases(sql: string, edges: boolean) {
    assert.equal(Bun.SHA256.hash(sql, "hex"), queryHash);
    const original = sql.trim().split("\n");
    assert.equal(original.length, 43);
    const cases = original.map((query, i) => ({ id: i + 1, query, label: `Q${i + 1}` }));
    if (!edges) return cases;
    function edge(id: number, change: (query: string) => string) {
        const query = change(original[id - 1]);
        assert.notEqual(query, original[id - 1]);
        cases.push({ id, query, label: `edge Q${id}` });
    }
    edge(20, q => q.replace("435090932899640449", "-7918574344944952583"));
    for (const id of [21, 22, 24]) edge(id, q => q.replace("%google%", "%http%"));
    for (const id of [28, 29]) edge(id, q => q.replace("> 100000", "> 2"));
    for (let id = 37; id <= 43; id++) {
        edge(id, q => q.replace("CounterID = 62", "CounterID = 38").replace("IsLink <> 0", "IsLink = 0")
            .replace("3594120000172545465", "6048842280266684373").replace("2868770270353813622", "2649717405027890163")
            .replace(/OFFSET \d+/, "OFFSET 2"));
    }
    return cases;
}

// Zero-based ORDER BY columns. Q25 and Q27 need an extra, reference-only EventTime.
const order: Record<number, number[]> = {
    8: [1], 9: [1], 10: [2], 11: [1], 12: [2], 13: [1], 14: [1], 15: [2], 16: [1], 17: [2],
    19: [3], 22: [2], 23: [3], 24: [4], 25: [1], 26: [0], 27: [1, 0],
    28: [1], 29: [1], 31: [2], 32: [2], 33: [2], 34: [1], 35: [2], 36: [4], 37: [1], 38: [1],
    39: [1], 40: [5], 41: [2], 42: [2], 43: [0],
};
const average: Record<number, number> = { 3: 2, 4: 0, 10: 3, 28: 1, 29: 1, 31: 4, 32: 4, 33: 4 };
function testCase({ id, query, label }: { id: number, query: string, label: string }, index: number) {
    assert.equal(query.includes(" ORDER BY "), !!order[id], label);
    const window = query.match(/ LIMIT (\d+)(?: OFFSET (\d+))?;$/);
    const limited = (id === 4 ? query.replace("AVG(UserID)", "AVG(toInt128(UserID))") : query).slice(0, -1);
    let reference = limited.replace(/ LIMIT .*$/, "");
    const hidden = id === 25 || id === 27;
    if (hidden) reference = reference.replace("SELECT SearchPhrase", "SELECT SearchPhrase, EventTime");
    return { id, query, label, index, reference, limited, hidden, limit: Number(window?.[1] ?? Infinity), offset: Number(window?.[2] ?? 0) };
}

export function queries(sql: string, edges = false) {
    return cases(sql, edges).map(testCase);
}

type Row = string[];
function equalFloat(value: string, expected: string) {
    return /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value) &&
        Math.abs(Number(value) - Number(expected)) <= Math.max(1e-6, Math.abs(Number(expected)) * 1e-9);
}

export function verifier(test: ReturnType<typeof testCase>, actual: Row[]) {
    const { id, hidden, offset, limit } = test;
    const keys = order[id] ?? [];
    assert(actual.length <= limit, `exceeded LIMIT ${limit}`);
    const matched = new Set<number>();
    let previous: Row | undefined;
    let start = 0, stop = 0;
    // Consume each reference row once per trial. At a key change, only matches
    // inside the group's overlap with the requested window count. Q18 has one group.
    function closeGroup() {
        for (let rank = Math.max(start, offset); rank < Math.min(stop, offset + limit); rank++) {
            const i = rank - offset;
            assert(matched.has(i), `unexpected or missing row ${i + 1}: ${JSON.stringify(actual[i])?.slice(0, 180)}`);
        }
        matched.clear();
        start = stop;
    }
    return {
        add(ref: Row) {
            if (previous && keys.some(k => previous![k] !== ref[k])) closeGroup();
            previous = ref;
            stop++;
            for (let i = Math.max(0, start - offset); i < actual.length; i++) {
                const row = actual[i];
                if (!matched.has(i) && row.length === ref.length - Number(hidden) &&
                    row.every((v, j) => j === average[id] ? equalFloat(v, ref[j]) : v === ref[j])) {
                    matched.add(i);
                    break;
                }
            }
        },
        finish() {
            closeGroup();
            const expected = Math.max(0, Math.min(stop - offset, limit));
            assert.equal(actual.length, expected, `expected ${expected} rows, got ${actual.length}`);
        },
    };
}

function verify(test: ReturnType<typeof testCase>, expanded: Row[], actual: Row[]) {
    const check = verifier(test, actual);
    expanded.forEach(check.add);
    check.finish();
}

function container(watch: boolean, image: string, mounts: string[], ...args: string[]) {
    return command(["docker", "run", "--rm", "--init", "--name", run, "--network", "none", "--cpus", "2",
        ...(watch ? [] : ["--memory", "3g", "--memory-swap", "3g"]), "-e", "TZ=UTC",
        "-v", `${import.meta.dir}:/src:ro`, ...mounts, "--entrypoint", "timeout", image,
        "-k", "5", "180", "bash", "/src/watch-memory.sh", ...args]);
}

export async function reference(dir: string, statements: string[], watch: boolean) {
    await Bun.write(join(dir, "reference.sql"), statements.join(";\n") + ";\n");
    container(watch, "clickhouse/clickhouse-server:25.8", ["--user", "0", "-v", `${shard}:/hits.parquet:ro`, "-v", `${dir}:/data`],
        "clickhouse-local", "--max_threads=1", "--input_format_parallel_parsing=0", "--input_format_parquet_preserve_order=1",
        "--queries-file", "/data/reference.sql");
}

async function capability(dir: string, watch: boolean, image?: string, engine = false) {
    const [schema, sql] = await Promise.all([pinned("create.sql", schemaHash), pinned("queries.sql", queryHash)]);
    const { names, kinds, statements, validate } = relation(schema, size);
    const tests = queries(sql, true);
    async function rows(name: string): Promise<Row[]> {
        const bytes = await Bun.file(join(dir, name)).arrayBuffer();
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trimEnd();
        return text ? text.split("\n").map(line => JSON.parse(line)) : [];
    }
    await reference(dir, [
        ...statements,
        "SELECT * FROM hits INTO OUTFILE '/data/sample' FORMAT JSONCompactStringsEachRow",
        ...tests.map(t => `${t.reference} INTO OUTFILE '/data/${t.index}' FORMAT JSONCompactStringsEachRow`),
        ...tests.filter(t => t.reference !== t.limited).map(t =>
            `${t.limited} INTO OUTFILE '/data/window-${t.index}' FORMAT JSONCompactStringsEachRow`),
    ], watch);
    const sample = await rows("sample");
    assert.equal(sample.length, size);
    sample.forEach(validate);
    const columns = names.map((_, i) => sample.map(row => row[i]));
    await Bun.write(join(dir, "input.json"), JSON.stringify({ names, kinds, columns }));
    await Bun.write(join(dir, "queries.json"), JSON.stringify(tests.map(t => t.query)));
    console.log(`${names.length} columns; Q4 reference AVG(toInt128(UserID)); native originals followed by edge variants`);
    let lines: string[] = [];
    if (image) {
        if (engine) console.log("Microlytics: Engine.sql on every original and edge query");
        lines = container(watch, image, ["-v", `${dir}:/input:ro`], "analytics", ...(engine ? ["--engine"] : []), "/tmp/db", "hits",
            "/input/input.json", "/input/queries.json").split("\n");
    }
    for (const batch of [tests.slice(0, 43), tests.slice(43)]) {
        let matched = 0, empty = 0, failed = 0;
        for (const test of batch) {
            const expanded = await rows(String(test.index));
            if (test.reference !== test.limited) verify(test, expanded, await rows(`window-${test.index}`));
            const count = expanded.slice(test.offset, test.offset + test.limit).length;
            if (test.index >= 43) assert(count > 0, `${test.label}: expected a nonempty variant`);
            if (!image) {
                console.log(`${test.label} reference ${count} rows (${expanded.length} before LIMIT/OFFSET)`);
                continue;
            }
            try {
                const result = JSON.parse(lines[test.index]);
                if (result.ok === false) throw new Error(`unsupported or failed: ${result.error}`);
                assert(result.ok === true && Array.isArray(result.rows) && result.rows.every((row: unknown) =>
                    Array.isArray(row) && row.every(value => typeof value === "string")), "invalid result");
                verify(test, expanded, result.rows);
                if (count) matched++;
                else empty++;
                console.log(`${test.label} ${count ? `matched ${count} rows` : "empty match"}`);
            } catch (error) {
                failed++;
                console.error(`${test.label} FAILED: ${error}`);
            }
        }
        if (image) {
            console.log(`${batch[0].index ? "Edge" : "Official"}: ${matched} nonempty matches, ${empty} empty matches, ${failed} failed`);
            if (failed) process.exitCode = 1;
        }
    }
    if (image) assert.equal(lines.length, tests.length, "analytics output line count");
}

if (import.meta.main && Bun.argv[2] === "prepare") {
    await import("./full-data");
} else if (import.meta.main) {
    const { values } = parseArgs({
        args: Bun.argv.slice(2),
        options: {
            "watch-memory": { type: "boolean" }, "reference-only": { type: "boolean" },
            image: { type: "string" }, engine: { type: "boolean" },
        },
    });
    assert(!(values.engine && values["reference-only"]), "--engine requires a Microlytics run");
    const watch = await checkRuntime(size, !!values["watch-memory"]);
    const dir = mkdtempSync(join(cache, "capability-"));
    let built = false;
    try {
        chmodSync(dir, 0o755);
        const image = values["reference-only"] ? undefined : values.image ?? `${run}:lab`;
        if (image && !values.image) {
            command(["docker", "build", "-q", "-t", image, "-f", "lab/Dockerfile", "--target", "lab", "."]);
            built = true;
        }
        await capability(dir, watch, image, values.engine);
    } finally {
        Bun.spawnSync(["docker", "rm", "-fv", run]);
        if (built) Bun.spawnSync(["docker", "image", "rm", `${run}:lab`]);
        rmSync(dir, { recursive: true, force: true });
    }
}
