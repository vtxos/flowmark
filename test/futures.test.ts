import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error The browser files have their own type check, with the DOM's types.
import { rate } from '../public/common.js';
import { calendarDays } from '../src/calendar.ts';
import { PERIODS, type Period } from '../src/demand.ts';
import { analyseFutures, expectedDate, interpret, interpretFunding, type FuturesDay, type MetricName, type Reading } from '../src/futures.ts';
import { pseudoRandom } from './fixtures.ts';

const DATES = calendarDays('2026-01-01', '2026-12-31');
/** Consecutive UTC days from a Thursday, equal unless told otherwise. */
const daysFrom = (count: number, own: (index: number) => Partial<FuturesDay> = () => ({})): FuturesDay[] =>
  DATES.slice(0, count).map((date, i) => ({
    date, openInterestUsd: 25e9, closeUsd: 50_000, fundingRatePct: 0.01, takerBuyUsd: 1e9, takerSellUsd: 1e9, ...own(i),
  }));
const run = (days: FuturesDay[], period: Period = 5) => {
  const { current, ...rest } = analyseFutures(days, period);
  assert.ok(current);
  return { current, ...rest };
};
const near = (actual: number | null | undefined, expected: number, message = '') =>
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) < 1e-9, `${message} ${actual} ≠ ${expected}`);

test('five days of $70B bought and $50B sold after +10% give +16.67%, up 6.67 percentage points', () => {
  // Uneven days, so that an average of daily percentages would give something else.
  const share = [0.1, 0.4, 0.05, 0.25, 0.2];
  const { current } = run(
    daysFrom(10, (i) => (i < 5 ? { takerBuyUsd: 11e9, takerSellUsd: 9e9 } : { takerBuyUsd: 70e9 * share[i - 5], takerSellUsd: 50e9 * share[9 - i] })),
  );
  near(current.periodBuyUsd.value, 70e9);
  near(current.periodSellUsd.value, 50e9);
  near(current.imbalancePct.value, 100 / 6);
  near(current.imbalancePct.previous, 10);
  near(current.imbalanceChangePp.value, 20 / 3);
  assert.deepEqual([current.imbalancePct.value, current.imbalanceChangePp.value].map((n) => n?.toFixed(2)), ['16.67', '6.67']);
  assert.deepEqual([current.imbalancePct.date, current.imbalancePct.previousDate], ['2026-01-10', '2026-01-05']);
});

test('open interest is compared in BTC, so a higher price alone is no growth', () => {
  for (const [usd, close, btc, change, sentence] of [
    [36e9, 60_000, 600_000, 20, 'Buying and selling were balanced while open interest rose.'],
    [30e9, 60_000, 500_000, 0, 'Buying and selling were balanced while open interest was unchanged.'],
  ] as const) {
    const { current } = run(daysFrom(6, (i) => (i === 5 ? { openInterestUsd: usd, closeUsd: close } : {})));
    assert.deepEqual([current.openInterestUsd.previous, current.openInterestUsd.value], [25e9, usd]);
    assert.deepEqual([current.openInterestBtc.previous, current.openInterestBtc.value], [500_000, btc]);
    assert.equal(current.openInterestChangePct.value, change);
    assert.equal(current.interpretation, sentence);
  }
});

test('volumes are added up before the ratio, so 90/10 and 10/10 give +66.67% and not +40%', () => {
  const { current } = run(daysFrom(2, (i) => ({ takerBuyUsd: [90, 10][i], takerSellUsd: 10 })), 2 as Period);
  near(current.imbalancePct.value, 200 / 3);
});

test('equal volumes give 0%, and no volume gives no value', () => {
  assert.equal(run(daysFrom(5)).current.imbalancePct.value, 0);
  const { current } = run(daysFrom(5, () => ({ takerBuyUsd: 0, takerSellUsd: 0 })));
  assert.deepEqual(current.imbalancePct, {
    date: '2026-01-05', value: null, previousDate: null, previous: null,
    unavailable: { code: 'no_volume', detail: 'There was no taker volume up to 2026-01-05.' },
  });
  assert.deepEqual([current.periodBuyUsd.value, current.periodSellUsd.value], [0, 0]);
});

test('funding keeps the provider’s scale and is averaged over the period', () => {
  near(run(daysFrom(5)).current.averageFundingPct.value, 0.01);
  const { current } = run(daysFrom(10, (i) => ({ fundingRatePct: i / 1000 })));
  near(current.averageFundingPct.value, 0.007);
  near(current.averageFundingPct.previous, 0.002);
  assert.equal(run(daysFrom(1, () => ({ fundingRatePct: 0.0061234 })), 1).current.averageFundingPct.value, 0.0061234);
});

