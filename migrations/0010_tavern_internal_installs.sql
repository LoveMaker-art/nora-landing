-- Registry of internal / creator test-machine install_hash values.
-- Populated idempotently via POST /api/tavern/admin/internal-installs (from CLAWNEST_INSTANCE_ID
-- deterministic UUID derivation or historical install_hash values) and excluded by default in GET /api/tavern/stats.

CREATE TABLE IF NOT EXISTS tavern_internal_installs (
  install_hash TEXT PRIMARY KEY,
  marked_at INTEGER NOT NULL
);
