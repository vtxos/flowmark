import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { seedHoldings } from '../scripts/seed-holdings.ts';
import { parseCsv, seed } from '../scripts/seed.ts';
import { analyse, METHOD, PERIODS } from '../src/demand.ts';
import { call, countRows, env, getDemand } from './database.ts';
import { pseudoRandom, recordsFrom, rowsFrom, sessionRows, SESSIONS, toCsv, toHoldingsCsv, wander } from './fixtures.ts';

const PRIVATE_CSV = 'data/flowmark-etf-sessions.csv';
const HEADER = 'session_date,net_flow_usd';

test('CSV parsing keeps signed values and genuine zeroes, and accepts CRLF', () => {
  assert.deepEqual(parseCsv(`${HEADER}\r\n2024-01-02,-5\r\n2024-01-03,0\r\n2024-01-04,123400000\r\n`), [
    { date: '2024-01-02', dailyFlowUsd: -5 },
    { date: '2024-01-03', dailyFlowUsd: 0 },
    { date: '2024-01-04', dailyFlowUsd: 123_400_000 },
  ]);
});

for (const [name, body, expected] of [
  ['an impossible date', '2024-02-30,1', /Line 3: invalid date/],
  ['a non-ISO date', '01/02/2024,1', /Line 3: invalid date/],
  ['a duplicate date', '2024-01-02,1', /Line 3: duplicate date/],
  ['a missing amount', '2024-01-03,', /Line 3: missing amount/],
  ['a missing column', '2024-01-03', /Line 3: expected 2 columns/],
  ['a decimal amount', '2024-01-03,1.5', /Line 3: amount "1.5"/],
  ['a text amount', '2024-01-03,n/a', /Line 3: amount "n\/a"/],
  ['an exponent amount', '2024-01-03,1e6', /Line 3: amount "1e6"/],
  ['an amount beyond exact integers', '2024-01-03,9007199254740993', /Line 3: amount/],
] as const) {
  test(`seed rejects ${name} and writes nothing`, async () => {
    await assert.rejects(seed(env.DB, `${HEADER}\n2024-01-02,1\n${body}\n`), expected);
    assert.equal(await countRows(), 0);
  });
}

test('seed rejects a wrong header and an empty file', () => {
  assert.throws(() => parseCsv('date,amount\n2024-01-02,1\n'), /expected header/);
  assert.throws(() => parseCsv(`${HEADER}\n`), /No data rows/);
});

test('seeding dollar flows twice keeps 530 rows of whole-dollar integers', async () => {
  const csv = toCsv(rowsFrom(pseudoRandom(530)));
  await seed(env.DB, csv);
  await seed(env.DB, csv);
  assert.equal(await countRows(), 530);
  const { results } = await env.DB
    .prepare('SELECT DISTINCT typeof(net_flow_usd) AS type, source FROM etf_daily')
    .all();
  assert.deepEqual(results, [{ type: 'integer', source: 'Farside Investors' }]);
});

test('the endpoint returns the acceptance example from D1', async () => {
  await seedHoldings(env.DB, readFileSync('fixtures/acceptance-example.csv', 'utf8'));
  const { current, observations, ...rest } = await getDemand();
  const method = { version: 2, momentumWeight: 0.5, lookback: 252, leastForVolatility: 30, leastForPercentile: 202 };
  assert.deepEqual(rest, { period: 5, method, isSynthetic: true, usdSources: [] });
  assert.equal(observations.length, 11);
  assert.ok(current);
  assert.deepEqual([current.date, current.sources], ['2026-12-23', ['Synthetic acceptance example']]);
  assert.deepEqual(current.coverage, { status: 'complete', reported: 3, missing: [], added: [], closed: [] });
  assert.deepEqual([current.totalHoldingsBtc, current.estimatedNetFlowBtc], [805_000, -95_000]);
  assert.deepEqual(
    [current.demandRatePct, current.momentumPp, current.previousDemandRatePct].map((n) => n?.toFixed(2)),
    ['-10.56', '-0.56', '-10.00'],
  );
  assert.equal(current.interpretation, 'Accelerating proportional withdrawals');
  assert.deepEqual([current.percentile, current.unavailable.percentile?.code], [null, 'insufficient_history']);
  assert.deepEqual([current.adjustedRatePct, current.earlierMomentum, current.unavailable.adjustedRatePct], [
    null, 0, { code: 'insufficient_history', detail: 'Needs at least 30 of the 252 earlier momentum values, and only 0 are available.' },
  ]);
  assert.deepEqual([current.dailyFlowUsd, current.unavailable.dailyFlowUsd?.code], [null, 'missing_usd_flow']);
});

test('the endpoint returns the latest 252 sessions, calculated from full history', async () => {
  const records = recordsFrom({ AAA: wander(530), BBB: wander(530, 5_000) }, 'Issuer website');
  const flows = rowsFrom(pseudoRandom(530));
  await seedHoldings(env.DB, toHoldingsCsv(records.toReversed())); // File order must not matter.
  await seed(env.DB, toCsv(flows));
  const usd = new Map(flows.map((f) => [f.date, f.dailyFlowUsd]));
  for (const period of PERIODS) {
    const { current, observations } = analyse(sessionRows(records), usd, period);
    const body = await getDemand(`?period=${period}`);
    assert.deepEqual(body, {
      period,
      method: METHOD,
      isSynthetic: false,
      usdSources: [{ name: 'Farside Investors', url: 'https://farside.co.uk/bitcoin-etf-flow-all-data/' }],
      current,
      observations: observations.slice(-252),
    });
    assert.ok(body.observations.every((o) => !Object.keys(o.unavailable).length));
  }
  assert.deepEqual(await getDemand(), await getDemand('?period=5'));
});

