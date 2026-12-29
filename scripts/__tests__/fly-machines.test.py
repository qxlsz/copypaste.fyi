"""Offline CLI fixtures. Use Python 3.11+."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "check-fly-machines.py"


def machine(name, group, env=None, mounts=None):
    cfg = {
        "metadata": {"fly_process_group": group},
        "env": env if env is not None else {"COPYPASTE_PERSISTENCE_BACKEND": "memory"},
    }
    if mounts is not None:
        cfg["mounts"] = mounts
    return {
        "id": name,
        "state": "started",
        "cordoned": False,
        "host_status": "ok",
        "config": cfg,
    }


MEMORY = 'COPYPASTE_PERSISTENCE_BACKEND = "memory"\n'
SQLITE_ENV = (
    'COPYPASTE_PERSISTENCE_BACKEND = "sqlite"\n'
    'COPYPASTE_PASTE_SQLITE_PATH = "/data/db/pastes.db"\n'
)
SQLITE_MOUNT = (
    '\n[mounts]\n'
    '  source = "copypaste_data"\n'
    '  destination = "/data"\n'
    '  processes = ["app"]\n'
)
APP = machine("a", "app")
SQLITE_APP = machine(
    "s",
    "app",
    env={
        "COPYPASTE_PERSISTENCE_BACKEND": "sqlite",
        "COPYPASTE_PASTE_SQLITE_PATH": "/data/db/pastes.db",
    },
    mounts=[{"volume": "vol_123", "path": "/data"}],
)
SQLITE_VOLUMES = [{"id": "vol_123", "name": "copypaste_data", "state": "created", "region": "iad"}]
VERIFIER = machine("v", "crypto-verifier")


class Inventory(unittest.TestCase):
    def check(
        self,
        data,
        ok=False,
        phase="pre",
        config=MEMORY,
        extra_toml="",
        status=0,
        volumes=None,
        vol_status=0,
        region="iad",
    ):
        with tempfile.TemporaryDirectory() as tmp:
            stub = Path(tmp, "flyctl")
            stub.write_text(
                '#!/bin/sh\n'
                'if [ "$*" = "machine list --json" ]; then\n'
                '  echo "$FIXTURE"\n'
                '  exit "$STATUS"\n'
                'elif [ "$*" = "volumes list --json" ]; then\n'
                '  echo "$VOLUMES"\n'
                '  exit "$VOL_STATUS"\n'
                'fi\n'
                'exit 2\n'
            )
            stub.chmod(0o700)
            region_line = f'primary_region = "{region}"\n' if region else ""
            Path(tmp, "fly.toml").write_text(
                f'app = "fixture"\n{region_line}[env]\n' + config + extra_toml
            )
            vol_payload = SQLITE_VOLUMES if volumes is None else volumes
            result = subprocess.run(
                [sys.executable, SCRIPT, phase], cwd=tmp, capture_output=True, text=True,
                env={
                    "PATH": tmp,
                    "STATUS": str(status),
                    "VOL_STATUS": str(vol_status),
                    "FIXTURE": data if isinstance(data, str) else json.dumps(data),
                    "VOLUMES": vol_payload if isinstance(vol_payload, str) else json.dumps(vol_payload),
                },
            )
            self.assertNotIn("sensitive", result.stdout + result.stderr)
            if not ok:
                self.assertNotEqual(result.returncode, 0, data)
                self.assertEqual(result.stdout, "")
            else:
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("check passed", result.stdout)

    def test_counts(self):
        self.check([])
        self.check([], phase="post")
        for phase in ("pre", "post"):
            self.check([VERIFIER], phase=phase)
            self.check([APP, machine("b", "app") | {"cordoned": True},
                        VERIFIER, machine("w", "crypto-verifier")], phase=phase)
            self.check([APP, VERIFIER, machine("w", "crypto-verifier")], True, phase)
            for change in ({}, {"state": "stopped"}, {"state": "suspended"}, {"cordoned": True}):
                self.check([APP, VERIFIER, machine("b", "app") | change], phase=phase)

    def test_unknown(self):
        for data in ("sensitive", None, {}, [None], [APP, {}], [APP, machine("b", "worker")],
                     [APP | {"state": "unknown"}], [APP | {"cordoned": True}],
                     [APP | {"host_status": "unreachable"}], [APP | {"config": None}],
                     [APP | {"config": {"metadata": {"fly_process_group": "app",
                                                     "process_group": "crypto-verifier"}}}]):
            self.check(data)
        for key in ("id", "state", "cordoned", "host_status", "config"):
            self.check([{k: v for k, v in APP.items() if k != key}])
        self.check([APP], status=1)
        self.check([APP | {"config": APP["config"] | {"metadata": {"process_group": "app"}}}], True)

    def test_missing_or_conflicting_storage(self):
        for phase in ("pre", "post"):
            for config in (
                "",
                'COPYPASTE_FORCE_MEMORY = "true"',
                'COPYPASTE_PERSISTENCE_BACKEND = "redis"',
                'COPYPASTE_PERSISTENCE_BACKEND = "sqlite"\nSTORAGE_BACKEND = "redis"\n',
                MEMORY + 'COPYPASTE_FORCE_MEMORY = "invalid"',
            ):
                self.check([APP], phase=phase, config=config)
            for env in (None, {}, {"COPYPASTE_PERSISTENCE_BACKEND": "redis"}):
                self.check([APP | {"config": APP["config"] | {"env": env}}], phase=phase)

    def test_sqlite_durable_volume(self):
        # Valid single-machine SQLite with Fly volume mount passes pre and post.
        for phase in ("pre", "post"):
            self.check([SQLITE_APP, VERIFIER], True, phase, SQLITE_ENV, SQLITE_MOUNT)
            # Multi-machine SQLite must block (single-writer Fly volume).
            second = machine(
                "s2",
                "app",
                env=SQLITE_APP["config"]["env"],
                mounts=[{"volume": "vol_456", "path": "/data"}],
            )
            self.check([SQLITE_APP, second, VERIFIER], False, phase, SQLITE_ENV, SQLITE_MOUNT)
            # Missing [mounts] in fly.toml must block.
            self.check([SQLITE_APP, VERIFIER], False, phase, SQLITE_ENV, "")
            # Missing mount on live machine must block.
            unmounted = machine("s", "app", env=SQLITE_APP["config"]["env"], mounts=[])
            self.check([unmounted, VERIFIER], False, phase, SQLITE_ENV, SQLITE_MOUNT)
            # Database path outside mounted volume must block.
            outside_env = (
                'COPYPASTE_PERSISTENCE_BACKEND = "sqlite"\n'
                'COPYPASTE_PASTE_SQLITE_PATH = "/tmp/pastes.db"\n'
            )
            self.check([SQLITE_APP, VERIFIER], False, phase, outside_env, SQLITE_MOUNT)
            # Path traversal escaping mount must block.
            traversal_env = (
                'COPYPASTE_PERSISTENCE_BACKEND = "sqlite"\n'
                'COPYPASTE_PASTE_SQLITE_PATH = "/data/../tmp/pastes.db"\n'
            )
            self.check([SQLITE_APP, VERIFIER], False, phase, traversal_env, SQLITE_MOUNT)
            # COPYPASTE_FORCE_MEMORY=true conflicts with sqlite.
            self.check(
                [SQLITE_APP, VERIFIER],
                False,
                phase,
                SQLITE_ENV + 'COPYPASTE_FORCE_MEMORY = "true"\n',
                SQLITE_MOUNT,
            )
            # Missing Fly volume (not provisioned yet) must block cleanly.
            self.check([SQLITE_APP, VERIFIER], False, phase, SQLITE_ENV, SQLITE_MOUNT, volumes=[])
            # Wrong volume name, destroyed state, wrong region, or volume lookup error must block.
            self.check(
                [SQLITE_APP, VERIFIER],
                False,
                phase,
                SQLITE_ENV,
                SQLITE_MOUNT,
                volumes=[{"id": "vol_1", "name": "other_vol", "state": "created", "region": "iad"}],
            )
            self.check(
                [SQLITE_APP, VERIFIER],
                False,
                phase,
                SQLITE_ENV,
                SQLITE_MOUNT,
                volumes=[{"id": "vol_1", "name": "copypaste_data", "state": "pending_destroy", "region": "iad"}],
            )
            self.check(
                [SQLITE_APP, VERIFIER],
                False,
                phase,
                SQLITE_ENV,
                SQLITE_MOUNT,
                volumes=[{"id": "vol_1", "name": "copypaste_data", "state": "created", "region": "ord"}],
            )
            self.check(
                [SQLITE_APP, VERIFIER],
                False,
                phase,
                SQLITE_ENV,
                SQLITE_MOUNT,
                volumes="sensitive",
            )
            self.check(
                [SQLITE_APP, VERIFIER],
                False,
                phase,
                SQLITE_ENV,
                SQLITE_MOUNT,
                vol_status=1,
            )
            # Unplanned migration from memory to sqlite must block for operator review.
            self.check([APP, VERIFIER], False, phase, SQLITE_ENV, SQLITE_MOUNT)

    def test_shared_store(self):
        redis = 'COPYPASTE_PERSISTENCE_BACKEND = "redis"\n'
        apps = [machine(name, "app") for name in ("a", "b")]
        self.check(apps, config=redis)
        for app in apps:
            app["config"]["env"] = {"COPYPASTE_PERSISTENCE_BACKEND": "redis"}
        for phase in ("pre", "post"):
            self.check(apps, True, phase, redis)
            self.check(apps, phase=phase)
            self.check(apps, phase=phase, config=redis, status=1)
            self.check([apps[0], apps[0]], phase=phase, config=redis)
            self.check([apps[0], apps[1] | {"cordoned": True}], phase=phase, config=redis)
        for force in ("true", " YES ", "on", "1", "typo"):
            self.check(apps, config=redis + f'COPYPASTE_FORCE_MEMORY = "{force}"')
        apps[1]["config"]["env"]["COPYPASTE_FORCE_MEMORY"] = "true"
        self.check(apps, config=redis)
        for backend in ("vault", "sensitive"):
            self.check([APP], config=f'COPYPASTE_PERSISTENCE_BACKEND = "{backend}"')


if __name__ == "__main__":
    unittest.main()
