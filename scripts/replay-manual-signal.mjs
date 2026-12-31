import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { replayManualDelays } from '../src/research/signal-execution-v2.mjs';

const [signalPath, captureDirectory, fundingPath] = process.argv.slice(2);
if (!signalPath || !captureDirectory) throw new Error('USAGE: replay-manual-signal.mjs SIGNAL_JSON CAPTURE_DIRECTORY [FUNDING_JSON]');
const signalBytes = fs.readFileSync(signalPath);
const signal = JSON.parse(signalBytes);
const manifest = JSON.parse(fs.readFileSync(path.join(captureDirectory, 'quality.json')));
const rawBytes = fs.readFileSync(path.join(captureDirectory, 'samples.jsonl'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
if (hash(rawBytes) !== manifest.rawSha256) throw new Error('CAPTURE_INTEGRITY_FAILED');
const samples = rawBytes.toString('utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse);
// Per-row trust is inherited from measured clock calibration, never supplied by the signal.
const quotes = samples.flatMap(s => s.quotes.map(q => ({ ...q, clockTrusted: s.clock.trusted === true && q.clockTrusted === true })));
const fundingBytes = fundingPath ? fs.readFileSync(fundingPath) : null;
console.log(JSON.stringify({ signalSha256: hash(signalBytes), captureSha256: hash(rawBytes),
  fundingSha256: fundingBytes ? hash(fundingBytes) : null,
  resultType: 'MODEL_REFERENCE_NOT_ACCOUNT', promotionEligible: false,
  results: replayManualDelays({ signal, quotes, funding: fundingBytes ? JSON.parse(fundingBytes) : null }) }, null, 2));
