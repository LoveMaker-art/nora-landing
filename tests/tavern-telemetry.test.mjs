import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import contract from '../server/tavern-contract.json' with { type: 'json' };
import { collectTavern, primaryDevice, validTavernEvent } from '../server/tavern.mjs';
import { tavernStats } from '../server/tavern-stats.mjs';
import worker from '../server/worker.mjs';

const DAY = 86400000;
const TZ_OFFSET = 8 * 3600000;
const enc = new TextEncoder();

async function hmacSha256Hex(input, secret) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = await crypto.subtle.sign('HMAC', key, enc.encode(input));
  return Array.from(new Uint8Array(bytes), v => v.toString(16).padStart(2, '0')).join('');
}

function shanghaiDay(ms) {
  return new Date(ms + TZ_OFFSET).toISOString().slice(0, 10);
}

function setup() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../migrations/0009_tavern_telemetry.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0010_tavern_internal_installs.sql', import.meta.url), 'utf8'));
  const statement = (sql, args = []) => ({
    bind(...values) {
      return statement(sql, values);
    },
    async run() {
      return db.prepare(sql).run(...args);
    },
    async all() {
      return { results: db.prepare(sql).all(...args) };
    },
  });
  const env = {
    DB: {
      prepare: statement,
      async batch(items) {
        const out = [];
        db.exec('BEGIN');
        try {
          for (const item of items) out.push(await item.all());
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
        return out;
      },
    },
    VISITOR_HASH_SECRET: 'test-tavern-secret',
  };
  const post = (body, { headers = {}, now = Date.now() } = {}) => {
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    return collectTavern(
      new Request('https://noratavern.com/api/tavern/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: raw,
      }),
      env,
      hmacSha256Hex,
      now,
    );
  };
  return { db, env, post };
}

function payload(overrides = {}, now = Date.now()) {
  return {
    schema: 'tavern-telemetry/1',
    install_id: crypto.randomUUID(),
    day: shanghaiDay(now),
    channel: 'beta',
    version: 'v2.7.0-beta.1',
    st_version: '1.12.10',
    platform: 'clawnest',
    sent_at: now,
    st_boot: {
      opens: 3,
      ready_count: 2,
      bounce_count: 1,
      sw_cached_count: 1,
      ready_ms_p50: 1200,
      ready_ms_p95: 3400,
      device_counts: { ios: 2, android: 0, desktop: 1, unknown: 0 },
    },
    st_api_setup: {
      attempts: 2,
      ok_count: 1,
      fail_count: 1,
    },
    st_card_import: {
      web_ui_ok: 1,
      web_ui_fail: 1,
      nora_mcp_ok: 2,
      nora_mcp_fail: 0,
      err_compressed_photo: 1,
      err_invalid_format: 0,
      err_other: 0,
    },
    st_chat_turn: {
      total: 6,
      ok_count: 5,
      err_4xx: 0,
      err_5xx: 1,
      aborted_count: 0,
      stream_count: 5,
      non_stream_count: 1,
      dur_lt10s: 2,
      dur_s10_30: 2,
      dur_s30_60: 1,
      dur_s60_120: 0,
      dur_gt120s: 0,
      ttfb_p50_ms: 850,
      ttfb_p95_ms: 2100,
    },
    st_asset_snapshot: {
      char_bucket: '2-5',
      worldbook_bucket: '1+',
      preset_bucket: '1+',
      max_turns_bucket: '1-9',
    },
    nora_mcp_assist: {
      card_search_ok: 2,
      card_search_fail: 0,
      card_import_ok: 2,
      card_import_fail: 0,
      ext_install_ok: 1,
      ext_install_fail: 0,
      chat_companion_ok: 3,
      config_help_ok: 1,
      config_help_fail: 0,
    },
    ...overrides,
  };
}

test('migration 0009 applies cleanly alongside existing migrations 0001..0008', () => {
  const db = new DatabaseSync(':memory:');
  for (const name of [
    '0001_events.sql',
    '0002_installer_links.sql',
    '0003_download_health.sql',
    '0004_website_outcomes.sql',
    '0005_launcher_events.sql',
    '0006_launcher_error_details.sql',
    '0007_launcher_fault_packets.sql',
    '0008_launcher_operation_logs.sql',
    '0009_tavern_telemetry.sql',
  ]) {
    db.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  }
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
  assert.ok(tables.includes('tavern_installations'));
  assert.ok(tables.includes('tavern_daily_rollups'));
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name);
  assert.ok(indexes.some(n => n.startsWith('tavern_installations_')));
  assert.ok(indexes.some(n => n.startsWith('tavern_daily_rollups_')));
  db.close();
});

test('ingests valid payload, hashes install_id via HMAC-SHA256("tavern:"+id), never persists raw UUID', async () => {
  const f = setup();
  const now = Date.parse('2026-12-15T08:00:00Z');
  const p = payload({}, now);
  const res = await f.post(p, { now });
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { accepted: true });

  const expectedHash = await hmacSha256Hex(`tavern:${p.install_id}`, f.env.VISITOR_HASH_SECRET);
  const inst = f.db.prepare('SELECT * FROM tavern_installations').all();
  const rollups = f.db.prepare('SELECT * FROM tavern_daily_rollups').all();
  assert.equal(inst.length, 1);
  assert.equal(rollups.length, 1);
  assert.equal(inst[0].install_hash, expectedHash);
  assert.equal(rollups[0].install_hash, expectedHash);
  assert.equal(rollups[0].primary_device, 'ios');
  assert.equal(rollups[0].boot_opens, 3);
  assert.equal(rollups[0].chat_ok_count, 5);
  assert.equal(rollups[0].asset_char_bucket, '2-5');
  assert.equal(rollups[0].mcp_chat_companion_ok, 3);

  // Raw UUID must never appear in either table
  assert.equal(JSON.stringify(inst).includes(p.install_id), false);
  assert.equal(JSON.stringify(rollups).includes(p.install_id), false);
  f.db.close();
});

test('accepts null st_asset_snapshot and nullable latency percentiles', async () => {
  const f = setup();
  const now = Date.parse('2026-12-15T08:00:00Z');
  const base = payload({}, now);
  const p = {
    ...base,
    st_boot: { ...base.st_boot, ready_ms_p50: null, ready_ms_p95: null, device_counts: { ios: 0, android: 0, desktop: 0, unknown: 0 } },
    st_chat_turn: { ...base.st_chat_turn, ttfb_p50_ms: null, ttfb_p95_ms: null },
    st_asset_snapshot: null,
  };
  const res = await f.post(p, { now });
  assert.equal(res.status, 202);
  const row = f.db.prepare('SELECT * FROM tavern_daily_rollups').get();
  assert.equal(row.boot_ready_ms_p50, null);
  assert.equal(row.boot_ready_ms_p95, null);
  assert.equal(row.chat_ttfb_p50_ms, null);
  assert.equal(row.chat_ttfb_p95_ms, null);
  assert.equal(row.asset_char_bucket, null);
  assert.equal(row.asset_worldbook_bucket, null);
  assert.equal(row.asset_preset_bucket, null);
  assert.equal(row.asset_max_turns_bucket, null);
  assert.equal(row.primary_device, 'unknown');
  f.db.close();
});

test('strictly rejects unknown fields recursively at every nesting level', async () => {
  const f = setup();
  const now = Date.parse('2026-12-15T08:00:00Z');
  const base = payload({}, now);
  const badPayloads = [
    { ...base, extra: 'nope' },
    { ...base, st_boot: { ...base.st_boot, raw_ua: 'Mozilla/5.0' } },
    { ...base, st_boot: { ...base.st_boot, device_counts: { ...base.st_boot.device_counts, tablet: 1 } } },
    { ...base, st_api_setup: { ...base.st_api_setup, api_key: 'sk-secret' } },
    { ...base, st_card_import: { ...base.st_card_import, card_name: 'Alice' } },
    { ...base, st_chat_turn: { ...base.st_chat_turn, prompt: 'secret chat' } },
    { ...base, st_asset_snapshot: { ...base.st_asset_snapshot, extra_bucket: '0' } },
    { ...base, nora_mcp_assist: { ...base.nora_mcp_assist, tool_args: '{}' } },
  ];
  for (const bad of badPayloads) {
    assert.equal(validTavernEvent(bad, now), false);
    assert.equal((await f.post(bad, { now })).status, 400);
  }
  // Explicit JSON with __proto__ unknown key must also be rejected
  const protoJson = JSON.stringify(base).replace('{', '{"__proto__":{"polluted":true},');
  assert.equal((await f.post(protoJson, { now })).status, 400);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM tavern_daily_rollups').get().n, 0);
  f.db.close();
});

