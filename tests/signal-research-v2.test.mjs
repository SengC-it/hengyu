import assert from 'node:assert/strict';
import test from 'node:test';
import { costAdjustedBps, labelSignalV2, replayManualDelays } from '../src/research/signal-execution-v2.mjs';
import { assessSamplingQuality } from '../src/research/signal-sampling.mjs';
import { collectSignalSample } from '../src/research/signal-sampling.mjs';
import { generateManualCandidates, summarizeSignalOutcomes } from '../src/research/manual-signal-hypotheses.mjs';
import { resolveLockedSource } from '../src/research/locked-signal-data.mjs';
import { fetchHistoricalFundingMarks, matchFundingMarks } from '../src/research/funding-marks.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

const H = 3_600_000, M = 300_000, D = 100 * H;
const bar = (openTime, extra = {}) => ({ openTime, closeTime: openTime + M - 1, open: 100, high: 101, low: 99, close: 100, ...extra });
const hourly = Array.from({ length: 66 }, (_, i) => ({ ...bar(D - 60 * H + i * H), closeTime: D - 60 * H + (i + 1) * H - 1 }));
const signal = { symbol: 'BTCUSDT', side: 'BUY', decisionTime: D, entryTime: D + M, stopPrice: 95, holdHours: 6, intervalHours: 1 };
const five = Array.from({ length: 72 }, (_, i) => bar(D + i * M));
const funding = { from: D, to: D + 6 * H, complete: true, rows: [] };
const quote = (at, extra = {}) => ({ symbol: 'BTCUSDT', eventAt: at, receivedAt: at, bid: 99.9, ask: 100.1, clockTrusted: true, ...extra });

test('round-trip costs are deducted once, including flat and short outcomes', () => {
  assert.equal(costAdjustedBps({ entryPrice: 100, exitPrice: 100, side: 'BUY', costBps: 18 }), -18);
  assert.equal(costAdjustedBps({ entryPrice: 100, exitPrice: 99, side: 'SELL', costBps: 27 }), 73);
  assert.throws(() => costAdjustedBps({ entryPrice: 0, exitPrice: 99, side: 'BUY', costBps: 18 }));
});
test('v2 excludes pre-entry extremes and stops at the actual gap open', () => {
  const rows = five.map(row => ({ ...row }));
  rows[0].low = 90;
  rows[2] = bar(rows[2].openTime, { open: 93, high: 94, low: 92, close: 93 });
  const result = labelSignalV2({ signal, bars5m: rows, exitBars: hourly, funding });
  assert.equal(result.exitPrice, 93);
  assert.equal(result.exitTime, D + 2 * M);
  assert.equal(result.triggerPrecision, 'BAR_OPEN');
  assert.ok(Math.abs(result.net18Bps + 718) < 1e-9);
});
test('v2 leaves funding/net unknown when a stop interval includes settlement', () => {
  const rows = five.map(row => ({ ...row })); rows[2].low = 94;
  const result = labelSignalV2({ signal, bars5m: rows, exitBars: hourly, funding: { ...funding, rows: [{ symbol: 'BTCUSDT', fundingTime: D + 2 * M + 1, fundingRate: .001, markPrice: 100 }] } });
  assert.equal(result.status, 'RESOLVED');
  assert.equal(result.net18Bps, null);
  assert.equal(result.netReason, 'FUNDING_ORDER_UNCERTAIN');
  assert.equal(result.exitTime, null);
  assert.deepEqual(result.exitInterval, { start: D + 2 * M, end: D + 3 * M });
});
test('funding uses settlement mark and complete coverage, never entry-price substitution', () => {
  const f = { ...funding, rows: [{ symbol: 'BTCUSDT', fundingTime: D + H, fundingRate: .001, markPrice: 200 }] };
  const result = labelSignalV2({ signal, bars5m: five, exitBars: hourly, funding: f });
  assert.equal(result.fundingBps, -20);
  assert.equal(result.net18Bps, -38);
  assert.equal(labelSignalV2({ signal, bars5m: five, exitBars: hourly, funding: { ...f, complete: false } }).net18Bps, null);
  assert.equal(labelSignalV2({ signal, bars5m: five, exitBars: hourly, funding: { ...f, rows: [{ ...f.rows[0], markPrice: null }] } }).net18Bps, null);
});
test('missing post-entry bars, duplicate bars and a stop on the wrong side cannot label a result', () => {
  assert.equal(labelSignalV2({ signal, bars5m: five.filter((_, i) => i !== 3), exitBars: hourly, funding }).status, 'NOT_EVALUABLE');
  assert.equal(labelSignalV2({ signal, bars5m: [...five, five[3]], exitBars: hourly, funding }).status, 'NOT_EVALUABLE');
  assert.equal(labelSignalV2({ signal: { ...signal, stopPrice: 101 }, bars5m: five, exitBars: hourly, funding }).status, 'NOT_EVALUABLE');
});
test('manual delay uses observable ask/bid, counts no invented sub-bar prices', () => {
  const quotes = [quote(D + 15000), quote(D + H, { bid: 101, ask: 101.2 })];
  const results = replayManualDelays({ signal: { ...signal, modelExitTime: D + H }, quotes, funding });
  assert.equal(results.length, 5);
  assert.equal(results[0].status, 'RESOLVED');
  assert.equal(results[0].entryPrice, 100.1);
  assert.equal(results[0].exitPrice, 101);
  assert.equal(results[1].reason, 'ENTRY_QUOTE_MISSING');
  assert.ok(Math.abs(results[0].net18Bps - ((101 / 100.1 - 1) * 10000 - 18)) < 1e-9);
});
test('manual replay refuses untrusted clocks, stale quotes, wrong symbols, and late execution', () => {
  for (const extra of [{ clockTrusted: false }, { eventAt: D }, { symbol: 'ETHUSDT' }, { receivedAt: D + 20000 }]) {
    const result = replayManualDelays({ signal: { ...signal, modelExitTime: D + H }, quotes: [quote(D + 15000, extra)] });
    assert.notEqual(result[0].status, 'RESOLVED');
  }
  const result = replayManualDelays({ signal: { ...signal, modelExitTime: D + H }, quotes: [quote(D + 300001)] });
  assert.equal(result.at(-1).reason, 'SIGNAL_EXPIRED');
});
test('sampling health ages dynamically and missing symbols/gaps cannot qualify', () => {
  const samples = [0, 1000, 2000].map(offset => ({ sampledAt: D + offset, clock: { trusted: true }, quotes: [quote(D + offset)] }));
  const options = { symbols: ['BTCUSDT'], start: D, end: D + 3000, now: D + 3000, intervalMs: 1000, minDurationMs: 3000 };
  assert.equal(assessSamplingQuality(samples, options).status, 'READY');
  assert.equal(assessSamplingQuality(samples, { ...options, now: D + 100000 }).status, 'NOT_READY');
  assert.equal(assessSamplingQuality(samples, { ...options, symbols: ['BTCUSDT', 'ETHUSDT'] }).status, 'NOT_READY');
  assert.equal(assessSamplingQuality(samples.filter((_, i) => i !== 1), options).status, 'NOT_READY');
});

