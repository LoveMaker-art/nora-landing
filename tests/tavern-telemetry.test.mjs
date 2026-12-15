import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import contract from '../server/tavern-contract.json' with { type: 'json' };
import { collectTavern, primaryDevice, validTavernEvent } from '../server/tavern.mjs';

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

