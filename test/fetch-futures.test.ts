import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { syntheticValues } from '../scripts/seed-futures.ts';
import { seedHoldings } from '../scripts/seed-holdings.ts';
import { calendarDays } from '../src/calendar.ts';
import { FUNDS } from '../src/holdings.ts';
import { PERIODS } from '../src/demand.ts';
import { analyseFutures, METHOD, type FuturesDay, type FuturesDemand } from '../src/futures.ts';
import { FEEDS, fetchFutures, saveFutures, summariseFutures } from '../src/futures-feed.ts';
import worker from '../src/index.ts';
import { RANGES } from '../src/series.ts';
import { call, countRows, env, getDemand } from './database.ts';

type Days = Record<string, Partial<Record<'open_interest' | 'funding_rates' | 'taker_buy_volume' | 'taker_sell_volume' | 'close', unknown>>>;
const usual = { open_interest: 25e9, funding_rates: 0.01, taker_buy_volume: 6e9, taker_sell_volume: 4e9, close: 50_000 };
/** Consecutive UTC days, equal unless told otherwise. December 12 and 13, 2026 are a weekend. */
const daysFrom = (first: string, last: string, own: Days = {}): Days =>
  Object.fromEntries(calendarDays(first, last).map((date) => [date, { ...usual, ...own[date] }]));
const week = daysFrom('2026-12-10', '2026-12-15');

/** Stands in for the CryptoQuant API, newest day first and with fields the page doesn't use. */
function mockFeeds(t: TestContext, days: Days, own: (feed: string) => Response | undefined = () => undefined) {
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer test-key');
    const feed = new URL(url).pathname.split('/').at(-1)!;
    asked.push(url.replace('https://api.cryptoquant.com/v1/btc/', ''));
    const metrics = FEEDS.find((f) => f.feed === feed)?.metrics as (keyof typeof usual)[];
    const data = Object.entries(days).map(([date, day]) => ({ date, volume: 1, ...Object.fromEntries(metrics.map((m) => [m, day[m]])) }));
    return own(feed) ?? Response.json({ status: { code: 200, message: 'success' }, result: { window: 'day', data: data.reverse() } });
  });
  return asked;
}
const run = (days?: number) => fetchFutures(env.DB, 'test-key', days, 0);
const refusal = (status: number, message: string) => Response.json({ status: { code: status, message } }, { status });
const getFutures = async (query = '') => (await (await call(`/api/v1/futures-demand${query}`)).json()) as FuturesDemand;
const stored = async (metric: string, dataset = 'real') =>
  Object.fromEntries((await env.DB.prepare('SELECT date, value FROM futures_daily WHERE metric = ? AND dataset = ? ORDER BY date').bind(metric, dataset).raw()) as [string, number][]);

test('asks the four feeds for all exchanges and stores every UTC day unrounded, weekends included', async (t) => {
  const before = new Date().toISOString();
  const asked = mockFeeds(t, { ...week, '2026-12-15': { ...usual, open_interest: 21345678901.234567, funding_rates: -0.0061234 } });
  const saved = await run();
  assert.deepEqual(asked, [
    'market-data/open-interest?exchange=all_exchange&symbol=all_symbol&window=day&limit=40',
    'market-data/funding-rates?exchange=all_exchange&window=day&limit=40',
    'market-data/taker-buy-sell-stats?exchange=all_exchange&window=day&limit=40',
    'market-data/price-ohlcv?window=day&limit=40',
  ]);
  assert.equal(await countRows('futures_daily'), 30);
  assert.deepEqual(Object.keys(await stored('close')), calendarDays('2026-12-10', '2026-12-15'));
  assert.deepEqual([(await stored('open_interest'))['2026-12-15'], (await stored('funding_rates'))['2026-12-15']], [21345678901.234567, -0.0061234]);
  const { results } = await env.DB.prepare('SELECT DISTINCT dataset, provider, market_scope AS scope FROM futures_daily ORDER BY scope').all();
  assert.deepEqual(results, ['all_exchange', 'all_exchange, all_symbol', 'default BTC index'].map((scope) => ({ dataset: 'real', provider: 'CryptoQuant', scope })));
  const retrieved = await env.DB.prepare('SELECT DISTINCT retrieved_at FROM futures_daily').first<string>('retrieved_at');
  assert.ok(retrieved && retrieved >= before && retrieved <= new Date().toISOString());
  assert.equal(summariseFutures(saved), 'Saved 4 futures feeds for 6 days, 2026-12-10 to 2026-12-15.');
});

