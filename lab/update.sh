#!/bin/sh
set -eu
umask 077

state() {
    printf '{"state":"%s","port":%s}\n' "$1" "${port:-null}"
}

fatal() {
    echo "update: $1" >&2
    state failed
    exit 1
}

[ "$#" = 4 ] || fatal "usage: sh update.sh DATA PROJECT ENV INITIAL_BINARY"
data=$1
project=$2
environment=$3
binary=$4
fifo=$data.update
release=$data.release
pending=
secret=${MICROLYTICS_UPDATE_TOKEN:-}
[ "${#secret}" -ge 24 ] && [ "$secret" != "${MICROLYTICS_TOKEN:-}" ] &&
    [ "$secret" != "${MICROLYTICS_WRITE_TOKEN:-}" ] || fatal "set a distinct MICROLYTICS_UPDATE_TOKEN (minimum 24 bytes)"

executable() {
    case "$1" in
        /*) [ -f "$1" ] && [ -x "$1" ] ;;
        *) return 1 ;;
    esac
}

server=
gateway=
watcher=
owned=
stop() {
    [ -n "$1" ] || return 0
    kill -TERM "$1" 2>/dev/null || :
    sleep 0.1
    kill -KILL "$1" 2>/dev/null || :
    wait "$1" 2>/dev/null || :
}

stop_watcher() {
    [ -n "$watcher" ] || return 0
    kill -KILL "$watcher" 2>/dev/null || :
    wait "$watcher" 2>/dev/null || :
    watcher=
}

cleanup() {
    trap '' HUP INT TERM USR1
    stop_watcher
    stop "$gateway"
    stop "$server"
    if [ -n "$pending" ]; then rm -f -- "$pending"; fi
    if [ -n "$owned" ]; then rm -f -- "$fifo"; fi
}
trap cleanup EXIT
trap 'exit 0' HUP INT TERM
trap 'fatal "gateway or backend exited while idle"' USR1

# Lock the directory itself so aliases of DATA cannot start another owner.
mkdir -p -- "$data" || fatal "cannot create data directory"
exec 9<"$data"
flock -n 9 || fatal "data directory already in use"
if [ -e "$release" ] || [ -L "$release" ]; then
    [ -f "$release" ] && [ ! -L "$release" ] &&
        IFS= read -r binary <"$release" || fatal "cannot read saved release"
fi
executable "$binary" || fatal "selected release is unavailable"
if [ -p "$fifo" ] && [ ! -L "$fifo" ]; then
    rm -- "$fifo" || fatal "cannot remove stale update FIFO"
fi
mkfifo -m 600 -- "$fifo" || fatal "cannot create update FIFO"
owned=1
# Linux keeps this descriptor open between independent writers.
exec 3<>"$fifo"

select_release() {
    pending=$(mktemp -- "$release.XXXXXXXX") || return 1
    if printf '%s\n' "$1" >"$pending" && mv -fT -- "$pending" "$release"; then
        pending=
        return 0
    fi
    rm -f -- "$pending"
    pending=
    return 1
}

start() {
    env -u MICROLYTICS_UPDATE_TOKEN "$1" serve "$data" "$project" "$environment" "$2" 3>&- 9>&- >&2 &
    server=$!
}

# One bounded probe per phase. Keep u64 positions exact across JSON parsing.
probe() {
    ACTION=$1 PORT=$2 PID_TO_CHECK=$3 PROJECT=$project ENVIRONMENT=$environment EXPECTED=${5:-} \
        timeout "$4" bun -e '
        const { ACTION, PORT, PID_TO_CHECK, PROJECT, ENVIRONMENT, EXPECTED,
                MICROLYTICS_TOKEN, MICROLYTICS_UPDATE_TOKEN } = process.env;
        const control = ACTION === "pause" || ACTION === "resume";
        async function request(path) {
            const response = await fetch(`http://127.0.0.1:${control ? 18080 : PORT}${path}`, {
                method: control ? "POST" : "GET",
                headers: { Authorization: `Bearer ${control ? MICROLYTICS_UPDATE_TOKEN : MICROLYTICS_TOKEN}` },
                redirect: "error", signal: AbortSignal.timeout(ACTION === "pause" ? 2500 : 700)
            });
            if (!response.ok) throw Error(`${path}: HTTP ${response.status}`);
            const body = await response.text();
            if (!control) return JSON.parse(body, (_, v, ctx) => typeof v === "number" ? BigInt(ctx.source) : v);
        }
        while (true) {
            try {
                process.kill(Number(PID_TO_CHECK), 0);
                if (control) {
                    await request(ACTION === "pause" ? "/_update/pause" : `/_update/resume/${PORT}`);
                } else {
                    const scope = await request("/v1/scope");
                    if (scope.project !== BigInt(PROJECT) || scope.environment !== BigInt(ENVIRONMENT))
                        throw Error("scope mismatch");
                    const { local } = await request("/v1/status");
                    const positions = [local.sequence, local.log_sequence, local.recording_revision];
                    if (positions.some(v => typeof v !== "bigint" || v < 0n))
                        throw Error("invalid positions");
                    const snapshot = positions.join(":");
                    if (EXPECTED && EXPECTED !== snapshot) throw Error("position mismatch");
                    console.log(snapshot);
                }
                break;
            } catch (e) {
                if (ACTION !== "start" || e.code !== "ECONNREFUSED") {
                    console.error(`update: ${ACTION} on ${PORT}: ${e.message}`);
                    process.exit(1);
                }
                await Bun.sleep(50);
            }
        }
    ' 3>&- 9>&-
}

verified() {
    probe start "$1" "$server" "$2" "${3:-}" >/dev/null && kill -0 "$server" 2>/dev/null
}

resume() {
    probe resume "$port" "$gateway" 1 || fatal "cannot resume gateway"
}

port=18081
start "$binary" "$port"
verified "$port" 10 || fatal "initial backend failed verification"
microlytics gateway 18080 18081 18082 3>&- 9>&- >&2 &
gateway=$!
probe start 18080 "$gateway" 5 >/dev/null || fatal "gateway startup failed"
state ready

while :; do
    # A blocked shell may leave an exited child as a zombie until read returns.
    # Stop and reap this watcher before any intentional backend shutdown.
    GATEWAY=$gateway SERVER=$server bun -e '
        const { readFileSync } = require("node:fs");
        const parent = process.ppid;
        function check() {
            if (process.ppid !== parent) process.exit(0);
            try {
                for (const pid of [process.env.GATEWAY, process.env.SERVER]) {
                    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
                    const [state, owner] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
                    if (state === "Z" || Number(owner) !== parent) throw Error();
                }
            } catch {
                process.kill(parent, "SIGUSR1");
                process.exit(1);
            }
        }
        check();
        setInterval(check, 500);
    ' 3>&- 9>&- >&2 &
    watcher=$!
    IFS= read -r candidate <&3 || fatal "cannot read update FIFO"
    stop_watcher
    kill -0 "$gateway" "$server" 2>/dev/null || fatal "gateway or backend exited"
    if ! executable "$candidate"; then
        echo "update: expected an absolute executable path" >&2
        state failed
        continue
    fi
    if ! probe pause "$port" "$gateway" 3 ||
       ! snapshot=$(probe snapshot "$port" "$server" 2); then
        echo "update: cannot drain or snapshot backend" >&2
        resume
        state failed
        continue
    fi

    next=18082
    if [ "$port" = 18082 ]; then next=18081; fi
    stop "$server"
    server=
    start "$candidate" "$next"
    if verified "$next" 4 "$snapshot" && select_release "$candidate"; then
        if ! probe resume "$next" "$gateway" 1; then
            # The gateway may already have dispatched writes to the candidate.
            fatal "cannot confirm gateway resume; retaining selected release"
        fi
        binary=$candidate
        port=$next
        state updated
    else
        echo "update: candidate failed verification or selection, restarting previous binary" >&2
        stop "$server"
        server=
        start "$binary" "$port"
        verified "$port" 4 "$snapshot" || fatal "rollback failed verification"
        resume
        state rolled_back
    fi
done
