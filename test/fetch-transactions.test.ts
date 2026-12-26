import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, test, type TestContext } from 'node:test';
import { seedHoldings } from '../scripts/seed-holdings.ts';
import { syntheticValues } from '../scripts/seed-transactions.ts';
import { calendarDays } from '../src/calendar.ts';
import worker from '../src/index.ts';
import { RANGES } from '../src/series.ts';
import { analyseTransactions, METHOD, PERIODS, type InputName, type TransactionalDemand, type TransactionsDay } from '../src/transactions.ts';
import { fetchTransactions, saveTransactions, summariseTransactions } from '../src/transactions-feed.ts';
import { call, countRows, env, getDemand } from './database.ts';

const DAY = 86_400;
const seconds = (date: string) => Date.parse(date) / 1_000;
const dayOf = (time: number) => new Date(time * 1_000).toISOString().slice(0, 10);

/**
 * An invented chain with 20 blocks a day. The median time of a block is an hour behind its own, so the last
 * blocks of a day look as if they were from the next one.
 */
const CHAIN = calendarDays('2026-12-05', '2026-12-17').flatMap((date, d) =>
  Array.from({ length: 20 }, (_, k) => {
    const height = 1_000 + 20 * d + k;
    const mediantime = seconds(date) + Math.round(((k + 0.5) * DAY) / 20);
    return {
      id: `block-${height}`, previousblockhash: `block-${height - 1}`, height, mediantime, timestamp: mediantime + 3_600,
      extras: { totalFees: 1_000_000 + 7 * height },
    };
  }),
);
/** What the daily file says about a day. */
const fileValues = (date: string) => {
  const blocks = CHAIN.filter((block) => dayOf(block.mediantime) === date);
  return { feesSats: blocks.reduce((sum, block) => sum + block.extras.totalFees, 0), blocks: blocks.length };
};
const btc = (sats: number) => (sats ? (sats / 1e8).toFixed(8) : '0E-8');
/** The daily file. Its newest line has no blocks yet. */
const file = (last: string, own: Record<string, Partial<Record<'feesSats' | 'blocks', string>>> = {}) =>
  [
    'day,blocks_count,size,tx_fee_total_sum,mempool_tx',
    ...calendarDays('2026-12-05', last).map((date) => {
      const { feesSats, blocks } = fileValues(date);
      const cells = { blocks: String(blocks), feesSats: btc(feesSats), ...own[date] };
      return [date, cells.blocks, 7, cells.feesSats, 9].join();
    }),
    `${dayOf(seconds(last) + DAY)},,,,9`, '',
  ].join('\r\n');
/** One reading an hour, split by fee level: counts, sizes and fees. A day's fees average 6,000,000 satoshis plus a third of its day of the month. */
const readings = (from: number, to: number): [time: number, counts: number[], sizes: number[], fees: unknown[]][] =>
  Array.from({ length: Math.ceil((to - from) / 3_600) }, (_, h) => from + 3_600 * h + 5).filter((time) => time <= to).map((time) => {
    const extra = new Date(time * 1_000).getUTCDate() * Number(new Date(time * 1_000).getUTCHours() < 8);
    return [time, [700, 0, 30], [1, 2, 3], [5_000_000, 0, 1_000_000 + extra]];
  });
const reply = (rows: unknown) => new Response(`call(${JSON.stringify(rows)});\n`);

type Source = 'bitcoinvisuals.com' | 'johoe.jochen-hoenicke.de' | 'mempool.space';
/** Stands in for the three sources. The day that has just ended is not in the daily file yet. */
function mockSources(t: TestContext, own: (source: Source, address: URL, range: string) => Response | undefined = () => undefined, daily = file('2026-12-14')) {
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const address = new URL(url);
    const range = new Headers(init.headers).get('range') ?? '';
    asked.push(`${address.host}${address.pathname}${address.search}${range && ` ${range}`}`);
    const answer = own(address.host as Source, address, range);
    if (answer) return answer;
    if (address.host === 'bitcoinvisuals.com') {
      const [from, to] = range.replace('bytes=', '').split('-');
      return new Response(from ? daily.slice(Number(from), Number(to) + 1) : daily.slice(-Number(to)), { status: 206 });
    }
    if (address.host === 'johoe.jochen-hoenicke.de') return reply(readings(Number(address.searchParams.get('s')), Number(address.searchParams.get('e'))));
    const number = Number(address.pathname.split('/').at(-1));
    if (address.pathname.includes('/timestamp/')) return Response.json({ height: CHAIN.findLast((block) => block.timestamp <= number)!.height });
    return Response.json(CHAIN.filter((block) => block.height <= number).slice(-15).reverse());
  });
  return asked;
}
const run = (days = 6) => fetchTransactions(env.DB, days, 0);
const getTransactions = async (query = '') => (await (await call(`/api/v1/transactional-demand${query}`)).json()) as TransactionalDemand;
const stored = async (metric: InputName, dataset = 'real') =>
  Object.fromEntries((await env.DB.prepare('SELECT date, value FROM transactions_daily WHERE metric = ? AND dataset = ? ORDER BY date').bind(metric, dataset).raw()) as [string, number][]);
