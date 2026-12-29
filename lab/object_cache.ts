// bun lab/object_cache.ts [--concurrent]. Cold refers to worker caches; RustFS and OS caches persist.
import assert from "node:assert/strict";
import { withRustFS } from "./object_restart";

const mib = 1024 ** 2;
const decoded = 32 * 32768 * 8;
const sql = "SELECT sum(units) FROM sales";
// Exact prefix sums from independent arbitrary-precision arithmetic over the global row index.
const sums = new Map([[8, "281644645409197"], [16, "563059760182110"],
    [24, "843601350883256"], [32, "1125221731806375"]]);

export function validate(output: string, version: string) {
    const samples = output.trim().split(/\r?\n/).map(line => JSON.parse(line));
    let index = 0;
    function next(phase: string, disk: number, ram: number, shards = 32, reopen = true) {
        const s = samples[index++];
        assert(s, `missing ${phase}`);
        assert.equal(s.phase, phase);
        assert.equal(s.version, version);
        assert.equal(s.sql, shards === 32 ? sql : `${sql} WHERE shard < ${shards}`);
        assert.deepEqual(s.answer, [[sums.get(shards)]], phase);
        for (const field of ["elapsed_ns", "open_ns", "data_gets", "data_bytes", "cache_hits", "disk_hits",
            "memory_hits", "disk_read", "disk_written", "disk_evictions", "memory_evictions",
            "disk_before", "disk_after", "memory_before", "memory_after"]) {
            assert(Number.isSafeInteger(s[field]) && s[field] >= 0, `${phase}: invalid ${field}`);
        }
        assert(s.elapsed_ns > 0);
        assert.equal(s.open_ns > 0, reopen);
        assert.equal(s.disk_budget, disk);
        assert.equal(s.memory_budget, ram);
        assert(s.disk_before <= disk && s.disk_after <= disk);
        assert(s.memory_before <= ram && s.memory_after <= ram);
        assert.equal(s.memory_before, reopen ? 0 : samples[index - 2].memory_after);
        assert.equal(s.disk_before, !reopen || phase.startsWith("mixed_") || phase === "disk_hot"
            ? samples[index - 2].disk_after : 0);
        // Scheduling groups range GETs, but each missing projected page still counts once.
        assert.equal(s.origin_fetches, s.data_gets);
        assert.equal(s.origin_bytes, s.data_bytes);
        assert.equal(s.cache_hits, s.disk_hits + s.memory_hits);
        assert.equal(s.cache_hits + s.data_gets, shards);
        if (!s.memory_before) assert.equal(s.memory_hits, 0);
        if (!s.disk_before) assert.equal(s.disk_hits, 0);
        assert.equal(s.data_bytes > 0, s.data_gets > 0);
        assert.equal(s.disk_read > 0, s.disk_hits > 0);
        if (disk === mib) {
            // Like the prefix trials, allow one percentage point of encoded size variation.
            // The counters report decoded hits in pages, not their encoded byte lengths.
            function pages(bytes: number) {
                const count = Math.round(bytes * 32 / projected);
                assert(bytes >= 0 && Math.abs(bytes / projected - count / 32) < 0.01, phase);
                assert.equal(bytes === 0, count === 0);
                return count;
            }
            assert(s.data_gets > 0 && s.disk_after > disk / 2);
            assert.equal(pages(s.data_bytes), s.data_gets);
            assert.equal(pages(s.disk_read), s.disk_hits);
            const skipped = projected - s.disk_read - s.data_bytes;
            if (s.memory_hits) assert.equal(pages(skipped), s.memory_hits);
            else assert.equal(skipped, 0);
            assert(s.disk_read <= s.disk_before && s.disk_written <= s.data_bytes);
            const admitted = pages(s.disk_written);
            assert.equal(pages(s.data_bytes - s.disk_written), s.data_gets - admitted);
            assert.equal(pages(s.disk_before + s.disk_written - s.disk_after), s.disk_evictions);
            assert.equal(pages(s.disk_before) + admitted, pages(s.disk_after) + s.disk_evictions);
            if (s.disk_evictions) assert(admitted > 0);
            else assert(s.disk_before - s.disk_read <= skipped);

            assert.equal(s.memory_after, ram);
            const resident = s.memory_before / (decoded / 32);
            assert(s.memory_hits <= resident && s.memory_hits + s.memory_evictions >= resident);
            const inserted = s.memory_after / (decoded / 32) - resident + s.memory_evictions;
            assert(inserted <= (ram ? shards - s.memory_hits : 0));
            if (reopen) {
                assert(s.disk_evictions > 0);
                assert.equal(s.memory_evictions > 0, ram > 0);
            }
        } else {
            assert.equal(s.disk_written, disk ? s.data_bytes : 0);
            assert.equal(s.disk_evictions + s.memory_evictions, 0);
            assert.equal(s.disk_after, s.disk_before + s.disk_written);
            assert.equal(s.memory_after, ram ? decoded : 0);
        }
        return s;
    }

    const projected = next("disabled", 0, 0).data_bytes;
    assert(projected > mib && decoded > mib);
    assert.equal(next("empty", 256 * mib, 64 * mib).data_bytes, projected);
    for (let i = 0; i < 3; i++) {
        assert.equal(next("memory_hot", 256 * mib, 64 * mib, 32, false).memory_hits, 32);
    }
    assert.equal(next("disk_empty", 16 * mib, 0).data_bytes, projected);
    const hot = next("disk_hot", 16 * mib, 0);
    assert.equal(hot.disk_hits, 32);
    assert.equal(hot.disk_read, projected);
    for (const shards of [8, 16, 24]) {
        const percent = shards * 100 / 32;
        const prime = next(`prime_${percent}`, 16 * mib, 0, shards);
        assert.equal(prime.data_gets, shards);
        const mixed = next(`mixed_${percent}`, 16 * mib, 0);
        assert.equal(mixed.disk_hits, shards);
        assert.equal(mixed.data_gets, 32 - shards);
        assert.equal(mixed.disk_read, prime.data_bytes);
        assert.equal(mixed.disk_read + mixed.data_bytes, projected);
        assert(Math.abs(mixed.disk_read / projected - shards / 32) < 0.01);
    }
    for (const ram of [0, mib]) {
        const mode = ram ? "both" : "disk";
        assert.equal(next(`fill_${mode}`, mib, ram).data_bytes, projected);
        for (let pass = 0; pass < 3; pass++) {
            next(`pressure_${mode}`, mib, ram, 32, false);
        }
    }
    assert.equal(index, samples.length);
    return samples;
}

if (import.meta.main) {
    const args = Bun.argv.slice(2);
    assert(!args.length || (args.length === 1 && args[0] === "--concurrent"),
        "usage: bun lab/object_cache.ts [--concurrent]");
    const concurrent = args.length === 1;
    await withRustFS("object-cache", async compute => {
        const version = (await compute("writer", "publish")).trim();
        assert.match(version, /^[a-f0-9]{64}$/);
        // The shared launcher forwards one argument verbatim; this binary also accepts --concurrent.
        const run = compute as (name: string, mode: "read" | "--concurrent") => Promise<string>;
        for (let rep = 1; rep <= 3; rep++) {
            const samples = validate(await run(`reader-${rep}`, concurrent ? "--concurrent" : "read"), version);
            console.log(JSON.stringify({ rep, decoded, concurrent: concurrent || undefined, samples }));
        }
    });
}