test('a reported funding rate of 0.01 is shown as 0.01%, and a tiny one never as zero', () => {
  assert.equal(rate(4)(run(daysFrom(5)).current.averageFundingPct.value), '0.01%');
  assert.deepEqual([0.0061234, -0.0061234, 0.25, 0, 0.0000071].map((n) => rate(4)(n)), ['0.0061%', '−0.0061%', '0.25%', '0.00%', '0.000007%']);
  assert.equal(rate(6)(-0.0061234), '−0.006123%');
});

for (const period of PERIODS) {
  test(`${period}D counts every calendar day, weekends included, and compares with the ${period} before`, () => {
    const random = pseudoRandom(200);
    const days = daysFrom(50, (i) => ({
      takerBuyUsd: 5e9 + random[i] * 1e5, takerSellUsd: 5e9 + random[i + 50] * 1e5, fundingRatePct: random[i + 100] / 1e6,
      openInterestUsd: 20e9 + random[i + 150] * 1e5, closeUsd: 60_000 + random[i],
    }));
    const { current, observations, lastCompleteDate } = run(days, period);
    assert.deepEqual(observations.map((o) => o.date), DATES.slice(0, 50));
    assert.equal(lastCompleteDate, DATES[49]);

    const imbalance = (end: number) => {
      const [buys, sells] = (['takerBuyUsd', 'takerSellUsd'] as const).map((name) => days.slice(end - period, end).reduce((sum, d) => sum + d[name]!, 0));
      return (100 * (buys - sells)) / (buys + sells);
    };
    near(current.imbalancePct.value, imbalance(50));
    near(current.imbalancePct.previous, imbalance(50 - period));
    near(current.imbalanceChangePp.value, imbalance(50) - imbalance(50 - period));
    near(current.averageFundingPct.value, days.slice(-period).reduce((sum, d) => sum + d.fundingRatePct!, 0) / period);
    const btc = (i: number) => days[i].openInterestUsd! / days[i].closeUsd!;
    near(current.openInterestChangePct.value, 100 * (btc(49) / btc(49 - period) - 1));

    const needed: [MetricName, number][] = [
      ['openInterestBtc', 1], ['periodBuyUsd', period], ['periodSellUsd', period], ['imbalancePct', period],
      ['averageFundingPct', period], ['openInterestChangePct', period + 1], ['imbalanceChangePp', 2 * period],
    ];
    for (const [metric, count] of needed) {
      observations.forEach((o, i) => {
        assert.equal(o[metric] !== null, i + 1 >= count, `${metric} with ${i + 1} days`);
        assert.equal(o.unavailable[metric]?.code, i + 1 >= count ? undefined : 'insufficient_history');
      });
    }
    // Later days never change earlier ones, and the order of the rows doesn't matter.
    assert.deepEqual(analyseFutures(days.slice(0, 45), period).observations, observations.slice(0, 45));
    assert.deepEqual(analyseFutures(days.toReversed(), period), { current, observations, lastCompleteDate });
  });
}

test('a missing day stays a gap, and every period that needs it says so', () => {
  const { current, observations } = run(daysFrom(12).toSpliced(7, 1));
  assert.equal(observations.length, 12);
  const gap = observations[7];
  assert.deepEqual([gap.date, gap.takerBuyUsd, gap.openInterestUsd, gap.fundingRatePct], ['2026-01-08', null, null, null]);
  assert.deepEqual(gap.unavailable.fundingRatePct, { code: 'missing_input', detail: 'No funding rate for 2026-01-08.' });
  assert.deepEqual(observations.map((o) => o.imbalancePct === null), [1, 1, 1, 1, 0, 0, 0, 1, 1, 1, 1, 1].map(Boolean));
  assert.deepEqual(current.imbalancePct.unavailable, { code: 'missing_input', detail: 'No taker volume for 2026-01-08.' });
  // Open interest only needs the two ends of the period.
  assert.equal(current.openInterestChangePct.value, 0);
  assert.equal(current.interpretation, 'Open interest was unchanged.');
});

test('a missing funding rate leaves the other metrics alone', () => {
  const { current, lastCompleteDate } = run(daysFrom(10, (i) => (i === 7 ? { fundingRatePct: null } : {})));
  assert.equal(current.averageFundingPct.unavailable?.detail, 'No funding rate for 2026-01-08.');
  assert.equal(current.fundingInterpretation, 'Funding is unavailable.');
  assert.deepEqual([current.imbalancePct.value, current.imbalanceChangePp.value, current.openInterestChangePct.value], [0, 0, 0]);
  assert.equal(lastCompleteDate, '2026-01-10');
});

