import { analyse, isSynthetic, METHOD as ETF_METHOD, PERIODS, type EtfDemand, type Period, type SessionRow } from './demand.ts';
import { analyseDemandIndex, latestFriday, NAMES, weeksOf, type InputName, type Periods, type Reading, type StoredInputs } from './demand-index.ts';
import { demoIndex } from './demand-index-demo.ts';
import { analyseFutures, daysFor as futuresDaysFor, expectedDate as expectedFuturesDate, METHOD as FUTURES_METHOD, type FuturesDemand } from './futures.ts';
import { fetchFutures, FUTURES_VERSION, readFutures, summariseFutures } from './futures-feed.ts';
import { fetchHoldings, HOLDINGS_VERSION, readHoldings, SESSION_ROWS, summarise, USD_SOURCE } from './holdings.ts';
import { RANGES, type Range } from './series.ts';
import {
  analyseTransactions,
  daysFor as transactionsDaysFor,
  expectedDate as expectedTransactionsDate,
  METHOD as TRANSACTIONS_METHOD,
  PERIODS as TRANSACTIONS_PERIODS,
  type Period as TransactionsPeriod,
  type TransactionalDemand,
} from './transactions.ts';
import { fetchTransactions, readTransactions, summariseTransactions, TRANSACTIONS_VERSION } from './transactions-feed.ts';

const DISPLAYED = 252;

/**
 * An answer as JSON text. Working it out can take more than the 10 ms of CPU that Cloudflare's free plan allows per
 * request, so it is stored, and only worked out again when the code, the data or what is `due` changes. `workOut` says
 * which version of the data it used.
 */
async function answered(
  { DB: db, CF_VERSION_METADATA: code }: Env,
  table: 'answers' | 'futures_answers' | 'transactions_answers' | 'index_inputs',
  key: Record<string, string | number>,
  due: string,
  dataVersion: string,
  workOut: (db: D1Database) => Promise<{ version: number | string; answer: object }>,
): Promise<string> {
  const [columns, values] = [Object.keys(key), Object.values(key)];
  const stored = await db
    .prepare(`SELECT body FROM ${table} WHERE ${columns.map((column) => `${column} = ?`).join(' AND ')} AND version = ? || ' ' || ${dataVersion}`)
    .bind(...values, `${code.id} ${due}`)
    .first<string>('body');
  if (stored) return stored;

  const { version, answer } = await workOut(db);
  const body = JSON.stringify(answer);
  await db
    .prepare(`INSERT OR REPLACE INTO ${table} (${columns.join(', ')}, version, body) VALUES (${columns.map(() => '?').join(', ')}, ?, ?)`)
    .bind(...values, `${code.id} ${due} ${version}`, body)
    .run()
    // An answer that can't be stored is still a good answer.
    .catch((error: unknown) => console.error('The answer could not be stored', error));
  return body;
}

const etfDemand = (env: Env, period: Period) =>
  answered(env, 'answers', { period }, '', HOLDINGS_VERSION, async (db) => {
    // A batch is one transaction, so the version belongs to exactly these sessions and flows.
    const [sessions, flows, [{ version }]] = (
      await db.batch([
        db.prepare(SESSION_ROWS),
        db.prepare(
          `SELECT session_date AS date, net_flow_usd AS usd FROM etf_daily
           WHERE session_date BETWEEN (SELECT MIN(session_date) FROM fund_holdings) AND (SELECT MAX(session_date) FROM fund_holdings)
           ORDER BY session_date`,
        ),
        db.prepare(`SELECT ${HOLDINGS_VERSION} AS version`),
      ])
    ).map(({ results }) => results) as [SessionRow[], { date: string; usd: number }[], [{ version: number }]];

    // ponytail: works out every session, about 250 a year. If that ever fails, limit it to the 797 sessions the page
    // can need, but carry over which funds were expected before them, or a fund that went silent would vanish.
    const { current, observations } = analyse(sessions, new Map(flows.map((f) => [f.date, f.usd])), period, DISPLAYED);
    const answer: EtfDemand = {
      period,
      method: ETF_METHOD,
      isSynthetic: observations.some((o) => o.sources.some(isSynthetic)),
      usdSources: flows.length ? [USD_SOURCE] : [],
      current,
      observations,
    };
    return { version, answer };
  });

