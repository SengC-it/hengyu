import { fetchFuturesFundingRates } from '../../api/_lib/market-data.mjs';

export async function fetchHistoricalFundingMarks(symbol, start, end, { fetchPage = fetchFuturesFundingRates, maxPages = 32 } = {}) {
  const rows = [];
  let cursor = start;
  for (let pageNumber = 0; pageNumber < maxPages; pageNumber++) {
    const page = await fetchPage(symbol, cursor, end - 1);
    if (!Array.isArray(page)) throw new Error('FUNDING_PAGE_INVALID');
    for (const raw of page) {
      if ([raw.fundingTime, raw.fundingRate, raw.markPrice].some(value => value == null || value === '')) throw new Error('FUNDING_ROW_MISSING_FIELD');
      const row = { symbol: raw.symbol, fundingTime: Number(raw.fundingTime), fundingRate: Number(raw.fundingRate), markPrice: Number(raw.markPrice) };
      if (row.symbol !== symbol || !Number.isSafeInteger(row.fundingTime) || row.fundingTime < cursor || row.fundingTime >= end
        || !Number.isFinite(row.fundingRate) || !(row.markPrice > 0 && Number.isFinite(row.markPrice))
        || (rows.length && row.fundingTime <= rows.at(-1).fundingTime)) throw new Error('FUNDING_ROW_INVALID_OR_CURSOR_STALLED');
      rows.push(row);
    }
    if (page.length < 1000) return rows;
    cursor = rows.at(-1).fundingTime + 1;
  }
  throw new Error('FUNDING_PAGE_LIMIT');
}

export function matchFundingMarks(original, supplemental) {
  const bucket = value => Math.floor(value / 300000) * 300000;
  const actual = new Map();
  for (const row of supplemental) {
    const key = bucket(row.fundingTime);
    if (!Number.isSafeInteger(row.fundingTime) || !Number.isFinite(row.fundingRate)
      || actual.has(key) || !(row.markPrice > 0) || !Number.isFinite(row.markPrice)) throw new Error('FUNDING_SUPPLEMENT_DUPLICATE_OR_INVALID');
    actual.set(key, row);
  }
  if (actual.size !== original.length) throw new Error('FUNDING_EVENT_COVERAGE_MISMATCH');
  for (const row of original) {
    const found = actual.get(bucket(row.archiveTime));
    if (!found || found.symbol !== row.symbol || Math.abs(found.fundingRate - row.fundingRate) > 1e-12
      || Math.abs(found.fundingTime - row.archiveTime) >= 1000) throw new Error('FUNDING_SOURCE_EVENT_OR_RATE_MISMATCH');
  }
  return supplemental.map(row => ({ symbol: row.symbol, archiveTime: row.fundingTime, fundingRate: row.fundingRate, markPrice: row.markPrice }));
}
