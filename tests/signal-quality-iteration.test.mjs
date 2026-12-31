import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { assertPaperOnly } from '../api/_lib/safety.mjs';
import { h12AdvisoryBundle } from '../src/model/live-h12.mjs';
import { formatAdvisoryEmail } from '../src/model/alert-outbox.mjs';
import { qualifiedQualityFixture } from './fixtures/signal-quality.mjs';

test('explicit false safety flags are accepted, permission values and nested secrets are rejected', () => {
  assert.equal(assertPaperOnly({ authorization_mode: 'PAPER_ONLY', live_orders_enabled: false }), true);
  assert.equal(assertPaperOnly({ manual_only: true, order_placement: false, account_access: false }), true);
  for (const value of [true, 'false', 0, null]) {
    assert.throws(() => assertPaperOnly({ order_placement: value }));
  }
  assert.throws(() => assertPaperOnly({ metadata: { secret: 'test' } }), /forbidden_field/);
  assert.throws(() => assertPaperOnly({ metadata: { safety: { account_api: true } } }));
});

test('H12 database identity is a stable UUID and its status matches the migration', () => {
  const signal = { signalId: 'H12:BTCUSDT:SELL:1', experimentId: 'HY-EXP-0018', symbol: 'BTCUSDT', signalTime: 1, entryTime: 2, entryPrice: 100, stopPrice: 105 };
  const row = h12AdvisoryBundle(signal).record.advisory;
  assert.match(row.advisory_id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(row.advisory_id, h12AdvisoryBundle(signal).record.advisory.advisory_id);
  assert.equal(row.status, 'ACTIVE');
  assert.match(row.dedupe_key, /HY-EXP-0018:BTCUSDT:SELL:1/);
});

test('0028 email always explains the six completed evaluation bars and human decision boundary', () => {
  const email = formatAdvisoryEmail({ symbol: 'BTCUSDT', action: 'REVIEW_BUY', alertLevel: 'MEDIUM', reviewModel: 'DYNAMIC_CHANNEL_OR_ATR_EXIT', reference: { entryPrice: 100, stopPrice: 95 } });
  assert.match(email.text, /6根.*1小时/);
  assert.match(email.text, /人工/);
  assert.match(email.text, /参考/);
});

test('quality assessment derives event concentration and blocks the real frozen candidate', async () => {
  const { deriveSignalQualityEvidence, evaluateSignalQuality } = await import('../src/model/signal-quality.mjs');
  const artifact = JSON.parse(fs.readFileSync(new URL('../artifacts/HY-EXP-0028/holdout-result.json', import.meta.url)));
  const evidence = deriveSignalQualityEvidence(artifact);
  assert.equal(evidence.metrics.independentEvents, 3);
  assert.equal(evidence.metrics.activeDays, 3);
  assert.ok(Math.abs(evidence.metrics.equalNotionalStressMeanBps + 3.7622188996869794) < 1e-8);
  const assessment = evaluateSignalQuality({ evidence });
  assert.equal(assessment.allowed, false);
  assert.ok(assessment.failedGates.includes('stressNetExpectancy'));
  assert.ok(assessment.failedGates.includes('withoutBestFive'));
  assert.ok(assessment.failedGates.includes('independentEvents'));
  assert.ok(assessment.failedGates.includes('prospectiveEvidence'));
  assert.equal(evaluateSignalQuality({ evidence: null }).allowed, false);
  const qualified = qualifiedQualityFixture();
  assert.equal(evaluateSignalQuality({ evidence: qualified }).allowed, true);
  for (const field of Object.keys(qualified.metrics)) {
    assert.equal(evaluateSignalQuality({ evidence: { ...qualified, metrics: { ...qualified.metrics, [field]: null } } }).allowed, false, field);
  }
  const tampered = structuredClone(artifact);
  tampered.trades[0].costs.fundingSeparate = false;
  assert.throws(() => deriveSignalQualityEvidence(tampered), /quality_cost_convention_invalid/);
});

test('fresh quote checks reject missing, stale, crossed-stop and adverse entry conditions', async () => {
  const { evaluateEntryQuote } = await import('../src/model/signal-entry-quality.mjs');
  const now = 1_000_000;
  const advisory = { symbol: 'BTCUSDT', advisory_type: 'REVIEW_BUY', entry_reference: 100, stop_reference: 95, metadata: { entryObservedAt: now - 30_000, entryTime: now - 30_000 } };
  const quote = { symbol: 'BTCUSDT', bid: 99.99, ask: 100, eventAt: now - 50, receivedAt: now - 20 };
  assert.equal(evaluateEntryQuote({ advisory, quote, now }).allowed, true);
  assert.equal(evaluateEntryQuote({ advisory, quote: null, now }).allowed, false);
  assert.equal(evaluateEntryQuote({ advisory, quote: { ...quote, eventAt: now - 5_000 }, now }).allowed, false);
  assert.equal(evaluateEntryQuote({ advisory, quote: { ...quote, bid: 94, ask: 94.01 }, now }).allowed, false);
  assert.equal(evaluateEntryQuote({ advisory, quote: { ...quote, bid: 100.09, ask: 100.1 }, now }).allowed, false);
  assert.equal(evaluateEntryQuote({ advisory: { ...advisory, metadata: { entryObservedAt: now - 510_000 } }, quote, now }).allowed, false);
  assert.equal(evaluateEntryQuote({ advisory: { ...advisory, metadata: { entryObservedAt: now - 1000, entryTime: now - 91_000 } }, quote, now }).allowed, false);
});

test('event overlap uses model lifetime rather than the short entry-mail expiry', async () => {
  const { overlappingSignalEvent } = await import('../src/model/signal-entry-quality.mjs');
  const first = { advisory_id: 'a', symbol: 'BTCUSDT', advisory_type: 'REVIEW_BUY', experiment_id: 'HY-EXP-0028', signal_at: '2026-08-21T01:00:00Z' };
  const next = { ...first, advisory_id: 'b', signal_at: '2026-08-21T02:00:00Z' };
  assert.equal(overlappingSignalEvent(next, [first])?.advisory_id, 'a');
  assert.equal(overlappingSignalEvent({ ...next, symbol: 'ETHUSDT' }, [first]), null);
  assert.equal(overlappingSignalEvent({ ...next, signal_at: '2026-08-21T07:00:00Z' }, [first]), null);
});
