import { isCalendarDate } from './calendar.ts';
import { request, SOURCE } from './cryptoquant.ts';
import type { FeedCoverage, FuturesDay, FuturesDemand } from './futures.ts';

/** The newest days each run asks for. Reading them all again picks up revisions and repairs missed runs. */
export const DAYS = 40;

/** Every feed adds up all the exchanges it covers, but they don't cover the same ones. */
export const FEEDS = [
  { feed: 'open-interest', query: 'exchange=all_exchange&symbol=all_symbol&', metrics: ['open_interest'], marketScope: 'all_exchange, all_symbol' },
  { feed: 'funding-rates', query: 'exchange=all_exchange&', metrics: ['funding_rates'], marketScope: 'all_exchange' },
  { feed: 'taker-buy-sell-stats', query: 'exchange=all_exchange&', metrics: ['taker_buy_volume', 'taker_sell_volume'], marketScope: 'all_exchange' },
  { feed: 'price-ohlcv', query: '', metrics: ['close'], marketScope: 'default BTC index' },
];

export interface FuturesValue {
  date: string;
  metric: string;
  value: number;
  marketScope: string;
}

/** Checks every row. Leaves out empty values and the UTC day that isn't over yet. */
function toValues({ feed, metrics, marketScope }: (typeof FEEDS)[number], rows: Record<string, unknown>[], today: string): FuturesValue[] {
  const seen = new Set<string>();
  return rows.flatMap((row) => {
    const date = String(row.date);
    if (!isCalendarDate(date)) throw new Error(`${SOURCE} sent an invalid date for ${feed}: ${date}`);
    if (seen.has(date)) throw new Error(`${SOURCE} sent ${date} twice for ${feed}`);
    seen.add(date);
    if (date >= today) return [];
    return metrics.flatMap((metric) => {
      const value = row[metric];
      if (value === null) return [];
      if (typeof value !== 'number' || !Number.isFinite(value) || (value < 0 && metric !== 'funding_rates')) {
        throw new Error(`${SOURCE} sent an invalid ${metric} for ${date}: ${value}`);
      }
      return [{ date, metric, value, marketScope }];
    });
  });
}

/** Adds new values and updates revised ones, in one transaction. */
export async function saveFutures(db: D1Database, dataset: 'real' | 'synthetic', provider: string, values: readonly FuturesValue[]): Promise<void> {
  await db
    .prepare(
      `INSERT INTO futures_daily (dataset, date, metric, value, provider, market_scope, retrieved_at)
       SELECT ?1, value ->> 'date', value ->> 'metric', value ->> 'value', ?2, value ->> 'marketScope', ?3
       FROM json_each(?4) WHERE true
       ON CONFLICT (dataset, date, metric) DO UPDATE SET
         value = excluded.value, provider = excluded.provider,
         market_scope = excluded.market_scope, retrieved_at = excluded.retrieved_at`,
    )
    .bind(dataset, provider, new Date().toISOString(), JSON.stringify(values))
    .run();
}

/**
 * Saves the newest days of every feed and returns what it saved. If a feed fails, the others are saved
 * before this throws, and the values it sent earlier stay as they were.
 */
export async function fetchFutures(db: D1Database, key: string | undefined, days = DAYS, pause = 6_000): Promise<FuturesValue[]> {
  if (!key) throw new Error('CRYPTOQUANT_API_KEY is not set');
  const today = new Date().toISOString().slice(0, 10);
  const fetched: FuturesValue[] = [];
  const failures: string[] = [];
  for (const feed of FEEDS) {
    try {
      const path = `market-data/${feed.feed}?${feed.query}window=day&limit=${days}`;
      const values = toValues(feed, await request(path, feed.feed, key, pause), today);
      if (!values.length) throw new Error(`${SOURCE} has no finished days for ${feed.feed}`);
      fetched.push(...values);
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (fetched.length) await saveFutures(db, 'real', SOURCE, fetched);
  if (failures.length) throw new Error(`${failures.length} of ${FEEDS.length} futures feeds failed. ${failures.join('. ')}`);
  return fetched;
}

/** One line for the log about what a fetch saved. */
export function summariseFutures(values: readonly FuturesValue[]): string {
  const dates = [...new Set(values.map((v) => v.date))].sort();
  const newest = dates.at(-1);
  const late = FEEDS.filter(({ metrics }) => !values.some((v) => v.date === newest && v.metric === metrics[0]));
  return `Saved ${FEEDS.length} futures feeds for ${dates.length} days, ${dates[0]} to ${newest}.${
    late.length ? ` ${newest} is still missing from ${late.map(({ feed }) => feed).join(', ')}.` : ''
  }`;
}

/** Real values once there are any, as 'real' sorts before 'synthetic'. */
const DATASET = '(SELECT MIN(dataset) FROM futures_daily)';

/** Grows with every change to a value, like `HOLDINGS_VERSION`. */
export const FUTURES_VERSION = `(SELECT count FROM data_changes WHERE table_name = 'futures_daily')`;

/** The newest `count` days, what is stored of each feed, and the version of the data they belong to. */
export async function readFutures(
  db: D1Database,
  count: number,
): Promise<Pick<FuturesDemand, 'dataset' | 'feeds'> & { days: FuturesDay[]; version: number }> {
  const [days, stored, versions] = await db.batch([
    db
      .prepare(
        `SELECT date,
           MAX(value) FILTER (WHERE metric = 'open_interest') AS openInterestUsd,
           MAX(value) FILTER (WHERE metric = 'close') AS closeUsd,
           MAX(value) FILTER (WHERE metric = 'funding_rates') AS fundingRatePct,
           MAX(value) FILTER (WHERE metric = 'taker_buy_volume') AS takerBuyUsd,
           MAX(value) FILTER (WHERE metric = 'taker_sell_volume') AS takerSellUsd
         FROM futures_daily
         WHERE dataset = ${DATASET} AND date > date((SELECT MAX(date) FROM futures_daily WHERE dataset = ${DATASET}), ?)
         GROUP BY date ORDER BY date`,
      )
      .bind(`-${count} days`),
    db.prepare(
      `SELECT dataset, metric, MAX(provider) AS provider, MAX(market_scope) AS marketScope,
         MIN(date) AS firstDate, MAX(date) AS lastDate, COUNT(*) AS days, MAX(retrieved_at) AS retrievedAt
       FROM futures_daily WHERE dataset = ${DATASET} GROUP BY metric`,
    ),
    db.prepare(`SELECT ${FUTURES_VERSION} AS version`),
  ]);
  const rows = stored.results as (Omit<FeedCoverage, 'feed'> & { dataset: 'real' | 'synthetic'; metric: string })[];
  return {
    dataset: rows[0]?.dataset ?? null,
    feeds: FEEDS.map(({ feed, metrics }) => {
      const { provider = null, marketScope = null, firstDate = null, lastDate = null, days = 0, retrievedAt = null } = rows.find((r) => r.metric === metrics[0]) ?? {};
      return { feed, provider, marketScope, firstDate, lastDate, days, retrievedAt };
    }),
    days: days.results as unknown as FuturesDay[],
    version: (versions.results as { version: number }[])[0].version,
  };
}
