import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { formatHoldings, parseHoldings, seedHoldings } from '../scripts/seed-holdings.ts';
import { fetchHoldings, FUNDS } from '../src/holdings.ts';
import worker from '../src/index.ts';
import { countRows, env, getDemand } from './database.ts';

type Days = Record<string, unknown>;

/** Stands in for the CryptoQuant API. Every fund gets the same days unless it has its own. */
function mockFeed(t: TestContext, days: Days, own: Record<string, Days> = {}) {
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer test-key');
    const symbol = new URL(url).searchParams.get('symbol')!;
    asked.push(symbol);
    const data = Object.entries(own[symbol] ?? days).map(([date, btc]) => ({ date, digital_asset_holdings: btc }));
    return Response.json({ status: { code: 200, message: 'success' }, result: { window: 'day', data: data.reverse() } });
  });
  return asked;
}
const run = () => fetchHoldings(env.DB, 'test-key', 0);
const stored = async (fundId: string) =>
  (await env.DB
    .prepare('SELECT session_date, status, closing_sats FROM fund_holdings WHERE fund_id = ? ORDER BY session_date')
    .bind(fundId)
    .raw()) as unknown[][];

// Friday to Tuesday, with the weekend repeating Friday as the real feed does.
const week = { '2026-12-10': 99, '2026-12-11': 100, '2026-12-12': 100, '2026-12-13': 100, '2026-12-14': 101, '2026-12-15': 102 };

test('stores every fund’s trading sessions in satoshis and skips weekends', async (t) => {
  const asked = mockFeed(t, week, { ibit: { ...week, '2026-12-15': 123_456.789012346 } });
  await run();
  assert.deepEqual(asked, FUNDS.map((fundId) => fundId.toLowerCase()));
  assert.deepEqual(await stored('IBIT'), [
    ['2026-12-11', 'reported', 10_000_000_000],
    ['2026-12-14', 'reported', 10_100_000_000],
    ['2026-12-15', 'reported', 12_345_678_901_235],
  ]);
  const { current, isSynthetic, observations } = await getDemand('?period=1');
  assert.deepEqual([isSynthetic, observations.length, current?.date], [false, 3, '2026-12-15']);
  assert.deepEqual([current?.coverage.reported, current?.sources], [11, ['CryptoQuant']]);
});

test('a balance repeated on a trading day is a missing report, not zero flow', async (t) => {
  mockFeed(t, week, { fbtc: { ...week, '2026-12-15': 101 }, gbtc: { ...week, '2026-12-14': null }, btc: { ...week, '2026-12-14': 0 } });
  await run();
  assert.deepEqual((await stored('FBTC')).at(-1), ['2026-12-15', 'missing', null]);
  assert.deepEqual((await stored('GBTC'))[1], ['2026-12-14', 'missing', null]);
  assert.deepEqual((await stored('BTC'))[1], ['2026-12-14', 'missing', null]);
  const { current, observations } = await getDemand('?period=1');
  assert.equal(current?.date, '2026-12-11');
  assert.deepEqual(observations.map((o) => o.coverage.missing), [[], ['BTC', 'GBTC'], ['FBTC']]);
});

test('a later run fills in late reports, and keeps sessions the feed no longer offers', async (t) => {
  mockFeed(t, week, { fbtc: { ...week, '2026-12-15': 101 } });
  await run();
  t.mock.restoreAll();
  mockFeed(t, { '2026-12-14': 101, '2026-12-15': 102, '2026-12-16': 103 });
  await run();
  assert.deepEqual(await stored('FBTC'), [
    ['2026-12-11', 'reported', 10_000_000_000],
    ['2026-12-14', 'reported', 10_100_000_000],
    ['2026-12-15', 'reported', 10_200_000_000],
    ['2026-12-16', 'reported', 10_300_000_000],
  ]);
  assert.equal(await countRows('fund_holdings'), 44);
});

test('a balance that disappears from the feed stays saved, and a revised one is updated', async (t) => {
  mockFeed(t, week);
  await run();
  t.mock.restoreAll();
  mockFeed(t, week, { ibit: { ...week, '2026-12-14': null, '2026-12-15': 103 }, fbtc: { ...week, '2026-12-15': 101 } });
  const rows = await run();
  assert.deepEqual((await stored('IBIT')).slice(1), [
    ['2026-12-14', 'reported', 10_100_000_000],
    ['2026-12-15', 'reported', 10_300_000_000],
  ]);
  assert.deepEqual((await stored('FBTC')).at(-1), ['2026-12-15', 'reported', 10_200_000_000]);
  // Copies leave those records out too, so importing them in date order restores the same balances.
  assert.equal(rows.length, 31);
});

