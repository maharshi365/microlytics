#!/bin/bash
set -euo pipefail
local_query() {
    clickhouse-local --max_threads=1 --input_format_parallel_parsing=0 \
        --input_format_parquet_preserve_order=1 --query "$1"
}
if [[ ${NUMERIC:-0} == 1 ]]; then
    : > /data/users.bin
    for ((i=0; i<$1; i++)); do
        # Explicit non-nullable casts reject NULL and omit RowBinary null flags.
        local_query "SELECT CAST(UserID AS Int64), CAST(AdvEngineID AS Int64), CAST(ResolutionWidth AS Int64)
            FROM file('/hits_$i.parquet', Parquet) FORMAT RowBinary" >> /data/users.bin
        size=$(stat -c %s /data/users.bin)
        echo "hits_$i.parquet: cumulative RowBinary bytes $size"
        test "$size" -eq $(((i+1)*24000000))
    done
else
    local_query "SELECT UserID FROM file('/hits_0.parquet', Parquet) INTO OUTFILE '/data/users.tsv' FORMAT TSV"
    local_query "SELECT UserID FROM file('/data/users.tsv', TSV, 'UserID Int64') INTO OUTFILE '/data/users.bin' FORMAT RowBinary"
fi
