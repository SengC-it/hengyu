import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendRegistryEvent, sha256, sha256File, verifyRegistry } from './registry.mjs';
import { FIVE_MINUTES, assertContiguous, mergeUniqueSeries, parseFundingArchive, parseKlineArchive } from '../src/research/archive.mjs';
import { resolveLockedSource } from '../src/research/locked-signal-data.mjs';
import { buildWeeklyBaskets, summarizeWeeks } from '../src/research/hy-exp-0042.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const id = 'HY-EXP-0042';
const registration = `registry/experiments/${id}`;
const artifactDir = `artifacts/${id}`;
const lockPath = `${artifactDir}/data-manifest.json`;
const resultPath = `${artifactDir}/result.json`;
const weeksPath = `${artifactDir}/weekly-baskets.jsonl`;
const bundlePath = `${artifactDir}/completion-bundle.json`;
const paths = {
  preregistered: `${registration}/preregistration.json`,
  amended: [`${registration}/source-window-amendment.json`, `${registration}/capacity-amendment.json`]
};
const absolute = file => path.resolve(root, file);
const read = file => fs.readFileSync(absolute(file));
const json = file => JSON.parse(read(file));
const write = (file, contents) => fs.writeFileSync(absolute(file), contents, { flag: 'wx' });
const writeJson = (file, contents) => write(file, JSON.stringify(contents, null, 2) + '\n');
const artifact = file => ({ path: file, sha256: sha256File(absolute(file)) });
const implementations = () => [
  'scripts/hy-exp-0042.mjs',
  'src/research/hy-exp-0042.mjs',
  'src/research/archive.mjs',
  'src/research/locked-signal-data.mjs'
].map(artifact);

function loadSeries(config) {
  const source = read(config.sourceManifest);
  if (sha256(source) !== config.sourceManifestSha256) throw new Error('Frozen source manifest hash mismatch');
  const start = Date.parse(config.sourceStart);
  const end = Date.parse(config.finalExit) + FIVE_MINUTES;
  const period = time => new Date(time).toISOString().slice(0, 7);
  const entries = JSON.parse(source).files.filter(row =>
    row.cadence === 'monthly' && row.period >= period(start) && row.period <= period(end - 1));
  const series = {};
  const files = [];
  const coverage = {};
  const fundingStep = 8 * 60 * 60 * 1000;
  for (const symbol of config.symbols) {
    const load = kind => {
      const chunks = entries.filter(row => row.symbol === symbol && row.kind === kind).map(item => {
        const resolved = resolveLockedSource(path.resolve(root), item);
        if (resolved.status !== 'VERIFIED') throw new Error(`${resolved.status} ${item.path}`);
        const bytes = read(resolved.resolvedPath);
        if (sha256(bytes) !== item.sha256) throw new Error(`Source changed during read ${item.path}`);
        const rows = kind === 'funding' ? parseFundingArchive(bytes, symbol) : parseKlineArchive(bytes, symbol, kind);
        const getTime = row => kind === 'funding' ? row.eventTime : row.openTime;
        const selected = rows.filter(row => getTime(row) >= start && getTime(row) < end);
        files.push({ ...item, resolvedPath: resolved.resolvedPath, rowsInWindow: selected.length,
          firstTime: selected.length ? getTime(selected[0]) : null, lastTime: selected.length ? getTime(selected.at(-1)) : null });
        return selected;
      });
      return mergeUniqueSeries(chunks, kind === 'funding' ? 'eventTime' : 'openTime', `${symbol}/${kind}`);
    };
    const bars = load('contract');
    const marks = load('mark');
    for (const [kind, rows] of [['contract', bars], ['mark', marks]]) {
      assertContiguous(rows, `${symbol}/${kind}`);
      if (rows[0]?.openTime !== start || rows.at(-1)?.closeTime !== end - 1) {
        throw new Error(`${symbol}/${kind}: incomplete frozen window`);
      }
    }
    const funding = load('funding');
    if (funding.length !== Math.ceil((end - start) / fundingStep)
      || funding.some((row, i) => row.eventTime !== start + i * fundingStep || row.fundingIntervalHours !== 8)) {
      throw new Error(`${symbol}: incomplete 8h settlement coverage`);
    }
    const open = Float64Array.from(bars, row => row.open);
    const close = Float64Array.from(bars, row => row.close);
    const volume = Float64Array.from(bars, row => row.quoteVolume);
    const mark = Float64Array.from(marks, row => row.open);
    const indexAt = time => {
      const index = (time - start) / FIVE_MINUTES;
      if (!Number.isInteger(index) || index < 0 || index >= open.length) {
        throw new Error(`${symbol}: missing frozen bar at ${new Date(time).toISOString()}`);
      }
      return index;
    };
    series[symbol] = {
      barAt(time) {
        const index = indexAt(time);
        return { open: open[index], close: close[index], quoteVolume: volume[index] };
      },
      markAt: time => mark[indexAt(time)],
      funding
    };
    coverage[symbol] = { contractBars: bars.length, markBars: marks.length, fundingEvents: funding.length };
  }
  return { series, files, coverage };
}

