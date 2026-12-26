import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calendarDays } from '../src/calendar.ts';
import { analyseTransactions, expectedDate, labelOf, METHOD, PERIODS, type ComponentName, type Period, type TransactionsDay } from '../src/transactions.ts';
import { pseudoRandom } from './fixtures.ts';

const DATES = calendarDays('2024-10-01', '2027-06-30');
/** Consecutive UTC days, equal unless told otherwise. */
const daysFrom = (count: number, own: (index: number) => Partial<TransactionsDay> = () => ({})): TransactionsDay[] =>
  DATES.slice(0, count).map((date, i) => ({
    date, feesSats: 5e8, blocks: 144, transactions: 400_000, pending: 50_000.5, transferredSats: 6e13, coverage: 1, ...own(i),
  }));
/** Uneven days, the same ones on every run. */
const unevenDays = (count: number) => {
  const random = pseudoRandom(5 * count);
  const pick = (i: number, k: number, low: number, width: number) => low + Math.floor((width * (random[5 * i + k] + 10_000)) / 20_001);
  return daysFrom(count, (i) => ({
    feesSats: pick(i, 0, 2e8, 9e8), blocks: pick(i, 1, 110, 70), transactions: pick(i, 2, 300_000, 300_000),
    pending: pick(i, 3, 0, 4_000_000) / 24, transferredSats: 1e9 * pick(i, 4, 40_000, 90_000),
  }));
};
const run = (days: TransactionsDay[], period: Period = 7) => {
  const { current, ...rest } = analyseTransactions(days, period);
  assert.ok(current);
  return { current, ...rest, part: (name: ComponentName) => current.components.find((c) => c.name === name)! };
};
const near = (actual: number | null | undefined, expected: number, message = '') =>
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) < 1e-9 * Math.max(1, Math.abs(expected)), `${message} ${actual} ≠ ${expected}`);

/**
 * Daily amounts whose 7-day sums end on `sum`. Before that come 7 days of a slightly smaller sum, and before
 * those 365 sums, of which `lower` are below the smaller one, `between` between the two, and `tied` equal to `sum`.
 */
function dailyAmounts(sum: number, step: number, { lower, between, tied }: { lower: number; between: number; tied: number }): number[] {
  const higher = 365 - lower - between - tied;
  const levels = [Array(7).fill(-4), Array(tied).fill(0), Array(lower - 7).fill(-4), Array(between).fill(-1), Array(higher).fill(2), Array(7).fill(-2), 0].flat();
  const first = Math.floor(sum / 7);
  const amounts = [...Array(6).fill(first), sum + levels[0] * step - 6 * first];
  levels.slice(1).forEach((level, i) => amounts.push(amounts[i] + (level - levels[i]) * step));
  return amounts;
}
const EXAMPLE = {
  feesSats: dailyAmounts(35e8, 1e5, { lower: 219, between: 73, tied: 0 }),
  transactions: dailyAmounts(2_800_000, 10, { lower: 219, between: 36, tied: 1 }),
  pending: dailyAmounts(700_000, 1_000, { lower: 308, between: 20, tied: 1 }),
  transferredSats: dailyAmounts(35e13, 1e9, { lower: 179, between: 3, tied: 1 }),
};
const example = daysFrom(379, (i) => ({
  feesSats: EXAMPLE.feesSats[i], blocks: i % 7 ? 143 : 142, transactions: EXAMPLE.transactions[i],
  pending: EXAMPLE.pending[i], transferredSats: EXAMPLE.transferredSats[i],
}));

test('the acceptance example reads 77 of 100, strong, 12 points up, with 99.21% of the expected blocks', () => {
  assert.ok(example.every((d) => [d.feesSats, d.transactions, d.pending, d.transferredSats].every((n) => Number.isInteger(n) && n! > 0)));
  const { current, previous } = run(example);
  assert.deepEqual([current.score, current.label, previous?.score, current.momentum], [77, 'Strong', 65, 12]);
  assert.deepEqual(current.components.map(({ name, weight, value, percentile, points }) => [name, weight, value, percentile, points]), [
    ['expenditure', 40, 0.035, 80, 32],
    ['utilisation', 25, 2_800, 70, 17.5],
    ['congestion', 25, 0.25, 90, 22.5],
    ['volume', 10, 500_000, 50, 5],
  ]);
  assert.deepEqual(current.components.map((c) => c.pointsChange?.toFixed(3)), ['8.000', '2.500', '1.404', '0.096']);
  assert.equal(current.largestDriver, 'expenditure');
  assert.deepEqual([current.blockProduction.actual, current.blockProduction.expected, current.blockProduction.ratioPct?.toFixed(2)], [1_000, 1_008, '99.21']);
  assert.deepEqual([current.startDate, current.endDate, previous?.startDate, previous?.endDate], [DATES[372], DATES[378], DATES[365], DATES[371]]);
});

