#!/usr/bin/env bash
# Build (if needed), run a loopback server, send text, fetch it back.
# Verify a private CLI handoff against the loopback API and MCP connector.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
BIN="${COPYPASTE_BIN:-$ROOT/target/debug/copypaste}"
if [[ ! -x "$BIN" ]]; then
  cargo build --bin copypaste
fi

PORT="${COPYPASTE_VERIFY_PORT:-18080}"
[[ "$PORT" =~ ^[0-9]{1,5}$ ]] || exit 1
env -i PATH="$PATH" COPYPASTE_FORCE_MEMORY=true COPYPASTE_REQUIRE_WRITE_AUTH=false \
  ROCKET_ADDRESS=127.0.0.1 ROCKET_PORT="$PORT" \
  "$BIN" serve --config /dev/null >/dev/null 2>&1 &
PID=$!
cleanup() { kill "$PID" 2>/dev/null || true; }
trap cleanup EXIT

ok=0
for _ in $(seq 1 50); do
  kill -0 "$PID" 2>/dev/null || break
  if curl -q --noproxy "*" -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
    ok=1
    break
  fi
  sleep 0.2
done
if [[ "$ok" != 1 ]]; then
  echo "server did not become healthy" >&2
  exit 1
fi

HOST="http://127.0.0.1:${PORT}"
env -i PATH="$PATH" python3 -I - "$BIN" "$HOST" <<'PY'
import http.client
import json
import re
import subprocess
import sys
from urllib.parse import urlsplit

binary, host = sys.argv[1:]
origin = urlsplit(host)


def request(path, status=200, headers=None, body=None):
    conn = http.client.HTTPConnection(origin.hostname, origin.port, timeout=10)
    try:
        data = json.dumps(body) if body is not None else None
        conn.request("POST" if data else "GET", path, data,
                     {"Content-Type": "application/json", **(headers or {})})
        response = conn.getresponse()
        if response.status != status:
            raise RuntimeError(f"Expected HTTP {status}, got {response.status}")
        return json.load(response)
    finally:
        conn.close()


def send(*args):
    return subprocess.check_output(
        [binary, "send", "--host", host, *args], input=b"synthetic sample"
    ).decode().strip()


manifest = request("/.well-known/copypaste.json")
with open("frontend/public/.well-known/copypaste.json", encoding="utf-8") as f:
    assert manifest == json.load(f)
assert manifest["copypaste"] == 1 and manifest["key_header"] == "X-Paste-Key"
assert manifest["read"] == "/api/pastes/{id}" and manifest["mcp"] == "/mcp"
card = request(manifest["mcp"])
assert card == request("/mcp.json") == request("/.well-known/mcp.json")
assert card["discovery"] == "/.well-known/copypaste.json"
assert manifest["create"] == "/api/pastes"
created_api = request(manifest["create"], body={
    "content": "api sample", "format": "markdown", "short_link": True,
    "retention_minutes": 15, "burn_after_reading": True
})
assert created_api["path"] == created_api["shareableUrl"] == "/p/" + created_api["id"]
assert request(manifest["read"].format(id=created_api["id"]))["content"] == "api sample"
assert request(manifest["read"].format(id=created_api["id"]), 404)["code"] == "paste_not_found"
plain = send().rsplit("/", 1)[-1]
assert request(manifest["read"].format(id=plain))["content"] == "synthetic sample"

receipt = json.loads(send("--agent", "--ttl", "15m", "--burn", "--format", "python"))
assert receipt["copypaste"] == 1 and receipt["algorithm"] == "aes256_gcm"
assert re.fullmatch(r"[A-Za-z0-9_-]+", receipt["id"])
path = manifest["read"].format(id=receipt["id"])
assert receipt["get"] == host + path
assert receipt["url"] == host + "/" + receipt["id"]
assert receipt["key"] and receipt["headers"] == {manifest["key_header"]: receipt["key"]}
assert request(path, 401)["code"] == "key_required"
assert request(path, 403, {"X-Paste-Key": "wrong"})["code"] == "invalid_key"
view = request(path, headers=receipt["headers"])
assert view["content"] == "synthetic sample" and view["format"] == "python"
assert view["burnAfterReading"] and view["expiresAt"] - view["createdAt"] == 900
assert request(path, 404, receipt["headers"])["code"] == "paste_not_found"


def call(name, **arguments):
    return request(manifest["mcp"], body={
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {"name": name, "arguments": arguments}
    })["result"]


key = "synthetic-mcp-key"
created = call("create_paste", content="mcp sample", burn=True, key=key)
result = json.loads(created["content"][0]["text"])
assert result["encrypted"] and result["url"] == "/p/" + result["id"]
assert "key" not in result and call("read_paste", id=result["id"])["isError"]
assert call("read_paste", id=result["id"], key="wrong")["isError"]
read = call("read_paste", id=result["id"], key=key)
assert read["content"][0]["text"] == "mcp sample"
assert call("read_paste", id=result["id"], key=key)["isError"]
PY

echo "verify-install: plain, private CLI and MCP handoffs passed"