test('both fixed hypotheses are causal and suppress overlapping model events', () => {
  const protocol = JSON.parse(fs.readFileSync(new URL('../registry/experiments/HY-EXP-0041/preregistration.json', import.meta.url)));
  for (const hypothesis of protocol.hypotheses) {
    const width = hypothesis.interval_hours * H;
    const length = hypothesis.id === 'H4_TREND' ? 62 : 123;
    const bars = Array.from({ length }, (_, i) => ({ openTime: i * width, closeTime: (i + 1) * width - 1, open: 100, high: 101, low: 99, close: 100 }));
    const last = length - 1;
    bars[last] = { ...bars[last], open: 102, high: 104, low: 100, close: 103 };
    if (hypothesis.id === 'H1_RETEST') bars[last - 1] = { ...bars[last - 1], high: 104, close: 103 };
    const original = generateManualCandidates({ symbol: 'BTCUSDT', bars, hypothesis });
    assert.equal(original.candidates.length, 1);
    assert.equal(original.candidates[0].side, 'BUY');
    const later = Array.from({ length: 4 }, (_, i) => ({ openTime: (length + i) * width, closeTime: (length + i + 1) * width - 1, open: 103, high: 106 + i, low: 102, close: 105 + i }));
    const extended = generateManualCandidates({ symbol: 'BTCUSDT', bars: [...bars, ...later], hypothesis });
    assert.deepEqual(extended.candidates.filter(c => c.decisionTime <= length * width), original.candidates);
    assert.equal(extended.candidates.length, 1);
    assert.throws(() => generateManualCandidates({ symbol: 'BTCUSDT', bars: bars.filter((_, i) => i !== 2), hypothesis }));
  }
});

