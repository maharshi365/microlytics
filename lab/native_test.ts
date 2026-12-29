import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { encodeNative } from "../clients/typescript/native";

const max = (1n << 64n) - 1n;
const one = { ids: [1], sessions: [2], actors: [3], occurred_ms: [0], name: "click" };

function encoderTests() {
    for (const key of ["ids", "sessions", "actors", "occurred_ms"]) {
        for (const value of [-1, -1n, 0.5, NaN, Infinity, 2 ** 53, max + 1n, "1", null, undefined,
            ...(key === "occurred_ms" ? [max] : [0, 0n])]) {
            assert.throws(() => encodeNative({ ...one, [key]: [value] }), RangeError, `${key}: ${value}`);
        }
        assert.throws(() => encodeNative({ ...one, [key]: [1, 2] }), RangeError);
    }
    for (const length of [0, 10001]) {
        const all = new Uint32Array(length).fill(1);
        assert.throws(() => encodeNative({ ids: all, actors: all, sessions: all, occurred_ms: all, name: "x" }));
    }
    for (const name of ["", "x".repeat(129), "é".repeat(65), "\ud800", "x\udfff", "\ud800🙂"]) {
        assert.throws(() => encodeNative({ ...one, name }), RangeError);
    }
    const all = Uint32Array.from({ length: 10000 }, (_, i) => i + 1);
    const packet = encodeNative({ ids: all, sessions: all, actors: all, occurred_ms: all, name: "🙂".repeat(32) });
    assert.equal(packet.length, 13 + 128 + 32 + 4);
    assert.deepEqual([...packet.slice(8, 13)], [128, 255, 255, 255, 255]);
    assert.deepEqual([...encodeNative(one).slice(9, 13)], [0, 0, 0, 0]);

    // Independent Python struct.pack + zlib.crc32 fixture, including descending deltas.
    const mixed = encodeNative({
        ids: [256, 1], sessions: [10, 65545], actors: [4294967315, 20],
        occurred_ms: [(1n << 63n) + 3n, 0], name: "é",
    });
    assert.equal(Buffer.from(mixed).toString("hex"),
        "4d4c4e31020000000201020408c3a90100000000000000ff000a000000000000000000ffff14000000" +
        "00000000ffffffff0000000000000000000000000300000000000080000000000000000040637aa7");
}

const admin = randomUUID();
const writer = randomUUID();
const native = "events/native";
const binary = "application/octet-stream";
const port = 8081;

