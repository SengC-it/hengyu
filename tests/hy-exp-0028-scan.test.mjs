import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import handler from '../api/hy-exp-0028-scan.js';
import { createHyExp0028Handler } from '../src/model/hy-exp-0028-entry.mjs';
import { runHyExp0028Scan as runScan } from '../src/model/hy-exp-0028-runner.mjs';
import { qualifiedQualityFixture, freshQuoteFixture } from './fixtures/signal-quality.mjs';

const runHyExp0028Scan = options => runScan({ qualityEvidence: qualifiedQualityFixture(), quoteFetcher: freshQuoteFixture, ...options });
import {
  EMAIL_SIGNAL_CUTOVER_CONFIG,
  isEmailSignalCutoverConfigValid
} from '../src/model/email-signal-cutover.mjs';
import {
  buildHyExp0028Candidates
} from '../src/model/hy-exp-0028-email-signal.mjs';
import {
  HY_EXP_0028_PUBLIC_MARKET_ENDPOINTS,
  fetchHyExp0028LiveEntryBar
} from '../src/model/hy-exp-0028-market-data.mjs';
import { HY_EXP_0028_FROZEN_Q75, HY_EXP_0028_SYMBOLS } from '../src/validation/hy-val-0028-001.mjs';

const HOUR = 60 * 60 * 1_000;
const FOUR_HOURS = 4 * HOUR;
const SIGNAL_INDEX = 720;
const NOW = Date.parse('2026-08-24T12:00:00.000Z');
const SIGNAL_TIME = NOW - 11 * HOUR;
const FIXTURE_START = SIGNAL_TIME - (SIGNAL_INDEX + 1) * HOUR;

function releasedConfig() {
  return {
    ...EMAIL_SIGNAL_CUTOVER_CONFIG,
    status: 'CUTOVER_RELEASED',
    releaseState: 'EMAIL_SIGNAL_RELEASED'
  };
}

function readyConfig() {
  return {
    ...EMAIL_SIGNAL_CUTOVER_CONFIG,
    status: 'DRAFT_CUTOVER_PREPARED',
    releaseState: 'EMAIL_SIGNAL_RELEASE_READY'
  };
}

function enabledDelivery() {
  return { enabled: true, configured: true };
}

async function assertReadyConfigMutationFails(mutate) {
  let runnerLoadCalls = 0;
  const config = structuredClone(readyConfig());
  mutate(config);
  const invalidHandler = createHyExp0028Handler({
    authorize: async () => true,
    loadConfig: () => config,
    loadRunner: async () => {
      runnerLoadCalls += 1;
      throw new Error('heavy runner must not load for invalid READY config');
    }
  });
  const res = mockResponse();
  await invalidHandler({ method: 'GET', headers: {} }, res);
  assert.equal(res.statusCode, 503);
  assert.deepEqual(JSON.parse(res.body), {
    error: 'EMAIL_CUTOVER_CONFIG_INVALID',
    stage: 'RELEASE_GATE_VALIDATE',
    paperOnly: true,
    signalOnly: true
  });
  assert.equal(runnerLoadCalls, 0);
}

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() { return JSON.stringify(body); }
  };
}

function signalCloseForDistance(distance) {
  return (1_600 + 105 * distance) / (20 - distance);
}

function makeProductionDataset(distance = 15) {
  const signalClose = signalCloseForDistance(distance);
  const bars1h = Array.from({ length: SIGNAL_INDEX + 1 }, (_, index) => {
    const openTime = FIXTURE_START + index * HOUR;
    if (index === SIGNAL_INDEX) {
      return { openTime, closeBoundary: openTime + HOUR, open: signalClose, high: signalClose, low: signalClose, close: signalClose };
    }
    return { openTime, closeBoundary: openTime + HOUR, open: 85, high: 90, low: 80, close: 85 };
  });
  const bars4h = Array.from({ length: 180 }, (_, index) => {
    const close = index < 120 ? 90 : 110;
    const openTime = FIXTURE_START + index * FOUR_HOURS;
    return { openTime, closeBoundary: openTime + FOUR_HOURS, open: close, high: close + 1, low: close - 1, close, quoteVolume: 1_000 };
  });
  return {
    bars1hBySymbol: Object.fromEntries(HY_EXP_0028_SYMBOLS.map(symbol => [
      symbol, bars1h.map(row => ({ ...row, symbol }))
    ])),
    bars4hBySymbol: Object.fromEntries(HY_EXP_0028_SYMBOLS.map(symbol => [
      symbol, bars4h.map(row => ({ ...row, symbol }))
    ]))
  };
}

