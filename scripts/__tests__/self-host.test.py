"""Use a temporary checkout and synthetic settings only. No Docker daemon needed."""

import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
CANARY = "sensitive" * 6


class Setup(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "scripts").mkdir()
        for file in ("docker-compose.yml", "scripts/self-host.py"):
            shutil.copy(ROOT / file, self.root / file)
        self.env = {"PATH": os.environ["PATH"], "HOME": tmp.name}
        if "DOCKER_CONFIG" in os.environ:
            self.env["DOCKER_CONFIG"] = os.environ["DOCKER_CONFIG"]

    def check(self, expected, ok=False, **settings):
        result = subprocess.run(
            [sys.executable, "scripts/self-host.py"], cwd=self.root,
            env=self.env | settings, capture_output=True, text=True,
        )
        output = result.stdout + result.stderr
        self.assertNotIn(CANARY, output)
        self.assertNotIn("Traceback", output)
        self.assertEqual(result.returncode == 0, ok, output)
        self.assertIn(expected, output)

    def test_dependencies_and_diagnostics(self):
        self.env["PATH"] = str(self.root)
        self.check("Install Docker")
        docker = self.root / "docker"
        for code in (1, 0):
            docker.write_text(f"#!/bin/sh\necho {CANARY}\necho {CANARY} >&2\nexit {code}\n")
            docker.chmod(0o700)
            self.check("compose" if code else "Compose")

    def test_clean_checkout_and_example(self):
        self.check("anonymous writes enabled", True)
        shutil.copy(ROOT / ".env.example", self.root / ".env")
        self.check("127.0.0.1:8000", True)
        self.check("127.0.0.1:18080", True, COPYPASTE_HOST_PORT="18080")
        self.check("strict verification", COPYPASTE_REQUIRE_CRYPTO_VERIFICATION="false")
        self.check("COPYPASTE_HOST_PORT", COPYPASTE_HOST_PORT=CANARY)

    def test_unsafe_overrides(self):
        manifest = self.root / "docker-compose.yml"
        original = manifest.read_text()
        manifest.write_text(original.replace("127.0.0.1", "0.0.0.0"))
        self.check("127.0.0.1")
        manifest.write_text(original.replace("service_healthy", "service_started"))
        self.check("healthy verifier")

    def test_access(self):
        self.env["COPYPASTE_REQUIRE_WRITE_AUTH"] = "true"
        self.check("write or admin token")
        self.check("base64url", COPYPASTE_AUTH_TOKEN=CANARY + "!")
        self.check("token required", True, COPYPASTE_AUTH_TOKEN=CANARY)
        self.check("different", COPYPASTE_AUTH_TOKEN=CANARY, COPYPASTE_ADMIN_TOKEN=CANARY)

    def test_persistence(self):
        self.env["COPYPASTE_PERSISTENCE_BACKEND"] = "sqlite"
        self.check("SQLite durable storage", True)
        self.check("/data", COPYPASTE_PASTE_SQLITE_PATH="/tmp/ephemeral.db")
        self.env["COPYPASTE_PERSISTENCE_BACKEND"] = "redis"
        self.check("UPSTASH_REDIS_REST_TOKEN")
        self.env["UPSTASH_REDIS_REST_TOKEN"] = CANARY
        self.check("HTTPS")
        for url in (f"https://{CANARY}@test.invalid", "https://[", "http://test.invalid"):
            self.check("HTTPS", UPSTASH_REDIS_REST_URL=url)
        self.check("connectivity unchecked", True, UPSTASH_REDIS_REST_URL="https://test.invalid")


if __name__ == "__main__":
    unittest.main()
