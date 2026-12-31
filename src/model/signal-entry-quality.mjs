import { SIGNAL_QUALITY_POLICY } from './signal-quality.mjs';

const timestamp = value => typeof value === 'number' ? value : Date.parse(value);
export function evaluateEntryQuote({ advisory, quote, now = Date.now() } = {}) {
  const rules = SIGNAL_QUALITY_POLICY.execution;
  const reject = reason => ({ allowed: false, reason });
  const observedAt = timestamp(advisory?.metadata?.entryObservedAt);
  const entryAt = timestamp(advisory?.metadata?.entryTime);
  if (!Number.isFinite(now) || !Number.isFinite(observedAt) || !Number.isFinite(entryAt)
    || entryAt > observedAt || observedAt > now || now - entryAt > rules.maximumReferenceAgeMs) return reject('ENTRY_REFERENCE_STALE');
  if (!quote || quote.symbol !== advisory?.symbol) return reject('ENTRY_QUOTE_UNAVAILABLE');
  if (![quote.bid, quote.ask, quote.eventAt, quote.receivedAt].every(value => typeof value === 'number' && Number.isFinite(value))
    || quote.bid <= 0 || quote.ask < quote.bid || quote.eventAt > now || quote.receivedAt > now
    || now - quote.eventAt > rules.maximumQuoteAgeMs || now - quote.receivedAt > rules.maximumQuoteAgeMs) return reject('ENTRY_QUOTE_STALE_OR_INVALID');
  const entry = Number(advisory.entry_reference), stop = Number(advisory.stop_reference);
  if (!(entry > 0 && stop > 0)) return reject('ENTRY_REFERENCE_INVALID');
  const isBuy = advisory.advisory_type === 'REVIEW_BUY';
  if (!isBuy && advisory.advisory_type !== 'REVIEW_SELL') return reject('ENTRY_DIRECTION_INVALID');
  if (isBuy ? quote.bid <= stop : quote.ask >= stop) return reject('ENTRY_STOP_ALREADY_CROSSED');
  const spreadBps = (quote.ask - quote.bid) / ((quote.ask + quote.bid) / 2) * 10_000;
  const adverseDeviationBps = (isBuy ? quote.ask - entry : entry - quote.bid) / entry * 10_000;
  if (spreadBps > rules.maximumSpreadBps) return reject('ENTRY_SPREAD_TOO_WIDE');
  if (adverseDeviationBps > rules.maximumAdverseDeviationBps) return reject('ENTRY_PRICE_MOVED_ADVERSELY');
  return { allowed: true, reason: null, spreadBps, adverseDeviationBps };
}

export function overlappingSignalEvent(advisory, previous = []) {
  const decision = timestamp(advisory.signal_at);
  if (!Number.isFinite(decision)) throw new Error('invalid_event_time');
  return previous.find(row => (!row.dedupe_key || row.dedupe_key !== advisory.dedupe_key)
    && (row.advisory_id !== advisory.advisory_id || !advisory.advisory_id)
    && row.symbol === advisory.symbol && row.advisory_type === advisory.advisory_type
    && row.experiment_id === advisory.experiment_id
    && timestamp(row.signal_at) <= decision
    && timestamp(row.signal_at) + SIGNAL_QUALITY_POLICY.execution.modelEventLifetimeMs > decision) ?? null;
}