test('the block ratio doesn’t touch the score', () => {
  const double = example.map((day) => ({
    ...day, feesSats: 2 * day.feesSats!, blocks: 2 * day.blocks!, transactions: 2 * day.transactions!, pending: 2 * day.pending!,
  }));
  const [{ current }, { current: twice }] = [run(example), run(double)];
  assert.deepEqual([twice.blockProduction.ratioPct?.toFixed(2), twice.score, twice.momentum], ['198.41', 77, 12]);
  assert.deepEqual(twice.components, current.components);
});

test('1 BTC in 100 blocks and 6 BTC in 200 blocks make 7/300 BTC per block, not the average of the two days', () => {
  const { part } = run(daysFrom(2, (i) => ({ feesSats: [1e8, 6e8][i], blocks: [100, 200][i], transactions: [1_000, 5_000][i] })), 2 as Period);
  assert.deepEqual([part('expenditure').value, part('utilisation').value], [7 / 300, 20]);
});

for (const [period, forScore, forMomentum] of [[1, 366, 367], [7, 372, 379], [30, 395, 425]] as const) {
  test(`${period}D needs ${forScore} days for the index and ${forMomentum} for the momentum`, () => {
    const days = unevenDays(forMomentum + 3);
    const { observations } = run(days, period);
    observations.forEach(({ score, momentum, unavailable }, i) => {
      assert.deepEqual([score !== null, momentum !== null], [i + 1 >= forScore, i + 1 >= forMomentum], `${i + 1} days`);
      assert.deepEqual([unavailable.score?.code, unavailable.momentum?.code], [score === null ? 'insufficient_history' : undefined, momentum === null ? 'insufficient_history' : undefined]);
    });
    assert.equal(observations[forScore - 2].unavailable.score?.detail, `Needs ${forScore} days, and only ${forScore - 1} are available up to this day.`);
    assert.equal(observations[forMomentum - 2].unavailable.momentum?.detail, `Needs ${forMomentum} days, and only ${forMomentum - 1} are available up to this day.`);

    // The index shows as soon as it can, and nothing claims to know its change yet.
    const { current, previous } = run(days.slice(0, forScore), period);
    assert.ok(current.score !== null && current.label);
    assert.deepEqual([current.momentum, current.largestDriver, previous?.score, current.components.map((c) => c.pointsChange)], [null, null, null, Array(4).fill(null)]);
  });

  test(`${period}D agrees with the formulas worked out one by one, without looking ahead`, () => {
    const days = unevenDays(forMomentum + 40);
    const sum = (name: 'feesSats' | 'blocks' | 'transactions' | 'pending' | 'transferredSats', end: number) =>
      days.slice(end - period + 1, end + 1).reduce((all, day) => all + day[name]!, 0);
    const values: Record<ComponentName, (end: number) => number> = {
      expenditure: (end) => sum('feesSats', end) / 1e8 / sum('blocks', end),
      utilisation: (end) => sum('transactions', end) / sum('blocks', end),
      congestion: (end) => sum('pending', end) / period / (sum('transactions', end) / period),
      volume: (end) => sum('transferredSats', end) / 1e8 / period,
    };
    const percentile = (name: ComponentName, end: number) => {
      const before = Array.from({ length: 365 }, (_, i) => values[name](end - 1 - i));
      const now = values[name](end);
      const isTied = (value: number) => Math.abs(value - now) < 1e-12 * now;
      return (100 * (before.filter((v) => v < now && !isTied(v)).length + before.filter(isTied).length / 2)) / 365;
    };
    const names = Object.keys(values) as ComponentName[];
    const index = (end: number) => names.reduce((all, name) => all + (METHOD.weights[name] / 100) * percentile(name, end), 0);

    const { current, previous, observations, lastCompleteDate, part } = run(days, period);
    const t = days.length - 1;
    assert.equal(lastCompleteDate, DATES[t]);
    near(current.score, index(t));
    near(previous?.score, index(t - period));
    near(current.momentum, index(t) - index(t - period));
    for (const name of names) {
      near(part(name).value, values[name](t), name);
      near(part(name).percentile, percentile(name, t), name);
      near(part(name).pointsChange, (METHOD.weights[name] / 100) * (percentile(name, t) - percentile(name, t - period)), name);
    }
    for (const i of [forMomentum - 1, t - 11, t - 1]) {
      near(observations[i].score, index(i));
      near(observations[i].momentum, index(i) - index(i - period));
      near(observations[i].volume, values.volume(i));
      near(observations[i].blockRatioPct, (100 * sum('blocks', i)) / (144 * period));
    }
    // The parts add up to the whole, for the index and for its change.
    for (const reading of [current, previous!]) near(reading.components.reduce((all, c) => all + c.points!, 0), reading.score!);
    near(current.components.reduce((all, c) => all + c.pointsChange!, 0), current.momentum!);
    assert.equal(current.largestDriver, current.components.toSorted((a, b) => Math.abs(b.pointsChange!) - Math.abs(a.pointsChange!))[0].name);

    // Later days never change earlier ones, and the order of the rows doesn't matter.
    const earlier = run(days.slice(0, -period), period);
    assert.deepEqual([earlier.current, earlier.observations], [previous, observations.slice(0, -period)]);
    assert.deepEqual(analyseTransactions(days.toReversed(), period), { current, previous, observations, lastCompleteDate });
  });
}

