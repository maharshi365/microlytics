#!/bin/bash
set -euo pipefail
export LC_ALL=C
umask 077

die() {
    echo "microlytics edge: $1" >&2
    exit 1
}

port() {
    [[ $1 =~ ^[1-9][0-9]{0,4}$ && $1 -le 65535 ]]
}

token() {
    [[ ${#1} -ge 24 && $1 != *[![:graph:]]* ]]
}

backend_host() {
    local label='[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?'
    local pattern="^(${label}[.])+railway[.]internal$"
    [[ ${#1} -le 253 && $1 =~ $pattern ]]
}

port "${PORT-}" || die "invalid PORT"
port "${MICROLYTICS_BACKEND_PORT-}" || die "invalid MICROLYTICS_BACKEND_PORT"
backend_host "${MICROLYTICS_BACKEND_HOST-}" || die "invalid MICROLYTICS_BACKEND_HOST"
token "${MICROLYTICS_TOKEN-}" || die "MICROLYTICS_TOKEN requires at least 24 visible ASCII characters"
token "${MICROLYTICS_UPDATE_TOKEN-}" && [[ $MICROLYTICS_UPDATE_TOKEN != "$MICROLYTICS_TOKEN" ]] ||
    die "invalid or duplicate MICROLYTICS_UPDATE_TOKEN"

exec setpriv --reuid=10001 --regid=10001 --clear-groups --no-new-privs \
    --bounding-set=-all --inh-caps=-all --ambient-caps=-all \
    /usr/local/bin/microlytics edge "$PORT" "$MICROLYTICS_BACKEND_HOST" "$MICROLYTICS_BACKEND_PORT"
