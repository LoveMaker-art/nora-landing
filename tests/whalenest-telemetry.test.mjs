import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import contract from '../server/whalenest-contract.json' with { type: 'json' };
import { collectWhalenest, markWhalenestInternalInstalls, validWhalenestEvent } from '../server/whalenest.mjs';
import { whalenestStats } from '../server/whalenest-stats.mjs';
import { aggregateRead, bumpTavernCacheRevision, bumpWhalenestCacheRevision } from '../server/aggregate-cache.mjs';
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

function deriveWhaleNestInstallId(instanceId) {
  const raw = Buffer.from(
    createHash('sha256')
      .update(`whale-nest-clawnest-install-id/1:${instanceId.trim()}`, 'utf8')
      .digest()
      .subarray(0, 16),
  );
  raw[6] = (raw[6] & 0x0f) | 0x40;
  raw[8] = (raw[8] & 0x3f) | 0x80;
  const hex = raw.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function makeCache() {
  const data = new Map();
  return {
    data,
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

function setup() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../migrations/0009_tavern_telemetry.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0010_tavern_internal_installs.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0011_whalenest_telemetry.sql', import.meta.url), 'utf8'));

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
    VISITOR_HASH_SECRET: 'test-shared-visitor-secret',
    STATS_READ_KEY: 'test-stats-read-key',
  };

  const post = (body, { headers = {}, now = Date.now() } = {}) => {
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    return collectWhalenest(
      new Request('https://noratavern.com/api/whalenest/events', {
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
    schema: 'agent-telemetry/1',
    project_id: 'whale-nest',
    install_id: crypto.randomUUID(),
    day: shanghaiDay(now),
    channel: 'stable',
    version: '1.5.4',
    platform: 'clawnest',
    sent_at: now,
    core: {
      boot_ok: 1,
      boot_fail: 0,
      setup_ready: 1,
      user_turns_total: 12,
      user_turns_ok: 12,
      err_4xx: 0,
      err_5xx: 0,
      aborted: 0,
      dur_gt30s: 0,
      ttfb_p50_ms: 820,
      ttfb_p95_ms: 2100,
    },
    features: {
      clawchat_user_turns: 8,
      qq_user_turns: 4,
      qq_group_turns: 3,
      qq_bind_ok: 1,
      qq_reconnect: 0,
      proactive_sent: 2,
      proactive_replied: 1,
      diary_written: 1,
      voice_msg_ok: 2,
      voice_msg_fail: 0,
      voice_call_ok: 1,
      voice_call_fail: 0,
      song_ok: 0,
      song_fail: 0,
      image_ok: 1,
      image_fail: 0,
    },
    snapshots: {
      carrier_mode: 'both',
      persona_mode: 'default',
      proactive_enabled: 'on',
      qq_linked: 'yes',
    },
    ...overrides,
  };
}

test('migration 0011 applies cleanly alongside 0001..0010 and creates 3 isolated whalenest_* tables', () => {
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
    '0010_tavern_internal_installs.sql',
    '0011_whalenest_telemetry.sql',
  ]) {
    db.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  }
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
  assert.ok(tables.includes('whalenest_installations'));
  assert.ok(tables.includes('whalenest_daily_rollups'));
  assert.ok(tables.includes('whalenest_internal_installs'));
  assert.equal(contract.schema, 'agent-telemetry/1');
  assert.equal(contract.project_id, 'whale-nest');
  db.close();
});

test('source-machine verification vector derives exact install_id and never persists raw UUID or touches tavern_*', async () => {
  assert.equal(
    deriveWhaleNestInstallId('cas-370049818e3ce92cc8e072b6f614ca81'),
    '23ebe30c-8ade-4851-9be2-959f9ddc2b4c',
  );

  const f = setup();
  const now = Date.parse('2026-12-21T06:00:00Z');
  const p = payload({ install_id: '23ebe30c-8ade-4851-9be2-959f9ddc2b4c' }, now);
  const res = await f.post(p, { now });
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { accepted: true });

  const expectedHash = await hmacSha256Hex(
    'whalenest:23ebe30c-8ade-4851-9be2-959f9ddc2b4c',
    f.env.VISITOR_HASH_SECRET,
  );
  const tavernSameUuidHash = await hmacSha256Hex(
    'tavern:23ebe30c-8ade-4851-9be2-959f9ddc2b4c',
    f.env.VISITOR_HASH_SECRET,
  );
  assert.notEqual(expectedHash, tavernSameUuidHash);

  const inst = f.db.prepare('SELECT * FROM whalenest_installations').all();
  const rollups = f.db.prepare('SELECT * FROM whalenest_daily_rollups').all();
  assert.equal(inst.length, 1);
  assert.equal(rollups.length, 1);
  assert.equal(inst[0].install_hash, expectedHash);
  assert.equal(rollups[0].install_hash, expectedHash);
  assert.equal(rollups[0].user_turns_ok, 12);
  assert.equal(rollups[0].qq_user_turns, 4);
  assert.equal(rollups[0].clawchat_user_turns, 8);
  assert.equal(rollups[0].snapshot_carrier_mode, 'both');
  assert.equal(JSON.stringify(inst).includes(p.install_id), false);
  assert.equal(JSON.stringify(rollups).includes(p.install_id), false);

  // Zero cross-table pollution: all 3 tavern_* tables remain completely empty
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM tavern_installations').get().n, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM tavern_daily_rollups').get().n, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM tavern_internal_installs').get().n, 0);
  f.db.close();
});

