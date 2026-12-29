"""Standalone storage adapters. Connection secrets never enter fleet configuration."""

import hashlib
import hmac
import io
import json
import os
import re
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import quote, urlsplit

from .contract import StorageConfig, metadata
from .host import resolve
from .storage_policy import WORKER_STORAGE_RULES

KEY_SEGMENT = re.compile(r"[A-Za-z0-9._-]+")
READ_CURSOR = 0
HELPER = "blasto-storage"
HELPER_BYTES = 16 * 1024 * 1024
HELPER_VALUES = 512 * 1024
HELPER_ENV = ("PATH", "SYSTEMROOT", "SSL_CERT_FILE", "SSL_CERT_DIR", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
              "http_proxy", "https_proxy", "no_proxy")


def native_helper():
    """The program compiled from blasto/storage, or None to use the Python packages of the storage extra."""
    return None if os.getenv("BLASTO_NATIVE_STORAGE") == "0" else resolve(HELPER)


def run_helper(helper, service, method, place, key, env, body=None):
    """Move one file through the helper. Only its environment holds the credentials."""
    with tempfile.TemporaryDirectory(prefix="blasto-object-") as folder:
        path = Path(folder) / "object"
        if body is not None:
            path.write_bytes(body)
        env = {name: os.environ[name] for name in HELPER_ENV if name in os.environ} | {k: v for k, v in env.items() if v}
        done = subprocess.run([*helper, service, method.lower(), place, key, str(path)], env=env, cwd=folder,
                              stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=90)
        if done.returncode or done.stdout.strip() != "ok":
            raise ValueError("object store unavailable")
        return path.read_bytes() if method in ("GET", "query", "link-get", "link-put") else True


def helper_object(service, method, place, key, env, body):
    """Move one file through the helper. None means that Python must do it."""
    helper = native_helper()
    if not helper:
        return None
    if len(body or b"") > HELPER_BYTES:
        return linked_object(helper, service, method, place, key, env, body)
    try:
        return run_helper(helper, service, method, place, key, env, body)
    except ValueError:
        # The file may be too large for the helper. Reading again is safe, so try a link.
        if method == "GET":
            return linked_object(helper, service, method, place, key, env)
        raise


def linked_object(helper, service, method, place, key, env, body=None):
    """Move a file that is too large for the helper through an address that it signs. None means that Python must do it."""
    if service != "s3":
        return None
    try:
        # The link works like a password for this one file. Never log it or put it in an error.
        link = run_helper(helper, service, "link-" + method.lower(), place, key, env).decode()
    except ValueError:
        # Signing sends nothing, so the Python packages can still do it.
        return None
    headers = {} if body is None else {"Content-Type": "application/octet-stream", "Content-Length": str(len(body))}
    # A stream goes out in pieces, so the time limit is for each piece and not for the whole file.
    req = urllib.request.Request(link, None if body is None else io.BytesIO(body), headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=60) as response:
            return response.read() if method == "GET" else True
    except Exception:
        if method == "GET":
            return None
        raise ValueError("object store unavailable") from None


def helper_query(url, sql, params):
    """Run one MySQL statement through the helper. None means that Python must run it."""
    helper = native_helper()
    values = json.dumps(list(params)).encode()
    # The helper speaks to the server exactly as Python does only when the address has no options.
    if not helper or not url.startswith("mysql://") or "?" in url or "#" in url or len(values) > HELPER_VALUES:
        return None
    env = dict(MYSQL_URL=url + "?ssl-mode=DISABLED")
    if not sql.startswith("SELECT"):
        run_helper(helper, "mysql", "execute", sql, "", env, values)
        return []
    try:
        return json.loads(run_helper(helper, "mysql", "query", sql, "", env, values))
    except ValueError:
        # The helper reads at most 1 MiB. Reading again is safe, so let Python try.
        return None


