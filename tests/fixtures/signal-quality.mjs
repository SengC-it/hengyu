import { SIGNAL_QUALITY_POLICY } from '../../src/model/signal-quality.mjs';
import { HY_EXP_0028_HOLDOUT_RESULT_SHA256 } from '../../src/validation/hy-exp-0028-frozen-constants.mjs';
import { advisoryUuid } from '../../src/model/advisory-identity.mjs';

// Synthetic qualification ONLY for exercising later engineering gates. Never production evidence.
export function qualifiedQualityFixture() {
  return {
    policyId: SIGNAL_QUALITY_POLICY.policyId, strategyId: 'HY-EXP-0028',
    sourceSha256: HY_EXP_0028_HOLDOUT_RESULT_SHA256,
    prospective: true, manualDelayValidated: true,
    metrics: {
      observationDays: 200, closedSignals: 150, independentEvents: 120,
      equalNotionalBaseMeanBps: 20, equalNotionalBasePF: 1.6,
      equalNotionalStressMeanBps: 11, equalNotionalStressPF: 1.4,
      withoutBestFivePnl: 100, withoutBestMonthPnl: 100, modelMaxDrawdownFraction: 0.1
    }
  };
}

export async function freshQuoteFixture(symbol, { clock = Date.now } = {}) {
  const now = clock();
  return { symbol, bid: 99.99, ask: 100, eventAt: now, receivedAt: now };
}

export function qualifiedAdvisoryFixture(now) {
  const decision = Math.floor(now / 3_600_000) * 3_600_000;
  const entryAt = decision + 300_000;
  const eventKey = `HY-EXP-0028:BTCUSDT:${decision}`;
  return {
    advisory_id: advisoryUuid(eventKey),
    dedupe_key: eventKey,
    experiment_id: 'HY-EXP-0028', symbol: 'BTCUSDT', advisory_type: 'REVIEW_BUY',
    status: 'ACTIVE', authorization_mode: 'PAPER_ONLY', live_orders_enabled: false,
    signal_at: new Date(decision).toISOString(), expires_at: new Date(decision + 900_000).toISOString(),
    entry_reference: 100, stop_reference: 95,
    metadata: {
      strategyId: 'HY-EXP-0028', rule: 'RULE_A_CHANNEL_DISTANCE_Q75',
      candidateAuthority: 'EMAIL_SIGNAL_CANDIDATE', candidateOnly: true,
      policyId: 'EMAIL_SIGNAL_RELEASE-001', sourceCommit: 'a61cb20318af1e0b188c0276a1a3d65e52bc4467',
      source: 'hy-exp-0028-frozen-candidate-engine', modelId: 'HY-EXP-0028-RULE-A-EMAIL-001',
      frozenQ75: 10.051547664406323, candidateId: `BTCUSDT:${decision}`, decisionTime: decision,
      entryTime: new Date(entryAt).toISOString(), entryObservedAt: entryAt + 30_000,
      entryCaptureDelayMs: 30_000, entryReferenceSource: 'CONTRACT_PRICE_5M_OPEN',
      causalDataQuality: 'PASS', continuityValid: true, alignmentValid: true, outcomeDataUsedForAdmission: false,
      safety: { signal_only: true, authorization_mode: 'PAPER_ONLY', live_orders_enabled: false,
        account_api: false, order_api: false, automatic_trading: false, final_oos_read: false, shadow_activated: false }
    }
  };
}