test('validates schema, formats, Asia/Shanghai day window, sent_at window, enums, and integer types', async () => {
  const f = setup();
  // 2026-12-15T16:00:00Z === 2026-12-16 00:00:00 Asia/Shanghai
  const now = Date.parse('2026-12-15T16:00:00Z');
  assert.equal(shanghaiDay(now), '2026-12-16');

  // Boundary days accepted: today-14d (2026-12-02) and today+1d (2026-12-17)
  assert.equal((await f.post(payload({ day: '2026-12-02', sent_at: now - 14 * DAY }, now), { now })).status, 202);
  assert.equal((await f.post(payload({ day: '2026-12-17', sent_at: now + 5 * 60000 }, now), { now })).status, 202);

  const base = payload({}, now);
  const invalidCases = [
    { ...base, schema: 'tavern-telemetry/2' },
    { ...base, install_id: 'not-a-uuid' },
    { ...base, install_id: '12345678-1234-1234-8234-1234567890ab' }, // UUID v1, not v4
    { ...base, day: '2026-12-01' }, // today - 15d
    { ...base, day: '2026-12-18' }, // today + 2d
    { ...base, day: '2026-02-30' }, // invalid calendar date
    { ...base, channel: 'canary' },
    { ...base, version: '' },
    { ...base, version: 'a'.repeat(49) },
    { ...base, version: 'https://evil.example' },
    { ...base, st_version: '' },
    { ...base, st_version: '1'.repeat(33) },
    { ...base, st_version: '1.12/bad' },
    { ...base, platform: 'docker' },
    { ...base, sent_at: now - 14 * DAY - 1 },
    { ...base, sent_at: now + 5 * 60000 + 1 },
    { ...base, sent_at: now + 0.5 },
    { ...base, st_boot: { ...base.st_boot, opens: -1 } },
    { ...base, st_boot: { ...base.st_boot, opens: 1.5 } },
    { ...base, st_boot: { ...base.st_boot, opens: '3' } },
    { ...base, st_boot: { ...base.st_boot, ready_ms_p50: -10 } },
    { ...base, st_asset_snapshot: { ...base.st_asset_snapshot, char_bucket: '10+' } },
    { ...base, st_asset_snapshot: { ...base.st_asset_snapshot, worldbook_bucket: '2+' } },
    { ...base, st_asset_snapshot: { ...base.st_asset_snapshot, preset_bucket: 'many' } },
    { ...base, st_asset_snapshot: { ...base.st_asset_snapshot, max_turns_bucket: '100+' } },
  ];
  for (const bad of invalidCases) {
    assert.equal((await f.post(bad, { now })).status, 400);
  }
  // Missing top-level key
  const { nora_mcp_assist: _, ...missingKey } = base;
  assert.equal((await f.post(missingKey, { now })).status, 400);
  // Malformed JSON & non-object JSON
  assert.equal((await f.post('{bad json', { now })).status, 400);
  assert.equal((await f.post('[]', { now })).status, 400);
  assert.equal((await f.post('null', { now })).status, 400);
  f.db.close();
});

test('enforces 8192-byte payload size limit with HTTP 413', async () => {
  const f = setup();
  const now = Date.parse('2026-12-15T08:00:00Z');
  const rawBase = JSON.stringify(payload({}, now));
  assert.ok(enc.encode(rawBase).length < contract.maxBytes);

  // Exactly 8192 bytes (with JSON whitespace padding) -> accepted 202
  const padExact = ' '.repeat(8192 - enc.encode(rawBase).length);
  assert.equal(enc.encode(rawBase + padExact).length, 8192);
  assert.equal((await f.post(rawBase + padExact, { now })).status, 202);

  // 8193 bytes -> rejected 413
  const padOver = ' '.repeat(8193 - enc.encode(rawBase).length);
  assert.equal(enc.encode(rawBase + padOver).length, 8193);
  assert.equal((await f.post(rawBase + padOver, { now })).status, 413);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM tavern_daily_rollups').get().n, 1);
  f.db.close();
});

test('reuses LAUNCHER_RATE_LIMITER with tavern:<ip> key, supports pause switch and 503 missing config', async () => {
  const f = setup();
  const now = Date.parse('2026-12-15T08:00:00Z');
  const seenKeys = [];
  f.env.LAUNCHER_RATE_LIMITER = {
    async limit({ key }) {
      seenKeys.push(key);
      return { success: false };
    },
  };
  const rlRes = await f.post(payload({}, now), { headers: { 'CF-Connecting-IP': '198.51.100.7' }, now });
  assert.equal(rlRes.status, 429);
  assert.deepEqual(seenKeys, ['tavern:198.51.100.7']);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM tavern_daily_rollups').get().n, 0);

  delete f.env.LAUNCHER_RATE_LIMITER;
  for (const flag of ['true', '1']) {
    f.env.TAVERN_TELEMETRY_PAUSED = flag;
    const pausedRes = await f.post(payload({}, now), { now });
    assert.equal(pausedRes.status, 202);
    assert.deepEqual(await pausedRes.json(), { accepted: false, paused: true, retry_after_seconds: 3600 });
  }
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM tavern_daily_rollups').get().n, 0);

  f.env.TAVERN_TELEMETRY_PAUSED = 'false';
  assert.equal((await f.post(payload({}, now), { now })).status, 202);

  // Missing DB or secret -> 503
  const req = () => new Request('https://noratavern.com/api/tavern/events', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload({}, now)),
  });
  assert.equal((await collectTavern(req(), { VISITOR_HASH_SECRET: 's' }, hmacSha256Hex, now)).status, 503);
  assert.equal((await collectTavern(req(), { DB: f.env.DB }, hmacSha256Hex, now)).status, 503);
  f.db.close();
});

test('idempotent monotonic MAX UPSERT prevents out-of-order packets from downgrading counters or metadata', async () => {
  const f = setup();
  const installId = crypto.randomUUID();
  const now = Date.parse('2026-12-15T10:00:00Z');
  const day = shanghaiDay(now);

  // Newer packet arrives FIRST (t = now)
  const newer = payload({
    install_id: installId,
    day,
    channel: 'stable',
    version: 'v2.7.1',
    st_version: '1.12.11',
    platform: 'clawnest',
    sent_at: now,
    st_boot: {
      opens: 5,
      ready_count: 5,
      bounce_count: 0,
      sw_cached_count: 4,
      ready_ms_p50: 900,
      ready_ms_p95: 1800,
      device_counts: { ios: 1, android: 4, desktop: 0, unknown: 0 },
    },
    st_chat_turn: {
      total: 10,
      ok_count: 9,
      err_4xx: 1,
      err_5xx: 0,
      aborted_count: 0,
      stream_count: 9,
      non_stream_count: 1,
      dur_lt10s: 4,
      dur_s10_30: 4,
      dur_s30_60: 1,
      dur_s60_120: 0,
      dur_gt120s: 0,
      ttfb_p50_ms: 600,
      ttfb_p95_ms: 1500,
    },
    st_asset_snapshot: {
      char_bucket: '6+',
      worldbook_bucket: '1+',
      preset_bucket: '1+',
      max_turns_bucket: '50+',
    },
  }, now);

  assert.equal((await f.post(newer, { now })).status, 202);
  // Exact retry is idempotent
  assert.equal((await f.post(newer, { now })).status, 202);

  // Delayed/out-of-order OLDER packet arrives LATER (t = now - 3600_000) with lower counters,
  // older metadata, older percentiles, null asset snapshot, EXCEPT one counter (bounce_count=2, desktop=5) higher
  const olderLate = payload({
    install_id: installId,
    day,
    channel: 'beta',
    version: 'v2.7.0',
    st_version: '1.12.10',
    platform: 'local',
    sent_at: now - 3600000,
    st_boot: {
      opens: 2,
      ready_count: 1,
      bounce_count: 2,
      sw_cached_count: 0,
      ready_ms_p50: 3000,
      ready_ms_p95: 7000,
      device_counts: { ios: 0, android: 1, desktop: 5, unknown: 0 },
    },
    st_chat_turn: {
      total: 3,
      ok_count: 2,
      err_4xx: 0,
      err_5xx: 1,
      aborted_count: 0,
      stream_count: 2,
      non_stream_count: 1,
      dur_lt10s: 1,
      dur_s10_30: 1,
      dur_s30_60: 0,
      dur_s60_120: 0,
      dur_gt120s: 0,
      ttfb_p50_ms: 2500,
      ttfb_p95_ms: 5000,
    },
    st_asset_snapshot: null,
  }, now);

  assert.equal((await f.post(olderLate, { now })).status, 202);

  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM tavern_daily_rollups').get().n, 1);
  const row = f.db.prepare('SELECT * FROM tavern_daily_rollups').get();
  // Monotonic MAX counters
  assert.equal(row.boot_opens, 5);
  assert.equal(row.boot_ready_count, 5);
  assert.equal(row.boot_bounce_count, 2);
  assert.equal(row.boot_sw_cached_count, 4);
  assert.equal(row.boot_device_ios, 1);
  assert.equal(row.boot_device_android, 4);
  assert.equal(row.boot_device_desktop, 5);
  assert.equal(row.primary_device, 'desktop'); // recomputed from merged MAX device counts
  assert.equal(row.chat_total, 10);
  assert.equal(row.chat_ok_count, 9);
  assert.equal(row.chat_err_4xx, 1);
  assert.equal(row.chat_err_5xx, 1);
  // Newer metadata, percentiles, and asset snapshot preserved against older packet
  assert.equal(row.channel, 'stable');
  assert.equal(row.version, 'v2.7.1');
  assert.equal(row.st_version, '1.12.11');
  assert.equal(row.platform, 'clawnest');
  assert.equal(row.boot_ready_ms_p50, 900);
  assert.equal(row.boot_ready_ms_p95, 1800);
  assert.equal(row.chat_ttfb_p50_ms, 600);
  assert.equal(row.chat_ttfb_p95_ms, 1500);
  assert.equal(row.asset_char_bucket, '6+');
  assert.equal(row.asset_max_turns_bucket, '50+');

  // Newer packet with null snapshot still preserves existing non-null snapshot
  const newerNullSnap = { ...newer, sent_at: now + 60000, st_asset_snapshot: null };
  assert.equal((await f.post(newerNullSnap, { now: now + 60000 })).status, 202);
  const afterNull = f.db.prepare('SELECT * FROM tavern_daily_rollups').get();
  assert.equal(afterNull.asset_char_bucket, '6+');

  // Out-of-order earlier day updates first_seen_* on tavern_installations without overwriting last_seen_*
  const earlierDay = shanghaiDay(now - 2 * DAY);
  const dayMinus2 = payload({
    install_id: installId,
    day: earlierDay,
    channel: 'beta',
    version: 'v2.6.9',
    st_version: '1.12.9',
    platform: 'local',
    sent_at: now - 2 * DAY,
  }, now);
  assert.equal((await f.post(dayMinus2, { now })).status, 202);

  const inst = f.db.prepare('SELECT * FROM tavern_installations').get();
  assert.equal(inst.first_seen_day, earlierDay);
  assert.equal(inst.first_channel, 'beta');
  assert.equal(inst.first_version, 'v2.6.9');
  assert.equal(inst.last_seen_day, day);
  assert.equal(inst.last_channel, 'stable');
  assert.equal(inst.last_version, 'v2.7.1');
  assert.equal(inst.last_st_version, '1.12.11');
  assert.equal(inst.platform, 'clawnest');

  assert.equal(primaryDevice({ ios: 0, android: 0, desktop: 0, unknown: 0 }), 'unknown');
  assert.equal(primaryDevice({ ios: 2, android: 2, desktop: 0, unknown: 2 }), 'ios');
  assert.equal(primaryDevice({ ios: 0, android: 1, desktop: 0, unknown: 3 }), 'unknown');
  f.db.close();
});