function makeEntryBar(symbol, targetOpen, changes = {}) {
  return {
    symbol,
    source: 'CONTRACT_PRICE',
    openTime: targetOpen,
    open: 100,
    receivedAt: targetOpen + 30_000,
    ...changes
  };
}

function runnerFixture({ distance = 15, entryChanges = {} } = {}) {
  const causal = makeProductionDataset(distance);
  const runNow = SIGNAL_TIME + 5 * 60 * 1_000 + 30_000;
  const fetchCausal = async () => causal;
  const fetchEntry = async (symbol, targetOpen) => makeEntryBar(symbol, targetOpen, entryChanges);
  return { causal, runNow, fetchCausal, fetchEntry };
}

function mockResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[name] = value; },
    end(value) { this.body = value; }
  };
}

test('cutover release states are canonical pairs and current config is RELEASED', () => {
  assert.equal(isEmailSignalCutoverConfigValid(), true);
  assert.equal(isEmailSignalCutoverConfigValid({
    ...readyConfig(),
    releaseState: 'EMAIL_SIGNAL_RELEASED'
  }), false);
  assert.equal(isEmailSignalCutoverConfigValid({
    ...EMAIL_SIGNAL_CUTOVER_CONFIG,
    status: 'DRAFT_CUTOVER_PREPARED'
  }), false);
  assert.equal(isEmailSignalCutoverConfigValid({
    ...EMAIL_SIGNAL_CUTOVER_CONFIG,
    releaseState: 'EMAIL_SIGNAL_RELEASE_READY'
  }), false);
  assert.equal(isEmailSignalCutoverConfigValid(releasedConfig()), true);
  assert.equal(isEmailSignalCutoverConfigValid(readyConfig()), true);
  assert.equal(EMAIL_SIGNAL_CUTOVER_CONFIG.releaseState, 'EMAIL_SIGNAL_RELEASED');
  assert.equal(EMAIL_SIGNAL_CUTOVER_CONFIG.status, 'CUTOVER_RELEASED');
});

test('Vercel entrypoint is a standard dynamically importable ESM handler', async () => {
  const entry = await import('../api/hy-exp-0028-scan.js?entry-contract');
  assert.equal(typeof entry.default, 'function');
  assert.equal(fs.existsSync('api/hy-exp-0028-scan.mjs'), false);
});

test('current READY runner is a release-gated no-op before market data and email work', async () => {
  let marketCalls = 0;
  let ingestCalls = 0;
  let dispatchCalls = 0;
  const result = await runHyExp0028Scan({
    config: readyConfig(),
    causalInputFetcher: async () => { marketCalls += 1; return makeProductionDataset(); },
    ingestImpl: async () => { ingestCalls += 1; },
    dispatchImpl: async () => { dispatchCalls += 1; }
  });
  assert.deepEqual(result, {
    ok: true,
    noOp: true,
    reason: 'EMAIL_STRATEGY_NOT_RELEASED',
    marketDataFetched: false,
    candidates: 0,
    advisories: 0,
    outbox: 0,
    smtpDispatched: 0,
    paperOnly: true,
    signalOnly: true
  });
  assert.equal(marketCalls, 0);
  assert.equal(ingestCalls, 0);
  assert.equal(dispatchCalls, 0);
});

