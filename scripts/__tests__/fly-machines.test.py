"""Offline CLI fixtures. Use Python 3.11+."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "check-fly-machines.py"


def machine(name, group):
    return {"id": name, "state": "started", "cordoned": False, "host_status": "ok",
            "config": {"metadata": {"fly_process_group": group},
                       "env": {"COPYPASTE_PERSISTENCE_BACKEND": "memory"}}}


MEMORY = 'COPYPASTE_PERSISTENCE_BACKEND = "memory"\n'
APP = machine("a", "app")
VERIFIER = machine("v", "crypto-verifier")


class Inventory(unittest.TestCase):
    def check(self, data, ok=False, phase="pre", config=MEMORY, status=0):
        with tempfile.TemporaryDirectory() as tmp:
            stub = Path(tmp, "flyctl")
            stub.write_text('#!/bin/sh\n[ "$*" = "machine list --json" ] || exit 2\n'
                            'echo "$FIXTURE"\nexit "$STATUS"\n')
            stub.chmod(0o700)
            Path(tmp, "fly.toml").write_text('app = "fixture"\n[env]\n' + config)
            result = subprocess.run(
                [sys.executable, SCRIPT, phase], cwd=tmp, capture_output=True, text=True,
                env={"PATH": tmp, "STATUS": str(status),
                     "FIXTURE": data if isinstance(data, str) else json.dumps(data)},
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
            for config in ("", 'COPYPASTE_FORCE_MEMORY = "true"', 'COPYPASTE_PERSISTENCE_BACKEND = "redis"',
                           MEMORY + 'COPYPASTE_FORCE_MEMORY = "invalid"'):
                self.check([APP], phase=phase, config=config)
            for env in (None, {}, {"COPYPASTE_PERSISTENCE_BACKEND": "redis"}):
                self.check([APP | {"config": APP["config"] | {"env": env}}], phase=phase)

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
