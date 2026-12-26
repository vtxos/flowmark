import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error The browser files have their own type check, with the DOM's types.
import { rate } from '../public/common.js';
import { calendarDays } from '../src/calendar.ts';
import { PERIODS, type Period } from '../src/demand.ts';
import {
  analyseFutures, daysFor, expectedDate, interpret, interpretFunding, pressureReadings, type DetailedObservation, type FuturesDay, type MetricName,
} from '../src/futures.ts';
import { plainRank, pressureSteps, pseudoRandom, yearBefore } from './fixtures.ts';

const DATES = calendarDays('2026-01-01', '2029-12-31');
/** Consecutive UTC days from a Thursday, equal unless told otherwise. */
const daysFrom = (count: number, own: (index: number) => Partial<FuturesDay> = () => ({})): FuturesDay[] =>
  DATES.slice(0, count).map((date, i) => ({
    date, openInterestUsd: 25e9, closeUsd: 50_000, fundingRatePct: 0.01, takerBuyUsd: 1e9, takerSellUsd: 1e9, ...own(i),
  }));
/** Uneven days, the same ones on every run. */
const unevenDays = (count: number, own: (index: number) => Partial<FuturesDay> = () => ({})) => {
  const random = pseudoRandom(5 * count);
  return daysFrom(count, (i) => ({
    takerBuyUsd: 5e9 + random[5 * i] * 1e5, takerSellUsd: 5e9 + random[5 * i + 1] * 1e5, fundingRatePct: 0.004 + random[5 * i + 2] / 1e6,
    openInterestUsd: 20e9 + random[5 * i + 3] * 1e5, closeUsd: 60_000 + random[5 * i + 4], ...own(i),
  }));
};
const run = (days: FuturesDay[], period: Period = 5) => {
  const { current, ...rest } = analyseFutures(days, period);
  assert.ok(current);
  return { current, ...rest };
};
/** Days without a gap, each with every step of its reading, as only the newest one has them on the page. */
const inDetail = (days: FuturesDay[], period: Period): DetailedObservation[] => {
  const { detail } = pressureReadings(days, period);
  return days.map((_, i) => detail(i));
};
const near = (actual: number | null | undefined, expected: number, message = '', tolerance = 1e-9) =>
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) < tolerance, `${message} ${actual} ≠ ${expected}`);

test('five days of $70B bought and $50B sold after +10% give +16.67%, up 6.67 percentage points, and a log imbalance of 0.3365', () => {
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
  assert.deepEqual([current.imbalancePct.value, current.imbalanceChangePp.value, current.adjusted.logImbalance].map((n) => n?.toFixed(4)), ['16.6667', '6.6667', '0.3365']);
  assert.deepEqual([current.imbalancePct.date, current.imbalancePct.previousDate], ['2026-01-10', '2026-01-05']);
});

test('volumes are added up before the logarithm, so a quiet day counts for less', () => {
  const [buys, sells] = [[90, 10, 10, 10, 10], [10, 30, 10, 10, 10]];
  const { adjusted } = run(daysFrom(5, (i) => ({ takerBuyUsd: buys[i], takerSellUsd: sells[i] }))).current;
  near(adjusted.logImbalance, 0.619039, '', 1e-6); // ln(130 / 70). The average of the daily logarithms would be 0.219722.
  near(adjusted.imbalancePct, 30);
});

test('the log imbalance changes its sign when buys and sells trade places, and ignores the scale', () => {
  const of = (takerBuyUsd: number, takerSellUsd: number) => run(daysFrom(1, () => ({ takerBuyUsd, takerSellUsd })), 1).current.adjusted.logImbalance;
  near(of(70, 30), 0.847298, '', 1e-6);
  assert.equal(of(30, 70), -of(70, 30)!);
  near(of(70e9, 30e9), of(70, 30)!);
  assert.equal(of(100, 100), 0);
  near(Math.tanh(of(70, 30)! / 2) * 100, 40); // How it relates to the percentage.
});

