import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beforeEach, test, type TestContext } from 'node:test';
import { syntheticValues as syntheticFutures } from '../scripts/seed-futures.ts';
import { parseHoldings, seedHoldings } from '../scripts/seed-holdings.ts';
import { syntheticValues as syntheticTransactions } from '../scripts/seed-transactions.ts';
import { PERIODS, type EtfDemand } from '../src/demand.ts';
import { NAMES, type DemandIndex, type Input, type Periods, type Reading } from '../src/demand-index.ts';
import { demoIndex } from '../src/demand-index-demo.ts';
import { pressureReadings, type FuturesDemand } from '../src/futures.ts';
import { readFutures, saveFutures } from '../src/futures-feed.ts';
import { saveHoldings } from '../src/holdings.ts';
import { feeReadings, PERIODS as ONCHAIN_PERIODS, type TransactionalDemand } from '../src/transactions.ts';
import { readTransactions, saveTransactions } from '../src/transactions-feed.ts';
import { call, countRows, env } from './database.ts';

/** A Wednesday, so the week that counts ended on Friday, December 18. */
const NOW = Date.parse('2026-12-23T12:00:00Z');
const USUAL: Periods = { etf: 5, futures: 5, onchain: 7 };
const ALL_PERIODS = PERIODS.flatMap((etf) => PERIODS.flatMap((futures) => ONCHAIN_PERIODS.map((onchain): Periods => ({ etf, futures, onchain }))));
const queryOf = ({ etf, futures, onchain }: Periods) => `?etfPeriod=${etf}&futuresPeriod=${futures}&onchainPeriod=${onchain}`;
const answerOf = async (path: string) => {
  const response = await call(path);
  assert.equal(response.status, 200, path);
  return (await response.json()) as unknown;
};
const getIndex = async (query = '') => (await answerOf(`/api/v1/demand-index${query}`)) as DemandIndex;

const holdings = parseHoldings(readFileSync('fixtures/synthetic-holdings.csv', 'utf8')).filter(({ date }) => date <= '2026-12-22');
const futures = syntheticFutures('2026-12-23');
const transactions = syntheticTransactions('2026-12-23');
/** The invented histories, stored as if they were real. */
const loadReal = async () => {
  await saveHoldings(env.DB, holdings.map((row) => ({ ...row, source: 'Test balances' })));
  await saveFutures(env.DB, 'real', 'Test futures', futures);
  await saveTransactions(env.DB, 'real', 'Test chain', transactions);
};
const loadDemo = {
  etf: () => saveHoldings(env.DB, holdings),
  futures: () => saveFutures(env.DB, 'synthetic', 'Synthetic demo', futures),
  onchain: () => saveTransactions(env.DB, 'synthetic', 'Synthetic demo', transactions),
};
beforeEach((t) => (t as TestContext).mock.timers.enable({ apis: ['Date'], now: NOW }));

