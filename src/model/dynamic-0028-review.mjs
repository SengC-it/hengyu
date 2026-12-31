import { SIGNAL_QUALITY_POLICY } from './signal-quality.mjs';

const HOUR = 3_600_000, FIVE_MINUTES = 300_000;
const time = value => typeof value === 'number' ? value : Date.parse(value);
const endOf = row => row.closeBoundary ?? row.closeTime + 1;

function series(rows, interval, now) {
  const result = new Map();
  for (const row of rows) {
    if (!Number.isSafeInteger(row.openTime) || row.openTime % interval !== 0
      || endOf(row) !== row.openTime + interval
      || ![row.open, row.high, row.low, row.close].every(value => Number.isFinite(value) && value > 0)
      || row.low > Math.min(row.open, row.close) || row.high < Math.max(row.open, row.close)
      || result.has(row.openTime)) throw new Error('invalid_or_duplicate_market_bar');
    if (endOf(row) <= now) result.set(row.openTime, row);
  }
  return result;
}

// Reference-model review only. Bar-range stop timing is explicitly approximate.
export function reviewDynamic0028({ advisory, bars1h = [], bars5m = [], fundingRows = null, now = Date.now() } = {}) {
  const metadata = advisory?.metadata ?? {};
  const decision = time(metadata.decisionTime);
  const entryAt = time(metadata.entryTime);
  const terminal = decision + 6 * HOUR;
  const entryPrice = Number(advisory?.entry_reference), stopPrice = Number(advisory?.stop_reference);
  const base = {
    signalId: advisory?.advisory_id ?? null, experimentId: advisory?.experiment_id ?? null,
    symbol: advisory?.symbol ?? null, side: 'BUY', entryAt: Number.isFinite(entryAt) ? entryAt : null, entryPrice, stopPrice, takeProfitPrice: null,
    exitAt: null, exitPrice: null, exitReason: null, pnlBps: null, pnlPercent: null, netPnlBps: null,
    markPrice: null, markAt: null, markPnlBps: null, checkedAt: now, observedUntil: null,
    dataPoints: 0, dataQuality: 'COMPLETED_KLINES', triggerPrecision: null,
    resultType: 'MODEL_REFERENCE_NOT_ACCOUNT', rule: 'HY_EXP_0028_DYNAMIC_CHANNEL_ATR_SIX_BARS'
  };
  const missing = reason => ({ ...base, status: 'DATA_INSUFFICIENT', reason });
  if (advisory?.experiment_id !== 'HY-EXP-0028' || advisory?.advisory_type !== 'REVIEW_BUY'
    || metadata.modelId !== 'HY-EXP-0028-RULE-A-EMAIL-001'
    || !Number.isSafeInteger(decision) || decision % HOUR !== 0 || entryAt !== decision + FIVE_MINUTES
    || !Number.isFinite(now) || !(entryPrice > stopPrice && stopPrice > 0)) {
    return { ...base, status: 'INVALID', reason: 'dynamic_model_identity_or_references_invalid' };
  }
  let hourly, five;
  try {
    hourly = series(bars1h, HOUR, now);
    five = series(bars5m, FIVE_MINUTES, now);
  } catch (error) { return missing(error.message); }

  function closed(price, at, reason, precision, interval = null) {
    const gross = (price - entryPrice) / entryPrice * 10_000;
    let fundingBps = 0, netPnlReason = null;
    if (!Array.isArray(fundingRows)) netPnlReason = 'FUNDING_DATA_UNAVAILABLE';
    else {
      const seen = new Set();
      for (const row of fundingRows) {
        const fundedAt = Number(row.fundingTime);
        if (!Number.isSafeInteger(fundedAt) || seen.has(fundedAt) || (row.symbol && row.symbol !== advisory.symbol)) { netPnlReason = 'FUNDING_DATA_INVALID'; break; }
        seen.add(fundedAt);
        if (fundedAt < entryAt || fundedAt > at) continue;
        if (fundedAt === entryAt || fundedAt === at || (interval && fundedAt >= interval.start && fundedAt <= interval.end)) { netPnlReason = 'FUNDING_AT_EXECUTION_BOUNDARY_UNCERTAIN'; break; }
        if (row.fundingRate == null || String(row.fundingRate).trim() === '' || !Number.isFinite(Number(row.fundingRate)) || !(Number(row.markPrice) > 0)) { netPnlReason = 'FUNDING_MARK_PRICE_MISSING'; break; }
        fundingBps -= Number(row.fundingRate) * Number(row.markPrice) / entryPrice * 10_000;
      }
    }
    const executionCostBps = SIGNAL_QUALITY_POLICY.baseRoundTripCostBps;
    return {
      ...base, status: 'CLOSED', reason: null, exitAt: at, exitPrice: price, exitReason: reason,
      pnlBps: gross, pnlPercent: gross / 100, grossPriceReturnBps: gross,
      executionCostBps, realizedFundingBps: netPnlReason ? null : fundingBps,
      netPnlBps: netPnlReason ? null : gross + fundingBps - executionCostBps, netPnlReason,
      triggerPrecision: precision, triggerWindow: interval,
      observedUntil: at, dataPoints: five.size,
      exitTimeMeaning: precision === '5M_RANGE' ? 'OBSERVED_BY_BAR_CLOSE_NOT_EXACT_TRIGGER' : 'MODEL_BOUNDARY'
    };
  }

  let latest = null;
  for (let cursor = entryAt; cursor + FIVE_MINUTES <= Math.min(now, terminal); cursor += FIVE_MINUTES) {
    const bar = five.get(cursor);
    if (!bar) return missing('completed_5m_grid_incomplete');
    latest = bar;
    if (bar.open <= stopPrice) return closed(bar.open, cursor, 'ATR_STOP', 'BAR_OPEN');
    if (bar.low <= stopPrice) return closed(stopPrice, endOf(bar), 'ATR_STOP', '5M_RANGE', { start: cursor, end: endOf(bar) - 1 });
    const boundary = endOf(bar);
    if (boundary % HOUR === 0) {
      const current = hourly.get(boundary - HOUR);
      if (!current || current.close !== bar.close) return missing('completed_1h_close_missing_or_inconsistent');
      const prior = Array.from({ length: 60 }, (_, index) => hourly.get(boundary - HOUR - (index + 1) * HOUR));
      if (prior.some(row => !row)) return missing('dynamic_channel_history_incomplete');
      const channelLow = Math.min(...prior.map(row => row.low));
      if (current.close <= channelLow) return closed(current.close, boundary, 'DYNAMIC_CHANNEL_EXIT', 'HOUR_CLOSE');
      if (boundary === terminal) return closed(current.close, boundary, 'TERMINAL_EXIT', 'HOUR_CLOSE');
    }
  }
  if (!latest) return missing('completed_entry_5m_bar_not_available');
  return {
    ...base, status: 'HOLDING', reason: null, markPrice: latest.close, markAt: endOf(latest),
    markPnlBps: (latest.close - entryPrice) / entryPrice * 10_000,
    observedUntil: endOf(latest), dataPoints: five.size
  };
}
