#!/bin/sh
set -eu

port=8080
seed=${1:-42}
sessions=${2:-100}
export MICROLYTICS_TOKEN=mixed-lab-read-disposable-only
export MICROLYTICS_WRITE_TOKEN=mixed-lab-write-disposable-only
export MICROLYTICS_RECORDINGS=1
export MICROLYTICS_COMPACT_MS=100

server=
cleanup() {
    if [ -n "$server" ]; then
        kill -9 "$server" 2>/dev/null || :
        wait "$server" 2>/dev/null || :
    fi
    rm -rf "$data"
}
data=$(mktemp -d)
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

start() {
    microlytics serve "$data" 1 1 "$port" &
    server=$!
    PORT=$port timeout 15s bun -e '
        const url = `http://127.0.0.1:${process.env.PORT}/v1/scope`;
        const headers = { Authorization: `Bearer ${process.env.MICROLYTICS_TOKEN}` };
        for (;;) {
            const response = await fetch(url, { headers, signal: AbortSignal.timeout(1000) }).catch(() => null);
            if (response?.ok) break;
            await Bun.sleep(100);
        }
    ' || {
        echo "microlytics did not become ready within 15 seconds" >&2
        exit 1
    }
}

start
sender "$port" "$seed" "$sessions"
kill -9 "$server"
wait "$server" 2>/dev/null || :
server=
start
sender "$port" "$seed" "$sessions" verify
sender "$port" "$seed" "$sessions"
