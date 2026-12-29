"""Run inside the Core image: files and records must work there without any of the storage packages."""
import importlib.util
import json
import os
import shutil

from blasto_node.storage import Storage

assert shutil.which("blasto-storage"), "the image has no storage helper"
assert not importlib.util.find_spec("boto3"), "boto3 would hide a broken helper"
storage = Storage("/tmp/state", dict(database="hyperdrive", dialect="mysql", objects="s3", bucket="backup", region="us-east-1",
                                     endpoint=os.environ["S3_ENDPOINT"], allow_http_endpoint="true"))
storage.test()
for body in (b"", b"Tea\0\xff", os.urandom(16 * 1024 * 1024), os.urandom(40 * 1024 * 1024)):
    storage.object("menus/today.bin", body)
    assert storage.object("menus/today.bin") == body
storage.object("menus/today.bin", method="DELETE")
try:
    storage.object("menus/today.bin", method="HEAD")
    raise SystemExit("a deleted file was found")
except ValueError:
    pass

# Python and the helper must read each other's records.
find = "SELECT data FROM foreman_state WHERE id=?"
for size in (1, 200_000):
    for writer, reader in (("", "0"), ("0", "")):
        value = 'It\'s "tea" \\ 100% \u00f1?' * size
        os.environ["BLASTO_NATIVE_STORAGE"] = writer
        storage.save("state", "menu", value)
        os.environ["BLASTO_NATIVE_STORAGE"] = reader
        assert json.loads(storage.query(find, ("menu",))[0]["data"]) == value
print("The storage helper works in this image.")