test('the UTC day that isn’t over yet is left out', async (t) => {
  const today = new Date().toISOString().slice(0, 10);
  mockFeeds(t, { ...week, [today]: usual });
  await run();
  assert.equal((await stored('close'))[today], undefined);
  assert.equal((await getFutures()).current?.imbalancePct.date, '2026-12-15');
});

test('repeated imports add nothing, revised values replace old ones, and nothing saved is lost', async (t) => {
  mockFeeds(t, week);
  await run();
  await run();
  assert.equal(await countRows('futures_daily'), 30);
  t.mock.restoreAll();
  // The feed has moved on by a day, revised one volume and emptied one price.
  mockFeeds(t, daysFrom('2026-12-12', '2026-12-16', { '2026-12-14': { taker_buy_volume: 7e9 }, '2026-12-13': { close: null } }));
  await run();
  assert.equal(await countRows('futures_daily'), 35);
  assert.equal((await stored('taker_buy_volume'))['2026-12-14'], 7e9);
  assert.equal((await stored('close'))['2026-12-13'], 50_000);
  assert.deepEqual(Object.keys(await stored('open_interest')), calendarDays('2026-12-10', '2026-12-16'));
  const { current } = await getFutures();
  assert.equal(current?.periodBuyUsd.value, 31e9);
});

test('a refused feed stays unavailable while the others are saved, and the error doesn’t show the key', async (t) => {
  for (const [reply, expected] of [
    [() => refusal(403, 'forbidden'), /funding-rates failed: HTTP 403, forbidden$/],
    [() => refusal(402, 'payment_required'), /HTTP 402, payment_required$/],
    [() => Response.json({ status: { code: 403, message: 'forbidden' }, result: { data: [] } }), /HTTP 200, forbidden$/],
    [() => new Response('<html>', { status: 503 }), /HTTP 503, unexpected response$/],
    [() => Response.json({ status: { code: 200 }, result: {} }), /HTTP 200, unexpected response$/],
    [() => Response.json({ result: { data: [] } }), /no finished days for funding-rates$/],
    [() => Response.json({ result: { data: [{ date: '2026-02-30', funding_rates: 1 }] } }), /invalid date for funding-rates: 2026-02-30$/],
    [() => Response.json({ result: { data: [{ date: '2026-12-15 00:00:00', funding_rates: 1 }] } }), /invalid date/],
    [() => Response.json({ result: { data: [{ date: '2026-12-15', funding_rates: 1 }, { date: '2026-12-15', funding_rates: 2 }] } }), /sent 2026-12-15 twice for funding-rates$/],
    [() => Response.json({ result: { data: [{ date: '2026-12-15', funding_rates: '0.01' }] } }), /invalid funding_rates for 2026-12-15: 0.01$/],
    [() => Response.json({ result: { data: [{ date: '2026-12-15' }] } }), /invalid funding_rates for 2026-12-15: undefined$/],
  ] as [() => Response, RegExp][]) {
    await env.DB.prepare('DELETE FROM futures_daily').run();
    mockFeeds(t, week, (feed) => (feed === 'funding-rates' ? reply() : undefined));
    await assert.rejects(run(), (error: Error) => {
      assert.match(error.message, /^1 of 4 futures feeds failed\. /);
      assert.match(error.message, expected);
      return !error.message.includes('test-key');
    });
    t.mock.restoreAll();
    assert.equal(await countRows('futures_daily'), 24);
    const { current, feeds, lastCompleteDate } = await getFutures();
    assert.deepEqual(current?.averageFundingPct.unavailable, { code: 'missing_input', detail: 'No funding rate is loaded.' });
    assert.deepEqual([current?.imbalancePct.value, current?.openInterestChangePct.value, lastCompleteDate], [20, 0, null]);
    assert.deepEqual(feeds[1], { feed: 'funding-rates', provider: null, marketScope: null, firstDate: null, lastDate: null, days: 0, retrievedAt: null });
  }
});

