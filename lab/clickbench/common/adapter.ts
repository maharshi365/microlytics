import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";

const clickhouse = process.env.ENGINE === "clickhouse";
assert(clickhouse || process.env.ENGINE === "microlytics");

function endpoint(sql: string, path: string) {
    if (!clickhouse) return `http://127.0.0.1:8080/${path}`;
    const settings = "async_insert=0&use_query_cache=0&max_threads=2&wait_end_of_query=1";
    return `http://127.0.0.1:8123/?${settings}&query=${encodeURIComponent(sql)}`;
}

async function load() {
    const bytes = new Uint8Array(await Bun.file("/input/users.bin").arrayBuffer());
    const width = process.env.NUMERIC === "1" ? 24 : 8;
    assert(bytes.length > 0 && bytes.length % width === 0);
    const batchSize = 10000 * width;
    const batches = [];
    for (let i = 0; i < bytes.length; i += batchSize) {
        batches.push({ method: "POST", body: bytes.subarray(i, i + batchSize) });
    }
    const url = endpoint("INSERT INTO hits FORMAT RowBinary", "append");
    const start = performance.now();
    let end = start;
    for (const options of batches) {
        const response = await fetch(url, options);
        const text = await response.text();
        end = performance.now();
        if (response.status !== 200) throw new Error(`${response.status}: ${text}`);
    }
    const seconds = (end - start) / 1000;
    console.log(`Durable HTTP load: ${seconds.toFixed(9)} s (${batches.length} batches, ${bytes.length} bytes)`);
}

async function query() {
    const sql = (await Bun.stdin.text()).trim();
    const queries = (await Bun.file("queries.sql").text()).trim().split("\n");
    const index = queries.indexOf(sql);
    const routes: Record<string, string> = {
        1: "count", 2: "filtered", 3: "stats", 4: "average", 5: "distinct", 8: "groups", 16: "top", 20: "lookup",
    };
    const id = process.env.QUERY_IDS!.split(" ")[index];
    assert(routes[id], `Unexpected query: ${sql}`);
    // ClickHouse 25.8 accumulates AVG(Int64) in Int64, overflowing on this shard.
    const url = endpoint(id === "4" ? sql.replace("AVG(UserID)", "AVG(toInt128(UserID))") : sql, routes[id]);
    const options = { method: "POST", signal: AbortSignal.timeout(60000) };
    const start = performance.now();
    const response = await fetch(url, options);
    const text = await response.text();
    const seconds = (performance.now() - start) / 1000;
    assert.equal(response.status, 200, text);
    const tsv = text.replace(/\r?\n$/, "");
    const rows = tsv === "" ? [] : tsv.split(/\r?\n/).map(line => line.split("\t"));
    appendFileSync(`/data/result-${id}.jsonl`, JSON.stringify(rows) + "\n");
    process.stdout.write(text);
    console.error(seconds.toFixed(9));
}

switch (Bun.argv[2]) {
    case "load": await load(); break;
    case "query": await query(); break;
    default: throw new Error("Expected load or query");
}
