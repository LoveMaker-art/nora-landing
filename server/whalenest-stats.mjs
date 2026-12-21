import contract from './whalenest-contract.json' with { type: 'json' };
import { shanghaiDate, shanghaiDateMs } from './whalenest.mjs';

const DAY = 86400000;
const AHA_WINDOW_MS = 48 * 3600000;
const MAX_RANGE_DAYS = 93;
const MIN_RETENTION_ELIGIBLE = 5;
const RETENTION_DAYS = [1, 7, 14, 28];

const CHANNELS = new Set(['all', ...contract.channels]);
const PLATFORMS = new Set(['all', ...contract.platforms]);
const VERSION_RE = new RegExp(contract.patterns.version);
const FEATURE_KEYS = contract.fields.features;
const SNAPSHOT_KEYS = contract.fields.snapshots;
const FUNNEL_STEPS = ['booted', 'setup_ready', 'first_value', 'aha_48h', 'retained_d1'];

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

function addDays(day, offset) {
  return shanghaiDate(shanghaiDateMs(day) + offset * DAY);
}

function rate(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : null;
}

function ratio(a, b) {
  return a !== null && b !== null && b > 0 ? a / b : null;
}

function retentionStat(eligible, retained) {
  return {
    eligible,
    retained,
    rate: eligible >= MIN_RETENTION_ELIGIBLE ? retained / eligible : null,
  };
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (p === 0.5) {
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx];
}

function mean(values) {
  if (!values.length) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

async function runQueries(db, stmts) {
  if (typeof db.batch === 'function') {
    return await db.batch(stmts);
  }
  const out = [];
  for (const stmt of stmts) out.push(await stmt.all());
  return out;
}

function parseQuery(url) {
  const params = url.searchParams;
  const from = params.get('from') || '';
  const to = params.get('to') || '';
  const start = shanghaiDateMs(from);
  const end = shanghaiDateMs(to) + DAY;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > MAX_RANGE_DAYS * DAY) {
    return {
      ok: false,
      error: 'invalid_range',
      message: 'Use from/to YYYY-MM-DD, inclusive, at most 93 days (Asia/Shanghai).',
    };
  }

  const channel = params.get('channel') || 'all';
  if (!CHANNELS.has(channel)) {
    return { ok: false, error: 'invalid_filter', message: 'channel must be stable, beta, canary, dev, or all.' };
  }

  const platform = params.get('platform') || 'all';
  if (!PLATFORMS.has(platform)) {
    return { ok: false, error: 'invalid_filter', message: 'platform must be clawnest, local, or all.' };
  }

  const rawVersion = params.get('version');
  if (rawVersion !== null && rawVersion !== '' && !VERSION_RE.test(rawVersion)) {
    return { ok: false, error: 'invalid_filter', message: 'Invalid version filter.' };
  }

  const rawInternal = params.get('include_internal');
  let includeInternal = false;
  if (rawInternal === null || rawInternal === '' || rawInternal === '0' || rawInternal === 'false') {
    includeInternal = false;
  } else if (rawInternal === '1' || rawInternal === 'true') {
    includeInternal = true;
  } else if (rawInternal === 'only') {
    includeInternal = 'only';
  } else {
    return { ok: false, error: 'invalid_filter', message: 'include_internal must be 0, 1, or only.' };
  }

  return {
    ok: true,
    from,
    to,
    channel,
    platform,
    version: rawVersion || null,
    includeInternal,
  };
}