// These two always read enough for the longest range, so that the range never changes the current values.
const futuresDemand = (env: Env, period: Period, range: Range) => {
  const expectedDate = expectedFuturesDate(Date.now());
  return answered(env, 'futures_answers', { period, chart_range: range }, expectedDate, FUTURES_VERSION, async (db) => {
    const { dataset, feeds, days, version } = await readFutures(db, futuresDaysFor(RANGES['1Y'], period));
    const answer: FuturesDemand = { period, range, dataset, method: FUTURES_METHOD, expectedDate, feeds, ...analyseFutures(days, period, RANGES[range]) };
    return { version, answer };
  });
};
const transactionalDemand = (env: Env, period: TransactionsPeriod, range: Range) => {
  const expectedDate = expectedTransactionsDate(Date.now());
  return answered(env, 'transactions_answers', { period, chart_range: range }, expectedDate, TRANSACTIONS_VERSION, async (db) => {
    const { dataset, coverage, days, version } = await readTransactions(db, transactionsDaysFor(RANGES['1Y'], period));
    const answer: TransactionalDemand = { period, range, dataset, method: TRANSACTIONS_METHOD, expectedDate, coverage, ...analyseTransactions(days, period, RANGES[range]) };
    return { version, answer };
  });
};

/** The newest day can be six days after the last Friday, and the oldest week the index can need ends five weeks before it. */
const INDEX_DAYS = 6 + 5 * 7 + 1;
/** How the index reads each input, and the version of its data. */
const INPUTS: { [Name in InputName]: { dataVersion: string; read(db: D1Database, period: Periods[Name]): Promise<StoredInputs[Name] & { version: number }> } } = {
  etf: { dataVersion: HOLDINGS_VERSION, read: readHoldings },
  futures: {
    dataVersion: FUTURES_VERSION,
    async read(db, period) {
      const { dataset, feeds, days, version } = await readFutures(db, futuresDaysFor(INDEX_DAYS, period));
      return { dataset, sources: [...new Set(feeds.flatMap(({ provider }) => provider ?? []))], rows: days, version };
    },
  },
  onchain: {
    dataVersion: TRANSACTIONS_VERSION,
    async read(db, period) {
      const { dataset, coverage, days, version } = await readTransactions(db, transactionsDaysFor(INDEX_DAYS, period));
      return { dataset, sources: [...new Set(coverage.flatMap(({ providers }) => providers))], rows: days, version };
    },
  },
};
/** What the index needs of one input. */
interface InputAnswer {
  dataset: StoredInputs[InputName]['dataset'];
  weeks: Reading[];
}
const inputAnswer = <Name extends InputName>(env: Env, name: Name, period: Periods[Name], friday: string) =>
  answered(env, 'index_inputs', { input: name, period }, friday, INPUTS[name].dataVersion, async (db) => {
    const stored = await INPUTS[name].read(db, period);
    const answer: InputAnswer = { dataset: stored.dataset, weeks: weeksOf(name, stored, period, friday) };
    return { version: stored.version, answer };
  });
/**
 * Gives one input an invocation of its own. The free plan's 10 ms of CPU are for each invocation, and all three inputs together
 * can take longer. Only this Worker can call it, through `ctx.exports`.
 */
export const indexInput = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const [name, period, friday] = await request.json<[InputName, Periods[InputName], string]>();
    return new Response(await inputAnswer(env, name, period, friday));
  },
};

