import json
import os
import shutil
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
COMPANIONS = {
    "bots": ("STORAGE_BACKEND", "DATABASE_URL", "bots?ssl=false"),
    "pulse": ("STORAGE_BACKEND", "DATABASE_URL", "pulse?sslmode=disable"),
    "command-center": ("STORAGE_BACKEND", "DATABASE_URL", "command_center?sslmode=disable"),
    "vibe": ("VIBE_DATABASE", "VIBE_DATABASE_URL", "vibe?allowPublicKeyRetrieval=true"),
}
CORE_ONLY = {"BLASTO_DATABASE", "MYSQL_URL", "D1_DATABASE_ID", "CF_ACCOUNT_ID", "CF_API_TOKEN"}
D1 = "CF_ACCOUNT_ID=account\nCORE_D1_DATABASE_ID=database\nCF_API_TOKEN=placeholder\n"


class InstallHostWorkerTests(unittest.TestCase):
    def test_host_worker_ignores_the_compiler(self):
        """The Blasto compiler is also named blasto, so the installer must start blasto-node."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for name in ("install.sh", "docker-compose.yml"):
                shutil.copy(ROOT / name, root)
            shutil.copytree(ROOT / "docker", root / "docker")
            shutil.copytree(ROOT / "blasto_node/locales", root / "blasto_node/locales")
            (root / ".env").touch()
            fakes = root / "fakes"
            fakes.mkdir()
            for name in ("docker", "curl", "xdg-open", "blasto", "blasto-node"):
                (fakes / name).write_text(f'#!/bin/sh\necho "$@" >> "{root}/{name}.calls"\n')
                (fakes / name).chmod(0o755)
            subprocess.run(["./install.sh", "--local", "--host-worker"], cwd=root, check=True,
                           stdin=subprocess.DEVNULL, capture_output=True,
                           env={"HOME": temp, "PATH": f"{fakes}:{os.environ['PATH']}"})
            calls = root / "blasto-node.calls"
            for _ in range(50):
                if calls.is_file() and calls.read_text():
                    break
                time.sleep(0.1)
            self.assertRegex(calls.read_text(), r"^worker --control-plane \S+ --node-id local --execute\n$")
            self.assertFalse((root / "blasto.calls").exists())


@unittest.skipUnless(shutil.which("docker"), "needs Docker Compose")
class InstallDatabaseTests(unittest.TestCase):
    def install(self, *args, env=""):
        """Runs install.sh with a fake docker, then resolves the real Compose file."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for name in ("install.sh", "docker-compose.yml"):
                shutil.copy(ROOT / name, root)
            shutil.copytree(ROOT / "docker", root / "docker")
            shutil.copytree(ROOT / "blasto_node/locales", root / "blasto_node/locales")
            (root / ".env").write_text(env)
            fakes = root / "fakes"
            fakes.mkdir()
            for name in ("docker", "curl", "xdg-open"):
                (fakes / name).write_text("#!/bin/sh\n")
                (fakes / name).chmod(0o755)
            base = {"HOME": temp, "PATH": os.environ["PATH"]}
            subprocess.run(["./install.sh", "--local", "--no-worker", *args], cwd=root, check=True,
                           stdin=subprocess.DEVNULL, capture_output=True,
                           env={**base, "PATH": f"{fakes}:{base['PATH']}"})
            settings = dict(line.split("=", 1) for line in (root / ".env").read_text().splitlines())
            config = subprocess.check_output(
                ["docker", "compose", "--profile", "*", "config", "--format", "json"], cwd=root, env=base)
            services = json.loads(config)["services"]
        return settings, {name: service.get("environment") or {} for name, service in services.items()}

    def assert_companions_use_mysql(self, settings, services):
        for name, (backend, url, target) in COMPANIONS.items():
            with self.subTest(service=name):
                self.assertEqual(services[name][backend], "mysql")
                self.assertEqual(services[name][url],
                                 f"mysql://blasto:{settings['MYSQL_PASSWORD']}@mysql:3306/{target}")
                self.assertFalse(CORE_ONLY & services[name].keys())
        self.assertIn("mysql", settings["COMPOSE_PROFILES"].split(","))

    def test_mysql(self):
        settings, services = self.install("--database", "hyperdrive_mysql")
        self.assert_companions_use_mysql(settings, services)
        self.assertEqual(services["core"]["BLASTO_DATABASE"], "hyperdrive_mysql")
        self.assertEqual(services["core"]["MYSQL_URL"],
                         f"mysql://blasto:{settings['MYSQL_PASSWORD']}@mysql:3306/core")

    def test_the_bundled_file_server_has_a_user_name_and_a_password(self):
        settings, services = self.install()
        self.assertEqual(services["minio"], {"MINIO_ROOT_USER": "blasto", "MINIO_ROOT_PASSWORD": settings["MINIO_ROOT_PASSWORD"]})
        self.assertTrue(settings["MINIO_ROOT_PASSWORD"])
        _, services = self.install(env="MINIO_ROOT_USER=cafe\nMINIO_ROOT_PASSWORD=placeholder\n")
        self.assertEqual(services["minio"], {"MINIO_ROOT_USER": "cafe", "MINIO_ROOT_PASSWORD": "placeholder"})

    def test_a_public_install_gets_a_setup_code_and_a_local_one_needs_none(self):
        settings, services = self.install("--login", env="BLASTO_LICENSE_KEY=old\nADMIN_PUBLIC_URL=https://admin.test\n")
        self.assertNotIn("BLASTO_SETUP_CODE", settings)
        self.assertNotIn("admin", services)
        for name, environment in services.items():
            with self.subTest(service=name):
                self.assertFalse([key for key in environment if "LICENSE" in key or "INVITE" in key or key.startswith("ADMIN_")])
        self.assertEqual(services["bots"]["BLASTO_SETUP_CODE"], "")
        settings, services = self.install("--domain", "example.org")
        code = settings["BLASTO_SETUP_CODE"]
        self.assertGreaterEqual(len(code), 32)
        self.assertNotEqual(code, settings["CORE_API_TOKEN"])
        self.assertEqual(settings["BLASTO_LOCAL_MODE"], "false")
        for name in ("core", "bots", "pulse"):
            self.assertEqual(services[name]["BLASTO_SETUP_CODE"], code)
        self.assertEqual(services["vibe"]["VIBE_OWNER_KEY"], code)
        settings, _ = self.install("--domain", "example.org", env="BLASTO_SETUP_CODE=mine\n")
        self.assertEqual(settings["BLASTO_SETUP_CODE"], "mine")

    def test_d1_is_only_for_core(self):
        settings, services = self.install("--database", "d1", env=D1)
        self.assert_companions_use_mysql(settings, services)
        self.assertEqual(services["core"]["BLASTO_DATABASE"], "d1")
        self.assertEqual(services["core"]["D1_DATABASE_ID"], "database")
        self.assertEqual(services["core"]["MYSQL_URL"], "")

    def test_existing_installs_keep_their_stores(self):
        existing = "COMPOSE_FILE=docker-compose.yml\n"
        for args, env in (((), existing), (("--database", "d1"), existing + D1)):
            with self.subTest(args=args):
                settings, services = self.install(*args, env=env)
                for name, (backend, url, _) in COMPANIONS.items():
                    self.assertEqual((services[name][backend], services[name][url]), ("", ""))
                self.assertNotIn("mysql", settings["COMPOSE_PROFILES"])

    def test_switching_core_to_d1_repairs_bundled_urls(self):
        urls = "".join(f"{name.upper().replace('-', '_')}_MYSQL_URL=mysql://blasto:placeholder@mysql:3306/"
                       f"{name.replace('-', '_')}\n" for name in COMPANIONS)
        settings, services = self.install("--database", "d1", env="COMPOSE_FILE=docker-compose.yml\n"
                                          "MYSQL_PASSWORD=placeholder\n" + urls + D1)
        self.assert_companions_use_mysql(settings, services)
        self.assertEqual(services["core"]["BLASTO_DATABASE"], "d1")

    def test_urls_keep_custom_servers_and_repair_bundled_ones(self):
        custom = "mysql://user:pass@db.example.com:3306/bots?ssl=true"
        _, services = self.install(env="BLASTO_DATABASE=hyperdrive_mysql\nMYSQL_PASSWORD=placeholder\n"
                                   f"BOTS_MYSQL_URL={custom}\n"
                                   "PULSE_MYSQL_URL=mysql://blasto:placeholder@mysql:3306/pulse\n")
        self.assertEqual(services["bots"]["DATABASE_URL"], custom)
        self.assertEqual(services["pulse"]["DATABASE_URL"],
                         "mysql://blasto:placeholder@mysql:3306/pulse?sslmode=disable")


if __name__ == "__main__":
    unittest.main()
