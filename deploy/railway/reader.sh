#!/bin/bash
set -euo pipefail
source /usr/local/bin/railway.sh

[[ ${MICROLYTICS_ROLE-reader} == reader ]] || die "reader profile requires MICROLYTICS_ROLE=reader"
[[ ! -v MICROLYTICS_WRITE_TOKEN ]] || die "unset MICROLYTICS_WRITE_TOKEN on the reader"
validate_service
validate_bucket dedicated

export MICROLYTICS_ROLE=reader
export MICROLYTICS_CHECKPOINT_MS=0
serve -
