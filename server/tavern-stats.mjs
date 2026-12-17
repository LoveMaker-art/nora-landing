import contract from './tavern-contract.json' with { type: 'json' };
import { shanghaiDate, shanghaiDateMs } from './tavern.mjs';

const DAY = 86400000;
const AHA_WINDOW_MS = 48 * 3600000;
const MAX_RANGE_DAYS = 93;
const MIN_RETENTION_ELIGIBLE = 5;
const RETENTION_DAYS = [1, 7, 14, 28];

const CHANNELS = new Set(['all', ...contract.channels]);
const VERSION_RE = new RegExp(contract.patterns.version);
const DEVICES = contract.devices;
const FUNNEL_STEPS = ['opened', 'boot_ready', 'card_ready', 'first_chat', 'aha_3turns_48h'];

const MCP_SUM_EXPR =
  'mcp_card_search_ok + mcp_card_search_fail + mcp_card_import_ok + mcp_card_import_fail + ' +
  'mcp_ext_install_ok + mcp_ext_install_fail + mcp_chat_companion_ok + ' +
  'mcp_config_help_ok + mcp_config_help_fail + card_import_nora_mcp_ok + card_import_nora_mcp_fail';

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
    return { ok: false, error: 'invalid_filter', message: 'channel must be beta, stable, or all.' };
  }
  const version = params.get('version');
  if (version !== null && version !== '' && !VERSION_RE.test(version)) {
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
    version: version || null,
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
    opened: 0,
    boot_ready: 0,
    api_setup: 0,
    card_ready: 0,
    first_chat: 0,
    aha_3turns_48h: 0,
  };
  const milestones = {
    custom_api_setup: 0,
    card_ready_any: 0,
    mcp_used: 0,
    mcp_only_no_boot: 0,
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
  const mcpD7 = { eligible: 0, retained: 0 };
  const stOnlyD7 = { eligible: 0, retained: 0 };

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

    let hasOpened = false;
    let hasBootReady = false;
    let hasApiSetup = false;
    let hasCardReady = false;
    let chatOkTotal = 0;
    let chatOk48h = 0;
    let usedMcpBeforeD7 = false;
    let usedMcpWindow = false;
    const activeOffsets = new Set();

    for (const r of rows) {
      const rDayMs = shanghaiDateMs(r.day);
      const offset = Math.round((rDayMs - d0Ms) / DAY);
      if (offset < 0 || offset > 28) continue;

      if (r.boot_opens >= 1) hasOpened = true;
      if (r.boot_ready_count >= 1) hasBootReady = true;
      if (r.api_setup_ok >= 1) hasApiSetup = true;
      if (
        r.card_import_web_ui_ok >= 1 ||
        r.card_import_nora_mcp_ok >= 1 ||
        r.mcp_card_import_ok >= 1 ||
        (r.asset_char_bucket !== null && r.asset_char_bucket !== '0')
      ) {
        hasCardReady = true;
      }

      const okTurns = r.chat_ok_count || 0;
      chatOkTotal += okTurns;
      if (offset <= 1 || (offset === 2 && r.sent_at <= inst.first_seen_at + AHA_WINDOW_MS)) {
        chatOk48h += okTurns;
      }
      if (okTurns >= 1) activeOffsets.add(offset);
      if ((r.mcp_uses || 0) > 0) {
        usedMcpWindow = true;
        if (offset <= 6) usedMcpBeforeD7 = true;
      }
    }

    const reachedAha = chatOk48h >= 3;
    const reachedOpened =
      hasOpened || hasBootReady || hasApiSetup || hasCardReady || chatOkTotal >= 1 || usedMcpWindow;
    const reachedBootReady = reachedOpened && (hasBootReady || hasApiSetup || chatOkTotal >= 1);
    const reachedCardReady = reachedBootReady && (hasCardReady || chatOkTotal >= 1);
    const reachedFirstChat = reachedCardReady && chatOkTotal >= 1;
    const reachedAhaStep = reachedFirstChat && reachedAha;

    if (reachedOpened) counts.opened++;
    if (reachedBootReady) counts.boot_ready++;
    if (hasApiSetup) {
      counts.api_setup++;
      milestones.custom_api_setup++;
    }
    if (hasCardReady || chatOkTotal >= 1) milestones.card_ready_any++;
    if (usedMcpWindow) {
      milestones.mcp_used++;
      if (!reachedBootReady) milestones.mcp_only_no_boot++;
    }
    if (reachedCardReady) counts.card_ready++;
    if (reachedFirstChat) counts.first_chat++;
    if (reachedAhaStep) counts.aha_3turns_48h++;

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
      const ahaBucket = reachedAhaStep ? ahaReached : ahaNotReached;
      ahaBucket.eligible++;
      if (retainedD7) ahaBucket.retained++;

      const mcpBucket = usedMcpBeforeD7 ? mcpD7 : stOnlyD7;
      mcpBucket.eligible++;
      if (retainedD7) mcpBucket.retained++;
    }
  }

  const cohortSize = installations.length;
  const steps = FUNNEL_STEPS.map((step, i) => ({
    step,
    count: counts[step],
    rate_from_cohort: rate(counts[step], cohortSize),
    rate_from_previous: i === 0 ? rate(counts[step], cohortSize) : rate(counts[step], counts[FUNNEL_STEPS[i - 1]]),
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
      active_definition: 'chat_ok_count >= 1',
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
    mcpD7Stat: retentionStat(mcpD7.eligible, mcpD7.retained),
    stOnlyD7Stat: retentionStat(stOnlyD7.eligible, stOnlyD7.retained),
  };
}

function summarizeWindow7(activeRows, windowFrom, windowTo) {
  const distribution = { l1: 0, l2: 0, l3: 0, l4: 0, l5: 0, l6: 0, l7: 0 };
  const allTurns = [];
  const mcpTurns = [];
  const stOnlyTurns = [];

  for (const row of activeRows) {
    const days = Math.min(7, Math.max(1, Number(row.active_days) || 1));
    distribution[`l${days}`]++;
    const turns = Number(row.weekly_turns) || 0;
    allTurns.push(turns);
    if (row.used_mcp) mcpTurns.push(turns);
    else stOnlyTurns.push(turns);
  }

  const activeUsers = activeRows.length;
  const l3Plus = distribution.l3 + distribution.l4 + distribution.l5 + distribution.l6 + distribution.l7;
  const l5Plus = distribution.l5 + distribution.l6 + distribution.l7;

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
    },
    weeklyTurns: {
      active_users_7d: activeUsers,
      median: percentile(allTurns, 0.5),
      mean: mean(allTurns),
      mcp: {
        active_users_7d: mcpTurns.length,
        median: percentile(mcpTurns, 0.5),
        mean: mean(mcpTurns),
      },
      stOnly: {
        active_users_7d: stOnlyTurns.length,
        median: percentile(stOnlyTurns, 0.5),
        mean: mean(stOnlyTurns),
      },
    },
  };
}

