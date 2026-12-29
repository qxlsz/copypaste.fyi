"""Read-only Fly release guard. Never print the inventory or flyctl diagnostics."""

import argparse
import json
import subprocess
import sys
import tomllib


def shared(env):
    force = env.get("COPYPASTE_FORCE_MEMORY", "false").strip().lower()
    backend = env.get("COPYPASTE_PERSISTENCE_BACKEND", "").strip().lower()
    if (force not in ("true", "1", "on", "yes", "false", "0", "off", "no")
            or backend not in ("memory", "redis")
            or (backend == "redis" and force in ("true", "1", "on", "yes"))):
        sys.exit("Declare unambiguous storage in fly.toml and app config. See docs/fly-memory.md")
    return backend == "redis"


def check_inventory(machines, target_shared):
    if not isinstance(machines, list):
        raise ValueError
    ids = set()
    apps = []
    for machine in machines:
        ident = machine["id"]
        if not isinstance(ident, str) or not ident.strip() or ident in ids:
            raise ValueError
        ids.add(ident)
        metadata = machine["config"]["metadata"]
        group = metadata.get("fly_process_group", metadata.get("process_group"))
        if group != metadata.get("process_group", group):
            raise ValueError
        if group == "app":
            apps.append(machine)  # Include stopped, suspended and cordoned machines.
        elif group != "crypto-verifier":
            raise ValueError
    if not apps:
        sys.exit("No app machine confirmed. Check the Fly target and inventory. See docs/fly-memory.md")
    if len(apps) > 1 and not target_shared:
        sys.exit(f"Memory deployment requires one app machine, found {len(apps)}. See docs/fly-memory.md")
    for app in apps:
        if shared(app["config"]["env"]) != target_shared:
            sys.exit("Storage migration requires operator review. See docs/fly-memory.md")
        if (app["state"] != "started" or app["cordoned"] is not False
                or app["host_status"] != "ok"):
            sys.exit("App stopped, cordoned or unavailable. Preserve its state. See docs/fly-memory.md")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=["pre", "post"])
    args = parser.parse_args()
    with open("fly.toml", "rb") as config:
        target = tomllib.load(config)
        if not isinstance(target.get("app"), str) or not target["app"].strip():
            raise ValueError
        target_shared = shared(target["env"])
    result = subprocess.run(
        ["flyctl", "machine", "list", "--json"], capture_output=True, check=True, timeout=60
    )
    check_inventory(json.loads(result.stdout), target_shared)
    print(f"Fly {args.phase} deployment inventory check passed.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError, AttributeError):
        sys.exit("Cannot confirm safe Fly app inventory. See docs/fly-memory.md")
