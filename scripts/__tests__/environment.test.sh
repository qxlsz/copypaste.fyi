#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

# Inspect tracked examples only. Never resolve Compose with the caller's secrets.
python3 - <<'PY'
import re
from pathlib import Path


def example(path):
    lines = Path(path).read_text().splitlines()
    keys = set()
    for line in lines:
        if not line or line.startswith("#"):
            continue
        name, separator, value = line.partition("=")
        assert separator and re.fullmatch(r"[A-Z][A-Z0-9_]*", name), path
        assert name not in keys, f"duplicate {name} in {path}"
        if name.endswith(("_TOKEN", "_KEY")):
            assert not value, f"nonempty credential in {path}"
        keys.add(name)
    return keys


compose = Path("docker-compose.yml").read_text()
inputs = set(re.findall(r"\$\{([A-Z][A-Z0-9_]*)", compose))
difference = inputs ^ example(".env.example")
assert not difference, f"Compose and .env.example disagree on {sorted(difference)}"
assert example("frontend/.env.example") == {"VITE_API_BASE"}
PY

# Invalid URL errors must not echo connection details.
if output=$(REDIS_TCP_URL='invalid-placeholder' node scripts/redis_proxy.js 2>&1); then
  echo "Redis proxy accepted an invalid URL" >&2
  exit 1
fi
[[ "$output" == 'Invalid REDIS_TCP_URL' ]]
echo "environment examples and proxy errors ok"