test('strictly enforces whitelist, empty/partial snapshots, prototype safety, types, and 8KB limit', async () => {
  const f = setup();
  const now = Date.parse('2026-12-21T06:00:00Z');
  const base = payload({}, now);

  // Empty and partial snapshots are valid
  assert.equal((await f.post({ ...base, snapshots: {} }, { now })).status, 202);
  assert.equal((await f.post({ ...base, snapshots: { carrier_mode: 'qq_only' } }, { now })).status, 202);

  const badPayloads = [
    { ...base, schema: 'tavern-telemetry/1' },
    { ...base, project_id: 'nora-tavern' },
    { ...base, extra: 'leak' },
    { ...base, channel: 'nightly' },
    { ...base, platform: 'unknown' },
    { ...base, version: 'bad version with spaces' },
    { ...base, day: '2026-02-30' },
    { ...base, core: { ...base.core, user_turns_ok: -1 } },
    { ...base, core: { ...base.core, user_turns_ok: 1.5 } },
    { ...base, core: { ...base.core, ttfb_p50_ms: null } },
    { ...base, core: { ...base.core, prompt: 'chat text' } },
    { ...base, features: { ...base.features, qq_number: 123456 } },
    { ...base, features: { ...base.features, diary_written: -2 } },
    { ...base, snapshots: null },
    { ...base, snapshots: [] },
    { ...base, snapshots: { carrier_mode: 'wechat' } },
    { ...base, snapshots: { unknown_snap: 'yes' } },
  ];
  for (const bad of badPayloads) {
    assert.equal(validWhalenestEvent(bad, now), false);
    assert.equal((await f.post(bad, { now })).status, 400);
  }

  // Prototype keys in root and partial snapshots must be rejected
  const protoRoot = JSON.stringify(base).replace('{', '{"__proto__":{"polluted":true},');
  const protoSnap = JSON.stringify(base).replace('"snapshots":{', '"snapshots":{"__proto__":"both",');
  const ctorSnap = JSON.stringify(base).replace('"snapshots":{', '"snapshots":{"constructor":"both",');
  assert.equal((await f.post(protoRoot, { now })).status, 400);
  assert.equal((await f.post(protoSnap, { now })).status, 400);
  assert.equal((await f.post(ctorSnap, { now })).status, 400);

  // > 8192 bytes rejected with 413
  const huge = JSON.stringify(base).slice(0, -1) + ' '.repeat(9000) + '}';
  assert.equal((await f.post(huge, { now })).status, 413);
  f.db.close();
});

