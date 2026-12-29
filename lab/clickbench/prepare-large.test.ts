import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cache, queries, relation, verifier } from "./capability";
import { referenceSQL, totalRows } from "./prepare-large";

test("reject out-of-range samples before fetching any inputs", () => {
    for (const count of [0, 1.5, totalRows + 1]) {
        const proc = Bun.spawnSync([process.execPath, join(import.meta.dir, "capability.ts"), "prepare", ".", String(count)]);
        expect(proc.exitCode).not.toBe(0);
        expect(proc.stderr.toString()).toContain("ROWS must be an integer");
    }
});

test("ordered windows keep both boundary ties and consume each duplicate once", () => {
    const reference = "SELECT SearchPhrase, EventTime FROM hits ORDER BY EventTime";
    const test = { id: 25, query: "", label: "Q25", index: 24, reference, limited: "", hidden: true, limit: 3, offset: 1 };
    expect(referenceSQL(test)).toBe(`${reference} LIMIT 4 WITH TIES`);
    const rows = [["a", "1"], ["b", "1"], ["c", "2"], ["c", "2"], ["d", "2"]];
    function check(values: string[]) {
        const trial = verifier(test, values.map(v => [v]));
        rows.forEach(trial.add);
        trial.finish();
    }
    check(["a", "c", "c"]);
    check(["b", "d", "c"]);
    expect(() => check(["a", "d", "d"])).toThrow();
    expect(() => check(["c", "a", "d"])).toThrow();
    const unordered = "SELECT UserID, SearchPhrase, COUNT(*) FROM hits GROUP BY UserID, SearchPhrase";
    expect(referenceSQL({ ...test, id: 18, reference: unordered })).toBe(unordered);
});

// Opt in with the cached official fixture. Never fetch a missing Parquet file in tests.
test.skipIf(process.env.CLICKBENCH_FIXTURE !== "1")("ordered shard boundaries and exact ClickHouse row conversion", async () => {
    const count = 1_000_001;
    for (const i of [0, 1]) expect(await Bun.file(join(cache, `hits_${i}.parquet`)).exists()).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), "prepare-test-"));
    try {
        const proc = Bun.spawnSync([process.execPath, join(import.meta.dir, "full-data.ts"), "prepare", dir, String(count)],
            { stderr: "inherit" });
        expect(proc.exitCode).toBe(0);
        const { names, kinds, validate } = relation(await Bun.file(join(dir, "create.sql")).text(), count);
        const files = readdirSync(join(dir, "shards")).sort();
        expect(files).toEqual(Array.from({ length: 11 }, (_, i) => `${String(i).padStart(6, "0")}.json`));
        const manifest = await Bun.file(join(dir, "provenance.json")).json();
        expect(manifest.sources.map((s: { selected: number }) => s.selected)).toEqual([1_000_000, 1]);
        const decoder = new TextDecoder("utf8", { fatal: true });
        let partial = "", total = 0;
        let columns: string[][] = [];
        for await (const bytes of Bun.file(join(dir, "rows.jsonl")).stream()) {
            const lines = (partial + decoder.decode(bytes, { stream: true })).split("\n");
            partial = lines.pop()!;
            for (const line of lines) {
                const i = total % 100_000;
                if (!i) {
                    const shard = await Bun.file(join(dir, "shards", files[total / 100_000])).json();
                    expect(shard.names).toEqual(names);
                    expect(shard.kinds).toEqual(kinds);
                    columns = shard.columns;
                    expect(columns.length).toBe(names.length);
                    expect(columns.every(c => c.length === Math.min(100_000, count - total))).toBe(true);
                }
                const row = JSON.parse(line);
                validate(row);
                if (!columns.every((c, j) => c[i] === row[j])) throw Error(`Mismatched input row ${total}`);
                total++;
            }
        }
        expect(partial + decoder.decode()).toBe("");
        expect(total).toBe(count);
        const tests = queries(await Bun.file(join(dir, "queries.sql")).text());
        for (const t of tests) expect(await Bun.file(join(dir, "reference", `${t.id}.jsonl`)).exists()).toBe(true);
        expect(await Bun.file(join(dir, "reference", "1.jsonl")).text()).toBe(`["${count}"]\n`);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}, 600_000);
