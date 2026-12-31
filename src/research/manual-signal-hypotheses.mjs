const HOUR = 3_600_000;

export function generateManualCandidates({ symbol, bars, hypothesis }) {
  const interval = hypothesis.interval_hours * HOUR;
  if (![HOUR, 4 * HOUR].includes(interval) || !['H4_TREND', 'H1_RETEST'].includes(hypothesis.id)) throw new Error('UNREGISTERED_HYPOTHESIS');
  for (let i = 0; i < bars.length; i++) {
    const row = bars[i];
    if (!Number.isSafeInteger(row.openTime) || row.openTime % interval !== 0 || row.closeTime !== row.openTime + interval - 1
      || (i > 0 && row.openTime !== bars[i - 1].openTime + interval)
      || ![row.open, row.high, row.low, row.close].every(n => Number.isFinite(n) && n > 0)
      || row.low > Math.min(row.open, row.close) || row.high < Math.max(row.open, row.close)) throw new Error('HYPOTHESIS_BAR_GRID_INVALID');
  }
  const candidates = [];
  const lookback = hypothesis.breakout_lookback;
  let ema = bars[0]?.close, previousEma = ema, nextDecisionAllowed = -Infinity, suppressed = 0;
  for (let i = 0; i < bars.length; i++) {
    const row = bars[i];
    previousEma = ema;
    const alpha = 2 / (50 + 1);
    ema = i === 0 ? row.close : alpha * row.close + (1 - alpha) * ema;
    if (i < Math.max(lookback + 1, 60)) continue;
    let side = null;
    if (hypothesis.id === 'H4_TREND') {
      const prior = bars.slice(i - lookback, i);
      if (row.close > Math.max(...prior.map(b => b.high)) && row.close > ema && ema > previousEma) side = 'BUY';
      if (row.close < Math.min(...prior.map(b => b.low)) && row.close < ema && ema < previousEma) side = 'SELL';
    } else {
      const breakout = bars[i - 1], prior = bars.slice(i - 1 - lookback, i - 1);
      const high = Math.max(...prior.map(b => b.high)), low = Math.min(...prior.map(b => b.low));
      if (breakout.close > high && row.low <= high && row.close > high) side = 'BUY';
      if (breakout.close < low && row.high >= low && row.close < low) side = 'SELL';
    }
    if (!side) continue;
    const decisionTime = row.closeTime + 1;
    if (decisionTime < nextDecisionAllowed) { suppressed++; continue; }
    const history = bars.slice(i - 20, i + 1);
    const atr20 = history.slice(1).reduce((sum, b, j) => sum + Math.max(b.high - b.low,
      Math.abs(b.high - history[j].close), Math.abs(b.low - history[j].close)), 0) / 20;
    if (!(atr20 > 0)) continue;
    candidates.push({ experimentId: 'HY-EXP-0041', hypothesisId: hypothesis.id, symbol, side, decisionTime,
      entryTime: decisionTime + 300000, atr20, signalClose: row.close,
      intervalHours: hypothesis.interval_hours, holdHours: hypothesis.hold_hours });
    nextDecisionAllowed = decisionTime + hypothesis.hold_hours * HOUR;
  }
  return { candidates, suppressed };
}

export function timeSlice(rows, start, end, field = 'openTime') {
  function lowerBound(time) {
    let low = 0, high = rows.length;
    while (low < high) { const mid = (low + high) >>> 1; if (rows[mid][field] < time) low = mid + 1; else high = mid; }
    return low;
  }
  return rows.slice(lowerBound(start), lowerBound(end));
}

export function summarizeSignalOutcomes(rows, field = 'net27Bps') {
  const valid = rows.filter(r => r.status === 'RESOLVED' && Number.isFinite(r[field]));
  const values = valid.map(r => r[field]);
  const gains = values.filter(n => n > 0).reduce((a, b) => a + b, 0);
  const losses = -values.filter(n => n < 0).reduce((a, b) => a + b, 0);
  const sorted = [...values].sort((a, b) => b - a);
  const trimmed = sorted.slice(5);
  let groups = 0, through = -Infinity;
  for (const row of [...valid].sort((a, b) => a.entryTime - b.entryTime)) {
    if (row.entryTime >= through) groups++;
    through = Math.max(through, row.exitInterval.end);
  }
  return { field, metricScope: field.startsWith('priceOnly') ? 'PRICE_ONLY_EXCLUDING_FUNDING' : valid.length === rows.length ? 'FULL_SAMPLE_NET' : 'FUNDING_KNOWN_SUBSET_NOT_STRATEGY_RETURN',
    total: rows.length, evaluated: valid.length, coverage: rows.length ? valid.length / rows.length : 0,
    meanBps: values.length ? values.reduce((a, b) => a + b, 0) / values.length : null,
    profitFactor: losses > 0 ? gains / losses : null, noLossesObserved: values.length > 0 && losses === 0,
    positiveRate: values.length ? values.filter(n => n > 0).length / values.length : null,
    bestFiveRemovedMeanBps: trimmed.length ? trimmed.reduce((a, b) => a + b, 0) / trimmed.length : null,
    transitiveOverlapGroups: groups, calendarSpanDays: valid.length ? (Math.max(...valid.map(r => r.exitInterval.end)) - Math.min(...valid.map(r => r.entryTime))) / 86400000 : 0 };
}
