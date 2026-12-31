import { FIVE_MINUTES } from './archive.mjs';

const DAY = 86400000;
const WEEK = 7 * DAY;

export function rankMomentum(series, symbols, decisionTime, lookbackDays, method) {
  return symbols.map(symbol => {
    const market = series[symbol];
    const close = daysAgo => market.barAt(decisionTime - daysAgo * DAY - FIVE_MINUTES).close;
    const raw = Math.log(close(0) / close(lookbackDays));
    let score = raw;
    if (method === 'efficiency') {
      let pathLength = 0;
      let hasUp = false;
      let hasDown = false;
      for (let day = lookbackDays; day > 0; day--) {
        const change = Math.log(close(day - 1) / close(day));
        pathLength += Math.abs(change);
        hasUp ||= change > 0;
        hasDown ||= change < 0;
      }
      score = hasUp && hasDown ? raw / pathLength : Math.sign(raw);
    }
    return { symbol, score };
  }).sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));
}

export function priceLeg(market, side, entryTime, exitTime, costs, execution = {}) {
  const entryPrice = market.barAt(entryTime).open;
  const exitPrice = market.barAt(exitTime).open;
  const exitSizeRatio = exitPrice / entryPrice;
  const priceReturn = side * (exitSizeRatio - 1);
  const fundingCash = market.funding
    .filter(row => row.eventTime >= entryTime && row.eventTime < exitTime)
    .map(row => ({
      eventTime: row.eventTime,
      value: -side * row.fundingRate * market.markAt(row.eventTime) / entryPrice
    }));
  const fundingReturn = fundingCash.reduce((sum, row) => sum + row.value, 0);
  const participation = (time, sizeRatio) => {
    if (!execution.legNotional) return 0;
    const volume = market.barAt(time - FIVE_MINUTES).quoteVolume;
    const rate = execution.legNotional * sizeRatio / volume;
    if (!Number.isFinite(rate) || rate <= 0) {
      throw new Error(`Invalid participation inputs at ${new Date(time).toISOString()}`);
    }
    return rate;
  };
  const entryParticipation = participation(entryTime, 1);
  const exitParticipation = participation(exitTime, exitSizeRatio);
  const costRate = ({ feeBps, slippageBps, impactBps = 0 }, fraction) =>
    (feeBps + slippageBps + impactBps * Math.sqrt(fraction)) / 10000;
  const entryCosts = {};
  const exitCosts = {};
  const netReturns = {};
  for (const [key, cost] of Object.entries(costs)) {
    entryCosts[key] = costRate(cost, entryParticipation);
    exitCosts[key] = exitSizeRatio * costRate(cost, exitParticipation);
    netReturns[key] = priceReturn + fundingReturn - entryCosts[key] - exitCosts[key];
  }
  return { side, entryPrice, exitPrice, priceReturn, fundingReturn, fundingCash,
    entryParticipation, exitParticipation, entryCosts, exitCosts, netReturns,
    capacityBreaches: [entryParticipation, exitParticipation]
      .filter(rate => rate > execution.maximumPriorBarParticipation).length };
}

