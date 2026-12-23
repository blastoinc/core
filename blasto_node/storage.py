"""Standalone storage adapters. Connection secrets never enter fleet configuration."""

import json
import os
import re
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

from .contract import StorageConfig, metadata
from .storage_policy import WORKER_STORAGE_RULES


def validate_config(data: dict) -> StorageConfig:
    if not isinstance(data, dict):
        raise ValueError("invalid storage configuration")
    cfg = {"database": "durable_object", "objects": "local", **data}
    if cfg.keys() - StorageConfig.__annotations__.keys():
        raise ValueError("unknown storage option")
    if not all(isinstance(v, str) for v in cfg.values()):
        raise ValueError("invalid storage option")
    supported = metadata()["capabilities"]
    if cfg["database"] not in supported["db_backends"] or cfg["objects"] not in supported["object_backends"]:
        raise ValueError("unknown backend")
    if cfg.get("dialect", "postgres") not in ("postgres", "mysql"):
        raise ValueError("invalid dialect")
    prefix = cfg.get("prefix", "")
    if not re.fullmatch(r"[\w/-]*", prefix, re.ASCII) or prefix.startswith("/") or "//" in prefix:
        raise ValueError("invalid prefix")
    for field, value in cfg.items():
        if field.endswith("_env") and not re.fullmatch("[A-Za-z_][A-Za-z0-9_]*", value):
            raise ValueError("invalid secret name")
    if cfg["objects"] == "azure_blob":
        if not re.fullmatch("[a-z0-9]{3,24}", cfg.get("account", "")) or not re.fullmatch(
                "[a-z0-9](?:[a-z0-9]|-(?!-)){1,61}[a-z0-9]", cfg.get("container", "")):
            raise ValueError("invalid Azure account or container")
        cfg.setdefault("endpoint", f"https://{cfg['account']}.blob.core.windows.net")
    if cfg["objects"] == "gcs":
        if not re.fullmatch("[a-z0-9][a-z0-9-]*", cfg.get("project_id", "")):
            raise ValueError("invalid project")
        if ("hmac_access_key_env" in cfg) != ("hmac_secret_env" in cfg):
            raise ValueError("incomplete HMAC credentials")
        cfg.setdefault("endpoint", "https://storage.googleapis.com")
    if "endpoint" in cfg:
        url = urlsplit(cfg["endpoint"])
        if (url.scheme != "https" or not url.hostname or url.username is not None or url.path not in ("", "/")
                or url.query or url.fragment or re.search(r"[\s\\?#]", cfg["endpoint"])):
            raise ValueError("invalid endpoint")
    if cfg["objects"] in ("s3", "r2", "gcs"):
        if not re.fullmatch(r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]", cfg.get("bucket", "")):
            raise ValueError("invalid bucket")
        if cfg["objects"] != "gcs" and (not re.fullmatch("[a-z0-9-]+", cfg.get("region", "")) or not cfg.get("endpoint")):
            raise ValueError("missing region or endpoint")
    return cfg