const at = (t: TestContext, time: string) => t.mock.timers.enable({ apis: ['Date'], now: Date.parse(time) });
const LAST = '2026-12-15';

beforeEach((t) => at(t as TestContext, '2026-12-16T03:00:00Z'));

test('takes finished days from the daily file, the newest one from its blocks, and pending fees from hourly readings', async (t) => {
  const asked = mockSources(t);
  const saved = await run();
  assert.deepEqual(asked, [
    'bitcoinvisuals.com/static/data/data_daily.csv bytes=0-4999',
    'bitcoinvisuals.com/static/data/data_daily.csv bytes=-8000',
    `johoe.jochen-hoenicke.de/queue/2/db.php?s=${seconds('2026-12-10')}&e=${seconds('2026-12-14') - 1}&i=60`,
    `johoe.jochen-hoenicke.de/queue/2/db.php?s=${seconds('2026-12-14')}&e=${seconds('2026-12-16') - 1}&i=60`,
    `mempool.space/api/v1/mining/blocks/timestamp/${seconds('2026-12-16T03:00Z')}`,
    'mempool.space/api/v1/blocks/1221', 'mempool.space/api/v1/blocks/1206',
  ]);
  for (const metric of ['feesSats', 'blocks'] as const) {
    assert.deepEqual(await stored(metric), Object.fromEntries(calendarDays('2026-12-10', LAST).map((date) => [date, fileValues(date)[metric]])), metric);
  }
  assert.deepEqual((await stored('pendingFeesSats'))[LAST], 6_000_005);
  const { results } = await env.DB.prepare(`SELECT provider, MIN(date) AS first, MAX(date) AS last, COUNT(*) AS n FROM transactions_daily WHERE dataset = 'real' AND coverage = 1 GROUP BY provider ORDER BY provider`).all();
  assert.deepEqual(results, [
    { provider: 'Bitcoin Visuals', first: '2026-12-10', last: '2026-12-14', n: 10 },
    { provider: 'Johoe’s Mempool Statistics', first: '2026-12-10', last: LAST, n: 6 },
    { provider: 'mempool.space', first: LAST, last: LAST, n: 2 },
  ]);
  assert.equal(await env.DB.prepare('SELECT DISTINCT retrieved_at FROM transactions_daily').first('retrieved_at'), '2026-12-16T03:00:00.000Z');
  assert.equal(summariseTransactions(saved), 'Saved 6 on-chain days, 2026-12-10 to 2026-12-15.');
});

test('a day added up from its blocks equals what the file says about it a night later', async (t) => {
  mockSources(t);
  await run();
  const read = async () => (await env.DB.prepare(`SELECT metric, value FROM transactions_daily WHERE date = '${LAST}' ORDER BY metric`).all()).results;
  const before = await read();
  t.mock.restoreAll();
  t.mock.timers.setTime(Date.parse('2026-12-17T03:00:00Z'));
  mockSources(t, undefined, file(LAST));
  await run();
  assert.deepEqual(await read(), before);
  assert.equal(await env.DB.prepare(`SELECT provider FROM transactions_daily WHERE date = '${LAST}' AND metric = 'blocks'`).first('provider'), 'Bitcoin Visuals');
});

