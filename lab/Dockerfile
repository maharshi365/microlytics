FROM oven/bun:1.5.0-slim AS compiler
RUN apt-get update && apt-get install -y --no-install-recommends clang git ca-certificates curl
WORKDIR /usr/local/bin
RUN curl -fsSL --retry 3 https://github.com/anomalyco/blood/releases/download/v0.0.25/blood-0.0.25-linux-x86_64.tar.gz -o blood.tar.gz \
    && echo '0c5e90877eda2a174500dbe02f37b35b0c5e771a7e60919b3eb42cb517fd7e84  blood.tar.gz' | sha256sum -c - \
    && tar xzf blood.tar.gz && rm blood.tar.gz
WORKDIR /work
COPY package.blood package.lock main.blood maintenance.blood maintenance_tests.blood ./
RUN blood pkg fetch
COPY lab/*.blood ./lab/
COPY core/*.blood ./core/
RUN blood --frozen check && blood --frozen test && blood --frozen build microlytics.lab.main -o /usr/local/bin/lab \
    && blood --frozen build microlytics.archive.main -o /usr/local/bin/archive

FROM oven/bun:1.5.0-slim
RUN apt-get update && apt-get install -y --no-install-recommends iproute2 && rm -rf /var/lib/apt/lists/*
COPY --from=compiler /usr/local/bin/lab /usr/local/bin/lab
COPY --from=compiler /usr/local/bin/archive /usr/local/bin/archive
ENTRYPOINT ["/usr/local/bin/lab"]