test('no volume gives no value, and trading on one side only gives its direction but no logarithm', () => {
  const none = run(daysFrom(5, () => ({ takerBuyUsd: 0, takerSellUsd: 0 }))).current;
  assert.deepEqual(none.imbalancePct, {
    date: '2026-01-05', value: null, previousDate: null, previous: null,
    unavailable: { code: 'no_volume', detail: 'There was no taker volume up to 2026-01-05.' },
  });
  assert.deepEqual([none.periodBuyUsd.value, none.periodSellUsd.value, none.adjusted.logImbalance, none.adjusted.unavailable.logImbalance?.code], [0, 0, null, 'no_volume']);
  assert.equal(none.interpretation, 'No reading available.');

  for (const [buys, sells, percent, detail, sentence] of [
    [7, 0, 100, 'Takers only bought in the period to 2028-01-20, and a ratio needs both sides.', 'Only buyers initiated trades.'],
    [0, 7, -100, 'Takers only sold in the period to 2028-01-20, and a ratio needs both sides.', 'Only sellers initiated trades.'],
  ] as const) {
    const { current, observations } = run(unevenDays(750, (i) => (i === 749 ? { takerBuyUsd: buys, takerSellUsd: sells } : {})), 1);
    const { adjusted } = current;
    assert.deepEqual([adjusted.imbalancePct, adjusted.periodBuyUsd, adjusted.periodSellUsd, current.interpretation], [percent, buys, sells, sentence]);
    for (const name of ['logImbalance', 'fundingAdjustment', 'multiplier', 'adjustedPressure', 'adjustedChange', 'adjustedPercentile'] as const) {
      assert.deepEqual([adjusted[name], adjusted.unavailable[name]], [null, { code: 'one_sided', detail }], name);
    }
    // Open interest doesn't depend on the side, and the day before is ranked as always.
    assert.ok(adjusted.openInterestAdjustment !== null && observations[748].adjustedPercentile !== null);
    assert.ok(run(unevenDays(750, (i) => (i === 749 ? { takerBuyUsd: buys, takerSellUsd: sells } : {})), 5).current.adjusted.adjustedPercentile !== null); // Over five days both sides traded.
  }
});