test('the endpoint answers for all 27 combinations with the readings of the other three pages', async () => {
  await loadReal();
  /** The answers of another page by period. */
  const pageOf = async <Page>(name: string, periods: readonly number[]) =>
    new Map(await Promise.all(periods.map(async (period) => [period, (await answerOf(`/api/v1/${name}?period=${period}`)) as Page] as const)));
  const etfPage = await pageOf<EtfDemand>('etf-demand', PERIODS);
  const futuresPage = await pageOf<FuturesDemand>('futures-demand', PERIODS);
  const onchainPage = await pageOf<TransactionalDemand>('transactional-demand', ONCHAIN_PERIODS);
  const on = <Day extends { date: string }>(page: { observations: Day[] } | undefined, date: string) => page!.observations.find((day) => day.date === date)!;
  /** Every step to the adjusted reading is the page's own number, and so is what each was calibrated from. The two daily histories leave some steps out. */
  const checkSteps = (input: Input, day: object, count: number) => {
    const { unavailable, ...steps } = input.adjustment!;
    assert.deepEqual([Object.keys(steps).length, unavailable], [count, {}], input.name);
    for (const [step, value] of Object.entries(steps)) assert.deepEqual(value, day[step as keyof typeof day], step);
  };
  const [contracts, chain] = [(await readFutures(env.DB, 9_999)).days, (await readTransactions(env.DB, 9_999)).days];
  const detailOn = <Day extends object>({ days, detail }: { days: readonly { date: string }[]; detail: (i: number) => Day }, date: string) => detail(days.findIndex((day) => day.date === date));
  for (const periods of ALL_PERIODS) {
    const answer = await getIndex(queryOf(periods));
    assert.deepEqual([answer.dataMode, answer.methodologyVersion, answer.periods, answer.weekEnding, answer.previousWeekEnding, answer.newestWeek], ['real', 4, periods, '2026-12-18', '2026-12-11', null]);
    const [etf, taker, onchain] = answer.inputs;
    assert.deepEqual(answer.inputs.map((input) => [input.name, input.weight, input.sources]), [['etf', 1 / 3, ['Test balances']], ['futures', 1 / 3, ['Test futures']], ['onchain', 1 / 3, ['Test chain']]]);
    // All readings, scores and marks are the same as on the pages.
    const [session, day, block] = [on(etfPage.get(periods.etf), etf.endDate), on(futuresPage.get(periods.futures), taker.endDate), on(onchainPage.get(periods.onchain), onchain.endDate)];
    assert.deepEqual([etf.value, etf.score, etf.history], [session.demandRatePct, session.adjustedPercentile, { available: session.earlierAdjusted, full: 252 }]);
    const [daySteps, blockSteps] = [detailOn(pressureReadings(contracts, periods.futures), taker.endDate), detailOn(feeReadings(chain, periods.onchain), onchain.endDate)];
    assert.deepEqual([taker.value, taker.score, taker.history], [day.logImbalance, day.adjustedPercentile, { available: daySteps.earlierAdjusted, full: 365 }]);
    assert.deepEqual([onchain.value, onchain.score, onchain.history], [block.feesPerBlock, block.score, { available: blockSteps.earlierAdjusted, full: 365 }]);
    assert.deepEqual([etf.isProvisional, taker.isProvisional, onchain.isProvisional], [session.provisional, day.provisional, block.provisional].map((list) => list.some((name) => /percentile|score/i.test(name))));
    checkSteps(etf, session, 7);
    checkSteps(taker, { ...daySteps, ...day }, 12);
    checkSteps(onchain, { ...blockSteps, ...block }, 14);
    const lastWeek = '2026-12-11';
    assert.deepEqual(answer.inputs.map((input) => input.previousScore), [on(etfPage.get(periods.etf), lastWeek).adjustedPercentile, on(futuresPage.get(periods.futures), lastWeek).adjustedPercentile, on(onchainPage.get(periods.onchain), lastWeek).score]);
    assert.ok(Math.abs(answer.score! - (etf.score! + taker.score! + onchain.score!) / 3) < 1e-9);
  }
  // Each input is worked out once for all combinations.
  assert.equal(await countRows('index_inputs'), 9);
});

test('left out parameters mean 5D, 5D and 7D, and the answer names the periods it used', async () => {
  await loadReal();
  const usual = await getIndex(queryOf(USUAL));
  assert.deepEqual(await getIndex(), usual);
  assert.deepEqual(await getIndex('?onchainPeriod=7'), usual);
  assert.deepEqual((await getIndex('?futuresPeriod=20')).periods, { ...USUAL, futures: 20 });
  assert.deepEqual((await getIndex('?onchainPeriod=30&etfPeriod=1')).periods, { etf: 1, futures: 5, onchain: 30 });
  const { headers } = await call('/api/v1/demand-index');
  assert.deepEqual([headers.get('Content-Type'), headers.get('Cache-Control')], ['application/json', 'no-store']);
});

