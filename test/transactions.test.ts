import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calendarDays } from '../src/calendar.ts';
import {
  analyseTransactions, daysFor, expectedDate, feeReadings, interpret, labelOf, PERIODS, type DetailedObservation, type MetricName, type Period, type TransactionsDay,
} from '../src/transactions.ts';
import { feeSteps, plainRank, pseudoRandom, yearBefore } from './fixtures.ts';

const DATES = calendarDays('2024-10-01', '2027-12-31');
/** Consecutive UTC days, equal unless told otherwise. */
const daysFrom = (count: number, own: (index: number) => Partial<TransactionsDay> = () => ({})): TransactionsDay[] =>
  DATES.slice(0, count).map((date, i) => ({ date, feesSats: 5e8, blocks: 144, pendingFeesSats: 12_345_678.5, coverage: 1, ...own(i) }));
/** Uneven days, the same ones on every run. */
const unevenDays = (count: number, own: (index: number) => Partial<TransactionsDay> = () => ({})) => {
  const random = pseudoRandom(5 * count);
  const pick = (i: number, k: number, low: number, width: number) => low + Math.floor((width * (random[5 * i + k] + 10_000)) / 20_001);
  return daysFrom(count, (i) => ({ feesSats: pick(i, 0, 2e8, 9e8), blocks: pick(i, 1, 110, 70), pendingFeesSats: pick(i, 2, 2e8, 9e8) / 24, ...own(i) }));
};
const run = (days: TransactionsDay[], period: Period = 7) => {
  const { current, ...rest } = analyseTransactions(days, period);
  assert.ok(current);
  return { current, ...rest };
};
/** Days without a gap, each with every step of its reading, as only the newest one has them on the page. */
const inDetail = (days: TransactionsDay[], period: Period): DetailedObservation[] => {
  const { detail } = feeReadings(days, period);
  return days.map((_, i) => detail(i));
};
const near = (actual: number | null | undefined, expected: number, message = '', tolerance = 1e-9) =>
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) < tolerance, `${message} ${actual} ≠ ${expected}`);

/**
 * 367 days to look at with 1D. The last one has 40 BTC of fees in 1,000 blocks, and 0.12 BTC pending. Over the 365 days before it, pending
 * fees were worth a median of `median` blocks, with a deviation of `spread` for the logarithm, and momentum had one of
 * ln(0.04 / 0.024). The day before paid `before` BTC per block.
 */
function calibrated({ before = 0.04, median = 3, spread = Math.log(3) } = {}) {
  // One value on the median itself, and one more step down than up, narrow the deviations by these factors.
  const [far, step] = [spread / Math.sqrt(364 / 365), Math.log(0.04 / 0.024) / Math.sqrt(1 - 365 ** -2)];
  return daysFrom(367, (i) => {
    if (i === 366) return { feesSats: 40e8, blocks: 1_000, pendingFeesSats: 0.12e8 };
    const paid = i % 2 ? before : before * Math.exp(step);
    return { feesSats: 144 * paid * 1e8, pendingFeesSats: median * paid * 1e8 * Math.exp(i < 2 ? 0 : i % 2 ? far : -far) };
  });
}
const lastOf = (days: TransactionsDay[], own: Partial<TransactionsDay> = {}) => run(days.with(-1, { ...days.at(-1)!, ...own }), 1).current;

test('a level and a pace that are both usual leave 0.04 BTC per block as they are', () => {
  const day = lastOf(calibrated());
  near(day.feesPerBlock, 0.04);
  near(day.pendingFeesBtc, 0.12);
  near(day.pendingBlocks, 3);
  near(day.medianPendingBlocks, 3);
  near(day.pendingVolatility, Math.log(3));
  near(day.momentumVolatility, Math.log(0.04 / 0.024));
  for (const [name, value] of [['feeMomentum', 0], ['pendingAdjustment', 0], ['momentumAdjustment', 0], ['multiplier', 1], ['adjustedFeesPerBlock', 0.04]] as const) near(day[name], value, name);
  assert.deepEqual([day.earlierPending, day.earlierPendingAboveZero, day.earlierMomentum, day.provisional], [365, 365, 365, []]);
});