test('each metric reports the newest day of its own feed, and different days are never joined into one sentence', () => {
  const late = (i: number): Partial<FuturesDay> => ({
    takerBuyUsd: 2e9, openInterestUsd: i > 10 ? null : 25e9 + i * 1e9, fundingRatePct: i > 9 ? null : 0.01,
  });
  const { current, lastCompleteDate } = run(daysFrom(12, late));
  assert.deepEqual([current.imbalancePct.date, current.openInterestUsd.date, current.averageFundingPct.date], ['2026-01-12', '2026-01-11', '2026-01-10']);
  assert.ok((current.openInterestChangePct.value ?? 0) > 0);
  assert.equal(current.interpretation, 'Buyers were more aggressive.');
  assert.equal(lastCompleteDate, '2026-01-10');
  assert.equal(run(daysFrom(11, late)).current.interpretation, 'Buyers were more aggressive while open interest rose.');
});

test('a feed without any data is unavailable, and the others still work', () => {
  const { current, lastCompleteDate, observations } = run(daysFrom(10, () => ({ fundingRatePct: null, closeUsd: null })));
  assert.deepEqual(current.averageFundingPct, {
    date: null, value: null, previousDate: null, previous: null, unavailable: { code: 'missing_input', detail: 'No funding rate is loaded.' },
  });
  assert.equal(current.openInterestUsd.value, 25e9);
  assert.equal(current.openInterestBtc.unavailable?.detail, 'No BTC price for 2026-01-10.');
  assert.deepEqual([current.imbalancePct.value, lastCompleteDate], [0, null]);
  assert.equal(observations[9].unavailable.averageFundingPct?.detail, 'No funding rate for 5 of these 5 days.');
  assert.deepEqual(analyseFutures([], 5), { lastCompleteDate: null, current: null, observations: [] });
});

test('a price of zero and an open interest of zero leave no value', () => {
  const free = run(daysFrom(6, (i) => (i === 5 ? { closeUsd: 0 } : {}))).current;
  assert.deepEqual([free.openInterestBtc.value, free.openInterestBtc.unavailable?.code, free.openInterestUsd.value], [null, 'invalid_price', 25e9]);
  const empty = run(daysFrom(6, (i) => (i === 0 ? { openInterestUsd: 0 } : {}))).current;
  assert.deepEqual(empty.openInterestChangePct.unavailable, { code: 'zero_open_interest', detail: 'Open interest was zero on 2026-01-01.' });
});

test('the sentence covers every combination', () => {
  const reading = (value: number | null, date = '2026-01-10'): Reading => ({ date, value, previousDate: null, previous: null, unavailable: null });
  const sentences = [1, 0, -1, null].map((a) => [1, 0, -1, null].map((b) => interpret(reading(a), reading(b))));
  assert.deepEqual(sentences, [
    ['Buyers were more aggressive while open interest rose.', 'Buyers were more aggressive while open interest was unchanged.', 'Buyers were more aggressive while exposure contracted.', 'Buyers were more aggressive.'],
    ['Buying and selling were balanced while open interest rose.', 'Buying and selling were balanced while open interest was unchanged.', 'Buying and selling were balanced while exposure contracted.', 'Buying and selling were balanced.'],
    ['Selling pressure was stronger while open interest rose.', 'Selling pressure was stronger while open interest was unchanged.', 'Selling pressure was stronger while exposure contracted.', 'Selling pressure was stronger.'],
    ['Open interest rose.', 'Open interest was unchanged.', 'Exposure contracted.', 'No reading available.'],
  ]);
  assert.equal(interpret(reading(1), reading(1, '2026-01-09')), 'Buyers were more aggressive.');
  assert.deepEqual([1, 0, -1, null].map((n) => interpretFunding(n, 5)), [
    'Longs paid shorts on average.', 'Funding averaged out to zero.', 'Shorts paid longs on average.', 'Funding is unavailable.',
  ]);
  assert.deepEqual([1, 0, -1].map((n) => interpretFunding(n, 1)), ['Longs paid shorts.', 'Neither side paid the other.', 'Shorts paid longs.']);
});

test('a day is expected two hours after it ends', () => {
  assert.equal(expectedDate(Date.parse('2026-12-26T01:59:59Z')), '2026-12-24');
  assert.equal(expectedDate(Date.parse('2026-12-26T02:00:00Z')), '2026-12-25');
});