function summarizeCohort(installations, rollups, todayMs) {
  const byInstall = new Map();
  for (const row of rollups) {
    let list = byInstall.get(row.install_hash);
    if (!list) {
      list = [];
      byInstall.set(row.install_hash, list);
    }
    list.push(row);
  }

  const counts = {
    booted: 0,
    setup_ready: 0,
    first_value: 0,
    aha_48h: 0,
    retained_d1: 0,
  };
  const milestones = {
    turns5_48h: 0,
    multimodal_48h: 0,
    d1_retained_any: 0,
  };

  const retTotals = {
    1: { eligible: 0, retained: 0 },
    7: { eligible: 0, retained: 0 },
    14: { eligible: 0, retained: 0 },
    28: { eligible: 0, retained: 0 },
  };
  const byDayMap = new Map();
  const ahaReached = { eligible: 0, retained: 0 };
  const ahaNotReached = { eligible: 0, retained: 0 };

  for (const inst of installations) {
    const d0Ms = shanghaiDateMs(inst.first_seen_day);
    const rows = byInstall.get(inst.install_hash) || [];

    let dayEntry = byDayMap.get(inst.first_seen_day);
    if (!dayEntry) {
      dayEntry = {
        day: inst.first_seen_day,
        cohort_size: 0,
        1: { eligible: 0, retained: 0 },
        7: { eligible: 0, retained: 0 },
        14: { eligible: 0, retained: 0 },
        28: { eligible: 0, retained: 0 },
      };
      byDayMap.set(inst.first_seen_day, dayEntry);
    }
    dayEntry.cohort_size++;

    let hasBootOk = false;
    let hasSetupReady = false;
    let userTurnsOkTotal = 0;
    let userTurnsOk48h = 0;
    let multimodalOk48h = 0;
    const activeOffsets = new Set();

    for (const r of rows) {
      const rDayMs = shanghaiDateMs(r.day);
      const offset = Math.round((rDayMs - d0Ms) / DAY);
      if (offset < 0 || offset > 28) continue;

      if ((r.boot_ok || 0) >= 1) hasBootOk = true;
      if ((r.setup_ready || 0) >= 1) hasSetupReady = true;

      const okTurns = r.user_turns_ok || 0;
      userTurnsOkTotal += okTurns;
      if (offset <= 1 || (offset === 2 && r.sent_at <= inst.first_seen_at + AHA_WINDOW_MS)) {
        userTurnsOk48h += okTurns;
        multimodalOk48h +=
          (r.voice_msg_ok || 0) +
          (r.voice_call_ok || 0) +
          (r.image_ok || 0) +
          (r.song_ok || 0) +
          (r.diary_written || 0);
      }
      if (okTurns >= 1) activeOffsets.add(offset);
    }

    const reachedBooted = hasBootOk || hasSetupReady || userTurnsOkTotal >= 1;
    const reachedSetupReady = reachedBooted && (hasSetupReady || userTurnsOkTotal >= 1);
    const reachedFirstValue = reachedSetupReady && userTurnsOkTotal >= 1;
    const reachedAha48h = reachedFirstValue && (userTurnsOk48h >= 5 || multimodalOk48h >= 1);
    const reachedRetainedD1 = reachedAha48h && activeOffsets.has(1);

    if (reachedBooted) counts.booted++;
    if (reachedSetupReady) counts.setup_ready++;
    if (reachedFirstValue) counts.first_value++;
    if (reachedAha48h) counts.aha_48h++;
    if (reachedRetainedD1) counts.retained_d1++;

    if (userTurnsOk48h >= 5) milestones.turns5_48h++;
    if (multimodalOk48h >= 1) milestones.multimodal_48h++;
    if (activeOffsets.has(1)) milestones.d1_retained_any++;

    for (const k of RETENTION_DAYS) {
      if (d0Ms + k * DAY < todayMs) {
        retTotals[k].eligible++;
        dayEntry[k].eligible++;
        if (activeOffsets.has(k)) {
          retTotals[k].retained++;
          dayEntry[k].retained++;
        }
      }
    }

    if (d0Ms + 7 * DAY < todayMs) {
      const retainedD7 = activeOffsets.has(7);
      const ahaBucket = reachedAha48h ? ahaReached : ahaNotReached;
      ahaBucket.eligible++;
      if (retainedD7) ahaBucket.retained++;
    }
  }

  const cohortSize = installations.length;
  const steps = FUNNEL_STEPS.map((step, i) => ({
    step,
    count: counts[step],
    rate_from_cohort: rate(counts[step], cohortSize),
    rate_from_previous:
      i === 0 ? rate(counts[step], cohortSize) : rate(counts[step], counts[FUNNEL_STEPS[i - 1]]),
  }));

  const ahaReachedStat = retentionStat(ahaReached.eligible, ahaReached.retained);
  const ahaNotReachedStat = retentionStat(ahaNotReached.eligible, ahaNotReached.retained);

  const byDay = [...byDayMap.values()]
    .sort((a, b) => a.day.localeCompare(b.day))
    .map(d => ({
      day: d.day,
      cohort_size: d.cohort_size,
      d1: retentionStat(d[1].eligible, d[1].retained),
      d7: retentionStat(d[7].eligible, d[7].retained),
      d14: retentionStat(d[14].eligible, d[14].retained),
      d28: retentionStat(d[28].eligible, d[28].retained),
    }));

  return {
    activation_funnel: {
      cohort_size: cohortSize,
      counts,
      milestones,
      steps,
    },
    retention_cohort: {
      active_definition: 'user_turns_ok >= 1',
      min_eligible: MIN_RETENTION_ELIGIBLE,
      d1: retentionStat(retTotals[1].eligible, retTotals[1].retained),
      d7: retentionStat(retTotals[7].eligible, retTotals[7].retained),
      d14: retentionStat(retTotals[14].eligible, retTotals[14].retained),
      d28: retentionStat(retTotals[28].eligible, retTotals[28].retained),
      aha_causality: {
        aha_reached: ahaReachedStat,
        aha_not_reached: ahaNotReachedStat,
        d7_retention_ratio: ratio(ahaReachedStat.rate, ahaNotReachedStat.rate),
      },
      by_day: byDay,
    },
  };
}