test('a negative amount refuses its whole feed', async (t) => {
  for (const metric of ['open_interest', 'taker_buy_volume', 'taker_sell_volume', 'close']) {
    await env.DB.prepare('DELETE FROM futures_daily').run();
    mockFeeds(t, daysFrom('2026-12-10', '2026-12-11', { '2026-12-11': { [metric]: -1 } }));
    await assert.rejects(run(), new RegExp(`1 of 4 .* invalid ${metric} for 2026-12-11: -1$`));
    assert.deepEqual(await stored(metric), {});
  }
});

test('when every feed fails, saved values stay as they were and the page still works', async (t) => {
  mockFeeds(t, week);
  await run();
  const before = await getFutures();
  mockFeeds(t, week, () => refusal(401, 'unauthorized'));
  await assert.rejects(run(), /^Error: 4 of 4 futures feeds failed\. CryptoQuant request for open-interest failed: HTTP 401, unauthorized\. /);
  const asked = mockFeeds(t, week);
  await assert.rejects(fetchFutures(env.DB, undefined), /CRYPTOQUANT_API_KEY is not set/);
  assert.deepEqual([await getFutures(), asked], [before, []]);
});

test('waits and tries again when the request limit is reached', async (t) => {
  let calls = 0;
  mockFeeds(t, week, () => (++calls % 3 ? undefined : refusal(429, 'too_many_requests')));
  await run();
  assert.equal(await countRows('futures_daily'), 30);
});

test('a feed that is a day late keeps its own date, and the log says so', async (t) => {
  mockFeeds(t, week, (feed) =>
    feed === 'open-interest' ? Response.json({ result: { data: Object.keys(week).slice(0, -1).map((date) => ({ date, open_interest: 25e9 })) } }) : undefined);
  assert.equal(summariseFutures(await run()), 'Saved 4 futures feeds for 6 days, 2026-12-10 to 2026-12-15. 2026-12-15 is still missing from open-interest.');
  const { current, lastCompleteDate, feeds } = await getFutures('?period=1');
  assert.deepEqual([current?.imbalancePct.date, current?.openInterestUsd.date, lastCompleteDate], ['2026-12-15', '2026-12-14', '2026-12-14']);
  assert.deepEqual(feeds.map((f) => [f.lastDate, f.days]), [['2026-12-14', 5], ['2026-12-15', 6], ['2026-12-15', 6], ['2026-12-15', 6]]);
  assert.deepEqual([current?.interpretation, current?.adjusted.date], ['Buyers initiated more volume.', '2026-12-14']);
});

test('a feed that stopped keeps its last value and date, whatever the range', async (t) => {
  const stopped = Object.fromEntries(calendarDays('2026-11-01', '2026-12-15').map((date) => [date, { open_interest: null }]));
  mockFeeds(t, daysFrom('2026-10-01', '2026-12-15', stopped));
  await run();
  const [month, year] = [await getFutures('?range=1M'), await getFutures('?range=1Y')];
  assert.deepEqual([month.observations.length, year.observations.length], [30, 76]);
  assert.deepEqual([month.current, month.lastCompleteDate], [year.current, '2026-10-31']);
  assert.deepEqual([month.current?.openInterestUsd.date, month.current?.openInterestChangePct.value], ['2026-10-31', 0]);
});

