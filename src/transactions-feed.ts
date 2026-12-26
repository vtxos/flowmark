import { calendarDays } from './calendar.ts';
import type { InputCoverage, InputName, TransactionalDemand, TransactionsDay } from './transactions.ts';

/** The newest days each run asks for. Reading them again picks up corrections and repairs missed runs. */
export const DAYS = 8;

export interface TransactionsValue {
  date: string;
  metric: InputName;
  value: number;
  /** The share of the day that was measured. */
  coverage: number;
}

const DAY = 86_400;
const dayOf = (seconds: number) => new Date(seconds * 1_000).toISOString().slice(0, 10);
const startOf = (date: string) => Date.parse(date) / 1_000;

/** Adds a number from a reply to a sum. Anything but a whole number from 0 up, such as null, spoils the sum, so that it isn't saved. */
const add = (sum: number, n: number) => (Number.isSafeInteger(n) && n >= 0 ? sum + n : NaN);

/** Asks for one address. A busy server or a broken reply gets two more tries. */
async function load<T>(url: string, read: (reply: string) => T, pause: number, headers?: Record<string, string>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
      // 206 is the piece that was asked for. Reading a whole file instead would take too much of the CPU time.
      const expected = headers ? 206 : 200;
      if (response.status !== expected) throw new Error(`HTTP ${response.status}`);
      return read(await response.text());
    } catch (error) {
      if (attempt === 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  }
}

const COLUMNS = { feesSats: 'tx_fee_total_sum', blocks: 'blocks_count' };

/** The fees and blocks of each day, from the end of a file with one line a day since 2009. */
async function fromBitcoinVisuals(dates: string[], pause: number): Promise<TransactionsValue[]> {
  const lines = (bytes: string) =>
    load('https://bitcoinvisuals.com/static/data/data_daily.csv', (reply) => reply.split(/\r?\n/), pause, { Range: `bytes=${bytes}` });
  const header = (await lines('0-4999'))[0].split(',');
  const columns = Object.entries({ date: 'day', ...COLUMNS }).map(([name, title]) => [name, header.indexOf(title)] as const);
  if (columns.some(([, i]) => i < 0)) throw new Error('the file has other columns than expected');
  // A line has up to 810 characters. The first one of the piece is cut off.
  const rows = (await lines(`-${(dates.length + 2) * 1_000}`)).slice(1).map((line) => {
    const cells = line.split(',');
    return Object.fromEntries(columns.map(([name, i]) => [name, cells[i]])) as Record<'date' | keyof typeof COLUMNS, string>;
  });
  const wanted = new Set(dates);
  // The newest line has no blocks yet.
  return rows.filter(({ date, blocks }) => wanted.has(date) && blocks).flatMap(({ date, ...cells }) =>
    (Object.keys(COLUMNS) as (keyof typeof COLUMNS)[]).map((metric) => {
      // Amounts have all 8 decimals, so without the point they are satoshis. Zero is written as 0E-8.
      const isValid = metric.endsWith('Sats') ? /^\d+\.\d{8}$|^0E-8$/ : /^\d+$/;
      return { date, metric, value: isValid.test(cells[metric]) ? Number(cells[metric].replace('.', '')) : NaN, coverage: 1 };
    }),
  );
}

/** The fees of all transactions waiting for a block: hourly totals from one node, averaged over the day. */
async function fromJohoe(dates: string[], pause: number): Promise<TransactionsValue[]> {
  const values: TransactionsValue[] = [];
  // Replies about more than four days often break off on the way.
  for (let i = 0; i < dates.length; i += 4) {
    const piece = dates.slice(i, i + 4);
    const readings = await load(
      `https://johoe.jochen-hoenicke.de/queue/2/db.php?s=${startOf(piece[0])}&e=${startOf(piece.at(-1)!) + DAY - 1}&i=60`,
      // What is waiting, split by how much each transaction pays for its size: how many, how large, and their fees in satoshis.
      (reply): [seconds: number, counts: number[], sizes: number[], fees: number[]][] => JSON.parse(reply.slice(reply.indexOf('(') + 1, reply.lastIndexOf(')'))),
      pause,
    );
    const byDay = Map.groupBy(readings, ([seconds]) => dayOf(seconds));
    for (const date of piece) {
      const totals = (byDay.get(date) ?? []).map(([, counts, , fees]) => {
        const total = fees.reduce(add, 0);
        // Its oldest readings list no fees at all. No fees are only true while nothing is waiting.
        return total > 0 || counts.reduce(add, 0) === 0 ? total : NaN;
      });
      // With fewer than half of the hours, the node was off for too long to speak of an average day.
      if (totals.length < 12) continue;
      values.push({ date, metric: 'pendingFeesSats', value: totals.reduce(add, 0) / totals.length, coverage: Math.min(1, totals.length / 24) });
    }
  }
  return values;
}

