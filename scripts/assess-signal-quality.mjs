import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { deriveSignalQualityEvidence, evaluateSignalQuality } from '../src/model/signal-quality.mjs';
import { HY_EXP_0028_HOLDOUT_RESULT_SHA256 } from '../src/validation/hy-exp-0028-frozen-constants.mjs';

const bytes = fs.readFileSync(new URL('../artifacts/HY-EXP-0028/holdout-result.json', import.meta.url));
const sourceSha256 = createHash('sha256').update(bytes).digest('hex');
if (sourceSha256 !== HY_EXP_0028_HOLDOUT_RESULT_SHA256) throw new Error('quality_source_hash_mismatch');
const evidence = deriveSignalQualityEvidence(JSON.parse(bytes), { sourceSha256 });
const target = new URL('../config/signal-quality-evidence.json', import.meta.url);
const serialized = JSON.stringify(evidence, null, 2) + '\n';
if (process.argv.includes('--check')) {
  if (fs.readFileSync(target, 'utf8') !== serialized) throw new Error('quality_evidence_is_stale');
} else fs.writeFileSync(target, serialized);
console.log(JSON.stringify({ evidence, assessment: evaluateSignalQuality({ evidence }) }, null, 2));
