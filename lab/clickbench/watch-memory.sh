#!/bin/bash
set -eu
# Foreground monitor in Docker's private PID namespace. Exiting on monitor
# failure also ends the container, including all descendants of the workload.
peak=0
server_peak=0
sample() {
    local rss server_rss sample pidfile=/data/adapter/server.pid server=""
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
        }' /proc/[0-9]*/status)
    read -r rss server_rss <<< "$sample"
    [[ $rss =~ ^[0-9]+$ && $server_rss =~ ^[0-9]+$ ]]
    if (( server_rss > server_peak )); then server_peak=$server_rss; fi
    if (( rss > peak )); then peak=$rss; fi
    if (( rss >= 3*1024*1024 )); then
        echo "RSS watchdog reached 3 GiB ($rss KiB), stopping container" >&2
        exit 125
    fi
}
sample
"$@" &
pid=$!
while kill -0 "$pid" 2>/dev/null; do
    sample
    sleep 0.25
done
echo "Peak sampled RSS: $peak KiB" >&2
if (( server_peak )); then echo "Peak sampled server RSS: $server_peak KiB" >&2; fi
wait "$pid"