test('open interest is compared in BTC, so a higher price alone is no growth', () => {
  for (const [usd, close, btc, change] of [[36e9, 60_000, 600_000, 20], [30e9, 60_000, 500_000, 0]] as const) {
    const { current } = run(daysFrom(6, (i) => (i === 5 ? { openInterestUsd: usd, closeUsd: close } : {})));
    assert.deepEqual([current.openInterestUsd.previous, current.openInterestUsd.value], [25e9, usd]);
    assert.deepEqual([current.openInterestBtc.previous, current.openInterestBtc.value], [500_000, btc]);
    assert.equal(current.openInterestChangePct.value, change);
  }
  // Both rise by 10% after a history that varied.
  const days = unevenDays(400);
  Object.assign(days[399], { openInterestUsd: 1.1 * days[394].openInterestUsd!, closeUsd: 1.1 * days[394].closeUsd! });
  const { adjusted } = run(days).current;
  assert.ok(adjusted.openInterestVolatilityPp! > 1);
  near(adjusted.openInterestChangePct, 0);
  near(adjusted.openInterestAdjustment, 0);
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

/**
 * The last of 367 days, at 1D. The 365 days before it have a deviation of 4% for the change in open interest, and of 0.002
 * around a median of 0.006 for funding. `growth` and `funding` say how many of these deviations it is away from normal.
 */
function calibrated(takerBuyUsd: number, takerSellUsd: number, growth: number, funding: number): DetailedObservation {
  // One more step up than down, and one rate on the median itself, narrow the deviations by these factors.
  const [step, spread] = [4 / Math.sqrt(1 - 365 ** -2), 0.002 / Math.sqrt(364 / 365)];
  let btc = 1e6;
  const days = daysFrom(367, (i) => {
    const side = i % 2 ? 1 : -1;
    if (i) btc *= 1 + (i < 366 ? side * step : 4 * growth) / 100;
    return { openInterestUsd: btc * 50_000, fundingRatePct: 0.006 + (i < 2 ? 0 : i < 366 ? side * spread : 0.002 * funding) };
  });
  Object.assign(days[366], { takerBuyUsd, takerSellUsd });
  return run(days, 1).current.adjusted;
}

test('one deviation from normal gives the multipliers of the acceptance table, and never turns the direction', () => {
  const five = Math.log(105 / 95); // 5% more in percent of both.
  for (const [buys, growth, funding, multiplier] of [
    [105, 1, 1, 1.380797], [105, 1, -1, 1.076159], [105, -1, 1, 0.923841], [105, -1, -1, 0.619203], [95, 1, -1, 1.380797], [95, -1, 1, 0.619203], [105, 0, 0, 1],
  ]) {
    const [day, what] = [calibrated(buys, 200 - buys, growth, funding), `${buys} ${growth} ${funding}`];
    const imbalance = buys > 100 ? five : -five;
    near(day.openInterestVolatilityPp, 4, what);
    near(day.fundingVolatilityPp, 0.002, what);
    near(day.medianFundingPct, 0.006, what);
    near(day.openInterestAdjustment, 0.3 * Math.tanh(growth), what);
    near(day.fundingAdjustment, 0.2 * Math.tanh(Math.sign(imbalance) * funding), what);
    near(day.multiplier, multiplier, what, 1e-6);
    near(day.logImbalance, imbalance, what);
    near(day.adjustedPressure, imbalance * multiplier, what, 1e-6);
  }
});

test('$41.32B bought and $40.75B sold read +0.013891, and +0.019180 with open interest and funding one deviation up', () => {
  const day = calibrated(41.32e9, 40.75e9, 1, 1);
  near(day.imbalancePct, 0.694529, '', 1e-6);
  near(day.logImbalance, 0.013891, '', 1e-6);
  near(day.multiplier, 1.380797, '', 1e-6);
  near(day.adjustedPressure, 0.01918, '', 1e-6);
  near(day.imbalancePct! * day.multiplier!, 0.959004, '', 1e-6); // The same reading in the percentage points of version 1.
  assert.equal(calibrated(100, 100, 1, 1).adjustedPressure, 0);
  // Fully calibrated itself, but ranked among readings that were not.
  assert.deepEqual([day.earlierOpenInterest, day.earlierFunding, day.provisional], [365, 365, ['adjustedPercentile']]);
});

test('extreme open interest and funding move the multiplier to 0.5 or 1.5 and no further', () => {
  for (const [growth, funding, multiplier] of [[1e6, 1e6, 1.5], [1e6, -1e6, 1.1], [-24.9, -1e6, 0.5], [-24.9, 1e6, 0.9]]) {
    const day = calibrated(2, 1, growth, funding);
    near(day.multiplier, multiplier);
    assert.ok(day.multiplier! >= 0.5 && day.multiplier! <= 1.5);
    near(day.adjustedPressure, Math.LN2 * multiplier);
  }
});

test('what never varied adjusts nothing and says so, also when rounding makes it look as if it had', () => {
  // Always the same BTC amount at a price that moves.
  const close = (i: number) => 60_000 + 137.7 * (i % 11);
  const steady = (own: (i: number) => Partial<FuturesDay> = () => ({})) =>
    run(unevenDays(400, (i) => ({ closeUsd: close(i), openInterestUsd: 333_333.3 * close(i), ...own(i) })));
  const { adjusted } = steady().current;
  assert.ok(adjusted.openInterestVolatilityPp! < 1e-12);
  assert.deepEqual([adjusted.openInterestAdjustment, adjusted.fallbacks], [0, { openInterestAdjustment: { code: 'no_variation', detail: 'The change in open interest was the same on all earlier days, so it doesn’t adjust the reading.' } }]);
  assert.ok(adjusted.fundingAdjustment !== 0);
  near(adjusted.multiplier, 1 + adjusted.fundingAdjustment!);
  // Not even a jump counts then, because there is no usual size to compare it with.
  assert.equal(steady((i) => (i === 399 ? { openInterestUsd: 1e6 * close(i) } : {})).current.adjusted.openInterestAdjustment, 0);

  const both = steady(() => ({ fundingRatePct: 0.01 })).current.adjusted;
  assert.deepEqual([both.multiplier, both.adjustedPressure, Object.keys(both.fallbacks)], [1, both.logImbalance, ['openInterestAdjustment', 'fundingAdjustment']]);
  assert.equal(both.fallbacks.fundingAdjustment?.detail, 'Average funding was the same on all earlier days, so it doesn’t adjust the reading.');
  assert.deepEqual(run(unevenDays(400)).current.adjusted.fallbacks, {});
  // What is missing stays missing, instead of passing for something that doesn't count.
  const missing = steady((i) => (i === 394 ? { openInterestUsd: null } : {})).current.adjusted;
  assert.deepEqual([missing.openInterestAdjustment, missing.adjustedPressure, missing.fallbacks], [null, null, {}]);
});

for (const period of PERIODS) {
  test(`${period}D counts every calendar day, weekends included, and follows the formulas worked out one by one`, () => {
    const gap = 600;
    const days = unevenDays(daysFor(60, period), (i) => (i === gap ? { openInterestUsd: null } : {}));
    const { current, observations, lastCompleteDate } = run(days, period);
    const last = days.length - 1;
    assert.deepEqual(observations.map((o) => o.date), DATES.slice(0, days.length));
    const steps = inDetail(days, period);
    assert.deepEqual([lastCompleteDate, current.adjusted], [DATES[last], steps[last]]);
    // The history has the same values, without the steps in between.
    const { unavailable: _, ...shown } = observations[last];
    assert.deepEqual(Object.keys(steps[last]).filter((name) => !(name in observations[last])), [
      'openInterestVolatilityPp', 'fundingVolatilityPp', 'openInterestAdjustment', 'fundingAdjustment', 'earlierOpenInterest', 'earlierFunding', 'earlierAdjusted', 'fallbacks',
    ]);
    observations.forEach((o, i) => {
      for (const name of Object.keys(shown) as (keyof typeof shown)[]) assert.deepEqual(o[name], steps[i][name], `${name} ${o.date}`);
      assert.deepEqual({ ...steps[i].unavailable, ...o.unavailable }, steps[i].unavailable);
    });

    const percent = (end: number) => {
      const [buys, sells] = (['takerBuyUsd', 'takerSellUsd'] as const).map((name) => days.slice(end - period + 1, end + 1).reduce((sum, d) => sum + d[name]!, 0));
      return (100 * (buys - sells)) / (buys + sells);
    };
    near(current.imbalancePct.value, percent(last));
    near(current.imbalancePct.previous, percent(last - period));
    near(current.imbalanceChangePp.value, percent(last) - percent(last - period));

    const { imbalance, growth, funding, multiplier, adjusted } = pressureSteps(days, period);
    steps.forEach((o, i) => {
      const earlier = yearBefore(adjusted, i, 365);
      const expected: [MetricName, number][] = [
        ['logImbalance', imbalance[i]], ['openInterestChangePct', growth[i]], ['averageFundingPct', funding[i]], ['multiplier', multiplier[i]], ['adjustedPressure', adjusted[i]],
        ['adjustedChange', adjusted[i] - adjusted[i - period]], ['adjustedPercentile', Number.isNaN(adjusted[i]) || earlier.length < 292 ? NaN : plainRank(adjusted[i], earlier)],
      ];
      for (const [name, value] of expected) {
        if (Number.isNaN(value)) assert.ok(o[name] === null && o.unavailable[name], `${name} ${o.date}`);
        else near(o[name], value, `${name} ${o.date}`);
      }
      assert.deepEqual([o.earlierOpenInterest, o.earlierFunding, o.earlierAdjusted], [growth, funding, adjusted].map((values) => yearBefore(values, i, 365).length));
      // Two changes in open interest lack an end, and they are missing in the year after them.
      const isShort = (day: number) => day < 365 + period || (day > gap && day <= gap + period + 365);
      if (!Number.isNaN(adjusted[i])) assert.equal(o.provisional.includes('adjustedPressure'), isShort(i), o.date);
      if (o.adjustedPercentile !== null) assert.equal(o.provisional.includes('adjustedPercentile'), true);
    });
    assert.deepEqual([observations[gap].unavailable.adjustedPressure, observations[gap + period].unavailable.openInterestChangePct?.detail], [{ code: 'missing_input', detail: `No open interest for ${DATES[gap]}.` }, `No open interest for ${DATES[gap]}.`]);

    // Later days never change earlier ones, a corrected one changes no earlier one, and the order of the rows doesn't matter.
    assert.deepEqual(analyseFutures(days.slice(0, 700), period).observations, observations.slice(0, 700));
    const corrected = days.map((day, i) => (i === 500 ? { ...day, takerBuyUsd: 9e9, fundingRatePct: 0.02, openInterestUsd: 3e10 } : day));
    const after = analyseFutures(corrected, period).observations;
    assert.deepEqual(after.slice(0, 500), observations.slice(0, 500));
    assert.ok(after[500].adjustedPressure !== observations[500].adjustedPressure && after[last].adjustedPercentile !== null);
    near(after[last].adjustedPressure, pressureSteps(corrected, period).adjusted[last]);
    assert.deepEqual(analyseFutures(days.with(5, days[6]).with(6, days[5]), period), { current, observations, lastCompleteDate });
  });

  test(`${period}D needs ${period + 31} days for a reading, ${period + 323} for a rank and ${period + 731} for one with a full history`, () => {
    const observations = inDetail(unevenDays(period + 740), period);
    const needed: [MetricName, number][] = [
      ['openInterestBtc', 1], ['periodBuyUsd', period], ['periodSellUsd', period], ['imbalancePct', period], ['logImbalance', period], ['averageFundingPct', period],
      ['openInterestChangePct', period + 1], ['imbalanceChangePp', 2 * period], ['medianFundingPct', period + 30], ['fundingVolatilityPp', period + 30],
      ['openInterestVolatilityPp', period + 31], ['openInterestAdjustment', period + 31], ['multiplier', period + 31], ['adjustedPressure', period + 31],
      ['adjustedChange', 2 * period + 31], ['adjustedPercentile', period + 31 + 292],
    ];
    for (const [metric, count] of needed) {
      observations.forEach((o, i) => {
        assert.equal(o[metric] !== null, i + 1 >= count, `${metric} with ${i + 1} days`);
        assert.equal(o.unavailable[metric]?.code, i + 1 >= count ? undefined : 'insufficient_history');
      });
    }
    observations.forEach((o, i) => {
      const provisional = [...(i + 1 >= period + 31 && i + 1 < period + 366 ? ['adjustedPressure'] : []), ...(i + 1 >= period + 323 && i + 1 < period + 731 ? ['adjustedPercentile'] : [])];
      assert.deepEqual(o.provisional, provisional, `with ${i + 1} days`);
    });
    assert.equal(observations[period + 29].unavailable.adjustedPressure?.detail, 'Needs at least 30 of the 365 earlier changes in open interest, and only 29 are available.');
    assert.equal(observations[period + 321].unavailable.adjustedPercentile?.detail, 'Needs at least 292 of the 365 earlier adjusted readings, and only 291 are available.');
    assert.deepEqual([period + 321, period + 322, period + 394, period + 395].map((i) => observations[i].earlierAdjusted), [291, 292, 364, 365]);

    // As many days as the page reads give the same year as all of them.
    const all = unevenDays(daysFor(90, period) + 50);
    assert.deepEqual(analyseFutures(all.slice(50), period, 90), analyseFutures(all, period, 90));
  });
}

test('a rank counts lower readings in full and equal ones by half', () => {
  // Nothing but the imbalance varies, so the multiplier stays at 1.
  const rankOf = (earlier: number[], now: number) => {
    const levels = [...Array(31).fill(0), ...earlier, now];
    return run(daysFrom(levels.length, (i) => ({ takerBuyUsd: 100 + levels[i], takerSellUsd: 100 - levels[i] })), 1).current.adjusted;
  };
  const list = (lower: number, tied: number, higher: number) => [...Array(lower).fill(-1), ...Array(tied).fill(0), ...Array(higher).fill(1)];
  for (const [lower, tied, higher, percentile] of [[218, 2, 145, 60], [0, 0, 365, 0], [365, 0, 0, 100], [0, 365, 0, 50]]) {
    const day = rankOf(list(lower, tied, higher), 0);
    assert.deepEqual([day.earlierAdjusted, day.adjustedPercentile, day.multiplier], [365, percentile, 1]);
  }
});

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
  assert.equal(current.interpretation, 'No reading available.');
});