function emptyBootAcc() {
  return {
    opens: 0,
    ready_count: 0,
    bounce_count: 0,
    sw_cached_count: 0,
    p50Samples: [],
    p95Samples: [],
  };
}

function finalizeBootAcc(acc) {
  const unfinishedCount = Math.max(0, acc.opens - acc.ready_count - acc.bounce_count);
  return {
    opens: acc.opens,
    ready_count: acc.ready_count,
    bounce_count: acc.bounce_count,
    unfinished_count: unfinishedCount,
    sw_cached_count: acc.sw_cached_count,
    ready_rate: rate(acc.ready_count, acc.opens),
    bounce_rate: rate(acc.bounce_count, acc.opens),
    sw_cache_hit_rate: rate(acc.sw_cached_count, acc.opens),
    ready_ms_p50: percentile(acc.p50Samples, 0.5),
    ready_ms_p95: percentile(acc.p95Samples, 0.95),
    latency_samples: Math.max(acc.p50Samples.length, acc.p95Samples.length),
  };
}

function summarizePeriod(periodRows) {
  // Latest non-null asset snapshot per installation in [from, to]
  const latestSnapshots = new Map();

  const bootOverall = emptyBootAcc();
  const bootByDevice = {};
  for (const d of DEVICES) bootByDevice[d] = emptyBootAcc();

  let chatTotal = 0;
  let chatOk = 0;
  let chat4xx = 0;
  let chat5xx = 0;
  let chatAborted = 0;
  let chatStream = 0;
  let chatNonStream = 0;
  let durLt10s = 0;
  let durS10_30 = 0;
  let durS30_60 = 0;
  let durS60_120 = 0;
  let durGt120s = 0;
  const ttfbP50Samples = [];
  const ttfbP95Samples = [];

  let webUiOk = 0;
  let webUiFail = 0;
  let noraMcpCardOk = 0;
  let noraMcpCardFail = 0;
  let errCompressedPhoto = 0;
  let errInvalidFormat = 0;
  let errOther = 0;

  let mcpCardSearchOk = 0;
  let mcpCardSearchFail = 0;
  let mcpCardImportOk = 0;
  let mcpCardImportFail = 0;
  let mcpExtInstallOk = 0;
  let mcpExtInstallFail = 0;
  let mcpChatCompanionOk = 0;
  let mcpConfigHelpOk = 0;
  let mcpConfigHelpFail = 0;

  for (const r of periodRows) {
    if (r.asset_char_bucket !== null) {
      const prev = latestSnapshots.get(r.install_hash);
      if (!prev || r.day > prev.day || (r.day === prev.day && r.sent_at >= prev.sent_at)) {
        latestSnapshots.set(r.install_hash, {
          day: r.day,
          sent_at: r.sent_at,
          char_bucket: r.asset_char_bucket,
          worldbook_bucket: r.asset_worldbook_bucket,
          preset_bucket: r.asset_preset_bucket,
          max_turns_bucket: r.asset_max_turns_bucket,
        });
      }
    }

    const dev = DEVICES.includes(r.primary_device) ? r.primary_device : 'unknown';
    for (const acc of [bootOverall, bootByDevice[dev]]) {
      acc.opens += r.boot_opens || 0;
      acc.ready_count += r.boot_ready_count || 0;
      acc.bounce_count += r.boot_bounce_count || 0;
      acc.sw_cached_count += r.boot_sw_cached_count || 0;
      if (r.boot_ready_ms_p50 !== null && r.boot_ready_ms_p50 !== undefined) acc.p50Samples.push(r.boot_ready_ms_p50);
      if (r.boot_ready_ms_p95 !== null && r.boot_ready_ms_p95 !== undefined) acc.p95Samples.push(r.boot_ready_ms_p95);
    }

    chatTotal += r.chat_total || 0;
    chatOk += r.chat_ok_count || 0;
    chat4xx += r.chat_err_4xx || 0;
    chat5xx += r.chat_err_5xx || 0;
    chatAborted += r.chat_aborted_count || 0;
    chatStream += r.chat_stream_count || 0;
    chatNonStream += r.chat_non_stream_count || 0;
    durLt10s += r.chat_dur_lt10s || 0;
    durS10_30 += r.chat_dur_s10_30 || 0;
    durS30_60 += r.chat_dur_s30_60 || 0;
    durS60_120 += r.chat_dur_s60_120 || 0;
    durGt120s += r.chat_dur_gt120s || 0;
    if (r.chat_ttfb_p50_ms !== null && r.chat_ttfb_p50_ms !== undefined) ttfbP50Samples.push(r.chat_ttfb_p50_ms);
    if (r.chat_ttfb_p95_ms !== null && r.chat_ttfb_p95_ms !== undefined) ttfbP95Samples.push(r.chat_ttfb_p95_ms);

    webUiOk += r.card_import_web_ui_ok || 0;
    webUiFail += r.card_import_web_ui_fail || 0;
    noraMcpCardOk += r.card_import_nora_mcp_ok || 0;
    noraMcpCardFail += r.card_import_nora_mcp_fail || 0;
    errCompressedPhoto += r.card_import_err_compressed_photo || 0;
    errInvalidFormat += r.card_import_err_invalid_format || 0;
    errOther += r.card_import_err_other || 0;

    mcpCardSearchOk += r.mcp_card_search_ok || 0;
    mcpCardSearchFail += r.mcp_card_search_fail || 0;
    mcpCardImportOk += r.mcp_card_import_ok || 0;
    mcpCardImportFail += r.mcp_card_import_fail || 0;
    mcpExtInstallOk += r.mcp_ext_install_ok || 0;
    mcpExtInstallFail += r.mcp_ext_install_fail || 0;
    mcpChatCompanionOk += r.mcp_chat_companion_ok || 0;
    mcpConfigHelpOk += r.mcp_config_help_ok || 0;
    mcpConfigHelpFail += r.mcp_config_help_fail || 0;
  }

  const assetBuckets = {
    sampled_installations: latestSnapshots.size,
    char_bucket: Object.fromEntries(contract.assetBuckets.char_bucket.map(b => [b, 0])),
    worldbook_bucket: Object.fromEntries(contract.assetBuckets.worldbook_bucket.map(b => [b, 0])),
    preset_bucket: Object.fromEntries(contract.assetBuckets.preset_bucket.map(b => [b, 0])),
    max_turns_bucket: Object.fromEntries(contract.assetBuckets.max_turns_bucket.map(b => [b, 0])),
  };
  for (const snap of latestSnapshots.values()) {
    if (snap.char_bucket in assetBuckets.char_bucket) assetBuckets.char_bucket[snap.char_bucket]++;
    if (snap.worldbook_bucket in assetBuckets.worldbook_bucket) assetBuckets.worldbook_bucket[snap.worldbook_bucket]++;
    if (snap.preset_bucket in assetBuckets.preset_bucket) assetBuckets.preset_bucket[snap.preset_bucket]++;
    if (snap.max_turns_bucket in assetBuckets.max_turns_bucket) assetBuckets.max_turns_bucket[snap.max_turns_bucket]++;
  }

  const byDevice = {};
  for (const d of DEVICES) byDevice[d] = finalizeBootAcc(bootByDevice[d]);

  const durTotal = durLt10s + durS10_30 + durS30_60 + durS60_120 + durGt120s;
  const cardTotalOk = webUiOk + noraMcpCardOk;
  const cardTotalFail = webUiFail + noraMcpCardFail;
  const cardTotalAttempts = cardTotalOk + cardTotalFail;
  const cardErrTotal = errCompressedPhoto + errInvalidFormat + errOther;

  const mcpTotalOk = mcpCardSearchOk + mcpCardImportOk + mcpExtInstallOk + mcpChatCompanionOk + mcpConfigHelpOk;
  const mcpTotalFail = mcpCardSearchFail + mcpCardImportFail + mcpExtInstallFail + mcpConfigHelpFail;
  const mcpTotalCalls = mcpTotalOk + mcpTotalFail;

  const toolStat = (ok, fail) => ({ ok, fail, fail_rate: rate(fail, ok + fail) });

  return {
    asset_buckets: assetBuckets,
    guardrails_l2: {
      boot: {
        overall: finalizeBootAcc(bootOverall),
        by_device: byDevice,
      },
      chat_generation: {
        total: chatTotal,
        ok_count: chatOk,
        err_4xx: chat4xx,
        err_5xx: chat5xx,
        aborted_count: chatAborted,
        stream_count: chatStream,
        non_stream_count: chatNonStream,
        dur_gt120s: durGt120s,
        duration_buckets: {
          lt10s: durLt10s,
          s10_30: durS10_30,
          s30_60: durS30_60,
          s60_120: durS60_120,
          gt120s: durGt120s,
        },
        err_4xx_rate: rate(chat4xx, chatTotal),
        err_5xx_rate: rate(chat5xx, chatTotal),
        aborted_rate: rate(chatAborted, chatTotal),
        dur_gt120s_rate: chatTotal > 0 ? rate(durGt120s, chatTotal) : rate(durGt120s, durTotal),
        ttfb_p50_ms: percentile(ttfbP50Samples, 0.5),
        ttfb_p95_ms: percentile(ttfbP95Samples, 0.95),
      },
      card_import: {
        web_ui_ok: webUiOk,
        web_ui_fail: webUiFail,
        nora_mcp_ok: noraMcpCardOk,
        nora_mcp_fail: noraMcpCardFail,
        total_ok: cardTotalOk,
        total_fail: cardTotalFail,
        total_attempts: cardTotalAttempts,
        fail_rate: rate(cardTotalFail, cardTotalAttempts),
        web_ui_fail_rate: rate(webUiFail, webUiOk + webUiFail),
        nora_mcp_fail_rate: rate(noraMcpCardFail, noraMcpCardOk + noraMcpCardFail),
        err_compressed_photo: errCompressedPhoto,
        err_invalid_format: errInvalidFormat,
        err_other: errOther,
        compressed_photo_share: cardErrTotal > 0 ? rate(errCompressedPhoto, cardErrTotal) : rate(errCompressedPhoto, cardTotalFail),
      },
      mcp_assist: {
        total_ok: mcpTotalOk,
        total_fail: mcpTotalFail,
        total_calls: mcpTotalCalls,
        fail_rate: rate(mcpTotalFail, mcpTotalCalls),
        chat_companion_ok: mcpChatCompanionOk,
        by_tool: {
          card_search: toolStat(mcpCardSearchOk, mcpCardSearchFail),
          card_import: toolStat(mcpCardImportOk, mcpCardImportFail),
          ext_install: toolStat(mcpExtInstallOk, mcpExtInstallFail),
          config_help: toolStat(mcpConfigHelpOk, mcpConfigHelpFail),
        },
      },
    },
  };
}