def check_key(key):
    if not isinstance(key, str) or not key or len(key) > 1024 or key.startswith("/") or key.endswith("/"):
        raise ValueError("invalid object request")
    if "\\" in key or "\x00" in key or "//" in key:
        raise ValueError("invalid object request")
    parts = key.split("/")
    if any(part in (".", "..") or not KEY_SEGMENT.fullmatch(part) for part in parts):
        raise ValueError("invalid object request")
    return key


def file_scope(current):
    if isinstance(current, str) and KEY_SEGMENT.fullmatch(current) and current not in (".", ".."):
        return current
    return "u-" + hashlib.sha256(str(current).encode()).hexdigest()[:32]


def sign_link(secret, method, key, expires):
    message = f"{method}\n{key}\n{int(expires)}".encode()
    return hmac.new(secret.encode(), message, hashlib.sha256).hexdigest()


def verify_link(secret, method, key, expires, signature, now=None):
    try:
        expires = int(expires)
    except (TypeError, ValueError):
        return False
    if expires < (now if now is not None else time.time()) or not isinstance(signature, str):
        return False
    expected = sign_link(secret, method, key, expires)
    return hmac.compare_digest(expected, signature)


def replica_count(nodes, configured=""):
    healthy = len(nodes)
    if healthy < 1:
        return 0
    try:
        wanted = int(configured) if configured else (2 if healthy >= 2 else 1)
    except ValueError as exc:
        raise ValueError("invalid replication") from exc
    if wanted < 1:
        raise ValueError("invalid replication")
    return min(wanted, healthy) if healthy >= 2 else 1


def select_replicas(nodes, key, replication="", now=None, ttl=120):
    now = time.time() if now is None else now
    healthy = []
    for node in nodes:
        if node.get("role") != "file_server" or node.get("revoked"):
            continue
        age = now - node.get("last_heartbeat", 0)
        if node.get("retry_at", 0) > now or age >= ttl:
            continue
        healthy.append(node)
    ranked = sorted(healthy, key=lambda n: hashlib.sha256(f"{key}:{n['node_id']}".encode()).hexdigest())
    return ranked[:replica_count(ranked, replication)]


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
    if "directory" in cfg:
        directory = cfg["directory"]
        if not directory or "\x00" in directory or directory.strip() != directory:
            raise ValueError("invalid directory")
    if cfg.get("allow_http_endpoint", "false") not in ("true", "false"):
        raise ValueError("invalid HTTP endpoint setting")
    if "replication" in cfg and (not cfg["replication"].isdigit() or int(cfg["replication"]) < 1):
        raise ValueError("invalid replication")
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
        allow_http = cfg["objects"] in ("s3", "r2") and cfg.get("allow_http_endpoint") == "true"
        scheme_ok = url.scheme == "https" or (allow_http and url.scheme == "http")
        if (not scheme_ok or not url.hostname or url.username is not None or url.path not in ("", "/")
                or url.query or url.fragment or re.search(r"[\s\\?#]", cfg["endpoint"])):
            raise ValueError("invalid endpoint")
    if cfg["objects"] in ("s3", "r2", "gcs"):
        if not re.fullmatch(r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]", cfg.get("bucket", "")):
            raise ValueError("invalid bucket")
        if cfg["objects"] != "gcs" and (not re.fullmatch("[a-z0-9-]+", cfg.get("region", "")) or not cfg.get("endpoint")):
            raise ValueError("missing region or endpoint")
    return cfg


