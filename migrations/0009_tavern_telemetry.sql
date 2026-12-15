-- Lightweight anonymous retention & activation telemetry for Nora Tavern (tavern-telemetry/1).
-- Raw install_id UUIDs are never persisted; install_hash is HMAC-SHA256("tavern:" + install_id, secret).

CREATE TABLE IF NOT EXISTS tavern_installations (
  install_hash TEXT PRIMARY KEY,
  first_seen_day TEXT NOT NULL,
  last_seen_day TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  first_channel TEXT NOT NULL CHECK(first_channel IN ('beta', 'stable')),
  last_channel TEXT NOT NULL CHECK(last_channel IN ('beta', 'stable')),
  first_version TEXT NOT NULL,
  last_version TEXT NOT NULL,
  last_st_version TEXT NOT NULL,
  platform TEXT NOT NULL CHECK(platform IN ('clawnest', 'local', 'unknown')),
  first_received_at INTEGER NOT NULL,
  last_received_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS tavern_installations_first_seen
  ON tavern_installations(first_seen_day, first_channel, first_version);

CREATE INDEX IF NOT EXISTS tavern_installations_last_seen
  ON tavern_installations(last_seen_day, last_channel, last_version);

CREATE TABLE IF NOT EXISTS tavern_daily_rollups (
  install_hash TEXT NOT NULL,
  day TEXT NOT NULL,
  channel TEXT NOT NULL CHECK(channel IN ('beta', 'stable')),
  version TEXT NOT NULL,
  st_version TEXT NOT NULL,
  platform TEXT NOT NULL CHECK(platform IN ('clawnest', 'local', 'unknown')),
  primary_device TEXT NOT NULL CHECK(primary_device IN ('ios', 'android', 'desktop', 'unknown')),
  sent_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  boot_opens INTEGER NOT NULL DEFAULT 0,
  boot_ready_count INTEGER NOT NULL DEFAULT 0,
  boot_bounce_count INTEGER NOT NULL DEFAULT 0,
  boot_sw_cached_count INTEGER NOT NULL DEFAULT 0,
  boot_ready_ms_p50 INTEGER,
  boot_ready_ms_p95 INTEGER,
  boot_device_ios INTEGER NOT NULL DEFAULT 0,
  boot_device_android INTEGER NOT NULL DEFAULT 0,
  boot_device_desktop INTEGER NOT NULL DEFAULT 0,
  boot_device_unknown INTEGER NOT NULL DEFAULT 0,
  api_setup_attempts INTEGER NOT NULL DEFAULT 0,
  api_setup_ok INTEGER NOT NULL DEFAULT 0,
  api_setup_fail INTEGER NOT NULL DEFAULT 0,
  card_import_web_ui_ok INTEGER NOT NULL DEFAULT 0,
  card_import_web_ui_fail INTEGER NOT NULL DEFAULT 0,
  card_import_nora_mcp_ok INTEGER NOT NULL DEFAULT 0,
  card_import_nora_mcp_fail INTEGER NOT NULL DEFAULT 0,
  card_import_err_compressed_photo INTEGER NOT NULL DEFAULT 0,
  card_import_err_invalid_format INTEGER NOT NULL DEFAULT 0,
  card_import_err_other INTEGER NOT NULL DEFAULT 0,
  chat_total INTEGER NOT NULL DEFAULT 0,
  chat_ok_count INTEGER NOT NULL DEFAULT 0,
  chat_err_4xx INTEGER NOT NULL DEFAULT 0,
  chat_err_5xx INTEGER NOT NULL DEFAULT 0,
  chat_aborted_count INTEGER NOT NULL DEFAULT 0,
  chat_stream_count INTEGER NOT NULL DEFAULT 0,
  chat_non_stream_count INTEGER NOT NULL DEFAULT 0,
  chat_dur_lt10s INTEGER NOT NULL DEFAULT 0,
  chat_dur_s10_30 INTEGER NOT NULL DEFAULT 0,
  chat_dur_s30_60 INTEGER NOT NULL DEFAULT 0,
  chat_dur_s60_120 INTEGER NOT NULL DEFAULT 0,
  chat_dur_gt120s INTEGER NOT NULL DEFAULT 0,
  chat_ttfb_p50_ms INTEGER,
  chat_ttfb_p95_ms INTEGER,
  asset_char_bucket TEXT CHECK(asset_char_bucket IS NULL OR asset_char_bucket IN ('0', '1', '2-5', '6+')),
  asset_worldbook_bucket TEXT CHECK(asset_worldbook_bucket IS NULL OR asset_worldbook_bucket IN ('0', '1+')),
  asset_preset_bucket TEXT CHECK(asset_preset_bucket IS NULL OR asset_preset_bucket IN ('0', '1+')),
  asset_max_turns_bucket TEXT CHECK(asset_max_turns_bucket IS NULL OR asset_max_turns_bucket IN ('0', '1-9', '10-49', '50+')),
  mcp_card_search_ok INTEGER NOT NULL DEFAULT 0,
  mcp_card_search_fail INTEGER NOT NULL DEFAULT 0,
  mcp_card_import_ok INTEGER NOT NULL DEFAULT 0,
  mcp_card_import_fail INTEGER NOT NULL DEFAULT 0,
  mcp_ext_install_ok INTEGER NOT NULL DEFAULT 0,
  mcp_ext_install_fail INTEGER NOT NULL DEFAULT 0,
  mcp_chat_companion_ok INTEGER NOT NULL DEFAULT 0,
  mcp_config_help_ok INTEGER NOT NULL DEFAULT 0,
  mcp_config_help_fail INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (install_hash, day)
);

CREATE INDEX IF NOT EXISTS tavern_daily_rollups_day
  ON tavern_daily_rollups(day, channel, version);

CREATE INDEX IF NOT EXISTS tavern_daily_rollups_day_active
  ON tavern_daily_rollups(day, install_hash)
  WHERE chat_ok_count >= 1;

CREATE INDEX IF NOT EXISTS tavern_daily_rollups_day_device
  ON tavern_daily_rollups(day, primary_device);
