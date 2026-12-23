import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from blasto_node.contract import DATABASE_OPTIONS, database_choice, metadata
from blasto_node.fleet import Fleet
from blasto_node.providers.base import execution_env
from blasto_node.state_sync import latest_checkpoint, save_checkpoint
from blasto_node.storage import Storage

MYSQL = os.getenv("MYSQL_TEST_URL")
HYPERDRIVE_MYSQL = dict(database="hyperdrive", dialect="mysql")


class DatabaseSetupTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.fleet = Fleet(self.root)
        self.enterContext(patch.dict(os.environ, HYPERDRIVE_URL="", MYSQL_URL=""))

    def setup_database(self, choice, **kwargs):
        with patch.dict(os.environ, BLASTO_DATABASE=choice):
            return self.fleet.setup_database(delay=0, **kwargs)

    def saved(self):
        return self.fleet.peek().get("storage")

    def test_choices(self):
        self.assertEqual(metadata()["capabilities"]["database_options"], ["hyperdrive_mysql", "d1"])
        self.assertEqual(metadata()["capabilities"]["recommended_database"], "hyperdrive_mysql")
        for choice, config in DATABASE_OPTIONS.items():
            self.assertEqual(database_choice(config), choice)
        self.assertEqual(database_choice({}), "durable_object")
        self.assertEqual(database_choice(dict(database="hyperdrive")), "hyperdrive")

    def test_setup_applies_the_choice_once(self):
        with patch.object(Storage, "query", return_value=[]):
            self.assertTrue(self.setup_database("hyperdrive_mysql"))
            self.assertEqual(self.saved()["dialect"], "mysql")
            self.assertFalse(self.setup_database("d1"))
        self.assertEqual(self.saved()["database"], "hyperdrive")

    def test_setup_retries_until_the_database_is_ready(self):
        with patch.object(Storage, "test", side_effect=[ValueError("SQL unavailable"), None]) as probe:
            self.assertTrue(self.setup_database("hyperdrive_mysql"))
        self.assertEqual(probe.call_count, 2)

    def test_failed_setup_keeps_the_built_in_store(self):
        for choice in ("hyperdrive_mysql", "d1", "sqlite"):
            with self.subTest(choice=choice), patch.dict(os.environ, CF_ACCOUNT_ID=""), \
                    patch.object(Storage, "query", side_effect=ValueError("SQL unavailable")), self.assertLogs(level="ERROR"):
                self.assertFalse(self.setup_database(choice, attempts=2))
            self.assertIsNone(self.saved())

    def test_database_credentials_stay_out_of_tasks(self):
        env = dict(HYPERDRIVE_URL="mysql://a", MYSQL_URL="mysql://b", CF_API_TOKEN="c", PATH="/bin")
        self.assertEqual(execution_env(env), {"PATH": "/bin"})

    @unittest.skipUnless(MYSQL, "MYSQL_TEST_URL is unset")
    def test_mysql(self):
        for name in ("MYSQL_URL", "HYPERDRIVE_URL"):
            with self.subTest(name=name), patch.dict(os.environ, {name: MYSQL}):
                Storage(self.root, HYPERDRIVE_MYSQL).test()
                state = dict(storage=HYPERDRIVE_MYSQL)
                for summary in ("first", "It's \"second\" \\ 100% ñ"):
                    save_checkpoint(state, self.root, dict(scope_id="python", context_summary=summary), 1)
                    self.assertEqual(latest_checkpoint(state, self.root, "python")["context_summary"], summary)
        with patch.dict(os.environ, MYSQL_URL=MYSQL):
            self.assertTrue(self.setup_database("hyperdrive_mysql"))


if __name__ == "__main__":
    unittest.main()
