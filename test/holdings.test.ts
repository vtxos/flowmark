import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseHoldings, seedHoldings } from '../scripts/seed-holdings.ts';
import { countRows, env, getDemand } from './database.ts';
import { recordsFrom, SESSIONS, toHoldingsCsv, wander } from './fixtures.ts';

const REAL = 'Issuer website';
const HEADER = 'session_date,fund_id,closing_btc,net_flow_btc,net_flow_usd,aum_usd,status,source';
const csv = (...lines: string[]) => [HEADER, ...lines].join('\n') + '\n';
const stored = async () =>
  (await env.DB
    .prepare(
      `SELECT session_date, fund_id, status, closing_sats, reported_flow_sats, reported_flow_usd, aum_usd, source
       FROM fund_holdings ORDER BY session_date, fund_id`,
    )
    .raw()) as unknown[][];

test('stores exact satoshis, and keeps reported flows apart from balances', async () => {
  await seedHoldings(
    env.DB,
    csv(
      `2024-01-02,AAA,1234567.12345678,-0.1,-4500000,55000000000,reported,${REAL}`,
      `2024-01-02,BBB,0.00000001,,,,reported,${REAL}`,
      `2024-01-02,CCC,0,,,,reported,${REAL}`,
      `2024-01-02,DDD,,2.5,,,missing,${REAL}`,
      `2024-01-02,EEE,,,,,closed,${REAL}`,
    ).replaceAll('\n', '\r\n'),
  );
  assert.deepEqual(await stored(), [
    ['2024-01-02', 'AAA', 'reported', 123_456_712_345_678, -10_000_000, -4_500_000, 55_000_000_000, REAL],
    ['2024-01-02', 'BBB', 'reported', 1, null, null, null, REAL],
    ['2024-01-02', 'CCC', 'reported', 0, null, null, null, REAL],
    ['2024-01-02', 'DDD', 'missing', null, 250_000_000, null, null, REAL],
    ['2024-01-02', 'EEE', 'closed', null, null, null, null, REAL],
  ]);
  const { results } = await env.DB
    .prepare('SELECT DISTINCT typeof(closing_sats) AS type FROM fund_holdings ORDER BY type')
    .all();
  assert.deepEqual(results, [{ type: 'integer' }, { type: 'null' }]);
});

