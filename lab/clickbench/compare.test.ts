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

test("custom archive selects the pre-fix run and still requires candidate verification", () => {
    const name = "engine-100k-65b8b19";
    const { dir, manifest } = fixture(name);
    const args = ["--engine", "--baseline", join(import.meta.dir, "baselines", name), dir];
    const result = run(...args);
    expect(result.code).toBe(0);
    expect(result.out).toContain(`${manifest.revision} -> ${manifest.revision}`);
    expect(result.out.match(/43 tied; 0 flagged/g)).toHaveLength(2);
    writeFileSync(join(dir, "clickhouse.verify.log"), "invalid");
    expect(run(...args).err).toContain("clickhouse.verify.log");
    writeFileSync(join(dir, "VERIFIED"), "other");
    expect(run(...args).err).toContain("VERIFIED");
});

test("custom archive must match the selected workload, method and settings with valid trials", () => {
    const current = fixture();
    const baseline = fixture();
    const args = ["--baseline", baseline.dir, "--engine", current.dir];
    expect(run("--engine", "--baseline", fixture("100k-2e0dd72").dir, current.dir).err).toContain("microlyticsPath");
    for (const sample of [baseline, current]) {
        sample.manifest.rows++;
        sample.save();
    }
    expect(run(...args).err).toContain("Incompatible manifest: rows");
    for (const sample of [baseline, current]) {
        sample.manifest.rows--;
        sample.save();
    }
    const timings = baseline.timings;
    const method = timings.summary.method;
    timings.summary.method = "median";
    writeFileSync(join(baseline.dir, "timings.json"), JSON.stringify(timings));
    expect(run(...args).err).toContain("Incompatible timing summary: method");
    timings.summary.method = method;
    timings.seconds.microlytics.Q30.pop();
    writeFileSync(join(baseline.dir, "timings.json"), JSON.stringify(timings));
    expect(run(...args).err).toContain("baseline: microlytics Q30 needs three timings");
});

test("custom archive requires a complete verification record", () => {
    const { dir } = fixture();
    const args = ["--engine", "--baseline", dir, fixture().dir];
    expect(run(...args).err).toContain("verification.json");
    const source = join(import.meta.dir, "baselines", "engine-100k-65b8b19", "verification.json");
    const record = JSON.parse(readFileSync(source, "utf8"));
    for (const change of [{ verifiedTrials: 257 }, { verifiedTrialsByEngine: { microlytics: 129 } },
        { fallback: true }, { microlyticsPath: "preloaded Relation" }, { emptyResultQueriesOnBothEngines: ["Q44"] }]) {
        writeFileSync(join(dir, "verification.json"), JSON.stringify({ ...record, ...change }));
        const result = run(...args);
        expect(result.code).toBe(1);
        expect(result.err).toContain("verification.json");
        expect(result.out).toBe("");
    }
});

test("native summaries and comparisons use the verified empty queries for the sample", () => {
    const before = fixture(), after = fixture();
    function summarize(sample: typeof before, empty: string[]) {
        const { dir, manifest, save, timings } = sample;
        manifest.rows = 99_997_497;
        manifest.runtime = "native";
        save();
        for (const engine of ["clickhouse", "microlytics"]) {
            writeFileSync(join(dir, `${engine}.verify.log`),
                `${engine}: verified all 129 trials; empty matches: ${empty.join(", ") || "none"}\n`);
            const lines = Object.entries(timings.seconds[engine] as Record<string, number[]>).flatMap(([q, times]) =>
                times.map((seconds, i) => `${q},${i + 1},${seconds}`));
            writeFileSync(join(dir, `${engine}.log`), lines.join("\n"));
        }
        writeFileSync(join(dir, "verification.json"), JSON.stringify({
            verifiedTrials: 258, verifiedTrialsByEngine: { clickhouse: 129, microlytics: 129 },
            emptyResultQueriesOnBothEngines: empty, microlyticsPath: "Engine.sql", fallback: false,
        }));
        return Bun.spawnSync([process.execPath, join(import.meta.dir, "full-summary.ts"), dir]);
    }
    const args = ["--engine", "--baseline", before.dir, after.dir];
    expect(summarize(before, []).exitCode).toBe(0);
    expect(summarize(after, []).stdout.toString()).toContain("Matched empty queries: none");
    expect(run(...args).out).toContain("Nonempty (43)");
    expect(summarize(after, ["Q20"]).stdout.toString()).toContain("hot nonempty (42)");
    expect(run(...args).err).toContain("Incompatible verification.json");
    expect(summarize(before, ["Q20"]).exitCode).toBe(0);
    expect(run(...args).out).toContain("Nonempty (42)");
    expect(summarize(after, ["Q20", "Q20"]).exitCode).toBe(1);
});

test("reject invalid full run limits and archive metadata before preparing data", () => {
    for (const [key, value] of [["rows", "99997498"], ["cpus", "0"], ["memory-gib", "1.5"], ["timeout-seconds", "-1"]]) {
        const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "full.ts"), "--native", `--${key}=${value}`]);
        expect(result.stderr.toString()).toContain(`--${key} must be an integer`);
    }
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "full.ts"), "--native",
        "--rows", "99997497", "--cpus", "16", "--memory-gib", "96", "--timeout-seconds", "5400"],
        { env: { ...process.env, MICROLYTICS_REVISION: "invalid" } });
    expect(result.stderr.toString()).toContain("MICROLYTICS_REVISION must be");
});