test('repeated imports add nothing, corrections replace old values, and nothing saved is lost', async (t) => {
  mockSources(t);
  await run();
  await run();
  assert.equal(await countRows('transactions_daily'), 18);
  t.mock.restoreAll();
  // One corrected day, one that lost its values, and a shorter look back.
  mockSources(t, undefined, file('2026-12-14', { '2026-12-13': { feesSats: '1.25000000' }, '2026-12-14': { blocks: '' } }));
  await run(3);
  assert.equal(await countRows('transactions_daily'), 18);
  assert.deepEqual([(await stored('feesSats'))['2026-12-13'], (await stored('feesSats'))['2026-12-14']], [125_000_000, fileValues('2026-12-14').feesSats]);
});

test('zero fees and an empty mempool are saved as zero', async (t) => {
  mockSources(t, (source, address) => (source === 'johoe.jochen-hoenicke.de' ? reply(readings(Number(address.searchParams.get('s')), Number(address.searchParams.get('e'))).map(([time]) => [time, [0, 0], [0, 0], [0, 0]])) : undefined), file('2026-12-14', { '2026-12-14': { feesSats: '0E-8' } }));
  await run(2);
  assert.deepEqual([(await stored('feesSats'))['2026-12-14'], (await stored('pendingFeesSats'))['2026-12-14'], (await stored('pendingFeesSats'))[LAST]], [0, 0, 0]);
  const { observations } = await getTransactions('?period=1');
  assert.deepEqual(observations.map((o) => [o.feesPerBlock, o.pendingFeesBtc, o.pendingBlocks, o.adjustedFeesPerBlock]), [[0, 0, null, 0], [fileValues(LAST).feesSats / 20e8, 0, 0, null]]);
});

test('a day needs 12 of its 24 readings, and one with fewer than 24 is marked as partial', async (t) => {
  const left: Record<string, number> = { '2026-12-13': 23, '2026-12-14': 12, '2026-12-15': 11 };
  const seen: Record<string, number> = {};
  mockSources(t, (source, address) => {
    if (source !== 'johoe.jochen-hoenicke.de') return;
    const rows = readings(Number(address.searchParams.get('s')), Number(address.searchParams.get('e')));
    return reply(rows.filter(([time]) => (seen[dayOf(time as number)] = (seen[dayOf(time as number)] ?? 0) + 1) <= (left[dayOf(time as number)] ?? 24)));
  });
  assert.equal(summariseTransactions(await run(4)), 'Saved 4 on-chain days, 2026-12-12 to 2026-12-15. Incomplete: 2026-12-15.');
  const { observations, coverage, lastCompleteDate, current } = await getTransactions('?period=1');
  assert.deepEqual(observations.map((o) => [o.date, o.coverage]), [['2026-12-12', 1], ['2026-12-13', 23 / 24], ['2026-12-14', 0.5], [LAST, 1]]);
  assert.deepEqual([observations[3].pendingFeesSats, observations[3].blocks, lastCompleteDate, current?.date], [null, 20, '2026-12-14', '2026-12-14']);
  assert.deepEqual(coverage.map((c) => [c.input, c.days, c.partialDays, c.lastDate]), [['feesSats', 4, 0, LAST], ['blocks', 4, 0, LAST], ['pendingFeesSats', 3, 2, '2026-12-14']]);
});