class Storage:
    def __init__(self, root, config, nodes=None, secrets=None, ttl=120):
        self.state_dir = Path(root)
        self.config = validate_config(config)
        directory = self.config.get("directory")
        self.root = Path(directory) if directory else self.state_dir / "objects"
        if not self.root.is_absolute():
            self.root = (self.state_dir / self.root).resolve()
        self.nodes = nodes
        self.secrets = secrets if secrets is not None else {}
        self.ttl = ttl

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
            dialect = "mysql" if cfg.get("dialect") == "mysql" else "postgresql"
            # Hyperdrive bindings exist only on Workers. Connect to the database directly here.
            url = os.getenv("HYPERDRIVE_URL") or (os.environ["MYSQL_URL"] if dialect == "mysql" else "")
            if dialect == "mysql" and (rows := helper_query(url, sql, params)) is not None:
                return rows
            from sqlalchemy import create_engine
            from sqlalchemy.pool import NullPool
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

    def object_path(self, key):
        check_key(key)
        root = self.root.resolve()
        path = (root / key).resolve()
        if path != root and root not in path.parents:
            raise ValueError("invalid object request")
        return path

    def list_objects(self, prefix=""):
        if prefix:
            check_key(prefix.rstrip("/")) if prefix.rstrip("/") else None
        cfg = self.config
        if cfg["objects"] == "local":
            if not self.root.exists():
                return []
            keys = []
            for path in self.root.rglob("*"):
                if not path.is_file() or path.name.startswith(".tmp-"):
                    continue
                key = path.relative_to(self.root).as_posix()
                try:
                    check_key(key)
                except ValueError:
                    continue
                if not prefix or key == prefix or key.startswith(prefix.rstrip("/") + "/"):
                    keys.append(key)
            return sorted(keys)
        if cfg["objects"] == "node":
            keys = set()
            for node in self._file_nodes():
                try:
                    listed = self._node_request(node, "", method="LIST")
                    keys.update(listed if isinstance(listed, list) else [])
                except Exception:
                    self._backoff(node)
            return sorted(k for k in keys if not prefix or k == prefix or k.startswith(prefix.rstrip("/") + "/"))
        raise ValueError("listing is not available for this backend")

    def object(self, key, body=None, *, method=None):
        method = method or ("GET" if body is None else "PUT")
        if method == "LIST":
            return self.list_objects(key or "")
        check_key(key)
        if method not in ("PUT", "GET", "HEAD", "DELETE"):
            raise ValueError("invalid object request")
        if (method == "PUT") != isinstance(body, bytes):
            raise ValueError("invalid body")
        cfg = self.config
        if cfg["objects"] == "local":
            path = self.object_path(key)
            if method == "HEAD":
                return path.is_file()
            if method == "DELETE":
                path.unlink(missing_ok=True)
                return
            if method == "GET":
                return path.read_bytes()
            self._write_atomic(path, body)
            return
        if cfg["objects"] == "node":
            return self._node_object(key, method, body)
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
            access = os.environ[cfg["hmac_access_key_env"] if google else "S3_ACCESS_KEY_ID"]
            secret = os.environ[cfg["hmac_secret_env"] if google else "S3_SECRET_ACCESS_KEY"]
            region = "auto" if google else cfg["region"]
            session = None if google else os.getenv("S3_SESSION_TOKEN") or None
            env = dict(AWS_REGION=region, S3_ENDPOINT_URL=cfg["endpoint"].rstrip("/"), AWS_ACCESS_KEY_ID=access,
                       AWS_SECRET_ACCESS_KEY=secret, AWS_SESSION_TOKEN=session)
            if (result := helper_object("s3", method, cfg["bucket"], key, env, body)) is not None:
                return result
            import boto3
            from botocore.config import Config
            client = boto3.client("s3", endpoint_url=cfg["endpoint"], region_name=region, aws_access_key_id=access,
                                  aws_secret_access_key=secret, aws_session_token=session,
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

    def _write_atomic(self, path, body):
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".tmp-")
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(body)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp, path)
        except Exception:
            Path(tmp).unlink(missing_ok=True)
            raise

    def _fleet_nodes(self):
        if self.nodes is not None:
            return list(self.nodes.values()) if isinstance(self.nodes, dict) else list(self.nodes)
        path = self.state_dir / "fleet.json"
        if not path.exists():
            return []
        state = json.loads(path.read_text())
        self.secrets = self.secrets or state.get("file_secrets", {})
        return list(state.get("nodes", {}).values())

    def _file_nodes(self):
        return [n for n in self._fleet_nodes() if n.get("role") == "file_server"]

    def _backoff(self, node):
        node["retry_at"] = time.time() + 30

    def _node_secret(self, node):
        secret = self.secrets.get(node["node_id"])
        if not secret:
            path = self.state_dir / "fleet.json"
            if path.exists():
                secret = json.loads(path.read_text()).get("file_secrets", {}).get(node["node_id"])
        if not secret:
            raise ValueError("object store unavailable")
        return secret

    def _node_request(self, node, key, method="GET", body=None):
        secret = self._node_secret(node)
        expires = int(time.time()) + 60
        quoted = "/".join(quote(part, safe="") for part in key.split("/")) if key else ""
        path = "/objects/" + quoted if key else "/objects"
        url = node["endpoint_url"].rstrip("/") + path
        if method == "LIST":
            url = node["endpoint_url"].rstrip("/") + "/objects"
        link = f"{url}?exp={expires}&sig={sign_link(secret, method if method != 'LIST' else 'GET', key, expires)}"
        headers = {"Authorization": "Bearer " + secret, "User-Agent": "blasto-node"}
        req = urllib.request.Request(link, body, headers, method="GET" if method == "LIST" else method)
        try:
            with urllib.request.urlopen(req, timeout=10) as response:
                if method == "HEAD":
                    return True
                data = response.read()
                if method == "LIST":
                    return json.loads(data.decode() or "[]")
                return data if method == "GET" else True
        except urllib.error.HTTPError as exc:
            if method == "HEAD" and exc.code == 404:
                return False
            raise

    def _node_object(self, key, method, body):
        replicas = select_replicas(self._file_nodes(), key, self.config.get("replication", ""), ttl=self.ttl)
        if not replicas:
            raise ValueError("object store unavailable")
        if method == "PUT":
            written = 0
            for node in replicas:
                try:
                    self._node_request(node, key, "PUT", body)
                    written += 1
                except Exception:
                    self._backoff(node)
            if written < 1:
                raise ValueError("object store unavailable")
            return
        if method == "DELETE":
            for node in replicas:
                try:
                    self._node_request(node, key, "DELETE")
                except Exception:
                    self._backoff(node)
            return
        global READ_CURSOR
        order = replicas[READ_CURSOR % len(replicas):] + replicas[:READ_CURSOR % len(replicas)]
        READ_CURSOR += 1
        last = None
        for node in order:
            try:
                result = self._node_request(node, key, method)
                if method == "HEAD":
                    if result:
                        return True
                    continue
                return result
            except Exception as exc:
                last = exc
                self._backoff(node)
        if method == "HEAD":
            return False
        raise ValueError("object store unavailable") from last

    def catch_up(self, node_id):
        nodes = {n["node_id"]: n for n in self._file_nodes()}
        target = nodes.get(node_id)
        if not target or self.config["objects"] != "node":
            return
        keys = set()
        for node in nodes.values():
            if node["node_id"] == node_id:
                continue
            try:
                keys.update(self._node_request(node, "", method="LIST") or [])
            except Exception:
                self._backoff(node)
        try:
            present = set(self._node_request(target, "", method="LIST") or [])
        except Exception:
            self._backoff(target)
            return
        for key in keys - present:
            replicas = select_replicas(list(nodes.values()), key, self.config.get("replication", ""), ttl=self.ttl)
            if target not in replicas and target["node_id"] not in {n["node_id"] for n in replicas}:
                continue
            for node in replicas:
                if node["node_id"] == node_id:
                    continue
                try:
                    body = self._node_request(node, key, "GET")
                    self._node_request(target, key, "PUT", body)
                    break
                except Exception:
                    self._backoff(node)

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
        place = f"{cfg['endpoint']}/{cfg['bucket']}"
        if (result := helper_object("gcs", method, place, key, dict(STORAGE_TOKEN=token), body)) is not None:
            return result
        req = urllib.request.Request(f"{place}/{key}", body,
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
