"""Read-only Fly release guard. Never print the inventory or flyctl diagnostics."""

import argparse
import json
from pathlib import PurePosixPath
import subprocess
import sys
import tomllib

TRUTHY = ("true", "1", "on", "yes")
FALSY = ("false", "0", "off", "no")


def parse_storage(env):
    if not isinstance(env, dict):
        raise ValueError
    force = env.get("COPYPASTE_FORCE_MEMORY", "false").strip().lower()
    primary = env.get("COPYPASTE_PERSISTENCE_BACKEND", "").strip().lower()
    alias = env.get("STORAGE_BACKEND", "").strip().lower()
    if primary and alias and primary != alias:
        sys.exit("Declare unambiguous storage in fly.toml and app config. See docs/fly-memory.md")
    backend = primary or alias
    if (force not in TRUTHY + FALSY
            or backend not in ("memory", "sqlite", "redis")
            or (backend in ("sqlite", "redis") and force in TRUTHY)):
        sys.exit("Declare unambiguous storage in fly.toml and app config. See docs/fly-memory.md")
    return backend


def sqlite_path_from_env(env):
    for key in (
        "COPYPASTE_PASTE_SQLITE_PATH",
        "SQLITE_PATH",
        "COPYPASTE_STORAGE_PATH",
        "COPYPASTE_SQLITE_PATH",
    ):
        value = env.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def normalize_posix_path(raw):
    if not isinstance(raw, str) or not raw.strip():
        return None
    stripped = raw.strip()
    if not stripped.startswith("/") or "\x00" in stripped:
        return None
    parts = PurePosixPath(stripped).parts
    if ".." in parts:
        return None
    return PurePosixPath(*parts)


def path_within_mount(db_path, mount_dest):
    db = normalize_posix_path(db_path)
    mount = normalize_posix_path(mount_dest)
    if db is None or mount is None or db == mount:
        return False
    return db.parts[:len(mount.parts)] == mount.parts


def extract_toml_app_mounts(target):
    raw_mounts = target.get("mounts")
    if raw_mounts is None:
        return []
    entries = raw_mounts if isinstance(raw_mounts, list) else [raw_mounts]
    mounts = []
    for entry in entries:
        if not isinstance(entry, dict):
            raise ValueError
        processes = entry.get("processes")
        if processes is not None:
            if not isinstance(processes, list) or "app" not in processes:
                continue
        source = entry.get("source")
        dest = entry.get("destination")
        if not isinstance(source, str) or not source.strip():
            raise ValueError
        norm_dest = normalize_posix_path(dest)
        if norm_dest is None:
            raise ValueError
        mounts.append((source.strip(), str(norm_dest)))
    return mounts


def extract_machine_mounts(machine):
    mounts = machine["config"].get("mounts")
    if not isinstance(mounts, list):
        return []
    destinations = []
    for mount in mounts:
        if not isinstance(mount, dict):
            raise ValueError
        dest = normalize_posix_path(mount.get("path") or mount.get("destination"))
        if dest is not None:
            destinations.append(str(dest))
    return destinations


def check_sqlite_config(target_env, target_mounts):
    if not target_mounts:
        sys.exit(
            "SQLite deployment requires a Fly [mounts] volume for app in fly.toml. "
            "See docs/durable-rollout.md"
        )
    target_dests = [dest for _, dest in target_mounts]
    target_db = sqlite_path_from_env(target_env)
    if not target_db or not any(path_within_mount(target_db, m) for m in target_dests):
        sys.exit(
            "SQLite database path in fly.toml must reside inside a mounted Fly volume. "
            "See docs/durable-rollout.md"
        )


def check_sqlite_volumes(volumes, target_mounts, target_region=""):
    if not isinstance(volumes, list):
        raise ValueError
    expected_region = target_region.strip().lower() if isinstance(target_region, str) else ""
    active = []
    for vol in volumes:
        if not isinstance(vol, dict):
            raise ValueError
        name = vol.get("name")
        state = vol.get("state")
        region = vol.get("region")
        if not isinstance(name, str) or not isinstance(state, str):
            raise ValueError
        if state.strip().lower() != "created":
            continue
        if expected_region and (not isinstance(region, str) or region.strip().lower() != expected_region):
            continue
        active.append(name.strip())
    for source, _ in target_mounts:
        if source not in active:
            sys.exit(
                f"SQLite deployment requires Fly volume '{source}' to be provisioned first. "
                "See docs/durable-rollout.md"
            )


def check_sqlite_mounts(target_env, target_mounts, app):
    check_sqlite_config(target_env, target_mounts)
    machine_mounts = extract_machine_mounts(app)
    if not machine_mounts:
        sys.exit(
            "SQLite app machine is missing an attached Fly volume mount. "
            "See docs/durable-rollout.md"
        )
    app_db = sqlite_path_from_env(app["config"]["env"])
    if not app_db or not any(path_within_mount(app_db, m) for m in machine_mounts):
        sys.exit(
            "SQLite app machine database path must reside inside its attached Fly volume. "
            "See docs/durable-rollout.md"
        )


def check_inventory(machines, target_backend, target_env=None, target_mounts=None):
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
    if len(apps) > 1 and target_backend != "redis":
        label = "SQLite" if target_backend == "sqlite" else "Memory"
        sys.exit(f"{label} deployment requires one app machine, found {len(apps)}. See docs/fly-memory.md")
    for app in apps:
        if parse_storage(app["config"]["env"]) != target_backend:
            sys.exit("Storage migration requires operator review. See docs/fly-memory.md")
        if (app["state"] != "started" or app["cordoned"] is not False
                or app["host_status"] != "ok"):
            sys.exit("App stopped, cordoned or unavailable. Preserve its state. See docs/fly-memory.md")
        if target_backend == "sqlite":
            check_sqlite_mounts(target_env or {}, target_mounts or [], app)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=["pre", "post"])
    args = parser.parse_args()
    with open("fly.toml", "rb") as config:
        target = tomllib.load(config)
        if not isinstance(target.get("app"), str) or not target["app"].strip():
            raise ValueError
        target_region = target.get("primary_region", "")
        if not isinstance(target_region, str):
            raise ValueError
        target_env = target["env"]
        target_backend = parse_storage(target_env)
        target_mounts = extract_toml_app_mounts(target) if target_backend == "sqlite" else []
    if target_backend == "sqlite":
        check_sqlite_config(target_env, target_mounts)
        vol_result = subprocess.run(
            ["flyctl", "volumes", "list", "--json"], capture_output=True, check=True, timeout=60
        )
        check_sqlite_volumes(json.loads(vol_result.stdout), target_mounts, target_region)
    result = subprocess.run(
        ["flyctl", "machine", "list", "--json"], capture_output=True, check=True, timeout=60
    )
    check_inventory(json.loads(result.stdout), target_backend, target_env, target_mounts)
    print(f"Fly {args.phase} deployment inventory check passed.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError, AttributeError):
        sys.exit("Cannot confirm safe Fly app inventory. See docs/fly-memory.md")
