import policy from '../../config/signal-quality-policy.json' with { type: 'json' };
import defaultEvidence from '../../config/signal-quality-evidence.json' with { type: 'json' };

Object.freeze(policy.execution);
export const SIGNAL_QUALITY_POLICY = Object.freeze(policy);
Object.freeze(defaultEvidence.metrics ?? {});
export const SIGNAL_QUALITY_EVIDENCE = Object.freeze(defaultEvidence);
const sum = values => values.reduce((total, value) => total + value, 0);
const mean = values => values.length ? sum(values) / values.length : null;
const profitFactor = values => {
  const loss = -sum(values.filter(value => value < 0));
  // Unbounded/no-loss estimates are not adequate release evidence.
  return loss > 0 ? sum(values.filter(value => value > 0)) / loss : null;
};

export function deriveSignalQualityEvidence(artifact, { sourceSha256 = null } = {}) {
  const trades = artifact?.trades;
  if (!Array.isArray(trades) || !trades.length) throw new Error('quality_trades_missing');
  const required = ['entryTime', 'exitTime', 'grossPriceReturnBps', 'realizedFundingBps', 'netPnl'];
  if (trades.some(trade => required.some(key => !Number.isFinite(trade[key])) || trade.exitTime <= trade.entryTime)) {
    throw new Error('quality_trade_evidence_invalid');
  }
  if (trades.some(trade => trade.costs?.baseTotalBps !== policy.baseRoundTripCostBps
    || trade.costs?.stressTotalBps !== policy.stressRoundTripCostBps || trade.costs?.fundingSeparate !== true)) {
    throw new Error('quality_cost_convention_invalid');
  }
  const returns = cost => trades.map(trade => trade.grossPriceReturnBps + trade.realizedFundingBps - cost);
  const sorted = [...trades].sort((left, right) => left.entryTime - right.entryTime);
  let independentEvents = 0, through = -Infinity;
  for (const trade of sorted) {
    if (trade.entryTime >= through) independentEvents++;
    through = Math.max(through, trade.exitTime);
  }
  const months = new Map();
  for (const trade of trades) {
    const month = new Date(trade.entryTime).toISOString().slice(0, 7);
    months.set(month, (months.get(month) ?? 0) + trade.netPnl);
  }
  const pnl = trades.map(trade => trade.netPnl).sort((left, right) => right - left);
  const base = returns(policy.baseRoundTripCostBps), stress = returns(policy.stressRoundTripCostBps);
  return {
    policyId: policy.policyId,
    strategyId: artifact.experimentId,
    sourceSha256,
    evidenceType: 'EXPOSED_HISTORICAL_DIAGNOSTIC',
    prospective: false,
    manualDelayValidated: false,
    metrics: {
      closedSignals: trades.length,
      observationDays: artifact.metrics?.holdoutWindow?.exactDays ?? null,
      activeDays: new Set(trades.map(trade => new Date(trade.entryTime).toISOString().slice(0, 10))).size,
      independentEvents,
      equalNotionalBaseMeanBps: mean(base),
      equalNotionalBasePF: profitFactor(base),
      equalNotionalStressMeanBps: mean(stress),
      equalNotionalStressPF: profitFactor(stress),
      withoutBestFivePnl: sum(pnl.slice(5)),
      withoutBestMonthPnl: months.size > 1 ? sum(pnl) - Math.max(...months.values()) : null,
      modelMaxDrawdownFraction: artifact.metrics?.maxMtmDrawdown ?? null
    }
  };
}

export function evaluateSignalQuality({ evidence = defaultEvidence } = {}) {
  const m = evidence?.metrics ?? {};
  const atLeast = (value, minimum) => typeof value === 'number' && Number.isFinite(value) && value >= minimum;
  const gates = {
    identity: evidence?.policyId === policy.policyId && evidence?.strategyId === policy.strategyId,
    sourceIdentity: /^[a-f0-9]{64}$/.test(evidence?.sourceSha256 ?? ''),
    observationDays: atLeast(m.observationDays, policy.minimumObservationDays),
    closedSignals: atLeast(m.closedSignals, policy.minimumClosedSignals),
    independentEvents: atLeast(m.independentEvents, policy.minimumIndependentEvents),
    baseNetExpectancy: atLeast(m.equalNotionalBaseMeanBps, Number.MIN_VALUE),
    baseProfitFactor: atLeast(m.equalNotionalBasePF, policy.minimumProfitFactor),
    stressNetExpectancy: atLeast(m.equalNotionalStressMeanBps, Number.MIN_VALUE),
    stressProfitFactor: atLeast(m.equalNotionalStressPF, policy.minimumProfitFactor),
    withoutBestFive: atLeast(m.withoutBestFivePnl, Number.MIN_VALUE),
    withoutBestMonth: atLeast(m.withoutBestMonthPnl, Number.MIN_VALUE),
    modelDrawdown: atLeast(m.modelMaxDrawdownFraction, 0) && m.modelMaxDrawdownFraction <= policy.maximumModelDrawdownFraction,
    prospectiveEvidence: evidence?.prospective === true,
    manualDelayEvidence: evidence?.manualDelayValidated === true
  };
  const failedGates = Object.keys(gates).filter(key => !gates[key]);
  return { allowed: failedGates.length === 0, reason: failedGates.length ? 'SIGNAL_QUALITY_NOT_VALIDATED' : null, policyId: policy.policyId, failedGates };
}