test('idempotent monotonic daily upsert preserves latest non-zero TTFB and latest non-null snapshots', async () => {
  const f = setup();
  const t1 = Date.parse('2026-12-21T02:00:00Z');
  const t2 = Date.parse('2026-12-21T05:00:00Z');
  const id = crypto.randomUUID();

  // Newer packet arrives first with positive TTFB and full snapshots
  await f.post(
    payload(
      {
        install_id: id,
        sent_at: t2,
        core: {
          boot_ok: 1,
          boot_fail: 0,
          setup_ready: 1,
          user_turns_total: 6,
          user_turns_ok: 6,
          err_4xx: 0,
          err_5xx: 0,
          aborted: 0,
          dur_gt30s: 0,
          ttfb_p50_ms: 750,
          ttfb_p95_ms: 1800,
        },
        snapshots: { carrier_mode: 'both', qq_linked: 'yes' },
      },
      t2,
    ),
    { now: t2 },
  );

  // Out-of-order earlier boot-only packet with ttfb=0 and empty snapshots must not regress counters, TTFB, or snapshots
  await f.post(
    payload(
      {
        install_id: id,
        sent_at: t1,
        core: {
          boot_ok: 2,
          boot_fail: 0,
          setup_ready: 0,
          user_turns_total: 0,
          user_turns_ok: 0,
          err_4xx: 0,
          err_5xx: 0,
          aborted: 0,
          dur_gt30s: 0,
          ttfb_p50_ms: 0,
          ttfb_p95_ms: 0,
        },
        snapshots: {},
      },
      t2,
    ),
    { now: t2 },
  );

  const row = f.db.prepare('SELECT * FROM whalenest_daily_rollups').get();
  assert.equal(row.boot_ok, 2);
  assert.equal(row.user_turns_ok, 6);
  assert.equal(row.ttfb_p50_ms, 750);
  assert.equal(row.ttfb_p95_ms, 1800);
  assert.equal(row.snapshot_carrier_mode, 'both');
  assert.equal(row.snapshot_qq_linked, 'yes');
  f.db.close();
});

