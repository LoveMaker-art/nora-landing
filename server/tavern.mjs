import contract from './tavern-contract.json' with { type: 'json' };

const DAY = 86400000;
const TZ_OFFSET = 8 * 3600000;
const enc = new TextEncoder();

const UUID_RE = new RegExp(contract.patterns.install_id, 'i');
const INSTALL_HASH_RE = /^[0-9a-f]{64}$/i;
const MAX_ADMIN_BODY_BYTES = 65536;
const MAX_INTERNAL_MARK_ITEMS = 2000;
const DAY_RE = new RegExp(contract.patterns.day);
const VERSION_RE = new RegExp(contract.patterns.version);
const ST_VERSION_RE = new RegExp(contract.patterns.st_version);

const CHANNELS = new Set(contract.channels);
const PLATFORMS = new Set(contract.platforms);
const ASSET_BUCKETS = {
  char_bucket: new Set(contract.assetBuckets.char_bucket),
  worldbook_bucket: new Set(contract.assetBuckets.worldbook_bucket),
  preset_bucket: new Set(contract.assetBuckets.preset_bucket),
  max_turns_bucket: new Set(contract.assetBuckets.max_turns_bucket),
};

const MAX_BYTES = contract.maxBytes;
const MAX_COUNT = contract.limits.maxCount;
const MAX_DURATION_MS = contract.limits.maxDurationMs;

const json = (value, status = 200, headers = {}) =>
  new Response(JSON.stringify(value), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...headers,
    },
  });

export function shanghaiDate(ms) {
  return new Date(ms + TZ_OFFSET).toISOString().slice(0, 10);
}

export function shanghaiDateMs(day) {
  if (typeof day !== 'string' || !DAY_RE.test(day)) return NaN;
  const ms = Date.parse(`${day}T00:00:00+08:00`);
  return Number.isFinite(ms) && shanghaiDate(ms) === day ? ms : NaN;
}

function exactKeys(value, expected) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every(key => Object.hasOwn(value, key));
}

const isCount = value => Number.isSafeInteger(value) && value >= 0 && value <= MAX_COUNT;
const isNullableMs = value =>
  value === null || (Number.isSafeInteger(value) && value >= 0 && value <= MAX_DURATION_MS);

function allCounts(obj, fields) {
  return exactKeys(obj, fields) && fields.every(key => isCount(obj[key]));
}

export function primaryDevice(counts) {
  const ios = counts.ios || 0;
  const android = counts.android || 0;
  const desktop = counts.desktop || 0;
  const unknown = counts.unknown || 0;
  if (ios === 0 && android === 0 && desktop === 0 && unknown === 0) return 'unknown';
  if (ios >= android && ios >= desktop && ios >= unknown && ios > 0) return 'ios';
  if (android >= ios && android >= desktop && android >= unknown && android > 0) return 'android';
  if (desktop >= ios && desktop >= android && desktop >= unknown && desktop > 0) return 'desktop';
  return 'unknown';
}

