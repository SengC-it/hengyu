import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createHash } from 'node:crypto';
import { createSamplingAudit } from '../src/research/signal-sampling.mjs';

const directory = process.argv[2];
if (!directory) throw new Error('USAGE: audit-signal-capture.mjs CAPTURE_DIRECTORY');
const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'quality.json')));
const file = path.join(directory, 'samples.jsonl');
const hash = createHash('sha256');
for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
if (hash.digest('hex') !== manifest.rawSha256) throw new Error('CAPTURE_INTEGRITY_FAILED');
const audit = createSamplingAudit({ symbols: manifest.streams.map(s => s.symbol), start: manifest.start, intervalMs: manifest.intervalMs ?? 1000 });
for await (const line of readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })) {
  if (line) audit.add(JSON.parse(line));
}
const result = audit.finish({ end: manifest.end, now: Date.now() });
if (manifest.failure) { result.reasons.push(manifest.failure); result.status = 'NOT_READY'; }
console.log(JSON.stringify({ ...result, rawIntegrity: 'VERIFIED', originalFailure: manifest.failure }, null, 2));
if (result.status !== 'READY') process.exitCode = 2;
