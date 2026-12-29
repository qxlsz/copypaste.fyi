"""Check the local Compose setup without starting containers or contacting stores."""

import json
from pathlib import Path
import re
import subprocess
import sys
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]


def require(condition, hint):
    if not condition:
        sys.exit("Self-host check failed. " + hint)


def check(config):
    app = config["services"]["copypaste"]
    verifier = config["services"]["crypto-verifier"]
    ports = app["ports"]
    require(len(ports) == 1 and ports[0].get("host_ip") == "127.0.0.1"
            and ports[0]["target"] == 8000 and not verifier.get("ports"),
            "Publish only the app on 127.0.0.1 and keep the verifier private.")
    raw_port = str(ports[0]["published"])
    require(re.fullmatch(r"[0-9]{1,5}", raw_port), "Set COPYPASTE_HOST_PORT to a decimal port.")
    port = int(raw_port)
    require(1 <= port <= 65535, "Set COPYPASTE_HOST_PORT between 1 and 65535.")
    env = app["environment"]
    require(app["depends_on"]["crypto-verifier"]["condition"] == "service_healthy"
            and verifier.get("healthcheck", {}).get("test")
            and not verifier["healthcheck"].get("disable")
            and verifier["healthcheck"]["test"][0] != "NONE"
            and config["networks"]["verifier-net"]["internal"] is True
            and "crypto-verifier.internal" in verifier["networks"]["verifier-net"]["aliases"]
            and env["CRYPTO_VERIFIER_URL"] == "http://crypto-verifier.internal:8001"
            and env["COPYPASTE_REQUIRE_CRYPTO_VERIFICATION"] == "true",
            "Restore the healthy verifier dependency and strict verification for this setup.")

    write, admin = env["COPYPASTE_AUTH_TOKEN"], env["COPYPASTE_ADMIN_TOKEN"]
    for name in ("COPYPASTE_AUTH_TOKEN", "COPYPASTE_ADMIN_TOKEN"):
        require(not env[name] or re.fullmatch(r"[A-Za-z0-9_-]{43,128}", env[name]),
                f"Use 43–128 random base64url characters for {name}.")
    require(not write or write != admin, "Use different write and admin tokens.")
    locked = env["COPYPASTE_REQUIRE_WRITE_AUTH"]
    require(locked in ("true", "false"), "Set COPYPASTE_REQUIRE_WRITE_AUTH to true or false.")
    require(locked == "false" or write or admin, "Set a write or admin token for locked access.")
    require(bool(env["COPYPASTE_ONION_HOST"]) == bool(env["COPYPASTE_ONION_INGRESS_TOKEN"]),
            "Configure both onion settings or leave both empty.")

    store = env["COPYPASTE_PERSISTENCE_BACKEND"]
    require(store in ("memory", "sqlite", "redis"),
            "Select memory, sqlite, or redis for COPYPASTE_PERSISTENCE_BACKEND.")
    if store == "sqlite":
        volumes = app.get("volumes") or []
        has_data_mount = any(
            (isinstance(v, dict) and v.get("target") == "/data")
            or (isinstance(v, str) and v.rstrip().endswith(":/data"))
            for v in volumes
        )
        require(has_data_mount, "Mount a persistent volume at /data for sqlite storage.")
        db_path = (env.get("COPYPASTE_PASTE_SQLITE_PATH") or "").strip()
        require(
            db_path.startswith("/data/") and ".." not in db_path.split("/"),
            "Set COPYPASTE_PASTE_SQLITE_PATH inside /data for sqlite storage.",
        )
    if store == "redis":
        token = env["UPSTASH_REDIS_REST_TOKEN"]
        require(re.fullmatch(r"[!-~]{1,4096}", token), "Set UPSTASH_REDIS_REST_TOKEN.")
        raw = env["UPSTASH_REDIS_REST_URL"]
        try:
            url = urlsplit(raw)
            valid = (url.scheme == "https" and url.hostname and url.username is None
                     and url.path in ("", "/") and url.port != 0
                     and not re.search(r"[\s?#\\]", raw))
        except ValueError:
            valid = False
        require(valid, "Set UPSTASH_REDIS_REST_URL to a clean HTTPS origin.")
    origin = f"http://127.0.0.1:{port}"
    if origin not in map(str.strip, env["COPYPASTE_ALLOWED_ORIGINS"].split(",")):
        print("Check COPYPASTE_ALLOWED_ORIGINS before using the loopback browser UI.")
    access = "token required" if locked == "true" else "anonymous writes enabled"
    storage = {
        "memory": "memory, lost on restart",
        "sqlite": "SQLite durable storage on /data",
        "redis": "Redis, connectivity unchecked",
    }[store]
    print(f"Compose configuration OK for {origin} ({access}, {storage}, strict verification).")


if __name__ == "__main__":
    try:
        result = subprocess.run(
            ["docker", "compose", "-f", "docker-compose.yml", "config", "--format", "json"],
            cwd=ROOT, capture_output=True, timeout=30,
        )
        require(result.returncode == 0,
                "Check docker compose version, .env syntax and COPYPASTE_HOST_PORT.")
        check(json.loads(result.stdout))
    except FileNotFoundError:
        sys.exit("Install Docker with the Compose plugin and put docker on PATH.")
    except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError, AttributeError, IndexError):
        # Resolved settings and Compose diagnostics can contain secrets.
        sys.exit("Cannot read Compose settings. Check the Compose plugin and docker-compose.yml.")
