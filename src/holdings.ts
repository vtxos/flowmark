import { isCalendarDate, isTradingSession } from './calendar.ts';
import { request, SOURCE } from './cryptoquant.ts';
import { isSynthetic, type FundRecord, type SessionRow } from './demand.ts';

/** Where the optional dollar flows come from. */
export const USD_SOURCE = { name: 'Farside Investors', url: 'https://farside.co.uk/bitcoin-etf-flow-all-data/' };

/**
 * Reads one `SessionRow` per session, oldest first. The database adds up the balances because its time
 * doesn't count towards the 10 ms of CPU that Cloudflare's free plan allows the Worker per request.
 */
export const SESSION_ROWS = `
  SELECT session_date AS date, SUM(closing_sats) AS sats,
    json_group_array(fund_id ORDER BY fund_id) FILTER (WHERE status = 'reported') AS funds,
    json_group_object(fund_id, closing_sats) FILTER (WHERE status = 'reported') AS balances,
    json_group_object(fund_id, status) FILTER (WHERE status <> 'reported') AS others,
    json_group_array(DISTINCT source) AS sources
  FROM fund_holdings GROUP BY session_date ORDER BY session_date`;

/** Grows with every change to a balance or a dollar flow, because the database counts them. See migrations/0009_data_changes.sql. */
export const HOLDINGS_VERSION = `(SELECT SUM(count) FROM data_changes WHERE table_name IN ('fund_holdings', 'etf_daily'))`;

/** Every session, where its balances come from, and the version of the data they belong to. */
export async function readHoldings(db: D1Database) {
  const [sessions, versions] = await db.batch([db.prepare(SESSION_ROWS), db.prepare(`SELECT ${HOLDINGS_VERSION} AS version`)]);
  const rows = sessions.results as unknown as SessionRow[];
  // Nearly every session has the same list, so only the different ones are read.
  const lists = new Set(rows.map((row) => row.sources));
  const sources = [...new Set([...lists].flatMap((list): string[] => JSON.parse(list)))].sort();
  const dataset: 'real' | 'synthetic' | null = !rows.length ? null : sources.some(isSynthetic) ? 'synthetic' : 'real';
  return { dataset, sources, rows, version: (versions.results as { version: number }[])[0].version };
}

export interface HoldingRow extends FundRecord {
  flowSats: number | null;
  flowUsd: number | null;
  aumUsd: number | null;
}

/**
 * Upserts by session and fund in one transaction. Synthetic and real balances never mix: any import
 * clears earlier synthetic rows, and synthetic data is refused once real holdings are loaded.
 */
export async function saveHoldings(db: D1Database, rows: HoldingRow[]): Promise<{ records: number; synthetic: boolean }> {
  const synthetic = isSynthetic(rows[0].source);
  const real = await db
    .prepare(`SELECT COUNT(*) AS n FROM fund_holdings WHERE source NOT LIKE 'synthetic%'`)
    .first<number>('n');
  if (synthetic && real) throw new Error('Real holdings are already loaded, so the synthetic file was not imported');

  const upsert = db.prepare(
    `INSERT INTO fund_holdings
       (session_date, fund_id, status, closing_sats, reported_flow_sats, reported_flow_usd, aum_usd, source)
     SELECT value ->> 'date', value ->> 'fundId', value ->> 'status', value ->> 'closingSats',
            value ->> 'flowSats', value ->> 'flowUsd', value ->> 'aumUsd', value ->> 'source'
     FROM json_each(?) WHERE true
     ON CONFLICT (session_date, fund_id) DO UPDATE SET
       status = excluded.status, closing_sats = excluded.closing_sats,
       reported_flow_sats = excluded.reported_flow_sats, reported_flow_usd = excluded.reported_flow_usd,
       aum_usd = excluded.aum_usd, source = excluded.source`,
  );
  const size = 1000; // Keeps each statement well under D1's 2 MB parameter limit.
  const chunks = Array.from({ length: Math.ceil(rows.length / size) }, (_, i) => rows.slice(i * size, (i + 1) * size));
  await db.batch([
    db.prepare(`DELETE FROM fund_holdings WHERE source LIKE 'synthetic%'`),
    ...chunks.map((chunk) => upsert.bind(JSON.stringify(chunk))),
  ]);
  return { records: rows.length, synthetic };
}

