import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validate } from "./object_cache";

const archive: any[][] = readFileSync(`${import.meta.dir}/cache-results/1m-rustfs/microlytics.jsonl`, "utf8")
    .trim().split(/\r?\n/).map(line => JSON.parse(line).samples);
const version = archive[0][0].version;

function check(samples: unknown[]) {
    return validate(samples.map(s => JSON.stringify(s)).join("\n"), version);
}

test("all archived full-refill scans still pass", () => {
    assert.equal(archive.length, 3);
    for (const samples of archive) assert.equal(check(samples).length, 21);
});

function pressure() {
    const samples = structuredClone(archive[0]);
    const projected = samples[0].data_bytes;
    const prefix = samples.find(s => s.phase === "prime_50").data_bytes;
    for (const s of samples) {
        if (s.phase.startsWith("fill_")) {
            // Admit the last 16 encoded pages and retain the last eight.
            s.disk_written = projected - prefix;
            s.disk_evictions = 8;
            if (s.memory_budget) s.memory_evictions = 3;
        } else if (s.phase.startsWith("pressure_")) {
            // Keep both tiers stable. Four decoded pages overlap the disk set.
            s.cache_hits = 8;
            s.memory_hits = s.memory_budget ? 4 : 0;
            s.disk_hits = 8 - s.memory_hits;
            s.disk_read = s.memory_hits ? Math.floor(s.disk_before / 2) : s.disk_before;
            s.data_gets = s.origin_fetches = 24;
            s.data_bytes = s.origin_bytes = projected - s.disk_before;
            s.disk_written = s.disk_evictions = s.memory_evictions = 0;
        }
    }
    return samples;
}

test("partial admission on fill and bypass on every repeat", () => {
    assert.equal(check(pressure()).length, 21);
});

for (const [phase, field] of [
    ["empty", "disk_written"], ["memory_hot", "memory_hits"], ["disk_hot", "disk_read"],
    ["mixed_50", "disk_written"], ["mixed_75", "disk_read"], ["fill_disk", "disk_after"],
    ["fill_both", "memory_after"], ["pressure_disk", "disk_budget"], ["pressure_both", "origin_fetches"],
    ["pressure_both", "cache_hits"], ["pressure_both", "disk_evictions"], ["pressure_disk", "memory_evictions"],
]) {
    test(`reject incorrect ${phase} ${field}`, () => {
        const samples = pressure();
        samples.find(s => s.phase === phase)[field]++;
        assert.throws(() => check(samples), assert.AssertionError);
    });
}

test("reject even one unaccounted encoded byte without decoded hits", () => {
    const samples = pressure();
    const s = samples.find(s => s.phase === "pressure_disk");
    s.data_bytes = --s.origin_bytes;
    assert.throws(() => check(samples), assert.AssertionError);
});

test("reject pressure writes beyond the fetched bytes", () => {
    const samples = structuredClone(archive[0]);
    samples.at(-1).disk_written++;
    assert.throws(() => check(samples), assert.AssertionError);
});

test("reject loss of pressure on the initial fill", () => {
    const samples = pressure();
    const s = samples.find(s => s.phase === "fill_disk");
    s.disk_written = s.disk_after;
    s.disk_evictions = 0;
    assert.throws(() => check(samples), assert.AssertionError);
});

test("reject missing origin bytes even when memory hits hide encoded page sizes", () => {
    const samples = pressure();
    const s = samples.at(-1);
    s.data_bytes = s.origin_bytes = 1;
    assert.throws(() => check(samples), assert.AssertionError);
});

test("reject a missing pressure repeat", () => {
    assert.throws(() => check(pressure().slice(0, -1)), assert.AssertionError);
});