test('supports default HMAC helper, non-batch DB fallback, and backfills null percentiles/snapshot on retry', async () => {
  const f = setup();
  const now = Date.parse('2026-12-15T12:00:00Z');
  const installId = crypto.randomUUID();
  const base = payload({ install_id: installId }, now);
  const first = {
    ...base,
    sent_at: now - 60000,
    st_boot: { ...base.st_boot, ready_ms_p50: null, ready_ms_p95: null },
    st_chat_turn: { ...base.st_chat_turn, ttfb_p50_ms: null, ttfb_p95_ms: null },
    st_asset_snapshot: null,
    st_api_setup: { attempts: 1, ok_count: 0, fail_count: 1 },
    st_card_import: { web_ui_ok: 0, web_ui_fail: 1, nora_mcp_ok: 0, nora_mcp_fail: 0, err_compressed_photo: 1, err_invalid_format: 0, err_other: 0 },
    nora_mcp_assist: { card_search_ok: 1, card_search_fail: 0, card_import_ok: 0, card_import_fail: 1, ext_install_ok: 0, ext_install_fail: 0, chat_companion_ok: 0, config_help_ok: 0, config_help_fail: 0 },
  };
  const noBatchEnv = { DB: { prepare: f.env.DB.prepare }, VISITOR_HASH_SECRET: f.env.VISITOR_HASH_SECRET };
  const r1 = await collectTavern(
    new Request('https://noratavern.com/api/tavern/events', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(first) }),
    noBatchEnv,
    undefined,
    now,
  );
  assert.equal(r1.status, 202);

  // Follow-up packet fills null percentiles/snapshot and monotonically raises api/card/mcp counters
  const second = { ...base, sent_at: now };
  assert.equal((await f.post(second, { now })).status, 202);

  const expectedHash = await hmacSha256Hex(`tavern:${installId}`, f.env.VISITOR_HASH_SECRET);
  const row = f.db.prepare('SELECT * FROM tavern_daily_rollups WHERE install_hash = ?').get(expectedHash);
  assert.equal(row.boot_ready_ms_p50, 1200);
  assert.equal(row.boot_ready_ms_p95, 3400);
  assert.equal(row.chat_ttfb_p50_ms, 850);
  assert.equal(row.chat_ttfb_p95_ms, 2100);
  assert.equal(row.asset_char_bucket, '2-5');
  assert.equal(row.api_setup_attempts, 2);
  assert.equal(row.api_setup_ok, 1);
  assert.equal(row.api_setup_fail, 1);
  assert.equal(row.card_import_web_ui_ok, 1);
  assert.equal(row.card_import_nora_mcp_ok, 2);
  assert.equal(row.mcp_card_search_ok, 2);
  assert.equal(row.mcp_card_import_fail, 1); // preserved from first packet via MAX
  assert.equal(row.mcp_chat_companion_ok, 3);
  f.db.close();
});

// ==================== Stage 2 (US-005 & Worker Routing) ====================

function shanghaiNoonMs(day) {
  return Date.parse(`${day}T12:00:00+08:00`);
}

function addDays(day, offset) {
  return shanghaiDay(Date.parse(`${day}T00:00:00+08:00`) + offset * DAY);
}

function zeroPayload(installId, day, overrides = {}) {
  const sentAt = overrides.sent_at ?? shanghaiNoonMs(day);
  return {
    schema: 'tavern-telemetry/1',
    install_id: installId,
    day,
    channel: 'beta',
    version: 'v2.7.0',
    st_version: '1.12.10',
    platform: 'clawnest',
    sent_at: sentAt,
    st_boot: {
      opens: 1,
      ready_count: 1,
      bounce_count: 0,
      sw_cached_count: 0,
      ready_ms_p50: 1000,
      ready_ms_p95: 2000,
      device_counts: { ios: 0, android: 0, desktop: 1, unknown: 0 },
    },
    st_api_setup: { attempts: 0, ok_count: 0, fail_count: 0 },
    st_card_import: {
      web_ui_ok: 0,
      web_ui_fail: 0,
      nora_mcp_ok: 0,
      nora_mcp_fail: 0,
      err_compressed_photo: 0,
      err_invalid_format: 0,
      err_other: 0,
    },
    st_chat_turn: {
      total: 0,
      ok_count: 0,
      err_4xx: 0,
      err_5xx: 0,
      aborted_count: 0,
      stream_count: 0,
      non_stream_count: 0,
      dur_lt10s: 0,
      dur_s10_30: 0,
      dur_s30_60: 0,
      dur_s60_120: 0,
      dur_gt120s: 0,
      ttfb_p50_ms: null,
      ttfb_p95_ms: null,
    },
    st_asset_snapshot: null,
    nora_mcp_assist: {
      card_search_ok: 0,
      card_search_fail: 0,
      card_import_ok: 0,
      card_import_fail: 0,
      ext_install_ok: 0,
      ext_install_fail: 0,
      chat_companion_ok: 0,
      config_help_ok: 0,
      config_help_fail: 0,
    },
    ...overrides,
  };
}

function setupWorker() {
  const f = setup();
  f.env.STATS_READ_KEY = 'tavern-read-secret';
  const ingest = async (p, now = p.sent_at) => {
    const res = await collectTavern(
      new Request('https://noratavern.com/api/tavern/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(p),
      }),
      f.env,
      hmacSha256Hex,
      now,
    );
    assert.equal(res.status, 202);
  };
  const getStats = (query, { auth = 'Bearer tavern-read-secret' } = {}) =>
    worker.fetch(
      new Request(`https://noratavern.com/api/tavern/stats?${query}`, {
        headers: auth ? { Authorization: auth } : {},
      }),
      f.env,
    );
  const directStats = (query, now = Date.now()) =>
    tavernStats(new Request(`https://noratavern.com/api/tavern/stats?${query}`), f.env, now);
  return { ...f, ingest, getStats, directStats };
}

function makeCache() {
  const data = new Map();
  return {
    async match(key) {
      const row = data.get(String(key));
      return row && row.until > Date.now() ? row.response.clone() : undefined;
    },
    async put(key, response) {
      const seconds = Number(response.headers.get('Cache-Control').match(/max-age=(\d+)/)[1]);
      data.set(String(key), { response: response.clone(), until: Date.now() + seconds * 1000 });
    },
  };
}

test('worker mounts POST /api/tavern/events and GET /api/tavern/stats with Bearer auth, range/filter validation, and aggregateRead cache', async t => {
  const f = setupWorker();
  const now = Date.parse('2026-12-15T08:00:00Z');
  t.mock.method(Date, 'now', () => now);

  // POST via worker.fetch
  const p = payload({}, now);
  const postRes = await worker.fetch(
    new Request('https://noratavern.com/api/tavern/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(p),
    }),
    f.env,
  );
  assert.equal(postRes.status, 202);
  assert.deepEqual(await postRes.json(), { accepted: true });

  // Auth enforcement (401)
  assert.equal((await f.getStats('from=2026-12-15&to=2026-12-15', { auth: '' })).status, 401);
  assert.equal((await f.getStats('from=2026-12-15&to=2026-12-15', { auth: 'Bearer wrong' })).status, 401);
  const noKeyRes = await worker.fetch(
    new Request('https://noratavern.com/api/tavern/stats?from=2026-12-15&to=2026-12-15', {
      headers: { Authorization: 'Bearer tavern-read-secret' },
    }),
    { DB: f.env.DB },
  );
  assert.equal(noKeyRes.status, 401);

  // Missing DB -> 503
  const noDbRes = await worker.fetch(
    new Request('https://noratavern.com/api/tavern/stats?from=2026-12-15&to=2026-12-15', {
      headers: { Authorization: 'Bearer tavern-read-secret' },
    }),
    { STATS_READ_KEY: 'tavern-read-secret' },
  );
  assert.equal(noDbRes.status, 503);

  // Range & filter validation (400)
  for (const badQuery of [
    '',
    'from=2026-12-15',
    'from=2026-12-16&to=2026-12-15', // inverted
    'from=2026-09-13&to=2026-12-15', // 94 days (> 93)
    'from=2026-02-30&to=2026-03-01', // invalid date
    'from=2026-12-15&to=2026-12-15&channel=canary',
    'from=2026-12-15&to=2026-12-15&version=https://evil',
  ]) {
    assert.equal((await f.getStats(badQuery)).status, 400, `expected 400 for query: ${badQuery}`);
  }

  // Exact 93-day inclusive range succeeds (2026-09-14 .. 2026-12-15 = 93 days)
  assert.equal((await f.getStats('from=2026-09-14&to=2026-12-15')).status, 200);

  // aggregateRead cache hit/miss & auth protection on cached responses
  const origCaches = globalThis.caches;
  const store = makeCache();
  globalThis.caches = { default: store };
  let dbCalls = 0;
  const origPrepare = f.env.DB.prepare;
  f.env.DB.prepare = (sql, args) => {
    dbCalls++;
    return origPrepare(sql, args);
  };
  try {
    const first = await f.getStats('from=2026-12-15&to=2026-12-15&channel=all');
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('X-Nora-Cache'), 'miss');
    assert.equal(first.headers.get('Cache-Control'), 'no-store');
    const callsAfterFirst = dbCalls;
    assert.ok(callsAfterFirst > 0);

    // Same query with reordered params hits cache without touching D1
    const second = await f.getStats('channel=all&to=2026-12-15&from=2026-12-15');
    assert.equal(second.status, 200);
    assert.equal(second.headers.get('X-Nora-Cache'), 'hit');
    assert.equal(dbCalls, callsAfterFirst);

    // Unauthenticated request still gets 401 even when cached
    assert.equal((await f.getStats('from=2026-12-15&to=2026-12-15&channel=all', { auth: '' })).status, 401);

    // Different filter misses cache
    const third = await f.getStats('from=2026-12-15&to=2026-12-15&channel=beta');
    assert.equal(third.status, 200);
    assert.equal(third.headers.get('X-Nora-Cache'), 'miss');
    assert.ok(dbCalls > callsAfterFirst);
  } finally {
    if (origCaches === undefined) delete globalThis.caches;
    else globalThis.caches = origCaches;
  }

  f.db.close();
});