test('one day without volumes makes the ranks of the year after it provisional, and nothing else', () => {
  const { adjusted } = run(unevenDays(1_000, (i) => (i === 900 ? { takerBuyUsd: null } : {})), 1).current;
  assert.deepEqual([adjusted.earlierOpenInterest, adjusted.earlierFunding, adjusted.earlierAdjusted, adjusted.provisional], [365, 365, 364, ['adjustedPercentile']]);
});

test('a missing funding rate leaves out the adjusted reading and keeps the other metrics', () => {
  const { current, lastCompleteDate } = run(unevenDays(400, (i) => (i === 397 ? { fundingRatePct: null } : {})));
  const missing = { code: 'missing_input', detail: `No funding rate for ${DATES[397]}.` };
  assert.deepEqual([current.averageFundingPct.unavailable, current.fundingInterpretation, lastCompleteDate], [missing, 'Funding is unavailable.', DATES[399]]);
  const { adjusted } = current;
  for (const name of ['fundingAdjustment', 'multiplier', 'adjustedPressure', 'adjustedPercentile'] as const) assert.deepEqual([adjusted[name], adjusted.unavailable[name]], [null, missing], name);
  for (const name of ['logImbalance', 'imbalancePct', 'openInterestChangePct', 'openInterestAdjustment', 'medianFundingPct'] as const) assert.equal(typeof adjusted[name], 'number', name);
  assert.match(current.interpretation, /^(Buyers|Sellers) initiated more volume\.$/); // Not a word about what can't be said.
});

