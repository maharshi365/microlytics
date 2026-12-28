import { afterEach, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(name = "engine-100k-4e0c905") {
    const source = join(import.meta.dir, "baselines", name);
    const dir = mkdtempSync(join(tmpdir(), "clickbench-compare-"));
    dirs.push(dir);
    const read = (file: string) => JSON.parse(readFileSync(join(source, file), "utf8"));
    const manifest = read("manifest.json");
    const save = () => writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
    save();
    copyFileSync(join(source, "timings.json"), join(dir, "timings.json"));
    writeFileSync(join(dir, "VERIFIED"), manifest.revision);
    if (manifest.microlyticsPath) {
        const empty = read("verification.json").emptyResultQueriesOnBothEngines.join(", ");
        for (const engine of ["clickhouse", "microlytics"]) {
            writeFileSync(join(dir, `${engine}.verify.log`),
                `/original/${engine}: verified all 129 trials; empty matches: ${empty}\n`);
        }
    }
    return { dir, manifest, save, timings: read("timings.json") };
}

function run(...args: string[]) {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "compare.ts"), ...args]);
    return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

test("default accepts both preloaded manifests and rejects public runs", () => {
    const { dir, manifest, save } = fixture("100k-2e0dd72");
    const original = run(dir);
    expect(original.code).toBe(0);
    expect(original.out).toContain("43 tied; 0 flagged");
    manifest.microlyticsPath = "preloaded Relation";
    save();
    expect(run(dir)).toEqual(original);
    expect(run(fixture().dir).err).toContain("microlyticsPath");
});

test("engine requires an explicit public path even with otherwise identical metadata", () => {
    const { dir, manifest, save } = fixture();
    for (const path of [undefined, "preloaded Relation"]) {
        manifest.microlyticsPath = path;
        save();
        expect(run("--engine", dir).err).toContain("microlyticsPath");
    }
});

test("engine separates first and warm timings and excludes empty queries from both comparisons", () => {
    const { dir, timings } = fixture();
    timings.seconds.microlytics.Q20[0] += 1;
    timings.seconds.clickhouse.Q20[0] += 2;
    timings.seconds.clickhouse.Q1[0] += 1;
    timings.seconds.microlytics.Q1[1] += 1;
    timings.seconds.microlytics.Q1[2] += 1;
    writeFileSync(join(dir, "timings.json"), JSON.stringify(timings));
    const result = run("--engine", dir);
    expect(result.code).toBe(0);
    const [first, warm] = result.out.split("Warm");
    expect(first).toMatch(/Q20 .*REGRESSION/);
    expect(first).toContain("vs current ClickHouse: 3337.400 -> 1956.509 ms");
    expect(first).toContain("vs current ClickHouse: 1212.783 -> 413.890 ms");
    expect(first).toMatch(/Nonempty \(31\)[\s\S]*?vs baseline: .*geomean 1\.000000/);
    expect(warm).toMatch(/Q1 .*REGRESSION/);
    expect(warm).toMatch(/Nonempty \(31\)[\s\S]*?vs baseline: .*geomean 1\.[1-9]/);
    expect(warm).toContain("vs current ClickHouse: 169.195 -> 1382.392 ms");
});

test("both verification logs must match the frozen empty IDs and trial count", () => {
    for (const engine of ["clickhouse", "microlytics"]) {
        const { dir } = fixture();
        const path = join(dir, `${engine}.verify.log`);
        const log = readFileSync(path, "utf8");
        for (const bad of [log.replace("Q20", "Q21"), log.replace("129", "128")]) {
            writeFileSync(path, bad);
            const result = run("--engine", dir);
            expect(result.code).toBe(1);
            expect(result.err).toContain(`${engine}.verify.log`);
            expect(result.out).toBe("");
        }
    }
});

test("engine validates marker, metadata and individual trials", () => {
    const { dir, manifest, save, timings } = fixture();
    writeFileSync(join(dir, "VERIFIED"), "other");
    expect(run("--engine", dir).err).toContain("VERIFIED");
    writeFileSync(join(dir, "VERIFIED"), manifest.revision);
    manifest.rows++;
    save();
    expect(run("--engine", dir).err).toContain("Incompatible manifest: rows");
    manifest.rows--;
    save();
    timings.seconds.clickhouse.Q43[2] = 0;
    writeFileSync(join(dir, "timings.json"), JSON.stringify(timings));
    expect(run("--engine", dir).err).toContain("invalid clickhouse Q43 try 3");
});
