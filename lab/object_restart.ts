import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const root = dirname(import.meta.dir);

function prepare(context: string, command: string) {
    // Send only compiler inputs. Keep Compose configuration outside the build context.
    mkdirSync(context);
    function copy(path: string) {
        const target = join(context, path);
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(join(root, path), target);
    }
    for (const file of ["workspace.blood", "package.blood", "package.lock"]) copy(file);
    for (const dir of ["core", "custom", "storage", "logs", "otlp", "remote", "product", "server", "lab"]) {
        for (const file of new Bun.Glob("**/*.blood").scanSync({ cwd: join(root, dir), onlyFiles: true })) {
            copy(join(dir, file));
        }
    }
    const source = readFileSync(join(import.meta.dir, "Dockerfile"), "utf8");
    const end = source.indexOf("\nFROM ");
    assert(end > 0 && /^FROM .* AS compiler\r?$/m.test(source.slice(0, end)), "Missing lab compiler stage");
    writeFileSync(join(context, "Dockerfile"), source.slice(0, end) +
        `\nRUN blood --frozen build microlytics.lab.${command.replace("-", "_")}.main -o /usr/local/bin/${command}\n`);
}

function configure(file: string, image: string, command: string) {
    // bucket_config accepts only the fixed disposable RustFS settings from compose.yaml.
    const client = { AWS_ACCESS_KEY_ID: "lab-local", AWS_SECRET_ACCESS_KEY: "lab-disposable-only",
        AWS_REGION: "us-east-1", AWS_EC2_METADATA_DISABLED: "true", TZ: "UTC" };
    const limits = { cpus: 2, pull_policy: "never" };
    writeFileSync(file, JSON.stringify({ services: {
        store: { ...limits, environment: { TZ: "UTC" } },
        init: { ...limits, environment: { TZ: "UTC", AWS_EC2_METADATA_DISABLED: "true" } },
        compute: {
            ...limits, image, entrypoint: [`/usr/local/bin/${command}`],
            environment: { ...client, MICROLYTICS_RUSTFS_LAB: "1", MICROLYTICS_BUCKET: "microlytics-lab" },
        },
    }, networks: { default: { internal: true } } }), { mode: 0o600 });
}

export function validate(mode: "publish" | "read", output: string) {
    const phases = mode === "publish" ? ["publish"] : ["cold", "warm", "warm", "warm"];
    const samples = output.trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.deepEqual(samples.map(sample => sample.phase), phases, `Unexpected ${mode} results`);
    for (const sample of samples) {
        // The fixture contains the integers 1 through 10,000, once each.
        assert.equal(sample.rows, 10000);
        assert.equal(sample.sum, 50005000);
        assert.match(sample.version, /^[a-f0-9]{64}$/);
        if (mode === "publish") continue;
        const cold = sample.phase === "cold";
        for (const field of ["open_ns", "elapsed_ns", "data_gets", "data_bytes", "cache_hits"]) {
            const value = sample[field];
            assert(Number.isSafeInteger(value) && value >= 0, `Invalid ${sample.phase} ${field}`);
        }
        assert(sample.elapsed_ns > 0);
        assert.equal(sample.open_ns > 0, cold, "Unexpected metadata open time");
        assert.equal(sample.data_gets > 0, cold, "Unexpected data GET count");
        assert.equal(sample.data_bytes > 0, cold, "Unexpected data transfer");
        assert.equal(sample.cache_hits > 0, !cold, "Unexpected data cache hits");
    }
    return samples;
}

export async function withRustFS(command: "object-restart" | "object-cache",
    benchmark: (compute: (name: string, mode: "publish" | "read") => Promise<string>) => Promise<void>) {
    const project = `${command}-${randomUUID()}`;
    const image = `${project}:compiler`;
    const dir = mkdtempSync(join(tmpdir(), `${project}-`));
    const context = join(dir, "build");
    const override = join(dir, "override.json");
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(AWS_|COMPOSE_|MICROLYTICS_)/i.test(key)));
    const compose = ["compose", "--project-name", project, "--env-file", join(dir, "empty.env"),
        "-f", join(import.meta.dir, "compose.yaml"), "-f", override];
    let interrupted = false;
    let active: Bun.Subprocess | undefined;
    function interrupt() {
        interrupted = true;
        active?.kill();
    }
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    async function docker(args: string[], cleanup = false) {
        if (!cleanup) assert(!interrupted, "Interrupted");
        const child = Bun.spawn(["docker", ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
        if (!cleanup) active = child;
        const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
        active = undefined;
        assert.equal(code, 0, `docker ${args.join(" ")} failed`);
        return output;
    }
    let built = false;
    let pending = "";
    try {
        prepare(context, command);
        configure(override, image, command);
        writeFileSync(join(dir, "empty.env"), "");
        await docker(["build", "--pull=false", "--target", "compiler", "-t", image, context]);
        built = true;
        await docker([...compose, "up", "--no-build", "--wait", "store"]);
        async function run(name: string, ...command: string[]) {
            pending = `${project}-${name}`;
            const output = await docker([...compose, "run", "--rm", "--no-deps", "-T",
                "--name", pending, ...command]);
            pending = "";
            return output;
        }
        await run("init", "init");
        await benchmark((name, mode) => run(name, "compute", mode));
    } finally {
        const cleanup = async (args: string[]) => {
            try { await docker(args, true); }
            catch (error) { console.error(error); process.exitCode = 1; }
        };
        if (pending) await cleanup(["rm", "-f", pending]);
        if (built) {
            await cleanup([...compose, "down", "--volumes"]);
            await cleanup(["image", "rm", image]);
        }
        rmSync(dir, { recursive: true, force: true });
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", interrupt);
        if (interrupted) process.exitCode = 1;
    }
}

if (import.meta.main) await withRustFS("object-restart", async compute => {
    let published: string | undefined;
    for (const [name, mode] of [["writer", "publish"], ["reader-1", "read"], ["reader-2", "read"]] as const) {
        const samples = validate(mode, await compute(name, mode));
        if (mode === "publish") published = samples[0].version;
        for (const sample of samples) assert.equal(sample.version, published, `${name}: unexpected table version`);
        console.log(JSON.stringify({ name, samples }));
    }
});
