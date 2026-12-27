param([string]$Image = 'microlytics-railway:test')

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$prefix = "edge-$([guid]::NewGuid().ToString('N'))"
$network = "$prefix-net"
$volume = "$prefix-data"
$stamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$containers = [System.Collections.Generic.List[string]]::new()

function Invoke-Docker {
    & docker @args
    if ($LASTEXITCODE -ne 0) { throw "docker $($args[0]) failed ($LASTEXITCODE)" }
}

function Start-Storage([string]$Deployment) {
    $containers.Add("$prefix-$Deployment")
    Invoke-Docker run --detach --pull never --name "$prefix-$Deployment" --network $network `
        --network-alias storage.railway.internal --mount "type=volume,src=$volume,dst=/data" `
        -e PORT=19437 -e MICROLYTICS_PROJECT=17 -e MICROLYTICS_ENVIRONMENT=9 `
        -e MICROLYTICS_TOKEN -e RAILWAY_VOLUME_MOUNT_PATH=/data `
        -e "RAILWAY_DEPLOYMENT_ID=$Deployment" $Image | Out-Null
}

function Get-StorageIP([string]$Deployment) {
    $ip = Invoke-Docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$prefix-$Deployment"
    if (!$ip) { throw "Missing storage IP for $Deployment" }
    return $ip
}

function Wait-Success([string]$Name, [int]$Seconds) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $state = Invoke-Docker inspect --format '{{json .State}}' "$prefix-$Name" | ConvertFrom-Json
        if ($state.Status -eq 'exited') {
            if ($state.ExitCode -ne 0) { throw "$Name exited with code $($state.ExitCode)" }
            return
        }
        Start-Sleep -Milliseconds 150
    } while ($timer.Elapsed.TotalSeconds -lt $Seconds)
    throw "$Name did not exit within $Seconds seconds"
}

$client = @'
import assert from "node:assert/strict";
const { PHASE, STAMP, MICROLYTICS_TOKEN: admin, MICROLYTICS_UPDATE_TOKEN: control } = process.env;
const stamp = Number(STAMP);
const filter = { start_ms: stamp - 1, end_ms: stamp + 10 };
const event = id => ({ id, session: id, actor: 3, occurred_ms: stamp, name: "checkout" });

async function request(path, body, token = admin, key, expected = 200) {
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    if (key) headers["Idempotency-Key"] = key;
    const response = await fetch(`http://edge:18080${path}`, {
        method: body === undefined ? "GET" : "POST", headers, body: JSON.stringify(body),
        redirect: "error", keepalive: false,
        signal: AbortSignal.timeout(PHASE === "traffic" ? 30000 : 3000),
    });
    const text = await response.text();
    assert.equal(response.status, expected, `${PHASE} ${path}: HTTP ${response.status}`);
    if (expected === 200 && text) return JSON.parse(text);
}

const update = action => request(`/_update/${action}`, action === "status" ? undefined : {}, control);
async function until(label, check) {
    const deadline = performance.now() + 12000;
    do {
        if (await check()) return;
        await Bun.sleep(100);
    } while (performance.now() < deadline);
    throw Error(`Timed out: ${label}`);
}

function storage(status, deployment, events, logs) {
    assert.equal(status.deployment_id, deployment);
    assert.equal(status.local.sequence, events);
    assert.equal(status.local.log_sequence, logs);
    assert.equal(status.local.recording_revision, 0);
}

async function paused() {
    const state = await update("status");
    assert.equal(state.paused, true);
    assert.equal(state.inflight, 0);
    return state.waiting;
}

function accepted(receipt) {
    assert.equal(receipt.accepted, 1);
    assert.equal(receipt.duplicates, 0);
}

