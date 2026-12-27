import { deepStrictEqual, ok } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";

// bun load.ts [seconds] [clients] [seed]
const seconds = Number(Bun.argv[2] ?? Bun.env.LOAD_SECONDS ?? 15);
const clients = Number(Bun.argv[3] ?? Bun.env.LOAD_CONCURRENCY ?? 6);
const seed = Number(Bun.argv[4] ?? Bun.env.LOAD_SEED ?? 42);
ok(seconds > 0 && seconds <= 600 && Number.isInteger(clients) && clients >= 1 && clients <= 64);
ok(Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffffffff);

const backups = Bun.env.LOAD_BACKUPS === "1";
const lab = {
  MICROLYTICS_RUSTFS_LAB: "1", MICROLYTICS_BUCKET: "microlytics-lab",
  AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "lab-local", AWS_SECRET_ACCESS_KEY: "lab-disposable-only",
};
const project = backups ? 1_000_000 + parseInt(crypto.randomUUID().replaceAll("-", "").slice(0, 12), 16) : 1;
const backup = {
  project, observedPublications: 0, publicationsDuringLoad: 0, highestSequenceDuringLoad: 0,
  sequence: 0, logSequence: 0, recordingRevision: 0, backedUp: false, catchUpMs: 0, lastError: "",
};
const reader = crypto.randomUUID();
const writer = crypto.randomUUID();
const dir = mkdtempSync("/tmp/microlytics-load-");
const now = () => performance.now();
let server: Bun.Subprocess | undefined;
let url = "";
let phase = "startup";
let elapsed = 0;
const stats = new Map<string, { ms: number[]; errors: number }>();
const errors: string[] = [];
const checks = { snapshots: 0, liveSessions: 0, recoveredSessions: 0, retries: 0, conflicts: 0 };

async function stop() {
  if (!server) return;
  const child = server;
  child.kill("SIGKILL");
  await child.exited;
  server = undefined;
  ok(child.signalCode === "SIGKILL", `unexpected server exit: ${child.exitCode}`);
}

async function start() {
  url = "http://127.0.0.1:18080/v1";
  server = Bun.spawn(["microlytics", "serve", dir, String(project), "1", "18080"], {
    env: {
      PATH: Bun.env.PATH, MICROLYTICS_TOKEN: reader, MICROLYTICS_WRITE_TOKEN: writer,
      MICROLYTICS_RECORDINGS: "1", MICROLYTICS_COMPACT_MS: "100",
      ...(backups && { ...lab, MICROLYTICS_CHECKPOINT_MS: "1000" }),
    },
    stdout: "ignore", stderr: "inherit",
  });
  const deadline = now() + 15000;
  while (now() < deadline && server.exitCode === null && !server.signalCode) {
    const res = await fetch(`${url}/scope`, {
      headers: { Authorization: `Bearer ${reader}` }, redirect: "error", signal: AbortSignal.timeout(1000),
    }).catch(() => null);
    if (res) {
      deepStrictEqual(await res.json(), { project, environment: 1 });
      return;
    }
    await Bun.sleep(50);
  }
  throw Error(`server not ready at ${url}`);
}