export function buildWeeklyBaskets(series, config, method) {
  const weeks = [];
  const { symbols, legsPerSide, costs } = config;
  const weight = 1 / (2 * legsPerSide);
  const keys = Object.keys(costs);
  const execution = {
    legNotional: config.execution.referenceGrossNotionalUsd * weight,
    maximumPriorBarParticipation: config.execution.maximumPriorBarParticipation
  };
  for (let decision = Date.parse(config.firstDecision); decision + WEEK + FIVE_MINUTES <= Date.parse(config.finalExit); decision += WEEK) {
    const entryTime = decision + FIVE_MINUTES;
    const exitTime = entryTime + WEEK;
    const ranking = rankMomentum(series, symbols, decision, config.lookbackDays, method);
    const longs = ranking.slice(0, legsPerSide);
    const shorts = ranking.slice(-legsPerSide);
    const legs = [...longs, ...shorts].map(({ symbol }, index) => ({
      symbol,
      ...priceLeg(series[symbol], index < legsPerSide ? 1 : -1, entryTime, exitTime, costs, execution)
    }));
    const legTotal = select => weight * legs.reduce((sum, leg) => sum + select(leg), 0);
    const netReturns = Object.fromEntries(keys.map(key => [key, legTotal(leg => leg.netReturns[key])]));
    const markReturns = Object.fromEntries(keys.map(key => [key, []]));
    const entryCosts = Object.fromEntries(keys.map(key => [key, legTotal(leg => leg.entryCosts[key])]));
    const accrual = new Map();
    for (const leg of legs) {
      for (const { eventTime, value } of leg.fundingCash) {
        accrual.set(eventTime, (accrual.get(eventTime) ?? 0) + weight * value);
      }
    }
    let fundingToDate = 0;
    for (let time = entryTime; time < exitTime; time += FIVE_MINUTES) {
      fundingToDate += accrual.get(time) ?? 0;
      const markedPriceReturn = legTotal(leg => leg.side * (series[leg.symbol].markAt(time) / leg.entryPrice - 1));
      for (const key of keys) markReturns[key].push(markedPriceReturn + fundingToDate - entryCosts[key]);
    }
    for (const key of keys) markReturns[key].push(netReturns[key]);
    const btc = series.BTCUSDT;
    weeks.push({ decision, entryTime, exitTime, ranking, legs, netReturns, markReturns,
      btcReturn: btc.barAt(exitTime).open / btc.barAt(entryTime).open - 1 });
  }
  return weeks;
}

const sum = rows => rows.reduce((total, value) => total + value, 0);
const compound = rows => rows.reduce((nav, value) => nav * (1 + value), 1) - 1;

export function summarizeWeeks(weeks, costKey) {
  const returns = weeks.map(row => row.netReturns[costKey]);
  const grossProfit = sum(returns.filter(value => value > 0));
  const grossLoss = -sum(returns.filter(value => value < 0));
  const withoutBestFive = [...returns].sort((a, b) => b - a).slice(5);
  let nav = 1;
  let closedPeak = 1;
  let markedPeak = 1;
  let closedWeekMaxDrawdown = 0;
  let markToMarketMaxDrawdown = 0;
  for (const row of weeks) {
    for (const value of row.markReturns[costKey]) {
      const equity = nav * (1 + value);
      markedPeak = Math.max(markedPeak, equity);
      markToMarketMaxDrawdown = Math.max(markToMarketMaxDrawdown, 1 - equity / markedPeak);
    }
    nav *= 1 + row.netReturns[costKey];
    closedPeak = Math.max(closedPeak, nav);
    closedWeekMaxDrawdown = Math.max(closedWeekMaxDrawdown, 1 - nav / closedPeak);
  }
  const mean = returns.length ? sum(returns) / returns.length : null;
  const btcMean = weeks.length ? sum(weeks.map(row => row.btcReturn)) / weeks.length : null;
  const btcVariance = sum(weeks.map(row => (row.btcReturn - btcMean) ** 2));
  const sleeve = side => sum(weeks.map(row => sum((row.legs ?? [])
    .filter(leg => leg.side === side).map(leg => leg.netReturns[costKey] / row.legs.length))));
  return {
    weeks: weeks.length,
    additiveReturn: sum(returns),
    netReturn: nav - 1,
    meanBps: mean === null ? null : mean * 10000,
    profitFactor: grossLoss ? grossProfit / grossLoss : null,
    withoutBestFiveNetReturn: compound(withoutBestFive),
    closedWeekMaxDrawdown,
    markToMarketMaxDrawdown,
    btcBeta: btcVariance > 0 ? sum(weeks.map((row, i) => (row.btcReturn - btcMean) * (returns[i] - mean))) / btcVariance : null,
    capacityBreaches: sum(weeks.map(row => sum((row.legs ?? []).map(leg => leg.capacityBreaches)))),
    longSleeveAdditiveReturn: sleeve(1),
    shortSleeveAdditiveReturn: sleeve(-1)
  };
}
