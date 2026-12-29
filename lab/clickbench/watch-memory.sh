#!/bin/bash
set -eu
# Monitor the private Docker PID namespace or the dedicated systemd unit.
limit=${BENCH_MEMORY_GIB:-3}
[[ $limit =~ ^[1-9][0-9]*$ ]]
pidfile=${BENCH_DATA:-/data}/adapter/server.pid
peak=0
server_peak=0
sample() {
    local rss server_rss sample server=""
    local -a files
    if [[ -n ${BENCH_CGROUP:-} ]]; then
        mapfile -t files < "$BENCH_CGROUP/cgroup.procs"
        files=("${files[@]/#//proc/}")
        files=("${files[@]/%//status}")
    else
        files=(/proc/[0-9]*/status)
    fi
    if [[ -r $pidfile ]]; then read -r server 2>/dev/null < "$pidfile" || server=""; fi
    sample=$(awk -v server="/proc/$server/status" '
        BEGIN {
            for (i = 1; i < ARGC; i++) {
                file = ARGV[i]
                while ((n = getline line < file) > 0) {
                    if (line ~ /^VmRSS:/) {
                        split(line, v)
                        if (v[2] !~ /^[0-9]+$/ || v[3] != "kB") exit 1
                        total += v[2]
                        if (file == server) server_rss = v[2]
                    }
                }
                close(file)
                # Short-lived processes can vanish between glob and read.
                if (n < 0 && system("test ! -e " file) != 0) exit 1
            }
            if (!total) exit 1
            printf "%.0f %.0f\n", total, server_rss
            exit
        }' "${files[@]}")
    read -r rss server_rss <<< "$sample"
    [[ $rss =~ ^[0-9]+$ && $server_rss =~ ^[0-9]+$ ]]
    if (( server_rss > server_peak )); then server_peak=$server_rss; fi
    if (( rss > peak )); then peak=$rss; fi
    if (( rss >= limit*1024*1024 )); then
        echo "RSS watchdog reached $limit GiB ($rss KiB), stopping workload" >&2
        exit 125
    fi
}
sample
if [[ -n ${BENCH_CGROUP:-} ]]; then
    # GNU timeout puts the monitored command in a dedicated process group.
    trap 'trap - EXIT; trap "" TERM; kill -TERM 0' EXIT
fi
"$@" &
pid=$!
while kill -0 "$pid" 2>/dev/null; do
    sample
    sleep 0.25
done
echo "Peak sampled RSS: $peak KiB" >&2
if (( server_peak )); then echo "Peak sampled server RSS: $server_peak KiB" >&2; fi
trap - EXIT
wait "$pid"