test('a level and a pace one deviation above normal turn 0.04 BTC per block into 0.055232', () => {
  const day = lastOf(calibrated({ before: 0.024, median: 1 }));
  near(day.feeMomentum, Math.log(0.04 / 0.024));
  near(day.pendingBlocks, 3);
  near(day.medianPendingBlocks, 1);
  near(day.pendingAdjustment, 0.228478, '', 1e-6);
  near(day.momentumAdjustment, 0.152319, '', 1e-6);
  near(day.multiplier, 1.380797, '', 1e-6);
  near(day.adjustedFeesPerBlock, 0.055232, '', 1e-6);
});

test('an empty mempool takes the full 0.30, and fees after a period without any add the full 0.20', () => {
  const days = calibrated();
  const empty = lastOf(days, { pendingFeesSats: 0 });
  assert.deepEqual([empty.pendingFeesBtc, empty.pendingBlocks, empty.pendingAdjustment], [0, 0, -0.3]);
  near(empty.adjustedFeesPerBlock, 0.04 * 0.7);

  const rise = lastOf(days.with(365, { ...days[365], feesSats: 0 }));
  assert.deepEqual([rise.momentumAdjustment, rise.feeMomentum, rise.unavailable.feeMomentum], [0.2, null, { code: 'no_fees', detail: `No fees were paid in the period to ${DATES[365]}.` }]);
  near(rise.multiplier, 1.2 + rise.pendingAdjustment!);
  assert.match(rise.interpretation, /^Fees per block rose /);
  assert.deepEqual([rise.earlierPending, rise.earlierMomentum, rise.provisional], [364, 364, ['adjustedFeesPerBlock']]);
  // Extreme values get no further than that.
  for (const [feesSats, pendingFeesSats, multiplier] of [[1e-99, 1e99, 1.1], [1e99, 1e-99, 0.9], [1e-99, 0, 0.5]]) near(lastOf(days, { feesSats, pendingFeesSats }).multiplier, multiplier);
  assert.equal(lastOf(days.with(365, { ...days[365], feesSats: 0 }), { feesSats: 1, pendingFeesSats: 1e99 }).multiplier, 1.5);
  // It takes a usual size of momentum. What stands in the way is the short history then, not the period without fees.
  assert.equal(run(daysFrom(9, (i) => (i === 7 ? { feesSats: 0 } : {})), 1).current.unavailable.momentumAdjustment?.code, 'insufficient_history');
  // The day after an empty mempool lacks one value itself, though all those it is ranked among are complete.
  assert.deepEqual(run(unevenDays(1_000, (i) => (i === 998 ? { pendingFeesSats: 0 } : {})), 1).current.provisional, ['adjustedFeesPerBlock', 'score']);
});

test('a period without fees reads zero, and its logarithms stay undefined', () => {
  const days = calibrated();
  const noFees = { code: 'no_fees', detail: `No fees were paid in the period to ${DATES[366]}.` };
  const day = lastOf(days, { feesSats: 0 });
  assert.deepEqual([day.feesPerBlock, day.adjustedFeesPerBlock, day.pendingFeesBtc, day.interpretation], [0, 0, 0.12, 'No fees were paid.']);
  for (const name of ['pendingBlocks', 'feeMomentum', 'pendingAdjustment', 'momentumAdjustment', 'multiplier'] as const) assert.deepEqual([day[name], day.unavailable[name]], [null, noFees], name);
  assert.equal(run([{ ...days[0], feesSats: 0 }], 1).current.adjustedFeesPerBlock, 0); // It takes no history, but all inputs.
  for (const [own, what] of [[{ feesSats: 0, pendingFeesSats: null }, 'pending fee data'], [{ feesSats: null }, 'fee data']] as const) {
    const newest = run(days.with(366, { ...days[366], ...own }), 1).observations[366];
    assert.deepEqual([newest.adjustedFeesPerBlock, newest.unavailable.adjustedFeesPerBlock], [null, { code: 'missing_input', detail: `No ${what} for ${DATES[366]}.` }]);
  }
});

