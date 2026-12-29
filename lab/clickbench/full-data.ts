import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkRuntime, pinned, queries, queryHash, reference, relation, schemaHash, verifier } from "./capability";
import { prepareLarge, totalRows } from "./prepare-large";

const [, , mode, directory, arg] = Bun.argv;
assert(directory && arg && Bun.argv.length === 5 && (mode === "prepare" || mode === "verify"),
    "Usage: bun full-data.ts prepare DIR ROWS | verify DIR RESULTS/ENGINE");
const dir = resolve(directory);
const refs = join(dir, "reference");

async function* rows(path: string): AsyncGenerator<string[]> {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let partial = "";
    for await (const chunk of Bun.file(path).stream()) {
        const lines = (partial + decoder.decode(chunk, { stream: true })).split("\n");
        partial = lines.pop()!;
        for (const line of lines) yield JSON.parse(line);
    }
    partial += decoder.decode();
    if (partial) yield JSON.parse(partial);
}

// Transpose in bounded batches. Spool the columns separately so neither the
// full row matrix nor a second copy of its serialized JSON has to fit in RAM.
async function transpose({ names, kinds, validate }: ReturnType<typeof relation>, count: number) {
    const temp = mkdtempSync(join(dir, "columns-"));
    const paths = names.map(name => join(temp, name));
    let total = 0;
    const columns = names.map(() => [] as string[]);
    function flush() {
        for (const [i, values] of columns.entries()) {
            const prefix = total === values.length ? "" : ",";
            appendFileSync(paths[i], prefix + JSON.stringify(values).slice(1, -1));
            values.length = 0;
        }
    }
    try {
        for await (const row of rows(join(dir, "rows.jsonl"))) {
            validate(row);
            for (let i = 0; i < names.length; i++) columns[i].push(row[i]);
            if (++total % 4096 === 0) flush();
        }
        assert.equal(total, count, "wrong number of sample rows");
        if (columns[0].length) flush();
        const out = Bun.file(join(dir, "input.json")).writer();
        try {
            out.write(`{"names":${JSON.stringify(names)},"kinds":${JSON.stringify(kinds)},"columns":[`);
            for (const [i, path] of paths.entries()) {
                out.write(i ? "],[" : "[");
                for await (const chunk of Bun.file(path).stream()) out.write(chunk);
                await out.flush();
            }
            out.write("]]}");
        } finally {
            await out.end();
        }
    } finally {
        rmSync(temp, { recursive: true, force: true });
    }
}

async function prepare(count: number) {
    assert(Number.isSafeInteger(count) && count > 0 && count <= totalRows, `ROWS must be an integer from 1 to ${totalRows}`);
    const native = process.env.MICROLYTICS_NATIVE === "1";
    const large = native || count > 100_000;
    const watch = large ? false : await checkRuntime(count, true);
    const [schema, sql, driver] = await Promise.all([
        pinned("create.sql", schemaHash),
        pinned("queries.sql", queryHash),
        pinned("benchmark-common.sh", "9ed67bc33f06423dad24f3db6874e2d3067de75095d4f79b08c0194928876c43", "lib"),
    ]);
    const input = relation(schema, count);
    const tests = queries(sql);
    mkdirSync(dir, { recursive: true });
    mkdirSync(refs);
    await Promise.all([
        Bun.write(join(dir, "create.sql"), schema),
        Bun.write(join(dir, "queries.sql"), sql),
        Bun.write(join(dir, "benchmark-common.sh"), driver),
    ]);
    if (large) return prepareLarge(dir, count, input, tests, native);
    await reference(dir, [
        ...input.statements,
        "SELECT * FROM hits INTO OUTFILE '/data/rows.jsonl' FORMAT JSONCompactStringsEachRow",
        ...tests.map(t => `${t.reference} INTO OUTFILE '/data/reference/${t.id}.jsonl' FORMAT JSONCompactStringsEachRow`),
    ], watch);
    await transpose(input, count);
    console.log(`Prepared ${count} rows, ${input.names.length} columns, ${tests.length} references; Q4 reference AVG(toInt128(UserID))`);
}

async function verify(results: string) {
    const tests = queries(await Bun.file(join(dir, "queries.sql")).text());
    const empty = [];
    let failures = 0;
    for (const test of tests) {
        const path = join(results, `result-${test.id}.jsonl`);
        try {
            const file = Bun.file(path);
            assert(file.size <= 16 * 1024 * 1024, "oversized result file");
            const lines = (await file.text()).replace(/\r?\n$/, "").split(/\r?\n/);
            assert.equal(lines.length, 3, "expected three trials");
            const trials = lines.flatMap((line, i) => {
                try {
                    const actual = JSON.parse(line);
                    assert(Array.isArray(actual) && actual.every(row => Array.isArray(row) && row.every(v => typeof v === "string")),
                        "expected string[][]");
                    return [{ check: verifier(test, actual), number: i + 1, failed: false }];
                } catch (error) {
                    failures++;
                    console.error(`${test.label} trial ${i + 1}: ${error}`);
                    return [];
                }
            });
            function checkTrial(trial: typeof trials[number], row?: string[]) {
                if (trial.failed) return;
                try {
                    if (row) trial.check.add(row);
                    else trial.check.finish();
                } catch (error) {
                    trial.failed = true;
                    failures++;
                    console.error(`${test.label} trial ${trial.number}: ${error}`);
                }
            }
            let count = 0;
            for await (const row of rows(join(refs, `${test.id}.jsonl`))) {
                assert(Array.isArray(row) && row.every(v => typeof v === "string"), "invalid reference");
                for (const trial of trials) checkTrial(trial, row);
                count++;
            }
            for (const trial of trials) checkTrial(trial);
            if (count <= test.offset && trials.length === 3 && trials.every(t => !t.failed)) empty.push(test.label);
        } catch (error) {
            failures++;
            console.error(`${path}: ${error}`);
        }
    }
    assert.equal(failures, 0, `${results}: ${failures} verification failures`);
    console.log(`${results}: verified all 129 trials; empty matches: ${empty.join(", ") || "none"}`);
}

if (mode === "prepare") await prepare(Number(arg));
else await verify(resolve(arg));
