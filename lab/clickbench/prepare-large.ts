import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { cache, fetchMetadata, revision, type queries, type relation } from "./capability";

export const totalRows = 99_997_497;
const sourceRows = 1_000_000;
const chunkRows = 100_000;
const host = "https://datasets.clickhouse.com";
const folder = "hits_compatible/athena_partitioned/";
const listing = `${host}/?prefix=${folder}`;
const listingHash = "1d6c189d39d5c7b9860cf077eb058816ca9873366afbbf3511270f1e9aead8c8";
// The first ten sources also have independent SHA-256 pins in run.ts.
const hashes = [
    "fa134fe101e68324e0de851146fda69624f5cbb707d387141d1c2a88a219a16d",
    "04f5af123af25d9a6e65584b8fd166fb9b651da11c777ed51379a79bcd52bee3",
    "089abaab27e608d1c201cdad0ef7b9e1cb8e84e662745d3e3a4372a7780d0ae0",
    "c28da906c92ee840400c52e29da1d50a9fd622911c8515b9ae30823bc72f2200",
    "42d8d0190a98a7b63a89461d13eec0d7cded44c34969d65c73bdb3fc3a5fc7ac",
    "0e00d3cdf0a0f6ccb5cbc78a2b241bf226725eb9a971bf82cda20d1d6e676e2f",
    "c96da6182478ec20035f14d67f51f4891fb6a3eb6913d5d465053aa2bf266226",
    "174d3dc0374ec5b369b7346a0096b6dc6a41502d6704212463962af8e9458b46",
    "0132c8c1be5a7d982fda1a165ab279cec7634ef1bb23131cf727da8278f0ec98",
    "a22bc7656b744537f259fe018f25bc52c4b06ecebd3ac96268fa2cb63f745f3f",
];

async function catalog() {
    const xml = new TextDecoder().decode(await fetchMetadata(listing));
    const entries = [...xml.matchAll(
        /<Key>hits_compatible\/athena_partitioned\/hits_(\d+)\.parquet<\/Key>.*?<ETag>&quot;([a-f0-9]+-\d+)&quot;<\/ETag><Size>(\d+)<\/Size>/g
    )].map(m => m.slice(1)).sort((a, b) => Number(a[0]) - Number(b[0]));
    assert.equal(Bun.SHA256.hash(JSON.stringify(entries), "hex"), listingHash, "ClickBench dataset listing changed");
    return entries;
}

async function source(index: number, path: string, entries: () => ReturnType<typeof catalog>) {
    const name = `hits_${index}.parquet`;
    const url = `${host}/${folder}${name}`;
    const cached = join(cache, name);
    let etag;
    const maxBytes = 400_000_000;
    if (hashes[index] && await Bun.file(cached).exists()) {
        assert(statSync(cached).size <= maxBytes, name);
        copyFileSync(cached, path);
    } else {
        const [id, tag, size] = (await entries())[index];
        assert.equal(Number(id), index);
        const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(300000) });
        assert(response.status === 200 && response.body, `${url}: ${response.status}`);
        // Multipart ETags identify the published object; they are not whole-file MD5s.
        assert.equal(response.headers.get("etag"), `"${tag}"`, name);
        assert.equal(response.headers.get("content-length"), size, name);
        etag = tag;
        let bytes = 0;
        const out = Bun.file(path).writer();
        try {
            for await (const chunk of response.body) {
                bytes += chunk.length;
                assert(bytes <= Number(size) && bytes <= maxBytes, name);
                out.write(chunk);
                await out.flush();
            }
        } finally {
            await out.end();
        }
        assert.equal(bytes, Number(size), name);
    }
    const hash = new Bun.CryptoHasher("sha256");
    for await (const chunk of Bun.file(path).stream()) hash.update(chunk);
    const sha256 = hash.digest("hex");
    if (hashes[index]) assert.equal(sha256, hashes[index], name);
    return { url, bytes: statSync(path).size, etag, sha256, pinnedSha256: !!hashes[index] };
}

export function referenceSQL(test: ReturnType<typeof queries>[number]) {
    // Keep complete tie groups on both sides of OFFSET. Unordered Q18 must
    // retain every group, since any ten distinct groups can be valid.
    return Number.isFinite(test.limit) && test.reference.includes(" ORDER BY ")
        ? `${test.reference} LIMIT ${test.offset + test.limit} WITH TIES` : test.reference;
}