/** `npm run demo` sets DEMO, and then the example needs no data at all. */
async function demandIndex(env: Env & { DEMO?: string }, etf: Period, futures: Period, onchain: TransactionsPeriod, ctx: ExecutionContext): Promise<string> {
  const periods = { etf, futures, onchain };
  if (env.DEMO) return JSON.stringify(demoIndex(periods));
  const friday = latestFriday(Date.now());
  const inputs = await Promise.all(
    NAMES.map(async (name) => {
      const body = JSON.stringify([name, periods[name], friday]);
      return (await ctx.exports.indexInput.fetch('https://flowmark/', { method: 'POST', body })).json<InputAnswer>();
    }),
  );
  const datasets = inputs.map(({ dataset }) => dataset);
  // Demo data gives the example, but only as long as there is no real data at all.
  const isDemo = datasets.includes('synthetic') && !datasets.includes('real');
  const weeks = Object.fromEntries(NAMES.map((name, i) => [name, inputs[i].weeks])) as Record<InputName, Reading[]>;
  return JSON.stringify(isDemo ? demoIndex(periods) : analyseDemandIndex(weeks, periods, friday));
}

/** The scheduled imports, by the exact text of their schedule in wrangler.jsonc. */
const JOBS: Record<string, (env: Env) => Promise<string>> = {
  '0 6 * * *': async (env) => summarise(await fetchHoldings(env.DB, env.CRYPTOQUANT_API_KEY)),
  '0 1 * * *': async (env) => summariseFutures(await fetchFutures(env.DB, env.CRYPTOQUANT_API_KEY)),
  '0 3 * * *': async (env) => summariseTransactions(await fetchTransactions(env.DB)),
};

interface Route {
  name: string;
  /** What each parameter accepts, and what counts when it is left out. */
  parameters: Record<string, [allowed: readonly (string | number)[], usual: string | number]>;
  /** Whether it refuses other parameters and repeated ones. The older endpoints ignore them. */
  isStrict?: boolean;
  /** Gets the values in the order of `parameters`, and then the context. */
  answer(env: Env, ...values: (string | number | ExecutionContext)[]): Promise<string>;
}
const range: Route['parameters'][string] = [Object.keys(RANGES), '3M'];
const ROUTES: Record<string, Route> = {
  '/api/v1/etf-demand': { name: 'ETF demand', parameters: { period: [PERIODS, 5] }, answer: etfDemand },
  '/api/v1/futures-demand': { name: 'Futures', parameters: { period: [PERIODS, 5], range }, answer: futuresDemand },
  '/api/v1/transactional-demand': { name: 'On-chain', parameters: { period: [TRANSACTIONS_PERIODS, 7], range }, answer: transactionalDemand },
  '/api/v1/demand-index': {
    name: 'Bitcoin Demand Index',
    parameters: { etfPeriod: [PERIODS, 5], futuresPeriod: [PERIODS, 5], onchainPeriod: [TRANSACTIONS_PERIODS, 7] },
    isStrict: true,
    answer: demandIndex,
  },
};

const badRequest = (error: string) => Response.json({ error }, { status: 400 });

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    const route = ROUTES[pathname];
    if (!route) return Response.json({ error: 'Not found' }, { status: 404 });
    if (request.method !== 'GET') {
      return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { Allow: 'GET' } });
    }
    const names = Object.keys(route.parameters);
    const given = [...searchParams.keys()];
    if (route.isStrict && given.some((name, i) => !names.includes(name) || given.indexOf(name) < i)) {
      return badRequest(`Only ${names.join(', ')} are accepted, each at most once`);
    }
    const values: (string | number)[] = [];
    for (const [name, [allowed, usual]] of Object.entries(route.parameters)) {
      const requested = searchParams.get(name) ?? String(usual);
      const value = allowed.find((option) => String(option) === requested);
      if (value === undefined) return badRequest(`${name} must be one of ${allowed.join(', ')}`);
      values.push(value);
    }
    try {
      return new Response(await route.answer(env, ...values, ctx), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      });
    } catch (error) {
      console.error(`${pathname} failed`, error);
      return Response.json({ error: `${route.name} data is unavailable` }, { status: 500 });
    }
  },

  /** When an import throws, Cloudflare lists the run as failed. */
  async scheduled({ cron }: ScheduledController, env: Env): Promise<void> {
    const job = JOBS[cron];
    if (!job) throw new Error(`No import belongs to the schedule "${cron}"`);
    console.log(await job(env));
  },
};