test('789 days give a whole year of 30-day momentum', () => {
  const { observations } = run(unevenDays(789), 30);
  assert.ok(observations.slice(-365).every((o) => o.momentum !== null && o.score !== null && !Object.keys(o.unavailable).length));
  assert.equal(observations.at(-366)?.momentum, null);
});

test('equal days score 50 without a driver, a new high 100 and a new low 0', () => {
  const even = run(daysFrom(379)).current;
  assert.deepEqual([even.score, even.label, even.momentum, even.largestDriver, even.components.map((c) => c.percentile)], [50, 'Moderate', 0, null, [50, 50, 50, 50]]);
  // Fees, transactions, backlog and volume that always grow faster than what they are divided by, or slower.
  const grow = (sign: number) => run(daysFrom(367, (i) => ({
    feesSats: 5e8 + sign * i * 1e5, transactions: 400_000 + sign * i, pending: 50_000 + sign * i * 100, transferredSats: 6e13 + sign * i * 1e8,
  })), 1).current;
  assert.deepEqual([grow(1).score, grow(1).label], [100, 'Very strong']);
  assert.deepEqual([grow(-1).score, grow(-1).label], [0, 'Very weak']);
});

test('labels change exactly at 20, 40, 60 and 80', () => {
  assert.deepEqual([0, 19.999, 20, 39.999, 40, 59.999, 60, 79.999, 80, 100].map(labelOf), [
    'Very weak', 'Very weak', 'Weak', 'Weak', 'Moderate', 'Moderate', 'Strong', 'Strong', 'Very strong', 'Very strong',
  ]);
  assert.equal(Object.values(METHOD.weights).reduce((a, b) => a + b), 100);
});

test('a missing day stays a gap, and everything that needs it says so', () => {
  const days = unevenDays(400);
  const missing = days[390].date;
  const { current, observations, lastCompleteDate } = run(days.toSpliced(390, 1));
  assert.equal(observations.length, 400);
  const gap = observations[390];
  assert.deepEqual([gap.date, gap.feesSats, gap.pending, gap.score, gap.coverage], [missing, null, null, null, null]);
  assert.deepEqual(gap.unavailable.pending, { code: 'missing_input', detail: `No pending transaction data for ${missing}.` });
  // Its seven windows have no values, and a later day can't be ranked against a year with holes in it.
  assert.deepEqual(observations.slice(389, 398).map((o) => o.volume === null), [false, ...Array(7).fill(true), false]);
  assert.ok(observations[389].score !== null && observations.slice(390).every((o) => o.score === null));
  assert.deepEqual(observations[395].unavailable.score, { code: 'missing_input', detail: `No fee data for ${missing}.` });
  assert.equal(lastCompleteDate, DATES[399]);
  assert.equal(current.unavailable.score?.detail, `Needs the 365 values before it, and 7 of them are missing. No fee data for ${missing}.`);
  assert.ok(current.components.every((c) => c.value !== null && c.percentile === null && c.points === null));
});

