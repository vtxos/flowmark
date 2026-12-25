import { readFileSync } from 'node:fs';
import { getPlatformProxy } from 'wrangler';
import { isCalendarDate, isTradingSession } from '../src/calendar.ts';
import { isSynthetic, type FundRecord } from '../src/demand.ts';
import { saveHoldings, type HoldingRow } from '../src/holdings.ts';

const HEADER = 'session_date,fund_id,closing_btc,net_flow_btc,net_flow_usd,aum_usd,status,source';
const STATUSES: readonly string[] = ['reported', 'missing', 'closed'] satisfies FundRecord['status'][];
const DEMO = 'fixtures/synthetic-holdings.csv';

/** Exact satoshis from a BTC amount with up to 8 decimals, moving the decimal point as text. */
function toSats(btc: string): number {
  const match = /^(-?\d+)(?:\.(\d{1,8}))?$/.exec(btc);
  return match ? Number(match[1] + (match[2] ?? '').padEnd(8, '0')) : NaN;
}
const toInteger = (text: string) => (/^-?\d+$/.test(text) ? Number(text) : NaN);

/** The same file format that `parseHoldings` reads. */
export function formatHoldings(rows: readonly HoldingRow[]): string {
  const btc = (sats: number | null) => (sats === null ? '' : (sats / 1e8).toFixed(8));
  const lines = rows.map((r) =>
    [r.date, r.fundId, btc(r.closingSats), btc(r.flowSats), r.flowUsd ?? '', r.aumUsd ?? '', r.status, r.source].join(','),
  );
  return [HEADER, ...lines].join('\n') + '\n';
}

/** Validates the whole file and throws on the first problem. */
export function parseHoldings(text: string): HoldingRow[] {
  const [header, ...lines] = text.replace(/^\uFEFF/, '').trimEnd().split(/\r?\n/);
  if (header !== HEADER) throw new Error(`Line 1: expected header "${HEADER}"`);
  if (!lines.length) throw new Error('No data rows');

  const seen = new Set<string>();
  const rows = lines.map((line, i): HoldingRow => {
    const fail = (message: string) => new Error(`Line ${i + 2}: ${message}`);
    const cells = line.split(',');
    if (cells.length !== 8) throw fail(`expected 8 columns, found ${cells.length}`);
    const [date, fundId, closing, flowBtc, flowUsd, aum, status, source] = cells;

    if (!isCalendarDate(date)) throw fail(`invalid date "${date}"`);
    if (!isTradingSession(date)) throw fail(`${date} is not a U.S. trading session`);
    if (!/^[A-Z0-9][A-Z0-9-]*$/.test(fundId)) throw fail(`invalid fund ID "${fundId}"`);
    if (seen.has(`${date} ${fundId}`)) throw fail(`duplicate record for ${fundId} on ${date}`);
    seen.add(`${date} ${fundId}`);
    if (!STATUSES.includes(status)) throw fail(`unknown status "${status}"`);
    if (status === 'reported' && !closing) throw fail('a reported record needs a closing balance');
    if (status !== 'reported' && closing) throw fail(`a ${status} record can't have a closing balance`);
    if (!source.trim()) throw fail('missing source');

    const amount = (name: string, cell: string, parse: (text: string) => number, lowest = -Infinity) => {
      if (!cell) return null;
      const value = parse(cell);
      if (!Number.isSafeInteger(value) || value < lowest) throw fail(`invalid ${name} "${cell}"`);
      return value;
    };
    return {
      date,
      fundId,
      closingSats: amount('closing_btc', closing, toSats, 0),
      flowSats: amount('net_flow_btc', flowBtc, toSats),
      flowUsd: amount('net_flow_usd', flowUsd, toInteger),
      aumUsd: amount('aum_usd', aum, toInteger, 0),
      status: status as FundRecord['status'],
      source: source.trim(), // So that a stray space can't hide a synthetic label.
    };
  });
  if (new Set(rows.map((r) => isSynthetic(r.source))).size > 1) {
    throw new Error('The file mixes synthetic and real holdings');
  }
  return rows;
}

export const seedHoldings = async (db: D1Database, csv: string) => saveHoldings(db, parseHoldings(csv));

if (import.meta.main) {
  const path = process.argv[2] ?? DEMO;
  const { env, dispose } = await getPlatformProxy<{ DB: D1Database }>();
  try {
    const { records, synthetic } = await seedHoldings(env.DB, readFileSync(path, 'utf8'));
    const total = await env.DB.prepare('SELECT COUNT(*) AS n FROM fund_holdings').first('n');
    console.log(`Imported ${records} ${synthetic ? 'SYNTHETIC ' : ''}fund records from ${path}. fund_holdings now holds ${total} rows.`);
  } catch (error) {
    console.error(`Import failed: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  } finally {
    await dispose();
  }
}