test('activation_funnel tracks opened -> boot_ready -> card_ready -> first_chat -> aha_3turns_48h and decouples card_ready from custom api_setup', async () => {
  const f = setupWorker();
  const d0 = '2026-12-01';
  const queryNow = Date.parse('2026-12-15T12:00:00+08:00');

  // U1: opened only (bounced before ready)
  await f.ingest(zeroPayload(crypto.randomUUID(), d0, {
    st_boot: { opens: 1, ready_count: 0, bounce_count: 1, sw_cached_count: 0, ready_ms_p50: null, ready_ms_p95: null, device_counts: { ios: 1, android: 0, desktop: 0, unknown: 0 } },
  }));

  // U2: boot_ready only (API setup failed, no card)
  await f.ingest(zeroPayload(crypto.randomUUID(), d0, {
    st_api_setup: { attempts: 2, ok_count: 0, fail_count: 2 },
  }));

  // U3: custom api_setup ok, but no card imported (char_bucket '0') -> stops at boot_ready, counted in counts.api_setup
  await f.ingest(zeroPayload(crypto.randomUUID(), d0, {
    st_api_setup: { attempts: 1, ok_count: 1, fail_count: 0 },
    st_asset_snapshot: { char_bucket: '0', worldbook_bucket: '0', preset_bucket: '0', max_turns_bucket: '0' },
  }));

  // U4: card_ready via web_ui_ok, 2 turns in 48h, then 5 turns on D4 (reaches first_chat, NOT aha_3turns_48h)
  const u4 = crypto.randomUUID();
  await f.ingest(zeroPayload(u4, d0, {
    st_api_setup: { attempts: 1, ok_count: 1, fail_count: 0 },
    st_card_import: { web_ui_ok: 1, web_ui_fail: 0, nora_mcp_ok: 0, nora_mcp_fail: 0, err_compressed_photo: 0, err_invalid_format: 0, err_other: 0 },
    st_chat_turn: { total: 2, ok_count: 2, err_4xx: 0, err_5xx: 0, aborted_count: 0, stream_count: 2, non_stream_count: 0, dur_lt10s: 2, dur_s10_30: 0, dur_s30_60: 0, dur_s60_120: 0, dur_gt120s: 0, ttfb_p50_ms: 500, ttfb_p95_ms: 900 },
  }));
  await f.ingest(zeroPayload(u4, addDays(d0, 4), {
    st_chat_turn: { total: 5, ok_count: 5, err_4xx: 0, err_5xx: 0, aborted_count: 0, stream_count: 5, non_stream_count: 0, dur_lt10s: 5, dur_s10_30: 0, dur_s30_60: 0, dur_s60_120: 0, dur_gt120s: 0, ttfb_p50_ms: 500, ttfb_p95_ms: 900 },
  }));

  // U5: aha_3turns_48h across D0 (1 turn) + D1 (2 turns) with custom api_setup
  const u5 = crypto.randomUUID();
  await f.ingest(zeroPayload(u5, d0, {
    st_api_setup: { attempts: 1, ok_count: 1, fail_count: 0 },
    st_asset_snapshot: { char_bucket: '1', worldbook_bucket: '0', preset_bucket: '0', max_turns_bucket: '1-9' },
    st_chat_turn: { total: 1, ok_count: 1, err_4xx: 0, err_5xx: 0, aborted_count: 0, stream_count: 1, non_stream_count: 0, dur_lt10s: 1, dur_s10_30: 0, dur_s30_60: 0, dur_s60_120: 0, dur_gt120s: 0, ttfb_p50_ms: 500, ttfb_p95_ms: 900 },
  }));
  await f.ingest(zeroPayload(u5, addDays(d0, 1), {
    st_chat_turn: { total: 2, ok_count: 2, err_4xx: 0, err_5xx: 0, aborted_count: 0, stream_count: 2, non_stream_count: 0, dur_lt10s: 2, dur_s10_30: 0, dur_s30_60: 0, dur_s60_120: 0, dur_gt120s: 0, ttfb_p50_ms: 500, ttfb_p95_ms: 900 },
  }));

  // U6: aha_3turns_48h across D0 (2 turns at 12:00) + D2 (1 turn at 08:00 = 44h <= 48h)
  const u6 = crypto.randomUUID();
  await f.ingest(zeroPayload(u6, d0, {
    sent_at: Date.parse('2026-12-01T12:00:00+08:00'),
    st_api_setup: { attempts: 1, ok_count: 1, fail_count: 0 },
    st_card_import: { web_ui_ok: 0, web_ui_fail: 0, nora_mcp_ok: 1, nora_mcp_fail: 0, err_compressed_photo: 0, err_invalid_format: 0, err_other: 0 },
    st_chat_turn: { total: 2, ok_count: 2, err_4xx: 0, err_5xx: 0, aborted_count: 0, stream_count: 2, non_stream_count: 0, dur_lt10s: 2, dur_s10_30: 0, dur_s30_60: 0, dur_s60_120: 0, dur_gt120s: 0, ttfb_p50_ms: 500, ttfb_p95_ms: 900 },
  }));
  await f.ingest(zeroPayload(u6, addDays(d0, 2), {
    sent_at: Date.parse('2026-12-03T08:00:00+08:00'),
    st_chat_turn: { total: 1, ok_count: 1, err_4xx: 0, err_5xx: 0, aborted_count: 0, stream_count: 1, non_stream_count: 0, dur_lt10s: 1, dur_s10_30: 0, dur_s30_60: 0, dur_s60_120: 0, dur_gt120s: 0, ttfb_p50_ms: 500, ttfb_p95_ms: 900 },
  }));

  // U7: D0 (2 turns at 12:00) + D2 (1 turn at 20:00 = 56h > 48h -> first_chat, NOT aha_3turns_48h)
  const u7 = crypto.randomUUID();
  await f.ingest(zeroPayload(u7, d0, {
    sent_at: Date.parse('2026-12-01T12:00:00+08:00'),
    st_api_setup: { attempts: 1, ok_count: 1, fail_count: 0 },
    st_card_import: { web_ui_ok: 1, web_ui_fail: 0, nora_mcp_ok: 0, nora_mcp_fail: 0, err_compressed_photo: 0, err_invalid_format: 0, err_other: 0 },
    st_chat_turn: { total: 2, ok_count: 2, err_4xx: 0, err_5xx: 0, aborted_count: 0, stream_count: 2, non_stream_count: 0, dur_lt10s: 2, dur_s10_30: 0, dur_s30_60: 0, dur_s60_120: 0, dur_gt120s: 0, ttfb_p50_ms: 500, ttfb_p95_ms: 900 },
  }));
  await f.ingest(zeroPayload(u7, addDays(d0, 2), {
    sent_at: Date.parse('2026-12-03T20:00:00+08:00'),
    st_chat_turn: { total: 1, ok_count: 1, err_4xx: 0, err_5xx: 0, aborted_count: 0, stream_count: 1, non_stream_count: 0, dur_lt10s: 1, dur_s10_30: 0, dur_s30_60: 0, dur_s60_120: 0, dur_gt120s: 0, ttfb_p50_ms: 500, ttfb_p95_ms: 900 },
  }));

  // U8: Cloud default-API user who imports a card WITHOUT custom api_setup and chats 0 turns -> MUST count in card_ready, NOT api_setup!
  await f.ingest(zeroPayload(crypto.randomUUID(), d0, {
    st_api_setup: { attempts: 0, ok_count: 0, fail_count: 0 },
    st_card_import: { web_ui_ok: 1, web_ui_fail: 0, nora_mcp_ok: 0, nora_mcp_fail: 0, err_compressed_photo: 0, err_invalid_format: 0, err_other: 0 },
    st_asset_snapshot: { char_bucket: '1', worldbook_bucket: '0', preset_bucket: '0', max_turns_bucket: '0' },
  }));

  // U9: Cloud default-API user who chats 4 turns on D0 WITHOUT custom api_setup -> MUST count in card_ready, first_chat, aha_3turns_48h, and NOT inflate api_setup!
  await f.ingest(zeroPayload(crypto.randomUUID(), d0, {
    st_api_setup: { attempts: 0, ok_count: 0, fail_count: 0 },
    st_asset_snapshot: { char_bucket: '1', worldbook_bucket: '0', preset_bucket: '0', max_turns_bucket: '1-9' },
    st_chat_turn: { total: 4, ok_count: 4, err_4xx: 0, err_5xx: 0, aborted_count: 0, stream_count: 4, non_stream_count: 0, dur_lt10s: 4, dur_s10_30: 0, dur_s30_60: 0, dur_s60_120: 0, dur_gt120s: 0, ttfb_p50_ms: 400, ttfb_p95_ms: 800 },
  }));

  // U10: Pure ClawChat MCP-only user (forged card via Nora MCP, never opened ST Web UI yet)
  await f.ingest(zeroPayload(crypto.randomUUID(), d0, {
    st_boot: { opens: 0, ready_count: 0, bounce_count: 0, sw_cached_count: 0, ready_ms_p50: null, ready_ms_p95: null, device_counts: { ios: 0, android: 0, desktop: 0, unknown: 0 } },
    st_card_import: { web_ui_ok: 0, web_ui_fail: 0, nora_mcp_ok: 1, nora_mcp_fail: 0, err_compressed_photo: 0, err_invalid_format: 0, err_other: 0 },
    st_asset_snapshot: { char_bucket: '1', worldbook_bucket: '0', preset_bucket: '0', max_turns_bucket: '0' },
    nora_mcp_assist: { card_search_ok: 1, card_search_fail: 0, card_import_ok: 1, card_import_fail: 0, ext_install_ok: 0, ext_install_fail: 0, chat_companion_ok: 0, config_help_ok: 0, config_help_fail: 0 },
  }));

  const res = await f.directStats('from=2026-12-01&to=2026-12-01', queryNow);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.activation_funnel.cohort_size, 10);
  assert.deepEqual(data.activation_funnel.counts, {
    opened: 10,
    boot_ready: 8,
    api_setup: 5,
    card_ready: 6,
    first_chat: 5,
    aha_3turns_48h: 3,
  });
  assert.deepEqual(data.activation_funnel.milestones, {
    custom_api_setup: 5,
    card_ready_any: 7,
    mcp_used: 2,
    mcp_only_no_boot: 1,
  });
  assert.deepEqual(
    data.activation_funnel.steps.map(s => s.step),
    ['opened', 'boot_ready', 'card_ready', 'first_chat', 'aha_3turns_48h'],
  );
  // Every sequential step conversion rate must lie in [0, 1]
  for (const step of data.activation_funnel.steps) {
    assert.ok(step.rate_from_previous >= 0 && step.rate_from_previous <= 1, `invalid rate_from_previous on ${step.step}: ${step.rate_from_previous}`);
  }
  assert.equal(data.activation_funnel.steps[2].rate_from_previous, 6 / 8); // card_ready / boot_ready
  assert.equal(data.activation_funnel.steps[3].rate_from_previous, 5 / 6); // first_chat / card_ready
  assert.equal(data.activation_funnel.steps[4].count, 3);
  assert.equal(data.activation_funnel.steps[4].rate_from_previous, 3 / 5); // aha_3turns_48h / first_chat
  f.db.close();
});