test('computes monotonic 5-step funnel, D1/D7 retention, L1..L7 stickiness, guardrails, feature_summary, and excludes internal machines without touching tavern', async () => {
  const f = setup();
  const baseDayMs = Date.parse('2026-12-10T04:00:00Z'); // 2026-12-10 Asia/Shanghai
  const now = baseDayMs + 10 * DAY; // 2026-12-20

  // 5 external users + 1 internal creator source machine
  const users = Array.from({ length: 5 }, () => crypto.randomUUID());
  const internalId = '23ebe30c-8ade-4851-9be2-959f9ddc2b4c';

  const zeroFeatures = Object.fromEntries(contract.fields.features.map(k => [k, 0]));
  const zeroCore = Object.fromEntries(contract.fields.core.map(k => [k, 0]));

  // User 0: booted only (boot_ok=1, setup_ready=0, turns=0, ttfb=0)
  await f.post(
    payload(
      {
        install_id: users[0],
        day: '2026-12-10',
        sent_at: baseDayMs,
        core: { ...zeroCore, boot_ok: 1, boot_fail: 1 },
        features: zeroFeatures,
        snapshots: { carrier_mode: 'clawchat_only', qq_linked: 'no' },
      },
      baseDayMs,
    ),
    { now: baseDayMs },
  );

  // User 1: booted + setup_ready, 0 turns
  await f.post(
    payload(
      {
        install_id: users[1],
        day: '2026-12-10',
        sent_at: baseDayMs,
        core: { ...zeroCore, boot_ok: 1, setup_ready: 1 },
        features: zeroFeatures,
        snapshots: { carrier_mode: 'clawchat_only', qq_linked: 'no' },
      },
      baseDayMs,
    ),
    { now: baseDayMs },
  );

  // User 2: first_value (2 turns, no multimodal, no D1)
  await f.post(
    payload(
      {
        install_id: users[2],
        day: '2026-12-10',
        sent_at: baseDayMs,
        core: { ...zeroCore, boot_ok: 1, setup_ready: 1, user_turns_total: 3, user_turns_ok: 2, err_5xx: 1, ttfb_p50_ms: 900, ttfb_p95_ms: 2000 },
        features: { ...zeroFeatures, clawchat_user_turns: 2 },
        snapshots: { carrier_mode: 'clawchat_only', persona_mode: 'default', proactive_enabled: 'on', qq_linked: 'no' },
      },
      baseDayMs,
    ),
    { now: baseDayMs },
  );

  // User 3: aha_48h via multimodal (1 turn + 1 voice_msg_ok), no D1
  await f.post(
    payload(
      {
        install_id: users[3],
        day: '2026-12-10',
        sent_at: baseDayMs,
        core: { ...zeroCore, boot_ok: 1, setup_ready: 1, user_turns_total: 1, user_turns_ok: 1, ttfb_p50_ms: 700, ttfb_p95_ms: 1500 },
        features: { ...zeroFeatures, qq_user_turns: 1, qq_bind_ok: 1, voice_msg_ok: 1, voice_msg_fail: 1 },
        snapshots: { carrier_mode: 'qq_only', persona_mode: 'custom', proactive_enabled: 'on', qq_linked: 'yes' },
      },
      baseDayMs,
    ),
    { now: baseDayMs },
  );

  // User 4: aha_48h via >=5 turns + retained_d1 on 2026-12-11 + D7 on 2026-12-17
  await f.post(
    payload(
      {
        install_id: users[4],
        day: '2026-12-10',
        sent_at: baseDayMs,
        core: { ...zeroCore, boot_ok: 1, setup_ready: 1, user_turns_total: 5, user_turns_ok: 5, ttfb_p50_ms: 800, ttfb_p95_ms: 1600 },
        features: { ...zeroFeatures, qq_user_turns: 3, clawchat_user_turns: 2, proactive_sent: 2, proactive_replied: 1, diary_written: 1 },
        snapshots: { carrier_mode: 'clawchat_only', qq_linked: 'no' },
      },
      baseDayMs,
    ),
    { now: baseDayMs },
  );
  await f.post(
    payload(
      {
        install_id: users[4],
        day: '2026-12-11',
        sent_at: baseDayMs + DAY,
        core: { ...zeroCore, user_turns_total: 4, user_turns_ok: 4, ttfb_p50_ms: 850, ttfb_p95_ms: 1700 },
        features: { ...zeroFeatures, qq_user_turns: 4 },
        snapshots: { carrier_mode: 'both', qq_linked: 'yes' },
      },
      baseDayMs + DAY,
    ),
    { now: baseDayMs + DAY },
  );
  await f.post(
    payload(
      {
        install_id: users[4],
        day: '2026-12-17',
        sent_at: baseDayMs + 7 * DAY,
        core: { ...zeroCore, user_turns_total: 6, user_turns_ok: 6, dur_gt30s: 1, ttfb_p50_ms: 820, ttfb_p95_ms: 1900 },
        features: { ...zeroFeatures, qq_user_turns: 6, song_ok: 1 },
        snapshots: { carrier_mode: 'both', qq_linked: 'yes' },
      },
      baseDayMs + 7 * DAY,
    ),
    { now: baseDayMs + 7 * DAY },
  );

  // Internal creator machine reports heavy traffic
  await f.post(
    payload(
      {
        install_id: internalId,
        day: '2026-12-10',
        sent_at: baseDayMs,
        core: { ...zeroCore, boot_ok: 10, setup_ready: 1, user_turns_total: 100, user_turns_ok: 100, ttfb_p50_ms: 500, ttfb_p95_ms: 900 },
        features: { ...zeroFeatures, clawchat_user_turns: 100 },
      },
      baseDayMs,
    ),
    { now: baseDayMs },
  );

  // Mark internal machine via worker endpoint and verify isolated cache revision bump
  const store = makeCache();
  const prevCaches = globalThis.caches;
  globalThis.caches = { default: store };
  try {
    // Seed a tavern stats cache entry + tavern revision to prove whalenest never touches tavern cache
    await bumpTavernCacheRevision({ cache: store, rev: 'tavern-rev-fixed' });

    const unauth = await worker.fetch(
      new Request('https://noratavern.com/api/whalenest/stats?from=2026-12-10&to=2026-12-20'),
      f.env,
    );
    assert.equal(unauth.status, 401);

    const markRes = await worker.fetch(
      new Request('https://noratavern.com/api/whalenest/admin/internal-installs', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${f.env.STATS_READ_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ install_ids: [internalId] }),
      }),
      f.env,
    );
    assert.equal(markRes.status, 200);
    const markBody = await markRes.json();
    assert.equal(markBody.ok, true);
    assert.equal(markBody.marked, 1);
    assert.equal(markBody.marked_count, 1);
    assert.equal(markBody.newly_marked_count, 1);

    // tavern_internal_installs and tavernRevKey remain untouched
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM tavern_internal_installs').get().n, 0);
    const tavernRev = await (await store.match('https://noratavern.com/__nora_cache/tavern-internal-rev-v1')).json();
    assert.equal(tavernRev.rev, 'tavern-rev-fixed');
    const wnRev = await store.match('https://noratavern.com/__nora_cache/whalenest-internal-rev-v1');
    assert.ok(wnRev);

    const statsRes = await whalenestStats(
      new Request('https://noratavern.com/api/whalenest/stats?from=2026-12-10&to=2026-12-20&channel=&version=&platform=&include_internal=0'),
      f.env,
      now,
    );
    assert.equal(statsRes.status, 200);
    const stats = await statsRes.json();

    assert.equal(stats.schema, 'agent-telemetry/1');
    assert.equal(stats.project_id, 'whale-nest');
    assert.equal(stats.activation_funnel.cohort_size, 5);
    assert.deepEqual(stats.activation_funnel.counts, {
      booted: 5,
      setup_ready: 4,
      first_value: 3,
      aha_48h: 2,
      retained_d1: 1,
    });
    assert.equal(stats.retention_cohort.active_definition, 'user_turns_ok >= 1');
    assert.deepEqual(stats.retention_cohort.d1, { eligible: 5, retained: 1, rate: 0.2 });
    assert.deepEqual(stats.retention_cohort.d7, { eligible: 5, retained: 1, rate: 0.2 });

    // Trailing 7d window [2026-12-14..2026-12-20]: only User 4 active on 2026-12-17 (6 turns -> L1)
    assert.equal(stats.stickiness_lness.active_users_7d, 1);
    assert.equal(stats.stickiness_lness.distribution.l1, 1);
    assert.equal(stats.stickiness_lness.weekly_turns_median, 6);
    assert.equal(stats.engagement_depth.weekly_turns_median, 6);

    // Guardrails: zero-chat User 0/1 TTFB=0 excluded from latency samples!
    assert.equal(stats.guardrails.chat_generation.user_turns_total, 19);
    assert.equal(stats.guardrails.chat_generation.err_5xx, 1);
    assert.equal(stats.guardrails.chat_generation.dur_gt30s, 1);
    assert.equal(stats.guardrails.chat_generation.ttfb_p50_ms, 820);
    assert.equal(stats.guardrails.boot.boot_fail, 1);
    assert.equal(stats.guardrails.multimodal.voice_msg.fail_rate, 0.5);

    // Feature summary & deduplicated latest snapshots (User 4 upgraded clawchat_only -> both!)
    assert.equal(stats.feature_summary.features.qq_user_turns, 14);
    assert.equal(stats.feature_summary.features.clawchat_user_turns, 4);
    assert.equal(stats.feature_summary.proactive_reply_rate, 0.5);
    assert.equal(stats.feature_summary.active_instances.qq_user_turns, 2);
    assert.deepEqual(stats.feature_summary.snapshots.carrier_mode, {
      clawchat_only: 3,
      qq_only: 1,
      both: 1,
    });

    // include_internal=only returns solely the internal creator machine
    const onlyRes = await whalenestStats(
      new Request('https://noratavern.com/api/whalenest/stats?from=2026-12-10&to=2026-12-20&include_internal=only'),
      f.env,
      now,
    );
    const onlyStats = await onlyRes.json();
    assert.equal(onlyStats.activation_funnel.cohort_size, 1);
    assert.equal(onlyStats.feature_summary.features.clawchat_user_turns, 100);
  } finally {
    if (prevCaches === undefined) delete globalThis.caches;
    else globalThis.caches = prevCaches;
    f.db.close();
  }
});

