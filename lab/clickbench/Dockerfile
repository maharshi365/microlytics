FROM oven/bun:1.5.0-slim AS bun
FROM clickhouse/clickhouse-server:25.8
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN install -d -o clickhouse -g clickhouse /data
USER clickhouse