test('real balances replace the synthetic demo', async (t) => {
  await seedHoldings(env.DB, readFileSync('fixtures/synthetic-holdings.csv', 'utf8'));
  mockFeed(t, week);
  await run();
  assert.equal(await countRows('fund_holdings'), 33);
  assert.equal((await getDemand()).isSynthetic, false);
});

test('waits and tries again when the free plan’s request limit is reached', async (t) => {
  mockFeed(t, week);
  const answer = globalThis.fetch;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) =>
    ++calls % 3 ? answer(...args) : Response.json({ status: { code: 429, message: 'too_many_requests' } }, { status: 429 }),
  );
  await run();
  assert.equal(await countRows('fund_holdings'), 33);
});

test('when one fund fails, the others are saved and the error names it without showing the key', async (t) => {
  const replies: [() => Response, RegExp][] = [
    [() => Response.json({ status: { code: 403, message: 'forbidden' } }, { status: 403 }), /request for BTCW failed: HTTP 403, forbidden$/],
    [() => new Response('<html>', { status: 503 }), /HTTP 503, unexpected response$/],
    [() => Response.json({ status: { code: 200 }, result: {} }), /HTTP 200, unexpected response$/],
    [() => Response.json({ result: { data: [] } }), /no balances for BTCW$/],
    [() => Response.json({ result: { data: [{ date: '2026-12-14', digital_asset_holdings: 1 }, { date: '2026-12-15', digital_asset_holdings: 1 }] } }), /no balances for BTCW$/],
    [() => Response.json({ result: { data: [{ date: '2026-02-30', digital_asset_holdings: 1 }] } }), /invalid row for BTCW: 2026-02-30, 1$/],
    [() => Response.json({ result: { data: [{ date: '2026-12-15', digital_asset_holdings: '1' }] } }), /invalid row for BTCW/],
    [() => Response.json({ result: { data: [{ date: '2026-12-15', digital_asset_holdings: -1 }] } }), /invalid row for BTCW/],
  ];
  for (const [reply, expected] of replies) {
    await env.DB.prepare('DELETE FROM fund_holdings').run();
    mockFeed(t, week);
    const answer = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => (url.includes('btcw') ? reply() : answer(url, init)));
    await assert.rejects(run(), (error: Error) => {
      assert.match(error.message, /^1 of 11 funds failed\. /);
      assert.match(error.message, expected);
      return !error.message.includes('test-key');
    });
    assert.deepEqual([await countRows('fund_holdings'), await stored('BTCW')], [30, []]);
    t.mock.restoreAll();
  }
});

test('when every fund fails, saved balances stay as they were', async (t) => {
  mockFeed(t, week);
  await run();
  const before = await stored('IBIT');
  t.mock.method(globalThis, 'fetch', async () => Response.json({ status: { code: 401, message: 'unauthorized' } }, { status: 401 }));
  await assert.rejects(run(), /^Error: 11 of 11 funds failed\. CryptoQuant request for IBIT failed: HTTP 401, unauthorized\. /);
  await assert.rejects(fetchHoldings(env.DB, undefined), /CRYPTOQUANT_API_KEY is not set/);
  assert.deepEqual([await stored('IBIT'), await countRows('fund_holdings')], [before, 33]);
});

test('the Worker’s weekly run saves the balances, logs one line and fails loudly', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const weekly = () => worker.scheduled({ cron: '0 6 * * MON', scheduledTime: 0, noRetry() {} } as ScheduledController, env);
  mockFeed(t, week, { fbtc: { ...week, '2026-12-15': 101 } });
  await weekly();
  assert.equal(await countRows('fund_holdings'), 33);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ['Saved 11 funds for 3 sessions, 2026-12-11 to 2026-12-15. Not reported yet: FBTC on 2026-12-15.'],
  ]);
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 500 }));
  await assert.rejects(weekly(), /11 of 11 funds failed/);
});

test('the saved copy imports back to the same records', async (t) => {
  mockFeed(t, week, { ibit: { ...week, '2026-12-15': 123_456.789012346 }, fbtc: { ...week, '2026-12-15': 101 } });
  const rows = await run();
  assert.deepEqual(parseHoldings(formatHoldings(rows)), rows);
});
