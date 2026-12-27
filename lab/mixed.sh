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
    deadline=$(($(date +%s) + 15))
    while :; do
        if ! kill -0 "$server" 2>/dev/null; then
            status=0
            wait "$server" || status=$?
            echo "microlytics (PID $server) exited before readiness on 127.0.0.1:$port (status $status)" >&2
            server=
            exit 1
        fi
        remaining=$((deadline - $(date +%s)))
        if [ "$remaining" -le 0 ]; then
            echo "microlytics (PID $server) did not become ready on 127.0.0.1:$port within 15 seconds" >&2
            exit 1
        fi
        if PORT=$port timeout "$remaining" bun -e '
            const url = `http://127.0.0.1:${process.env.PORT}/v1/scope`;
            const headers = { Authorization: `Bearer ${process.env.MICROLYTICS_TOKEN}` };
            const response = await fetch(url, { headers, signal: AbortSignal.timeout(1000) }).catch(() => null);
            process.exit(response?.ok ? 0 : 1);
        '; then
            return
        fi
        sleep 0.1
    done
}

start
sender "$port" "$seed" "$sessions"
kill -9 "$server"
wait "$server" 2>/dev/null || :
server=
port=8081
start
sender "$port" "$seed" "$sessions" verify
sender "$port" "$seed" "$sessions"
