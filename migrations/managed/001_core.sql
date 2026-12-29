-- Fresh managed Core only. Apply with a migration account. One schema per workspace.
-- The runtime may read the directory and advance revision. Only operators change placement.
CREATE TABLE IF NOT EXISTS blasto_workspace (
  slot TINYINT UNSIGNED NOT NULL PRIMARY KEY,
  workspace_id CHAR(36) NOT NULL,
  cluster_name VARCHAR(63) NOT NULL,
  serving TINYINT UNSIGNED NOT NULL DEFAULT 0,
  seat_limit SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  revision BIGINT UNSIGNED NOT NULL DEFAULT 0,
  CHECK (slot = 1), CHECK (serving IN (0,1))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS blasto_core_rows (
  collection VARCHAR(16) NOT NULL,
  row_key VARBINARY(2048) NOT NULL,
  seq BIGINT NOT NULL,
  payload LONGTEXT NOT NULL,
  PRIMARY KEY (collection, row_key),
  KEY replay (collection, seq)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS foreman_state (id VARCHAR(128) PRIMARY KEY, data LONGTEXT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS foreman_health (id VARCHAR(128) PRIMARY KEY, data LONGTEXT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS foreman_checkpoints (id VARCHAR(128) PRIMARY KEY, data LONGTEXT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
