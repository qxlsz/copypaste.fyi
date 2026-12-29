#!/bin/bash
# Smoke-test a local verifier with disposable inputs only.
set -euo pipefail

base="http://127.0.0.1:${PORT:-8001}"

check_response() {
    local path=$1 expected=$2 response
    shift 2
    response=$(curl --fail --silent --show-error --max-time 10 "$base/$path" "$@")
    if ! grep -Eq "$expected" <<<"$response"; then
        echo "Unexpected response from /$path" >&2
        exit 1
    fi
    echo "/$path passed"
}

check_response health '"status"[[:space:]]*:[[:space:]]*"healthy"'
invalid='"valid"[[:space:]]*:[[:space:]]*false'
check_response verify/encryption "$invalid" -H 'Content-Type: application/json' \
    --data '{"algorithm":"aes256_gcm","plaintext":"test","ciphertext":"dGVzdA==","key":"example","nonce":"AAAA","salt":"AAAA"}'
check_response verify/signature "$invalid" -H 'Content-Type: application/json' \
    --data '{"algorithm":"ed25519","message":"test","signature":"AAAA","public_key":"AAAA"}'
check_response verify/encryption "$invalid" -H 'Content-Type: application/json' \
    --data 'malformed'
