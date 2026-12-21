-- Physically isolated anonymous retention & activation telemetry for WhaleNest (agent-telemetry/1, project_id = 'whale-nest').
-- Zero references or modifications to tavern_* tables.
-- Raw install_id UUIDs are never persisted; install_hash is HMAC-SHA256("whalenest:" + install_id, secret).

CREATE TABLE IF NOT EXISTS whalenest_installations (
  install_hash TEXT PRIMARY KEY,
  first_seen_day TEXT NOT NULL,
  last_seen_day TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  first_channel TEXT NOT NULL CHECK(first_channel IN ('stable', 'beta', 'canary', 'dev')),
  last_channel TEXT NOT NULL CHECK(last_channel IN ('stable', 'beta', 'canary', 'dev')),
  first_version TEXT NOT NULL,
  last_version TEXT NOT NULL,
  platform TEXT NOT NULL CHECK(platform IN ('clawnest', 'local')),
  first_received_at INTEGER NOT NULL,
  last_received_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS whalenest_installations_first_seen
  ON whalenest_installations(first_seen_day, first_channel, first_version, platform);

CREATE INDEX IF NOT EXISTS whalenest_installations_last_seen
  ON whalenest_installations(last_seen_day, last_channel, last_version, platform);

CREATE TABLE IF NOT EXISTS whalenest_daily_rollups (
  install_hash TEXT NOT NULL,
  day TEXT NOT NULL,
  channel TEXT NOT NULL CHECK(channel IN ('stable', 'beta', 'canary', 'dev')),
  version TEXT NOT NULL,
  platform TEXT NOT NULL CHECK(platform IN ('clawnest', 'local')),
  sent_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  boot_ok INTEGER NOT NULL DEFAULT 0,
  boot_fail INTEGER NOT NULL DEFAULT 0,
  setup_ready INTEGER NOT NULL DEFAULT 0,
  user_turns_total INTEGER NOT NULL DEFAULT 0,
  user_turns_ok INTEGER NOT NULL DEFAULT 0,
  err_4xx INTEGER NOT NULL DEFAULT 0,
  err_5xx INTEGER NOT NULL DEFAULT 0,
  aborted INTEGER NOT NULL DEFAULT 0,
  dur_gt30s INTEGER NOT NULL DEFAULT 0,
  ttfb_p50_ms INTEGER NOT NULL DEFAULT 0,
  ttfb_p95_ms INTEGER NOT NULL DEFAULT 0,
  clawchat_user_turns INTEGER NOT NULL DEFAULT 0,
  qq_user_turns INTEGER NOT NULL DEFAULT 0,
  qq_group_turns INTEGER NOT NULL DEFAULT 0,
  qq_bind_ok INTEGER NOT NULL DEFAULT 0,
  qq_reconnect INTEGER NOT NULL DEFAULT 0,
  proactive_sent INTEGER NOT NULL DEFAULT 0,
  proactive_replied INTEGER NOT NULL DEFAULT 0,
  diary_written INTEGER NOT NULL DEFAULT 0,
  voice_msg_ok INTEGER NOT NULL DEFAULT 0,
  voice_msg_fail INTEGER NOT NULL DEFAULT 0,
  voice_call_ok INTEGER NOT NULL DEFAULT 0,
  voice_call_fail INTEGER NOT NULL DEFAULT 0,
  song_ok INTEGER NOT NULL DEFAULT 0,
  song_fail INTEGER NOT NULL DEFAULT 0,
  image_ok INTEGER NOT NULL DEFAULT 0,
  image_fail INTEGER NOT NULL DEFAULT 0,
  snapshot_carrier_mode TEXT CHECK(snapshot_carrier_mode IS NULL OR snapshot_carrier_mode IN ('clawchat_only', 'qq_only', 'both')),
  snapshot_persona_mode TEXT CHECK(snapshot_persona_mode IS NULL OR snapshot_persona_mode IN ('default', 'custom')),
  snapshot_proactive_enabled TEXT CHECK(snapshot_proactive_enabled IS NULL OR snapshot_proactive_enabled IN ('on', 'off')),
  snapshot_qq_linked TEXT CHECK(snapshot_qq_linked IS NULL OR snapshot_qq_linked IN ('yes', 'no')),
  PRIMARY KEY (install_hash, day)
);

CREATE INDEX IF NOT EXISTS whalenest_daily_rollups_day
  ON whalenest_daily_rollups(day, channel, version, platform);

CREATE INDEX IF NOT EXISTS whalenest_daily_rollups_day_active
  ON whalenest_daily_rollups(day, install_hash)
  WHERE user_turns_ok >= 1;

CREATE TABLE IF NOT EXISTS whalenest_internal_installs (
  install_hash TEXT PRIMARY KEY,
  marked_at INTEGER NOT NULL
);