test('every other parameter, value or method is refused', async () => {
  const only = 'Only etfPeriod, futuresPeriod, onchainPeriod are accepted, each at most once';
  for (const [query, error] of [
    ...['etfScore=100', 'score=70', 'weight=1', 'etfWeight=0.5', 'period=5', 'range=1Y', 'date=2026-12-18', 'weekEnding=2026-12-18', 'mode=demo', 'demo=1', 'etfperiod=5', 'constructor=1', '=5',
      'etfPeriod=5&score=70', 'etfPeriod=5&etfPeriod=5', 'onchainPeriod=1&etfPeriod=1&onchainPeriod=7'].map((query) => [query, only]),
    ...['etfPeriod=', 'etfPeriod=7', 'etfPeriod=05', 'etfPeriod=5.0', 'etfPeriod=%205', 'etfPeriod=5D', 'etfPeriod=-1'].map((query) => [query, 'etfPeriod must be one of 1, 5, 20']),
    ['futuresPeriod=30', 'futuresPeriod must be one of 1, 5, 20'],
    ['onchainPeriod=5', 'onchainPeriod must be one of 1, 7, 30'],
    ['etfPeriod=1&onchainPeriod=20', 'onchainPeriod must be one of 1, 7, 30'],
  ]) {
    const response = await call(`/api/v1/demand-index?${query}`);
    assert.deepEqual([response.status, await response.json()], [400, { error }], query);
  }
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const response = await call('/api/v1/demand-index', method);
    assert.deepEqual([response.status, response.headers.get('Allow')], [405, 'GET']);
  }
  assert.equal(await countRows('index_inputs'), 0);
  // The older endpoints still ignore what they don't know and use the first of repeated values.
  assert.equal(((await answerOf('/api/v1/futures-demand?period=1&period=20&score=70')) as FuturesDemand).period, 1);
  assert.equal(((await answerOf('/api/v1/etf-demand?period=1&range=1Y')) as EtfDemand).period, 1);
});

test('what is worked out for an input is reused until its own data, the week or the code changes', async (t) => {
  const code = env.CF_VERSION_METADATA;
  t.after(() => void (env.CF_VERSION_METADATA = code));
  await loadReal();
  /** Which inputs an answer works out again. What is stored already gets a mark. */
  const renewedFor = async (query = '') => {
    await env.DB.prepare(`UPDATE index_inputs SET body = replace(body, '"sources":["Test', '"sources":["Stored')`).run();
    return (await getIndex(query)).inputs.filter(({ sources }) => !sources[0].startsWith('Stored')).map(({ name }) => name);
  };
  assert.deepEqual([await renewedFor(), await renewedFor()], [NAMES, []]);
  assert.deepEqual([await renewedFor('?etfPeriod=1'), await renewedFor('?futuresPeriod=1'), await renewedFor('?onchainPeriod=1')], [['etf'], ['futures'], ['onchain']]);
  assert.deepEqual(await renewedFor('?etfPeriod=1&futuresPeriod=1&onchainPeriod=1'), []);
  for (const [name, change, renewed] of [
    ['an ETF import', () => saveHoldings(env.DB, [{ ...holdings.at(-1)!, source: 'Test balances', closingSats: 1 }]), ['etf']],
    ['a futures import', () => (t.mock.timers.tick(1), saveFutures(env.DB, 'real', 'Test futures', futures.slice(-5))), ['futures']],
    ['an on-chain import', () => (t.mock.timers.tick(1), saveTransactions(env.DB, 'real', 'Test chain', transactions.slice(-5))), ['onchain']],
    ['a new week', () => t.mock.timers.setTime(Date.parse('2026-12-26T00:00:00Z')), NAMES],
    ['new code', () => (env.CF_VERSION_METADATA = { ...code, id: 'next-version' }), NAMES],
    // The days up to the end of the week change nothing.
    ['six more days', () => t.mock.timers.setTime(Date.parse('2027-01-01T23:59:59Z')), []],
  ] as [string, () => unknown, string[]][]) {
    await change();
    assert.deepEqual([await renewedFor(), await renewedFor()], [renewed, []], name);
  }
  assert.equal(await countRows('index_inputs'), 6);

  const log = t.mock.method(console, 'error', () => {});
  await env.DB.prepare(`CREATE TRIGGER full BEFORE INSERT ON index_inputs BEGIN SELECT RAISE(ABORT, 'full'); END`).run();
  assert.deepEqual([(await getIndex('?futuresPeriod=20')).periods.futures, log.mock.callCount()], [20, 1]);
});