export async function tavernStats(request, env, now = Date.now()) {
  if (!env.DB) return json({ error: 'not_configured' }, 503);

  const parsed = parseQuery(new URL(request.url));
  if (!parsed.ok) {
    return json({ error: parsed.error, message: parsed.message }, 400);
  }

  const { from, to, channel, version, includeInternal } = parsed;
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
  if (includeInternal === false) {
    instFilters.push('install_hash NOT IN (SELECT install_hash FROM tavern_internal_installs)');
  } else if (includeInternal === 'only') {
    instFilters.push('install_hash IN (SELECT install_hash FROM tavern_internal_installs)');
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
  if (includeInternal === false) {
    rollupFilters.push('install_hash NOT IN (SELECT install_hash FROM tavern_internal_installs)');
  } else if (includeInternal === 'only') {
    rollupFilters.push('install_hash IN (SELECT install_hash FROM tavern_internal_installs)');
  }
  const rollupWhere = rollupFilters.length ? ` AND ${rollupFilters.join(' AND ')}` : '';
  const rollupAliasWhere = rollupFilters.length ? ` AND ${rollupFilters.map(f => `r.${f}`).join(' AND ')}` : '';

  const qInstallations = env.DB.prepare(
    `SELECT install_hash, first_seen_day, first_seen_at
     FROM tavern_installations
     WHERE first_seen_day >= ? AND first_seen_day <= ?${instWhere}`,
  ).bind(...instBindings);

  const qCohortRollups = env.DB.prepare(
    `SELECT r.install_hash, r.day, r.sent_at,
            r.boot_opens, r.boot_ready_count,
            r.api_setup_ok,
            r.card_import_web_ui_ok, r.card_import_nora_mcp_ok, r.mcp_card_import_ok,
            r.asset_char_bucket,
            r.chat_ok_count,
            (r.mcp_card_search_ok + r.mcp_card_search_fail
             + r.mcp_card_import_ok + r.mcp_card_import_fail
             + r.mcp_ext_install_ok + r.mcp_ext_install_fail
             + r.mcp_chat_companion_ok
             + r.mcp_config_help_ok + r.mcp_config_help_fail
             + r.card_import_nora_mcp_ok + r.card_import_nora_mcp_fail) AS mcp_uses
     FROM tavern_installations i
     JOIN tavern_daily_rollups r ON r.install_hash = i.install_hash
     WHERE i.first_seen_day >= ? AND i.first_seen_day <= ?${instAliasWhere}
       AND r.day >= i.first_seen_day
       AND r.day <= date(i.first_seen_day, '+28 days')
       AND r.day <= ?`,
  ).bind(...instBindings, cohortRollupEnd);

  const qPeriodRollups = env.DB.prepare(
    `SELECT install_hash, day, sent_at, primary_device,
            boot_opens, boot_ready_count, boot_bounce_count, boot_sw_cached_count,
            boot_ready_ms_p50, boot_ready_ms_p95,
            card_import_web_ui_ok, card_import_web_ui_fail,
            card_import_nora_mcp_ok, card_import_nora_mcp_fail,
            card_import_err_compressed_photo, card_import_err_invalid_format, card_import_err_other,
            chat_total, chat_ok_count, chat_err_4xx, chat_err_5xx, chat_aborted_count,
            chat_stream_count, chat_non_stream_count,
            chat_dur_lt10s, chat_dur_s10_30, chat_dur_s30_60, chat_dur_s60_120, chat_dur_gt120s,
            chat_ttfb_p50_ms, chat_ttfb_p95_ms,
            asset_char_bucket, asset_worldbook_bucket, asset_preset_bucket, asset_max_turns_bucket,
            mcp_card_search_ok, mcp_card_search_fail,
            mcp_card_import_ok, mcp_card_import_fail,
            mcp_ext_install_ok, mcp_ext_install_fail,
            mcp_chat_companion_ok,
            mcp_config_help_ok, mcp_config_help_fail
     FROM tavern_daily_rollups
     WHERE day >= ? AND day <= ?${rollupWhere}`,
  ).bind(from, to, ...rollupFilterBindings);

  const qWindow7Active = env.DB.prepare(
    `SELECT r.install_hash,
            COUNT(DISTINCT r.day) AS active_days,
            SUM(r.chat_ok_count) AS weekly_turns,
            EXISTS (
              SELECT 1 FROM tavern_daily_rollups m
              WHERE m.install_hash = r.install_hash
                AND m.day <= ?
                AND (${MCP_SUM_EXPR.replace(/\b(mcp_|card_import_)/g, 'm.$1')}) > 0
            ) AS used_mcp
     FROM tavern_daily_rollups r
     WHERE r.day >= ? AND r.day <= ?
       AND r.chat_ok_count >= 1${rollupAliasWhere}
     GROUP BY r.install_hash`,
  ).bind(to, window7From, to, ...rollupFilterBindings);

  const [instRes, cohortRollupRes, periodRes, window7Res] = await runQueries(env.DB, [
    qInstallations,
    qCohortRollups,
    qPeriodRollups,
    qWindow7Active,
  ]);

  const cohort = summarizeCohort(instRes.results || [], cohortRollupRes.results || [], todayMs);
  const win7 = summarizeWindow7(window7Res.results || [], window7From, to);
  const period = summarizePeriod(periodRes.results || []);

  const noraAttribution = {
    with_mcp: {
      d7_retention: cohort.mcpD7Stat,
      active_users_7d: win7.weeklyTurns.mcp.active_users_7d,
      weekly_turns_median: win7.weeklyTurns.mcp.median,
      weekly_turns_mean: win7.weeklyTurns.mcp.mean,
    },
    st_only: {
      d7_retention: cohort.stOnlyD7Stat,
      active_users_7d: win7.weeklyTurns.stOnly.active_users_7d,
      weekly_turns_median: win7.weeklyTurns.stOnly.median,
      weekly_turns_mean: win7.weeklyTurns.stOnly.mean,
    },
    d7_retention_ratio: ratio(cohort.mcpD7Stat.rate, cohort.stOnlyD7Stat.rate),
    weekly_turns_median_ratio: ratio(win7.weeklyTurns.mcp.median, win7.weeklyTurns.stOnly.median),
  };

  return json({
    schema_version: 1,
    schema: contract.schema,
    timezone: contract.timezone,
    from,
    to,
    filters: {
      channel,
      version,
      include_internal: includeInternal,
    },
    generated_at: new Date(now).toISOString(),
    activation_funnel: cohort.activation_funnel,
    retention_cohort: cohort.retention_cohort,
    stickiness_lness: win7.stickiness_lness,
    engagement_depth: {
      asset_buckets: period.asset_buckets,
      window_from: window7From,
      window_to: to,
      active_users_7d: win7.weeklyTurns.active_users_7d,
      weekly_turns_median: win7.weeklyTurns.median,
      weekly_turns_mean: win7.weeklyTurns.mean,
    },
    nora_attribution: noraAttribution,
    guardrails_l2: period.guardrails_l2,
  });
}