export function validTavernEvent(payload, now = Date.now()) {
  if (!exactKeys(payload, contract.fields.root)) return false;
  if (payload.schema !== contract.schema) return false;
  if (typeof payload.install_id !== 'string' || !UUID_RE.test(payload.install_id)) return false;

  const dayMs = shanghaiDateMs(payload.day);
  const todayMs = shanghaiDateMs(shanghaiDate(now));
  if (
    !Number.isFinite(dayMs) ||
    !Number.isFinite(todayMs) ||
    dayMs < todayMs - contract.dayWindow.pastDays * DAY ||
    dayMs > todayMs + contract.dayWindow.futureDays * DAY
  ) {
    return false;
  }

  if (!CHANNELS.has(payload.channel)) return false;
  if (typeof payload.version !== 'string' || !VERSION_RE.test(payload.version)) return false;
  if (typeof payload.st_version !== 'string' || !ST_VERSION_RE.test(payload.st_version)) return false;
  if (!PLATFORMS.has(payload.platform)) return false;

  if (
    !Number.isSafeInteger(payload.sent_at) ||
    payload.sent_at < now - contract.sentAtWindowMs.pastMs ||
    payload.sent_at > now + contract.sentAtWindowMs.futureMs
  ) {
    return false;
  }

  const boot = payload.st_boot;
  if (!exactKeys(boot, contract.fields.st_boot)) return false;
  if (
    !isCount(boot.opens) ||
    !isCount(boot.ready_count) ||
    !isCount(boot.bounce_count) ||
    !isCount(boot.sw_cached_count) ||
    !isNullableMs(boot.ready_ms_p50) ||
    !isNullableMs(boot.ready_ms_p95) ||
    !allCounts(boot.device_counts, contract.fields.device_counts)
  ) {
    return false;
  }

  if (!allCounts(payload.st_api_setup, contract.fields.st_api_setup)) return false;
  if (!allCounts(payload.st_card_import, contract.fields.st_card_import)) return false;

  const chat = payload.st_chat_turn;
  if (!exactKeys(chat, contract.fields.st_chat_turn)) return false;
  for (const key of contract.fields.st_chat_turn) {
    if (key === 'ttfb_p50_ms' || key === 'ttfb_p95_ms') {
      if (!isNullableMs(chat[key])) return false;
    } else if (!isCount(chat[key])) {
      return false;
    }
  }

  const snap = payload.st_asset_snapshot;
  if (snap !== null) {
    if (!exactKeys(snap, contract.fields.st_asset_snapshot)) return false;
    for (const key of contract.fields.st_asset_snapshot) {
      if (typeof snap[key] !== 'string' || !ASSET_BUCKETS[key].has(snap[key])) return false;
    }
  }

  if (!allCounts(payload.nora_mcp_assist, contract.fields.nora_mcp_assist)) return false;

  return true;
}

async function defaultHash(id, secret) {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const bytes = await crypto.subtle.sign('HMAC', key, enc.encode(id));
  return Array.from(new Uint8Array(bytes), v => v.toString(16).padStart(2, '0')).join('');
}