function summarizeWindow7(activeRows, windowFrom, windowTo) {
  const distribution = { l1: 0, l2: 0, l3: 0, l4: 0, l5: 0, l6: 0, l7: 0 };
  const allTurns = [];

  for (const row of activeRows) {
    const days = Math.min(7, Math.max(1, Number(row.active_days) || 1));
    distribution[`l${days}`]++;
    allTurns.push(Number(row.weekly_turns) || 0);
  }

  const activeUsers = activeRows.length;
  const l3Plus = distribution.l3 + distribution.l4 + distribution.l5 + distribution.l6 + distribution.l7;
  const l5Plus = distribution.l5 + distribution.l6 + distribution.l7;
  const weeklyMedian = percentile(allTurns, 0.5);
  const weeklyMean = mean(allTurns);

  return {
    stickiness_lness: {
      window_from: windowFrom,
      window_to: windowTo,
      active_users_7d: activeUsers,
      distribution,
      l3_plus_count: l3Plus,
      l3_plus_rate: rate(l3Plus, activeUsers),
      l5_plus_count: l5Plus,
      l5_plus_rate: rate(l5Plus, activeUsers),
      weekly_turns_median: weeklyMedian,
      weekly_turns_mean: weeklyMean,
    },
    engagement_depth: {
      window_from: windowFrom,
      window_to: windowTo,
      active_users_7d: activeUsers,
      weekly_turns_median: weeklyMedian,
      weekly_turns_mean: weeklyMean,
    },
  };
}