test('retention_cohort enforces strict chat_ok_count>=1, maturity, eligible>=5 null suppression, and aha_causality ratio', async () => {
  const f = setupWorker();
  const d0 = '2026-11-01';
  const queryNow = Date.parse('2026-12-15T12:00:00+08:00');
  const activeChat = turns => ({
    total: turns, ok_count: turns, err_4xx: 0, err_5xx: 0, aborted_count: 0,
    stream_count: turns, non_stream_count: 0, dur_lt10s: turns, dur_s10_30: 0, dur_s30_60: 0, dur_s60_120: 0, dur_gt120s: 0,
    ttfb_p50_ms: 600, ttfb_p95_ms: 1200,
  });

  // 12 installations on 2026-11-01 (all D1/D7/D14/D28 mature as of 2026-12-15)
  // 6 reach aha_3turns_48h (chat_ok_count=4 on D0):
  //   - 4 retain on D1, D7, D14, D28 with chat_ok_count>=1
  //   - 2 open on D7 with boot_opens=3, chat_ok_count=0 (MUST NOT count as retained!)
  for (let i = 0; i < 6; i++) {
    const id = crypto.randomUUID();
    await f.ingest(zeroPayload(id, d0, { st_chat_turn: activeChat(4) }));
    if (i < 4) {
      for (const offset of [1, 7, 14, 28]) {
        await f.ingest(zeroPayload(id, addDays(d0, offset), { st_chat_turn: activeChat(2) }));
      }
    } else {
      // Boot-only on D1 and D7: chat_ok_count === 0 -> NOT retained!
      await f.ingest(zeroPayload(id, addDays(d0, 1), { st_boot: { opens: 3, ready_count: 3, bounce_count: 0, sw_cached_count: 2, ready_ms_p50: 800, ready_ms_p95: 1200, device_counts: { ios: 0, android: 0, desktop: 3, unknown: 0 } } }));
      await f.ingest(zeroPayload(id, addDays(d0, 7), { st_boot: { opens: 3, ready_count: 3, bounce_count: 0, sw_cached_count: 2, ready_ms_p50: 800, ready_ms_p95: 1200, device_counts: { ios: 0, android: 0, desktop: 3, unknown: 0 } } }));
    }
  }
  // 6 do NOT reach aha_3turns_48h (chat_ok_count=1 on D0):
  //   - 2 retain on D1, 1 retains on D7, 0 on D14, 0 on D28
  for (let i = 0; i < 6; i++) {
    const id = crypto.randomUUID();
    await f.ingest(zeroPayload(id, d0, { st_chat_turn: activeChat(1) }));
    if (i < 2) await f.ingest(zeroPayload(id, addDays(d0, 1), { st_chat_turn: activeChat(1) }));
    if (i < 1) await f.ingest(zeroPayload(id, addDays(d0, 7), { st_chat_turn: activeChat(1) }));
  }

  const matureRes = await f.directStats('from=2026-11-01&to=2026-11-01', queryNow);
  const mature = await matureRes.json();
  const ret = mature.retention_cohort;
  assert.equal(ret.d1.eligible, 12);
  assert.equal(ret.d1.retained, 6);
  assert.equal(ret.d1.rate, 6 / 12);
  assert.equal(ret.d7.eligible, 12);
  assert.equal(ret.d7.retained, 5);
  assert.equal(ret.d7.rate, 5 / 12);
  assert.equal(ret.d14.eligible, 12);
  assert.equal(ret.d14.retained, 4);
  assert.equal(ret.d14.rate, 4 / 12);
  assert.equal(ret.d28.eligible, 12);
  assert.equal(ret.d28.retained, 4);
  assert.equal(ret.d28.rate, 4 / 12);

  // aha_causality: aha_reached = 4/6, aha_not_reached = 1/6 -> ratio = 4.0
  assert.equal(ret.aha_causality.aha_reached.eligible, 6);
  assert.equal(ret.aha_causality.aha_reached.retained, 4);
  assert.equal(ret.aha_causality.aha_reached.rate, 4 / 6);
  assert.equal(ret.aha_causality.aha_not_reached.eligible, 6);
  assert.equal(ret.aha_causality.aha_not_reached.retained, 1);
  assert.equal(ret.aha_causality.aha_not_reached.rate, 1 / 6);
  assert.ok(Math.abs(ret.aha_causality.d7_retention_ratio - 4) < 1e-9);

  // Small cohort (< 5 eligible) -> rate must be null
  for (let i = 0; i < 4; i++) {
    const id = crypto.randomUUID();
    await f.ingest(zeroPayload(id, '2026-11-05', { st_chat_turn: activeChat(3) }));
    await f.ingest(zeroPayload(id, '2026-11-06', { st_chat_turn: activeChat(1) }));
  }
  const small = await (await f.directStats('from=2026-11-05&to=2026-11-05', queryNow)).json();
  assert.equal(small.retention_cohort.d1.eligible, 4);
  assert.equal(small.retention_cohort.d1.rate, null);
  assert.equal(small.retention_cohort.d7.rate, null);
  assert.equal(small.retention_cohort.aha_causality.d7_retention_ratio, null);

  // Immature cohorts relative to today = 2026-12-15:
  // 2026-12-13 cohort: D1 is 2026-12-14 (< today, mature), D7 is 2026-12-20 (immature)
  for (let i = 0; i < 6; i++) {
    const id = crypto.randomUUID();
    await f.ingest(zeroPayload(id, '2026-12-13', { st_chat_turn: activeChat(3) }));
    if (i < 3) await f.ingest(zeroPayload(id, '2026-12-14', { st_chat_turn: activeChat(2) }));
  }
  const partial = await (await f.directStats('from=2026-12-13&to=2026-12-13', queryNow)).json();
  assert.equal(partial.retention_cohort.d1.eligible, 6);
  assert.equal(partial.retention_cohort.d1.retained, 3);
  assert.equal(partial.retention_cohort.d1.rate, 0.5);
  assert.equal(partial.retention_cohort.d7.eligible, 0);
  assert.equal(partial.retention_cohort.d7.rate, null);
  assert.equal(partial.retention_cohort.d14.rate, null);
  assert.equal(partial.retention_cohort.d28.rate, null);

  // 2026-12-14 cohort: D1 is 2026-12-15 === today (not yet completed -> immature!)
  for (let i = 0; i < 6; i++) {
    const id = crypto.randomUUID();
    await f.ingest(zeroPayload(id, '2026-12-14', { st_chat_turn: activeChat(3) }));
    await f.ingest(zeroPayload(id, '2026-12-15', { st_chat_turn: activeChat(2) }));
  }
  const immature = await (await f.directStats('from=2026-12-14&to=2026-12-14', queryNow)).json();
  assert.equal(immature.retention_cohort.d1.eligible, 0);
  assert.equal(immature.retention_cohort.d1.rate, null);
  f.db.close();
});

