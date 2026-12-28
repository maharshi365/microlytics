#!/bin/bash
set -euo pipefail
export ENGINE=$1
mkdir -p /data/adapter
cd /data/adapter
cp /src/full/{install,start,check,load,query} /src/common/{stop,data-size} .
cp /input/queries.sql .
chmod +x install start check load query stop data-size
trap 'if [[ $? != 0 ]]; then tail -40 server.log >&2 || true; ./stop || true; fi' EXIT

# Pinned upstream driver, local overrides:
# - no global sync or kernel cache drops; check nonempty storage for scaled input
# - analytics imports offline, so start it after the load timer stops
# - a failed stop invalidates the process restart measurement
sed -e 's/^    *sync$/:/' \
    -e '/^    echo 3 | sudo tee \/proc\/sys\/vm\/drop_caches /d' \
    -e 's/-lt 5000000000/-lt 1/' -e 's/<5 GB/<1 byte/g' \
    -e 's/^    bench_start$/    if [[ $ENGINE == clickhouse ]]; then bench_start; fi/' \
    -e '/^    end_t=/a\    if [[ $ENGINE == microlytics ]]; then bench_start; fi' \
    -e '/^ *\.\/stop /s/ || true$//' -e 's/^    bench_stop || true$/    bench_stop/' \
    /input/benchmark-common.sh > driver.sh
export BENCH_DOWNLOAD_SCRIPT='' BENCH_TRIES=3 BENCH_CONCURRENT_DURATION=0
export BENCH_STARTUP_TRIES=3 BENCH_CHECK_TIMEOUT=60 BENCH_QUERY_TIMEOUT=120
bash driver.sh
test ! -e server.pid
awk -F, '{
    print "Q" $0
    if (NF != 3 || $1 != int((NR-1)/3)+1 || $2 != (NR-1)%3+1 || $3 !~ /^[0-9]+(\.[0-9]+)?$/ || $3 <= 0) bad=1
} END { if (NR != 129 || bad) exit 1 }' result.csv
