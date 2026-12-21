import contract from './whalenest-contract.json' with { type: 'json' };

const DAY = 86400000;
const TZ_OFFSET = 8 * 3600000;
const enc = new TextEncoder();

const UUID_RE = new RegExp(contract.patterns.install_id, 'i');
const INSTALL_HASH_RE = /^[0-9a-f]{64}$/i;
const DAY_RE = new RegExp(contract.patterns.day);
const VERSION_RE = new RegExp(contract.patterns.version);

const CHANNELS = new Set(contract.channels);
const PLATFORMS = new Set(contract.platforms);
const SNAPSHOT_ENUMS = Object.fromEntries(
  Object.entries(contract.snapshots).map(([key, values]) => [key, new Set(values)]),
);

const MAX_BYTES = contract.maxBytes;
const MAX_ADMIN_BODY_BYTES = 65536;
const MAX_INTERNAL_MARK_ITEMS = contract.maxInternalMarkItems;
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

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value, expected) {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every(key => Object.hasOwn(value, key));
}

const isCount = value => Number.isSafeInteger(value) && value >= 0 && value <= MAX_COUNT;
const isDurationMs = value => Number.isSafeInteger(value) && value >= 0 && value <= MAX_DURATION_MS;

export function validWhalenestEvent(payload, now = Date.now()) {
  if (!exactKeys(payload, contract.fields.root)) return false;
  if (payload.schema !== contract.schema) return false;
  if (payload.project_id !== contract.project_id) return false;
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
  if (!PLATFORMS.has(payload.platform)) return false;

  if (
    !Number.isSafeInteger(payload.sent_at) ||
    payload.sent_at <= 0 ||
    payload.sent_at < now - contract.sentAtWindowMs.pastMs ||
    payload.sent_at > now + contract.sentAtWindowMs.futureMs
  ) {
    return false;
  }

  const core = payload.core;
  if (!exactKeys(core, contract.fields.core)) return false;
  for (const key of contract.fields.core) {
    if (key === 'ttfb_p50_ms' || key === 'ttfb_p95_ms') {
      if (!isDurationMs(core[key])) return false;
    } else if (!isCount(core[key])) {
      return false;
    }
  }

  const features = payload.features;
  if (!exactKeys(features, contract.fields.features)) return false;
  for (const key of contract.fields.features) {
    if (!isCount(features[key])) return false;
  }

  const snap = payload.snapshots;
  if (!isPlainObject(snap)) return false;
  for (const key of Object.keys(snap)) {
    if (!Object.hasOwn(SNAPSHOT_ENUMS, key)) return false;
    if (typeof snap[key] !== 'string' || !SNAPSHOT_ENUMS[key].has(snap[key])) return false;
  }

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
INSERT INTO whalenest_installations (
  install_hash, first_seen_day, last_seen_day, first_seen_at, last_seen_at,
  first_channel, last_channel, first_version, last_version,
  platform, first_received_at, last_received_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(install_hash) DO UPDATE SET
  first_seen_day = MIN(whalenest_installations.first_seen_day, excluded.first_seen_day),
  last_seen_day = MAX(whalenest_installations.last_seen_day, excluded.last_seen_day),
  first_seen_at = MIN(whalenest_installations.first_seen_at, excluded.first_seen_at),
  last_seen_at = MAX(whalenest_installations.last_seen_at, excluded.last_seen_at),
  first_channel = CASE
    WHEN excluded.first_seen_day < whalenest_installations.first_seen_day
      OR (excluded.first_seen_day = whalenest_installations.first_seen_day AND excluded.first_seen_at < whalenest_installations.first_seen_at)
    THEN excluded.first_channel ELSE whalenest_installations.first_channel END,
  first_version = CASE
    WHEN excluded.first_seen_day < whalenest_installations.first_seen_day
      OR (excluded.first_seen_day = whalenest_installations.first_seen_day AND excluded.first_seen_at < whalenest_installations.first_seen_at)
    THEN excluded.first_version ELSE whalenest_installations.first_version END,
  last_channel = CASE
    WHEN excluded.last_seen_day > whalenest_installations.last_seen_day
      OR (excluded.last_seen_day = whalenest_installations.last_seen_day AND excluded.last_seen_at >= whalenest_installations.last_seen_at)
    THEN excluded.last_channel ELSE whalenest_installations.last_channel END,
  last_version = CASE
    WHEN excluded.last_seen_day > whalenest_installations.last_seen_day
      OR (excluded.last_seen_day = whalenest_installations.last_seen_day AND excluded.last_seen_at >= whalenest_installations.last_seen_at)
    THEN excluded.last_version ELSE whalenest_installations.last_version END,
  platform = CASE
    WHEN excluded.last_seen_day > whalenest_installations.last_seen_day
      OR (excluded.last_seen_day = whalenest_installations.last_seen_day AND excluded.last_seen_at >= whalenest_installations.last_seen_at)
    THEN excluded.platform ELSE whalenest_installations.platform END,
  first_received_at = MIN(whalenest_installations.first_received_at, excluded.first_received_at),
  last_received_at = MAX(whalenest_installations.last_received_at, excluded.last_received_at)
`;

const UPSERT_ROLLUP_SQL = `
INSERT INTO whalenest_daily_rollups (
  install_hash, day, channel, version, platform, sent_at, received_at,
  boot_ok, boot_fail, setup_ready, user_turns_total, user_turns_ok,
  err_4xx, err_5xx, aborted, dur_gt30s, ttfb_p50_ms, ttfb_p95_ms,
  clawchat_user_turns, qq_user_turns, qq_group_turns, qq_bind_ok, qq_reconnect,
  proactive_sent, proactive_replied, diary_written,
  voice_msg_ok, voice_msg_fail, voice_call_ok, voice_call_fail,
  song_ok, song_fail, image_ok, image_fail,
  snapshot_carrier_mode, snapshot_persona_mode, snapshot_proactive_enabled, snapshot_qq_linked
) VALUES (
  ?, ?, ?, ?, ?, ?, ?,
  ?, ?, ?, ?, ?,
  ?, ?, ?, ?, ?, ?,
  ?, ?, ?, ?, ?,
  ?, ?, ?,
  ?, ?, ?, ?,
  ?, ?, ?, ?,
  ?, ?, ?, ?
)
ON CONFLICT(install_hash, day) DO UPDATE SET
  channel = CASE WHEN excluded.sent_at >= whalenest_daily_rollups.sent_at THEN excluded.channel ELSE whalenest_daily_rollups.channel END,
  version = CASE WHEN excluded.sent_at >= whalenest_daily_rollups.sent_at THEN excluded.version ELSE whalenest_daily_rollups.version END,
  platform = CASE WHEN excluded.sent_at >= whalenest_daily_rollups.sent_at THEN excluded.platform ELSE whalenest_daily_rollups.platform END,
  boot_ok = MAX(whalenest_daily_rollups.boot_ok, excluded.boot_ok),
  boot_fail = MAX(whalenest_daily_rollups.boot_fail, excluded.boot_fail),
  setup_ready = MAX(whalenest_daily_rollups.setup_ready, excluded.setup_ready),
  user_turns_total = MAX(whalenest_daily_rollups.user_turns_total, excluded.user_turns_total),
  user_turns_ok = MAX(whalenest_daily_rollups.user_turns_ok, excluded.user_turns_ok),
  err_4xx = MAX(whalenest_daily_rollups.err_4xx, excluded.err_4xx),
  err_5xx = MAX(whalenest_daily_rollups.err_5xx, excluded.err_5xx),
  aborted = MAX(whalenest_daily_rollups.aborted, excluded.aborted),
  dur_gt30s = MAX(whalenest_daily_rollups.dur_gt30s, excluded.dur_gt30s),
  ttfb_p50_ms = CASE
    WHEN excluded.ttfb_p50_ms > 0 AND (whalenest_daily_rollups.ttfb_p50_ms = 0 OR excluded.sent_at >= whalenest_daily_rollups.sent_at)
    THEN excluded.ttfb_p50_ms ELSE whalenest_daily_rollups.ttfb_p50_ms END,
  ttfb_p95_ms = CASE
    WHEN excluded.ttfb_p95_ms > 0 AND (whalenest_daily_rollups.ttfb_p95_ms = 0 OR excluded.sent_at >= whalenest_daily_rollups.sent_at)
    THEN excluded.ttfb_p95_ms ELSE whalenest_daily_rollups.ttfb_p95_ms END,
  clawchat_user_turns = MAX(whalenest_daily_rollups.clawchat_user_turns, excluded.clawchat_user_turns),
  qq_user_turns = MAX(whalenest_daily_rollups.qq_user_turns, excluded.qq_user_turns),
  qq_group_turns = MAX(whalenest_daily_rollups.qq_group_turns, excluded.qq_group_turns),
  qq_bind_ok = MAX(whalenest_daily_rollups.qq_bind_ok, excluded.qq_bind_ok),
  qq_reconnect = MAX(whalenest_daily_rollups.qq_reconnect, excluded.qq_reconnect),
  proactive_sent = MAX(whalenest_daily_rollups.proactive_sent, excluded.proactive_sent),
  proactive_replied = MAX(whalenest_daily_rollups.proactive_replied, excluded.proactive_replied),
  diary_written = MAX(whalenest_daily_rollups.diary_written, excluded.diary_written),
  voice_msg_ok = MAX(whalenest_daily_rollups.voice_msg_ok, excluded.voice_msg_ok),
  voice_msg_fail = MAX(whalenest_daily_rollups.voice_msg_fail, excluded.voice_msg_fail),
  voice_call_ok = MAX(whalenest_daily_rollups.voice_call_ok, excluded.voice_call_ok),
  voice_call_fail = MAX(whalenest_daily_rollups.voice_call_fail, excluded.voice_call_fail),
  song_ok = MAX(whalenest_daily_rollups.song_ok, excluded.song_ok),
  song_fail = MAX(whalenest_daily_rollups.song_fail, excluded.song_fail),
  image_ok = MAX(whalenest_daily_rollups.image_ok, excluded.image_ok),
  image_fail = MAX(whalenest_daily_rollups.image_fail, excluded.image_fail),
  snapshot_carrier_mode = CASE
    WHEN excluded.snapshot_carrier_mode IS NOT NULL AND (whalenest_daily_rollups.snapshot_carrier_mode IS NULL OR excluded.sent_at >= whalenest_daily_rollups.sent_at)
    THEN excluded.snapshot_carrier_mode ELSE whalenest_daily_rollups.snapshot_carrier_mode END,
  snapshot_persona_mode = CASE
    WHEN excluded.snapshot_persona_mode IS NOT NULL AND (whalenest_daily_rollups.snapshot_persona_mode IS NULL OR excluded.sent_at >= whalenest_daily_rollups.sent_at)
    THEN excluded.snapshot_persona_mode ELSE whalenest_daily_rollups.snapshot_persona_mode END,
  snapshot_proactive_enabled = CASE
    WHEN excluded.snapshot_proactive_enabled IS NOT NULL AND (whalenest_daily_rollups.snapshot_proactive_enabled IS NULL OR excluded.sent_at >= whalenest_daily_rollups.sent_at)
    THEN excluded.snapshot_proactive_enabled ELSE whalenest_daily_rollups.snapshot_proactive_enabled END,
  snapshot_qq_linked = CASE
    WHEN excluded.snapshot_qq_linked IS NOT NULL AND (whalenest_daily_rollups.snapshot_qq_linked IS NULL OR excluded.sent_at >= whalenest_daily_rollups.sent_at)
    THEN excluded.snapshot_qq_linked ELSE whalenest_daily_rollups.snapshot_qq_linked END,
  sent_at = MAX(whalenest_daily_rollups.sent_at, excluded.sent_at),
  received_at = MAX(whalenest_daily_rollups.received_at, excluded.received_at)
`;

export async function collectWhalenest(request, env, hash = defaultHash, now = Date.now()) {
  const ip = request.headers.get('CF-Connecting-IP');
  if (
    ip &&
    env.LAUNCHER_RATE_LIMITER &&
    !(await env.LAUNCHER_RATE_LIMITER.limit({ key: `whalenest:${ip}` })).success
  ) {
    return json({ error: 'rate_limited' }, 429, { 'Retry-After': '60' });
  }
  if (env.WHALENEST_TELEMETRY_PAUSED === 'true' || env.WHALENEST_TELEMETRY_PAUSED === '1') {
    return json({ accepted: false, paused: true, retry_after_seconds: 3600 }, 202);
  }
  if (!env.DB || !env.VISITOR_HASH_SECRET) {
    return json({ error: 'not_configured' }, 503);
  }

  let data;
  try {
    data = await readBody(request);
  } catch (err) {
    return json(
      { error: err.message === 'size' ? 'payload_too_large' : 'invalid_body' },
      err.message === 'size' ? 413 : 400,
    );
  }

  if (!validWhalenestEvent(data, now)) {
    return json({ error: 'invalid_payload' }, 400);
  }

  const installHash = await hash(`whalenest:${data.install_id.toLowerCase()}`, env.VISITOR_HASH_SECRET);
  const clampedSentAt = Math.min(data.sent_at, now);
  const c = data.core;
  const f = data.features;
  const s = data.snapshots;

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
    data.platform,
    now,
    now,
  );

  const rollupStmt = env.DB.prepare(UPSERT_ROLLUP_SQL).bind(
    installHash,
    data.day,
    data.channel,
    data.version,
    data.platform,
    clampedSentAt,
    now,
    c.boot_ok,
    c.boot_fail,
    c.setup_ready,
    c.user_turns_total,
    c.user_turns_ok,
    c.err_4xx,
    c.err_5xx,
    c.aborted,
    c.dur_gt30s,
    c.ttfb_p50_ms,
    c.ttfb_p95_ms,
    f.clawchat_user_turns,
    f.qq_user_turns,
    f.qq_group_turns,
    f.qq_bind_ok,
    f.qq_reconnect,
    f.proactive_sent,
    f.proactive_replied,
    f.diary_written,
    f.voice_msg_ok,
    f.voice_msg_fail,
    f.voice_call_ok,
    f.voice_call_fail,
    f.song_ok,
    f.song_fail,
    f.image_ok,
    f.image_fail,
    Object.hasOwn(s, 'carrier_mode') ? s.carrier_mode : null,
    Object.hasOwn(s, 'persona_mode') ? s.persona_mode : null,
    Object.hasOwn(s, 'proactive_enabled') ? s.proactive_enabled : null,
    Object.hasOwn(s, 'qq_linked') ? s.qq_linked : null,
  );

  if (typeof env.DB.batch === 'function') {
    await env.DB.batch([installStmt, rollupStmt]);
  } else {
    await installStmt.run();
    await rollupStmt.run();
  }

  return json({ accepted: true }, 202);
}

export async function markWhalenestInternalInstalls(request, env, hash = defaultHash, now = Date.now()) {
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

  if (!isPlainObject(data)) {
    return json({ error: 'invalid_payload' }, 400);
  }
  for (const key of Object.keys(data)) {
    if (key !== 'install_ids' && key !== 'install_hashes') {
      return json({ error: 'invalid_payload' }, 400);
    }
  }

  const rawIds = Object.hasOwn(data, 'install_ids') && data.install_ids !== undefined ? data.install_ids : [];
  const rawHashes = Object.hasOwn(data, 'install_hashes') && data.install_hashes !== undefined ? data.install_hashes : [];
  if (!Array.isArray(rawIds) || !Array.isArray(rawHashes)) {
    return json({ error: 'invalid_payload' }, 400);
  }
  if (rawIds.length > MAX_INTERNAL_MARK_ITEMS || rawHashes.length > MAX_INTERNAL_MARK_ITEMS) {
    return json({ error: 'invalid_payload', message: `Too many items (max ${MAX_INTERNAL_MARK_ITEMS} per list).` }, 400);
  }

  const targetHashes = new Set();
  for (const id of rawIds) {
    if (typeof id !== 'string' || !UUID_RE.test(id)) {
      return json({ error: 'invalid_payload' }, 400);
    }
    targetHashes.add(await hash(`whalenest:${id.toLowerCase()}`, env.VISITOR_HASH_SECRET));
  }
  for (const h of rawHashes) {
    if (typeof h !== 'string' || !INSTALL_HASH_RE.test(h)) {
      return json({ error: 'invalid_payload' }, 400);
    }
    targetHashes.add(h.toLowerCase());
  }

  const beforeRes = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM whalenest_internal_installs').all();
  const beforeCount = Number(beforeRes.results?.[0]?.cnt || 0);

  const uniqueHashes = [...targetHashes];
  const CHUNK_SIZE = 100;
  for (let i = 0; i < uniqueHashes.length; i += CHUNK_SIZE) {
    const slice = uniqueHashes.slice(i, i + CHUNK_SIZE);
    const stmts = slice.map(h =>
      env.DB.prepare(
        'INSERT OR IGNORE INTO whalenest_internal_installs (install_hash, marked_at) VALUES (?, ?)',
      ).bind(h, now),
    );
    if (typeof env.DB.batch === 'function') {
      await env.DB.batch(stmts);
    } else {
      for (const s of stmts) await s.run();
    }
  }

  const afterRes = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM whalenest_internal_installs').all();
  const afterCount = Number(afterRes.results?.[0]?.cnt || 0);

  return json({
    ok: true,
    marked: uniqueHashes.length,
    marked_count: uniqueHashes.length,
    newly_marked_count: Math.max(0, afterCount - beforeCount),
    total_internal_count: afterCount,
  });
}