test('stickiness_lness, engagement_depth, and nora_attribution compute L1..L7, asset buckets, weekly median turns, and MCP vs pure ST splits', async () => {
  const f = setupWorker();
  const queryNow = Date.parse('2026-12-15T12:00:00+08:00');
  const activeChat = turns => ({
    total: turns, ok_count: turns, err_4xx: 0, err_5xx: 0, aborted_count: 0,
    stream_count: turns, non_stream_count: 0, dur_lt10s: turns, dur_s10_30: 0, dur_s30_60: 0, dur_s60_120: 0, dur_gt120s: 0,
    ttfb_p50_ms: 500, ttfb_p95_ms: 1000,
  });
  const mcpAssist = {
    card_search_ok: 1, card_search_fail: 0, card_import_ok: 1, card_import_fail: 0,
    ext_install_ok: 0, ext_install_fail: 0, chat_companion_ok: 1, config_help_ok: 0, config_help_fail: 0,
  };

  // Seed 6 MCP users (first seen 2026-12-01, D7 = 2026-12-08 < today 2026-12-15)
  // 4 of 6 retain on D7; in recent 7-day window [2026-12-09..2026-12-15], active with varying L-ness:
  // User 0: active 7 days (L7), 70 turns, latest snapshot 6+/1+/1+/50+ (used MCP ONLY on D0, still attributed to with_mcp!)
  // User 1: active 5 days (L5), 50 turns, snapshot 2-5/1+/0/10-49
  // User 2: active 3 days (L3), 30 turns, snapshot 1/0/1+/1-9
  // User 3: active 2 days (L2), 20 turns, snapshot 1/0/0/1-9 (plus later null snapshot that must NOT erase earlier snapshot)
  // Users 4,5: not active in [12-09..12-15]
  const mcpSpecs = [
    { d7: true, recentDays: [9, 10, 11, 12, 13, 14, 15], turnsPerDay: 10, snap: { char_bucket: '6+', worldbook_bucket: '1+', preset_bucket: '1+', max_turns_bucket: '50+' } },
    { d7: true, recentDays: [11, 12, 13, 14, 15], turnsPerDay: 10, snap: { char_bucket: '2-5', worldbook_bucket: '1+', preset_bucket: '0', max_turns_bucket: '10-49' } },
    { d7: true, recentDays: [13, 14, 15], turnsPerDay: 10, snap: { char_bucket: '1', worldbook_bucket: '0', preset_bucket: '1+', max_turns_bucket: '1-9' } },
    { d7: true, recentDays: [14, 15], turnsPerDay: 10, snap: { char_bucket: '1', worldbook_bucket: '0', preset_bucket: '0', max_turns_bucket: '1-9' }, trailingNullSnap: true },
    { d7: false, recentDays: [], turnsPerDay: 0, snap: { char_bucket: '0', worldbook_bucket: '0', preset_bucket: '0', max_turns_bucket: '0' } },
    { d7: false, recentDays: [], turnsPerDay: 0, snap: null },
  ];
  for (const spec of mcpSpecs) {
    const id = crypto.randomUUID();
    await f.ingest(zeroPayload(id, '2026-12-01', {
      st_chat_turn: activeChat(3),
      nora_mcp_assist: mcpAssist,
      st_asset_snapshot: spec.snap,
    }));
    if (spec.d7) {
      await f.ingest(zeroPayload(id, '2026-12-08', { st_chat_turn: activeChat(2) }));
    }
    for (const dayNum of spec.recentDays) {
      const day = `2026-12-${String(dayNum).padStart(2, '0')}`;
      await f.ingest(zeroPayload(id, day, {
        st_chat_turn: activeChat(spec.turnsPerDay),
        st_asset_snapshot: spec.trailingNullSnap && dayNum === 15 ? null : spec.snap,
      }));
    }
  }

  // Seed 6 pure ST users (never used MCP):
  // 1 of 6 retains on D7; in recent 7-day window [2026-12-09..2026-12-15]:
  // User 0: active 1 day (L1), 4 turns
  // User 1: active 1 day (L1), 6 turns
  // User 2: active 0 chat turns (only boot_opens on 2026-12-15 -> MUST NOT count in L-ness or weekly turns!)
  for (let i = 0; i < 6; i++) {
    const id = crypto.randomUUID();
    await f.ingest(zeroPayload(id, '2026-12-01', { st_chat_turn: activeChat(2) }));
    if (i === 0) await f.ingest(zeroPayload(id, '2026-12-08', { st_chat_turn: activeChat(1) }));
    if (i === 0) await f.ingest(zeroPayload(id, '2026-12-15', { st_chat_turn: activeChat(4) }));
    if (i === 1) await f.ingest(zeroPayload(id, '2026-12-14', { st_chat_turn: activeChat(6) }));
    if (i === 2) await f.ingest(zeroPayload(id, '2026-12-15')); // chat_ok_count = 0
  }

  const res = await f.directStats('from=2026-12-01&to=2026-12-15', queryNow);
  assert.equal(res.status, 200);
  const data = await res.json();

  // Stickiness L-ness in [2026-12-09, 2026-12-15]:
  // 6 active users: L1=2 (ST u0, u1), L2=1 (MCP u3), L3=1 (MCP u2), L4=0, L5=1 (MCP u1), L6=0, L7=1 (MCP u0)
  const lness = data.stickiness_lness;
  assert.equal(lness.window_from, '2026-12-09');
  assert.equal(lness.window_to, '2026-12-15');
  assert.equal(lness.active_users_7d, 6);
  assert.deepEqual(lness.distribution, { l1: 2, l2: 1, l3: 1, l4: 0, l5: 1, l6: 0, l7: 1 });
  assert.equal(lness.l3_plus_count, 3);
  assert.equal(lness.l3_plus_rate, 3 / 6);
  assert.equal(lness.l5_plus_count, 2);
  assert.equal(lness.l5_plus_rate, 2 / 6);

  // Engagement depth:
  // 5 installations with non-null snapshots in [12-01..12-15] (MCP u0..u4; u5 & ST users had null)
  const depth = data.engagement_depth;
  assert.equal(depth.asset_buckets.sampled_installations, 5);
  assert.deepEqual(depth.asset_buckets.char_bucket, { '0': 1, '1': 2, '2-5': 1, '6+': 1 });
  assert.deepEqual(depth.asset_buckets.worldbook_bucket, { '0': 3, '1+': 2 });
  assert.deepEqual(depth.asset_buckets.preset_bucket, { '0': 3, '1+': 2 });
  assert.deepEqual(depth.asset_buckets.max_turns_bucket, { '0': 1, '1-9': 2, '10-49': 1, '50+': 1 });
  // Active weekly turns sorted: [4, 6, 20, 30, 50, 70] -> median = (20 + 30) / 2 = 25
  assert.equal(depth.active_users_7d, 6);
  assert.equal(depth.weekly_turns_median, 25);

  // Nora attribution:
  const attr = data.nora_attribution;
  assert.equal(attr.with_mcp.d7_retention.eligible, 6);
  assert.equal(attr.with_mcp.d7_retention.retained, 4);
  assert.equal(attr.with_mcp.d7_retention.rate, 4 / 6);
  assert.equal(attr.st_only.d7_retention.eligible, 6);
  assert.equal(attr.st_only.d7_retention.retained, 1);
  assert.equal(attr.st_only.d7_retention.rate, 1 / 6);
  assert.ok(Math.abs(attr.d7_retention_ratio - 4) < 1e-9);
  // MCP weekly turns: [20, 30, 50, 70] -> median = 40, mean = 42.5
  assert.equal(attr.with_mcp.active_users_7d, 4);
  assert.equal(attr.with_mcp.weekly_turns_median, 40);
  assert.equal(attr.with_mcp.weekly_turns_mean, 42.5);
  // Pure ST weekly turns: [4, 6] -> median = 5, mean = 5
  assert.equal(attr.st_only.active_users_7d, 2);
  assert.equal(attr.st_only.weekly_turns_median, 5);
  assert.equal(attr.st_only.weekly_turns_mean, 5);
  assert.equal(attr.weekly_turns_median_ratio, 8);
  f.db.close();
});

