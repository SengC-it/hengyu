import assert from 'node:assert/strict';
import test from 'node:test';
import { priceLeg, rankMomentum, summarizeWeeks } from '../src/research/hy-exp-0042.mjs';

const FIVE_MINUTES = 300_000;
const DAY = 86_400_000;

function assertClose(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-12, `Expected ${expected}, got ${actual}`);
}

function momentumMarket(decisionTime, closes, nextClose) {
  const firstBar = decisionTime - (closes.length - 1) * DAY - FIVE_MINUTES;
  const dailyCloses = new Map(closes.map((close, index) => [firstBar + index * DAY, close]));
  dailyCloses.set(decisionTime, nextClose);
  return { barAt: time => ({ close: dailyCloses.get(time) }) };
}

test('momentum uses the last completed five-minute bar at each daily boundary', () => {
  const decisionTime = 7 * DAY;
  const closes = [100, 110, 120];
  const before = { BTCUSDT: momentumMarket(decisionTime, closes, 1) };
  const after = { BTCUSDT: momentumMarket(decisionTime, closes, 1_000) };

  const rank = rankMomentum(before, ['BTCUSDT'], decisionTime, 2, 'raw');
  assert.deepEqual(rank, rankMomentum(after, ['BTCUSDT'], decisionTime, 2, 'raw'));
  assert.equal(rank[0].symbol, 'BTCUSDT');
  assertClose(rank[0].score, Math.log(120 / 100));
});

test('path efficiency favors steady returns over a larger noisy return and sorts ties by symbol', () => {
  const decisionTime = 7 * DAY;
  const symbols = ['XRPUSDT', 'SOLUSDT', 'ETHUSDT', 'BTCUSDT', 'BNBUSDT'];
  const series = {
    XRPUSDT: momentumMarket(decisionTime, [100, 100, 100, 100], 100),
    SOLUSDT: momentumMarket(decisionTime, [100, 95, 90, 85], 85),
    ETHUSDT: momentumMarket(decisionTime, [100, 130, 96, 120], 120),
    BTCUSDT: momentumMarket(decisionTime, [100, 105, 110, 115], 115),
    BNBUSDT: momentumMarket(decisionTime, [100, 100, 100, 100], 100)
  };

  const raw = rankMomentum(series, symbols, decisionTime, 3, 'raw');
  const efficiency = rankMomentum(series, symbols, decisionTime, 3, 'efficiency');
  assert.deepEqual(raw.map(row => row.symbol), ['ETHUSDT', 'BTCUSDT', 'BNBUSDT', 'XRPUSDT', 'SOLUSDT']);
  assert.deepEqual(efficiency.map(row => row.symbol), ['BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'XRPUSDT', 'SOLUSDT']);
  const noisyPath = Math.log(130 / 100) + Math.log(130 / 96) + Math.log(120 / 96);
  assertClose(efficiency[0].score, 1);
  assertClose(efficiency[1].score, Math.log(120 / 100) / noisyPath);
  assert.equal(efficiency[2].score, 0);
  assertClose(efficiency[4].score, -1);
});

test('monotonic paths with equal mathematical efficiency tie despite floating-point drift', () => {
  const decisionTime = 7 * DAY;
  const series = {
    BTCUSDT: momentumMarket(decisionTime, [100, 105, 110, 115], 115),
    ETHUSDT: momentumMarket(decisionTime, [100, 125, 125, 125], 125)
  };

  assert.deepEqual(rankMomentum(series, ['ETHUSDT', 'BTCUSDT'], decisionTime, 3, 'efficiency'), [
    { symbol: 'BTCUSDT', score: 1 },
    { symbol: 'ETHUSDT', score: 1 }
  ]);
});

test('legs use open fills, charge both actual notionals, and settle funding within the holding interval', () => {
  const entryTime = DAY;
  const exitTime = entryTime + 2 * FIVE_MINUTES;
  const intermediateTime = entryTime + FIVE_MINUTES;
  const bars = new Map([
    [entryTime, { open: 100, close: 104, quoteVolume: 10_000 }],
    [exitTime, { open: 120, close: 130, quoteVolume: 10_000 }]
  ]);
  const marks = new Map([[entryTime, 110], [intermediateTime, 125]]);
  const market = {
    barAt: time => bars.get(time),
    markAt: time => marks.get(time),
    funding: [
      { eventTime: entryTime - FIVE_MINUTES, fundingRate: 0.05 },
      { eventTime: entryTime, fundingRate: 0.01 },
      { eventTime: intermediateTime, fundingRate: -0.02 },
      { eventTime: exitTime, fundingRate: 0.05 }
    ]
  };
  const costs = {
    base: { feeBps: 5, slippageBps: 4 },
    stress: { feeBps: 7.5, slippageBps: 6 }
  };

  for (const side of [1, -1]) {
    const leg = priceLeg(market, side, entryTime, exitTime, costs);
    assertClose(leg.priceReturn, side * 0.20);
    assertClose(leg.fundingReturn, side * 0.014);
    assertClose(leg.netReturns.base, side * 0.214 - 0.00198);
    assertClose(leg.netReturns.stress, side * 0.214 - 0.00297);
  }
});

test('liquidity impact uses completed bar volume and flags participation breaches', () => {
  const entryTime = DAY;
  const exitTime = entryTime + 2 * FIVE_MINUTES;
  const bars = new Map([
    [entryTime - FIVE_MINUTES, { quoteVolume: 250_000 }],
    [entryTime, { open: 100, quoteVolume: 1 }],
    [exitTime - FIVE_MINUTES, { quoteVolume: 600_000 }],
    [exitTime, { open: 120, quoteVolume: 1 }]
  ]);
  const market = { barAt: time => bars.get(time), funding: [] };
  const costs = { base: { feeBps: 5, slippageBps: 4, impactBps: 10 } };
  const execution = { legNotional: 2_500, maximumPriorBarParticipation: 0.01 };

  const leg = priceLeg(market, 1, entryTime, exitTime, costs, execution);
  assertClose(leg.netReturns.base, 0.20 - (10 + 1.2 * (9 + 10 * Math.sqrt(0.005))) / 10_000);
  assert.equal(leg.capacityBreaches, 0);
  bars.set(entryTime - FIVE_MINUTES, { quoteVolume: 249_999 });
  assert.equal(priceLeg(market, 1, entryTime, exitTime, costs, execution).capacityBreaches, 1);
  bars.set(entryTime - FIVE_MINUTES, { quoteVolume: 0 });
  assert.throws(() => priceLeg(market, 1, entryTime, exitTime, costs, execution), /Invalid participation inputs/);
});

test('weekly summary compounds returns and records intraperiod drawdown separately', () => {
  const weeks = [0.02, 0.02, 0.02, 0.02, 0.02, 0.02, -0.04].map(net => ({
    netReturns: { base: net },
    markReturns: { base: net > 0 ? [0, net] : [0, -0.08, net] }
  }));

  const summary = summarizeWeeks(weeks, 'base');
  assert.equal(summary.weeks, 7);
  assertClose(summary.netReturn, 1.02 ** 6 * 0.96 - 1);
  assertClose(summary.meanBps, (6 * 0.02 - 0.04) / 7 * 10_000);
  assertClose(summary.profitFactor, 3);
  assertClose(summary.withoutBestFiveNetReturn, 1.02 * 0.96 - 1);
  assertClose(summary.closedWeekMaxDrawdown, 0.04);
  assertClose(summary.markToMarketMaxDrawdown, 0.08);
});