test('synthetic RELEASED runner uses frozen candidate, advisory, outbox, and dispatch path', async () => {
  const fixture = runnerFixture();
  const seen = new Set();
  const ingested = [];
  let dispatchCalls = 0;
  const ingest = async ({ advisory, email }) => {
    const key = `${advisory.symbol}:${advisory.metadata.decisionTime}`;
    const duplicate = seen.has(key);
    seen.add(key);
    ingested.push({ key, duplicate, requested: email?.requested });
    return { duplicate, advisoryId: advisory.advisory_id, email: { queued: !duplicate, duplicate } };
  };
  const result = await runHyExp0028Scan({
    config: releasedConfig(),
    clock: () => fixture.runNow,
    causalInputFetcher: fixture.fetchCausal,
    entryBarFetcher: fixture.fetchEntry,
    gmailStatusImpl: enabledDelivery,
    ingestImpl: ingest,
    dispatchImpl: async () => { dispatchCalls += 1; return [{ status: 'SENT' }]; }
  });
  assert.equal(result.ok, true);
  assert.equal(result.reason, 'ADVISORIES_PROCESSED');
  assert.equal(result.candidates, 8);
  assert.equal(result.advisories, 8);
  assert.equal(result.outbox, 8);
  assert.equal(result.smtpDispatched, 1);
  assert.equal(dispatchCalls, 1);
  assert.equal(ingested.length, 8);
  assert.deepEqual(ingested.map(row => row.requested), Array(8).fill(true));
  assert.equal(new Set(ingested.map(row => row.key)).size, 8);
});

test('RELEASED runner suppresses email delivery when Gmail is disabled', async () => {
  const fixture = runnerFixture();
  const seenEmailRequests = [];
  let dispatchCalls = 0;
  const result = await runHyExp0028Scan({
    config: releasedConfig(),
    clock: () => fixture.runNow,
    causalInputFetcher: fixture.fetchCausal,
    entryBarFetcher: fixture.fetchEntry,
    gmailStatusImpl: () => ({ enabled: false, configured: true }),
    ingestImpl: async ({ email }) => {
      seenEmailRequests.push(email.requested);
      return { email: { queued: false } };
    },
    dispatchImpl: async () => { dispatchCalls += 1; return [{ status: 'SENT' }]; }
  });
  assert.equal(result.ok, true);
  assert.equal(result.marketDataFetched, true);
  assert.equal(result.advisories, 8);
  assert.equal(result.outbox, 0);
  assert.equal(result.smtpDispatched, 0);
  assert.equal(result.emailDeliveryEnabled, false);
  assert.equal(result.emailDeliverySuppressed, true);
  assert.equal(dispatchCalls, 0);
  assert.deepEqual(seenEmailRequests, Array(8).fill(false));
});

test('RELEASED runner with disabled Gmail and no candidate has no delivery side effects', async () => {
  const fixture = runnerFixture({ distance: 0 });
  let ingestCalls = 0;
  let dispatchCalls = 0;
  const result = await runHyExp0028Scan({
    config: releasedConfig(),
    clock: () => fixture.runNow,
    causalInputFetcher: fixture.fetchCausal,
    gmailStatusImpl: () => ({ enabled: false, configured: true }),
    ingestImpl: async () => { ingestCalls += 1; },
    dispatchImpl: async () => { dispatchCalls += 1; }
  });
  assert.equal(result.reason, 'NO_CANDIDATE');
  assert.equal(result.emailDeliveryEnabled, false);
  assert.equal(result.emailDeliverySuppressed, true);
  assert.equal(ingestCalls, 0);
  assert.equal(dispatchCalls, 0);
});

test('same symbol and decision invoked twice creates one actionable advisory and outbox row', async () => {
  const fixture = runnerFixture();
  const seen = new Set();
  let actionable = 0;
  const ingest = async ({ advisory }) => {
    const key = `${advisory.symbol}:${advisory.metadata.decisionTime}`;
    if (seen.has(key)) return { duplicate: true, email: { queued: false, duplicate: true } };
    seen.add(key);
    actionable += 1;
    return { duplicate: false, email: { queued: true, duplicate: false } };
  };
  const options = {
    config: releasedConfig(),
    clock: () => fixture.runNow,
    causalInputFetcher: fixture.fetchCausal,
    entryBarFetcher: fixture.fetchEntry,
    gmailStatusImpl: enabledDelivery,
    ingestImpl: ingest,
    dispatchImpl: async () => []
  };
  const first = await runHyExp0028Scan(options);
  const second = await runHyExp0028Scan(options);
  assert.equal(first.outbox, 8);
  assert.equal(second.outbox, 0);
  assert.equal(actionable, 8);
  assert.equal(seen.size, 8);
});

