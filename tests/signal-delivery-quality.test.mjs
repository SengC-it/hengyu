import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchPendingEmails } from '../api/_lib/gmail.mjs';
import { evaluateEmailSignalAdmission } from '../src/model/email-signal-cutover.mjs';
import { runHyExp0028Scan } from '../src/model/hy-exp-0028-runner.mjs';
import { qualifiedAdvisoryFixture, qualifiedQualityFixture, freshQuoteFixture } from './fixtures/signal-quality.mjs';

const NOW = Date.parse('2026-08-24T12:05:30Z');
function deliveryFixture() {
  const advisory = qualifiedAdvisoryFixture(NOW);
  const row = { outbox_id: 'outbox', advisory_id: advisory.advisory_id, status: 'PENDING', attempts: 0, body_plain: 'local fixture only' };
  let sends = 0, quotes = 0;
  const options = {
    qualityEvidence: qualifiedQualityFixture(), clock: () => NOW,
    selectRowsImpl: async (table, query) => table === 'hengyu_email_outbox'
      ? (row.status === 'PENDING' ? [{ ...row }] : [])
      : (query.filters.advisory_id ? [advisory] : []),
    updateRowImpl: async (table, filters, patch) => {
      assert.equal(table, 'hengyu_email_outbox');
      if (filters.status !== `eq.${row.status}` || (filters.attempts && filters.attempts !== `eq.${row.attempts}`)) return [];
      Object.assign(row, patch);
      return [{ ...row }];
    },
    insertRowImpl: async (table, item) => {
      assert.equal(table, 'hengyu_email_deliveries');
      return [item];
    },
    quoteFetcher: async (...args) => { quotes++; return freshQuoteFixture(...args); },
    sendImpl: async () => { sends++; return 'local-message-id'; }
  };
  return { advisory, row, options, sends: () => sends, quotes: () => quotes };
}

async function withFakeMailConfig(work) {
  const values = { HENGYU_GMAIL_SEND_ENABLED: 'true', HENGYU_GMAIL_FROM_ADDRESS: 'fixture@example.invalid',
    HENGYU_GMAIL_TO_ADDRESS: 'fixture@example.invalid', HENGYU_GMAIL_APP_PASSWORD: 'fixture' };
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  try { return await work(); }
  finally { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
}

test('real qualification blocks scans before all external I/O, regardless of historical release approval', async () => {
  const unexpected = async () => { throw new Error('external I/O must not run'); };
  const result = await runHyExp0028Scan({ causalInputFetcher: unexpected, ingestImpl: unexpected, dispatchImpl: unexpected, quoteFetcher: unexpected });
  assert.equal(result.reason, 'SIGNAL_QUALITY_NOT_VALIDATED');
  assert.equal(result.marketDataFetched, false);
});

test('candidate-supplied qualification cannot override server-side release evidence', async () => {
  const advisory = qualifiedAdvisoryFixture(NOW);
  advisory.metadata.qualityEvidence = qualifiedQualityFixture();
  const result = evaluateEmailSignalAdmission({ advisory, now: NOW, quote: await freshQuoteFixture('BTCUSDT', { clock: () => NOW }) });
  assert.equal(result.reason, 'SIGNAL_QUALITY_NOT_VALIDATED');
});

test('a second UUID or business-key alias cannot create a second actionable email for one candidate', async () => {
  const advisory = qualifiedAdvisoryFixture(NOW);
  for (const alias of [{ advisory_id: '33333333-3333-8333-8333-333333333333' }, { dedupe_key: 'alias' }]) {
    const result = evaluateEmailSignalAdmission({ advisory: { ...advisory, ...alias }, now: NOW,
      qualityEvidence: qualifiedQualityFixture(), quote: await freshQuoteFixture('BTCUSDT', { clock: () => NOW }) });
    assert.equal(result.reason, 'EMAIL_CANDIDATE_IDENTITY_INVALID');
  }
});

test('dispatch blocks actual evidence before fetching quotes or contacting mail transport', () => withFakeMailConfig(async () => {
  const f = deliveryFixture();
  delete f.options.qualityEvidence;
  const result = await dispatchPendingEmails(10, f.options);
  assert.equal(result[0].reason, 'SIGNAL_QUALITY_NOT_VALIDATED');
  assert.equal(f.row.status, 'SKIPPED');
  assert.equal(f.quotes(), 0);
  assert.equal(f.sends(), 0);
}));

test('dispatch re-fetches public quotes and blocks stale quotes instead of using the queued quote', () => withFakeMailConfig(async () => {
  const f = deliveryFixture();
  f.advisory.metadata.entryQuote = await freshQuoteFixture('BTCUSDT', { clock: () => NOW });
  f.options.quoteFetcher = async () => ({ ...f.advisory.metadata.entryQuote, eventAt: NOW - 5000 });
  const result = await dispatchPendingEmails(10, f.options);
  assert.equal(result[0].reason, 'ENTRY_QUOTE_STALE_OR_INVALID');
  assert.equal(f.row.status, 'SKIPPED');
  assert.equal(f.sends(), 0);
}));

test('concurrent dispatchers send a claimed outbox row exactly once in the local contract test', () => withFakeMailConfig(async () => {
  const f = deliveryFixture();
  const result = await Promise.all([dispatchPendingEmails(10, f.options), dispatchPendingEmails(10, f.options)]);
  assert.equal(f.sends(), 1);
  assert.equal(f.row.status, 'SENT');
  assert.equal(f.row.attempts, 1);
  assert.equal(result.flat().filter(item => item.status === 'SENT').length, 1);
}));

test('accepted mail followed by a database failure is not automatically sent a second time', () => withFakeMailConfig(async () => {
  const f = deliveryFixture();
  f.options.insertRowImpl = async () => { throw new Error('simulated database outage'); };
  const result = await dispatchPendingEmails(10, f.options);
  assert.equal(result[0].reason, 'DELIVERY_OUTCOME_REQUIRES_RECONCILIATION');
  assert.equal(f.row.status, 'SENDING');
  await dispatchPendingEmails(10, f.options);
  assert.equal(f.sends(), 1);
}));

test('ambiguous mail timeout remains claimed and requires reconciliation', () => withFakeMailConfig(async () => {
  const f = deliveryFixture();
  f.options.sendImpl = async () => { throw new Error('simulated SMTP timeout after DATA'); };
  await dispatchPendingEmails(10, f.options);
  assert.equal(f.row.status, 'SENDING');
  assert.equal(f.row.last_error, 'DELIVERY_OUTCOME_REQUIRES_RECONCILIATION');
}));
