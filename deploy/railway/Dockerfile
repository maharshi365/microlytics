FROM --platform=linux/amd64 debian:trixie-slim AS compiler
RUN apt-get update && apt-get install -y --no-install-recommends clang libc6-dev git ca-certificates curl
WORKDIR /usr/local/bin
RUN curl -fsSL --retry 3 https://github.com/anomalyco/blood/releases/download/v0.0.25/blood-0.0.25-linux-x86_64.tar.gz -o blood.tar.gz \
    && echo '0c5e90877eda2a174500dbe02f37b35b0c5e771a7e60919b3eb42cb517fd7e84  blood.tar.gz' | sha256sum -c - \
    && tar xzf blood.tar.gz && rm blood.tar.gz
WORKDIR /work
COPY workspace.blood package.blood package.lock ./
COPY storage/package.blood ./storage/
COPY core/package.blood ./core/
COPY custom/package.blood ./custom/
COPY product/package.blood ./product/
COPY logs/package.blood ./logs/
COPY otlp/package.blood ./otlp/
COPY remote/package.blood ./remote/
COPY lab/package.blood ./lab/
RUN blood pkg fetch
COPY lab/ ./lab/
COPY storage/*.blood ./storage/
COPY core/*.blood ./core/
COPY custom/*.blood ./custom/
COPY product/ ./product/
COPY logs/ ./logs/
COPY otlp/*.blood ./otlp/
COPY remote/ ./remote/
COPY server/ ./server/
RUN blood --frozen build microlytics.main -o /usr/local/bin/microlytics

FROM --platform=linux/amd64 debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates util-linux diffutils \
    && rm -rf /var/lib/apt/lists/*
COPY --from=compiler /usr/local/bin/microlytics /usr/local/bin/microlytics
COPY --chmod=0755 deploy/railway/railway.sh deploy/railway/edge.sh deploy/railway/reader.sh /usr/local/bin/
RUN sed -i 's/\r$//' /usr/local/bin/railway.sh /usr/local/bin/edge.sh /usr/local/bin/reader.sh
CMD ["/usr/local/bin/railway.sh"]