test('no Rule A candidate or causal gap produces no email', async () => {
  const sideways = runnerFixture({ distance: 0 });
  let entryCalls = 0;
  const noCandidate = await runHyExp0028Scan({
    config: releasedConfig(),
    clock: () => sideways.runNow,
    causalInputFetcher: sideways.fetchCausal,
    entryBarFetcher: async () => { entryCalls += 1; return null; },
    ingestImpl: async () => { throw new Error('must not ingest'); },
    dispatchImpl: async () => { throw new Error('must not dispatch'); }
  });
  assert.equal(noCandidate.reason, 'NO_CANDIDATE');
  assert.equal(entryCalls, 0);

  const gapped = makeProductionDataset();
  gapped.bars1hBySymbol.BTCUSDT.splice(100, 1);
  const gap = await runHyExp0028Scan({
    config: releasedConfig(),
    clock: () => sideways.runNow,
    causalInputFetcher: async () => gapped,
    entryBarFetcher: async () => { throw new Error('must not fetch entry'); },
    ingestImpl: async () => { throw new Error('must not ingest'); }
  });
  assert.equal(gap.reason, 'NO_CANDIDATE');
  assert.match(gap.rejections[0].rejection, /CAUSAL_1H_GAP/);
});

test('stale or later entry observations never become email advisories', async () => {
  for (const entryChanges of [
    { receivedAt: SIGNAL_TIME + 5 * 60 * 1_000 + 90_001 },
    { openTime: SIGNAL_TIME + 15 * 60 * 1_000 },
    { source: 'MARK_PRICE' }
  ]) {
    const fixture = runnerFixture({ entryChanges });
    let ingestCalls = 0;
    const result = await runHyExp0028Scan({
      config: releasedConfig(),
      clock: () => fixture.runNow + 90_001,
      causalInputFetcher: fixture.fetchCausal,
      entryBarFetcher: fixture.fetchEntry,
      ingestImpl: async () => { ingestCalls += 1; },
      dispatchImpl: async () => []
    });
    assert.equal(result.advisories, 0);
    assert.equal(result.outbox, 0);
    assert.equal(ingestCalls, 0);
  }
});

test('target live entry admission is independent of future 5m high/low/close', async () => {
  const fixture = runnerFixture({ entryChanges: {
    high: Number.MAX_VALUE,
    low: 0.01,
    close: Number.MAX_VALUE,
    finalClosed: false
  } });
  let ingestCalls = 0;
  const result = await runHyExp0028Scan({
    config: releasedConfig(),
    clock: () => fixture.runNow,
    causalInputFetcher: fixture.fetchCausal,
    entryBarFetcher: fixture.fetchEntry,
    ingestImpl: async () => { ingestCalls += 1; return { email: { queued: true } }; },
    dispatchImpl: async () => []
  });
  assert.equal(result.advisories, 8);
  assert.equal(ingestCalls, 8);
});

