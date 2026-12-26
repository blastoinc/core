"""Tests for blastospec_coverage.py. Run: python3 scripts/test_blastospec_coverage.py"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
import blastospec_coverage as coverage

REPO = Path(__file__).resolve().parent.parent
SCRIPT = REPO / "scripts" / "blastospec_coverage.py"


def found(source):
    return {(method + " " + path).strip() for method, path in coverage.blasto_routes(source)}


class BlastoRoutes(unittest.TestCase):
    def test_absolute_routes(self):
        cases = {
            '@GET("/reports")': "GET /reports",
            '@post("/api/reports")': "POST /api/reports",
            'if (action === "PUT /api/reports") {}': "PUT /api/reports",
            'if (action === "GET /device") {}': "GET /device",
            'if (path == "/api/reports") {}': "/api/reports",
            'if (path === "/reports") {}': "/reports",
            'if (url.pathname === "/reports") {}': "/reports",
            'return `/icons/${name}.svg` === path;': "/icons/${name}.svg",
            'const paths = ["/api/reports"];': "/api/reports",
        }
        for source, route in cases.items():
            with self.subTest(source):
                self.assertIn(route, found(source))

    def test_match_arms(self):
        source = 'match (path) { "/api/a" => one(), "/b" | "/c" => two(), _ => none() }'
        self.assertEqual(found(source), {"/api/a", "/b", "/c"})

    def test_prefixes(self):
        source = '''
            if (path.startsWith("/api/v1/files/")) {}
            if (action.startsWith("POST /api/totp/")) {}
            const file = action.stripPrefix("GET packages/");
            if (value.startsWith("https://") || value.startsWith("bearer ")) {}
        '''
        self.assertEqual(found(source), {"/api/v1/files/*", "POST /api/totp/*", "GET packages/*"})

    def test_relative_tables(self):
        self.assertEqual(found('if (key === "POST audit/:id/undo") {}'), {"POST audit/:id/undo"})
        self.assertEqual(found('if (rest === "invites/redeem" || rest === "") {}'), {"invites/redeem"})
        self.assertEqual(found('const row = record(rest.stripPrefix("billing/"), "products deals", "none");'), {"products", "deals"})
        self.assertEqual(found('const part = record(rest, "tenants", "extend status");'), {"tenants", "{}/extend", "{}/status"})

    def test_comments_and_assertions_are_not_routes(self):
        source = '''
            /// Answers "GET /api/comment".
            /* path === "/api/block" */
            const link = "https://example.test"; if (path === "/api/real") {}
test(command("route.resolve", ["GET", "/api/absent; still a string"]) ===
    "missing /api/absent");
test(route("GET /api/absent") === "missing");
if (path === "/api/after") {}
        '''
        self.assertEqual(found(source), {"/api/real", "/api/after"})

    def test_values_that_are_not_routes(self):
        source = '''
            const methods = "GET POST";
            if (flat.startsWith("//")) {}
            for (const key of m.keys()) { const name = key.stripPrefix("/provider_domains/"); }
        '''
        self.assertEqual(found(source), set())
        # An API path still counts, whatever the variable is called.
        self.assertEqual(found('for (const key of m.keys()) { if (key.startsWith("/api/real/")) {} }'), {"/api/real/*"})
        self.assertEqual(found('profile = "GET https://api.example.test/abilities";'), set())
        self.assertEqual(found('profile = "GET " + base + (both ? "/api/v2/validate_keys" : "/api/v1/validate");'), set())

    def test_outbound_connector_profiles_are_not_inbound_routes(self):
        source = '''
            profile = "GET https://api.example.test/abilities";
            profile = "GET " + base + (both ? "/api/v2/validate_keys" : "/api/v1/validate");
            if (request === "GET profile") { return profile; }
            if (path === "/api/v1/real") { return "ok"; }
        '''
        self.assertEqual(found(source), {"GET profile", "/api/v1/real"})

    def test_prefix_lists_and_relative_prefixes(self):
        self.assertEqual(found('const hit = ["/auth", "/api/tasks"].some(r => path.startsWith(r));'), {"/api/tasks*"})
        self.assertEqual(found('if (method === "POST" && path.startsWith("workers/")) {}'), {"POST workers/*"})

    def test_code_routes_skips_commented_out_blasto_routes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "routes.blasto").write_text('''
                // path === "/api/retired"
                // if (request === "GET /api/retired-line") { return "old"; }
                /* if (url.pathname === "/api/retired-block") {}
                   const old = "POST /api/retired-block"; */
                if (path === "/api/live") {} // "DELETE /api/retired-tail"
            ''', encoding="utf-8")
            self.assertEqual(coverage.code_routes(root), {"/api/live": "routes.blasto"})

    def test_repository_route_tables_are_scanned(self):
        routes = coverage.code_routes(REPO)
        for route in ["GET /api/capabilities", "/api/users/*", "GET /callback/*", "POST /poll", "GET /api/connectors/mail/messages",
                      "/api/context/system/clear", "/api/context/system/global/approve", "/api/context/system/{}/pin",
                      "PUT /api/updates/policy", "POST /api/updates/workers/*", "DELETE /api/connectors/1password",
                      "GET /api/connectors/1password/items"]:
            with self.subTest(route):
                self.assertTrue(routes.get(route, "").endswith(".blasto"))

    def test_repository_mounts_name_real_sources(self):
        for file in coverage.MOUNTS:
            with self.subTest(file):
                self.assertTrue((REPO / file).is_file())


class SpecPaths(unittest.TestCase):
    def test_paths_end_at_the_quote(self):
        self.assertEqual(coverage.spec_paths('{"POST /poll": "Run.", "routes": ["GET /health","GET /callback/{provider}"]}'),
                         {"/poll", "/health", "/callback/{}"})

    def test_routes_are_relative_to_the_base(self):
        with tempfile.TemporaryDirectory() as directory:
            file = Path(directory) / "a.blastospec"
            file.write_text(json.dumps({"base": "/api/things", "routes": {
                "GET /": "", "GET|POST /{id}/start": "", "POST /v1/things": "", "other": ""}}), encoding="utf-8")
            paths = coverage.documented([file])
        self.assertLessEqual({"/api/things", "/api/things/{}/start", "/v1/things"}, paths)
        self.assertNotIn("/api/things/v1/things", paths)


class Enforcement(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.write("CLAUDE.md", "Read spec/service.blastospec.")
        self.write("AGENTS.md", "Read spec/service.blastospec.")
        self.write(coverage.SETTINGS_FILE, (REPO / coverage.SETTINGS_FILE).read_text(encoding="utf-8"))
        self.spec("/api/listed")

    def write(self, name, text):
        file = self.root / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text, encoding="utf-8")

    def spec(self, *paths):
        self.write("spec/service.blastospec", json.dumps({"endpoints": [{"method": "GET", "path": p} for p in paths]}))

    def check(self, **variables):
        env = {k: v for k, v in os.environ.items() if not k.startswith("BLASTOSPEC_") and k != "GITHUB_ACTIONS"}
        done = subprocess.run([sys.executable, str(SCRIPT), "--root", str(self.root)], env={**env, **variables}, capture_output=True, text=True)
        return done.returncode, done.stdout

    def test_repository_requires_coverage_and_spec(self):
        level = json.loads((REPO / coverage.SETTINGS_FILE).read_text(encoding="utf-8"))
        self.assertEqual((level["coverage_check"], level["require_spec"]), ("required", "required"))

    def test_listed_route_passes(self):
        self.write("blasto/routes.blasto", 'if (action === "GET /api/listed") {}')
        # The workflow passes unset repository variables as empty strings.
        self.assertEqual(self.check(BLASTOSPEC_COVERAGE_CHECK="", BLASTOSPEC_REQUIRE_SPEC="")[0], 0)

    def test_unlisted_routes_fail(self):
        for source in ['if (action === "GET /api/extra") {}', 'if (action === "GET /extra") {}', 'if (path.startsWith("/api/extra/")) {}',
                       'const part = record(rest, "extra", "none");']:
            with self.subTest(source):
                self.write("blasto/routes.blasto", source)
                code, output = self.check()
                self.assertEqual(code, 1, output)
                self.assertIn("extra", output)
                self.assertIn("(blasto/routes.blasto) is not listed", output)

    def test_unlisted_command_fails(self):
        self.write("blasto/help.blasto", "const help = `\n  blasto extra\n`;")
        code, output = self.check()
        self.assertEqual(code, 1, output)
        self.assertIn("CLI command 'blasto extra'", output)

    def test_relative_route_needs_an_entry_under_a_mount(self):
        self.write("blasto/routes.blasto", 'if (path.startsWith("/api/admin/trust/")) {}')
        self.write("blasto/trust.blasto", 'if (key === "GET usage") {}')
        # The same path on a consumed service is not an entry for this one.
        self.spec("/api/admin/trust/audit", "/api/trust/usage")
        self.assertEqual(self.check()[0], 1)
        self.spec("/api/admin/trust/usage")
        self.assertEqual(self.check()[0], 0)

    def test_mounted_route_needs_its_own_entry(self):
        self.write("cloudflare/blasto/access.blasto", 'if (path.startsWith("/api/bundles/")) {}')
        self.write("cloudflare/blasto/rollouts.blasto", 'if (request === "GET status") {}')
        # The same name under another mount is not an entry for this one.
        self.spec("/api/bundles/status")
        code, output = self.check()
        self.assertEqual(code, 1, output)
        self.assertIn("GET /api/updates/status", output)
        self.spec("/api/bundles/status", "/api/updates/status")
        self.assertEqual(self.check()[0], 0)

    def test_missing_spec_or_pointer_fails(self):
        self.write("AGENTS.md", "No pointer.")
        self.assertEqual(self.check()[0], 1)
        self.write("AGENTS.md", "Read spec/service.blastospec.")
        (self.root / "spec/service.blastospec").unlink()
        self.assertEqual(self.check()[0], 1)


if __name__ == "__main__":
    unittest.main()