interface Block {
  id: string;
  previousblockhash: string;
  mediantime: number;
  extras: { totalFees: number };
}

/** The fees and blocks of each day, added up block by block, newest first. As in the daily file, a block belongs to the day of its median time. */
async function fromMempoolSpace(dates: string[], pause: number): Promise<TransactionsValue[]> {
  const ask = <T>(path: string) => load(`https://mempool.space/api/v1/${path}`, (reply) => JSON.parse(reply) as T, pause);
  const [start, end] = [startOf(dates[0]), startOf(dates.at(-1)!) + DAY];
  const days = new Map(dates.map((date) => [date, { feesSats: 0, blocks: 0 }]));
  // The median time is about an hour behind, so three hours later there is a block of the next day.
  let { height } = await ask<{ height: number }>(`mining/blocks/timestamp/${end + 3 * 3_600}`);
  for (let above: Block | undefined; ; height -= 15) {
    const page = await ask<Block[]>(`blocks/${height}`);
    if (!page.length) throw new Error(`no blocks from ${height} down`);
    for (const block of page) {
      if (above ? block.id !== above.previousblockhash : block.mediantime < end) {
        throw new Error(above ? `the blocks around ${height} don’t follow each other` : `${dates.at(-1)} isn’t final yet`);
      }
      above = block;
      if (block.mediantime < start) {
        return [...days].flatMap(([date, sums]) =>
          Object.entries(sums).map(([metric, value]) => ({ date, metric: metric as InputName, value, coverage: 1 })));
      }
      const day = days.get(dayOf(block.mediantime));
      if (!day) continue;
      day.feesSats = add(day.feesSats, block.extras.totalFees);
      day.blocks += 1;
    }
  }
}

/** Adds new values and updates revised ones, in one transaction. */
export async function saveTransactions(db: D1Database, dataset: 'real' | 'synthetic', provider: string, values: readonly TransactionsValue[]): Promise<void> {
  await db
    .prepare(
      `INSERT INTO transactions_daily (dataset, date, metric, value, coverage, provider, retrieved_at)
       SELECT ?1, value ->> 'date', value ->> 'metric', value ->> 'value', value ->> 'coverage', ?2, ?3
       FROM json_each(?4) WHERE true
       ON CONFLICT (dataset, date, metric) DO UPDATE SET
         value = excluded.value, coverage = excluded.coverage,
         provider = excluded.provider, retrieved_at = excluded.retrieved_at`,
    )
    .bind(dataset, provider, new Date().toISOString(), JSON.stringify(values))
    .run();
}

/**
 * Saves the newest finished days and returns what it saved. If a source fails, the others are saved before
 * this throws, and the values it sent earlier stay as they were.
 */