function summarizePeriod(periodRows) {
  let bootOk = 0;
  let bootFail = 0;
  let userTurnsTotal = 0;
  let userTurnsOk = 0;
  let err4xx = 0;
  let err5xx = 0;
  let aborted = 0;
  let durGt30s = 0;
  const ttfbP50Samples = [];
  const ttfbP95Samples = [];

  const featureTotals = Object.fromEntries(FEATURE_KEYS.map(k => [k, 0]));
  const featureInstanceSets = Object.fromEntries(FEATURE_KEYS.map(k => [k, new Set()]));
  const latestSnapshots = new Map();

  for (const r of periodRows) {
    bootOk += r.boot_ok || 0;
    bootFail += r.boot_fail || 0;
    userTurnsTotal += r.user_turns_total || 0;
    userTurnsOk += r.user_turns_ok || 0;
    err4xx += r.err_4xx || 0;
    err5xx += r.err_5xx || 0;
    aborted += r.aborted || 0;
    durGt30s += r.dur_gt30s || 0;

    if ((r.ttfb_p50_ms || 0) > 0) ttfbP50Samples.push(r.ttfb_p50_ms);
    if ((r.ttfb_p95_ms || 0) > 0) ttfbP95Samples.push(r.ttfb_p95_ms);

    for (const key of FEATURE_KEYS) {
      const val = r[key] || 0;
      featureTotals[key] += val;
      if (val >= 1) featureInstanceSets[key].add(r.install_hash);
    }

    let snapEntry = latestSnapshots.get(r.install_hash);
    for (const snapKey of SNAPSHOT_KEYS) {
      const colValue = r[`snapshot_${snapKey}`];
      if (colValue === null || colValue === undefined) continue;
      if (!snapEntry) {
        snapEntry = {};
        latestSnapshots.set(r.install_hash, snapEntry);
      }
      const prev = snapEntry[snapKey];
      if (!prev || r.day > prev.day || (r.day === prev.day && r.sent_at >= prev.sent_at)) {
        snapEntry[snapKey] = { day: r.day, sent_at: r.sent_at, value: colValue };
      }
    }
  }

  const snapshotDistributions = Object.fromEntries(
    SNAPSHOT_KEYS.map(key => [
      key,
      Object.fromEntries(contract.snapshots[key].map(enumVal => [enumVal, 0])),
    ]),
  );
  for (const snapEntry of latestSnapshots.values()) {
    for (const key of SNAPSHOT_KEYS) {
      const item = snapEntry[key];
      if (item && Object.hasOwn(snapshotDistributions[key], item.value)) {
        snapshotDistributions[key][item.value]++;
      }
    }
  }

  const activeInstances = Object.fromEntries(
    FEATURE_KEYS.map(k => [k, featureInstanceSets[k].size]),
  );
  const qqTurns = featureTotals.qq_user_turns;
  const ccTurns = featureTotals.clawchat_user_turns;
  const privateTurns = qqTurns + ccTurns;
  const proactiveReplyRate = rate(featureTotals.proactive_replied, featureTotals.proactive_sent);
  const qqTurnShare = rate(qqTurns, privateTurns);
  const clawchatTurnShare = rate(ccTurns, privateTurns);

  const llmDenom = Math.max(userTurnsTotal, userTurnsOk + err4xx + err5xx + aborted);
  const toolStat = (ok, fail) => ({ ok, fail, fail_rate: rate(fail, ok + fail) });

  return {
    guardrails: {
      chat_generation: {
        user_turns_total: userTurnsTotal,
        user_turns_ok: userTurnsOk,
        total: userTurnsTotal,
        ok_count: userTurnsOk,
        err_4xx: err4xx,
        err_5xx: err5xx,
        aborted,
        dur_gt30s: durGt30s,
        err_4xx_rate: rate(err4xx, llmDenom),
        err_5xx_rate: rate(err5xx, llmDenom),
        err_rate: rate(err4xx + err5xx, llmDenom),
        aborted_rate: rate(aborted, llmDenom),
        dur_gt30s_rate: rate(durGt30s, llmDenom),
        ttfb_p50_ms: percentile(ttfbP50Samples, 0.5),
        ttfb_p95_ms: percentile(ttfbP95Samples, 0.95),
        latency_samples: Math.max(ttfbP50Samples.length, ttfbP95Samples.length),
      },
      boot: {
        boot_ok: bootOk,
        boot_fail: bootFail,
        fail_rate: rate(bootFail, bootOk + bootFail),
      },
      qq: {
        qq_bind_ok: featureTotals.qq_bind_ok,
        qq_reconnect: featureTotals.qq_reconnect,
      },
      multimodal: {
        voice_msg: toolStat(featureTotals.voice_msg_ok, featureTotals.voice_msg_fail),
        voice_call: toolStat(featureTotals.voice_call_ok, featureTotals.voice_call_fail),
        song: toolStat(featureTotals.song_ok, featureTotals.song_fail),
        image: toolStat(featureTotals.image_ok, featureTotals.image_fail),
      },
    },
    feature_summary: {
      features: featureTotals,
      active_instances: activeInstances,
      proactive_reply_rate: proactiveReplyRate,
      qq_turn_share: qqTurnShare,
      clawchat_turn_share: clawchatTurnShare,
      derived: {
        proactive_reply_rate: proactiveReplyRate,
        private_user_turns_total: privateTurns,
        qq_turn_share: qqTurnShare,
        clawchat_turn_share: clawchatTurnShare,
      },
      sampled_installations: latestSnapshots.size,
      snapshots: snapshotDistributions,
    },
  };
}

