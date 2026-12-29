#!/usr/bin/env bash
set -euo pipefail

if [[ $EUID == 0 || $(uname -sm) != "Linux x86_64" ]]; then
    echo "Run as a non-root user on Linux x86_64." >&2
    exit 1
fi

cd "$(dirname "$0")/../.."
bin="$HOME/.local/bin"
mkdir -p "$bin"
export PATH="$bin:$PATH"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# SHA-256 digests from the tagged GitHub release assets.
download() {
    local url=$1 sha=$2 file="$tmp/${1##*/}"
    curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 "$url" -o "$file"
    printf '%s  %s\n' "$sha" "$file" | sha256sum -c -
}

download https://github.com/anomalyco/blood/releases/download/v0.0.25/blood-0.0.25-linux-x86_64.tar.gz \
    0c5e90877eda2a174500dbe02f37b35b0c5e771a7e60919b3eb42cb517fd7e84
# Blood looks for its precompiled std-store beside the executable.
tar -xzf "$tmp/blood-0.0.25-linux-x86_64.tar.gz" -C "$bin"
blood --version
blood pkg fetch
blood --frozen check
blood --frozen build microlytics.lab.analytics.main -o "$bin/analytics"

download https://github.com/oven-sh/bun/releases/download/bun-v1.5.0/bun-linux-x64.zip \
    a88270d43012c3dd0bf41f1977af753851c383b179c889ae1dba822c43533b8e
unzip -q "$tmp/bun-linux-x64.zip" bun-linux-x64/bun -d "$tmp"
install -m 755 "$tmp/bun-linux-x64/bun" "$bin/bun"
bun --version

# The native runner supplies full/config.xml and sets CLICKHOUSE_DATA.
version=25.8.33.6
release="https://github.com/ClickHouse/ClickHouse/releases/download/v$version-lts"
download "$release/clickhouse-common-static-$version-amd64.tgz" \
    130c1492d20d69a944ccf3be3111fc6b27155923188d4475deff432124599761
tar -xzf "$tmp/clickhouse-common-static-$version-amd64.tgz" -C "$bin" \
    --strip-components=3 "clickhouse-common-static-$version/usr/bin/clickhouse"
for command in client local server; do
    ln -sfn clickhouse "$bin/clickhouse-$command"
done
clickhouse-server --version

printf 'export PATH="%s:$PATH"\n' "$bin"
