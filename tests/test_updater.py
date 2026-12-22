from unittest.mock import patch

from test_sources import ServerTestCase


class UpdateTests(ServerTestCase):
    def test_modes(self):
        self.pages["/repos/team/project/commits/main"] = '{"sha":"abcdef"}'
        self.pages["/repos/team/project/contents/pyproject.toml"] = '[project]\nversion="1.0.0"'
        args = ["update", "--repo", "team/project"]
        with patch("agent_foreman.updater.API", self.url), patch("subprocess.run") as run:
            self.assertIn("1.0.0", self.cli(*args, "--check")[1])
            self.assertIn("pip install", self.cli(*args, "--dry-run")[1])
            run.assert_not_called()
            self.assertEqual(self.cli(*args)[0], 0)
            self.assertEqual(run.call_args.args[0][-1], "git+https://github.com/team/project.git@main")