test('real and synthetic values are stored apart and never shown together', async (t) => {
  const synthetic = syntheticValues('2026-12-16');
  await saveFutures(env.DB, 'synthetic', 'Synthetic demo', synthetic);
  await saveFutures(env.DB, 'synthetic', 'Synthetic demo', synthetic);
  assert.equal(await countRows('futures_daily'), 800 * 5);
  const demo = await getFutures('?range=1Y&period=20');
  assert.deepEqual([demo.dataset, demo.lastCompleteDate, demo.feeds[0].provider], ['synthetic', '2026-12-15', 'Synthetic demo']);
  assert.ok(demo.observations.every((o) => !Object.keys(o.unavailable).length));

  mockFeeds(t, daysFrom('2026-12-14', '2026-12-15'));
  await run();
  assert.equal(await countRows('futures_daily'), 800 * 5 + 10);
  const real = await getFutures('?period=1');
  assert.deepEqual([real.dataset, real.feeds.map((f) => f.provider)], ['real', Array(4).fill('CryptoQuant')]);
  assert.deepEqual(real.observations.map((o) => [o.date, o.closeUsd]), [['2026-12-14', 50_000], ['2026-12-15', 50_000]]);
  assert.deepEqual(await stored('close', 'synthetic'), Object.fromEntries(synthetic.filter((v) => v.metric === 'close').map((v) => [v.date, v.value])));
});

test('the endpoint returns the chosen range, with every day compared as if all of history had been read', async () => {
  const values = [...syntheticValues('2024-10-07'), ...syntheticValues('2026-12-16')]; // More days than any range needs.
  await saveFutures(env.DB, 'synthetic', 'Synthetic demo', values);
  const names = { openInterestUsd: 'open_interest', closeUsd: 'close', fundingRatePct: 'funding_rates', takerBuyUsd: 'taker_buy_volume', takerSellUsd: 'taker_sell_volume' };
  const byDate = Map.groupBy(values, (v) => v.date);
  const days = [...byDate].map(([date, own]) => ({ date, ...Object.fromEntries(Object.entries(names).map(([name, metric]) => [name, own.find((v) => v.metric === metric)!.value])) }) as FuturesDay);
  for (const period of PERIODS) {
    const { current, observations, lastCompleteDate } = analyseFutures(days, period);
    for (const [range, count] of Object.entries(RANGES)) {
      const { expectedDate, feeds, ...body } = await getFutures(`?period=${period}&range=${range}`);
      assert.deepEqual(body, { period, range, dataset: 'synthetic', method: METHOD, lastCompleteDate, current, observations: observations.slice(-count) });
      assert.equal(body.observations.length, count);
      assert.match(expectedDate, /^\d{4}-\d{2}-\d{2}$/);
      assert.deepEqual(feeds.map((f) => [f.feed, f.firstDate, f.lastDate, f.days]), FEEDS.map((f) => [f.feed, '2022-07-30', '2026-12-15', 1_600]));
    }
  }
  assert.deepEqual(await getFutures(), await getFutures('?period=5&range=3M'));
});

test('a finished answer is reused until an import, a new day or new code', async (t) => {
  const code = env.CF_VERSION_METADATA;
  t.after(() => void (env.CF_VERSION_METADATA = code));
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-16T12:00:00Z') });
  mockFeeds(t, week);
  await run();
  const isReused = async (query = '') => ((await getFutures(query)) as unknown) === 'stored';
  const mark = () => env.DB.prepare(`UPDATE futures_answers SET body = '"stored"'`).run();
  const changes: [string, () => unknown][] = [
    ['an import', async () => (t.mock.timers.tick(1), await run())],
    ['a new day', () => t.mock.timers.tick(24 * 3_600_000)],
    ['new code', () => (env.CF_VERSION_METADATA = { ...code, id: 'next-version' })],
    ['a deleted day', () => env.DB.prepare(`DELETE FROM futures_daily WHERE date = '2026-12-10'`).run()],
  ];
  for (const [name, change] of changes) {
    await getFutures();
    await mark();
    assert.deepEqual([await isReused(), await isReused('?period=1'), await isReused('?range=1M')], [true, false, false], name);
    await change();
    assert.equal(await isReused(), false, name);
  }
  // The day that is due moves on at 02:00 UTC, so a late feed is noticed without an import.
  assert.equal((await getFutures()).expectedDate, '2026-12-16');
  assert.equal(await countRows('futures_answers'), 3);

  const log = t.mock.method(console, 'error', () => {});
  await env.DB.prepare(`CREATE TRIGGER full BEFORE INSERT ON futures_answers BEGIN SELECT RAISE(ABORT, 'full'); END`).run();
  assert.deepEqual([(await getFutures('?period=20')).period, log.mock.callCount()], [20, 1]);
});