for (const [name, line, expected] of [
  ['an impossible date', `2024-02-30,AAA,1,,,,reported,${REAL}`, /Line 3: invalid date/],
  ['a weekend', `2024-01-06,AAA,1,,,,reported,${REAL}`, /Line 3: 2024-01-06 is not a U.S. trading session/],
  ['a market holiday', `2024-07-04,AAA,1,,,,reported,${REAL}`, /Line 3: 2024-07-04 is not a U.S. trading session/],
  ['a duplicate record', `2024-01-02,AAA,2,,,,reported,${REAL}`, /Line 3: duplicate record for AAA on 2024-01-02/],
  ['a malformed fund ID', `2024-01-03,a b,1,,,,reported,${REAL}`, /Line 3: invalid fund ID "a b"/],
  ['a missing column', `2024-01-03,AAA,1,,,reported,${REAL}`, /Line 3: expected 8 columns, found 7/],
  ['a balance with thousands separators', `2024-01-03,AAA,"1,000",,,,reported,${REAL}`, /Line 3: expected 8 columns, found 9/],
  ['a blank reported balance', `2024-01-03,AAA,,,,,reported,${REAL}`, /Line 3: a reported record needs a closing balance/],
  ['a balance on a missing record', `2024-01-03,AAA,0,,,,missing,${REAL}`, /Line 3: a missing record can't have a closing balance/],
  ['a negative balance', `2024-01-03,AAA,-1,,,,reported,${REAL}`, /Line 3: invalid closing_btc "-1"/],
  ['fractions of a satoshi', `2024-01-03,AAA,1.123456789,,,,reported,${REAL}`, /Line 3: invalid closing_btc/],
  ['an exponent', `2024-01-03,AAA,1e5,,,,reported,${REAL}`, /Line 3: invalid closing_btc "1e5"/],
  ['an unsafe amount', `2024-01-03,AAA,99999999999,,,,reported,${REAL}`, /Line 3: invalid closing_btc/],
  ['fractional dollars', `2024-01-03,AAA,1,,1.5,,reported,${REAL}`, /Line 3: invalid net_flow_usd "1.5"/],
  ['negative assets', `2024-01-03,AAA,1,,,-1,reported,${REAL}`, /Line 3: invalid aum_usd "-1"/],
  ['an unknown status', `2024-01-03,AAA,1,,,,final,${REAL}`, /Line 3: unknown status "final"/],
  ['a missing source', '2024-01-03,AAA,1,,,,reported, ', /Line 3: missing source/],
  ['mixed real and synthetic rows', '2024-01-03,AAA,1,,,,reported,Synthetic demo data', /mixes synthetic and real/],
] as const) {
  test(`rejects ${name} and writes nothing`, async () => {
    await assert.rejects(seedHoldings(env.DB, csv(`2024-01-02,AAA,1,,,,reported,${REAL}`, line)), expected);
    assert.equal(await countRows('fund_holdings'), 0);
  });
}

test('rejects a wrong header and an empty file', () => {
  assert.throws(() => parseHoldings('date,fund\n2024-01-02,AAA\n'), /Line 1: expected header/);
  assert.throws(() => parseHoldings(csv()), /No data rows/);
});

test('a stray space can’t hide a synthetic label', async () => {
  await seedHoldings(env.DB, csv('2024-01-02,AAA,1,,,,reported, Synthetic demo data'));
  assert.equal((await getDemand()).isSynthetic, true);
});

test('importing the same file twice changes nothing', async () => {
  const file = toHoldingsCsv(recordsFrom({ AAA: wander(600), BBB: wander(600, 5_000) }, REAL));
  assert.deepEqual(await seedHoldings(env.DB, file), { records: 1200, synthetic: false });
  const before = [await stored(), await getDemand()];
  await seedHoldings(env.DB, file);
  assert.deepEqual([await stored(), await getDemand()], before);
});

test('a corrected balance replaces the old one and recalculates what depends on it', async () => {
  const records = recordsFrom({ AAA: wander(530), BBB: wander(530, 5_000) }, REAL);
  await seedHoldings(env.DB, toHoldingsCsv(records));
  const before = (await getDemand()).observations;

  const corrected = { ...records[400], closingSats: records[400].closingSats! * 2 };
  await seedHoldings(env.DB, toHoldingsCsv([corrected]));
  const after = (await getDemand()).observations;

  assert.equal(await countRows('fund_holdings'), 1060);
  const at = after.findIndex((o) => o.date === corrected.date);
  const changed = (metric: 'totalHoldingsBtc' | 'demandRatePct' | 'momentumPp') =>
    after.flatMap((o, i) => (o[metric] === before[i][metric] ? [] : [i - at]));
  assert.deepEqual(changed('totalHoldingsBtc'), [0]);
  assert.deepEqual(changed('demandRatePct'), [0, 5]);
  assert.deepEqual(changed('momentumPp'), [0, 5, 10]);
  assert.deepEqual([after[at].percentile, after[at + 5].percentile], [100, 0]);
  assert.deepEqual(after.slice(0, at), before.slice(0, at));
});

test('a balance can be withdrawn by importing the record as missing', async () => {
  await seedHoldings(env.DB, toHoldingsCsv(recordsFrom({ AAA: wander(7), BBB: wander(7) }, REAL)));
  await seedHoldings(env.DB, csv(`${SESSIONS[6]},BBB,,,,,missing,${REAL}`));
  const { current, observations } = await getDemand();
  assert.equal(current?.date, SESSIONS[5]);
  assert.equal(observations[6].totalHoldingsBtc, null);
  assert.deepEqual(observations[6].coverage.missing, ['BBB']);
});

test('synthetic and real balances never mix', async () => {
  const demo = readFileSync('fixtures/synthetic-holdings.csv', 'utf8');
  const example = readFileSync('fixtures/acceptance-example.csv', 'utf8');
  const real = toHoldingsCsv(recordsFrom({ AAA: wander(10) }, REAL));

  await seedHoldings(env.DB, demo);
  assert.equal(await countRows('fund_holdings'), 4240);
  assert.equal((await getDemand()).isSynthetic, true);
  await seedHoldings(env.DB, example);
  assert.equal(await countRows('fund_holdings'), 33);

  await seedHoldings(env.DB, real);
  assert.equal(await countRows('fund_holdings'), 10);
  assert.equal((await getDemand()).isSynthetic, false);
  await assert.rejects(seedHoldings(env.DB, demo), /Real holdings are already loaded/);
  assert.equal(await countRows('fund_holdings'), 10);
});

test('a rejected file leaves earlier data in place', async () => {
  await seedHoldings(env.DB, readFileSync('fixtures/acceptance-example.csv', 'utf8'));
  await assert.rejects(seedHoldings(env.DB, csv(`2024-01-02,AAA,x,,,,reported,${REAL}`)));
  assert.equal(await countRows('fund_holdings'), 33);
});

test('the table itself refuses a balance that contradicts its status', async () => {
  const insert = (status: string, sats: number | null) =>
    env.DB
      .prepare(`INSERT INTO fund_holdings (session_date, fund_id, status, closing_sats, source) VALUES ('2024-01-02', 'AAA', ?, ?, 'x')`)
      .bind(status, sats)
      .run();
  await assert.rejects(insert('missing', 0), /CHECK constraint/);
  await assert.rejects(insert('reported', null), /CHECK constraint/);
  await assert.rejects(insert('reported', -1), /CHECK constraint/);
});