test('guardrails_l2 computes overall + primary_device splits, chat errors/latency, card import failures/compressed photo share, MCP fail rate, and channel/version filters', async () => {
  const f = setupWorker();
  const day = '2026-12-10';
  const queryNow = Date.parse('2026-12-15T12:00:00+08:00');

  // Row 1: ios, beta, v2.7.0
  await f.ingest(zeroPayload(crypto.randomUUID(), day, {
    channel: 'beta',
    version: 'v2.7.0',
    st_boot: {
      opens: 10, ready_count: 8, bounce_count: 2, sw_cached_count: 4,
      ready_ms_p50: 1500, ready_ms_p95: 4000,
      device_counts: { ios: 10, android: 0, desktop: 0, unknown: 0 },
    },
    st_card_import: {
      web_ui_ok: 2, web_ui_fail: 3, nora_mcp_ok: 1, nora_mcp_fail: 0,
      err_compressed_photo: 2, err_invalid_format: 1, err_other: 0,
    },
    st_chat_turn: {
      total: 20, ok_count: 15, err_4xx: 1, err_5xx: 2, aborted_count: 2,
      stream_count: 18, non_stream_count: 2,
      dur_lt10s: 5, dur_s10_30: 5, dur_s30_60: 3, dur_s60_120: 1, dur_gt120s: 1,
      ttfb_p50_ms: 900, ttfb_p95_ms: 2400,
    },
    nora_mcp_assist: {
      card_search_ok: 4, card_search_fail: 1,
      card_import_ok: 2, card_import_fail: 1,
      ext_install_ok: 1, ext_install_fail: 0,
      chat_companion_ok: 1,
      config_help_ok: 0, config_help_fail: 0,
    },
  }));

  // Row 2: android, beta, v2.7.0
  await f.ingest(zeroPayload(crypto.randomUUID(), day, {
    channel: 'beta',
    version: 'v2.7.0',
    st_boot: {
      opens: 10, ready_count: 9, bounce_count: 1, sw_cached_count: 6,
      ready_ms_p50: 1100, ready_ms_p95: 2600,
      device_counts: { ios: 0, android: 10, desktop: 0, unknown: 0 },
    },
    st_card_import: {
      web_ui_ok: 3, web_ui_fail: 1, nora_mcp_ok: 2, nora_mcp_fail: 1,
      err_compressed_photo: 1, err_invalid_format: 0, err_other: 1,
    },
    st_chat_turn: {
      total: 30, ok_count: 27, err_4xx: 1, err_5xx: 1, aborted_count: 1,
      stream_count: 25, non_stream_count: 5,
      dur_lt10s: 15, dur_s10_30: 8, dur_s30_60: 2, dur_s60_120: 1, dur_gt120s: 1,
      ttfb_p50_ms: 700, ttfb_p95_ms: 1800,
    },
    nora_mcp_assist: {
      card_search_ok: 5, card_search_fail: 0,
      card_import_ok: 2, card_import_fail: 1,
      ext_install_ok: 0, ext_install_fail: 1,
      chat_companion_ok: 0,
      config_help_ok: 1, config_help_fail: 0,
    },
  }));

  // Row 3: desktop, stable, v2.7.1
  await f.ingest(zeroPayload(crypto.randomUUID(), day, {
    channel: 'stable',
    version: 'v2.7.1',
    st_boot: {
      opens: 20, ready_count: 19, bounce_count: 1, sw_cached_count: 15,
      ready_ms_p50: 600, ready_ms_p95: 1200,
      device_counts: { ios: 0, android: 0, desktop: 20, unknown: 0 },
    },
    st_chat_turn: {
      total: 50, ok_count: 48, err_4xx: 0, err_5xx: 1, aborted_count: 1,
      stream_count: 50, non_stream_count: 0,
      dur_lt10s: 40, dur_s10_30: 8, dur_s30_60: 0, dur_s60_120: 0, dur_gt120s: 0,
      ttfb_p50_ms: 400, ttfb_p95_ms: 900,
    },
  }));

  // All channels
  const all = await (await f.directStats(`from=${day}&to=${day}&channel=all`, queryNow)).json();
  const g = all.guardrails_l2;

  // Boot overall: opens=40, ready=36, bounce=4 -> bounce_rate=0.1
  // ready_ms_p50 samples [600, 1100, 1500] -> median 1100; ready_ms_p95 samples [1200, 2600, 4000] -> p95 = 4000
  assert.equal(g.boot.overall.opens, 40);
  assert.equal(g.boot.overall.bounce_count, 4);
  assert.equal(g.boot.overall.bounce_rate, 0.1);
  assert.equal(g.boot.overall.ready_ms_p50, 1100);
  assert.equal(g.boot.overall.ready_ms_p95, 4000);

  // Boot by_device
  assert.equal(g.boot.by_device.ios.bounce_rate, 0.2);
  assert.equal(g.boot.by_device.ios.ready_ms_p50, 1500);
  assert.equal(g.boot.by_device.ios.ready_ms_p95, 4000);
  assert.equal(g.boot.by_device.android.bounce_rate, 0.1);
  assert.equal(g.boot.by_device.android.ready_ms_p50, 1100);
  assert.equal(g.boot.by_device.desktop.bounce_rate, 0.05);
  assert.equal(g.boot.by_device.desktop.ready_ms_p50, 600);
  assert.equal(g.boot.by_device.unknown.opens, 0);
  assert.equal(g.boot.by_device.unknown.bounce_rate, null);
  assert.equal(g.boot.by_device.unknown.ready_ms_p50, null);

  // Chat generation: total=100, ok=90, 4xx=2, 5xx=4, aborted=4, dur_gt120s=2
  assert.equal(g.chat_generation.total, 100);
  assert.equal(g.chat_generation.err_4xx_rate, 0.02);
  assert.equal(g.chat_generation.err_5xx_rate, 0.04);
  assert.equal(g.chat_generation.aborted_rate, 0.04);
  assert.equal(g.chat_generation.dur_gt120s_rate, 0.02);
  assert.equal(g.chat_generation.ttfb_p50_ms, 700);
  assert.equal(g.chat_generation.ttfb_p95_ms, 2400);

  // Card import: web_ui 5 ok / 4 fail, nora_mcp 3 ok / 1 fail -> total 8 ok, 5 fail (13 attempts)
  // errors: compressed_photo=3, invalid_format=1, other=1 -> total=5 -> compressed_photo_share = 3/5 = 0.6
  assert.equal(g.card_import.total_attempts, 13);
  assert.equal(g.card_import.total_fail, 5);
  assert.equal(g.card_import.fail_rate, 5 / 13);
  assert.equal(g.card_import.err_compressed_photo, 3);
  assert.equal(g.card_import.compressed_photo_share, 0.6);

  // MCP assist: total_ok = 4+2+1+1 + 5+2+1 = 16, total_fail = 1+1 + 1+1 = 4 -> total=20, fail_rate=0.2
  assert.equal(g.mcp_assist.total_ok, 16);
  assert.equal(g.mcp_assist.total_fail, 4);
  assert.equal(g.mcp_assist.fail_rate, 0.2);
  assert.equal(g.mcp_assist.by_tool.card_import.fail_rate, 2 / 6);

  // Channel & version filters
  const stable = await (await f.directStats(`from=${day}&to=${day}&channel=stable`, queryNow)).json();
  assert.equal(stable.filters.channel, 'stable');
  assert.equal(stable.guardrails_l2.boot.overall.opens, 20);
  assert.equal(stable.guardrails_l2.boot.by_device.ios.opens, 0);
  assert.equal(stable.guardrails_l2.chat_generation.total, 50);

  const byVer = await (await f.directStats(`from=${day}&to=${day}&version=v2.7.0`, queryNow)).json();
  assert.equal(byVer.filters.version, 'v2.7.0');
  assert.equal(byVer.guardrails_l2.boot.overall.opens, 20);
  assert.equal(byVer.guardrails_l2.boot.by_device.desktop.opens, 0);
  assert.equal(byVer.guardrails_l2.chat_generation.total, 50);
  f.db.close();
});

test('empty database returns well-formed zero/null stats without errors or NaN', async () => {
  const f = setupWorker();
  const res = await f.directStats('from=2026-12-01&to=2026-12-15', Date.parse('2026-12-15T12:00:00+08:00'));
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.activation_funnel.cohort_size, 0);
  assert.equal(data.activation_funnel.counts.opened, 0);
  assert.equal(data.retention_cohort.d1.rate, null);
  assert.equal(data.retention_cohort.d7.rate, null);
  assert.equal(data.retention_cohort.aha_causality.d7_retention_ratio, null);
  assert.equal(data.stickiness_lness.active_users_7d, 0);
  assert.equal(data.stickiness_lness.l3_plus_rate, null);
  assert.equal(data.engagement_depth.weekly_turns_median, null);
  assert.equal(data.nora_attribution.with_mcp.d7_retention.rate, null);
  assert.equal(data.nora_attribution.with_mcp.weekly_turns_median, null);
  assert.equal(data.guardrails_l2.boot.overall.bounce_rate, null);
  assert.equal(data.guardrails_l2.chat_generation.err_5xx_rate, null);
  assert.equal(data.guardrails_l2.card_import.fail_rate, null);
  assert.equal(data.guardrails_l2.mcp_assist.fail_rate, null);
  assert.equal(JSON.stringify(data).includes('NaN'), false);
  f.db.close();
});

test('cohort activation_funnel stays invariant to query `to` by bounding each installation to its 0..28 day window', async () => {
  const f = setupWorker();
  const d0 = '2026-11-01';
  const d40 = addDays(d0, 40); // 2026-12-11
  const queryNow = Date.parse('2026-12-15T12:00:00+08:00');
  const id = crypto.randomUUID();

  // Day 0: only boot_ready (no api_setup, no card_ready)
  await f.ingest(zeroPayload(id, d0));
  // Day 40 (> 28d after first_seen_day): completes api_setup & card_ready
  await f.ingest(zeroPayload(id, d40, {
    st_api_setup: { attempts: 1, ok_count: 1, fail_count: 0 },
    st_card_import: {
      web_ui_ok: 1, web_ui_fail: 0, nora_mcp_ok: 0, nora_mcp_fail: 0,
      err_compressed_photo: 0, err_invalid_format: 0, err_other: 0,
    },
  }));

  const narrow = await (await f.directStats('from=2026-11-01&to=2026-11-01', queryNow)).json();
  const wide = await (await f.directStats('from=2026-11-01&to=2026-12-15', queryNow)).json();

  assert.deepEqual(narrow.activation_funnel.counts, {
    opened: 1,
    boot_ready: 1,
    api_setup: 0,
    card_ready: 0,
    first_chat: 0,
    aha_3turns_48h: 0,
  });
  assert.deepEqual(wide.activation_funnel.counts, narrow.activation_funnel.counts);
  f.db.close();
});

test('normalizes UUID v4 casing before HMAC hashing and rejects invalid UTF-8 byte streams with 400', async () => {
  const f = setup();
  const now = Date.parse('2026-12-15T10:00:00Z');
  const lowerId = crypto.randomUUID().toLowerCase();
  const upperId = lowerId.toUpperCase();
  assert.notEqual(lowerId, upperId);

  const pUpper = payload({
    install_id: upperId,
    sent_at: now - 60000,
    st_boot: {
      opens: 2, ready_count: 2, bounce_count: 0, sw_cached_count: 1,
      ready_ms_p50: 1000, ready_ms_p95: 2000,
      device_counts: { ios: 2, android: 0, desktop: 0, unknown: 0 },
    },
  }, now);
  const pLower = payload({
    install_id: lowerId,
    sent_at: now,
    st_boot: {
      opens: 5, ready_count: 4, bounce_count: 1, sw_cached_count: 3,
      ready_ms_p50: 900, ready_ms_p95: 1800,
      device_counts: { ios: 5, android: 0, desktop: 0, unknown: 0 },
    },
  }, now);

  assert.equal((await f.post(pUpper, { now })).status, 202);
  assert.equal((await f.post(pLower, { now })).status, 202);

  const expectedHash = await hmacSha256Hex(`tavern:${lowerId}`, f.env.VISITOR_HASH_SECRET);
  const installs = f.db.prepare('SELECT * FROM tavern_installations').all();
  const rollups = f.db.prepare('SELECT * FROM tavern_daily_rollups').all();
  assert.equal(installs.length, 1);
  assert.equal(rollups.length, 1);
  assert.equal(installs[0].install_hash, expectedHash);
  assert.equal(rollups[0].install_hash, expectedHash);
  assert.equal(rollups[0].boot_opens, 5);
  assert.equal(rollups[0].boot_bounce_count, 1);

  // Invalid UTF-8 byte stream inside an otherwise syntactically valid JSON string
  // must fail at UTF-8 decoding (invalid_body, HTTP 400) rather than silently substituting U+FFFD
  const prefix = enc.encode('{"version":"v1');
  const suffix = enc.encode('"}');
  const invalidUtf8 = new Uint8Array(prefix.length + 2 + suffix.length);
  invalidUtf8.set(prefix, 0);
  invalidUtf8.set([0xff, 0xfe], prefix.length);
  invalidUtf8.set(suffix, prefix.length + 2);
  const badRes = await collectTavern(
    new Request('https://noratavern.com/api/tavern/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: invalidUtf8,
    }),
    f.env,
    hmacSha256Hex,
    now,
  );
  assert.equal(badRes.status, 400);
  assert.deepEqual(await badRes.json(), { error: 'invalid_body' });
  f.db.close();
});