export async function whalenestStats(request, env, now = Date.now()) {
  if (!env.DB) return json({ error: 'not_configured' }, 503);

  const parsed = parseQuery(new URL(request.url));
  if (!parsed.ok) {
    return json({ error: parsed.error, message: parsed.message }, 400);
  }

  const { from, to, channel, platform, version, includeInternal } = parsed;
  const todayMs = shanghaiDateMs(shanghaiDate(now));
  const window7From = addDays(to, -6);
  const cohortRollupEnd = addDays(to, 28);

  const instFilters = [];
  const instBindings = [from, to];
  if (channel !== 'all') {
    instFilters.push('first_channel = ?');
    instBindings.push(channel);
  }
  if (version) {
    instFilters.push('first_version = ?');
    instBindings.push(version);
  }
  if (platform !== 'all') {
    instFilters.push('platform = ?');
    instBindings.push(platform);
  }
  if (includeInternal === false) {
    instFilters.push('install_hash NOT IN (SELECT install_hash FROM whalenest_internal_installs)');
  } else if (includeInternal === 'only') {
    instFilters.push('install_hash IN (SELECT install_hash FROM whalenest_internal_installs)');
  }
  const instWhere = instFilters.length ? ` AND ${instFilters.join(' AND ')}` : '';
  const instAliasWhere = instFilters.length ? ` AND ${instFilters.map(f => `i.${f}`).join(' AND ')}` : '';

  const rollupFilters = [];
  const rollupFilterBindings = [];
  if (channel !== 'all') {
    rollupFilters.push('channel = ?');
    rollupFilterBindings.push(channel);
  }
  if (version) {
    rollupFilters.push('version = ?');
    rollupFilterBindings.push(version);
  }
  if (platform !== 'all') {
    rollupFilters.push('platform = ?');
    rollupFilterBindings.push(platform);
  }
  if (includeInternal === false) {
    rollupFilters.push('install_hash NOT IN (SELECT install_hash FROM whalenest_internal_installs)');
  } else if (includeInternal === 'only') {
    rollupFilters.push('install_hash IN (SELECT install_hash FROM whalenest_internal_installs)');
  }
  const rollupWhere = rollupFilters.length ? ` AND ${rollupFilters.join(' AND ')}` : '';
  const rollupAliasWhere = rollupFilters.length ? ` AND ${rollupFilters.map(f => `r.${f}`).join(' AND ')}` : '';

  const qInstallations = env.DB.prepare(
    `SELECT install_hash, first_seen_day, first_seen_at
     FROM whalenest_installations
     WHERE first_seen_day >= ? AND first_seen_day <= ?${instWhere}`,
  ).bind(...instBindings);

  const qCohortRollups = env.DB.prepare(
    `SELECT r.install_hash, r.day, r.sent_at,
            r.boot_ok, r.setup_ready, r.user_turns_ok,
            r.voice_msg_ok, r.voice_call_ok, r.image_ok, r.song_ok, r.diary_written
     FROM whalenest_installations i
     JOIN whalenest_daily_rollups r ON r.install_hash = i.install_hash
     WHERE i.first_seen_day >= ? AND i.first_seen_day <= ?${instAliasWhere}
       AND r.day >= i.first_seen_day
       AND r.day <= date(i.first_seen_day, '+28 days')
       AND r.day <= ?`,
  ).bind(...instBindings, cohortRollupEnd);

  const qPeriodRollups = env.DB.prepare(
    `SELECT install_hash, day, sent_at,
            boot_ok, boot_fail, setup_ready, user_turns_total, user_turns_ok,
            err_4xx, err_5xx, aborted, dur_gt30s, ttfb_p50_ms, ttfb_p95_ms,
            clawchat_user_turns, qq_user_turns, qq_group_turns, qq_bind_ok, qq_reconnect,
            proactive_sent, proactive_replied, diary_written,
            voice_msg_ok, voice_msg_fail, voice_call_ok, voice_call_fail,
            song_ok, song_fail, image_ok, image_fail,
            snapshot_carrier_mode, snapshot_persona_mode, snapshot_proactive_enabled, snapshot_qq_linked
     FROM whalenest_daily_rollups
     WHERE day >= ? AND day <= ?${rollupWhere}`,
  ).bind(from, to, ...rollupFilterBindings);

  const qWindow7Active = env.DB.prepare(
    `SELECT r.install_hash,
            COUNT(DISTINCT r.day) AS active_days,
            SUM(r.user_turns_ok) AS weekly_turns
     FROM whalenest_daily_rollups r
     WHERE r.day >= ? AND r.day <= ?
       AND r.user_turns_ok >= 1${rollupAliasWhere}
     GROUP BY r.install_hash`,
  ).bind(window7From, to, ...rollupFilterBindings);

  const [instRes, cohortRollupRes, periodRes, window7Res] = await runQueries(env.DB, [
    qInstallations,
    qCohortRollups,
    qPeriodRollups,
    qWindow7Active,
  ]);

  const cohort = summarizeCohort(instRes.results || [], cohortRollupRes.results || [], todayMs);
  const win7 = summarizeWindow7(window7Res.results || [], window7From, to);
  const period = summarizePeriod(periodRes.results || []);

  return json({
    schema_version: 1,
    schema: contract.schema,
    project_id: contract.project_id,
    timezone: contract.timezone,
    from,
    to,
    filters: {
      channel,
      version,
      platform,
      include_internal: includeInternal,
    },
    generated_at: new Date(now).toISOString(),
    activation_funnel: cohort.activation_funnel,
    retention_cohort: cohort.retention_cohort,
    stickiness_lness: win7.stickiness_lness,
    engagement_depth: win7.engagement_depth,
    guardrails: period.guardrails,
    feature_summary: period.feature_summary,
  });
}
