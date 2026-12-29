// bun lab/clickbench/page-sizes.ts > sizes.json (offline; Python with PyArrow via PYTHON)
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { relation } from "./capability";
import baseline from "./baselines/engine-100k-692c4f4/manifest.json";

const cache = join(tmpdir(), "microlytics-clickbench");
const shard = join(cache, "hits_0.parquet");
async function sha256(path: string) {
    const digest = new Bun.CryptoHasher("sha256");
    for await (const chunk of Bun.file(path).stream()) digest.update(chunk);
    return digest.digest("hex");
}
assert.equal(await sha256(shard), "fa134fe101e68324e0de851146fda69624f5cbb707d387141d1c2a88a219a16d");
const schema = await Bun.file(join(cache, `${baseline.clickbench}-create.sql`)).text();
const { names, kinds } = relation(schema, baseline.rows);

// The pinned prefix already contains valid UTF-8 (including literal U+FFFD).
// Fail on invalid bytes. ClickHouse reads Date as epoch days and DateTime as UTC seconds.
const extract = `
import datetime as dt, json, sys
import pyarrow.parquet as pq
shard, path, spec = sys.argv[1:]
data = json.loads(spec)
batch = next(pq.ParquetFile(shard).iter_batches(batch_size=100000, use_threads=False))
assert batch.num_rows == 100000 and batch.schema.names == data["names"]
epoch = dt.date(1970, 1, 1)
convert = dict(int=str, text=bytes.decode,
    date=lambda n: (epoch + dt.timedelta(days=n)).isoformat(),
    datetime=lambda n: dt.datetime.fromtimestamp(n, dt.timezone.utc).replace(tzinfo=None).isoformat(" "))
with open(path, "wb") as out:
    out.write((json.dumps(data, separators=(',', ':'))[:-1] + ',"columns":[').encode())
    for i, kind in enumerate(data["kinds"]):
        values = list(map(convert[kind], batch.column(i).to_pylist()))
        if i: out.write(b',')
        out.write(json.dumps(values, ensure_ascii=False, separators=(',', ':')).encode())
    out.write(b']}')
`;

function run(args: string[]) {
    const result = Bun.spawnSync(args, { cwd: resolve(import.meta.dir, "../.."), stderr: "inherit", stdout: "pipe" });
    assert.equal(result.exitCode, 0, `${args[0]} failed`);
    return result.stdout.toString().trimEnd();
}

type Stats = { bytes: number; pages: number; codecs: Record<string, { bytes: number; pages: number }> };
const columns: Record<string, Stats & { kind: string }> = {};
const types: Record<string, Stats> = {};
const fullBytes = baseline.engines.microlytics.storageBytes;
const dir = mkdtempSync(join(tmpdir(), "page-sizes-"));
try {
    const input = join(dir, "input.json");
    run([process.env.PYTHON ?? "python", "-c", extract, shard, input, JSON.stringify({ names, kinds })]);
    assert.equal(Bun.file(input).size, baseline.engines.microlytics.inputBytes);
    // This reconstruction imported through analytics --engine at 719c337 yields 13,970,135 bytes.
    const inputSha256 = await sha256(input);
    assert.equal(inputSha256, "7e94be0cb91e6339fe01cca582828942587be6261b4419a27a7ac550efbff853");
    const exe = join(dir, process.platform === "win32" ? "pages.exe" : "pages");
    run(["blood", "--frozen", "build", "microlytics.lab.page_sizes.main", "-o", exe]);
    const lines = run([exe, input]).split(/\r?\n/);
    assert.equal(lines.length, 10 * names.length);
    let pageBytes = 0;
    for (const [index, line] of lines.entries()) {
        const [batch, name, kind, codec, length] = line.split("\t");
        assert.equal(Number(batch), Math.floor(index / names.length));
        assert.equal(name, names[index % names.length]);
        assert.equal(kind, kinds[index % names.length]);
        const bytes = Number(length);
        assert(Number.isSafeInteger(bytes) && bytes >= 15);
        pageBytes += bytes;
        columns[name] ??= { kind, bytes: 0, pages: 0, codecs: {} };
        types[kind] ??= { bytes: 0, pages: 0, codecs: {} };
        for (const stats of [columns[name], types[kind]]) {
            stats.bytes += bytes;
            stats.pages++;
            const entry = stats.codecs[codec] ??= { bytes: 0, pages: 0 };
            entry.bytes += bytes;
            entry.pages++;
        }
    }
    const sorted = Object.entries(columns).sort((a, b) => b[1].bytes - a[1].bytes);
    console.log(JSON.stringify({
        inputSha256, rows: baseline.rows, batchRows: 10000, verifiedPages: lines.length, pageBytes,
        baselineDbBytes: fullBytes, baselineMinusPages: fullBytes - pageBytes,
        // Preserve numeric IDs for new codecs outside the baseline.
        baselineCodecNames: ["empty", "constant", "FOR", "delta-FOR", "bool-bitpack",
            "dict-raw", "dict-zstd", "packed-zstd", "packed-raw"],
        types, columns: Object.fromEntries(sorted),
    }));
} finally {
    rmSync(dir, { recursive: true, force: true });
}