test('guardrails_l2 boot latency_samples counts rollups where ready_ms_p50 is null and ready_ms_p95 is non-null', async () => {
  const f = setupWorker();
  const day = '2026-12-10';
  const queryNow = Date.parse('2026-12-15T12:00:00+08:00');

  await f.ingest(zeroPayload(crypto.randomUUID(), day, {
    st_boot: {
      opens: 4, ready_count: 4, bounce_count: 0, sw_cached_count: 2,
      ready_ms_p50: null,
      ready_ms_p95: 2500,
      device_counts: { ios: 4, android: 0, desktop: 0, unknown: 0 },
    },
  }));

  const data = await (await f.directStats(`from=${day}&to=${day}`, queryNow)).json();
  assert.equal(data.guardrails_l2.boot.overall.ready_ms_p50, null);
  assert.equal(data.guardrails_l2.boot.overall.ready_ms_p95, 2500);
  assert.equal(data.guardrails_l2.boot.overall.latency_samples, 1);
  assert.equal(data.guardrails_l2.boot.by_device.ios.latency_samples, 1);
  assert.equal(data.guardrails_l2.boot.by_device.ios.ready_ms_p95, 2500);
  f.db.close();
});

test('guardrails_l2 boot reports ready_rate and unfinished_count when mobile WebView stalls without firing pagehide bounce', async () => {
  const f = setupWorker();
  const day = '2026-12-17';
  const queryNow = Date.parse('2026-12-17T15:00:00+08:00');

  // Reproduces real mobile WebView pattern: opens=4, ready_count=1, bounce_count=0 (3 unfinished loads)
  await f.ingest(zeroPayload(crypto.randomUUID(), day, {
    st_boot: {
      opens: 4,
      ready_count: 1,
      bounce_count: 0,
      sw_cached_count: 1,
      ready_ms_p50: 3200,
      ready_ms_p95: 3200,
      device_counts: { ios: 4, android: 0, desktop: 0, unknown: 0 },
    },
  }));

  const data = await (await f.directStats(`from=${day}&to=${day}`, queryNow)).json();
  const overall = data.guardrails_l2.boot.overall;
  assert.equal(overall.opens, 4);
  assert.equal(overall.ready_count, 1);
  assert.equal(overall.bounce_count, 0);
  assert.equal(overall.unfinished_count, 3);
  assert.equal(overall.ready_rate, 0.25);
  assert.equal(overall.bounce_rate, 0);

  const ios = data.guardrails_l2.boot.by_device.ios;
  assert.equal(ios.unfinished_count, 3);
  assert.equal(ios.ready_rate, 0.25);

  const android = data.guardrails_l2.boot.by_device.android;
  assert.equal(android.unfinished_count, 0);
  assert.equal(android.ready_rate, null);
  f.db.close();
});

test('POST /api/tavern/admin/internal-installs marks install_ids/install_hashes idempotently and GET /api/tavern/stats excludes them unless include_internal=1|only', async () => {
  const f = setupWorker();
  const day = '2026-12-17';
  const queryNow = Date.parse('2026-12-17T16:00:00+08:00');

  const prodId = crypto.randomUUID();
  const internalByUuid = '28799f77-86a3-4820-9b34-2e97043d6b09';
  const internalByHashId = crypto.randomUUID();
  const internalHash = await hmacSha256Hex(`tavern:${internalByHashId.toLowerCase()}`, f.env.VISITOR_HASH_SECRET);
  const futureDestroyedId = '710c2155-82bc-4a47-8d6a-075d2444a391';

  await f.ingest(zeroPayload(prodId, day, {
    st_chat_turn: {
      total: 4, ok_count: 4, err_4xx: 0, err_5xx: 0, aborted_count: 0,
      stream_count: 4, non_stream_count: 0,
      dur_lt10s: 4, dur_s10_30: 0, dur_s30_60: 0, dur_s60_120: 0, dur_gt120s: 0,
      ttfb_p50_ms: 500, ttfb_p95_ms: 600,
    },
    st_asset_snapshot: { char_bucket: '1', worldbook_bucket: '0', preset_bucket: '0', max_turns_bucket: '1-9' },
  }));
  await f.ingest(zeroPayload(internalByUuid, day, {
    st_chat_turn: {
      total: 3, ok_count: 3, err_4xx: 0, err_5xx: 0, aborted_count: 0,
      stream_count: 3, non_stream_count: 0,
      dur_lt10s: 3, dur_s10_30: 0, dur_s30_60: 0, dur_s60_120: 0, dur_gt120s: 0,
      ttfb_p50_ms: 400, ttfb_p95_ms: 450,
    },
    st_asset_snapshot: { char_bucket: '2-5', worldbook_bucket: '0', preset_bucket: '0', max_turns_bucket: '1-9' },
  }));
  await f.ingest(zeroPayload(internalByHashId, day, {
    st_chat_turn: {
      total: 2, ok_count: 2, err_4xx: 0, err_5xx: 0, aborted_count: 0,
      stream_count: 2, non_stream_count: 0,
      dur_lt10s: 2, dur_s10_30: 0, dur_s30_60: 0, dur_s60_120: 0, dur_gt120s: 0,
      ttfb_p50_ms: 300, ttfb_p95_ms: 350,
    },
  }));

  // 1) Auth enforced on POST /api/tavern/admin/internal-installs
  const unauth = await worker.fetch(
    new Request('https://noratavern.com/api/tavern/admin/internal-installs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ install_ids: [internalByUuid] }),
    }),
    f.env,
  );
  assert.equal(unauth.status, 401);

  // 2) Rejects invalid UUIDs, invalid hashes, or unknown fields
  for (const badBody of [
    { install_ids: ['not-a-uuid'] },
    { install_hashes: ['abc123'] },
    { install_ids: [internalByUuid], unknown: true },
  ]) {
    const badRes = await worker.fetch(
      new Request('https://noratavern.com/api/tavern/admin/internal-installs', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer tavern-read-secret',
        },
        body: JSON.stringify(badBody),
      }),
      f.env,
    );
    assert.equal(badRes.status, 400);
  }

  // 3) Batch mark existing (by UUID + by raw hash) AND pre-mark a future/not-yet-flushed instance
  const mark1 = await worker.fetch(
    new Request('https://noratavern.com/api/tavern/admin/internal-installs', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tavern-read-secret',
      },
      body: JSON.stringify({
        install_ids: [internalByUuid.toUpperCase(), futureDestroyedId],
        install_hashes: [internalHash.toUpperCase()],
      }),
    }),
    f.env,
  );
  assert.equal(mark1.status, 200);
  const mark1Json = await mark1.json();
  assert.equal(mark1Json.ok, true);
  assert.equal(mark1Json.marked_count, 3);
  assert.equal(mark1Json.newly_marked_count, 3);
  assert.equal(mark1Json.total_internal_count, 3);

  // Idempotent re-mark returns marked_count=3, newly_marked_count=0
  const mark2 = await worker.fetch(
    new Request('https://noratavern.com/api/tavern/admin/internal-installs', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tavern-read-secret',
      },
      body: JSON.stringify({
        install_ids: [internalByUuid, futureDestroyedId],
        install_hashes: [internalHash],
      }),
    }),
    f.env,
  );
  assert.equal(mark2.status, 200);
  const mark2Json = await mark2.json();
  assert.equal(mark2Json.marked_count, 3);
  assert.equal(mark2Json.newly_marked_count, 0);
  assert.equal(mark2Json.total_internal_count, 3);

  // Pre-marked instance arrives AFTER marking -> excluded immediately!
  await f.ingest(zeroPayload(futureDestroyedId, day, {
    st_chat_turn: {
      total: 1, ok_count: 1, err_4xx: 0, err_5xx: 0, aborted_count: 0,
      stream_count: 1, non_stream_count: 0,
      dur_lt10s: 1, dur_s10_30: 0, dur_s30_60: 0, dur_s60_120: 0, dur_gt120s: 0,
      ttfb_p50_ms: 250, ttfb_p95_ms: 250,
    },
  }));

  // 4) Default GET /api/tavern/stats excludes all 3 internal machines -> only prodId remains
  const defaultStats = await (await f.directStats(`from=${day}&to=${day}`, queryNow)).json();
  assert.equal(defaultStats.activation_funnel.cohort_size, 1);
  assert.equal(defaultStats.guardrails_l2.chat_generation.ok_count, 4);
  assert.equal(defaultStats.engagement_depth.active_users_7d, 1);

  // 5) include_internal=1 includes all 4 installations (prod + 3 internal)
  const allStats = await (await f.directStats(`from=${day}&to=${day}&include_internal=1`, queryNow)).json();
  assert.equal(allStats.activation_funnel.cohort_size, 4);
  assert.equal(allStats.guardrails_l2.chat_generation.ok_count, 10);

  // 6) include_internal=only returns ONLY the 3 marked internal test machines
  const onlyInternalStats = await (await f.directStats(`from=${day}&to=${day}&include_internal=only`, queryNow)).json();
  assert.equal(onlyInternalStats.activation_funnel.cohort_size, 3);
  assert.equal(onlyInternalStats.guardrails_l2.chat_generation.ok_count, 6);

  // Invalid include_internal -> 400
  assert.equal((await f.getStats(`from=${day}&to=${day}&include_internal=bogus`)).status, 400);
  f.db.close();
});



