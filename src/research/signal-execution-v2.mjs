export const LABEL_VERSION = 'SIGNAL_EXECUTION_V2';
export const MANUAL_DELAYS_SECONDS = Object.freeze([15, 30, 60, 120, 300]);
const HOUR = 3_600_000, FIVE_MINUTES = 300_000;
const direction = side => side === 'BUY' ? 1 : side === 'SELL' ? -1 : NaN;
const positive = n => Number.isFinite(n) && n > 0;

export function costAdjustedBps({ entryPrice, exitPrice, side, costBps, fundingBps = 0 }) {
  if (![entryPrice, exitPrice].every(positive) || !Number.isFinite(direction(side))
    || !Number.isFinite(costBps) || costBps < 0 || !Number.isFinite(fundingBps)) throw new Error('INVALID_RETURN_INPUT');
  return direction(side) * (exitPrice - entryPrice) / entryPrice * 10_000 + fundingBps - costBps;
}

function indexBars(rows, interval) {
  const map = new Map();
  for (const row of rows) {
    if (!Number.isSafeInteger(row.openTime) || row.openTime % interval !== 0
      || row.closeTime !== row.openTime + interval - 1
      || ![row.open, row.high, row.low, row.close].every(positive)
      || row.low > Math.min(row.open, row.close) || row.high < Math.max(row.open, row.close)
      || row.low > row.high || map.has(row.openTime)) throw new Error('INVALID_OR_DUPLICATE_BAR');
    map.set(row.openTime, row);
  }
  return map;
}

function fundingResult({ funding, symbol, side, entryTime, entryInterval, entryPrice, exitInterval }) {
  if (!funding?.complete || !Array.isArray(funding.rows) || !(funding.from <= entryInterval.start && funding.to >= exitInterval.end)) {
    return { fundingBps: null, netReason: 'FUNDING_COVERAGE_UNKNOWN' };
  }
  let bps = 0;
  const seen = new Set();
  for (const row of funding.rows) {
    if (row.symbol !== symbol || !Number.isSafeInteger(row.fundingTime) || !Number.isFinite(row.fundingRate)
      || !positive(row.markPrice) || seen.has(row.fundingTime)) return { fundingBps: null, netReason: 'FUNDING_INVALID_OR_MARK_MISSING' };
    seen.add(row.fundingTime);
    if (row.fundingTime < entryInterval.start || row.fundingTime > exitInterval.end) continue;
    // At exact entry/exit or inside an intrabar stop, settlement ordering is unknown.
    if ((row.fundingTime >= entryInterval.start && row.fundingTime <= entryInterval.end)
      || (row.fundingTime >= exitInterval.start && row.fundingTime <= exitInterval.end)) {
      return { fundingBps: null, netReason: 'FUNDING_ORDER_UNCERTAIN' };
    }
    bps -= direction(side) * row.fundingRate * row.markPrice / entryPrice * 10_000;
  }
  return { fundingBps: bps, netReason: null };
}

function resolved(signal, entryTime, entryPrice, exitPrice, exitInterval, exitReason, triggerPrecision, funding, entryInterval = { start: entryTime, end: entryTime }) {
  const grossBps = costAdjustedBps({ entryPrice, exitPrice, side: signal.side, costBps: 0 });
  const f = fundingResult({ funding, symbol: signal.symbol, side: signal.side, entryTime, entryInterval, entryPrice, exitInterval });
  const costs = {};
  for (const cost of [18, 27, 36]) {
    costs[`priceOnlyNet${cost}Bps`] = grossBps - cost;
    costs[`net${cost}Bps`] = f.fundingBps === null ? null : grossBps + f.fundingBps - cost;
  }
  return { labelVersion: LABEL_VERSION, resultType: 'MODEL_REFERENCE_NOT_ACCOUNT', status: 'RESOLVED',
    symbol: signal.symbol, side: signal.side, decisionTime: signal.decisionTime, entryTime, entryInterval, entryPrice, stopPrice: signal.stopPrice,
    exitTime: exitInterval.start === exitInterval.end ? exitInterval.end : null,
    exitInterval, exitPrice, exitReason, triggerPrecision, grossBps, ...f, ...costs };
}

