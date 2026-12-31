import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { collectSignalSample, createSamplingAudit } from '../src/research/signal-sampling.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name, fallback) => { const i = args.indexOf(`--${name}`); return i < 0 ? fallback : args[i + 1]; };
const durationSeconds = Number(option('duration-seconds', 10));
const intervalMs = Number(option('interval-ms', 1000));
if (!Number.isSafeInteger(durationSeconds) || durationSeconds < 1 || durationSeconds > 259200
  || !Number.isSafeInteger(intervalMs) || intervalMs < 1000 || intervalMs > 10000) throw new Error('INVALID_CAPTURE_DURATION_OR_INTERVAL');
const protocol = JSON.parse(fs.readFileSync(path.join(root, 'registry/experiments/HY-EXP-0041/preregistration.json')));
const directory = path.resolve(root, option('out', `data/raw/signal-research/${Date.now()}`));
if (!directory.startsWith(root + path.sep)) throw new Error('CAPTURE_PATH_OUTSIDE_PROJECT');
fs.mkdirSync(directory, { recursive: true });
const file = path.join(directory, 'samples.jsonl');
const handle = fs.openSync(file, 'wx');
const hash = createHash('sha256');
const start = Date.now(), monotonicStart = performance.now();
const audit = createSamplingAudit({ symbols: protocol.symbols, start, intervalMs });
let failure = null, nextKlineAt = 0;
try {
  while (performance.now() - monotonicStart < durationSeconds * 1000) {
    const cycleStart = performance.now();
    const sample = await collectSignalSample({ symbols: protocol.symbols, includeKlines: Date.now() >= nextKlineAt });
    nextKlineAt = Math.floor(Date.now() / 300000) * 300000 + 300000;
    const line = JSON.stringify(sample) + '\n';
    fs.writeSync(handle, line); fs.fsyncSync(handle); hash.update(line); audit.add(sample);
    if (!sample.clock.trusted || sample.errors.length) { failure = 'CLOCK_OR_PUBLIC_DATA_REQUEST_FAILED'; break; }
    const remaining = Math.min(intervalMs - (performance.now() - cycleStart), durationSeconds * 1000 - (performance.now() - monotonicStart));
    if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
  }
} catch (error) { failure = error.message; }
finally { fs.closeSync(handle); }
const end = Date.now();
const report = { ...audit.finish({ end, now: end }), failure,
  rawFile: path.relative(root, file).replaceAll('\\', '/'), rawSha256: hash.digest('hex'),
  mode: 'SIGNAL_ONLY_PAPER_ONLY', emailEnabled: false, automaticExecution: false,
  elapsedMonotonicMs: performance.now() - monotonicStart };
if (failure) { report.status = 'NOT_READY'; report.reasons.push(failure); }
fs.writeFileSync(path.join(directory, 'quality.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify(report, null, 2));
if (report.status !== 'READY') process.exitCode = 2;