test('a source that refuses or sends nonsense stays out, the others are saved, and the page says what is missing', async (t) => {
  const page = '<!doctype html><title>Just a moment</title>';
  const chain = (change: (block: (typeof CHAIN)[number]) => object) => (address: URL) => {
    const height = Number(address.pathname.split('/').at(-1));
    return address.pathname.includes('/timestamp/') ? undefined : Response.json(CHAIN.filter((b) => b.height <= height).slice(-15).reverse().map((b) => ({ ...b, ...change(b) })));
  };
  const cases: [Source, (address: URL, range: string) => Response | undefined, RegExp][] = [
    ['bitcoinvisuals.com', () => new Response('forbidden', { status: 403 }), /HTTP 403$/],
    ['bitcoinvisuals.com', () => new Response(file('2026-12-14')), /HTTP 200$/], // The whole file, 4 MB in reality.
    ['bitcoinvisuals.com', () => new Response(page, { status: 206 }), /the file has other columns than expected$/],
    ['bitcoinvisuals.com', (_, range) => (range === 'bytes=-8000' ? new Response(page, { status: 206 }) : undefined), /no finished days$/],
    ...([['blocks', '20.5'], ['blocks', '-3'], ['feesSats', '1.5'], ['feesSats', ''], ['feesSats', '-1.00000000'], ['feesSats', '1e3'], ['feesSats', '99999999999.00000000']] as const).map(([metric, cell]): (typeof cases)[number] => [
      'bitcoinvisuals.com', (_, range) => new Response(file('2026-12-14', range === 'bytes=-8000' ? { '2026-12-13': { [metric]: cell } } : {}), { status: 206 }), new RegExp(`invalid ${metric} for 2026-12-13$`),
    ]),
    ['johoe.jochen-hoenicke.de', () => new Response('', { status: 503 }), /HTTP 503$/],
    ['johoe.jochen-hoenicke.de', () => new Response('call([[1765324805,[50000,'), /JSON/],
    ['johoe.jochen-hoenicke.de', () => reply([]), /no finished days$/],
    // The last two say that something waits, but no fees. That is no empty mempool.
    ...[[-1], [50_000, -1], [50_000, null], [50_000, '10000'], [0.5], [0, 0], []].map((fees): (typeof cases)[number] => [
      'johoe.jochen-hoenicke.de', (address) => reply(readings(Number(address.searchParams.get('s')), Number(address.searchParams.get('e'))).map(([time, counts, sizes]) => [time, counts, sizes, fees])), /invalid pendingFeesSats for 2026-12-10$/,
    ]),
    ['johoe.jochen-hoenicke.de', (address) => reply(readings(Number(address.searchParams.get('s')), Number(address.searchParams.get('e'))).map(([time, counts, sizes]) => [time, counts, sizes])), /undefined/], // Without the list of fees.
    ['mempool.space', () => new Response('Too Many Requests', { status: 429 }), /HTTP 429$/],
    ['mempool.space', (address) => (address.pathname.includes('/timestamp/') ? undefined : Response.json([])), /no blocks from 1221 down$/],
    ['mempool.space', chain((b) => ({ id: b.height === 1_210 ? 'stale' : b.id })), /the blocks around 1221 don’t follow each other$/],
    ['mempool.space', chain((b) => ({ mediantime: b.mediantime - 7_200 })), /2026-12-15 isn’t final yet$/],
    // One block without an amount must not pass as zero.
    ...[null, -1].map((totalFees): (typeof cases)[number] => ['mempool.space', chain(({ height }) => (height === 1_210 ? { extras: { totalFees } } : {})), /invalid feesSats for 2026-12-15$/]),
  ];
  const provider = { 'bitcoinvisuals.com': 'Bitcoin Visuals', 'johoe.jochen-hoenicke.de': 'Johoe’s Mempool Statistics', 'mempool.space': 'mempool.space' };
  for (const [source, answer, expected] of cases) {
    await env.DB.prepare('DELETE FROM transactions_daily').run();
    mockSources(t, (host, address, range) => (host === source ? answer(address, range) : undefined));
    await assert.rejects(run(), (error: Error) => {
      assert.match(error.message, expected);
      return error.message.startsWith(`1 of 3 on-chain sources failed. ${provider[source]}: `);
    });
    t.mock.restoreAll();
    const { lastCompleteDate, current, coverage } = await getTransactions('?period=1');
    const pending = coverage.find((c) => c.input === 'pendingFeesSats')!;
    if (source === 'mempool.space') assert.deepEqual([lastCompleteDate, coverage[0].lastDate, pending.lastDate], ['2026-12-14', '2026-12-14', LAST]);
    // Without the daily file, the newest three days still come from their blocks.
    if (source === 'bitcoinvisuals.com') assert.deepEqual([lastCompleteDate, coverage[0].firstDate, coverage[0].providers], [LAST, '2026-12-13', ['mempool.space']]);
    if (source === 'johoe.jochen-hoenicke.de') {
      assert.deepEqual([lastCompleteDate, current?.date, pending], [null, LAST, { input: 'pendingFeesSats', providers: [], firstDate: null, lastDate: null, days: 0, partialDays: 0, retrievedAt: null }]);
      assert.deepEqual([typeof current?.feesPerBlock, current?.pendingFeesBtc, current?.adjustedFeesPerBlock], ['number', null, null]);
      assert.equal(current?.unavailable.adjustedFeesPerBlock?.detail, 'No pending fee data for 2026-12-15.');
    }
  }
});