test('days without fees and empty mempools are kept out of the calibration, count as readings, and tie with each other', () => {
  const isQuiet = (i: number) => i % 11 === 0;
  const days = unevenDays(1_100, (i) => (isQuiet(i) ? { feesSats: 0 } : i % 10 === 1 ? { pendingFeesSats: 0 } : {}));
  const observations = inDetail(days, 1);
  const day = observations[1_089]; // 99 × 11.
  const window = Array.from({ length: 365 }, (_, k) => 1_089 - 365 + k);
  const quiet = window.filter(isQuiet).length;
  assert.equal(quiet, 33);
  assert.deepEqual([day.adjustedFeesPerBlock, day.earlierAdjusted, day.score], [0, 365, (50 * quiet) / 365]);
  assert.deepEqual(
    [day.earlierPending, day.earlierPendingAboveZero, day.earlierMomentum],
    [365 - quiet, window.filter((i) => !isQuiet(i) && i % 10 !== 1).length, window.filter((i) => !isQuiet(i) && !isQuiet(i - 1)).length],
  );
  // It needs no calibration itself, but those it is ranked among do.
  assert.deepEqual(day.provisional, ['score']);
  // The median counts the empty mempools.
  const ratios = window.filter((i) => !isQuiet(i)).map((i) => (days[i].pendingFeesSats! * days[i].blocks!) / days[i].feesSats!).sort((a, b) => a - b);
  near(observations[1_089].medianPendingBlocks, (ratios[165] + ratios[166]) / 2 || NaN);
  assert.equal(ratios.length, 332);
  assert.ok(ratios[30] === 0);
  assert.ok(observations.every((o) => Object.values(o).every((value) => typeof value !== 'number' || Number.isFinite(value))));
});

test('a mempool that is usually empty is no level to compare with', () => {
  const { observations, current } = run(unevenDays(800, (i) => (i % 5 > 1 && i < 799 ? { pendingFeesSats: 0 } : {})), 1);
  assert.deepEqual([current.medianPendingBlocks, current.earlierPending, current.earlierPendingAboveZero], [0, 365, 146]);
  // Too few values for the deviation say so first where there are too few of them, and the median if there are enough.
  assert.deepEqual(current.unavailable.pendingAdjustment, { code: 'zero_median', detail: 'The median of the earlier pending fees is zero, so there is no level to compare with.' });
  assert.deepEqual([current.multiplier, current.adjustedFeesPerBlock, current.score, current.interpretation], [null, null, null, '']);
  assert.equal(typeof current.momentumAdjustment, 'number');
  assert.equal(current.unavailable.pendingVolatility?.detail, 'Needs at least 292 of the 365 earlier values of pending fees above zero, and only 146 are available.');
  assert.ok(observations.every((o) => o.adjustedFeesPerBlock === null));
});

test('what never varied adjusts nothing and says so, not even with an empty mempool', () => {
  const reason = (what: string) => ({ code: 'no_variation', detail: `${what} was the same on all earlier days, so it doesn’t adjust the reading.` });
  const both = run(daysFrom(1_000)).current;
  assert.deepEqual([both.multiplier, both.adjustedFeesPerBlock, both.score, both.label], [1, both.feesPerBlock, 50, 'Moderate']);
  assert.deepEqual(both.fallbacks, { pendingAdjustment: reason('The level of pending fees'), momentumAdjustment: reason('Momentum') });

  // Pending fees always worth three blocks of the day's fees, which vary.
  const steady = unevenDays(1_000).map((day, i) => ({ ...day, pendingFeesSats: i < 999 ? (3 * day.feesSats!) / day.blocks! : 0 }));
  const { current } = run(steady, 1);
  assert.ok(current.pendingVolatility! < 1e-12);
  assert.deepEqual([current.pendingAdjustment, current.fallbacks], [0, { pendingAdjustment: reason('The level of pending fees') }]);
  assert.ok(current.momentumAdjustment !== 0);
  assert.deepEqual(run(unevenDays(1_000)).current.fallbacks, {});
  // What is missing stays missing, instead of passing for something that doesn't count.
  for (const [day, gap, missing, other] of [[995, 'pendingFeesSats', 'pendingAdjustment', 'momentumAdjustment'], [990, 'feesSats', 'momentumAdjustment', 'pendingAdjustment']] as const) {
    const { [missing]: adjustment, adjustedFeesPerBlock, fallbacks } = run(daysFrom(1_000, (i) => (i === day ? { [gap]: null } : {}))).current;
    assert.deepEqual([adjustment, adjustedFeesPerBlock, Object.keys(fallbacks)], [null, null, [other]]);
  }
});