function runArms(series, config) {
  const split = Date.parse(config.comparisonSplit);
  const arms = Object.fromEntries(['raw', 'efficiency'].map(method => [method, buildWeeklyBaskets(series, config, method)]));
  const metrics = Object.fromEntries(Object.entries(arms).map(([method, weeks]) => {
    const periods = {
      all: weeks,
      first: weeks.filter(row => row.decision < split),
      second: weeks.filter(row => row.decision >= split)
    };
    return [method, Object.fromEntries(Object.entries(periods).map(([name, rows]) =>
      [name, Object.fromEntries(Object.keys(config.costs).map(key => [key, summarizeWeeks(rows, key)]))]))];
  }));
  const candidate = metrics.efficiency;
  const benchmark = metrics.raw;
  const gate = config.developmentGate;
  const stressAdvantageBps = Object.fromEntries(['all', 'first', 'second'].map(period =>
    [period, candidate[period].stress.meanBps - benchmark[period].stress.meanBps]));
  const checks = {
    minimumWeeks: candidate.all.base.weeks >= gate.minimumWeeks,
    minimumWeeksPerPeriod: ['first', 'second'].every(period => candidate[period].base.weeks >= gate.minimumWeeksPerPeriod),
    baseProfitFactor: candidate.all.base.profitFactor !== null && candidate.all.base.profitFactor >= gate.minimumBaseProfitFactor,
    positiveBothPeriodsAndCosts: ['first', 'second'].every(period => ['base', 'stress'].every(cost => candidate[period][cost].meanBps > 0)),
    stressWithoutBestFive: candidate.all.stress.withoutBestFiveNetReturn > 0,
    stressDrawdown: candidate.all.stress.markToMarketMaxDrawdown <= gate.maximumStressMarkToMarketDrawdown,
    improvesBenchmarkBothPeriods: stressAdvantageBps.first > 0 && stressAdvantageBps.second > 0,
    capacity: candidate.all.base.capacityBreaches === 0
  };
  const outcome = Object.values(checks).every(Boolean) ? 'PASS_DEVELOPMENT_ONLY' : 'FAIL_DEVELOPMENT_GATE';
  return { arms, result: { experiment_id: id, classification: config.classification,
    fundingValuation: 'ACTUAL_ARCHIVED_RATES_AT_5M_MARK_OPEN_PROXY',
    indicativeCosts: true, outcome, checks, stressAdvantageBps, metrics } };
}

function main(mode) {
  verifyRegistry({ root });
  const events = read('registry/ledger.jsonl').toString('utf8').trim().split(/\r?\n/)
    .map(line => JSON.parse(line)).filter(row => row.experiment_id === id);
  if (events[0]?.payload_path !== paths.preregistered || events[0].event_type !== 'preregistered'
    || !paths.amended.every((file, i) => events[i + 1]?.event_type === 'amended' && events[i + 1].payload_path === file)) {
    throw new Error('Missing registered rule and amendments');
  }
  const config = { ...json(paths.preregistered), ...json(paths.amended[0]) };
  if (mode === 'verify') {
    const bundle = json(bundlePath);
    if (events.at(-1)?.payload_path !== bundlePath
      || !bundle.artifacts.every(item => artifact(item.path).sha256 === item.sha256)) {
      throw new Error('Completion artifact hash mismatch');
    }
    console.log(JSON.stringify({ ok: true, outcome: json(resultPath).outcome }));
    return;
  }
  if (mode === 'lock' && events.at(-1)?.event_type === 'amended') {
    const { files, coverage } = loadSeries(config);
    fs.mkdirSync(absolute(artifactDir), { recursive: true });
    writeJson(lockPath, { experiment_id: id, classification: config.classification,
      sourceManifest: artifact(config.sourceManifest), sourceStart: config.sourceStart,
      finalExit: config.finalExit, files, coverage, implementation: implementations(), outcomesComputed: false });
    appendRegistryEvent({ root, experimentId: id, eventType: 'data_locked', payloadPath: lockPath,
      note: 'Verified all selected monthly files, bars and 8h settlements before strategy evaluation' });
    console.log(JSON.stringify({ files: files.length, coverage }));
    return;
  }
  if (mode === 'run' && events.at(-1)?.event_type === 'data_locked' && events.at(-1).payload_path === lockPath) {
    const lock = json(lockPath);
    if (JSON.stringify(implementations()) !== JSON.stringify(lock.implementation)) throw new Error('Implementation changed after lock');
    const { series, files, coverage } = loadSeries(config);
    if (JSON.stringify(files) !== JSON.stringify(lock.files) || JSON.stringify(coverage) !== JSON.stringify(lock.coverage)) {
      throw new Error('Data changed after lock');
    }
    const { arms, result } = runArms(series, config);
    writeJson(resultPath, result);
    write(weeksPath, Object.entries(arms).flatMap(([method, weeks]) =>
      weeks.map(({ markReturns, ...row }) => JSON.stringify({ method, ...row,
        markExtremes: Object.fromEntries(Object.entries(markReturns).map(([cost, values]) =>
          [cost, { low: Math.min(...values), high: Math.max(...values) }])) }))).join('\n') + '\n');
    writeJson(bundlePath, { experiment_id: id, code_commit: config.baseCommit ?? 'ed182cd97111625d21c8d90cf3af7b7e6ef59091',
      working_tree_uncommitted: true, outcome: result.outcome, artifacts: [lockPath, resultPath, weeksPath].map(artifact) });
    appendRegistryEvent({ root, experimentId: id,
      eventType: result.outcome === 'PASS_DEVELOPMENT_ONLY' ? 'completed' : 'failed', payloadPath: bundlePath,
      note: `${result.outcome}; exposed D0 comparison only, no forward or production activation` });
    console.log(JSON.stringify({ outcome: result.outcome, checks: result.checks, stressAdvantageBps: result.stressAdvantageBps }));
    return;
  }
  throw new Error('Usage: node scripts/hy-exp-0042.mjs lock | run | verify (in registry order)');
}

main(process.argv[2]);