test('each metric ends on the newest day of its own feed, and the adjusted reading on the newest one that all feeds have', () => {
  const late = (i: number): Partial<FuturesDay> => (i > 398 ? { openInterestUsd: i > 399 ? null : 21e9, fundingRatePct: null } : {});
  const days = unevenDays(402, late);
  const { current, observations, lastCompleteDate } = run(days);
  assert.deepEqual([current.imbalancePct.date, current.openInterestUsd.date, current.averageFundingPct.date, lastCompleteDate], [DATES[401], DATES[399], DATES[398], DATES[398]]);
  const complete = inDetail(days, 5)[398];
  assert.deepEqual([current.adjusted, current.interpretation], [complete, interpret(complete)]);
  assert.deepEqual([observations[401].adjustedPressure, observations[401].unavailable.adjustedPressure?.detail], [null, `No open interest for ${DATES[401]}.`]);
  assert.deepEqual(analyseFutures(days, 5, 2).current, current); // Even if none of the days shown has all feeds.
});

test('a feed without any data is unavailable, and the others still work', () => {
  const { current, lastCompleteDate, observations } = run(daysFrom(10, () => ({ fundingRatePct: null, closeUsd: null })));
  assert.deepEqual(current.averageFundingPct, {
    date: null, value: null, previousDate: null, previous: null, unavailable: { code: 'missing_input', detail: 'No funding rate is loaded.' },
  });
  assert.equal(current.openInterestUsd.value, 25e9);
  assert.equal(current.openInterestBtc.unavailable?.detail, 'No BTC price for 2026-01-10.');
  assert.deepEqual([current.imbalancePct.value, lastCompleteDate, current.adjusted.date], [0, null, '2026-01-10']);
  assert.deepEqual([current.adjusted.adjustedPressure, current.adjusted.unavailable.adjustedPressure?.detail], [null, 'No BTC price for 2026-01-10.']);
  assert.equal(observations[9].unavailable.averageFundingPct?.detail, 'No funding rate for 5 of these 5 days.');
  assert.deepEqual(analyseFutures([], 5), { lastCompleteDate: null, current: null, observations: [] });
});