test('rising fees also lower what pending fees are worth, so the reading can fall while fees rise', () => {
  // The last day at 30 to 50 BTC of fees, with the same pending fees and the same history.
  const sweep = (spread: number) => {
    const days = calibrated({ spread });
    return Array.from({ length: 41 }, (_, i) => lastOf(days, { feesSats: (30 + i / 2) * 1e8 }));
  };
  const isRising = (values: (number | null)[]) => values.slice(1).every((value, i) => value! > values[i]!);
  for (const spread of [Math.log(3), 0.05]) {
    const days = sweep(spread);
    assert.equal(new Set(days.map((d) => [d.pendingFeesBtc, d.medianPendingBlocks, d.pendingVolatility, d.momentumVolatility].join())).size, 1);
    assert.ok(isRising(days.map((d) => d.feesPerBlock)) && isRising(days.map((d) => d.momentumAdjustment)));
    assert.ok(isRising(days.map((d) => -d.pendingAdjustment!)));
    days.forEach((d) => near(d.adjustedFeesPerBlock, d.feesPerBlock! * (1 + 0.3 * Math.tanh(Math.log(0.12 / d.feesPerBlock! / 3) / spread) + 0.2 * Math.tanh(Math.log(d.feesPerBlock! / 0.04) / Math.log(0.04 / 0.024)))));
  }
  // It follows the fees where pending fees usually vary a lot, and turns around where they hardly do.
  assert.ok(isRising(sweep(Math.log(3)).map((d) => d.adjustedFeesPerBlock)));
  const [less, more] = [16, 24].map((i) => sweep(0.05)[i]);
  assert.deepEqual([less, more].map((d) => d.feesPerBlock?.toFixed(3)), ['0.038', '0.042']);
  assert.ok(less.adjustedFeesPerBlock! > 1.3 * more.adjustedFeesPerBlock!);
});

test('1 BTC in 100 blocks and 6 BTC in 200 blocks make 7/300 BTC per block, not the average of the two days', () => {
  const { current } = run(daysFrom(2, (i) => ({ feesSats: [1e8, 6e8][i], blocks: [100, 200][i], pendingFeesSats: [1e7, 6e7][i] })), 2 as Period);
  near(current.feesPerBlock, 7 / 300);
  near(current.pendingFeesBtc, 0.35);
  near(current.pendingBlocks, 15);
});

