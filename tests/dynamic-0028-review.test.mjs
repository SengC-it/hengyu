import test from 'node:test';
import assert from 'node:assert/strict';

const HOUR = 3_600_000, FIVE = 300_000;
const decision = Date.parse('2026-08-21T12:00:00Z');
function fixture() {
  return {
    advisory: { advisory_id: 'example', symbol: 'BTCUSDT', experiment_id: 'HY-EXP-0028', advisory_type: 'REVIEW_BUY', entry_reference: 100, stop_reference: 95, metadata: { decisionTime: decision, entryTime: new Date(decision + FIVE).toISOString(), modelId: 'HY-EXP-0028-RULE-A-EMAIL-001' } },
    bars1h: Array.from({ length: 66 }, (_, i) => ({ openTime: decision + (i - 60) * HOUR, closeTime: decision + (i - 59) * HOUR - 1, open: 100, high: 102, low: 98, close: 101 })),
    bars5m: Array.from({ length: 71 }, (_, i) => ({ openTime: decision + (i + 1) * FIVE, closeTime: decision + (i + 2) * FIVE - 1, open: 100, high: 102, low: 98, close: 101 })),
    now: decision + 6 * HOUR,
    fundingRows: []
  };
}

test('dynamic 0028 review accepts no fixed TP and terminates at the frozen sixth hourly boundary', async () => {
  const { reviewDynamic0028 } = await import('../src/model/dynamic-0028-review.mjs');
  const result = reviewDynamic0028(fixture());
  assert.equal(result.status, 'CLOSED');
  assert.equal(result.exitReason, 'TERMINAL_EXIT');
  assert.equal(result.exitAt, decision + 6 * HOUR);
  assert.equal(result.entryAt, decision + FIVE);
  assert.equal(result.netPnlBps, 82);
  assert.equal(result.resultType, 'MODEL_REFERENCE_NOT_ACCOUNT');
});

test('gap stop uses the bar open and a missing bar never becomes a win or a forced stop', async () => {
  const { reviewDynamic0028 } = await import('../src/model/dynamic-0028-review.mjs');
  const input = fixture();
  input.bars5m[0] = { ...input.bars5m[0], open: 94, high: 94.5, low: 93, close: 94 };
  assert.equal(reviewDynamic0028(input).exitPrice, 94);
  input.bars5m.shift();
  assert.equal(reviewDynamic0028(input).status, 'DATA_INSUFFICIENT');
});

test('dynamic channel closes before terminal and unknown funding stays separate from gross return', async () => {
  const { reviewDynamic0028 } = await import('../src/model/dynamic-0028-review.mjs');
  const input = fixture();
  input.bars1h[60] = { ...input.bars1h[60], close: 97, low: 96 };
  input.bars5m[10] = { ...input.bars5m[10], close: 97, low: 96 };
  delete input.fundingRows;
  const result = reviewDynamic0028(input);
  assert.equal(result.status, 'CLOSED');
  assert.equal(result.exitReason, 'DYNAMIC_CHANNEL_EXIT');
  assert.equal(result.exitAt, decision + HOUR);
  assert.equal(result.netPnlBps, null);
  assert.equal(result.netPnlReason, 'FUNDING_DATA_UNAVAILABLE');
});

test('funding within an approximate stop interval cannot become known net profit', async () => {
  const { reviewDynamic0028 } = await import('../src/model/dynamic-0028-review.mjs');
  const input = fixture();
  input.bars5m[0].low = 94;
  input.fundingRows = [{ symbol: 'BTCUSDT', fundingTime: decision + FIVE + 1000, fundingRate: '-0.01', markPrice: '100' }];
  const result = reviewDynamic0028(input);
  assert.equal(result.exitReason, 'ATR_STOP');
  assert.equal(result.triggerPrecision, '5M_RANGE');
  assert.equal(result.netPnlBps, null);
  assert.equal(result.netPnlReason, 'FUNDING_AT_EXECUTION_BOUNDARY_UNCERTAIN');
});

test('the API read model routes 0028 through its dynamic evaluator and preserves model-only net results', async () => {
  const { readSentReview } = await import('../api/_lib/review-read-model.mjs');
  const input = fixture();
  const calls = [];
  const result = await readSentReview(100, {
    now: input.now, hasConfig: () => true, experimentId: 'HY-EXP-0028', signal: new AbortController().signal,
    selectRowsImpl: async (table, { filters, limit, signal }) => {
      assert.ok(signal instanceof AbortSignal);
      if (table === 'hengyu_advisories') return [input.advisory, { advisory_id: 'other', experiment_id: 'HY-EXP-0018' }];
      assert.equal(limit, 100);
      assert.equal(filters.status, 'eq.SENT');
      assert.equal(filters.sent_at, `lte.${new Date(input.now).toISOString()}`);
      return [{
        outbox_id: 'local', advisory_id: input.advisory.advisory_id, alert_level: 'MEDIUM',
        sent_at: new Date(decision + FIVE + 30_000).toISOString(), body_plain: '入场价：100\n止损价：95\n止盈价：无固定止盈价（动态退出）'
      }, { outbox_id: 'other', advisory_id: 'other' }];
    },
    fetchImpl: async url => {
      const query = new URL(url);
      calls.push(query);
      const bars = query.searchParams.get('interval') === '1h' ? input.bars1h : input.bars5m;
      const payload = query.pathname.endsWith('/fundingRate') ? [] : bars.map(row => [row.openTime, row.open, row.high, row.low, row.close, '1', row.closeTime]);
      return { ok: true, text: async () => JSON.stringify(payload) };
    }
  });
  assert.equal(result.reviews.length, 1);
  assert.equal(result.reviews[0].exitReason, 'TERMINAL_EXIT');
  assert.equal(result.reviews[0].netPnlBps, 82);
  assert.equal(result.summary.netEvaluatedSignals, 1);
  assert.equal(result.summary.meanNetPnlBps, 82);
  assert.equal(result.rule, 'PER_MODEL_REFERENCE_REVIEW');
  assert.equal(calls.length, 3);
});

test('missing dynamic provenance produces an invalid review without fetching data or throwing during serialization', async () => {
  const { readSentReview } = await import('../api/_lib/review-read-model.mjs');
  const input = fixture();
  input.advisory.metadata = {};
  const result = await readSentReview(100, {
    now: input.now, hasConfig: () => true,
    selectRowsImpl: async table => table === 'hengyu_advisories' ? [input.advisory] : [{ advisory_id: input.advisory.advisory_id, sent_at: new Date(decision + FIVE).toISOString() }],
    fetchImpl: async () => { throw new Error('invalid model must not fetch'); }
  });
  assert.equal(result.reviews[0].status, 'INVALID');
  assert.equal(result.reviews[0].entryAt, null);
  assert.equal(result.summary.netEvaluatedSignals, 0);
});

test('a sent email with different references cannot be credited with the dynamic model result', async () => {
  const { readSentReview } = await import('../api/_lib/review-read-model.mjs');
  const input = fixture();
  const result = await readSentReview(100, {
    now: input.now, hasConfig: () => true,
    selectRowsImpl: async table => table === 'hengyu_advisories' ? [input.advisory] : [{
      advisory_id: input.advisory.advisory_id, sent_at: new Date(decision + FIVE).toISOString(), body_plain: '入场价：110\n止损价：95'
    }],
    fetchImpl: async () => { throw new Error('inconsistent references must not fetch'); }
  });
  assert.equal(result.reviews[0].status, 'INVALID');
  assert.equal(result.reviews[0].reason, 'email_and_dynamic_model_references_inconsistent');
  assert.equal(result.summary.netEvaluatedSignals, 0);
});