test('all candidates for one decision boundary start entry capture concurrently with one absolute deadline', async () => {
  const fixture = runnerFixture();
  const started = [];
  const deadlines = [];
  let active = 0;
  let peakActive = 0;
  const result = await runHyExp0028Scan({
    config: releasedConfig(),
    clock: () => fixture.runNow,
    causalInputFetcher: fixture.fetchCausal,
    entryBarFetcher: async (symbol, targetOpen, options) => {
      started.push(symbol);
      deadlines.push(options.deadlineAt);
      active += 1;
      peakActive = Math.max(peakActive, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active -= 1;
      return makeEntryBar(symbol, targetOpen);
    },
    ingestImpl: async () => ({ email: { queued: false } }),
    dispatchImpl: async () => []
  });
  assert.equal(result.advisories, 8);
  assert.deepEqual(new Set(started), new Set(HY_EXP_0028_SYMBOLS));
  assert.equal(new Set(deadlines).size, 1);
  assert.equal(deadlines[0], SIGNAL_TIME + 5 * 60 * 1_000 + 90_000);
  assert.equal(peakActive, 8);
});

test('slow BTC can exhaust its window while fast ETH still produces an advisory', async () => {
  const fixture = runnerFixture();
  let btcDone = false;
  let ethCompletedBeforeBtc = false;
  const result = await runHyExp0028Scan({
    config: releasedConfig(),
    clock: () => fixture.runNow,
    causalInputFetcher: fixture.fetchCausal,
    entryBarFetcher: async (symbol, targetOpen) => {
      if (symbol === 'BTCUSDT') {
        await new Promise(resolve => setTimeout(resolve, 30));
        btcDone = true;
        return null;
      }
      if (symbol === 'ETHUSDT') {
        await new Promise(resolve => setTimeout(resolve, 1));
        if (!btcDone) ethCompletedBeforeBtc = true;
      }
      return makeEntryBar(symbol, targetOpen);
    },
    gmailStatusImpl: enabledDelivery,
    ingestImpl: async () => ({ email: { queued: true } }),
    dispatchImpl: async () => []
  });
  assert.equal(result.advisories, 7);
  assert.equal(result.outbox, 7);
  assert.equal(result.entryRejections.find(row => row.symbol === 'BTCUSDT')?.rejection, 'ENTRY_BAR_NOT_AVAILABLE');
  assert.equal(ethCompletedBeforeBtc, true);
});

test('one candidate capture rejection does not reject other valid candidates', async () => {
  const fixture = runnerFixture();
  const result = await runHyExp0028Scan({
    config: releasedConfig(),
    clock: () => fixture.runNow,
    causalInputFetcher: fixture.fetchCausal,
    entryBarFetcher: async (symbol, targetOpen) => {
      if (symbol === 'BTCUSDT') throw new Error('simulated_capture_failure');
      return makeEntryBar(symbol, targetOpen);
    },
    gmailStatusImpl: enabledDelivery,
    ingestImpl: async () => ({ email: { queued: true } }),
    dispatchImpl: async () => []
  });
  assert.equal(result.advisories, 7);
  assert.equal(result.outbox, 7);
  assert.equal(result.entryRejections.find(row => row.symbol === 'BTCUSDT')?.rejection, 'ENTRY_BAR_CAPTURE_FAILED');
});

test('entry capture started after the absolute deadline performs zero entry fetches', async () => {
  const fixture = runnerFixture();
  let entryCalls = 0;
  const result = await runHyExp0028Scan({
    config: releasedConfig(),
    clock: () => fixture.runNow + 90_001,
    causalInputFetcher: fixture.fetchCausal,
    entryBarFetcher: async () => { entryCalls += 1; return makeEntryBar('BTCUSDT', 0); },
    ingestImpl: async () => { throw new Error('must not ingest'); },
    dispatchImpl: async () => { throw new Error('must not dispatch'); }
  });
  assert.equal(entryCalls, 0);
  assert.equal(result.reason, 'ENTRY_CAPTURE_WINDOW_EXPIRED');
  assert.equal(result.advisories, 0);
  assert.equal(result.outbox, 0);
  assert.equal(result.entryRejections.length, 8);
  assert.ok(result.entryRejections.every(row => row.rejection === 'ENTRY_CAPTURE_WINDOW_EXPIRED'));
});

test('Vercel entrypoint rejects missing internal credentials before scanning', async () => {
  const res = mockResponse();
  await handler({ method: 'GET', headers: {} }, res);
  assert.equal(res.statusCode, 401);
  assert.match(res.body, /unauthorized/);
});

test('Vercel entrypoint rejects non-GET requests before authorization', async () => {
  const res = mockResponse();
  await handler({ method: 'POST', headers: {} }, res);
  assert.equal(res.statusCode, 405);
  assert.match(res.body, /method_not_allowed/);
});

test('authenticated READY entry returns no-op before attempting the heavy runner import', async () => {
  let runnerLoadCalls = 0;
  const readyHandler = createHyExp0028Handler({
    authorize: async () => true,
    loadConfig: () => readyConfig(),
    loadRunner: async () => {
      runnerLoadCalls += 1;
      throw new Error('heavy runner must not load in READY mode');
    }
  });
  const res = mockResponse();
  await readyHandler({ method: 'GET', headers: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(res.body), {
    ok: true,
    noOp: true,
    reason: 'EMAIL_STRATEGY_NOT_RELEASED',
    marketDataFetched: false,
    candidates: 0,
    advisories: 0,
    outbox: 0,
    smtpDispatched: 0,
    paperOnly: true,
    signalOnly: true
  });
  assert.equal(runnerLoadCalls, 0);
});

test('invalid lightweight release config fails closed before any external runner path', async () => {
  let runnerLoadCalls = 0;
  const invalidHandler = createHyExp0028Handler({
    authorize: async () => true,
    loadConfig: () => ({ ...EMAIL_SIGNAL_CUTOVER_CONFIG, immutable: false }),
    loadRunner: async () => {
      runnerLoadCalls += 1;
      throw new Error('external path must not load');
    }
  });
  const res = mockResponse();
  await invalidHandler({ method: 'GET', headers: {} }, res);
  assert.equal(res.statusCode, 503);
  assert.deepEqual(JSON.parse(res.body), {
    error: 'EMAIL_CUTOVER_CONFIG_INVALID',
    stage: 'RELEASE_GATE_VALIDATE',
    paperOnly: true,
    signalOnly: true
  });
  assert.equal(runnerLoadCalls, 0);
});

test('READY rejects altered frozen sourceCommit before runner import', async () => {
  await assertReadyConfigMutationFails(config => {
    config.evaluationSource.sourceCommit = '0000000000000000000000000000000000000000';
  });
});

test('READY rejects altered frozen artifactSha256 before runner import', async () => {
  await assertReadyConfigMutationFails(config => {
    config.evaluationSource.artifactSha256 = '0'.repeat(64);
  });
});

test('READY rejects altered frozenQ75 before runner import', async () => {
  await assertReadyConfigMutationFails(config => {
    config.candidateEngine.frozenQ75 = 10;
  });
});

test('RELEASED entry fixture uses injected runner only and preserves safe response behavior', async () => {
  let runCalls = 0;
  const releasedHandler = createHyExp0028Handler({
    authorize: async () => true,
    loadConfig: () => releasedConfig(),
    loadRunner: async () => ({
      runHyExp0028Scan: async () => {
        runCalls += 1;
        return { ok: true, noOp: false, reason: 'FIXTURE_ONLY', paperOnly: true, signalOnly: true };
      }
    })
  });
  const res = mockResponse();
  await releasedHandler({ method: 'GET', headers: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(res.body), {
    ok: true,
    noOp: false,
    reason: 'FIXTURE_ONLY',
    paperOnly: true,
    signalOnly: true
  });
  assert.equal(runCalls, 1);
});

test('runner import failures expose only the safe stage and safety envelope', async () => {
  const importFailureHandler = createHyExp0028Handler({
    authorize: async () => true,
    loadConfig: () => releasedConfig(),
    loadRunner: async () => {
      const error = new Error('private implementation detail');
      error.code = 'SAFE_RUNNER_IMPORT_FAILURE';
      throw error;
    }
  });
  const res = mockResponse();
  await importFailureHandler({ method: 'GET', headers: {} }, res);
  assert.equal(res.statusCode, 503);
  const body = JSON.parse(res.body);
  assert.deepEqual(body, {
    error: 'hy_exp_0028_scan_failed',
    stage: 'RUNNER_IMPORT',
    paperOnly: true,
    signalOnly: true
  });
  assert.equal(Object.hasOwn(body, 'message'), false);
  assert.equal(Object.hasOwn(body, 'stack'), false);
});

test('bounded entry fetch uses only exact public contract-price 5m REST target and never rescues later bars', async () => {
  const target = Date.parse('2026-08-24T12:05:00.000Z');
  const urls = [];
  const entry = await fetchHyExp0028LiveEntryBar('BTCUSDT', target, {
    clock: () => target + 30_000,
    fetchImpl: async url => {
      urls.push(String(url));
      return response(200, [[target, '100', '101', '99', '100', '1', target + 5 * 60_000 - 1, '1000', 1]]);
    },
    sleepImpl: async () => {}
  });
  assert.equal(entry.openTime, target);
  assert.equal(entry.source, 'CONTRACT_PRICE');
  assert.equal(urls.length, 1);
  assert.match(urls[0], /fapi\.binance\.com\/fapi\/v1\/klines/);
  assert.match(urls[0], /interval=5m/);
  assert.match(urls[0], /startTime=1787573100000/);
  assert.match(urls[0], /limit=1/);
  assert.deepEqual(HY_EXP_0028_PUBLIC_MARKET_ENDPOINTS, ['https://fapi.binance.com/fapi/v1/klines']);
  assert.doesNotMatch(JSON.stringify(HY_EXP_0028_PUBLIC_MARKET_ENDPOINTS), /account|order|position|private|fapi\/v2/);
});

test('entry retry cannot extend the absolute target plus 90-second deadline', async () => {
  const target = Date.parse('2026-08-24T12:05:00.000Z');
  let fetchCalls = 0;
  let sleepCalls = 0;
  const times = [target + 89_000, target + 91_000, target + 91_000];
  const entry = await fetchHyExp0028LiveEntryBar('BTCUSDT', target, {
    clock: () => times.shift() ?? target + 91_000,
    fetchImpl: async () => {
      fetchCalls += 1;
      return response(200, []);
    },
    sleepImpl: async () => { sleepCalls += 1; }
  });
  assert.equal(entry, null);
  assert.equal(fetchCalls, 1);
  assert.equal(sleepCalls, 0);
});

test('prepared scheduler is separate, inactive, and has no HY-EXP-0028 migration applied', () => {
  const scheduler = JSON.parse(fs.readFileSync('config/hy-exp-0028-scheduler.json', 'utf8'));
  assert.equal(scheduler.schedule, '5 * * * *');
  assert.equal(scheduler.activated, false);
  assert.equal(scheduler.applied, false);
  assert.equal(scheduler.supabaseMigrationApplied, false);
  assert.equal(scheduler.separateFrom, 'HY-DATA-0001 job #35');
  assert.equal(scheduler.endpoint, '/api/hy-exp-0028-scan');
  assert.equal(fs.readdirSync('supabase/migrations').some(name => name.includes('hy_exp_0028')), false);
  const dataWorkflow = fs.readFileSync('.github/workflows/hy-data-0001-collector.yml', 'utf8');
  assert.match(dataWorkflow, /hy-data-0001/);
  assert.doesNotMatch(dataWorkflow, /hy-exp-0028-scan/);
});

test('HY-EXP-0028 bundle configuration is explicit and keeps the scheduler inactive', async () => {
  const vercelIgnore = fs.readFileSync('.vercelignore', 'utf8').split(/\r?\n/);
  assert.equal(vercelIgnore.includes('config'), false);
  assert.equal(vercelIgnore.includes('config/**'), true);
  assert.equal(vercelIgnore.includes('!config/email-signal-cutover.json'), true);

  const vercel = JSON.parse(fs.readFileSync('vercel.json', 'utf8'));
  assert.deepEqual(vercel.functions['api/hy-exp-0028-scan.js'], {
    regions: ['sin1'],
    maxDuration: 120
  });
  assert.deepEqual(vercel.functions['api/h12-scan.mjs'], {
    regions: ['sin1'],
    maxDuration: 60
  });

  const workflow = fs.readFileSync('.github/workflows/hy-exp-0028-scan.yml', 'utf8');
  assert.match(workflow, /workflow_dispatch:/);
  assert.doesNotMatch(workflow, /^\s*schedule:/m);
  const loadedConfig = await import('../src/model/email-signal-cutover-config.mjs?bundle-regression');
  assert.equal(loadedConfig.isLightweightEmailSignalCutoverConfigValid(), true);
});

test('runner is paper-only and never exposes order, account, or automatic trading controls', () => {
  assert.equal(EMAIL_SIGNAL_CUTOVER_CONFIG.safety.signal_only, true);
  assert.equal(EMAIL_SIGNAL_CUTOVER_CONFIG.safety.authorization_mode, 'PAPER_ONLY');
  assert.equal(EMAIL_SIGNAL_CUTOVER_CONFIG.safety.live_orders_enabled, false);
  assert.equal(EMAIL_SIGNAL_CUTOVER_CONFIG.safety.account_api, false);
  assert.equal(EMAIL_SIGNAL_CUTOVER_CONFIG.safety.order_api, false);
  assert.equal(EMAIL_SIGNAL_CUTOVER_CONFIG.safety.automatic_trading, false);
  assert.equal(HY_EXP_0028_FROZEN_Q75 > 0, true);
});
