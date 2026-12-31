import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { fetchHistoricalFundingMarks } from '../src/research/funding-marks.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const directory = path.resolve(root, process.argv[2] ?? `data/raw/signal-research/funding-${Date.now()}`);
if (!directory.startsWith(root + path.sep) || fs.existsSync(directory)) throw new Error('USE_NEW_CAPTURE_DIRECTORY_INSIDE_PROJECT');
fs.mkdirSync(directory, { recursive: true });
const protocol = JSON.parse(fs.readFileSync(path.join(root, 'registry/experiments/HY-EXP-0041/preregistration.json')));
const start = Date.parse(protocol.historical_window.start), end = Date.parse(protocol.historical_window.end_exclusive);
const manifest = { mode: 'PUBLIC_RESEARCH_ONLY', capturedAt: new Date().toISOString(), start, end, files: [], errors: [], outcomeUsedForSelection: false };
// Bounded public requests; stop on rate limits or other request failures.
for (const symbol of protocol.symbols) {
  try {
    const rows = await fetchHistoricalFundingMarks(symbol, start, end);
    const bytes = Buffer.from(JSON.stringify(rows) + '\n');
    const file = `${symbol}.json`;
    fs.writeFileSync(path.join(directory, file), bytes, { flag: 'wx' });
    manifest.files.push({ symbol, path: file, rows: rows.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    console.log(JSON.stringify({ symbol, rows: rows.length }));
  } catch (error) { manifest.errors.push({ symbol, error: error.message, status: error.status ?? null }); break; }
}
manifest.complete = manifest.files.length === protocol.symbols.length && manifest.errors.length === 0;
fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify(manifest, null, 2));
if (!manifest.complete) process.exitCode = 2;