test('when every source fails, saved values stay as they were and the page still works', async (t) => {
  mockSources(t);
  await run();
  const before = await getTransactions('?period=1');
  t.mock.restoreAll();
  const asked = mockSources(t, () => new Response('', { status: 500 }));
  await assert.rejects(run(), /^Error: 3 of 3 on-chain sources failed\. Bitcoin Visuals: HTTP 500\. Johoe’s Mempool Statistics: HTTP 500\. mempool\.space: HTTP 500$/);
  assert.equal(asked.length, 9); // Three tries each, and no more.
  assert.deepEqual(await getTransactions('?period=1'), before);
});

test('tries again after a busy server and after half a reply', async (t) => {
  const tries = new Map<string, number>();
  mockSources(t, (_, address, range) => {
    const count = (tries.get(address.href + range) ?? 0) + 1;
    tries.set(address.href + range, count);
    return count === 1 ? new Response('', { status: 429 }) : count === 2 ? new Response('call([[17', { status: 200 }) : undefined;
  });
  await run();
  assert.equal(await countRows('transactions_daily'), 18);
});

test('a night takes fewer than 50 requests, even without the daily file', async (t) => {
  // As many blocks as in reality, in place of the short chain.
  const height = (time: number) => Math.floor(time / 600);
  const block = (n: number) => ({ id: `b${n}`, previousblockhash: `b${n - 1}`, mediantime: n * 600, extras: { totalFees: 1 } });
  const blocks = (source: Source, address: URL) => {
    if (source !== 'mempool.space') return;
    const number = Number(address.pathname.split('/').at(-1));
    return Response.json(address.pathname.includes('/timestamp/') ? { height: height(number - 3_600) } : Array.from({ length: 15 }, (_, i) => block(number - i)));
  };
  assert.equal((await (async () => { const asked = mockSources(t, blocks); await run(8); return asked; })()).length, 16);
  assert.equal((await stored('blocks'))[LAST], 144);
  t.mock.restoreAll();
  const asked = mockSources(t, (source, address) => (source === 'bitcoinvisuals.com' ? new Response('', { status: 500 }) : blocks(source, address)));
  await assert.rejects(run(8), /Bitcoin Visuals: HTTP 500$/);
  assert.ok(asked.length < 45, `${asked.length} requests`);
});

test('the table refuses values that can’t be right, and keeps what it has', async () => {
  const save = (metric: InputName, value: unknown, coverage = 1) => saveTransactions(env.DB, 'real', 'Test', [{ date: LAST, metric, value: value as number, coverage }]);
  await save('blocks', 144);
  for (const [metric, value, coverage] of [['blocks', 144.5], ['feesSats', 0.5], ['feesSats', -1], ['pendingFeesSats', -0.5], ['pendingFeesSats', 'many'], ['blocks', null], ['size', 1], ['pendingFeesSats', 1, 0], ['pendingFeesSats', 1, 1.5]] as [InputName, unknown, number?][]) {
    await assert.rejects(save(metric, value, coverage), /constraint failed/, `${metric} ${value} ${coverage}`);
  }
  await save('pendingFeesSats', 1_234.5);
  await save('feesSats', 6_736_750_100_000_001);
  assert.deepEqual([await stored('blocks'), await stored('pendingFeesSats'), await stored('feesSats')], [{ [LAST]: 144 }, { [LAST]: 1_234.5 }, { [LAST]: 6_736_750_100_000_001 }]);
});

