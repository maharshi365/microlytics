param([string]$Image = 'microlytics-railway:test')

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$prefix = "railway-$([guid]::NewGuid().ToString('N'))"
$network = "$prefix-net"
$volume = "$prefix-data"
$client = "$prefix-client"
$servers = [System.Collections.Generic.List[string]]::new()
$timestamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()

function Invoke-Docker {
    & docker @args
    if ($LASTEXITCODE -ne 0) { throw "docker $($args[0]) failed ($LASTEXITCODE)" }
}

function Start-Server([string]$Name, [int]$Project = 17, [switch]$NoVolume) {
    $servers.Add("$prefix-$Name")
    $mount = @()
    if (!$NoVolume) { $mount = @('--mount', "type=volume,src=$volume,dst=/data") }
    Invoke-Docker run --detach --pull never --name "$prefix-$Name" --network $network `
        -e PORT=19437 -e "MICROLYTICS_PROJECT=$Project" -e MICROLYTICS_ENVIRONMENT=9 `
        -e MICROLYTICS_TOKEN -e RAILWAY_VOLUME_MOUNT_PATH=/data @mount $Image | Out-Null
}

function Wait-Exit([string]$Name) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $state = Invoke-Docker inspect --format '{{json .State}}' "$prefix-$Name" | ConvertFrom-Json
        if ($state.Status -eq 'exited') {
            if ($state.Error -or $state.OOMKilled) { throw "$Name failed: $($state.Error) OOM=$($state.OOMKilled)" }
            return $state.ExitCode
        }
        Start-Sleep -Milliseconds 200
    } while ($timer.Elapsed.TotalSeconds -lt 20)
    throw "$Name did not exit within 20 seconds"
}

function Assert-Refused([string]$Name) {
    $code = Wait-Exit $Name
    if ($code -lt 1 -or $code -ge 125) { throw "$Name expected startup refusal, got exit $code" }
}

function Test-Server([string]$Name) {
    $probe = @'
import assert from "node:assert/strict";
const { HOST, PHASE, STAMP, MICROLYTICS_TOKEN } = process.env;
async function request(path, body, key, auth = true, expected = 200) {
    const headers = { "Content-Type": "application/json" };
    if (auth) headers.Authorization = `Bearer ${MICROLYTICS_TOKEN}`;
    if (key) headers["Idempotency-Key"] = key;
    const response = await fetch(`http://${HOST}:19437${path}`, {
        method: body ? "POST" : "GET", headers, body: JSON.stringify(body),
        redirect: "error", signal: AbortSignal.timeout(2000),
    });
    const text = await response.text();
    assert.equal(response.status, expected, `${path}: HTTP ${response.status}`);
    if (auth) return JSON.parse(text);
}

const deadline = performance.now() + 20000;
while (true) {
    try {
        await request("/healthz", undefined, undefined, false);
        break;
    } catch {
        if (performance.now() >= deadline) throw Error(`${PHASE}: health check timed out`);
        await Bun.sleep(150);
    }
}
await request("/v1/status", undefined, undefined, false, 401);
assert.deepEqual(await request("/v1/scope"), { project: 17, environment: 9 });

async function ingest(id, retry = false) {
    const common = { session: id, occurred_ms: Number(STAMP) + id };
    const event = { ...common, id, actor: 3, name: "checkout" };
    const log = { ...common, service: `checkout-${id}` };
    for (const [path, body, key] of [
        ["/v1/events", { events: [event] }],
        ["/v1/logs/batch", { logs: [log] }, `railway-${id}`],
    ]) {
        const receipt = await request(path, body, key);
        assert.equal(receipt.accepted, retry ? 0 : 1, `${path} accepted`);
        assert.equal(receipt.duplicates, retry ? 1 : 0, `${path} duplicates`);
        assert.equal(receipt.sequence, id, `${path} sequence`);
    }
}

async function verify(id) {
    const filter = { session: id, start_ms: Number(STAMP) - 1, end_ms: Number(STAMP) + 10 };
    assert.equal((await request("/v1/query", filter)).events, 1);
    const result = await request("/v1/logs/query", { ...filter, limit: 10 });
    assert.equal(result.matched, 1);
    assert.equal(result.logs.length, 1);
    assert.equal(result.logs[0].service, `checkout-${id}`);
}

if (PHASE === "seed") await ingest(1);
await verify(1);
if (PHASE === "reopen") await ingest(2);
if (PHASE === "recover") {
    await verify(2);
    await ingest(2, true);
    await verify(2);
}
'@
    $probe | docker run --rm -i --name $client --network $network -e MICROLYTICS_TOKEN `
        -e "HOST=$prefix-$Name" -e "PHASE=$Name" -e "STAMP=$timestamp" oven/bun:1.5.0-slim bun run -
    if ($LASTEXITCODE -ne 0) { throw "$Name HTTP checks failed" }
}

$previousToken = $env:MICROLYTICS_TOKEN
try {
    $env:MICROLYTICS_TOKEN = [guid]::NewGuid().ToString('N')
    Invoke-Docker network create --internal $network | Out-Null
    Invoke-Docker volume create $volume | Out-Null

    Start-Server missing -NoVolume
    Assert-Refused missing
    Start-Server seed
    Test-Server seed
    Start-Server concurrent
    Assert-Refused concurrent
    Invoke-Docker kill --signal SIGTERM "$prefix-seed" | Out-Null
    if ((Wait-Exit seed) -ne 0) { throw 'SIGTERM did not exit cleanly' }

    Start-Server changed -Project 18
    Assert-Refused changed
    Start-Server reopen
    Test-Server reopen
    Invoke-Docker kill --signal SIGKILL "$prefix-reopen" | Out-Null
    if ((Wait-Exit reopen) -ne 137) { throw 'Expected SIGKILL exit 137' }

    Start-Server recover
    Test-Server recover
    Write-Host 'Railway integration checks passed'
} finally {
    $env:MICROLYTICS_TOKEN = $previousToken
    docker rm -fv $client 2>$null | Out-Null
    foreach ($server in $servers) { docker rm -fv $server | Out-Null }
    docker volume rm $volume | Out-Null
    docker network rm $network | Out-Null
}
