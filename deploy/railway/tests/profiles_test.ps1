param([string]$Image = 'microlytics-railway:test')

$ErrorActionPreference = 'Stop'
$prefix = "profiles-$([guid]::NewGuid().ToString('N'))"
$network = "$prefix-net"
$volume = "$prefix-data"
$containers = [System.Collections.Generic.List[string]]::new()
$tokens = @{
    MICROLYTICS_TOKEN = [guid]::NewGuid().ToString('N')
    MICROLYTICS_WRITE_TOKEN = [guid]::NewGuid().ToString('N')
    MICROLYTICS_UPDATE_TOKEN = [guid]::NewGuid().ToString('N')
}

function Invoke-Docker([string[]]$Arguments, [int]$Seconds = 15) {
    $start = [Diagnostics.ProcessStartInfo]::new('docker')
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    foreach ($arg in $Arguments) { $start.ArgumentList.Add($arg) }
    foreach ($key in $tokens.Keys) { $start.Environment[$key] = $tokens[$key] }
    $proc = [Diagnostics.Process]::Start($start)
    try {
        $stdout = $proc.StandardOutput.ReadToEndAsync()
        $stderr = $proc.StandardError.ReadToEndAsync()
        if (!$proc.WaitForExit($Seconds * 1000)) {
            $proc.Kill($true)
            throw "docker $($Arguments[0]) timed out after $Seconds seconds"
        }
        $text = $stdout.GetAwaiter().GetResult() + $stderr.GetAwaiter().GetResult()
        foreach ($secret in $tokens.Values) { $text = $text.Replace($secret, '[redacted]') }
        if ($proc.ExitCode -ne 0) { throw "docker $($Arguments[0]) failed: $text" }
        return $text.Trim()
    } finally {
        $proc.Dispose()
    }
}

$common = @('-e', 'PORT=19437', '-e', 'MICROLYTICS_TOKEN',
    '-e', 'MICROLYTICS_PROJECT=17', '-e', 'MICROLYTICS_ENVIRONMENT=9')
$bucket = @('-e', 'AWS_REGION=auto', '-e', 'MICROLYTICS_BUCKET=microlytics-profiles',
    '-e', 'AWS_ACCESS_KEY_ID=dummy-access', '-e', 'AWS_SECRET_ACCESS_KEY=dummy-secret')
$endpoint = @('-e', 'MICROLYTICS_S3_ENDPOINT=https://s3.example.invalid')
$mount = @('--mount', "type=volume,src=$volume,dst=/data")
$reader = @($Image, '/usr/local/bin/reader.sh')
$writer = @($Image, '/usr/local/bin/railway.sh', 'writer')
$writerEnv = $bucket + @('-e', 'RAILWAY_VOLUME_MOUNT_PATH=/data', '-e', "RAILWAY_DEPLOYMENT_ID=$prefix")

function Start-Profile([string]$Name, [string[]]$Options, [string[]]$Command, [string]$Refusal) {
    $container = "$prefix-$Name"
    $containers.Add($container)
    $run = @('run', '--detach', '--pull', 'never', '--name', $container,
        '--network', $network, '--network-alias', $Name)
    Invoke-Docker ($run + $common + $Options + $Command) | Out-Null
    if ($Refusal) {
        $code = Invoke-Docker @('wait', $container) 8
        $log = Invoke-Docker @('logs', '--tail', '10', $container)
        if ($code -ne '1' -or !$log.Contains($Refusal)) {
            throw "$Name expected '$Refusal', got exit ${code}: $log"
        }
    }
}

$probe = @'
import assert from "node:assert/strict";
const { MICROLYTICS_TOKEN, MICROLYTICS_WRITE_TOKEN, EXPECTED_DEPLOYMENT } = process.env;
const deadline = AbortSignal.timeout(15000);

async function get(host, path, token, expected = 200) {
    const response = await fetch(`http://${host}:19437${path}`, {
        redirect: "error",
        signal: AbortSignal.any([deadline, AbortSignal.timeout(2000)]),
        headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    const text = await response.text();
    assert.equal(response.status, expected, `${host} ${path}: HTTP ${response.status}`);
    if (expected === 200) return JSON.parse(text);
}

async function check(host) {
    while (true) {
        try {
            assert.equal((await get(host, "/healthz")).ok, true);
            break;
        } catch (error) {
            if (deadline.aborted || error.code !== "ECONNREFUSED") throw error;
            await Bun.sleep(100);
        }
    }
    assert.deepEqual(await get(host, "/v1/scope", MICROLYTICS_TOKEN), { project: 17, environment: 9 });
}

await Promise.all([check("reader"), check("writer")]);
await get("reader", "/v1/scope", MICROLYTICS_WRITE_TOKEN, 401);
const status = await get("writer", "/v1/status", MICROLYTICS_TOKEN);
assert.equal(status.role, "writer");
assert.equal(status.deployment_id, EXPECTED_DEPLOYMENT);
assert.equal(status.remote.enabled, true);
'@

try {
    Invoke-Docker @('network', 'create', '--internal', $network) | Out-Null
    Invoke-Docker @('volume', 'create', $volume) | Out-Null
    Start-Profile no-volume ($writerEnv + $endpoint) $writer 'a persistent volume must be mounted at /data'
    Start-Profile no-endpoint ($writerEnv + $mount) $writer 'set MICROLYTICS_S3_ENDPOINT or MICROLYTICS_S3_HOST'
    Start-Profile reader-write ($bucket + $endpoint + @('-e', 'MICROLYTICS_WRITE_TOKEN')) $reader `
        'unset MICROLYTICS_WRITE_TOKEN on the reader'
    Start-Profile edge @('-e', 'MICROLYTICS_UPDATE_TOKEN', '-e', 'MICROLYTICS_BACKEND_PORT=19437',
        '-e', 'MICROLYTICS_BACKEND_HOST=storage.cluster.internal') @($Image, '/usr/local/bin/edge.sh') `
        'invalid MICROLYTICS_BACKEND_HOST'

    Start-Profile reader ($bucket + $endpoint) $reader
    Start-Profile writer ($writerEnv + $endpoint + $mount) $writer
    $containers.Add("$prefix-client")
    Invoke-Docker @('run', '--pull', 'never', '--name', "$prefix-client", '--network', $network,
        '-e', 'MICROLYTICS_TOKEN', '-e', 'MICROLYTICS_WRITE_TOKEN', '-e', "EXPECTED_DEPLOYMENT=$prefix",
        'oven/bun:1.5.0-slim', 'bun', '-e', $probe) 25 | Out-Null
    Write-Host 'Railway profile checks passed'
} finally {
    foreach ($cleanup in @(
        (@('rm', '-fv') + $containers.ToArray()),
        @('volume', 'rm', $volume),
        @('network', 'rm', $network)
    )) {
        try { Invoke-Docker $cleanup | Out-Null } catch { Write-Warning $_ }
    }
}