test('a price of zero, an open interest of zero and numbers that can’t be right leave no value', () => {
  const free = run(daysFrom(6, (i) => (i === 5 ? { closeUsd: 0 } : {}))).current;
  assert.deepEqual([free.openInterestBtc.value, free.openInterestBtc.unavailable?.code, free.openInterestUsd.value], [null, 'invalid_price', 25e9]);
  const empty = run(daysFrom(6, (i) => (i === 0 ? { openInterestUsd: 0 } : {}))).current;
  assert.deepEqual(empty.openInterestChangePct.unavailable, { code: 'zero_open_interest', detail: 'Open interest was zero on 2026-01-01.' });
  assert.equal(run(daysFrom(6, (i) => (i === 5 ? { openInterestUsd: 0 } : {}))).current.openInterestChangePct.value, -100); // Everything closed is a change.
  for (const [name, what] of [['openInterestUsd', 'open interest'], ['closeUsd', 'BTC price'], ['takerBuyUsd', 'taker volume'], ['takerSellUsd', 'taker volume'], ['fundingRatePct', 'funding rate']] as const) {
    for (const wrong of [NaN, Infinity, -Infinity, ...(name === 'fundingRatePct' ? [] : [-1])]) {
      const { observations, lastCompleteDate } = run(unevenDays(400, (i) => (i === 399 ? { [name]: wrong } : {})));
      const day = observations[399];
      assert.deepEqual([day[name], day.adjustedPressure, day.unavailable[name], lastCompleteDate], [null, null, { code: 'missing_input', detail: `No ${what} for ${DATES[399]}.` }, DATES[398]], `${name} ${wrong}`);
      assert.ok(Object.values(day).every((value) => typeof value !== 'number' || Number.isFinite(value)));
    }
  }
  // Too large to add up.
  const huge = run(daysFrom(5, () => ({ takerBuyUsd: 1e308 }))).current;
  assert.deepEqual([huge.periodBuyUsd.unavailable?.code, huge.imbalancePct.unavailable?.code], ['not_finite', 'not_finite']);
});