test('the table took in pending fees without losing a saved day or a finished answer, and the older values stay out of the page', async () => {
  const db = new DatabaseSync(':memory:');
  const run = (files: string[]) => files.forEach((name) => db.exec(readFileSync(`migrations/${name}`, 'utf8')));
  const files = readdirSync('migrations').sort();
  const at = files.findIndex((name) => name.startsWith('0010'));
  run(files.slice(0, at));
  const older = `('real', '2026-12-14', 'blocks', 144, 1, 'A', 'x'), ('real', '2026-12-14', 'pending', 50000.5, 0.5, 'B', 'y'), ('real', '2026-12-14', 'transactions', 400000, 1, 'A', 'x'),
    ('real', '2026-12-14', 'transferredSats', 6736750100000001, 1, 'A', 'x'), ('synthetic', '2026-12-15', 'feesSats', 5, 1, 'C', 'z')`;
  db.exec(`INSERT INTO transactions_daily VALUES ${older}`);
  const read = () => [db.prepare('SELECT *, typeof(value) AS type FROM transactions_daily').all(), db.prepare('SELECT * FROM data_changes').all()];
  const before = read();
  assert.equal(before[0].length, 5);
  run(files.slice(at));
  assert.deepEqual(read(), before);
  // The triggers still count: one row added, two changed, five deleted.
  db.exec(`INSERT INTO transactions_daily VALUES ('real', '2026-12-14', 'pendingFeesSats', 7.5, 1, 'B', 'y')`);
  db.exec(`UPDATE transactions_daily SET provider = 'D' WHERE metric LIKE 'pending%'`);
  db.exec(`DELETE FROM transactions_daily WHERE dataset = 'real'`);
  assert.equal(db.prepare(`SELECT count FROM data_changes WHERE table_name = 'transactions_daily'`).get()!.count, 5 + 1 + 2 + 5);
  db.close();

  await env.DB.prepare(`INSERT INTO transactions_daily VALUES ${older}`).run();
  const { observations, coverage } = await getTransactions('?period=1');
  assert.deepEqual(observations.map((o) => [o.date, o.blocks, o.pendingFeesSats, o.coverage]), [['2026-12-14', 144, null, 1]]);
  assert.deepEqual(coverage.map((c) => [c.input, c.days]), [['feesSats', 0], ['blocks', 1], ['pendingFeesSats', 0]]);
});

test('real and synthetic days are stored apart and never shown together', async (t) => {
  const synthetic = syntheticValues('2026-12-16');
  assert.deepEqual(synthetic, syntheticValues('2026-12-16'));
  await saveTransactions(env.DB, 'synthetic', 'Synthetic demo', synthetic);
  await saveTransactions(env.DB, 'synthetic', 'Synthetic demo', synthetic);
  assert.equal(await countRows('transactions_daily'), 1_200 * 3);
  const demo = await getTransactions('?range=1Y&period=30');
  assert.deepEqual([demo.dataset, demo.lastCompleteDate, demo.coverage[0].providers], ['synthetic', LAST, ['Synthetic demo']]);
  assert.ok(demo.observations.length === 365 && demo.observations.every((o) => !Object.keys(o.unavailable).length && !o.provisional.length));

  mockSources(t);
  await run();
  const real = await getTransactions('?period=1');
  assert.deepEqual([real.dataset, real.observations.map((o) => o.date)], ['real', calendarDays('2026-12-10', LAST)]);
  // Six real days are too few for a score, and the invented ones don't help out.
  assert.deepEqual([real.current?.score, real.current?.unavailable.score?.detail], [null, 'Needs at least 292 of the 365 earlier values of pending fees, and only 5 are available.']);
  assert.ok([real.current?.feesPerBlock, real.current?.pendingFeesBtc, real.current?.pendingBlocks, real.current?.feeMomentum].every((value) => typeof value === 'number'));
  assert.deepEqual(await stored('blocks', 'synthetic'), Object.fromEntries(synthetic.filter((v) => v.metric === 'blocks').map((v) => [v.date, v.value])));
});

test('the endpoint returns the chosen range, with every day ranked as if all of history had been read', async () => {
  const values = syntheticValues('2026-12-16');
  await saveTransactions(env.DB, 'synthetic', 'Synthetic demo', values);
  const days = [...Map.groupBy(values, (v) => v.date)].map(([date, own]) => ({ date, coverage: 1, ...Object.fromEntries(own.map((v) => [v.metric, v.value])) }) as unknown as TransactionsDay);
  for (const period of PERIODS) {
    const { observations, ...rest } = analyseTransactions(days, period);
    for (const [range, count] of Object.entries(RANGES)) {
      const { coverage, ...body } = await getTransactions(`?period=${period}&range=${range}`);
      assert.deepEqual(body, { period, range, dataset: 'synthetic', method: METHOD, expectedDate: '2026-12-14', ...rest, observations: observations.slice(-count) });
      assert.deepEqual(coverage.map((c) => [c.firstDate, c.lastDate, c.days, c.partialDays, c.retrievedAt]), Array(3).fill(['2023-09-03', LAST, 1_200, 0, '2026-12-16T03:00:00.000Z']));
    }
  }
  assert.deepEqual(await getTransactions(), await getTransactions('?period=7&range=3M'));
});