export function labelSignalV2({ signal, bars5m = [], exitBars = [], funding = null } = {}) {
  const unavailable = reason => ({ labelVersion: LABEL_VERSION, status: 'NOT_EVALUABLE', reason, net18Bps: null, net27Bps: null, net36Bps: null });
  const interval = signal?.intervalHours * HOUR, terminal = signal?.decisionTime + signal?.holdHours * HOUR;
  if (![HOUR, 4 * HOUR].includes(interval) || !Number.isSafeInteger(signal.decisionTime)
    || signal.decisionTime % interval !== 0 || signal.entryTime !== signal.decisionTime + FIVE_MINUTES
    || ![6, 24].includes(signal.holdHours) || !Number.isFinite(direction(signal.side)) || !positive(signal.stopPrice)) return unavailable('INVALID_SIGNAL');
  let five, exits;
  try { five = indexBars(bars5m, FIVE_MINUTES); exits = indexBars(exitBars, interval); }
  catch (error) { return unavailable(error.message); }
  const entryPrice = five.get(signal.entryTime)?.open;
  if (!positive(entryPrice) || direction(signal.side) * (entryPrice - signal.stopPrice) <= 0) return unavailable('ENTRY_MISSING_OR_STOP_INVALID');
  const close = (price, start, end, reason, precision) => resolved(signal, signal.entryTime, entryPrice, price, { start, end }, reason, precision, funding);
  for (let t = signal.entryTime; t < terminal; t += FIVE_MINUTES) {
    const row = five.get(t);
    if (!row) return unavailable('POST_ENTRY_GRID_INCOMPLETE');
    if (direction(signal.side) * (row.open - signal.stopPrice) <= 0) return close(row.open, t, t, 'ATR_STOP', 'BAR_OPEN');
    if (signal.side === 'BUY' ? row.low <= signal.stopPrice : row.high >= signal.stopPrice) {
      return close(signal.stopPrice, t, t + FIVE_MINUTES, 'ATR_STOP', '5M_INTERVAL');
    }
    const boundary = t + FIVE_MINUTES;
    if (boundary % interval !== 0) continue;
    const current = exits.get(boundary - interval);
    const prior = Array.from({ length: 60 }, (_, i) => exits.get(boundary - (i + 2) * interval));
    if (!current || current.close !== row.close || prior.some(item => !item)) return unavailable('EXIT_CHANNEL_GRID_INCOMPLETE');
    const crossed = signal.side === 'BUY' ? current.close <= Math.min(...prior.map(item => item.low)) : current.close >= Math.max(...prior.map(item => item.high));
    if (crossed || boundary === terminal) return close(current.close, boundary, boundary, crossed ? 'DYNAMIC_CHANNEL_EXIT' : 'TERMINAL_EXIT', 'COMPLETED_CLOSE_REFERENCE');
  }
  return unavailable('TERMINAL_MISSING');
}

function executableQuote(quotes, signal, target) {
  return quotes.map(q => ({ ...q, receivedAt: q.serverReceivedAtUpper ?? q.receivedAt,
    receivedAtLower: Math.max(q.eventAt, q.serverReceivedAtLower ?? q.receivedAt) }))
    .filter(q => q.symbol === signal.symbol && q.clockTrusted === true
    && Number.isSafeInteger(q.receivedAt) && Number.isSafeInteger(q.eventAt)
    && q.receivedAtLower >= target && q.receivedAtLower <= q.receivedAt && q.receivedAt <= target + 2000
    && q.eventAt >= target && q.eventAt <= q.receivedAt && q.receivedAt - q.eventAt <= 1000
    && positive(q.bid) && positive(q.ask) && q.bid < q.ask)
    .sort((a, b) => a.receivedAt - b.receivedAt || a.eventAt - b.eventAt)[0];
}

// Fixed model exit comparison; this does not prescribe the user's actual exit.
export function replayManualDelays({ signal, quotes = [], funding = null } = {}) {
  return MANUAL_DELAYS_SECONDS.map(delaySeconds => {
    const base = { delaySeconds, status: 'NOT_EVALUABLE', resultType: 'MODEL_REFERENCE_NOT_ACCOUNT', net18Bps: null, net27Bps: null, net36Bps: null };
    if (!Number.isFinite(direction(signal?.side)) || !Number.isSafeInteger(signal?.decisionTime) || !positive(signal.stopPrice)) return { ...base, reason: 'INVALID_SIGNAL' };
    const target = signal.decisionTime + delaySeconds * 1000;
    const entry = executableQuote(quotes, signal, target);
    if (!entry) return { ...base, reason: 'ENTRY_QUOTE_MISSING' };
    if (entry.receivedAt > signal.decisionTime + 300000) return { ...base, reason: 'SIGNAL_EXPIRED' };
    const entryPrice = signal.side === 'BUY' ? entry.ask : entry.bid;
    if (direction(signal.side) * (entryPrice - signal.stopPrice) <= 0) return { ...base, reason: 'STOP_ALREADY_CROSSED' };
    if (!Number.isSafeInteger(signal.modelExitTime) || signal.modelExitTime <= entry.receivedAt) return { ...base, reason: 'MODEL_EXIT_MISSING_OR_BEFORE_ENTRY' };
    const exit = executableQuote(quotes, signal, signal.modelExitTime);
    if (!exit) return { ...base, reason: 'EXIT_QUOTE_MISSING' };
    const exitPrice = signal.side === 'BUY' ? exit.bid : exit.ask;
    return { ...base, ...resolved(signal, entry.receivedAt, entryPrice, exitPrice,
      { start: exit.eventAt, end: exit.receivedAt }, 'FIXED_MODEL_EXIT_COMPARISON', 'OBSERVED_BID_ASK', funding,
      { start: entry.receivedAtLower, end: entry.receivedAt }),
      costBasis: 'SPREAD_IN_QUOTES_PLUS_ROUND_TRIP_FEE_SLIPPAGE_BUDGET', reason: null };
  });
}