test('the sentence says which side led and what open interest and funding make of it', () => {
  const sentenceOf = (buys: number, growth: number, funding: number) => interpret(calibrated(buys, 200 - buys, growth, funding));
  assert.equal(sentenceOf(105, 1, 1), 'Buyers initiated more volume. Outstanding exposure grew and funding was above its usual level, strengthening the reading.');
  assert.equal(sentenceOf(105, 1, -1), 'Buyers initiated more volume. Outstanding exposure grew but funding was below its usual level, on balance strengthening the reading.');
  assert.equal(sentenceOf(105, -1, 1), 'Buyers initiated more volume. Outstanding exposure shrank but funding was above its usual level, on balance weakening the reading.');
  assert.equal(sentenceOf(95, 1, -1), 'Sellers initiated more volume. Outstanding exposure grew and funding was below its usual level, strengthening the reading.');
  assert.equal(sentenceOf(95, -1, 1), 'Sellers initiated more volume. Outstanding exposure shrank and funding was above its usual level, weakening the reading.');
  assert.equal(sentenceOf(105, 0, 1), 'Buyers initiated more volume. Outstanding exposure was unchanged and funding was above its usual level, strengthening the reading.');
  assert.equal(sentenceOf(95, 0, 0), 'Sellers initiated more volume. Outstanding exposure was unchanged and funding was at its usual level, leaving the reading unchanged.');
  assert.equal(sentenceOf(100, 1, 1), 'Buyers and sellers initiated the same volume.');
  assert.deepEqual([1, 0, -1, null].map((n) => interpretFunding(n, 5)), [
    'Longs paid shorts on average.', 'Funding averaged out to zero.', 'Shorts paid longs on average.', 'Funding is unavailable.',
  ]);
  assert.deepEqual([1, 0, -1].map((n) => interpretFunding(n, 1)), ['Longs paid shorts.', 'Neither side paid the other.', 'Shorts paid longs.']);
});

test('a day is expected two hours after it ends', () => {
  assert.equal(expectedDate(Date.parse('2026-12-26T01:59:59Z')), '2026-12-24');
  assert.equal(expectedDate(Date.parse('2026-12-26T02:00:00Z')), '2026-12-25');
});