for (const period of PERIODS) {
  test(`${period}D follows the formulas worked out one by one, without looking ahead`, () => {
    const gap = 600;
    const days = unevenDays(daysFor(60, period), (i) => (i === gap ? { pendingFeesSats: null } : {}));
    const { current, observations, lastCompleteDate } = run(days, period);
    const last = days.length - 1;
    assert.deepEqual(observations.map((o) => o.date), DATES.slice(0, days.length));
    assert.deepEqual([lastCompleteDate, current.date, current.startDate], [DATES[last], DATES[last], DATES[last - period + 1]]);
    const { startDate, label, interpretation, ...newest } = current;
    const steps = inDetail(days, period);
    assert.deepEqual([newest, label, interpretation], [steps[last], labelOf(newest.score!), interpret(newest)]);
    // The history has the same values, without the steps in between.
    const { unavailable: _, ...shown } = observations[last];
    assert.deepEqual(Object.keys(steps[last]).filter((name) => !(name in observations[last])), [
      'pendingVolatility', 'momentumVolatility', 'pendingAdjustment', 'momentumAdjustment', 'earlierPending', 'earlierPendingAboveZero', 'earlierMomentum', 'earlierAdjusted', 'fallbacks',
    ]);
    observations.forEach((o, i) => {
      for (const name of Object.keys(shown) as (keyof typeof shown)[]) assert.deepEqual(o[name], steps[i][name], `${name} ${o.date}`);
      assert.deepEqual({ ...steps[i].unavailable, ...o.unavailable }, steps[i].unavailable);
    });

    const { fees, pending, ratio, momentum, multiplier, adjusted } = feeSteps(days, period);
    const scores = adjusted.map((value, i) => {
      const earlier = yearBefore(adjusted, i, 365);
      return Number.isNaN(value) || earlier.length < 292 ? NaN : plainRank(value, earlier);
    });
    steps.forEach((o, i) => {
      const expected: [MetricName, number][] = [
        ['feesPerBlock', fees[i]], ['pendingFeesBtc', pending[i]], ['pendingBlocks', ratio[i]], ['feeMomentum', momentum[i]], ['multiplier', multiplier[i]],
        ['adjustedFeesPerBlock', adjusted[i]], ['score', scores[i]], ['scoreChange', scores[i] - scores[i - period]],
      ];
      for (const [name, value] of expected) {
        if (Number.isNaN(value)) assert.ok(o[name] === null && o.unavailable[name], `${name} ${o.date}`);
        else near(o[name], value, `${name} ${o.date}`);
      }
      assert.deepEqual([o.earlierPending, o.earlierPendingAboveZero, o.earlierMomentum, o.earlierAdjusted], [ratio, ratio, momentum, adjusted].map((values) => yearBefore(values, i, 365).length));
      // The missing day leaves a whole period without pending fees, and that is missing in the year after it.
      const isShort = i < 2 * period + 364 || (i > gap && i < gap + period + 365);
      if (!Number.isNaN(adjusted[i])) assert.equal(o.provisional.includes('adjustedFeesPerBlock'), isShort, o.date);
      if (o.score !== null) assert.equal(o.provisional.includes('score'), true);
    });
    assert.ok(scores.slice(-60).every((score) => !Number.isNaN(score)));
    assert.deepEqual(observations[gap + period - 1].unavailable.score, { code: 'missing_input', detail: `No pending fee data for ${DATES[gap]}.` });

    // Later days never change earlier ones, a corrected one changes no earlier one, and the order of the rows doesn't matter.
    assert.deepEqual(analyseTransactions(days.slice(0, 700), period).observations, observations.slice(0, 700));
    const corrected = days.map((day, i) => (i === 500 ? { ...day, feesSats: 4e9, pendingFeesSats: 9e7 } : day));
    const after = analyseTransactions(corrected, period).observations;
    assert.deepEqual(after.slice(0, 500), observations.slice(0, 500));
    assert.ok(after[500].adjustedFeesPerBlock !== observations[500].adjustedFeesPerBlock && after[last].score !== null);
    near(after[last].adjustedFeesPerBlock, feeSteps(corrected, period).adjusted[last]);
    assert.deepEqual(analyseTransactions(days.with(5, days[6]).with(6, days[5]), period), { current, observations, lastCompleteDate });
  });

  test(`${period}D needs ${2 * period + 292} days for a reading, ${2 * period + 584} for a score and ${2 * period + 730} for one with a full history`, () => {
    const observations = inDetail(unevenDays(3 * period + 740), period);
    const needed: [MetricName, number][] = [
      ['feesPerBlock', period], ['pendingFeesBtc', period], ['pendingBlocks', period], ['feeMomentum', 2 * period], ['medianPendingBlocks', period + 292],
      ['pendingVolatility', period + 292], ['pendingAdjustment', period + 292], ['momentumVolatility', 2 * period + 292], ['momentumAdjustment', 2 * period + 292],
      ['multiplier', 2 * period + 292], ['adjustedFeesPerBlock', 2 * period + 292], ['score', 2 * period + 584], ['scoreChange', 3 * period + 584],
    ];
    for (const [metric, count] of needed) {
      observations.forEach((o, i) => {
        assert.equal(o[metric] !== null, i + 1 >= count, `${metric} with ${i + 1} days`);
        assert.equal(o.unavailable[metric]?.code, i + 1 >= count ? undefined : 'insufficient_history');
      });
    }
    observations.forEach((o, i) => {
      const [first, days] = [2 * period, i + 1];
      const provisional = [...(days >= first + 292 && days < first + 365 ? ['adjustedFeesPerBlock'] : []), ...(days >= first + 584 && days < first + 730 ? ['score'] : [])];
      assert.deepEqual(o.provisional, provisional, `with ${days} days`);
    });
    assert.equal(observations[2 * period - 2].unavailable.feeMomentum?.detail, `Needs ${2 * period} days, and only ${2 * period - 1} ${period === 1 ? 'is' : 'are'} available up to this day.`);
    assert.equal(observations[2 * period + 290].unavailable.adjustedFeesPerBlock?.detail, 'Needs at least 292 of the 365 earlier momentum values, and only 291 are available.');
    assert.equal(observations[2 * period + 582].unavailable.score?.detail, 'Needs at least 292 of the 365 earlier adjusted readings, and only 291 are available.');
    assert.deepEqual([582, 583, 655, 656].map((i) => observations[2 * period + i].earlierAdjusted), [291, 292, 364, 365]);

    // As many days as the page reads give the same quarter as all of them. With one day less, the oldest change would start from a provisional score.
    const all = unevenDays(daysFor(90, period) + 50);
    assert.deepEqual(analyseTransactions(all.slice(50), period, 90), analyseTransactions(all, period, 90));
    assert.deepEqual([50, 51].map((from) => inDetail(all.slice(from), period).at(-90 - period)!.provisional), [[], ['score']]);
  });
}

