#!/bin/bash
set -euo pipefail
export LC_ALL=C
umask 077

die() {
    echo "microlytics: $1" >&2
    exit 1
}

# Compare equal-length decimal strings to avoid signed shell arithmetic overflow.
number() {
    local value=$1 max=$2
    [[ $value =~ ^(0|[1-9][0-9]*)$ ]] || return 1
    [[ ${#value} -lt ${#max} || ( ${#value} -eq ${#max} && $value < $max ) || $value == "$max" ]]
}

token() {
    [[ ${#1} -ge 24 && $1 != *[![:graph:]]* ]]
}

safe_label() {
    [[ $1 =~ ^[a-z0-9.-]+$ && $1 != . && $1 != .. ]]
}

validate_service() {
    number "${MICROLYTICS_PROJECT-}" 18446744073709551615 && [[ $MICROLYTICS_PROJECT != 0 ]] ||
        die "invalid MICROLYTICS_PROJECT"
    number "${MICROLYTICS_ENVIRONMENT-}" 18446744073709551614 || die "invalid MICROLYTICS_ENVIRONMENT"
    number "${PORT-}" 65535 && [[ $PORT != 0 ]] || die "invalid PORT"
    token "${MICROLYTICS_TOKEN-}" || die "MICROLYTICS_TOKEN requires at least 24 visible ASCII characters"
    [[ ${MICROLYTICS_RUSTFS_LAB:-0} == 0 ]] || die "RustFS lab mode is disabled"
}

validate_bucket() {
    safe_label "${MICROLYTICS_BUCKET-}" || die "invalid MICROLYTICS_BUCKET"
    safe_label "${AWS_REGION-us-east-1}" || die "invalid AWS_REGION"
    if [[ -v MICROLYTICS_S3_ENDPOINT ]]; then
        [[ ! -v MICROLYTICS_S3_HOST ]] || die "set only one S3 endpoint"
        [[ $MICROLYTICS_S3_ENDPOINT =~ ^https://[a-z0-9.-]+/?$ ]] || die "invalid MICROLYTICS_S3_ENDPOINT"
    elif [[ -v MICROLYTICS_S3_HOST ]]; then
        safe_label "$MICROLYTICS_S3_HOST" || die "invalid MICROLYTICS_S3_HOST"
    elif [[ $1 == dedicated ]]; then
        die "set MICROLYTICS_S3_ENDPOINT or MICROLYTICS_S3_HOST"
    fi
    if [[ $1 == dedicated || -v MICROLYTICS_S3_ENDPOINT ]]; then
        export MICROLYTICS_S3_STYLE=${MICROLYTICS_S3_STYLE-virtual}
    fi
    case ${MICROLYTICS_S3_STYLE-path} in
        virtual|path) ;;
        *) die "invalid MICROLYTICS_S3_STYLE" ;;
    esac
    [[ -n ${AWS_ACCESS_KEY_ID-} && -n ${AWS_SECRET_ACCESS_KEY-} && ! -v AWS_SESSION_TOKEN ]] ||
        die "invalid checkpoint credentials"
}

serve() {
    export MICROLYTICS_BIND=0.0.0.0
    export MICROLYTICS_DEPLOYMENT_ID=${RAILWAY_DEPLOYMENT_ID:-}
    exec setpriv --reuid=10001 --regid=10001 --clear-groups --no-new-privs \
        --bounding-set=-all --inh-caps=-all --ambient-caps=-all \
        /usr/local/bin/microlytics serve "$1" "$MICROLYTICS_PROJECT" "$MICROLYTICS_ENVIRONMENT" "$PORT"
}

# reader.sh sources the shared checks and launcher without touching the volume.
if [[ ${BASH_SOURCE[0]} != "$0" ]]; then
    return 0
fi

validate_service
profile=default
if (( $# )); then
    [[ $# == 1 && $1 == writer ]] || die "expected railway.sh [writer]"
    [[ ${MICROLYTICS_ROLE-writer} == writer ]] || die "writer profile requires MICROLYTICS_ROLE=writer"
    export MICROLYTICS_ROLE=writer
    profile=dedicated
fi
case ${MICROLYTICS_ROLE-combined} in
    combined) ;;
    writer)
        export MICROLYTICS_CHECKPOINT_MS=${MICROLYTICS_CHECKPOINT_MS-60000}
        [[ $MICROLYTICS_CHECKPOINT_MS != 0 ]] || die "writer requires a positive MICROLYTICS_CHECKPOINT_MS"
        ;;
    *) die "volume service requires combined or writer role" ;;
esac
number "${MICROLYTICS_COMPACT_MS-1000}" 18446744073709551615 || die "invalid MICROLYTICS_COMPACT_MS"
number "${MICROLYTICS_CHECKPOINT_MS-0}" 9223372036854 || die "invalid MICROLYTICS_CHECKPOINT_MS"
if [[ -v MICROLYTICS_WRITE_TOKEN ]]; then
    token "$MICROLYTICS_WRITE_TOKEN" && [[ $MICROLYTICS_WRITE_TOKEN != "$MICROLYTICS_TOKEN" ]] ||
        die "invalid or duplicate MICROLYTICS_WRITE_TOKEN"
fi
if [[ ${MICROLYTICS_CHECKPOINT_MS-0} != 0 ]]; then
    validate_bucket "$profile"
fi

[[ ${RAILWAY_VOLUME_MOUNT_PATH-/data} == /data ]] || die "expected RAILWAY_VOLUME_MOUNT_PATH=/data"
awk '$5 == "/data" { mounted = 1 } END { exit !mounted }' /proc/self/mountinfo ||
    die "a persistent volume must be mounted at /data"
filesystem=$(stat -f -c %T /data)
case "$filesystem" in
    tmpfs|ramfs) die "memory-backed storage is not allowed at /data" ;;
esac

db=/data/microlytics
marker=/data/.microlytics-scope
scope="$MICROLYTICS_PROJECT:$MICROLYTICS_ENVIRONMENT"
(
    flock -x 9
    [[ ! -L $db && ! -L $marker ]] || die "unexpected symlink on volume"
    initialize=0
    if [[ -e $marker ]]; then
        [[ -f $marker ]] && printf '%s\n' "$scope" | cmp -s - "$marker" ||
            die "volume scope does not match project and environment"
        [[ -d $db ]] || die "scope marker exists but database directory is missing"
    else
        initialize=1
        if [[ -e $db ]]; then
            entries=$(ls -A -- "$db")
            [[ -d $db && -z $entries ]] || die "database has no scope marker"
        fi
    fi

    # KV needs to open the parent for sync. Only root may write to it.
    chown 0:10001 /data
    chmod 0750 /data
    if (( initialize )); then
        install -d -m 0700 -o 10001 -g 10001 "$db"
        sync "$db" /data
        tmp=$(mktemp /data/.scope.XXXXXXXX)
        trap 'rm -f -- "$tmp"' EXIT
        printf '%s\n' "$scope" > "$tmp"
        chmod 0400 "$tmp"
        sync "$tmp"
        ln -T "$tmp" "$marker"
        rm -- "$tmp"
        trap - EXIT
    else
        chown 10001:10001 "$db"
        chmod 0700 "$db"
    fi
    sync /data
) 9</data

serve "$db"