async function request(path: string, body?: object | string, key?: string, conflict = false) {
  const method = body === undefined ? "GET" : typeof body === "string" ? "PUT" : "POST";
  const write = method === "PUT" || ["/events", "/logs", "/logs/batch"].includes(path);
  ok(!write || phase === "load" || phase === "retry");
  const route = `${method} ${path.replace(/\/recordings\/\d+\/\d+/, "/recordings/:session/:index")}`;
  const sample = stats.get(route) ?? { ms: [], errors: 0 };
  if (phase === "load") stats.set(route, sample);
  const begin = now();
  try {
    const res = await fetch(url + path, {
      method, signal: AbortSignal.timeout(5000), redirect: "error",
      headers: {
        Authorization: `Bearer ${write ? writer : reader}`,
        "Content-Type": method === "PUT" ? "application/octet-stream" : "application/json",
        ...(key && { "Idempotency-Key": key }),
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await res.text();
    ok(res.status === (conflict ? 409 : 200), `${res.status}: ${text.slice(0, 200)}`);
    if (conflict) checks.conflicts++;
    return method === "GET" && path !== "/status" ? text : JSON.parse(text);
  } catch (err) {
    if (phase === "load") sample.errors++;
    throw Error(`${method} ${path}: ${err}`);
  } finally {
    if (phase === "load") sample.ms.push(now() - begin);
  }
}

const generations = new Set<string>();
let nextStatus = 0;

async function sampleBackup() {
  const { remote } = await request("/status");
  ok(remote.enabled, "periodic backup disabled");
  backup.lastError = remote.last_error;
  backup.sequence = remote.sequence;
  backup.logSequence = remote.log_sequence;
  backup.recordingRevision = remote.recording_revision;
  backup.backedUp = remote.backed_up === true;
  if (remote.generation && remote.last_success_ms > 0) {
    generations.add(remote.generation);
    backup.observedPublications = generations.size;
    if (phase === "load") {
      backup.publicationsDuringLoad = generations.size;
      backup.highestSequenceDuringLoad = Math.max(backup.highestSequenceDuringLoad, remote.sequence);
    }
  }
}

async function catchUp() {
  phase = "catch-up";
  ok(backup.highestSequenceDuringLoad > 0, `no publication during traffic: ${backup.lastError}`);
  const begin = now();
  try {
    while (now() - begin < 30000) {
      await sampleBackup();
      if (backup.backedUp && now() - begin < 30000) {
        ok(backup.sequence === accepted && backup.logSequence === logs &&
          backup.recordingRevision === acknowledged.length * 2, "backup coverage mismatch");
        return;
      }
      await Bun.sleep(200);
    }
    throw Error(`backup catch-up timeout: ${backup.lastError}`);
  } finally {
    backup.catchUpMs = Math.round(now() - begin);
  }
}

const start_ms = 1767225600000;
const range = { start_ms, end_ms: start_ms + 86400000 };
function journey(session: number, actor: number) {
  let state = (seed ^ Math.imul(session, 0x9e3779b1)) >>> 0;
  const random = () => state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  const t = start_ms + random() % 86390000;
  const sku = `KIT-${random() % 1000}`;
  const events = ["view", "cart", "checkout", random() % 3 ? "paid" : "failed"].map((name, i) => ({
    id: session * 4 + i, actor, session, occurred_ms: t + i, name, properties: { sku, step: i },
  }));
  const resource = { attributes: [{ key: "service.name", value: { stringValue: "catalog" } }] };
  const record = {
    timeUnixNano: `${t}000000`, severityNumber: 9, body: { stringValue: `GET ${sku}/${session}` },
    attributes: [{ key: "session.id", value: { stringValue: String(session) } }],
  };
  const otlp = { resourceLogs: [{ resource, scopeLogs: [{ logRecords: [record] }] }] };
  const native = {
    occurred_ms: t + 3, session, severity: 9, service: "checkout",
    body: `POST ${session}/${events[3].name}`, attributes: { sku },
  };
  const chunks = [0, 1].map(index => JSON.stringify({
    session, index, timestamp: t + index, type: index ? "incremental" : "snapshot",
    data: Array.from({ length: 64 }, () => [random() % 1280, random() % 720]),
  }));
  return { session, events, otlp, native, record, resource, chunks, received: 0, mix: random() };
}

type Journey = ReturnType<typeof journey>;
const acknowledged: Journey[] = [];
let submitted = 0;
let accepted = 0;
let logs = 0;

async function upload(j: Journey, retry: boolean) {
  const { session, events, otlp, native, chunks } = j;
  if (!retry) submitted++;
  const receipt = await request("/events", { events });
  ok(receipt.accepted === (retry ? 0 : 4) && receipt.duplicates === (retry ? 4 : 0));
  if (!retry) {
    ok(receipt.received_ms > 0);
    j.received = receipt.received_ms;
    accepted++;
  }
  const catalog = async () => {
    deepStrictEqual(await request("/logs", otlp, `catalog-${session}`), {});
    if (!retry) logs++;
  };
  const checkout = async () => {
    const r = await request("/logs/batch", { logs: [native] }, `checkout-${session}`);
    ok(r.accepted === Number(!retry) && r.duplicates === Number(retry));
    if (!retry) logs++;
  };
  for (const send of j.mix & 1 ? [catalog, checkout] : [checkout, catalog]) await send();
  for (const [i, chunk] of chunks.entries()) {
    deepStrictEqual(await request(`/recordings/${session}/${i}`, chunk), {});
  }
  if (retry) checks.retries += 5;
  else acknowledged.push(j);
}

async function conflict(j: Journey) {
  const { session, native, events } = j;
  switch (session % 3) {
    case 0:
      await request("/events", { events: [{ ...events[0], name: "changed" }] }, undefined, true);
      break;
    case 1:
      await request("/logs/batch", { logs: [{ ...native, body: "changed" }] }, `checkout-${session}`, true);
      break;
    case 2:
      await request(`/recordings/${session}/0`, "changed", undefined, true);
  }
}

async function snapshot() {
  // Each event commit adds one session and four rows. Log commits add one row.
  const floor = accepted;
  const q = await request("/query", { ...range, distinct: true });
  ok(q.sequence >= floor && q.sequence <= submitted && q.events === 4 * q.sequence &&
    q.sessions === q.sequence && q.users > 0 && q.users <= Math.min(clients, q.sessions) &&
    (phase === "load" || q.users === clients),
    `torn event snapshot ${JSON.stringify(q)}`);
  const minLogs = logs;
  const l = await request("/logs/query", { ...range, limit: 1 });
  ok(l.sequence >= minLogs && l.sequence <= submitted * 2 && l.matched === l.sequence,
    `torn log snapshot ${JSON.stringify(l)}`);
  checks.snapshots++;
}

async function verify(j: Journey) {
  const { session, events, native, chunks, record, resource } = j;
  const page = await request("/timeline", { session });
  deepStrictEqual(page.session, {
    session, actor: events[0].actor, first_ms: events[0].occurred_ms, last_ms: native.occurred_ms,
    events: 4, chunks: chunks.length, recording_bytes: chunks.join("").length, erased: false,
  });
  ok(page.more === false && page.events.length === 4);
  for (const [i, item] of page.events.entries()) {
    deepStrictEqual(item.event, events[i]);
    deepStrictEqual(item.microlytics.received_ms, j.received);
  }
  const result = await request("/logs/query", { ...range, session, limit: 3 });
  ok(result.matched === 2 && result.logs.length === 2 && !result.samples_truncated);
  const defaults = {
    trace_id: "", span_id: "", severity_text: "", time_unix_nano: "", resource: null, instrumentation: null,
  };
  deepStrictEqual(result.logs.find(row => row.service === "checkout"), { ...defaults, ...native });
  deepStrictEqual(result.logs.find(row => row.service === "catalog"), {
    ...defaults, service: "catalog", session, resource, occurred_ms: events[0].occurred_ms,
    time_unix_nano: record.timeUnixNano, severity: 9, body: record.body.stringValue,
    attributes: { "session.id": String(session) },
  });
  for (const [i, chunk] of chunks.entries()) {
    deepStrictEqual(await request(`/recordings/${session}/${i}`), chunk);
  }
}

async function parallel(work: (index: number) => Promise<void>) {
  const results = await Promise.allSettled(Array.from({ length: clients }, (_, i) => work(i)));
  for (const r of results) if (r.status === "rejected") throw r.reason;
}

function finish(error?: unknown) {
  if (error) errors.push(String(error).slice(0, 1000));
  server?.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
  const routes = Object.fromEntries(Array.from(stats, ([route, { ms, errors }]) => {
    ms.sort((a, b) => a - b);
    const percentile = (p: number) => Number(ms[Math.ceil(ms.length * p) - 1].toFixed(3));
    return [route, {
      requests: ms.length, errors, requestsPerSecond: Number((ms.length * 1000 / elapsed).toFixed(2)),
      latencyMs: { p50: percentile(.5), p95: percentile(.95), p99: percentile(.99) },
    }];
  }));
  console.log(JSON.stringify({
    seed, seconds, clients, elapsedMs: Math.round(elapsed), phase, routes, errors,
    ...(backups && { backup }),
    correctness: { passed: !errors.length, events: accepted * 4, logs, chunks: acknowledged.length * 2, ...checks },
  }));
  process.exit(errors.length ? 1 : 0);
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => finish(signal));
setTimeout(() => finish("overall timeout"), (seconds * 4 + 60) * 1000);

try {
  if (backups) {
    for (const [key, value] of Object.entries(lab)) {
      ok(Bun.env[key] === value, `expected disposable RustFS lab setting for ${key}`);
    }
    ok(Bun.env.AWS_SESSION_TOKEN === undefined && Bun.env.MICROLYTICS_S3_HOST === undefined,
      "RustFS lab does not accept session tokens or endpoint overrides");
  }
  await start();
  phase = "load";
  const begin = now();
  try {
    await parallel(async i => {
      const actor = 1000000000 + i;
      for (let n = 0; n === 0 || now() < begin + seconds * 1000; n++) {
        // Sample between journeys so the observation precedes more writes.
        if (backups && n > 0 && now() >= nextStatus) {
          nextStatus = Infinity;
          await sampleBackup();
          nextStatus = now() + 200;
        }
        const j = journey(1 + i + n * clients, actor);
        await upload(j, false);
        if (n === 0 || j.mix % 5 === 0) await upload(j, true);
        if (n === 0 || j.mix % 7 === 0) await conflict(j);
        await snapshot();
        await verify(j);
        checks.liveSessions++;
      }
    });
  } finally {
    elapsed = now() - begin;
  }
  if (backups) await catchUp();
  await stop();
  phase = "recovery";
  await start();
  ok(accepted === submitted && acknowledged.length === accepted && logs === 2 * accepted);
  await snapshot();
  await parallel(async i => {
    for (let k = i; k < acknowledged.length; k += clients) {
      await verify(acknowledged[k]);
      checks.recoveredSessions++;
    }
  });
  ok(checks.recoveredSessions === accepted);
  phase = "retry";
  for (const j of acknowledged.slice(0, 3)) {
    await upload(j, true);
    await conflict(j);
    await verify(j);
  }
  await snapshot();
  await stop();
  phase = "complete";
  finish();
} catch (err) {
  finish(err);
}