export async function fetchTransactions(db: D1Database, count = DAYS, pause = 5_000): Promise<TransactionsValue[]> {
  const today = startOf(dayOf(Date.now() / 1_000));
  const dates = calendarDays(dayOf(today - count * DAY), dayOf(today - DAY));
  const fetched: TransactionsValue[] = [];
  const failures: string[] = [];
  const save = async (provider: string, wanted: string[], fetchDays: typeof fromJohoe) => {
    try {
      const values = await fetchDays(wanted, pause);
      if (!values.length) throw new Error('no finished days');
      const invalid = values.find(({ metric, value }) => !(metric === 'pendingFeesSats' ? Number.isFinite(value) : Number.isSafeInteger(value)));
      if (invalid) throw new Error(`invalid ${invalid.metric} for ${invalid.date}`);
      await saveTransactions(db, 'real', provider, values);
      fetched.push(...values);
    } catch (error) {
      failures.push(`${provider}: ${error instanceof Error ? error.message : error}`);
    }
  };
  await save('Bitcoin Visuals', dates, fromBitcoinVisuals);
  await save('Johoe’s Mempool Statistics', dates, fromJohoe);
  // The daily file is a day behind. Its missing days are added up from their blocks, but at most three, because a
  // day takes about 12 requests and Cloudflare's free plan allows 50 a run.
  const newest = fetched.findLast(({ metric }) => metric === 'blocks')?.date ?? '';
  const missing = dates.filter((date) => date > newest).slice(-3);
  if (missing.length) await save('mempool.space', missing, fromMempoolSpace);
  if (failures.length) throw new Error(`${failures.length} of 3 on-chain sources failed. ${failures.join('. ')}`);
  return fetched;
}

/** One line for the log about what a fetch saved. */
export function summariseTransactions(values: readonly TransactionsValue[]): string {
  const byDay = Map.groupBy(values, ({ date }) => date);
  const dates = [...byDay.keys()].sort();
  const incomplete = dates.filter((date) => byDay.get(date)!.length < INPUTS.length);
  return `Saved ${dates.length} on-chain days, ${dates[0]} to ${dates.at(-1)}.${incomplete.length ? ` Incomplete: ${incomplete.join(', ')}.` : ''}`;
}

/** Real values once there are any, as 'real' sorts before 'synthetic'. */
const DATASET = '(SELECT MIN(dataset) FROM transactions_daily)';

/** Grows with every change to a value, like `HOLDINGS_VERSION`. */
export const TRANSACTIONS_VERSION = `(SELECT count FROM data_changes WHERE table_name = 'transactions_daily')`;

const INPUTS: InputName[] = ['feesSats', 'blocks', 'pendingFeesSats'];
/** Older days also have values that nothing uses any more. */
const IS_INPUT = `metric IN (${INPUTS.map((name) => `'${name}'`).join(', ')})`;

/** The newest `count` days, what is stored of each input, and the version of the data they belong to. */
export async function readTransactions(
  db: D1Database,
  count: number,
): Promise<Pick<TransactionalDemand, 'dataset' | 'coverage'> & { days: TransactionsDay[]; version: number }> {
  const [days, stored, versions] = await db.batch([
    db
      .prepare(
        `SELECT date, MIN(coverage) AS coverage, ${INPUTS.map((name) => `MAX(value) FILTER (WHERE metric = '${name}') AS ${name}`).join(', ')}
         FROM transactions_daily
         WHERE dataset = ${DATASET} AND ${IS_INPUT} AND date > date((SELECT MAX(date) FROM transactions_daily WHERE dataset = ${DATASET}), ?)
         GROUP BY date ORDER BY date`,
      )
      .bind(`-${count} days`),
    db.prepare(
      `SELECT dataset, metric, json_group_array(DISTINCT provider) AS providers, MIN(date) AS firstDate, MAX(date) AS lastDate,
         COUNT(*) AS days, COUNT(*) FILTER (WHERE coverage < 1) AS partialDays, MAX(retrieved_at) AS retrievedAt
       FROM transactions_daily WHERE dataset = ${DATASET} AND ${IS_INPUT} GROUP BY metric`,
    ),
    db.prepare(`SELECT ${TRANSACTIONS_VERSION} AS version`),
  ]);
  const rows = stored.results as (Omit<InputCoverage, 'input' | 'providers'> & { dataset: 'real' | 'synthetic'; metric: InputName; providers: string })[];
  return {
    dataset: rows[0]?.dataset ?? null,
    coverage: INPUTS.map((input) => {
      const { providers = '[]', firstDate = null, lastDate = null, days = 0, partialDays = 0, retrievedAt = null } = rows.find((row) => row.metric === input) ?? {};
      return { input, providers: JSON.parse(providers), firstDate, lastDate, days, partialDays, retrievedAt };
    }),
    days: days.results as unknown as TransactionsDay[],
    version: (versions.results as { version: number }[])[0].version,
  };
}