test('a finished answer is reused until an import, a new day or new code', async (t) => {
  const code = env.CF_VERSION_METADATA;
  t.after(() => void (env.CF_VERSION_METADATA = code));
  mockSources(t);
  await run();
  const isReused = async (query = '') => ((await getTransactions(query)) as unknown) === 'stored';
  const changes: [string, () => unknown][] = [
    ['an import', async () => (t.mock.timers.tick(1), await run())],
    ['a new day', () => t.mock.timers.tick(24 * 3_600_000)],
    ['new code', () => (env.CF_VERSION_METADATA = { ...code, id: 'next-version' })],
    ['a deleted day', () => env.DB.prepare(`DELETE FROM transactions_daily WHERE date = '2026-12-10'`).run()],
  ];
  for (const [name, change] of changes) {
    await getTransactions();
    await env.DB.prepare(`UPDATE transactions_answers SET body = '"stored"'`).run();
    assert.deepEqual([await isReused(), await isReused('?period=1'), await isReused('?range=1M')], [true, false, false], name);
    await change();
    assert.equal(await isReused(), false, name);
  }
  assert.equal(await countRows('transactions_answers'), 3);
});

test('without data the endpoint returns nothing to show', async () => {
  const { coverage, ...rest } = await getTransactions();
  assert.deepEqual(rest, { period: 7, range: '3M', dataset: null, method: METHOD, expectedDate: '2026-12-14', lastCompleteDate: null, current: null, observations: [] });
  assert.ok(coverage.length === 3 && coverage.every((c) => c.days === 0));
});

test('invalid parameters, other methods and database failures return JSON errors', async (t) => {
  for (const [query, name] of [['period=5', 'period'], ['period=', 'period'], ['period=7.0', 'period'], ['period=30D', 'period'], ['range=2M', 'range'], ['range=', 'range'], ['range=3m', 'range'], ['period=7&range=toString', 'range']]) {
    const response = await call(`/api/v1/transactional-demand?${query}`);
    assert.equal(response.status, 400, query);
    assert.match(((await response.json()) as { error: string }).error, new RegExp(`^${name} must be one of ${name === 'period' ? '1, 7, 30' : '1M, 3M, 6M, 1Y'}$`));
  }
  const post = await call('/api/v1/transactional-demand', 'POST');
  assert.deepEqual([post.status, post.headers.get('Allow')], [405, 'GET']);
  t.mock.method(console, 'error', () => {});
  await env.DB.prepare('DROP TABLE transactions_daily').run();
  const failed = await call('/api/v1/transactional-demand');
  assert.deepEqual([failed.status, await failed.json()], [500, { error: 'On-chain data is unavailable' }]);
  // The other pages don't need this table.
  assert.deepEqual([(await call('/api/v1/etf-demand')).status, (await call('/api/v1/futures-demand')).status], [200, 200]);
});

test('the nightly run asks only its own sources, and nothing here touches the other pages', async (t) => {
  await seedHoldings(env.DB, readFileSync('fixtures/acceptance-example.csv', 'utf8'));
  await env.DB.prepare(`INSERT INTO futures_daily VALUES ('real', '2026-12-15', 'close', 50000, 'Test', 'test', '2026-12-16T01:00:00.000Z')`).run();
  const others = async () => [
    await getDemand(), await (await call('/api/v1/futures-demand')).json(),
    ...(await Promise.all(['etf_daily', 'fund_holdings', 'answers', 'futures_daily', 'futures_answers'].map(async (table) => (await env.DB.prepare(`SELECT * FROM ${table}`).all()).results))),
  ];
  const before = await others();
  const log = t.mock.method(console, 'log', () => {});
  const asked = mockSources(t);
  const crons: string[] = JSON.parse(/"crons": (\[.*?\])/.exec(readFileSync('wrangler.jsonc', 'utf8'))![1]);
  await worker.scheduled({ cron: crons[2], scheduledTime: 0, noRetry() {} } as ScheduledController, env);
  assert.deepEqual([...new Set(asked.map((address) => address.split('/')[0]))], ['bitcoinvisuals.com', 'johoe.jochen-hoenicke.de', 'mempool.space']);
  assert.match(String(log.mock.calls[0].arguments[0]), /^Saved 8 on-chain days, 2026-12-08 to 2026-12-15\.$/);
  asked.length = 0;
  await getTransactions();
  assert.deepEqual([await others(), asked], [before, []]); // A page view asks no source.
});
