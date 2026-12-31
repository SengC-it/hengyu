import { fetchFuturesBookQuote, fetchFuturesKlines } from '../../api/_lib/market-data.mjs';

export function createSamplingAudit({ symbols, start, intervalMs = 1000, minDurationMs = 48 * 3_600_000 }) {
  const stats = Object.fromEntries(symbols.map(symbol => [symbol, { count: 0, first: null, last: null, maxGapMs: 0 }]));
  let clockFailures = 0, invalidQuotes = 0, sampleCount = 0, errors = 0, lastSampleAt = null;
  return {
    add(sample) {
      sampleCount++;
      if (!sample.clock?.trusted || !Number.isSafeInteger(sample.sampledAt)
        || sample.sampledAt < start || (lastSampleAt !== null && sample.sampledAt <= lastSampleAt)) clockFailures++;
      lastSampleAt = sample.sampledAt;
      errors += sample.errors?.length ?? 0;
      const seen = new Set();
      for (const q of sample.quotes ?? []) {
        const s = stats[q.symbol];
        if (!s || seen.has(q.symbol) || !q.clockTrusted || !Number.isSafeInteger(q.eventAt)
          || !Number.isSafeInteger(q.receivedAt) || q.eventAt > q.receivedAt + 1000
          || q.receivedAt - q.eventAt > 1000 || q.receivedAt < start || (s.last !== null && q.receivedAt <= s.last)
          || !Number.isFinite(q.bid) || !Number.isFinite(q.ask) || q.bid <= 0 || q.ask <= q.bid) { invalidQuotes++; continue; }
        seen.add(q.symbol);
        s.maxGapMs = Math.max(s.maxGapMs, q.receivedAt - (s.last ?? start));
        s.first ??= q.receivedAt;
        s.last = q.receivedAt;
        s.count++;
      }
    },
    finish({ end, now = Date.now() }) {
      const expected = Math.max(1, Math.floor((end - start) / intervalMs));
      const streams = Object.entries(stats).map(([symbol, s]) => ({ symbol, ...s,
        coverage: Math.min(1, s.count / expected), maxGapMs: Math.max(s.maxGapMs, end - (s.last ?? start)),
        ageMs: s.last === null ? null : now - s.last }));
      const reasons = [];
      if (end - start < minDurationMs) reasons.push('OBSERVATION_TOO_SHORT');
      if (!streams.length || streams.some(s => s.coverage < .99 || s.count === 0)) reasons.push('SAMPLING_COVERAGE_LOW');
      if (streams.some(s => s.maxGapMs > intervalMs * 2)) reasons.push('SAMPLING_GAP');
      if (streams.some(s => s.ageMs === null || s.ageMs < -1000 || s.ageMs > intervalMs * 2 + 2000)) reasons.push('DATA_STALE_OR_FUTURE');
      if (clockFailures) reasons.push('CLOCK_UNTRUSTED');
      if (invalidQuotes || errors) reasons.push('INVALID_QUOTES_OR_REQUEST_ERRORS');
      return { schemaVersion: 1, status: reasons.length ? 'NOT_READY' : 'READY', reasons,
        scope: 'QUOTE_SAMPLING_ENGINEERING_ONLY', promotionEligible: false,
        start, end, checkedAt: now, durationMs: end - start, minDurationMs, intervalMs, expected, sampleCount,
        clockFailures, invalidQuotes, errors, streams };
    }
  };
}

export function assessSamplingQuality(samples, options) {
  const audit = createSamplingAudit(options);
  for (const sample of samples) audit.add(sample);
  return audit.finish(options);
}

export async function collectSignalSample({ symbols, includeKlines = false, fetchImpl = fetch, clock = Date.now, monotonic = () => performance.now() }) {
  const base = String(process.env.HENGYU_MARKET_DATA_BASE_URL || 'https://fapi.binance.com').replace(/\/$/, '');
  const attempts = [];
  for (let i = 0; i < 3; i++) {
    const sentAt = clock(), sentMono = monotonic();
    const response = await fetchImpl(`${base}/fapi/v1/time`, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`PUBLIC_TIME_HTTP_${response.status}`);
    const raw = JSON.parse(await response.text());
    const receivedAt = clock(), elapsedMs = monotonic() - sentMono;
    const offsetMs = raw.serverTime - (sentAt + receivedAt) / 2;
    const trusted = Number.isSafeInteger(raw.serverTime) && elapsedMs >= 0 && elapsedMs <= 1000
      && Math.abs(offsetMs) <= 1000 && Math.abs(receivedAt - sentAt - elapsedMs) <= 100;
    attempts.push({ sentAt, receivedAt, elapsedMs, offsetMs, trusted, raw });
    if (trusted) break;
  }
  const calibration = attempts.find(item => item.trusted) ?? attempts.at(-1);
  const sample = { sampledAt: calibration.receivedAt, clock: { ...calibration, attempts }, quotes: [], klines: {}, errors: [] };
  // Do not use a bad local clock to manufacture prospective timestamps.
  if (!calibration.trusted) return sample;
  const results = await Promise.allSettled(symbols.map(async symbol => {
    const quote = await fetchFuturesBookQuote(symbol, { fetchImpl, clock });
    if (!includeKlines) return { quote };
    const end = Math.floor(calibration.raw.serverTime / 300000) * 300000 - 1;
    const bars = await fetchFuturesKlines(symbol, end + 1 - 600000, end, { interval: '5m', fetchImpl });
    return { quote, bars };
  }));
  results.forEach((result, index) => {
    if (result.status === 'rejected') sample.errors.push({ symbol: symbols[index], error: result.reason.message });
    else {
      const q = result.value.quote;
      sample.quotes.push({ ...q, clockTrusted: calibration.trusted,
        serverReceivedAtLower: Math.floor(q.receivedAt + calibration.offsetMs - calibration.elapsedMs / 2),
        serverReceivedAtUpper: Math.ceil(q.receivedAt + calibration.offsetMs + calibration.elapsedMs / 2) });
      if (result.value.bars) sample.klines[symbols[index]] = result.value.bars;
    }
  });
  return sample;
}