test('same-hash relocation restores the locked source without accepting substitutions', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hengyu-source-'));
  try {
    fs.mkdirSync(path.join(root, 'data'));
    fs.writeFileSync(path.join(root, 'data', 'fixture.bin'), 'original');
    const item = { path: '../data/fixture.bin', sha256: createHash('sha256').update('original').digest('hex') };
    const result = resolveLockedSource(root, item);
    assert.equal(result.status, 'VERIFIED');
    assert.equal(result.resolvedPath, 'data/fixture.bin');
    fs.writeFileSync(path.join(root, 'data', 'fixture.bin'), 'replacement');
    assert.equal(resolveLockedSource(root, item).status, 'HASH_MISMATCH');
    assert.throws(() => resolveLockedSource(root, { ...item, path: '../../outside.bin' }));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('collector checks actual public clock and quotes, refuses clock jumps and HTTP failures', async () => {
  let t = D, mono = 0;
  const response = value => ({ ok: true, text: async () => JSON.stringify(value) });
  const fetchImpl = async url => {
    t += 10; mono += 10;
    return String(url).endsWith('/time') ? response({ serverTime: t - 5 })
      : response({ symbol: 'BTCUSDT', bidPrice: '99', askPrice: '100', time: t - 1 });
  };
  const sample = await collectSignalSample({ symbols: ['BTCUSDT'], fetchImpl, clock: () => t, monotonic: () => mono });
  assert.equal(sample.clock.trusted, true);
  assert.equal(sample.quotes[0].clockTrusted, true);
  let calls = 0;
  const bad = await collectSignalSample({ symbols: ['BTCUSDT'], clock: () => D, monotonic: () => 0,
    fetchImpl: async () => { calls++; return response({ serverTime: D + H }); } });
  assert.equal(bad.clock.trusted, false);
  assert.equal(bad.quotes.length, 0);
  assert.equal(calls, 3);
  await assert.rejects(collectSignalSample({ symbols: ['BTCUSDT'], fetchImpl: async () => ({ ok: false, status: 418 }) }), /HTTP_418/);
});

test('a sell stop and missing funding retain the correct sign and unknown net return', () => {
  const rows = five.map(row => ({ ...row })); rows[2].high = 106;
  const result = labelSignalV2({ signal: { ...signal, side: 'SELL', stopPrice: 105 }, bars5m: rows, exitBars: hourly });
  assert.equal(result.grossBps, -500);
  assert.equal(result.net27Bps, null);
  assert.equal(result.priceOnlyNet27Bps, -527);
  assert.equal(result.exitTime, null);
});

test('summary counts dependent overlaps and never treats missing nets as zero', () => {
  const rows = [0, 5, 20].map(start => ({ status: 'RESOLVED', entryTime: start, exitInterval: { start: start + 10, end: start + 10 }, net27Bps: start === 20 ? null : 10 }));
  const summary = summarizeSignalOutcomes(rows);
  assert.equal(summary.coverage, 2 / 3);
  assert.equal(summary.transitiveOverlapGroups, 1);
  assert.equal(summary.meanBps, 10);
});

test('funding pagination keeps exact settlement times and refuses rate/source substitutions', async () => {
  const page = Array.from({ length: 1000 }, (_, i) => ({ symbol: 'BTCUSDT', fundingTime: D + i, fundingRate: '0.0001', markPrice: '200' }));
  const cursors = [];
  const rows = await fetchHistoricalFundingMarks('BTCUSDT', D, D + H, { fetchPage: async (_s, cursor) => {
    cursors.push(cursor); return cursors.length === 1 ? page : [{ ...page[0], fundingTime: D + 1000 }];
  } });
  assert.deepEqual(cursors, [D, D + 1000]);
  assert.equal(rows.length, 1001);
  await assert.rejects(fetchHistoricalFundingMarks('BTCUSDT', D, D + H, { fetchPage: async () => [{ ...page[0], markPrice: null }] }), /MISSING/);
  const original = [{ symbol: 'BTCUSDT', archiveTime: D, fundingRate: .0001 }];
  const supplement = [{ symbol: 'BTCUSDT', fundingTime: D + 1, fundingRate: .0001, markPrice: 200 }];
  assert.equal(matchFundingMarks(original, supplement)[0].archiveTime, D + 1);
  assert.throws(() => matchFundingMarks(original, [{ ...supplement[0], fundingRate: .001 }]));
  assert.throws(() => matchFundingMarks(original, [{ ...supplement[0], fundingRate: NaN }]));
});

test('delay replay uses server clock bounds and retains uncertain entry/funding ordering', () => {
  const entry = quote(D + 15000, { receivedAt: D + 14500, serverReceivedAtLower: D + 15000, serverReceivedAtUpper: D + 15100 });
  const exit = quote(D + H, { serverReceivedAtLower: D + H, serverReceivedAtUpper: D + H + 100 });
  const f = { ...funding, rows: [{ symbol: 'BTCUSDT', fundingTime: D + 15050, fundingRate: .001, markPrice: 100 }] };
  const result = replayManualDelays({ signal: { ...signal, modelExitTime: D + H }, quotes: [entry, exit], funding: f })[0];
  assert.equal(result.status, 'RESOLVED');
  assert.equal(result.entryTime, D + 15100);
  assert.equal(result.net18Bps, null);
  assert.equal(result.netReason, 'FUNDING_ORDER_UNCERTAIN');
});
