import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { loadLockedSignalData, resolveLockedSource } from '../src/research/locked-signal-data.mjs';
import { costAdjustedBps, labelSignalV2 } from '../src/research/signal-execution-v2.mjs';
import { generateManualCandidates, summarizeSignalOutcomes, timeSlice } from '../src/research/manual-signal-hypotheses.mjs';
import { verifyRegistry } from './registry.mjs';
import { matchFundingMarks } from '../src/research/funding-marks.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const args = process.argv.slice(2), i = args.indexOf('--out');
const out = path.resolve(root, i < 0 ? `artifacts/research-upgrade-2026-10-18/run-${Date.now()}` : args[i + 1]);
if (!out.startsWith(root + path.sep)) throw new Error('OUTPUT_OUTSIDE_PROJECT');
if (fs.existsSync(out)) throw new Error('OUTPUT_EXISTS_USE_NEW_DIRECTORY');
fs.mkdirSync(out, { recursive: true });
const write = (name, value) => fs.writeFileSync(path.join(out, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
verifyRegistry();
const protocolPath = 'registry/experiments/HY-EXP-0041/preregistration.json';
const protocolBytes = fs.readFileSync(path.join(root, protocolPath));
const protocol = JSON.parse(protocolBytes);
const ledger = fs.readFileSync(path.join(root, 'registry/ledger.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
if (!ledger.some(e => e.experiment_id === protocol.experiment_id && e.event_type === 'preregistered' && e.payload_sha256 === hash(protocolBytes))) throw new Error('PROTOCOL_NOT_REGISTERED');
const manifestBytes = fs.readFileSync(path.join(root, protocol.historical_source_manifest));
if (hash(manifestBytes) !== protocol.historical_source_sha256) throw new Error('SOURCE_MANIFEST_CHANGED');
const manifest = JSON.parse(manifestBytes);
const integrity = manifest.files.map(item => resolveLockedSource(root, item));
const verified = integrity.filter(item => item.status === 'VERIFIED').length;
write('data-integrity.json', { experimentId: protocol.experiment_id, sourceManifestSha256: hash(manifestBytes), files: integrity.length, verified,
  missing: integrity.filter(item => item.status === 'MISSING').length, mismatched: integrity.filter(item => item.status === 'HASH_MISMATCH').length, entries: integrity });

// A paired formula diagnostic only: keep the old exits/funding, whose errors are not repaired by this calculation.
const legacyPath = 'artifacts/HY-EXP-0030/trades.jsonl';
const legacyBytes = fs.readFileSync(path.join(root, legacyPath));
const legacy = legacyBytes.toString('utf8').trim().split(/\r?\n/).map(JSON.parse);
const formulaRows = legacy.filter(r => r.outcomeStatus === 'RESOLVED').map(row => ({
  symbol: row.symbol, side: row.side, decisionTime: row.decisionTime,
  comparisons: Object.fromEntries([18, 27, 36].map(cost => {
    const oldNetBps = row[`netReturn${cost}Bps`];
    const correctedCostOnlyBps = costAdjustedBps({ entryPrice: row.entryPrice, exitPrice: row.exitPrice, side: row.side, costBps: cost, fundingBps: row.fundingBps });
    return [cost, { oldNetBps, correctedCostOnlyBps, differenceBps: correctedCostOnlyBps - oldNetBps,
      oldImpliedCostBps: row.grossReturnBps + row.fundingBps - oldNetBps }];
  }))
}));
fs.writeFileSync(path.join(out, 'legacy-cost-formula-pairs.jsonl'), formulaRows.map(r => JSON.stringify(r)).join('\n') + '\n', { flag: 'wx' });
const mean = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
write('legacy-cost-diagnostic.json', { classification: 'COST_FORMULA_ONLY_NOT_CORRECTED_BACKTEST', source: legacyPath,
  sourceSha256: hash(legacyBytes), pairedRows: formulaRows.length,
  unresolvedRisks: ['PRE_ENTRY_EXTREMES', 'INTRABAR_EXIT_ORDER', 'SETTLEMENT_MARK_AND_TIME', 'MISSING_ORIGINAL_RAW_FILES'],
  scenarios: [18, 27, 36].map(cost => ({ roundTripBudgetBps: cost,
    oldMeanImpliedCostBps: mean(formulaRows.map(r => r.comparisons[cost].oldImpliedCostBps)),
    meanDifferenceBps: mean(formulaRows.map(r => r.comparisons[cost].differenceBps)),
    oldMeanNetBps: mean(formulaRows.map(r => r.comparisons[cost].oldNetBps)),
    correctedCostOnlyMeanBps: mean(formulaRows.map(r => r.comparisons[cost].correctedCostOnlyBps)) })) });

const result = { experimentId: protocol.experiment_id, protocolSha256: hash(protocolBytes), generatedAt: new Date().toISOString(),
  mode: protocol.mode, promotionEligible: false, historicalClassification: 'PREVIOUSLY_EXPOSED_DIAGNOSTIC_ONLY',
  dataStatus: verified === integrity.length ? 'VERIFIED' : 'BLOCKED_RAW_SOURCE_UNAVAILABLE_OR_CHANGED',
  originalFiles: integrity.length, verifiedFiles: verified, hypotheses: [], legacyRelabel: null,
  manualDelay: { status: 'NOT_EVALUABLE', reason: 'HISTORICAL_OBSERVABLE_BID_ASK_NOT_AVAILABLE', seconds: protocol.manual_delay_seconds },
  codeSha256: Object.fromEntries(['src/research/signal-execution-v2.mjs', 'src/research/manual-signal-hypotheses.mjs', 'src/research/locked-signal-data.mjs', 'src/research/funding-marks.mjs', 'scripts/research-signal-upgrade.mjs'].map(p => [p, hash(fs.readFileSync(path.join(root, p)))])) };
if (result.dataStatus === 'VERIFIED') {
  const series = loadLockedSignalData({ root, manifest, integrity, start: Date.parse(protocol.historical_window.start),
    end: Date.parse(protocol.historical_window.end_exclusive), symbols: protocol.symbols });
  const fundingIndex = args.indexOf('--funding-dir');
  if (fundingIndex >= 0) {
    const directory = path.resolve(root, args[fundingIndex + 1]);
    if (!directory.startsWith(root + path.sep)) throw new Error('FUNDING_DIRECTORY_OUTSIDE_PROJECT');
    const supplementalBytes = fs.readFileSync(path.join(directory, 'manifest.json'));
    const supplemental = JSON.parse(supplementalBytes);
    if (!supplemental.complete || supplemental.start !== Date.parse(protocol.historical_window.start)
      || supplemental.end !== Date.parse(protocol.historical_window.end_exclusive)
      || supplemental.files.length !== protocol.symbols.length) throw new Error('FUNDING_SUPPLEMENT_INCOMPLETE');
    for (const symbol of protocol.symbols) {
      const item = supplemental.files.find(f => f.symbol === symbol);
      if (!item || item.path !== `${symbol}.json`) throw new Error('FUNDING_SUPPLEMENT_SYMBOL_MISMATCH');
      const bytes = fs.readFileSync(path.join(directory, item.path));
      if (hash(bytes) !== item.sha256) throw new Error('FUNDING_SUPPLEMENT_HASH_MISMATCH');
      series[symbol].funding = matchFundingMarks(series[symbol].funding, JSON.parse(bytes));
    }
    result.supplementalFunding = { manifestPath: path.relative(root, path.join(directory, 'manifest.json')).replaceAll('\\', '/'),
      manifestSha256: hash(supplementalBytes), classification: 'POST_DIAGNOSTIC_DATA_COMPLETION_NOT_FRESH_OOS', eventAndRateMatch: 'EXACT_BUCKETS_RATE_TOLERANCE_1E-12_TIME_TOLERANCE_LT_1000MS' };
  }
  const evaluate = candidate => {
    const data = series[candidate.symbol], terminal = candidate.decisionTime + candidate.holdHours * 3600000;
    const bars5m = timeSlice(data.contract5, candidate.entryTime, terminal);
    const entryPrice = bars5m[0]?.open;
    const stopPrice = entryPrice - (candidate.side === 'BUY' ? 1 : -1) * 2 * candidate.atr20;
    const exitBars = timeSlice(candidate.intervalHours === 4 ? data.contract4 : data.contract1,
      candidate.decisionTime - 60 * candidate.intervalHours * 3600000, terminal);
    // Archive-only runs retain unknown settlement marks, never entry/close proxies.
    const fundingRows = data.funding.filter(r => (r.archiveTime ?? r.eventTime) >= candidate.entryTime && (r.archiveTime ?? r.eventTime) <= terminal)
      .map(r => ({ symbol: candidate.symbol, fundingTime: r.archiveTime ?? r.eventTime, fundingRate: r.fundingRate, markPrice: r.markPrice ?? null }));
    return { ...candidate, ...labelSignalV2({ signal: { ...candidate, stopPrice }, bars5m, exitBars,
      funding: { from: Date.parse(protocol.historical_window.start), to: Date.parse(protocol.historical_window.end_exclusive), complete: true, rows: fundingRows } }) };
  };
  const relabeled = legacy.map(row => evaluate({ symbol: row.symbol, side: row.side, decisionTime: row.decisionTime,
    entryTime: row.entryOpenTime, atr20: row.atr20, intervalHours: 1, holdHours: 6 }));
  fs.writeFileSync(path.join(out, 'legacy-labels-v2.jsonl'), relabeled.map(r => JSON.stringify(r)).join('\n') + '\n', { flag: 'wx' });
  result.legacyRelabel = { rows: relabeled.length, resolved: relabeled.filter(r => r.status === 'RESOLVED').length,
    netEvaluable: relabeled.filter(r => r.net27Bps !== null && r.status === 'RESOLVED').length,
    changedExitPrices: relabeled.filter((r, i) => r.status === 'RESOLVED' && Math.abs(r.exitPrice - legacy[i].exitPrice) > 1e-10).length,
    changedExitRules: relabeled.filter((r, i) => r.status === 'RESOLVED' && r.exitReason.replace('DYNAMIC_CHANNEL_EXIT', 'CHANNEL_EXIT') !== legacy[i].exitReason).length,
    intervalTimedStops: relabeled.filter(r => r.triggerPrecision === '5M_INTERVAL').length,
    meanGrossDifferenceBps: mean(relabeled.map((r, i) => r.status === 'RESOLVED' ? r.grossBps - legacy[i].grossReturnBps : null).filter(Number.isFinite)),
    metrics: [18, 27, 36].flatMap(cost => [summarizeSignalOutcomes(relabeled, `net${cost}Bps`), summarizeSignalOutcomes(relabeled, `priceOnlyNet${cost}Bps`)]) };
  write('legacy-label-differences.json', relabeled.map((r, i) => ({ symbol: r.symbol, decisionTime: r.decisionTime,
    oldExitPrice: legacy[i].exitPrice, newExitPrice: r.exitPrice ?? null, oldExitTime: legacy[i].exitTime,
    newExitInterval: r.exitInterval ?? null, oldExitReason: legacy[i].exitReason, newExitReason: r.exitReason ?? null,
    grossDifferenceBps: r.status === 'RESOLVED' ? r.grossBps - legacy[i].grossReturnBps : null, netReason: r.netReason ?? r.reason })));
  for (const hypothesis of protocol.hypotheses) {
    let suppressed = 0, candidates = [];
    for (const symbol of protocol.symbols) {
      const generated = generateManualCandidates({ symbol, bars: hypothesis.interval_hours === 4 ? series[symbol].contract4 : series[symbol].contract1, hypothesis });
      suppressed += generated.suppressed; candidates.push(...generated.candidates);
    }
    candidates.sort((a, b) => a.decisionTime - b.decisionTime || a.symbol.localeCompare(b.symbol));
    const outcomes = candidates.map(evaluate);
    fs.writeFileSync(path.join(out, `${hypothesis.id}-outcomes.jsonl`), outcomes.map(r => JSON.stringify(r)).join('\n') + '\n', { flag: 'wx' });
    const summarize = rows => [18, 27, 36].flatMap(cost => [summarizeSignalOutcomes(rows, `net${cost}Bps`), summarizeSignalOutcomes(rows, `priceOnlyNet${cost}Bps`)]);
    const split = Date.parse(protocol.historical_window.split);
    const breakdown = field => Object.fromEntries([...new Set(outcomes.map(field))].sort().map(key => [key, summarize(outcomes.filter(row => field(row) === key))]));
    result.hypotheses.push({ id: hypothesis.id, status: 'EXPOSED_HISTORY_DIAGNOSTIC', suppressed, candidates: candidates.length,
      development: summarize(outcomes.filter(r => r.decisionTime < split && r.decisionTime + r.holdHours * 3600000 <= split)),
      validation: summarize(outcomes.filter(r => r.decisionTime >= split)),
      purgedAcrossSplit: outcomes.filter(r => r.decisionTime < split && r.decisionTime + r.holdHours * 3600000 > split).length,
      byMonth: breakdown(r => new Date(r.decisionTime).toISOString().slice(0, 7)), bySymbol: breakdown(r => r.symbol), bySide: breakdown(r => r.side),
      exclusions: outcomes.filter(r => r.status !== 'RESOLVED').map(r => ({ symbol: r.symbol, decisionTime: r.decisionTime, reason: r.reason })),
      manualDelay: protocol.manual_delay_seconds.map(delaySeconds => ({ delaySeconds, status: 'NOT_EVALUABLE', reason: 'HISTORICAL_OBSERVABLE_BID_ASK_NOT_AVAILABLE' })) });
  }
} else {
  result.legacyRelabel = { status: 'BLOCKED', evaluated: 0, reason: result.dataStatus };
  result.hypotheses = protocol.hypotheses.map(h => ({ id: h.id, status: 'BLOCKED', evaluated: 0, reason: result.dataStatus }));
}
write('research-result.json', result);
console.log(JSON.stringify({ out: path.relative(root, out), ...result }, null, 2));