test('the database counts every new, changed and deleted row of data', async () => {
  await loadReal();
  await env.DB.prepare(`INSERT INTO etf_daily VALUES ('2026-12-21', 1, 'Test')`).run();
  const counts = async () => Object.fromEntries(await env.DB.prepare('SELECT table_name, count FROM data_changes').raw<[string, number]>());
  const rows = { etf_daily: 1, fund_holdings: holdings.length, futures_daily: futures.length, transactions_daily: transactions.length };
  const times = (n: number) => Object.fromEntries(Object.entries(rows).map(([table, count]) => [table, n * count]));
  assert.deepEqual(await counts(), rows);
  for (const [table, column] of [['etf_daily', 'source'], ['fund_holdings', 'source'], ['futures_daily', 'provider'], ['transactions_daily', 'provider']]) {
    await env.DB.prepare(`UPDATE ${table} SET ${column} = 'Test'`).run();
  }
  assert.deepEqual(await counts(), times(2));
  for (const table of Object.keys(rows)) await env.DB.prepare(`DELETE FROM ${table}`).run();
  assert.deepEqual(await counts(), times(3));
});

test('checking a finished answer reads a few rows, however much data there is', async (t) => {
  await loadReal();
  const db = env.DB;
  t.after(() => void (env.DB = db));
  for (const name of ['etf-demand', 'futures-demand', 'transactional-demand', 'demand-index']) {
    env.DB = db;
    const first = await answerOf(`/api/v1/${name}`);
    const checks: D1PreparedStatement[] = [];
    // Working out the answer again would need more than this one statement. The index has one for each input.
    env.DB = { prepare: (sql: string) => ({ bind: (...values: unknown[]) => checks[checks.push(db.prepare(sql).bind(...values)) - 1] }) } as unknown as D1Database;
    assert.deepEqual(await answerOf(`/api/v1/${name}`), first);
    assert.equal(checks.length, name === 'demand-index' ? 3 : 1);
    for (const check of checks) {
      const { results, meta } = await check.all();
      assert.equal(results.length, 1);
      assert.ok(meta.rows_read > 0 && meta.rows_read < 10, `${name} reads ${meta.rows_read} rows`);
    }
  }
});

test('demo data shows the example, but not next to any real data', async () => {
  for (const load of Object.values(loadDemo)) {
    await load();
    assert.deepEqual(await getIndex(), demoIndex(USUAL));
  }
  assert.deepEqual(await getIndex('?etfPeriod=1'), demoIndex({ ...USUAL, etf: 1 }));

  await saveFutures(env.DB, 'real', 'Test futures', futures);
  const mixed = await getIndex();
  assert.deepEqual([mixed.dataMode, mixed.score, mixed.inputs.map(({ score, sources }) => [typeof score, sources])], ['real', null, [['object', []], ['number', ['Test futures']], ['object', []]]]);
  assert.deepEqual(['etf', 'onchain'].map((name) => mixed.inputs.find((input) => input.name === name)!.unavailable.score!.code), ['demo_data', 'demo_data']);
});

test('the local demo shows the example whatever is stored, without asking the database', async (t) => {
  const own = env as Env & { DEMO?: string };
  const db = env.DB;
  t.after(() => {
    env.DB = db;
    delete own.DEMO;
  });
  await loadReal();
  assert.equal((await getIndex()).dataMode, 'real');
  own.DEMO = '1';
  assert.equal(((await answerOf('/api/v1/etf-demand')) as EtfDemand).isSynthetic, false); // The other pages keep their data.
  env.DB = { prepare: () => assert.fail('the example asked the database') } as unknown as D1Database;
  for (const periods of ALL_PERIODS) assert.deepEqual(await getIndex(queryOf(periods)), demoIndex(periods));
  assert.equal((await call('/api/v1/demand-index?score=70')).status, 400);
});