test('one missing input leaves the index out and keeps the other measures', () => {
  const { current, observations, part } = run(unevenDays(400).map((day, i) => (i === 397 ? { ...day, pending: null } : day)));
  assert.deepEqual([current.score, current.label, current.momentum, current.largestDriver], [null, null, null, null]);
  assert.deepEqual(current.unavailable.score, { code: 'missing_input', detail: `No pending transaction data for ${DATES[397]}.` });
  assert.deepEqual([part('congestion').value, part('congestion').unavailable.value?.detail], [null, `No pending transaction data for ${DATES[397]}.`]);
  for (const name of ['expenditure', 'utilisation', 'volume'] as const) assert.ok(part(name).value !== null && part(name).points !== null && part(name).pointsChange !== null);
  assert.deepEqual([observations[396].score !== null, observations[397].score, observations[397].volume !== null], [true, null, true]);
});

test('an input that is late moves the whole reading back to the last complete day', () => {
  const days = unevenDays(400);
  const { current, lastCompleteDate, observations } = run(days.map((day, i) => (i > 397 ? { ...day, pending: null } : day)));
  assert.deepEqual([current.endDate, lastCompleteDate, observations.at(-1)?.date], [DATES[397], DATES[397], DATES[399]]);
  assert.deepEqual(current, run(days.slice(0, 398)).current);
  assert.ok(observations[399].expenditure !== null && observations[399].congestion === null);
});

test('an input that never arrived leaves its measure out, and nothing at all gives no reading', () => {
  const { current, previous, lastCompleteDate, part } = run(unevenDays(400).map((day) => ({ ...day, pending: null })));
  assert.deepEqual([current.endDate, current.score, lastCompleteDate, previous?.score], [DATES[399], null, null, null]);
  assert.equal(current.unavailable.score?.detail, 'No pending transaction data for 7 of these 7 days.');
  assert.ok(part('expenditure').points !== null && part('congestion').value === null);
  assert.deepEqual(analyseTransactions([], 7), { lastCompleteDate: null, current: null, previous: null, observations: [] });
  const single = analyseTransactions(daysFrom(1), 1);
  assert.deepEqual([single.current?.score, single.previous, single.current?.components[3].value], [null, null, 600_000]);
});

test('zero fees, an empty mempool and no transfers are values, but nothing can be divided by zero blocks', () => {
  const quiet = run(daysFrom(372, (i) => (i > 364 ? { feesSats: 0, pending: 0, transferredSats: 0 } : {})));
  assert.deepEqual(quiet.current.components.map((c) => c.value), [0, 400_000 / 144, 0, 0]);
  assert.deepEqual([quiet.current.score, quiet.current.label], [(25 * 182.5) / 365, 'Very weak']);

  const none = { blocks: 0, transactions: 0, feesSats: 0, transferredSats: 0 };
  const { current, part } = run(daysFrom(372, (i) => (i > 364 ? none : {})));
  assert.deepEqual([current.score, current.blockProduction.actual, current.blockProduction.ratioPct, part('volume').value], [null, 0, 0, 0]);
  assert.deepEqual(part('expenditure').unavailable.value, { code: 'no_blocks', detail: `There were no blocks in the period to ${DATES[371]}.` });
  assert.equal(part('congestion').unavailable.value?.code, 'no_transactions');
  // One day without blocks is no problem for a longer period.
  assert.ok(run(daysFrom(372, (i) => (i === 370 ? none : {}))).current.score !== null);
});

test('a day is expected four hours after it ends', () => {
  assert.equal(expectedDate(Date.parse('2026-12-26T03:59:59Z')), '2026-12-24');
  assert.equal(expectedDate(Date.parse('2026-12-26T04:00:00Z')), '2026-12-25');
  assert.deepEqual(PERIODS, [1, 7, 30]);
});