/** The newest days each run asks for. The free plan has 30, but a paid one sends years, too much for one daily run. */
const DAYS = 40;
/** Every U.S. spot Bitcoin ETF the feed covers. It leaves out at least MSBT and DEFI. */
export const FUNDS = ['IBIT', 'FBTC', 'GBTC', 'BTC', 'BITB', 'ARKB', 'HODL', 'BTCO', 'BRRR', 'EZBC', 'BTCW'];

interface FeedDay {
  date: string;
  digital_asset_holdings: number | null;
}

/** One record per trading session, leaving out the feed's weekends and holidays. */
function toRecords(fundId: string, feed: FeedDay[]): HoldingRow[] {
  for (const { date, digital_asset_holdings: btc } of feed) {
    if (!isCalendarDate(date) || !(btc === null || (Number.isFinite(btc) && btc >= 0))) {
      throw new Error(`${SOURCE} sent an invalid row for ${fundId}: ${date}, ${btc}`);
    }
  }
  const days = feed.toSorted((a, b) => a.date.localeCompare(b.date));
  return days.flatMap(({ date, digital_asset_holdings: btc }, i): HoldingRow[] => {
    // The first day only serves to check the second one.
    if (i === 0 || !isTradingSession(date)) return [];
    // Without a new report the feed repeats the previous balance, as it does every weekend. Real balances
    // move every session, if only by fees, so a repeat is a missing report and not a day without flows.
    const isReported = !!btc && btc !== days[i - 1].digital_asset_holdings;
    return [
      {
        date,
        fundId,
        status: isReported ? 'reported' : 'missing',
        closingSats: isReported ? Math.round(btc * 1e8) : null,
        flowSats: null,
        flowUsd: null,
        aumUsd: null,
        source: SOURCE,
      },
    ];
  });
}

/**
 * Saves the balances of about the last month and returns what it saved. Every run reads
 * them all again, so the next one repairs a missed one. If a fund fails, the others are saved before
 * this throws, because the plan forgets old sessions for good.
 */
export async function fetchHoldings(db: D1Database, key: string | undefined, pause = 6_000): Promise<HoldingRow[]> {
  if (!key) throw new Error('CRYPTOQUANT_API_KEY is not set');
  const fetched: HoldingRow[] = [];
  const failures: string[] = [];
  for (const fundId of FUNDS) {
    try {
      const path = `fund-data/digital-asset-holdings?symbol=${fundId.toLowerCase()}&window=day&limit=${DAYS}`;
      const records = toRecords(fundId, await request<FeedDay>(path, fundId, key, pause));
      if (!records.some((r) => r.status === 'reported')) throw new Error(`${SOURCE} has no balances for ${fundId}`);
      fetched.push(...records);
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  // If a balance has disappeared from the feed, keep the saved one.
  const oldest = fetched.map((r) => r.date).sort()[0] ?? '';
  const { results } = await db
    .prepare(`SELECT session_date AS date, fund_id AS fundId FROM fund_holdings WHERE status = 'reported' AND session_date >= ?`)
    .bind(oldest)
    .all<Pick<HoldingRow, 'date' | 'fundId'>>();
  const saved = new Set(results.map((r) => `${r.date} ${r.fundId}`));
  const rows = fetched.filter((r) => r.status === 'reported' || !saved.has(`${r.date} ${r.fundId}`));
  if (rows.length) await saveHoldings(db, rows);
  if (failures.length) throw new Error(`${failures.length} of ${FUNDS.length} funds failed. ${failures.join('. ')}`);
  return rows;
}

/** One line for the log about what a fetch saved. */
export function summarise(rows: readonly HoldingRow[]): string {
  const dates = [...new Set(rows.map((r) => r.date))].sort();
  const missing = rows.filter((r) => r.status === 'missing').map((r) => `${r.fundId} on ${r.date}`);
  const late = missing.length ? ` Not reported yet: ${missing.join(', ')}.` : '';
  return `Saved ${FUNDS.length} funds for ${dates.length} sessions, ${dates[0]} to ${dates.at(-1)}.${late}`;
}