async function request(path: string, body?: object, token = admin, expected = 200,
    media = body instanceof Uint8Array ? binary : "application/json") {
    const response = await fetch(`http://127.0.0.1:${port}/v1/${path}`, {
        method: body ? "POST" : "GET", keepalive: false, redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: { "Content-Type": media, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: body instanceof Uint8Array ? body : JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, expected, `${path}: ${response.status} ${text.slice(0, 256)}`);
    // Preserve wide integers in the controlled timeline fixtures before JSON.parse rounds them.
    if (expected === 200) return JSON.parse(text.replace(/:\s*(\d{16,})(?=\s*[,}])/g, ':"$1"'));
}

type Receipt = { sequence: number; accepted: number; duplicates: number };
function receipts(result: { receipts: Receipt[] }, ...expected: number[][]) {
    assert.deepEqual(result.receipts.map(r => [r.sequence, r.accepted, r.duplicates]), expected);
}

async function timeline(session: number, events: object[]) {
    const page = await request("timeline", { session, expected_events: events.length });
    assert.equal(page.more, false);
    assert.deepEqual(page.events.map((row: { event: object }) => row.event), events);
}

async function run() {
    const ids = Array.from({ length: 1000 }, (_, i) => i + 1);
    const dense = {
        ids, sessions: ids.map(id => Math.ceil(id / 10)), actors: ids.map(() => 7),
        occurred_ms: ids.map(id => 1700000000000 + id), name: "tap\0🙂",
    };
    const event = (id: number) => ({
        id, session: dense.sessions[id - 1], actor: 7, occurred_ms: dense.occurred_ms[id - 1],
        name: dense.name, properties: null,
    });
    const bytes = encodeNative(dense);
    await request(native, bytes, "", 401);
    await request(native, bytes, randomUUID(), 401);
    await request(native, bytes, writer, 415, "application/json");
    const damaged = bytes.slice();
    damaged[damaged.length - 1] ^= 1;
    await request(native, damaged, writer, 400);
    const badMode = bytes.slice();
    badMode[9] = 3;
    // Repair the checksum so only the invalid mode can cause rejection.
    let crc = -1;
    for (const byte of badMode.subarray(0, -4)) {
        crc ^= byte;
        for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    new DataView(badMode.buffer).setUint32(badMode.length - 4, ~crc, true);
    await request(native, badMode, writer, 400);

    receipts(await request(native, bytes, writer), [1, 500, 0], [2, 500, 0]);
    await timeline(51, ids.slice(500, 510).map(event));
    const retry = await request("events", { events: [event(500), event(501)] }, writer);
    receipts({ receipts: [retry] }, [2, 0, 2]);
    receipts(await request("events/columns", dense, writer), [2, 0, 500], [2, 0, 500]);

    // The last row conflicts after a full batch of new rows has been staged.
    const next = {
        ids: ids.slice(0, 500).map(id => id + 1000), sessions: ids.slice(0, 500).map(id => id + 100),
        actors: ids.slice(0, 500), occurred_ms: ids.slice(0, 500), name: "next",
    };
    const conflict = {
        ids: [...next.ids, 1], sessions: [...next.sessions, 1], actors: [...next.actors, 7],
        occurred_ms: [...next.occurred_ms, 1], name: next.name,
    };
    await request(native, encodeNative(conflict), writer, 409);
    receipts(await request(native, encodeNative(next), writer), [3, 500, 0]);

    const wide = {
        ids: [max, 2001], sessions: [700, 700], actors: [max, max],
        occurred_ms: [max - 1n, 0], name: "wide",
    };
    const fallback = encodeNative(wide);
    receipts(await request(native, fallback, admin), [4, 2, 0]);
    await timeline(700, [
        { id: 2001, session: 700, actor: String(max), occurred_ms: 0, name: "wide", properties: null },
        { id: String(max), session: 700, actor: String(max), occurred_ms: String(max - 1n), name: "wide", properties: null },
    ]);
    receipts(await request(native, fallback, writer), [4, 0, 2]);
}

encoderTests();
const dir = mkdtempSync("/tmp/microlytics-native-");
let child: Bun.Subprocess | undefined;
try {
    child = Bun.spawn(["microlytics", "serve", dir, "1", "1", String(port)], {
        env: {
            PATH: process.env.PATH, MICROLYTICS_ROLE: "combined",
            MICROLYTICS_TOKEN: admin, MICROLYTICS_WRITE_TOKEN: writer,
            MICROLYTICS_BULK: "1", MICROLYTICS_DENSE: "1", MICROLYTICS_COMPACT_MS: "0",
            MICROLYTICS_BINARY_WRITES: process.env.MICROLYTICS_BINARY_WRITES ?? "0",
        },
        stdin: "ignore", stdout: 2, stderr: "inherit",
    });
    const deadline = performance.now() + 15000;
    while (true) {
        assert(child.exitCode === null && !child.signalCode, "server exited during startup");
        try {
            assert.deepEqual(await request("scope"), { project: 1, environment: 1 });
            break;
        } catch (error) {
            if (performance.now() >= deadline || (error as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw error;
            await Bun.sleep(50);
        }
    }
    await run();
    console.log(JSON.stringify({ events: 1502, sequence: 4 }));
} finally {
    child?.kill("SIGKILL");
    await child?.exited;
    rmSync(dir, { recursive: true, force: true });
}