if (PHASE === "seed") {
    await until("initial storage", async () => {
        const status = await request("/v1/status").catch(() => null);
        if (!status) return false;
        storage(status, "old", 0, 0);
        return true;
    });
    accepted(await request("/v1/events", { events: [event(1)] }));
    await request("/_update/pause", {}, admin, undefined, 401);
    await update("pause");
    await request("/_update/status", undefined, admin, undefined, 401);
    await request("/_update/probe", {}, admin, undefined, 401);
    await request("/_update/resume", {}, admin, undefined, 401);
    assert.equal(await paused(), 0);
    storage(await update("probe"), "old", 1, 0);
} else if (PHASE === "traffic") {
    // One attempt per request. Query only the seed session so dispatch order is immaterial.
    const [events, logs, query] = await Promise.all([
        request("/v1/events", { events: [event(2)] }),
        request("/v1/logs/batch", { logs: [{ session: 2, occurred_ms: stamp, service: "checkout" }] },
            admin, "edge-gap-log"),
        request("/v1/query", { ...filter, session: 1 }),
    ]);
    accepted(events);
    accepted(logs);
    assert.equal(query.events, 1);
} else if (PHASE === "gap") {
    await until("three queued requests", async () => await paused() === 3);
    await Bun.sleep(1100);
    assert.equal(await paused(), 3);
} else if (PHASE === "resume") {
    await until("replacement storage", async () => {
        const status = await update("probe").catch(() => null);
        if (!status) return false;
        storage(status, "new", 1, 0);
        return true;
    });
    assert.equal(await paused(), 3);
    await update("resume");
} else if (PHASE === "verify") {
    const state = await update("status");
    assert.equal(state.paused, false);
    assert.equal(state.inflight, 0);
    assert.equal(state.waiting, 0);
    storage(await request("/v1/status"), "new", 2, 1);
    for (const session of [1, 2]) {
        assert.equal((await request("/v1/query", { ...filter, session })).events, 1);
    }
    const result = await request("/v1/logs/query", { ...filter, session: 2, limit: 10 });
    assert.equal(result.matched, 1);
    assert.equal(result.logs.length, 1);
    assert.equal(result.logs[0].service, "checkout");
} else throw Error("Unknown phase");
'@

function Invoke-Client([string]$Phase) {
    $name = "$prefix-client-$Phase"
    $containers.Add($name)
    $options = @('--name', $name, '--network', $network, '-e', 'MICROLYTICS_TOKEN',
        '-e', "STAMP=$stamp", '-e', "PHASE=$Phase")
    if ($Phase -eq 'traffic') {
        Invoke-Docker run --detach @options oven/bun:1.5.0-slim bun -e $client | Out-Null
    } else {
        $client | docker run -i @options -e MICROLYTICS_UPDATE_TOKEN oven/bun:1.5.0-slim bun run -
        if ($LASTEXITCODE -ne 0) { throw "$Phase checks failed" }
    }
}

$previousAdmin = $env:MICROLYTICS_TOKEN
$previousControl = $env:MICROLYTICS_UPDATE_TOKEN
try {
    $env:MICROLYTICS_TOKEN = [guid]::NewGuid().ToString('N')
    $env:MICROLYTICS_UPDATE_TOKEN = [guid]::NewGuid().ToString('N')
    Invoke-Docker network create --internal $network | Out-Null
    Invoke-Docker volume create $volume | Out-Null
    Start-Storage old
    $containers.Add("$prefix-edge")
    Invoke-Docker run --detach --pull never --name "$prefix-edge" --network $network `
        --network-alias edge -e MICROLYTICS_TOKEN -e MICROLYTICS_UPDATE_TOKEN `
        -e PORT=18080 -e MICROLYTICS_BACKEND_HOST=storage.railway.internal `
        -e MICROLYTICS_BACKEND_PORT=19437 $Image /usr/local/bin/edge.sh | Out-Null
    Invoke-Client seed
    $oldIP = Get-StorageIP old
    Invoke-Docker kill --signal SIGTERM "$prefix-old" | Out-Null
    Wait-Success old 20
    $containers.Add("$prefix-idle")
    Invoke-Docker run --detach --name "$prefix-idle" --network $network `
        oven/bun:1.5.0-slim sleep infinity | Out-Null
    Invoke-Client traffic
    Invoke-Client gap
    Start-Storage new
    if ((Get-StorageIP new) -eq $oldIP) { throw "Replacement reused storage IP $oldIP" }
    Invoke-Client resume
    Wait-Success client-traffic 30
    Invoke-Client verify
    Write-Host 'Edge replacement checks passed'
} catch {
    foreach ($name in $containers) {
        docker logs --tail 60 $name 2>&1 | ForEach-Object {
            if ($_ -is [System.Management.Automation.ErrorRecord]) {
                $line = $_.ToString().Replace($env:MICROLYTICS_TOKEN, '[redacted]').Replace($env:MICROLYTICS_UPDATE_TOKEN, '[redacted]')
                [Console]::Error.WriteLine("[$name] $line")
            }
        }
    }
    throw
} finally {
    $env:MICROLYTICS_TOKEN = $previousAdmin
    $env:MICROLYTICS_UPDATE_TOKEN = $previousControl
    foreach ($name in $containers) { docker rm -fv $name | Out-Null }
    docker volume rm $volume | Out-Null
    docker network rm $network | Out-Null
}
