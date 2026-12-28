import assert from "node:assert/strict";
import { join, dirname } from "node:path";

const [, , source, directory] = Bun.argv;
assert(source && directory && Bun.argv.length === 4, "Usage: bun verify.ts users.tsv result-directory");

function decimal(value: unknown, label: string) {
    assert(typeof value === "string" && /^-?\d+$/.test(value), `${label}: expected a decimal string`);
    return BigInt(value);
}

async function results(query: number, columns: number, length?: number) {
    const file = Bun.file(join(directory, `result-${query}.jsonl`));
    assert(file.size <= 16 * 1024 * 1024, `Q${query}: oversized result file`);
    const data = await file.text();
    const trials = data.trimEnd().split("\n");
    assert.equal(trials.length, 3, `Q${query}: expected three results`);
    return trials.map((trial, i) => {
        const label = `Q${query} try ${i + 1}`;
        const rows: unknown = JSON.parse(trial);
        assert(Array.isArray(rows) && (length === undefined ? rows.length <= 10 : rows.length === length),
            `${label}: wrong row count`);
        for (const row of rows) {
            assert(Array.isArray(row) && row.length === columns, `${label}: wrong column count`);
            assert(row.every(value => typeof value === "string"), `${label}: expected TSV strings`);
        }
        return { label, rows: rows as string[][] };
    });
}

const numeric = process.env.NUMERIC === "1";
const target = 435090932899640449n;
const file = Bun.file(join(dirname(source), "users.bin"));
const stride = numeric ? 24 : 8;
const total = file.size / stride;
assert(Number.isInteger(total) && total > 0 && total <= 10_000_000, "Invalid RowBinary length");
const users = new BigInt64Array(total);
const engines = new Map<bigint, number>();
let matched = 0, hits = 0;
let userSum = 0n, engineSum = 0n, widthSum = 0n;

for (let start = 0; start < total; start += 100_000) {
    const end = Math.min(start + 100_000, total);
    const binary = new DataView(await file.slice(start * stride, end * stride).arrayBuffer());
    for (let i = start, offset = 0; i < end; i++, offset += stride) {
        const id = binary.getBigInt64(offset, true);
        users[i] = id;
        if (numeric) {
            const engine = binary.getBigInt64(offset + 8, true);
            userSum += id;
            engineSum += engine;
            widthSum += binary.getBigInt64(offset + 16, true);
            if (id === target) hits++;
            if (engine !== 0n) {
                matched++;
                engines.set(engine, (engines.get(engine) ?? 0) + 1);
            }
        }
    }
}
if (!numeric) {
    const lines = (await Bun.file(source).text()).split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    assert.equal(lines.length, total, "Invalid RowBinary length");
    for (const [i, line] of lines.entries()) {
        assert.equal(users[i], decimal(line, `users.tsv line ${i + 1}`), `RowBinary mismatch at row ${i + 1}`);
    }
}

// Sort 8 bytes per user and retain frequencies only for IDs returned by Q16.
const trials = await results(16, 2);
const counts = new Map<bigint, number>();
for (const { label, rows } of trials) {
    for (const [id] of rows) counts.set(decimal(id, label), 0);
}
users.sort();
let distinct = 0;
const top: number[] = [];
for (let start = 0; start < total;) {
    const id = users[start];
    let end = start + 1;
    while (end < total && users[end] === id) end++;
    const count = end - start;
    distinct++;
    if (counts.has(id)) counts.set(id, count);
    if (top.length < 10 || count > top[9]) {
        top.push(count);
        top.sort((a, b) => b - a);
        if (top.length > 10) top.pop();
    }
    start = end;
}

async function checkCount(query: number, expected: number) {
    for (const { label, rows } of await results(query, 1, 1)) {
        assert.equal(decimal(rows[0][0], label), BigInt(expected), `${label}: incorrect count`);
    }
}

function checkGroups(rows: string[][], label: string, groups: Map<bigint, number>, ranks: number[]) {
    assert.equal(rows.length, ranks.length, `${label}: wrong row count`);
    const seen = new Set<bigint>();
    for (const [rank, row] of rows.entries()) {
        const id = decimal(row[0], label);
        assert(!seen.has(id), `${label}: repeated ID ${id}`);
        seen.add(id);
        // Counts alone determine rank, so any user tied at the cutoff is valid.
        assert.equal(groups.get(id), ranks[rank], `${label}: incorrect ID at rank ${rank + 1}`);
        assert.equal(decimal(row[1], label), BigInt(ranks[rank]), `${label}: incorrect count`);
    }
}

function checkAverage(value: string, sum: bigint, label: string) {
    assert(/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value), `${label}: invalid average`);
    const expected = Number(sum) / total;
    const tolerance = Math.max(1e-6, Math.abs(expected) * 1e-9);
    assert(Math.abs(Number(value) - expected) <= tolerance, `${label}: expected average ${expected}, got ${value}`);
}

await checkCount(1, total);
await checkCount(5, distinct);
for (const { label, rows } of trials) checkGroups(rows, label, counts, top);
if (numeric) {
    await checkCount(2, matched);
    for (const { label, rows } of await results(3, 3, 1)) {
        const [sum, count, average] = rows[0];
        assert.equal(decimal(sum, label), engineSum, `${label}: incorrect AdvEngineID sum`);
        assert.equal(decimal(count, label), BigInt(total), `${label}: incorrect count`);
        checkAverage(average, widthSum, label);
    }
    for (const { label, rows } of await results(4, 1, 1)) checkAverage(rows[0][0], userSum, label);
    const ranks = [...engines.values()].sort((a, b) => b - a);
    for (const { label, rows } of await results(8, 2, engines.size)) checkGroups(rows, label, engines, ranks);
    for (const { label, rows } of await results(20, 1, hits)) {
        for (const [id] of rows) assert.equal(decimal(id, label), target, `${label}: incorrect UserID`);
    }
    console.log(`Verified all 24 trials: ${total} rows, ${distinct} distinct users, ` +
        `Q2 matched ${matched}, Q8 groups ${engines.size}, Q20 matched ${hits}`);
} else {
    console.log(`Verified all 9 trials: ${total} rows, ${distinct} distinct users`);
}