test('without data there is no score and no example, and a database failure is a JSON error', async (t) => {
  const empty = await getIndex();
  assert.deepEqual([empty.dataMode, empty.weekEnding, empty.score, empty.label, empty.change], ['real', '2026-12-18', null, null, null]);
  assert.deepEqual(empty.inputs.map(({ name, value, score, history }) => [name, value, score, history.available]), NAMES.map((name) => [name, null, null, 0]));
  t.mock.method(console, 'error', () => {});
  await env.DB.prepare('DROP TABLE index_inputs').run();
  const failed = await call('/api/v1/demand-index');
  assert.deepEqual([failed.status, await failed.json()], [500, { error: 'Bitcoin Demand Index data is unavailable' }]);
  assert.deepEqual(await Promise.all(['etf-demand', 'futures-demand', 'transactional-demand'].map(async (name) => (await call(`/api/v1/${name}`)).status)), [200, 200, 200]);
});

test('enough days are read for the oldest week that can be shown and the one before it', async (t) => {
  // The last finished week ended on January 1, and the other two inputs already have six days more.
  t.mock.timers.setTime(Date.parse('2027-01-08T00:30:00Z'));
  await saveHoldings(env.DB, holdings.filter(({ date }) => date <= '2026-12-04').map((row) => ({ ...row, source: 'Test balances' })));
  await saveFutures(env.DB, 'real', 'Test futures', syntheticFutures('2027-01-08'));
  await saveTransactions(env.DB, 'real', 'Test chain', syntheticTransactions('2027-01-08'));
  const pageScores = async (name: string, periods: readonly number[], score: string) =>
    new Map(await Promise.all(periods.map(async (period) => {
      const { observations } = (await answerOf(`/api/v1/${name}?period=${period}&range=1Y`)) as { observations: Record<string, unknown>[] };
      return [period, observations.find((day) => day.date === '2026-11-27')![score]] as const;
    })));
  const futuresScores = await pageScores('futures-demand', PERIODS, 'adjustedPercentile');
  const onchainScores = await pageScores('transactional-demand', ONCHAIN_PERIODS, 'score');
  for (const periods of ALL_PERIODS) {
    const { weekEnding, newestWeek, score, change, inputs } = await getIndex(queryOf(periods));
    assert.deepEqual([weekEnding, newestWeek!.weekEnding, typeof score, typeof change], ['2026-12-04', '2027-01-01', 'number', 'number'], queryOf(periods));
    // The week before it is ranked as if all days had been read, as the pages read more of them.
    assert.deepEqual(inputs.slice(1).map((input) => [input.isProvisional, input.previousScore]), [[false, futuresScores.get(periods.futures)], [false, onchainScores.get(periods.onchain)]]);
  }
  const { results } = await env.DB.prepare(`SELECT body FROM index_inputs WHERE input != 'etf'`).all<{ body: string }>();
  assert.deepEqual(results.map(({ body }) => (JSON.parse(body) as { weeks: Reading[] }).weeks[5].isProvisional), Array(6).fill(false));
});

test('new ETF balances complete the newest week, which the older one gives way to', async () => {
  await loadReal();
  await env.DB.prepare(`DELETE FROM fund_holdings WHERE session_date > '2026-12-17'`).run();
  const older = await getIndex();
  assert.deepEqual([older.weekEnding, typeof older.score, older.newestWeek], [
    '2026-12-11', 'number',
    { weekEnding: '2026-12-18', unavailable: { code: 'missing_score', detail: 'Still waiting for the ETF balances of 2026-12-18.' } },
  ]);
  await seedHoldings(env.DB, readFileSync('fixtures/synthetic-holdings.csv', 'utf8').replaceAll('Synthetic demo data', 'Test balances'));
  const newest = await getIndex();
  assert.deepEqual([newest.weekEnding, typeof newest.score, newest.previousScore, newest.newestWeek], ['2026-12-18', 'number', older.score, null]);
});