test('without data the endpoint returns nothing to show', async () => {
  const { expectedDate, feeds, ...rest } = await getFutures();
  assert.deepEqual(rest, { period: 5, range: '3M', dataset: null, method: METHOD, lastCompleteDate: null, current: null, observations: [] });
  assert.ok(feeds.length === 4 && feeds.every((f) => f.days === 0));
});

test('invalid parameters, other methods and database failures return JSON errors', async (t) => {
  for (const [query, name] of [['period=2', 'period'], ['period=', 'period'], ['period=5.0', 'period'], ['range=2M', 'range'], ['range=', 'range'], ['range=3m', 'range'], ['period=5&range=toString', 'range']]) {
    const response = await call(`/api/v1/futures-demand?${query}`);
    assert.equal(response.status, 400, query);
    assert.match(((await response.json()) as { error: string }).error, new RegExp(`^${name} must be one of `));
  }
  const post = await call('/api/v1/futures-demand', 'POST');
  assert.deepEqual([post.status, post.headers.get('Allow')], [405, 'GET']);
  t.mock.method(console, 'error', () => {});
  await env.DB.prepare('DROP TABLE futures_daily').run();
  const failed = await call('/api/v1/futures-demand');
  assert.deepEqual([failed.status, await failed.json()], [500, { error: 'Futures data is unavailable' }]);
  assert.equal((await call('/api/v1/etf-demand')).status, 200); // The ETF page doesn't need the futures table.
});

test('each schedule in wrangler.jsonc runs its own import and nothing else', async (t) => {
  const crons: string[] = JSON.parse(/"crons": (\[.*?\])/.exec(readFileSync('wrangler.jsonc', 'utf8'))![1]);
  assert.equal(crons.length, 3); // The third is tested in fetch-transactions.test.ts.
  assert.ok(crons.every((cron) => / \* \* \*$/.test(cron))); // All of them run every day.
  const log = t.mock.method(console, 'log', () => {});
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    asked.push(new URL(url).pathname.replace('/v1/btc/', ''));
    const row = { date: '2026-12-15', ...usual };
    return Response.json({ result: { data: [{ ...row, digital_asset_holdings: 2 }, { ...row, date: '2026-12-14', digital_asset_holdings: 1 }] } });
  });
  const start = (cron: string) => worker.scheduled({ cron, scheduledTime: 0, noRetry() {} } as ScheduledController, env);

  await start(crons[0]);
  assert.deepEqual(asked, Array(FUNDS.length).fill('fund-data/digital-asset-holdings'));
  assert.deepEqual([await countRows('fund_holdings'), await countRows('futures_daily')], [11, 0]);
  asked.length = 0;
  await start(crons[1]);
  assert.deepEqual(asked, FEEDS.map(({ feed }) => `market-data/${feed}`));
  assert.deepEqual([await countRows('fund_holdings'), await countRows('futures_daily')], [11, 10]);
  assert.match(String(log.mock.calls[1].arguments[0]), /^Saved 4 futures feeds for 2 days, 2026-12-14 to 2026-12-15\.$/);
  asked.length = 0;
  await assert.rejects(start('1 2 3 4 *'), /No import belongs to the schedule "1 2 3 4 \*"/);
  assert.deepEqual(asked, []);
});

test('the futures import and page views leave the ETF data, its stored answers and the feeds alone', async (t) => {
  await seedHoldings(env.DB, readFileSync('fixtures/acceptance-example.csv', 'utf8'));
  const etf = async () => [
    await getDemand(), await getDemand('?period=1'),
    ...(await Promise.all(['etf_daily', 'fund_holdings', 'answers'].map(async (table) => (await env.DB.prepare(`SELECT rowid, * FROM ${table}`).all()).results))),
  ];
  const before = await etf();
  mockFeeds(t, week);
  await run();
  const views = t.mock.method(globalThis, 'fetch', () => assert.fail('a page view asked for a feed'));
  await getFutures();
  assert.deepEqual([await etf(), views.mock.callCount()], [before, 0]);
});