test('aggregateRead keeps whalenest and tavern cache namespaces and revision bumps strictly isolated', async () => {
  const store = makeCache();
  let tavernCalls = 0;
  let wnCalls = 0;
  const tavernReq = new Request('https://noratavern.com/api/tavern/stats?from=2026-12-10&to=2026-12-20');
  const wnReq = new Request('https://noratavern.com/api/whalenest/stats?from=2026-12-10&to=2026-12-20');

  await aggregateRead(tavernReq, async () => Response.json({ n: ++tavernCalls }), { cache: store });
  await aggregateRead(wnReq, async () => Response.json({ n: ++wnCalls }), { cache: store });
  assert.equal(tavernCalls, 1);
  assert.equal(wnCalls, 1);

  // Bumping whalenest revision refreshes whalenest ONLY, leaving tavern a cache hit
  await bumpWhalenestCacheRevision({ cache: store, rev: 'wn-2' });
  const tHit = await aggregateRead(tavernReq, async () => Response.json({ n: ++tavernCalls }), { cache: store });
  const wMiss = await aggregateRead(wnReq, async () => Response.json({ n: ++wnCalls }), { cache: store });
  assert.equal(tHit.headers.get('X-Nora-Cache'), 'hit');
  assert.equal(wMiss.headers.get('X-Nora-Cache'), 'miss');
  assert.equal(tavernCalls, 1);
  assert.equal(wnCalls, 2);
});