async function readBody(request, maxBytes = MAX_BYTES) {
  if (!request.body) throw Error('body');
  const reader = request.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.length;
      if (length > maxBytes) {
        await reader.cancel();
        throw Error('size');
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

const UPSERT_INSTALLATION_SQL = `
INSERT INTO tavern_installations (
  install_hash, first_seen_day, last_seen_day, first_seen_at, last_seen_at,
  first_channel, last_channel, first_version, last_version, last_st_version,
  platform, first_received_at, last_received_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(install_hash) DO UPDATE SET
  first_seen_day = MIN(tavern_installations.first_seen_day, excluded.first_seen_day),
  last_seen_day = MAX(tavern_installations.last_seen_day, excluded.last_seen_day),
  first_seen_at = MIN(tavern_installations.first_seen_at, excluded.first_seen_at),
  last_seen_at = MAX(tavern_installations.last_seen_at, excluded.last_seen_at),
  first_channel = CASE
    WHEN excluded.first_seen_day < tavern_installations.first_seen_day
      OR (excluded.first_seen_day = tavern_installations.first_seen_day AND excluded.first_seen_at < tavern_installations.first_seen_at)
    THEN excluded.first_channel ELSE tavern_installations.first_channel END,
  first_version = CASE
    WHEN excluded.first_seen_day < tavern_installations.first_seen_day
      OR (excluded.first_seen_day = tavern_installations.first_seen_day AND excluded.first_seen_at < tavern_installations.first_seen_at)
    THEN excluded.first_version ELSE tavern_installations.first_version END,
  last_channel = CASE
    WHEN excluded.last_seen_day > tavern_installations.last_seen_day
      OR (excluded.last_seen_day = tavern_installations.last_seen_day AND excluded.last_seen_at >= tavern_installations.last_seen_at)
    THEN excluded.last_channel ELSE tavern_installations.last_channel END,
  last_version = CASE
    WHEN excluded.last_seen_day > tavern_installations.last_seen_day
      OR (excluded.last_seen_day = tavern_installations.last_seen_day AND excluded.last_seen_at >= tavern_installations.last_seen_at)
    THEN excluded.last_version ELSE tavern_installations.last_version END,
  last_st_version = CASE
    WHEN excluded.last_seen_day > tavern_installations.last_seen_day
      OR (excluded.last_seen_day = tavern_installations.last_seen_day AND excluded.last_seen_at >= tavern_installations.last_seen_at)
    THEN excluded.last_st_version ELSE tavern_installations.last_st_version END,
  platform = CASE
    WHEN excluded.last_seen_day > tavern_installations.last_seen_day
      OR (excluded.last_seen_day = tavern_installations.last_seen_day AND excluded.last_seen_at >= tavern_installations.last_seen_at)
    THEN excluded.platform ELSE tavern_installations.platform END,
  first_received_at = MIN(tavern_installations.first_received_at, excluded.first_received_at),
  last_received_at = MAX(tavern_installations.last_received_at, excluded.last_received_at)
`;

const UPSERT_ROLLUP_SQL = `
INSERT INTO tavern_daily_rollups (
  install_hash, day, channel, version, st_version, platform, primary_device, sent_at, received_at,
  boot_opens, boot_ready_count, boot_bounce_count, boot_sw_cached_count, boot_ready_ms_p50, boot_ready_ms_p95,
  boot_device_ios, boot_device_android, boot_device_desktop, boot_device_unknown,
  api_setup_attempts, api_setup_ok, api_setup_fail,
  card_import_web_ui_ok, card_import_web_ui_fail, card_import_nora_mcp_ok, card_import_nora_mcp_fail,
  card_import_err_compressed_photo, card_import_err_invalid_format, card_import_err_other,
  chat_total, chat_ok_count, chat_err_4xx, chat_err_5xx, chat_aborted_count, chat_stream_count, chat_non_stream_count,
  chat_dur_lt10s, chat_dur_s10_30, chat_dur_s30_60, chat_dur_s60_120, chat_dur_gt120s, chat_ttfb_p50_ms, chat_ttfb_p95_ms,
  asset_char_bucket, asset_worldbook_bucket, asset_preset_bucket, asset_max_turns_bucket,
  mcp_card_search_ok, mcp_card_search_fail, mcp_card_import_ok, mcp_card_import_fail,
  mcp_ext_install_ok, mcp_ext_install_fail, mcp_chat_companion_ok, mcp_config_help_ok, mcp_config_help_fail
) VALUES (
  ?, ?, ?, ?, ?, ?, ?, ?, ?,
  ?, ?, ?, ?, ?, ?,
  ?, ?, ?, ?,
  ?, ?, ?,
  ?, ?, ?, ?,
  ?, ?, ?,
  ?, ?, ?, ?, ?, ?, ?,
  ?, ?, ?, ?, ?, ?, ?,
  ?, ?, ?, ?,
  ?, ?, ?, ?,
  ?, ?, ?, ?, ?
)
ON CONFLICT(install_hash, day) DO UPDATE SET
  channel = CASE WHEN excluded.sent_at >= tavern_daily_rollups.sent_at THEN excluded.channel ELSE tavern_daily_rollups.channel END,
  version = CASE WHEN excluded.sent_at >= tavern_daily_rollups.sent_at THEN excluded.version ELSE tavern_daily_rollups.version END,
  st_version = CASE WHEN excluded.sent_at >= tavern_daily_rollups.sent_at THEN excluded.st_version ELSE tavern_daily_rollups.st_version END,
  platform = CASE WHEN excluded.sent_at >= tavern_daily_rollups.sent_at THEN excluded.platform ELSE tavern_daily_rollups.platform END,
  primary_device = CASE
    WHEN MAX(tavern_daily_rollups.boot_device_ios, excluded.boot_device_ios) = 0
      AND MAX(tavern_daily_rollups.boot_device_android, excluded.boot_device_android) = 0
      AND MAX(tavern_daily_rollups.boot_device_desktop, excluded.boot_device_desktop) = 0
      AND MAX(tavern_daily_rollups.boot_device_unknown, excluded.boot_device_unknown) = 0
      THEN 'unknown'
    WHEN MAX(tavern_daily_rollups.boot_device_ios, excluded.boot_device_ios) >= MAX(tavern_daily_rollups.boot_device_android, excluded.boot_device_android)
      AND MAX(tavern_daily_rollups.boot_device_ios, excluded.boot_device_ios) >= MAX(tavern_daily_rollups.boot_device_desktop, excluded.boot_device_desktop)
      AND MAX(tavern_daily_rollups.boot_device_ios, excluded.boot_device_ios) >= MAX(tavern_daily_rollups.boot_device_unknown, excluded.boot_device_unknown)
      AND MAX(tavern_daily_rollups.boot_device_ios, excluded.boot_device_ios) > 0
      THEN 'ios'
    WHEN MAX(tavern_daily_rollups.boot_device_android, excluded.boot_device_android) >= MAX(tavern_daily_rollups.boot_device_ios, excluded.boot_device_ios)
      AND MAX(tavern_daily_rollups.boot_device_android, excluded.boot_device_android) >= MAX(tavern_daily_rollups.boot_device_desktop, excluded.boot_device_desktop)
      AND MAX(tavern_daily_rollups.boot_device_android, excluded.boot_device_android) >= MAX(tavern_daily_rollups.boot_device_unknown, excluded.boot_device_unknown)
      AND MAX(tavern_daily_rollups.boot_device_android, excluded.boot_device_android) > 0
      THEN 'android'
    WHEN MAX(tavern_daily_rollups.boot_device_desktop, excluded.boot_device_desktop) >= MAX(tavern_daily_rollups.boot_device_ios, excluded.boot_device_ios)
      AND MAX(tavern_daily_rollups.boot_device_desktop, excluded.boot_device_desktop) >= MAX(tavern_daily_rollups.boot_device_android, excluded.boot_device_android)
      AND MAX(tavern_daily_rollups.boot_device_desktop, excluded.boot_device_desktop) >= MAX(tavern_daily_rollups.boot_device_unknown, excluded.boot_device_unknown)
      AND MAX(tavern_daily_rollups.boot_device_desktop, excluded.boot_device_desktop) > 0
      THEN 'desktop'
    ELSE 'unknown'
  END,
  boot_opens = MAX(tavern_daily_rollups.boot_opens, excluded.boot_opens),
  boot_ready_count = MAX(tavern_daily_rollups.boot_ready_count, excluded.boot_ready_count),
  boot_bounce_count = MAX(tavern_daily_rollups.boot_bounce_count, excluded.boot_bounce_count),
  boot_sw_cached_count = MAX(tavern_daily_rollups.boot_sw_cached_count, excluded.boot_sw_cached_count),
  boot_ready_ms_p50 = CASE
    WHEN excluded.boot_ready_ms_p50 IS NOT NULL AND (tavern_daily_rollups.boot_ready_ms_p50 IS NULL OR excluded.sent_at >= tavern_daily_rollups.sent_at)
    THEN excluded.boot_ready_ms_p50 ELSE tavern_daily_rollups.boot_ready_ms_p50 END,
  boot_ready_ms_p95 = CASE
    WHEN excluded.boot_ready_ms_p95 IS NOT NULL AND (tavern_daily_rollups.boot_ready_ms_p95 IS NULL OR excluded.sent_at >= tavern_daily_rollups.sent_at)
    THEN excluded.boot_ready_ms_p95 ELSE tavern_daily_rollups.boot_ready_ms_p95 END,
  boot_device_ios = MAX(tavern_daily_rollups.boot_device_ios, excluded.boot_device_ios),
  boot_device_android = MAX(tavern_daily_rollups.boot_device_android, excluded.boot_device_android),
  boot_device_desktop = MAX(tavern_daily_rollups.boot_device_desktop, excluded.boot_device_desktop),
  boot_device_unknown = MAX(tavern_daily_rollups.boot_device_unknown, excluded.boot_device_unknown),
  api_setup_attempts = MAX(tavern_daily_rollups.api_setup_attempts, excluded.api_setup_attempts),
  api_setup_ok = MAX(tavern_daily_rollups.api_setup_ok, excluded.api_setup_ok),
  api_setup_fail = MAX(tavern_daily_rollups.api_setup_fail, excluded.api_setup_fail),
  card_import_web_ui_ok = MAX(tavern_daily_rollups.card_import_web_ui_ok, excluded.card_import_web_ui_ok),
  card_import_web_ui_fail = MAX(tavern_daily_rollups.card_import_web_ui_fail, excluded.card_import_web_ui_fail),
  card_import_nora_mcp_ok = MAX(tavern_daily_rollups.card_import_nora_mcp_ok, excluded.card_import_nora_mcp_ok),
  card_import_nora_mcp_fail = MAX(tavern_daily_rollups.card_import_nora_mcp_fail, excluded.card_import_nora_mcp_fail),
  card_import_err_compressed_photo = MAX(tavern_daily_rollups.card_import_err_compressed_photo, excluded.card_import_err_compressed_photo),
  card_import_err_invalid_format = MAX(tavern_daily_rollups.card_import_err_invalid_format, excluded.card_import_err_invalid_format),
  card_import_err_other = MAX(tavern_daily_rollups.card_import_err_other, excluded.card_import_err_other),
  chat_total = MAX(tavern_daily_rollups.chat_total, excluded.chat_total),
  chat_ok_count = MAX(tavern_daily_rollups.chat_ok_count, excluded.chat_ok_count),
  chat_err_4xx = MAX(tavern_daily_rollups.chat_err_4xx, excluded.chat_err_4xx),
  chat_err_5xx = MAX(tavern_daily_rollups.chat_err_5xx, excluded.chat_err_5xx),
  chat_aborted_count = MAX(tavern_daily_rollups.chat_aborted_count, excluded.chat_aborted_count),
  chat_stream_count = MAX(tavern_daily_rollups.chat_stream_count, excluded.chat_stream_count),
  chat_non_stream_count = MAX(tavern_daily_rollups.chat_non_stream_count, excluded.chat_non_stream_count),
  chat_dur_lt10s = MAX(tavern_daily_rollups.chat_dur_lt10s, excluded.chat_dur_lt10s),
  chat_dur_s10_30 = MAX(tavern_daily_rollups.chat_dur_s10_30, excluded.chat_dur_s10_30),
  chat_dur_s30_60 = MAX(tavern_daily_rollups.chat_dur_s30_60, excluded.chat_dur_s30_60),
  chat_dur_s60_120 = MAX(tavern_daily_rollups.chat_dur_s60_120, excluded.chat_dur_s60_120),
  chat_dur_gt120s = MAX(tavern_daily_rollups.chat_dur_gt120s, excluded.chat_dur_gt120s),
  chat_ttfb_p50_ms = CASE
    WHEN excluded.chat_ttfb_p50_ms IS NOT NULL AND (tavern_daily_rollups.chat_ttfb_p50_ms IS NULL OR excluded.sent_at >= tavern_daily_rollups.sent_at)
    THEN excluded.chat_ttfb_p50_ms ELSE tavern_daily_rollups.chat_ttfb_p50_ms END,
  chat_ttfb_p95_ms = CASE
    WHEN excluded.chat_ttfb_p95_ms IS NOT NULL AND (tavern_daily_rollups.chat_ttfb_p95_ms IS NULL OR excluded.sent_at >= tavern_daily_rollups.sent_at)
    THEN excluded.chat_ttfb_p95_ms ELSE tavern_daily_rollups.chat_ttfb_p95_ms END,
  asset_char_bucket = CASE
    WHEN excluded.asset_char_bucket IS NOT NULL AND (tavern_daily_rollups.asset_char_bucket IS NULL OR excluded.sent_at >= tavern_daily_rollups.sent_at)
    THEN excluded.asset_char_bucket ELSE tavern_daily_rollups.asset_char_bucket END,
  asset_worldbook_bucket = CASE
    WHEN excluded.asset_worldbook_bucket IS NOT NULL AND (tavern_daily_rollups.asset_worldbook_bucket IS NULL OR excluded.sent_at >= tavern_daily_rollups.sent_at)
    THEN excluded.asset_worldbook_bucket ELSE tavern_daily_rollups.asset_worldbook_bucket END,
  asset_preset_bucket = CASE
    WHEN excluded.asset_preset_bucket IS NOT NULL AND (tavern_daily_rollups.asset_preset_bucket IS NULL OR excluded.sent_at >= tavern_daily_rollups.sent_at)
    THEN excluded.asset_preset_bucket ELSE tavern_daily_rollups.asset_preset_bucket END,
  asset_max_turns_bucket = CASE
    WHEN excluded.asset_max_turns_bucket IS NOT NULL AND (tavern_daily_rollups.asset_max_turns_bucket IS NULL OR excluded.sent_at >= tavern_daily_rollups.sent_at)
    THEN excluded.asset_max_turns_bucket ELSE tavern_daily_rollups.asset_max_turns_bucket END,
  mcp_card_search_ok = MAX(tavern_daily_rollups.mcp_card_search_ok, excluded.mcp_card_search_ok),
  mcp_card_search_fail = MAX(tavern_daily_rollups.mcp_card_search_fail, excluded.mcp_card_search_fail),
  mcp_card_import_ok = MAX(tavern_daily_rollups.mcp_card_import_ok, excluded.mcp_card_import_ok),
  mcp_card_import_fail = MAX(tavern_daily_rollups.mcp_card_import_fail, excluded.mcp_card_import_fail),
  mcp_ext_install_ok = MAX(tavern_daily_rollups.mcp_ext_install_ok, excluded.mcp_ext_install_ok),
  mcp_ext_install_fail = MAX(tavern_daily_rollups.mcp_ext_install_fail, excluded.mcp_ext_install_fail),
  mcp_chat_companion_ok = MAX(tavern_daily_rollups.mcp_chat_companion_ok, excluded.mcp_chat_companion_ok),
  mcp_config_help_ok = MAX(tavern_daily_rollups.mcp_config_help_ok, excluded.mcp_config_help_ok),
  mcp_config_help_fail = MAX(tavern_daily_rollups.mcp_config_help_fail, excluded.mcp_config_help_fail),
  sent_at = MAX(tavern_daily_rollups.sent_at, excluded.sent_at),
  received_at = MAX(tavern_daily_rollups.received_at, excluded.received_at)
`;

export async function collectTavern(request, env, hash = defaultHash, now = Date.now()) {
  const ip = request.headers.get('CF-Connecting-IP');
  if (
    ip &&
    env.LAUNCHER_RATE_LIMITER &&
    !(await env.LAUNCHER_RATE_LIMITER.limit({ key: `tavern:${ip}` })).success
  ) {
    return json({ error: 'rate_limited' }, 429, { 'Retry-After': '60' });
  }
  if (env.TAVERN_TELEMETRY_PAUSED === 'true' || env.TAVERN_TELEMETRY_PAUSED === '1') {
    return json({ accepted: false, paused: true, retry_after_seconds: 3600 }, 202);
  }
  if (!env.DB || !env.VISITOR_HASH_SECRET) {
    return json({ error: 'not_configured' }, 503);
  }

  let data;
  try {
    data = await readBody(request);
  } catch (err) {
    return json({ error: err.message === 'size' ? 'payload_too_large' : 'invalid_body' }, err.message === 'size' ? 413 : 400);
  }

  if (!validTavernEvent(data, now)) {
    return json({ error: 'invalid_payload' }, 400);
  }

  const installHash = await hash(`tavern:${data.install_id.toLowerCase()}`, env.VISITOR_HASH_SECRET);
  const clampedSentAt = Math.min(data.sent_at, now);
  const boot = data.st_boot;
  const api = data.st_api_setup;
  const card = data.st_card_import;
  const chat = data.st_chat_turn;
  const snap = data.st_asset_snapshot;
  const mcp = data.nora_mcp_assist;
  const device = primaryDevice(boot.device_counts);

  const installStmt = env.DB.prepare(UPSERT_INSTALLATION_SQL).bind(
    installHash,
    data.day,
    data.day,
    clampedSentAt,
    clampedSentAt,
    data.channel,
    data.channel,
    data.version,
    data.version,
    data.st_version,
    data.platform,
    now,
    now,
  );

  const rollupStmt = env.DB.prepare(UPSERT_ROLLUP_SQL).bind(
    installHash,
    data.day,
    data.channel,
    data.version,
    data.st_version,
    data.platform,
    device,
    clampedSentAt,
    now,
    boot.opens,
    boot.ready_count,
    boot.bounce_count,
    boot.sw_cached_count,
    boot.ready_ms_p50,
    boot.ready_ms_p95,
    boot.device_counts.ios,
    boot.device_counts.android,
    boot.device_counts.desktop,
    boot.device_counts.unknown,
    api.attempts,
    api.ok_count,
    api.fail_count,
    card.web_ui_ok,
    card.web_ui_fail,
    card.nora_mcp_ok,
    card.nora_mcp_fail,
    card.err_compressed_photo,
    card.err_invalid_format,
    card.err_other,
    chat.total,
    chat.ok_count,
    chat.err_4xx,
    chat.err_5xx,
    chat.aborted_count,
    chat.stream_count,
    chat.non_stream_count,
    chat.dur_lt10s,
    chat.dur_s10_30,
    chat.dur_s30_60,
    chat.dur_s60_120,
    chat.dur_gt120s,
    chat.ttfb_p50_ms,
    chat.ttfb_p95_ms,
    snap ? snap.char_bucket : null,
    snap ? snap.worldbook_bucket : null,
    snap ? snap.preset_bucket : null,
    snap ? snap.max_turns_bucket : null,
    mcp.card_search_ok,
    mcp.card_search_fail,
    mcp.card_import_ok,
    mcp.card_import_fail,
    mcp.ext_install_ok,
    mcp.ext_install_fail,
    mcp.chat_companion_ok,
    mcp.config_help_ok,
    mcp.config_help_fail,
  );

  if (typeof env.DB.batch === 'function') {
    await env.DB.batch([installStmt, rollupStmt]);
  } else {
    await installStmt.run();
    await rollupStmt.run();
  }

  return json({ accepted: true }, 202);
}

export async function markInternalInstalls(request, env, hash = defaultHash, now = Date.now()) {
  if (!env.DB || !env.VISITOR_HASH_SECRET) {
    return json({ error: 'not_configured' }, 503);
  }

  let data;
  try {
    data = await readBody(request, MAX_ADMIN_BODY_BYTES);
  } catch (err) {
    return json(
      { error: err.message === 'size' ? 'payload_too_large' : 'invalid_body' },
      err.message === 'size' ? 413 : 400,
    );
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return json({ error: 'invalid_payload' }, 400);
  }
  for (const key of Object.keys(data)) {
    if (key !== 'install_ids' && key !== 'install_hashes') {
      return json({ error: 'invalid_payload' }, 400);
    }
  }

  const rawIds = data.install_ids === undefined ? [] : data.install_ids;
  const rawHashes = data.install_hashes === undefined ? [] : data.install_hashes;
  if (!Array.isArray(rawIds) || !Array.isArray(rawHashes)) {
    return json({ error: 'invalid_payload' }, 400);
  }
  if (rawIds.length + rawHashes.length > MAX_INTERNAL_MARK_ITEMS) {
    return json({ error: 'invalid_payload', message: 'Too many items (max 2000).' }, 400);
  }

  const targetHashes = new Set();
  for (const id of rawIds) {
    if (typeof id !== 'string' || !UUID_RE.test(id)) {
      return json({ error: 'invalid_payload' }, 400);
    }
    targetHashes.add(await hash(`tavern:${id.toLowerCase()}`, env.VISITOR_HASH_SECRET));
  }
  for (const h of rawHashes) {
    if (typeof h !== 'string' || !INSTALL_HASH_RE.test(h)) {
      return json({ error: 'invalid_payload' }, 400);
    }
    targetHashes.add(h.toLowerCase());
  }

  const beforeRes = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM tavern_internal_installs').all();
  const beforeCount = Number(beforeRes.results?.[0]?.cnt || 0);

  const uniqueHashes = [...targetHashes];
  const CHUNK_SIZE = 100;
  for (let i = 0; i < uniqueHashes.length; i += CHUNK_SIZE) {
    const slice = uniqueHashes.slice(i, i + CHUNK_SIZE);
    const stmts = slice.map(h =>
      env.DB.prepare(
        'INSERT OR IGNORE INTO tavern_internal_installs (install_hash, marked_at) VALUES (?, ?)',
      ).bind(h, now),
    );
    if (typeof env.DB.batch === 'function') {
      await env.DB.batch(stmts);
    } else {
      for (const s of stmts) await s.run();
    }
  }

  const afterRes = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM tavern_internal_installs').all();
  const afterCount = Number(afterRes.results?.[0]?.cnt || 0);

  return json({
    ok: true,
    marked_count: uniqueHashes.length,
    newly_marked_count: Math.max(0, afterCount - beforeCount),
    total_internal_count: afterCount,
  });
}
