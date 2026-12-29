FROM oven/bun:1.5.0-slim AS compiler
RUN apt-get update && apt-get install -y --no-install-recommends clang git ca-certificates curl
WORKDIR /usr/local/bin
RUN curl -fsSL --retry 3 https://github.com/anomalyco/blood/releases/download/v0.0.25/blood-0.0.25-linux-x86_64.tar.gz -o blood.tar.gz \
    && echo '0c5e90877eda2a174500dbe02f37b35b0c5e771a7e60919b3eb42cb517fd7e84  blood.tar.gz' | sha256sum -c - \
    && tar xzf blood.tar.gz && rm blood.tar.gz
WORKDIR /work
COPY workspace.blood package.blood package.lock ./
COPY core/storage/package.blood ./core/storage/
COPY core/analytics/package.blood ./core/analytics/
COPY core/remote/package.blood ./core/remote/
COPY engines/product/package.blood ./engines/product/
COPY engines/logs/package.blood ./engines/logs/
COPY protocols/otlp/package.blood ./protocols/otlp/
COPY tests/custom_engine/package.blood ./tests/custom_engine/
COPY lab/package.blood ./lab/
RUN blood pkg fetch
COPY lab/ ./lab/
COPY core/ ./core/
COPY engines/ ./engines/
COPY protocols/ ./protocols/
COPY tests/ ./tests/
COPY server/ ./server/
RUN blood --frozen check && blood --frozen test && blood --frozen build microlytics.lab.main -o /usr/local/bin/lab \
    && blood --frozen build microlytics.lab.archive.main -o /usr/local/bin/archive \
    && blood --frozen build microlytics.lab.column.main -o /usr/local/bin/column \
    && blood --frozen build microlytics.lab.analytics.main -o /usr/local/bin/analytics \
    && blood --frozen build microlytics.main -o /usr/local/bin/microlytics \
    && blood --frozen build microlytics.lab.sender.main -o /usr/local/bin/sender \
    && blood --frozen build microlytics.lab.actors.main -o /usr/local/bin/actors \
    && blood --frozen build microlytics.lab.log_parity.main -o /usr/local/bin/log-parity

FROM debian:trixie-slim AS server
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -m 0700 -o 10001 -g 10001 /data
COPY --from=compiler /usr/local/bin/microlytics /usr/local/bin/microlytics
USER 10001:10001
ENTRYPOINT ["/usr/local/bin/microlytics"]
CMD ["serve", "/data", "1", "1", "8080"]

FROM oven/bun:1.5.0-slim AS managed
RUN install -d -m 0700 -o 10001 -g 10001 /data
COPY --from=compiler /usr/local/bin/microlytics /usr/local/bin/microlytics
COPY lab/update.sh /usr/local/bin/update.sh
RUN sed -i 's/\r$//' /usr/local/bin/update.sh
USER 10001:10001
ENTRYPOINT ["sh", "/usr/local/bin/update.sh"]
CMD ["/data/db", "1", "1", "/usr/local/bin/microlytics"]

FROM oven/bun:1.5.0-slim AS lab
RUN apt-get update && apt-get install -y --no-install-recommends iproute2 && rm -rf /var/lib/apt/lists/*
COPY --from=compiler /usr/local/bin/lab /usr/local/bin/lab
COPY --from=compiler /usr/local/bin/archive /usr/local/bin/archive
COPY --from=compiler /usr/local/bin/column /usr/local/bin/column
COPY --from=compiler /usr/local/bin/analytics /usr/local/bin/analytics
COPY --from=compiler /usr/local/bin/microlytics /usr/local/bin/sender /usr/local/bin/
COPY --from=compiler /usr/local/bin/log-parity /usr/local/bin/log-parity
COPY --from=compiler /usr/local/bin/actors /usr/local/bin/actors
COPY lab/mixed.sh /usr/local/bin/mixed.sh
COPY lab/load.ts lab/recovery.ts lab/instances.ts lab/resources.ts lab/update.sh lab/update_test.ts lab/sql_parity.ts /tmp/
COPY lab/parts_test.ts lab/bulk_test.ts lab/clickhouse.ts lab/throughput.ts /tmp/
COPY clients/typescript/native.ts /clients/typescript/native.ts
COPY lab/native_test.ts /tmp/
RUN sed -i 's/\r$//' /usr/local/bin/mixed.sh /tmp/update.sh
ENTRYPOINT ["/usr/local/bin/lab"]