test('rate limiter key, emergency pause switch, 500-item admin cap, and query filters are strictly isolated from tavern', async () => {
  const f = setup();
  const now = Date.parse('2026-12-21T06:00:00Z');
  const seenKeys = [];
  const rateLimitedEnv = {
    ...f.env,
    LAUNCHER_RATE_LIMITER: {
      async limit({ key }) {
        seenKeys.push(key);
        return { success: false };
      },
    },
  };
  const rlRes = await collectWhalenest(
    new Request('https://noratavern.com/api/whalenest/events', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '203.0.113.9', 'Content-Type': 'application/json' },
      body: JSON.stringify(payload({}, now)),
    }),
    rateLimitedEnv,
    hmacSha256Hex,
    now,
  );
  assert.equal(rlRes.status, 429);
  assert.deepEqual(seenKeys, ['whalenest:203.0.113.9']);

  // WHALENEST_TELEMETRY_PAUSED pauses whalenest only; TAVERN_TELEMETRY_PAUSED does NOT pause whalenest
  const pausedRes = await collectWhalenest(
    new Request('https://noratavern.com/api/whalenest/events', {
      method: 'POST',
      body: JSON.stringify(payload({}, now)),
    }),
    { ...f.env, WHALENEST_TELEMETRY_PAUSED: 'true' },
    hmacSha256Hex,
    now,
  );
  assert.equal(pausedRes.status, 202);
  assert.deepEqual(await pausedRes.json(), { accepted: false, paused: true, retry_after_seconds: 3600 });

  const tavernPausedOnlyRes = await collectWhalenest(
    new Request('https://noratavern.com/api/whalenest/events', {
      method: 'POST',
      body: JSON.stringify(payload({}, now)),
    }),
    { ...f.env, TAVERN_TELEMETRY_PAUSED: 'true' },
    hmacSha256Hex,
    now,
  );
  assert.equal(tavernPausedOnlyRes.status, 202);
  assert.deepEqual(await tavernPausedOnlyRes.json(), { accepted: true });

  // Admin internal-installs enforces <= 500 per array, accepts 500 ids + 500 hashes, and idempotent re-post has newly_marked_count=0
  const ids500 = Array.from({ length: 500 }, () => crypto.randomUUID());
  const hashes500 = Array.from({ length: 500 }, (_, i) => i.toString(16).padStart(64, '0'));
  const over500Res = await markWhalenestInternalInstalls(
    new Request('https://noratavern.com/api/whalenest/admin/internal-installs', {
      method: 'POST',
      body: JSON.stringify({ install_ids: [...ids500, crypto.randomUUID()] }),
    }),
    f.env,
    hmacSha256Hex,
    now,
  );
  assert.equal(over500Res.status, 400);

  const okBatchRes = await markWhalenestInternalInstalls(
    new Request('https://noratavern.com/api/whalenest/admin/internal-installs', {
      method: 'POST',
      body: JSON.stringify({ install_ids: ids500, install_hashes: hashes500 }),
    }),
    f.env,
    hmacSha256Hex,
    now,
  );
  assert.equal(okBatchRes.status, 200);
  assert.equal((await okBatchRes.json()).newly_marked_count, 1000);

  const repeatRes = await markWhalenestInternalInstalls(
    new Request('https://noratavern.com/api/whalenest/admin/internal-installs', {
      method: 'POST',
      body: JSON.stringify({ install_ids: ids500.slice(0, 10) }),
    }),
    f.env,
    hmacSha256Hex,
    now,
  );
  assert.equal((await repeatRes.json()).newly_marked_count, 0);

  // Filter validation
  for (const badQuery of [
    'from=2026-12-20&to=2026-12-10',
    'from=2026-01-01&to=2026-12-20',
    'from=2026-12-10&to=2026-12-20&channel=invalid',
    'from=2026-12-10&to=2026-12-20&platform=ios',
    'from=2026-12-10&to=2026-12-20&version=bad%20ver',
    'from=2026-12-10&to=2026-12-20&include_internal=maybe',
  ]) {
    const r = await whalenestStats(new Request(`https://noratavern.com/api/whalenest/stats?${badQuery}`), f.env, now);
    assert.equal(r.status, 400);
  }

  // Valid channel + platform + version filters return 200
  const filteredRes = await whalenestStats(
    new Request('https://noratavern.com/api/whalenest/stats?from=2026-12-21&to=2026-12-21&channel=stable&platform=clawnest&version=1.5.4'),
    f.env,
    now,
  );
  assert.equal(filteredRes.status, 200);
  assert.equal((await filteredRes.json()).activation_funnel.cohort_size, 1);
  f.db.close();
});