test('labels change exactly at 20, 40, 60 and 80', () => {
  assert.deepEqual([0, 19.999, 20, 39.999, 40, 59.999, 60, 79.999, 80, 100].map(labelOf), [
    'Very weak', 'Very weak', 'Weak', 'Weak', 'Moderate', 'Moderate', 'Strong', 'Strong', 'Very strong', 'Very strong',
  ]);
});

test('the sentence says how fees moved, how many blocks of them are waiting, and what both make of the reading', () => {
  const sentenceOf = (feesSats: number, pendingFeesSats: number) => lastOf(calibrated(), { feesSats, pendingFeesSats }).interpretation;
  assert.equal(sentenceOf(60e8, 0.3e8), 'Fees per block rose and pending fees were worth more blocks than usual, strengthening the reading.');
  assert.equal(sentenceOf(20e8, 0.03e8), 'Fees per block fell and pending fees were worth fewer blocks than usual, weakening the reading.');
  assert.equal(sentenceOf(44e8, 0.03e8), 'Fees per block rose but pending fees were worth fewer blocks than usual, on balance weakening the reading.');
  assert.equal(sentenceOf(39e8, 0.6e8), 'Fees per block fell but pending fees were worth more blocks than usual, on balance strengthening the reading.');
  assert.equal(sentenceOf(40e8, 0.12e8), 'Fees per block stayed the same and pending fees were worth as many blocks as usual, leaving the reading unchanged.');
});

test('a missing day stays a gap, and everything that needs it says so', () => {
  const days = unevenDays(900);
  const missing = DATES[890];
  const { current, observations, lastCompleteDate } = run(days.toSpliced(890, 1));
  assert.equal(observations.length, 900);
  const gap = observations[890];
  assert.deepEqual([gap.date, gap.feesSats, gap.pendingFeesSats, gap.score, gap.coverage], [missing, null, null, null, null]);
  assert.deepEqual(gap.unavailable.pendingFeesSats, { code: 'missing_input', detail: `No pending fee data for ${missing}.` });
  // Its seven windows have no fees per block, and the seven after them nothing to compare with.
  assert.deepEqual(observations.slice(889).map((o) => o.feesPerBlock === null), [false, ...Array(7).fill(true), false, false, false]);
  assert.ok(observations[889].score !== null && observations.slice(890).every((o) => o.score === null));
  assert.deepEqual(current.unavailable.score, { code: 'missing_input', detail: `No fee data for ${missing}.` });
  assert.deepEqual([lastCompleteDate, typeof current.pendingAdjustment, current.label], [DATES[899], 'number', null]);
  // Two periods later it is ranked again, provisionally.
  const { observations: later, current: after } = run(unevenDays(905).toSpliced(890, 1));
  assert.deepEqual([later[903].score, typeof after.score, after.earlierAdjusted, after.provisional], [null, 'number', 351, ['adjustedFeesPerBlock', 'score']]);
});