export async function prepareLarge(dir: string, count: number, input: ReturnType<typeof relation>,
    tests: ReturnType<typeof queries>, native: boolean) {
    const { names, kinds, statements } = input;
    const shards = join(dir, "shards");
    if (count > chunkRows) mkdirSync(shards);
    writeFileSync(join(dir, "rows.jsonl"), "", { flag: "wx" });
    const work = mkdtempSync(join(dir, "prepare-"));
    const temp = basename(work);
    const parquet = join(work, "hits.parquet");
    const sources = [];
    const memory = Math.min(12_000_000_000, Math.floor(Number(process.env.BENCH_MEMORY_GIB ?? 8) * 2 ** 30 * 0.7));
    const spill = Math.min(1_000_000_000, Math.floor(memory / 4));
    let listingPromise: ReturnType<typeof catalog> | undefined;
    function local(sql: string[], seconds: number) {
        const cmd = native ? ["clickhouse-local"] : ["docker", "run", "--rm", "--network", "none",
            "--user", `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`, "-v", `${dir}:/data`, "-w", "/data",
            "-e", "TZ=UTC", "--entrypoint", "timeout", "clickhouse/clickhouse-server:25.8", "-k", "5", String(seconds), "clickhouse-local"];
        const result = Bun.spawnSync([...cmd, "--max_threads=1", "--input_format_parallel_parsing=0",
            "--input_format_parquet_preserve_order=1", `--max_memory_usage=${memory}`,
            `--max_bytes_before_external_group_by=${spill}`, `--max_bytes_before_external_sort=${spill}`,
            "--max_temporary_data_on_disk_size_for_query=64000000000", "--path", `${temp}/db`,
            "--query", sql.join(";\n")], { cwd: dir, env: { ...process.env, TZ: "UTC" },
            stdout: "pipe", stderr: "inherit", timeout: (seconds + 30) * 1000 });
        assert.equal(result.exitCode, 0, `ClickHouse preparation failed: ${result.signalCode ?? result.exitCode}`);
        return result.stdout.toString().trim().split("\n").map(Number);
    }
    try {
        for (let start = 0; start < count; start += sourceRows) {
            const index = start / sourceRows;
            const data = await source(index, parquet, () => listingPromise ??= catalog());
            const take = Math.min(sourceRows, count - start);
            const sql = [
                `SELECT count() FROM file('${temp}/hits.parquet', Parquet)`,
                statements[0].replace("CREATE TABLE", "CREATE TEMPORARY TABLE"),
                statements[1].replace("/hits.parquet", `${temp}/hits.parquet`).replace(/LIMIT \d+$/, `LIMIT ${take}`),
                "SELECT count() FROM hits",
                "SELECT * FROM hits INTO OUTFILE 'rows.jsonl' APPEND FORMAT JSONCompactStringsEachRow",
            ];
            const files = [];
            for (let offset = 0; offset < take; offset += chunkRows) {
                const file = count <= chunkRows ? "input.json" : `shards/${String((start + offset) / chunkRows).padStart(6, "0")}.json`;
                files.push(file);
                writeFileSync(join(dir, file), `{"names":${JSON.stringify(names)},"kinds":${JSON.stringify(kinds)},"columns":`, { flag: "wx" });
                sql.push(`SELECT * APPLY(toString) FROM hits LIMIT ${Math.min(chunkRows, take - offset)} OFFSET ${offset}
                    INTO OUTFILE '${file}' APPEND FORMAT JSONCompactColumns`);
            }
            const [rows, selected] = local(sql, 600);
            assert.equal(rows, Math.min(sourceRows, totalRows - start), data.url);
            assert.equal(selected, take);
            for (const file of files) appendFileSync(join(dir, file), "}\n");
            rmSync(parquet);
            sources.push({ ...data, rows, selected });
            console.log(`Prepared ${start + selected}/${count} rows: ${data.url} ${data.sha256}`);
        }
        // Materialize once on disk for the 43 scans. Read back the exact input
        // used by the benchmark, including invalid UTF-8 repaired by toValidUTF8.
        const [rows] = local([
            statements[0].replace("ENGINE=Memory", "ENGINE=MergeTree ORDER BY tuple()"),
            "INSERT INTO hits FROM INFILE 'rows.jsonl' FORMAT JSONCompactStringsEachRow",
            "SELECT count() FROM hits",
            ...tests.map(t => `${referenceSQL(t)} INTO OUTFILE 'reference/${t.id}.jsonl' FORMAT JSONCompactStringsEachRow`),
        ], 14400);
        assert.equal(rows, count);
        writeFileSync(join(dir, "provenance.json"), JSON.stringify({
            revision, listing, listingHash, rows, chunkRows, sources,
        }, null, 2) + "\n");
        console.log(`Prepared ${rows} rows, ${names.length} columns, ${tests.length} references; Q4 reference AVG(toInt128(UserID))`);
    } finally {
        rmSync(work, { recursive: true, force: true });
    }
}