class Storage:
    def __init__(self, root, config):
        self.root = Path(root) / "objects"
        self.config = validate_config(config)

    def query(self, sql, params=()):
        cfg = self.config
        if cfg["database"] == "d1":
            account, db = os.environ["CF_ACCOUNT_ID"], os.environ["D1_DATABASE_ID"]
            req = urllib.request.Request(
                f"https://api.cloudflare.com/client/v4/accounts/{account}/d1/database/{db}/query",
                json.dumps(dict(sql=sql, params=params)).encode(),
                {"Authorization": "Bearer " + os.environ["CF_API_TOKEN"], "Content-Type": "application/json"},
            )
            with urllib.request.urlopen(req, timeout=10) as response:
                result = json.load(response)["result"][0]
                if not result["success"]:
                    raise ValueError("D1 failed")
                return result["results"]
        try:
            from sqlalchemy import create_engine
            from sqlalchemy.pool import NullPool
            dialect = "mysql" if cfg.get("dialect") == "mysql" else "postgresql"
            # Hyperdrive bindings exist only on Workers. Connect to the database directly here.
            url = os.getenv("HYPERDRIVE_URL") or (os.environ["MYSQL_URL"] if dialect == "mysql" else "")
            if url.startswith("mysql://"):
                url = "mysql+pymysql" + url.removeprefix("mysql")
            engine = create_engine(url, poolclass=NullPool)
            if engine.dialect.name != dialect:
                raise ValueError("wrong dialect")
            with engine.begin() as connection:
                rows = connection.exec_driver_sql(sql.replace("?", "%s"), tuple(params))
                return rows.mappings().all() if rows.returns_rows else []
        except Exception as exc:
            raise ValueError("SQL unavailable") from exc

    def save(self, table, key, value):
        if self.config["database"] == "durable_object":
            return
        mysql = self.config["database"] == "hyperdrive" and self.config.get("dialect") == "mysql"
        update = "ON DUPLICATE KEY UPDATE data=VALUES(data)" if mysql else "ON CONFLICT(id) DO UPDATE SET data=excluded.data"
        self.query(f"INSERT INTO foreman_{table} (id,data) VALUES (?,?) {update}", (key, json.dumps(value)))

    def object(self, key, body=None, *, method=None):
        method = method or ("GET" if body is None else "PUT")
        if not re.fullmatch(r"[a-zA-Z0-9_-]+", key) or method not in ("PUT", "GET", "HEAD", "DELETE"):
            raise ValueError("invalid object request")
        if (method == "PUT") != isinstance(body, bytes):
            raise ValueError("invalid body")
        cfg = self.config
        if cfg["objects"] == "local":
            path = self.root / key
            if method == "HEAD":
                return path.is_file()
            if method == "DELETE":
                return path.unlink(missing_ok=True)
            if method == "GET":
                return path.read_bytes()
            self.root.mkdir(mode=0o700, exist_ok=True)
            path.write_bytes(body)
            return
        prefix = cfg.get("prefix", "").rstrip("/")
        key = f"{prefix}/{key}" if prefix else key
        try:
            if cfg["objects"] == "azure_blob":
                return self._azure(key, method, body)
            google = cfg["objects"] == "gcs"
            if google:
                if cfg["endpoint"] not in ("https://storage.googleapis.com", os.getenv("GCS_ENDPOINT")):
                    raise ValueError("untrusted endpoint")
                if "hmac_access_key_env" not in cfg:
                    return self._google(key, method, body)
            elif cfg["endpoint"] != os.environ.get("S3_ENDPOINT"):
                raise ValueError("endpoint must match S3_ENDPOINT")
            import boto3
            from botocore.config import Config
            client = boto3.client("s3", endpoint_url=cfg["endpoint"], region_name="auto" if google else cfg["region"],
                                  aws_access_key_id=os.environ[cfg["hmac_access_key_env"] if google else "S3_ACCESS_KEY_ID"],
                                  aws_secret_access_key=os.environ[cfg["hmac_secret_env"] if google else "S3_SECRET_ACCESS_KEY"],
                                  aws_session_token=None if google else os.getenv("S3_SESSION_TOKEN"),
                                  config=Config(signature_version="s3v4", s3={"addressing_style": "path"}))
            args = dict(Bucket=cfg["bucket"], Key=key)
            if method == "HEAD":
                client.head_object(**args)
                return True
            if method == "DELETE":
                return client.delete_object(**args)
            if method == "GET":
                return client.get_object(**args)["Body"].read()
            client.put_object(**args, Body=body)
        except Exception as exc:
            raise ValueError("object store unavailable") from exc

    def _azure(self, key, method, body):
        from azure.storage.blob import BlobClient

        cfg = self.config
        if cfg["endpoint"] not in (f"https://{cfg['account']}.blob.core.windows.net", os.getenv("AZURE_BLOB_ENDPOINT")):
            raise ValueError("untrusted endpoint")
        name = cfg.get("shared_key_env") or cfg.get("sas_token_env") or cfg.get("credential_env", "AZURE_STORAGE_SAS_TOKEN")
        credential = os.environ[name]
        if "shared_key_env" in cfg:
            credential = dict(account_name=cfg["account"], account_key=credential)
        with BlobClient(cfg["endpoint"], cfg["container"], key, credential=credential) as blob:
            if method == "GET":
                return blob.download_blob().readall()
            if method == "HEAD":
                return blob.exists()
            if method == "DELETE":
                return blob.delete_blob()
            blob.upload_blob(body, overwrite=True)

    def _google(self, key, method, body):
        cfg = self.config
        token = os.environ[cfg.get("service_account_env") or cfg.get("credential_env", "GCS_ACCESS_TOKEN")]
        if token.lstrip().startswith("{"):
            from google.auth.transport.requests import Request
            from google.oauth2.service_account import Credentials

            info = json.loads(token)
            info["token_uri"] = "https://oauth2.googleapis.com/token"
            credentials = Credentials.from_service_account_info(
                info, scopes=["https://www.googleapis.com/auth/devstorage.read_write"])
            credentials.refresh(Request())
            token = credentials.token
        req = urllib.request.Request(f"{cfg['endpoint']}/{cfg['bucket']}/{key}", body,
                                     {"Authorization": "Bearer " + token}, method=method)
        with urllib.request.urlopen(req, timeout=10) as response:
            return response.read() if method == "GET" else True

    def test(self):
        if self.config["database"] != "durable_object":
            mysql = self.config["database"] == "hyperdrive" and self.config.get("dialect") == "mysql"
            column = "LONGTEXT" if mysql else "TEXT"
            for table in ("state", "checkpoints", "health"):
                self.query(f"CREATE TABLE IF NOT EXISTS foreman_{table} (id VARCHAR(128) PRIMARY KEY, data {column} NOT NULL)")
        key = "probe-" + os.urandom(12).hex()
        self.object(key, b"ok")
        try:
            if not self.object(key, method="HEAD") or self.object(key) != b"ok":
                raise ValueError("storage test failed")
        finally:
            self.object(key, method="DELETE")

    def status(self):
        return dict(metadata(), config=self.config, policy=WORKER_STORAGE_RULES)