test('one missing input leaves the score out and keeps the other metrics', () => {
  const { current, observations } = run(unevenDays(900, (i) => (i === 897 ? { pendingFeesSats: null } : {})));
  const missing = { code: 'missing_input', detail: `No pending fee data for ${DATES[897]}.` };
  for (const name of ['pendingFeesBtc', 'pendingBlocks', 'pendingAdjustment', 'multiplier', 'adjustedFeesPerBlock', 'score', 'scoreChange'] as const) assert.deepEqual([current[name], current.unavailable[name]], [null, missing], name);
  for (const name of ['feesPerBlock', 'feeMomentum', 'momentumAdjustment', 'medianPendingBlocks'] as const) assert.equal(typeof current[name], 'number', name);
  assert.deepEqual([current.label, current.interpretation], [null, '']);
  assert.deepEqual([observations[896].score !== null, observations[897].score, observations[897].feesPerBlock !== null], [true, null, true]);
});

test('an input that is late moves the whole reading back to the last complete day', () => {
  const days = unevenDays(900);
  const { current, lastCompleteDate, observations } = run(days.map((day, i) => (i > 897 ? { ...day, pendingFeesSats: null } : day)));
  assert.deepEqual([current.date, lastCompleteDate, observations.at(-1)?.date], [DATES[897], DATES[897], DATES[899]]);
  assert.deepEqual(current, run(days.slice(0, 898)).current);
  assert.ok(observations[899].feesPerBlock !== null && observations[899].pendingBlocks === null);
});

test('an input that never arrived leaves the score out, and nothing at all gives no reading', () => {
  const { current, lastCompleteDate } = run(unevenDays(900, () => ({ pendingFeesSats: null })));
  assert.deepEqual([current.date, current.score, lastCompleteDate, current.unavailable.score?.detail], [DATES[899], null, null, 'No pending fee data for 7 of these 7 days.']);
  assert.ok(current.feesPerBlock !== null && current.momentumAdjustment !== null);
  assert.deepEqual(analyseTransactions([], 7), { lastCompleteDate: null, current: null, observations: [] });
  const single = run(daysFrom(1), 1).current;
  assert.deepEqual([single.score, single.label, single.interpretation, single.pendingFeesBtc], [null, null, '', 0.123456785]);
});

test('nothing can be divided by zero blocks, but one day without any is no problem for a longer period', () => {
  const none = { blocks: 0, feesSats: 0 };
  const { current } = run(unevenDays(900, (i) => (i > 892 ? none : {})));
  assert.deepEqual([current.feesPerBlock, current.adjustedFeesPerBlock, current.score], [null, null, null]);
  assert.deepEqual(current.unavailable.score, { code: 'no_blocks', detail: `There were no blocks in the period to ${DATES[899]}.` });
  assert.ok(current.pendingFeesBtc !== null);
  assert.ok(run(unevenDays(900, (i) => (i === 898 ? none : {}))).current.score !== null);
});

test('numbers that can’t be right count as missing', () => {
  for (const [name, what] of [['feesSats', 'fee data'], ['blocks', 'block data'], ['pendingFeesSats', 'pending fee data']] as const) {
    for (const wrong of [NaN, Infinity, -Infinity, -1]) {
      const { observations, lastCompleteDate } = run(unevenDays(900, (i) => (i === 899 ? { [name]: wrong } : {})), 1);
      const day = observations[899];
      const missing = { code: 'missing_input', detail: `No ${what} for ${DATES[899]}.` };
      assert.deepEqual([day[name], day.unavailable[name], day.score, day.unavailable.score, lastCompleteDate], [null, missing, null, missing, DATES[898]], `${name} ${wrong}`);
      assert.ok(Object.values(day).every((value) => typeof value !== 'number' || Number.isFinite(value)));
    }
  }
});

test('a day is expected four hours after it ends', () => {
  assert.equal(expectedDate(Date.parse('2026-12-26T03:59:59Z')), '2026-12-24');
  assert.equal(expectedDate(Date.parse('2026-12-26T04:00:00Z')), '2026-12-25');
  assert.deepEqual(PERIODS, [1, 7, 30]);
});