test('an incomplete latest session is flagged while the gauge stays on the last complete one', async () => {
  await seedHoldings(env.DB, toHoldingsCsv(recordsFrom({ AAA: wander(12), BBB: [...wander(11), 'missing'] })));
  const { current, observations } = await getDemand();
  assert.equal(current?.date, SESSIONS[10]);
  assert.deepEqual([observations[11].date, observations[11].coverage.missing], [SESSIONS[11], ['BBB']]);
  assert.equal(observations[11].demandRatePct, null);
});

test('a fund that silently stopped reporting stays flagged beyond the displayed year', async () => {
  await seedHoldings(env.DB, toHoldingsCsv(recordsFrom({ AAA: wander(600), GONE: wander(50) })));
  const { current, observations } = await getDemand();
  assert.equal(current?.date, SESSIONS[49]);
  assert.ok(observations.every((o) => o.totalHoldingsBtc === null && o.coverage.missing[0] === 'GONE'));
});

test('an answer is reused until the data or the code changes', async (t) => {
  const run = (sql: string) => env.DB.prepare(sql).run();
  const isReused = async () => ((await getDemand()) as unknown) === 'stored';
  const code = env.CF_VERSION_METADATA;
  t.after(() => void (env.CF_VERSION_METADATA = code));
  await seedHoldings(env.DB, toHoldingsCsv(recordsFrom({ AAA: wander(12), BBB: wander(12, 5_000) })));

  const day = `session_date = '${SESSIONS[4]}'`;
  const changes: [string, () => unknown][] = [
    ['a revised balance', () => run('UPDATE fund_holdings SET closing_sats = closing_sats + 1 WHERE rowid = 3')],
    ['two balances that trade places', () => run(`UPDATE fund_holdings SET closing_sats =
      (SELECT SUM(closing_sats) FROM fund_holdings WHERE ${day}) - closing_sats WHERE ${day}`)],
    ['a missing balance', () => run(`UPDATE fund_holdings SET status = 'missing', closing_sats = NULL WHERE rowid = 5`)],
    ['a closed fund', () => run(`UPDATE fund_holdings SET status = 'closed' WHERE rowid = 5`)],
    ['a new dollar flow', () => seed(env.DB, toCsv(rowsFrom([1])))],
    ['a revised dollar flow', () => seed(env.DB, toCsv(rowsFrom([2])))],
    ['new code', () => (env.CF_VERSION_METADATA = { ...code, id: 'next-version' })],
  ];
  for (const [name, change] of changes) {
    await getDemand();
    await run(`UPDATE answers SET body = '"stored"'`);
    assert.ok(await isReused(), `before ${name}`);
    await change();
    assert.ok(!(await isReused()), name);
  }
  assert.equal(await countRows('answers'), 1);
});

test('an answer that can’t be stored is still given', async (t) => {
  await seedHoldings(env.DB, toHoldingsCsv(recordsFrom({ AAA: wander(12) })));
  const log = t.mock.method(console, 'error', () => {});
  await env.DB.prepare(`CREATE TRIGGER full BEFORE INSERT ON answers BEGIN SELECT RAISE(ABORT, 'full'); END`).run();
  assert.equal((await getDemand()).observations.length, 12);
  assert.equal(log.mock.callCount(), 1);
});

test('an unsupported period is rejected', async () => {
  for (const period of ['2', '0', '', '5.0', 'abc']) {
    assert.equal((await call(`/api/v1/etf-demand?period=${period}`)).status, 400, period);
  }
});

test('without holdings the endpoint returns nothing to show, even when dollar flows are loaded', async () => {
  const nothing = { period: 5, method: METHOD, isSynthetic: false, usdSources: [], current: null, observations: [] };
  assert.deepEqual(await getDemand(), nothing);
  await seed(env.DB, toCsv(rowsFrom([1, 2, 3, 4, 5, 6])));
  assert.deepEqual(await getDemand(), nothing);
});

test('other methods, unknown paths and database failures return JSON errors', async (t) => {
  const post = await call(undefined, 'POST');
  assert.deepEqual([post.status, post.headers.get('Allow')], [405, 'GET']);
  assert.equal((await call('/api/v1/other')).status, 404);

  t.mock.method(console, 'error', () => {});
  await env.DB.prepare('DROP TABLE fund_holdings').run();
  const failed = await call();
  assert.equal(failed.status, 500);
  assert.deepEqual(await failed.json(), { error: 'ETF demand data is unavailable' });
});

test('importer check: the endpoint adds up the private snapshot’s dollar flows', {
  skip: existsSync(PRIVATE_CSV) ? false : `${PRIVATE_CSV} not present`,
}, async () => {
  const csv = readFileSync(PRIVATE_CSV, 'utf8');
  const amounts = csv.trim().split('\n').slice(1).map((line) => Number(line.split(',')[1]));
  await seed(env.DB, csv);
  await seedHoldings(env.DB, readFileSync('fixtures/synthetic-holdings.csv', 'utf8')); // Supplies the sessions.
  for (const period of PERIODS) {
    const latest = (await getDemand(`?period=${period}`)).observations.at(-1);
    const total = amounts.slice(-period).reduce((sum, usd) => sum + usd, 0);
    assert.deepEqual([latest?.dailyFlowUsd, latest?.periodFlowUsd], [amounts.at(-1), total]);
  }
});
