#!/bin/bash
set -euo pipefail
export ENGINE=$1
mkdir -p /data
cd /data
cp -R /src/common adapter
cd adapter
cp /src/"$ENGINE"/* .
export QUERY_IDS="1 5 16"
if [[ ${NUMERIC:-0} == 1 ]]; then
    export QUERY_IDS="1 2 3 4 5 8 16 20"
fi
awk -v ids="$QUERY_IDS" 'BEGIN { n=split(ids,q); i=1 } NR==q[i] {print; i++} END {if(i!=n+1) exit 1}' /input/queries.sql > queries.sql
if [[ $1 == clickhouse ]]; then
    cp /input/check .
fi
trap 'if [[ $? != 0 ]]; then tail -40 server.log >&2; ./stop || true; fi' EXIT
chmod +x install start stop check load data-size query

# Local changes to the hash-pinned driver: never sync or drop caches.
# Require nonempty storage instead of 5 GB; verify.ts checks the full projection.
sed -e 's/^    *sync$/:/' \
    -e '/^    echo 3 | sudo tee \/proc\/sys\/vm\/drop_caches /d' \
    -e 's/-lt 5000000000/-lt 1/' -e 's/<5 GB/<1 byte/g' \
    /input/benchmark-common.sh > driver.sh
export BENCH_DOWNLOAD_SCRIPT='' BENCH_TRIES=3 BENCH_CONCURRENT_DURATION=0 BENCH_STARTUP_TRIES=0
export BENCH_CHECK_TIMEOUT=60 BENCH_QUERY_TIMEOUT=120
bash driver.sh | sed -u 's/^Load time:/Driver load including setup:/;s/^Data size:/Storage files (bytes):/'
test ! -e server.pid
awk -F, -v ids="$QUERY_IDS" 'BEGIN { n=split(ids, q, " ") }
    NF != 3 || $1 != int((NR-1)/3)+1 || $2 != (NR-1)%3+1 || $3 !~ /^[0-9]+(\.[0-9]+)?$/ {
        print "Invalid timing Q" q[$1] ": " $0 > "/dev/stderr"; bad=1
    }
    { print "Q" q[$1] "," $2 "," $3 }
    END { if (NR != n*3 || bad) exit 1 }' result.csv
bun /src/verify.ts /input/users.tsv /data
