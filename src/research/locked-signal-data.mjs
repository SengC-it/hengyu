import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseKlineArchive, parseFundingArchive, mergeUniqueSeries, assertContiguous } from './archive.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

// An explicit relocation of identical bytes; the frozen source manifest is untouched.
export function resolveLockedSource(root, item) {
  const original = path.resolve(root, item.path);
  const shared = path.resolve(root, '..', 'data') + path.sep;
  if (!original.startsWith(root + path.sep) && !original.startsWith(shared)) throw new Error('SOURCE_PATH_OUTSIDE_LOCKED_ROOTS');
  const relocated = item.path.startsWith('../data/') ? path.resolve(root, item.path.slice(3)) : original;
  if (!relocated.startsWith(root + path.sep)) throw new Error('RELOCATED_PATH_OUTSIDE_PROJECT');
  const resolved = fs.existsSync(original) ? original : relocated;
  const bytes = fs.existsSync(resolved) ? fs.readFileSync(resolved) : null;
  const actualSha256 = bytes === null ? null : digest(bytes);
  return { path: item.path, resolvedPath: path.relative(root, resolved).replaceAll('\\', '/'), symbol: item.symbol, kind: item.kind,
    expectedSha256: item.sha256, actualSha256,
    status: actualSha256 === null ? 'MISSING' : actualSha256 === item.sha256 ? 'VERIFIED' : 'HASH_MISMATCH' };
}

export function aggregateSignalBars(rows, hours) {
  const width = hours * 3600000, count = width / 300000, result = [];
  for (let i = 0; i < rows.length; i += count) {
    const chunk = rows.slice(i, i + count), first = chunk[0], last = chunk.at(-1);
    if (chunk.length !== count || first.openTime % width !== 0 || last.openTime !== first.openTime + width - 300000) throw new Error('AGGREGATION_GRID_INCOMPLETE');
    result.push({ symbol: first.symbol, openTime: first.openTime, closeTime: first.openTime + width - 1,
      open: first.open, high: Math.max(...chunk.map(r => r.high)), low: Math.min(...chunk.map(r => r.low)), close: last.close });
  }
  return result;
}

export function loadLockedSignalData({ root, manifest, integrity, start, end, symbols }) {
  if (integrity.length !== manifest.files.length || integrity.some(row => row.status !== 'VERIFIED')) throw new Error('UNVERIFIED_SOURCE_FILES');
  const byPath = new Map(integrity.map(row => [row.path, row]));
  const series = {};
  for (const symbol of symbols) {
    const load = kind => {
      const chunks = manifest.files.filter(f => f.symbol === symbol && f.kind === kind).map(item => {
        const bytes = fs.readFileSync(path.resolve(root, byPath.get(item.path).resolvedPath));
        if (digest(bytes) !== item.sha256) throw new Error('SOURCE_CHANGED_DURING_LOAD');
        if (kind === 'contract') return parseKlineArchive(bytes, symbol, kind);
        if (item.cadence !== 'rest') return parseFundingArchive(bytes, symbol);
        return JSON.parse(bytes.toString('utf8')).map(r => ({ symbol, archiveTime: Number(r.fundingTime),
          eventTime: Number(r.fundingTime), fundingRate: Number(r.fundingRate), markPrice: r.markPrice == null ? null : Number(r.markPrice) }));
      });
      const field = kind === 'contract' ? 'openTime' : 'archiveTime';
      return mergeUniqueSeries(chunks, field, `${symbol}/${kind}`).filter(r => r[field] >= start && r[field] < end);
    };
    const contract5 = load('contract'), funding = load('funding');
    assertContiguous(contract5, `${symbol}/contract`);
    if (contract5[0]?.openTime !== start || contract5.at(-1)?.closeTime !== end - 1) throw new Error('SOURCE_WINDOW_INCOMPLETE');
    for (const row of contract5) if (row.openTime % 300000 !== 0 || row.closeTime !== row.openTime + 299999) throw new Error('SOURCE_BOUNDARY_INVALID');
    for (const row of funding) if (!Number.isSafeInteger(row.archiveTime) || !Number.isFinite(row.fundingRate)) throw new Error('FUNDING_SOURCE_INVALID');
    series[symbol] = { contract5, contract1: aggregateSignalBars(contract5, 1), contract4: aggregateSignalBars(contract5, 4), funding };
  }
  return series;
}
