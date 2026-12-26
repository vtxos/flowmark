import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calendarDays, tradingSessions } from '../src/calendar.ts';
import { PERIODS, type SessionRow } from '../src/demand.ts';
import { analyseDemandIndex, compose, labelOf, latestFriday, NAMES, weeksOf, type InputName, type Periods, type StoredInputs, type Week } from '../src/demand-index.ts';
import { demoIndex } from '../src/demand-index-demo.ts';
import type { FuturesDay } from '../src/futures.ts';
import { rankAmong } from '../src/series.ts';
import { PERIODS as ONCHAIN_PERIODS, type TransactionsDay } from '../src/transactions.ts';
import { feeSteps, plainRank, pressureSteps, pseudoRandom, stepsOf, wander, yearBefore } from './fixtures.ts';

const DATES = calendarDays('2024-01-01', '2027-06-30');
const SESSIONS = tradingSessions(DATES[0], DATES.at(-1)!);
const FRIDAY = '2026-12-18';
const USUAL: Periods = { etf: 5, futures: 5, onchain: 7 };
const ALL_PERIODS = PERIODS.flatMap((etf) => PERIODS.flatMap((futures) => ONCHAIN_PERIODS.map((onchain): Periods => ({ etf, futures, onchain }))));

/** The dates of a list that ends on `last`. */
const datesTo = (all: string[], last: string, count: number) => all.slice(all.indexOf(last) + 1 - count, all.indexOf(last) + 1);
/** One fund's closing balances in satoshis on the trading sessions up to `last`. */
const sessionsOf = (closes: number[], last = FRIDAY): SessionRow[] =>
  datesTo(SESSIONS, last, closes.length).map((date, i) => ({ date, sats: closes[i], funds: '["A"]', balances: '{}', others: '{}', sources: '["Test"]' }));
/**
 * Takers who trade $200 a day, with these imbalances in percent, on the days up to `last`. Open interest and funding stay the
 * same, so they adjust nothing and a day's score is the rank of its imbalance.
 */
const takersOf = (imbalances: number[], last = FRIDAY): FuturesDay[] =>
  datesTo(DATES, last, imbalances.length).map((date, i) => ({
    date, takerBuyUsd: 100 + imbalances[i], takerSellUsd: 100 - imbalances[i], openInterestUsd: 1e9, closeUsd: 50_000, fundingRatePct: 0.01,
  }));
/** Days with these fees in satoshis per block. Three blocks of them are always waiting, so only their momentum adjusts them, by 20% at most. */
const chainOf = (levels: number[], last = FRIDAY): TransactionsDay[] =>
  datesTo(DATES, last, levels.length).map((date, i) => ({ date, feesSats: levels[i], blocks: 1, pendingFeesSats: 3 * levels[i], coverage: 1 }));

/** Uneven histories up to `last`, the same ones on every run, and long enough for full histories a few weeks earlier. */
const uneven = (last = FRIDAY, counts = { etf: 560, futures: 800, onchain: 840 }) => {
  /** Different ones for each input and purpose, from -1 to 1. */
  const random = (count: number, skip: number) => pseudoRandom(count + skip).slice(skip).map((n) => n / 10_000);
  const [growth, price, funding, pending] = [random(counts.futures, 11), random(counts.futures, 13), random(counts.futures, 17), random(counts.onchain, 19)];
  return {
    etf: sessionsOf(wander(counts.etf).map((btc) => Math.round(btc * 1e8)), last),
    futures: takersOf(random(counts.futures, 7).map((n) => 20 * n), last).map((day, i): FuturesDay => ({
      ...day, openInterestUsd: 1e9 * (3 + growth[i]), closeUsd: 60_000 + 5_000 * price[i], fundingRatePct: 0.004 + 0.01 * funding[i],
    })),
    onchain: chainOf(random(counts.onchain, 31).map((n) => 1e6 * (2 + n)), last).map((day, i): TransactionsDay => ({ ...day, pendingFeesSats: 1e6 * (3 + 2 * pending[i]) })),
  };
};
type Rows = ReturnType<typeof uneven>;
const real = (rows: Rows): StoredInputs => {
  const stored = <Row>(rows: Row[], source: string) => ({ dataset: 'real' as const, sources: [source], rows });
  return { etf: stored(rows.etf, 'E'), futures: stored(rows.futures, 'F'), onchain: stored(rows.onchain, 'C') };
};
const analyse = ({ etf, futures, onchain }: StoredInputs, periods: Periods, friday: string) =>
  analyseDemandIndex(
    { etf: weeksOf('etf', etf, periods.etf, friday), futures: weeksOf('futures', futures, periods.futures, friday), onchain: weeksOf('onchain', onchain, periods.onchain, friday) },
    periods,
    friday,
  );
const run = (rows: Partial<Rows>, periods = USUAL, friday = FRIDAY) => {
  const answer = analyse(real({ ...uneven(friday), ...rows }), periods, friday);
  return { ...answer, input: (name: InputName) => answer.inputs.find((input) => input.name === name)! };
};
/** What the usual periods need for a Friday and too little on-chain data for an earlier one, so that no older week can be shown instead. */
const justEnough = (rows: Rows, friday = FRIDAY): Rows => {
  const since = { etf: 515, futures: 736, onchain: 598 };
  const from = (all: string[], name: InputName) => datesTo(all.filter((date) => date <= friday), all.findLast((date) => date <= friday)!, since[name])[0];
  return {
    etf: rows.etf.filter(({ date }) => date >= from(SESSIONS, 'etf')),
    futures: rows.futures.filter(({ date }) => date >= from(DATES, 'futures')),
    onchain: rows.onchain.filter(({ date }) => date >= from(DATES, 'onchain')),
  };
};
/** The rows with those of some dates replaced, or left out for null. */
const change = <Row extends { date: string }>(rows: Row[], own: Record<string, Partial<Row> | null>): Row[] =>
  rows.flatMap((row) => (own[row.date] === null ? [] : [{ ...row, ...own[row.date] }]));
const near = (actual: number | null | undefined, expected: number, message = '') =>
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) < 1e-9, `${message} ${actual} ≠ ${expected}`);
/** The adjusted readings of these rows over the usual periods, worked out the long way. NaN where one is missing. */
const adjustedOf = {
  etf: (rows: SessionRow[]) => stepsOf(datesTo(SESSIONS, rows.at(-1)!.date, 560).map((date) => rows.find((row) => row.date === date)?.sats ?? NaN), USUAL.etf).adjusted,
  futures: (rows: FuturesDay[]) => pressureSteps(gapless(rows), USUAL.futures).adjusted,
  onchain: (rows: TransactionsDay[]) => feeSteps(gapless(rows), USUAL.onchain).adjusted,
};
/** The rows with an empty one for every day that is missing between them. */
const gapless = <Row extends { date: string }>(rows: Row[]): Row[] =>
  calendarDays(rows[0].date, rows.at(-1)!.date).map((date) => rows.find((row) => row.date === date) ?? ({ date } as Row));

test('the example reads 70, High, 12 points up, and with ETFs at 1D 59, Typical, one point down', () => {
  const read = (periods: Periods) => {
    const { score, label, previousScore, change, weekEnding, previousWeekEnding, dataMode, inputs } = demoIndex(periods);
    assert.deepEqual([dataMode, weekEnding, previousWeekEnding], ['demo', '2026-12-25', '2026-12-18']);
    return { hero: [score, label, previousScore, change], inputs };
  };
  const usual = read(USUAL);
  assert.deepEqual(usual.hero, [70, 'High', 58, 12]);
  assert.deepEqual(usual.inputs.map((i) => [i.name, i.previousScore, i.score, i.pointsChange, i.weight]), [
    ['etf', 54, 72, 6, 1 / 3], ['futures', 55, 61, 2, 1 / 3], ['onchain', 65, 77, 4, 1 / 3],
  ]);
  const oneDay = read({ ...USUAL, etf: 1 });
  assert.deepEqual(oneDay.hero, [59, 'Typical', 60, -1]);
  assert.deepEqual([oneDay.inputs[0].previousScore, oneDay.inputs[0].score, oneDay.inputs[0].pointsChange], [60, 39, -7]);
  assert.deepEqual(oneDay.inputs.slice(1), usual.inputs.slice(1));
  assert.ok(usual.inputs.every(({ history, isProvisional }) => history.available === history.full && !isProvisional));
  // Change in holdings, the one a period earlier, and what momentum makes of it where it usually changes by one point.
  assert.deepEqual(PERIODS.map((etf) => read({ ...USUAL, etf }).inputs.find((input) => input.name === 'etf')!).map(({ value, adjustment }) => [value, adjustment!.previousDemandRatePct, adjustment!.volatilityPp, adjustment!.adjustedRatePct!.toFixed(2)]), [
    [-2, -3.5, 1, '-1.09'], [2, 0.5, 1, '2.91'], [-2, -0.5, 1, '-2.91'],
  ]);
  // The acceptance examples of the other two: $41.32B bought and $40.75B sold, and 0.04 BTC per block after 0.024.
  const [, { value: imbalance, adjustment: pressure }, { value: fees, adjustment: demand }] = usual.inputs;
  assert.ok(pressure && 'adjustedPressure' in pressure && demand && 'adjustedFeesPerBlock' in demand);
  assert.deepEqual([imbalance, pressure.multiplier, pressure.adjustedPressure].map((n) => n!.toFixed(6)), ['0.013891', '1.380797', '0.019180']);
  assert.deepEqual([fees, demand.pendingBlocks, demand.multiplier, demand.adjustedFeesPerBlock].map((n) => n!.toFixed(6)), ['0.040000', '3.000000', '1.380797', '0.055232']);
  assert.deepEqual(read(USUAL), usual);
});

test('all 27 combinations follow the formulas on both Fridays, and each input only follows its own period', () => {
  const rows = uneven();
  /** Value and adjusted reading of every session or day by input and period, worked out the long way. */
  const steps = {
    etf: new Map(PERIODS.map((period) => [period as number, stepsOf(rows.etf.map((row) => row.sats!), period)] as const).map(([period, { rates, adjusted }]) => [period, [rates, adjusted]])),
    futures: new Map(PERIODS.map((period) => [period as number, pressureSteps(rows.futures, period)] as const).map(([period, { imbalance, adjusted }]) => [period, [imbalance, adjusted]])),
    onchain: new Map(ONCHAIN_PERIODS.map((period) => [period as number, feeSteps(rows.onchain, period)] as const).map(([period, { fees, adjusted }]) => [period, [fees, adjusted]])),
  };
  const expected = (name: InputName, period: number, back: number) => {
    const [values, adjusted] = steps[name].get(period)!;
    const [week, full] = name === 'etf' ? [5, 252] : [7, 365];
    const end = values.length - 1 - week * back;
    return [values[end], plainRank(adjusted[end], adjusted.slice(end - full, end))];
  };
  const seen = new Set<string>();
  for (const periods of ALL_PERIODS) {
    const what = JSON.stringify(periods);
    const answer = run(rows, periods);
    const scores = NAMES.map((name) => {
      const input = answer.input(name);
      const [[value, score], [, previousScore]] = [expected(name, periods[name], 0), expected(name, periods[name], 1)];
      near(input.value, value, what);
      near(input.score, score, what);
      near(input.previousScore, previousScore, what);
      near(input.pointsChange, (score - previousScore) / 3, what);
      assert.equal(input.isProvisional, false);
      return [score, previousScore];
    });
    const [now, before] = [0, 1].map((k) => (scores[0][k] + scores[1][k] + scores[2][k]) / 3);
    near(answer.score, now, what);
    near(answer.previousScore, before, what);
    near(answer.change, now - before, what);
    // The points of the three inputs add up to the change.
    near(answer.inputs.reduce((sum, input) => sum + input.pointsChange!, 0), answer.change!, what);
    assert.deepEqual([answer.periods, answer.label, answer.unavailable, answer.newestWeek], [periods, labelOf(now), {}, null]);
    // The previous score is that of the week before as anyone saw it then.
    assert.equal(analyse(real(rows), periods, '2026-12-11').score, answer.previousScore);
    seen.add(String(answer.score));
  }
  assert.equal(seen.size, 27);
});

test('nothing after the Friday changes its index', () => {
  const later = '2026-12-24';
  const rows = uneven();
  const wild = {
    etf: [...rows.etf, ...sessionsOf([1, 9e15, 2, 3], later)],
    futures: [...rows.futures, ...takersOf([99, -99, 99, -99, 99, 0], later)],
    onchain: [...rows.onchain, ...chainOf([1, 1e6, 1, 1e6, 1, 1e6], later)],
  };
  for (const periods of ALL_PERIODS) assert.deepEqual(analyse(real(wild), periods, FRIDAY), analyse(real(rows), periods, FRIDAY));
});

test('only a Friday that is over in UTC ends a week', () => {
  for (const [now, friday] of [
    ['2026-12-25T23:59:59.999Z', '2026-12-18'], ['2026-12-26T00:00:00Z', '2026-12-25'], ['2026-12-27T12:00:00Z', '2026-12-25'],
    ['2026-12-28T00:00:00Z', '2026-12-25'], ['2026-12-31T23:59:59Z', '2026-12-25'], ['2027-01-01T00:00:00Z', '2026-12-25'], ['2027-01-02T00:00:00Z', '2027-01-01'],
  ]) assert.equal(latestFriday(Date.parse(now)), friday, now);
});

test('ranks run from 0 to 100, ties count half, and unchanged histories are typical', () => {
  // The last value among those before it: `lower` below, `tied` equal and the rest above.
  const levels = (count: number, lower: number, tied: number) => [...Array(lower).fill(-1), ...Array(tied).fill(0), ...Array(count - lower - tied).fill(1), 0];
  // Momentum never turns a loss, a flat session and a gain into one another, whatever the 40 sessions before them were like.
  const closes = (rates: number[]) => [...pseudoRandom(40).map((n) => n / 1e4), ...rates].reduce((all, rate) => [...all, Math.round(all.at(-1)! * (1 + rate / 1e3))], [1e15]);
  const oneDay: Periods = { etf: 1, futures: 1, onchain: 1 };
  for (const [etf, day] of [[[0, 0], [0, 0]], [[252, 0], [365, 0]], [[63, 0], [73, 0]], [[100, 52], [150, 65]], [[188, 2], [218, 2]]]) {
    // Fees that differ by ten times keep their order whatever their momentum is. It keeps them from being equal, so these have no ties.
    const onchain = chainOf([...Array(294).fill(0), ...levels(365, day[0], 0)].map((level) => 1e6 * 10 ** level));
    const answer = run({ etf: sessionsOf(closes(levels(252, etf[0], etf[1]))), futures: takersOf([...Array(31).fill(0), ...levels(365, day[0], day[1])]), onchain }, oneDay);
    const [a, b, c] = [(100 * (etf[0] + etf[1] / 2)) / 252, (100 * (day[0] + day[1] / 2)) / 365, (100 * day[0]) / 365];
    near(answer.input('etf').score, a);
    near(answer.input('futures').score, b);
    near(answer.input('onchain').score, c);
    near(answer.score, (a + b + c) / 3);
  }
  const flat = run({ etf: sessionsOf(Array(300).fill(5e13)), futures: takersOf(Array(400).fill(0)), onchain: chainOf(Array(610).fill(7e6)) });
  assert.deepEqual([flat.score, flat.label, flat.previousScore, flat.change], [50, 'Typical', 50, 0]);
  assert.deepEqual(flat.inputs.map((i) => [i.value, i.score, i.interpretation]), [[0, 50, 'Flat holdings'], [0, 50, 'Balanced'], [0.07, 50, 'Moderate']]);
});

test('scores of 0, 50 and 100 are valid, and a real zero is not a missing score', () => {
  const week = (score: number): Week =>
    Object.fromEntries(NAMES.map((name) => [name, { startDate: '', endDate: '', history: { available: 1, full: 1 }, sources: [], value: score, score }])) as unknown as Week;
  for (const [now, before, label] of [[0, 100, 'Very low'], [50, 0, 'Typical'], [100, 50, 'Very high']] as const) {
    const answer = compose(USUAL, FRIDAY, week(now), week(before));
    assert.deepEqual([answer.score, answer.label, answer.previousScore, answer.change, answer.unavailable], [now, label, before, now - before, {}]);
  }
  // One real zero counts in full.
  assert.equal(compose(USUAL, FRIDAY, { ...week(60), etf: week(0).etf }, week(60)).score, 40);
});

test('ETFs at 75, futures at 60 and on-chain at 45 make 60, and 15 more ETF points make 5 more', () => {
  const etf = rankAmong(1.5, [...Array(188).fill(1), 1.5, 1.5, ...Array(62).fill(2)]);
  const futures = rankAmong(1.5, [...Array(218).fill(1), 1.5, 1.5, ...Array(145).fill(2)]);
  const week = (scores: number[]) =>
    Object.fromEntries(NAMES.map((name, i) => [name, { startDate: '', endDate: '', history: { available: 1, full: 1 }, sources: [], value: 0, score: scores[i] }])) as unknown as Week;
  const { score, previousScore, change, inputs } = compose(USUAL, FRIDAY, week([etf + 15, futures, 45]), week([etf, futures, 45]));
  assert.deepEqual([etf, previousScore, score, change, inputs.map((input) => input.pointsChange)], [75, 60, 65, 5, [5, 0, 0]]);
});

test('the same change in holdings scores lower after a stronger period than after a weaker one', () => {
  const rows = uneven();
  const [start, , , , , , , , , , end] = datesTo(SESSIONS, FRIDAY, 11);
  // Only the close that opens the period before changes, so the latest rate is the same.
  const after = (sats: number) => run({ etf: change(rows.etf, { [start]: { sats } }) });
  const opening = rows.etf.at(-6)!.sats!;
  const [weaker, stronger] = [after(Math.round(opening * 1.02)), after(Math.round(opening * 0.98))];
  const [a, b] = [weaker, stronger].map(({ inputs }) => inputs.find((input) => input.name === 'etf')!);
  assert.deepEqual([a.endDate, a.value, a.interpretation], [end, b.value, b.interpretation]);
  assert.ok(a.adjustment!.previousDemandRatePct! < 0 && b.adjustment!.previousDemandRatePct! > 0);
  assert.ok(a.adjustment!.adjustedRatePct! > b.adjustment!.adjustedRatePct!);
  assert.ok(a.score! > b.score! + 1, `${a.score} ${b.score}`);
  near(weaker.score! - stronger.score!, (a.score! - b.score!) / 3);
  assert.deepEqual(weaker.inputs.slice(1), stronger.inputs.slice(1));
});

test('a score that is not between 0 and 100 leaves no index and moves no weight to the others', () => {
  const { inputs } = demoIndex(USUAL);
  const week = (own: Partial<Record<InputName, number>>) =>
    Object.fromEntries(inputs.map(({ name, startDate, endDate, history, sources, value, score }) => [name, { startDate, endDate, history, sources, value, score: own[name] ?? score }])) as unknown as Week;
  for (const bad of [-0.001, 100.001, NaN, Infinity]) {
    const answer = compose(USUAL, FRIDAY, week({ futures: bad }), week({}));
    const reason = { code: 'invalid_score', detail: `A score of ${bad} is not between 0 and 100.` };
    assert.deepEqual([answer.score, answer.label, answer.change, answer.previousScore], [null, null, null, 70]);
    assert.deepEqual(answer.unavailable.score, { code: 'missing_score', detail: reason.detail });
    assert.deepEqual(answer.inputs.map(({ score, weight }) => [score, weight]), [[72, 1 / 3], [null, 1 / 3], [77, 1 / 3]]);
    assert.deepEqual(answer.inputs[1].unavailable, { score: reason, pointsChange: reason });
  }
});

test('labels go by the displayed score, and each includes its lower border', () => {
  for (const [score, label] of [
    [0, 'Very low'], [19.94, 'Very low'], [19.96, 'Low'], [20, 'Low'], [39.94, 'Low'], [39.96, 'Typical'], [40, 'Typical'], [59.94, 'Typical'],
    [59.96, 'High'], [60, 'High'], [79.94, 'High'], [79.96, 'Very high'], [80, 'Very high'], [100, 'Very high'],
  ] as const) assert.equal(labelOf(score), label, String(score));
});

test('a high score keeps the sign of withdrawals and selling', () => {
  // A small outflow after a year of larger ones, and a little selling after a year of much more.
  const closes = Array.from({ length: 290 }, (_, i) => 1e15 - 1e12 * i).concat(1e15 - 1e12 * 289 - 1e10);
  const { etf, futures } = Object.fromEntries(
    run({ etf: sessionsOf(closes), futures: takersOf([...Array(370).fill(-5), -1]) }, { etf: 1, futures: 1, onchain: 7 }).inputs.map((input) => [input.name, input]),
  );
  assert.ok(etf.value! < 0 && futures.value! < 0);
  assert.deepEqual([etf.score, etf.interpretation, futures.score, futures.interpretation], [100, 'Net withdrawals', 100, 'Selling pressure']);
  // The same the other way round: a small inflow after larger ones.
  const inflow = run({ etf: sessionsOf([...closes].reverse().slice(0, 1).concat(Array.from({ length: 290 }, (_, i) => 1e15 + 1e12 * i), 1e15 + 1e12 * 289 + 1e10)) }, { ...USUAL, etf: 1 }).input('etf');
  assert.deepEqual([inflow.score, inflow.interpretation, inflow.value! > 0], [0, 'Net accumulation', true]);
});

test('a score needs 80% of its history, and it is provisional until it has all of it', () => {
  for (const periods of ALL_PERIODS) {
    // An adjusted rate needs two periods and 30 earlier momentum values, or 252 of them for a volatility with a full history.
    const first = 2 * periods.etf + 1;
    // Growth in open interest takes a period and a day, and 30 earlier ones or 365. On-chain takes two periods, and 292 or 365.
    const full = { etf: first + 252 + 252, futures: periods.futures + 1 + 365 + 365, onchain: 2 * periods.onchain + 365 + 365 };
    const least = { etf: first + 30 + 202, futures: periods.futures + 1 + 30 + 292, onchain: 2 * periods.onchain + 292 + 292 };
    for (const [counts, available, isProvisional] of [
      [full, [252, 365, 365], [false, false, false]],
      // One of the earlier adjusted readings had one value too few itself.
      [{ ...full, etf: full.etf - 1 }, [252, 365, 365], [true, false, false]],
      [{ ...full, futures: full.futures - 1 }, [252, 365, 365], [false, true, false]],
      [{ ...full, onchain: full.onchain - 1 }, [252, 365, 365], [false, false, true]],
      [least, [202, 292, 292], [true, true, true]],
    ] as const) {
      const answer = analyse(real(uneven(FRIDAY, counts)), periods, FRIDAY);
      assert.equal(typeof answer.score, 'number', JSON.stringify(periods));
      assert.deepEqual(answer.inputs.map(({ name, history }) => [name, history]), NAMES.map((name, i) => [name, { available: available[i], full: name === 'etf' ? 252 : 365 }]));
      assert.deepEqual(answer.inputs.map((input) => input.isProvisional), isProvisional);
      if (counts !== least) {
        assert.equal(typeof answer.change, 'number');
        continue;
      }
      // The week before has too few days or sessions, so only the change is missing.
      assert.deepEqual([answer.previousScore, answer.change, Object.keys(answer.unavailable)], [null, null, ['previousScore', 'change']]);
      const reasons = ['ETF history available for 197 of 252 sessions, and at least 202 are needed.', 'Futures history available for 285 of 365 days, and at least 292 are needed.', 'On-chain history available for 285 of 365 days, and at least 292 are needed.'];
      assert.equal(answer.unavailable.change!.detail, reasons.join(' '));
    }
  }
  const least = { etf: 243, futures: 328, onchain: 598 };
  for (const [name, text] of [
    ['etf', 'ETF history available for 201 of 252 sessions, and at least 202 are needed.'],
    ['futures', 'Futures history available for 291 of 365 days, and at least 292 are needed.'],
    ['onchain', 'On-chain history available for 291 of 365 days, and at least 292 are needed.'],
  ] as const) {
    const { score, label, unavailable, inputs } = analyse(real(uneven(FRIDAY, { ...least, [name]: least[name] - 1 })), USUAL, FRIDAY);
    assert.deepEqual([score, label, unavailable.score], [null, null, { code: 'missing_score', detail: text }]);
    assert.deepEqual(inputs.map((input) => [input.name, typeof input.score === 'number', input.weight]), NAMES.map((other) => [other, other !== name, 1 / 3]));
    const input = inputs.find((input) => input.name === name)!;
    assert.deepEqual([input.unavailable.score!.code, input.isProvisional], ['insufficient_history', false]);
    // The page of the input already shows this adjusted reading, but it doesn't count.
    assert.deepEqual([typeof input.value, typeof input.adjustment!.multiplier, input.adjustment!.unavailable], ['number', 'number', {}]);
    if (input.name === 'etf') assert.equal(input.adjustment!.earlierMomentum, 231);
    else if (input.name === 'futures') assert.deepEqual([input.adjustment!.earlierOpenInterest, input.adjustment!.earlierFunding], [321, 322]);
    else assert.deepEqual([input.adjustment!.earlierPending, input.adjustment!.earlierPendingAboveZero, input.adjustment!.earlierMomentum], [365, 365, 365]);
  }
});

test('a provisional score is the rank among the earlier values that exist', () => {
  const rows = uneven(FRIDAY, { etf: 260, futures: 360, onchain: 620 });
  const adjusted = { etf: adjustedOf.etf(rows.etf), futures: adjustedOf.futures(rows.futures), onchain: adjustedOf.onchain(rows.onchain) };
  for (const [back, weekEnding] of [[0, FRIDAY], [1, '2026-12-11']] as const) {
    const answer = analyse(real(rows), USUAL, weekEnding);
    for (const [name, week, count] of [['etf', 5, 252], ['futures', 7, 365], ['onchain', 7, 365]] as const) {
      const values = adjusted[name];
      const end = values.length - 1 - week * back;
      const earlier = yearBefore(values, end, count);
      const { score, history } = answer.inputs.find((input) => input.name === name)!;
      near(score, plainRank(values[end], earlier), `${name} ${weekEnding}`);
      assert.deepEqual(history, { available: earlier.length, full: count });
      assert.ok(earlier.length < count);
    }
  }
});

test('on a Friday when U.S. markets are closed, the ETF week ends on the last session before it', () => {
  for (const [friday, last, first] of [['2026-12-25', '2026-12-24', '2026-12-18'], ['2026-04-03', '2026-04-02', '2026-03-27']]) {
    const rows = { ...uneven(friday, { etf: 300, futures: 750, onchain: 750 }), etf: sessionsOf(wander(300).map((btc) => Math.round(btc * 1e8)), last) };
    const { score, input, weekEnding } = run(rows, USUAL, friday);
    assert.deepEqual([typeof score, weekEnding], ['number', friday]);
    assert.deepEqual([input('etf').startDate, input('etf').endDate], [first, last]);
    assert.deepEqual([input('futures').endDate, input('onchain').endDate], [friday, friday]);
    // A missing report on that session is no closure, so the one before it doesn't step in.
    const gap = run(justEnough({ ...rows, etf: change(rows.etf, { [last]: { sats: null, funds: '[]', others: '{"A":"missing"}' } }) }, friday), USUAL, friday);
    assert.deepEqual([gap.score, gap.input('etf').score, gap.input('etf').endDate], [null, null, last]);
    assert.equal(gap.input('etf').unavailable.score!.detail, `No fund reported a closing balance on ${last}.`);
  }
});

test('a missing Friday report or day leaves its input without a score and says so', () => {
  const rows = uneven('2026-12-22');
  const both = rows.etf.map((row) => ({ ...row, funds: '["A","B"]' }));
  const noTakers = 'No taker volume for 2026-12-18.';
  for (const [name, own, reason, available, hasValue] of [
    ['etf', { etf: change(both, { [FRIDAY]: { funds: '["A"]', others: '{"B":"missing"}' } }) }, 'B did not report a closing balance on 2026-12-18.', 252],
    ['etf', { etf: change(rows.etf, { [FRIDAY]: null }) }, 'No fund reported a closing balance on 2026-12-18.', 252],
    ['etf', { etf: rows.etf.filter(({ date }) => date < FRIDAY) }, 'Still waiting for the ETF balances of 2026-12-18.', 252],
    ['futures', { futures: change(rows.futures, { [FRIDAY]: null }) }, noTakers, 365],
    ['futures', { futures: change(rows.futures, { [FRIDAY]: { takerSellUsd: null } }) }, noTakers, 365],
    // What doesn't take the missing part still shows.
    ['futures', { futures: change(rows.futures, { [FRIDAY]: { openInterestUsd: null } }) }, 'No open interest for 2026-12-18.', 365, true],
    ['futures', { futures: change(rows.futures, { [FRIDAY]: { closeUsd: null } }) }, 'No BTC price for 2026-12-18.', 365, true],
    ['futures', { futures: change(rows.futures, { '2026-12-16': { fundingRatePct: null } }) }, 'No funding rate for 2026-12-16.', 363, true],
    ['futures', { futures: rows.futures.filter(({ date }) => date < '2026-12-17') }, 'Still waiting for the futures data of 2026-12-18.', 364],
    // Just enough on-chain data for a score, so 292 earlier days at the most.
    ['onchain', { onchain: change(rows.onchain, { [FRIDAY]: { feesSats: null } }) }, 'No fee data for 2026-12-18.', 292],
    ['onchain', { onchain: change(rows.onchain, { [FRIDAY]: { pendingFeesSats: null } }) }, 'No pending fee data for 2026-12-18.', 292, true],
    ['onchain', { onchain: rows.onchain.filter(({ date }) => date < '2026-12-17') }, 'Still waiting for the on-chain data of 2026-12-18.', 291],
  ] as [InputName, Partial<Rows>, string, number, true?][]) {
    // The week before is complete, so it is shown, and the newest one says what it lacks.
    const older = run({ ...rows, ...own });
    assert.deepEqual([older.weekEnding, typeof older.score], ['2026-12-11', 'number']);
    assert.deepEqual(older.newestWeek, { weekEnding: FRIDAY, unavailable: { code: 'missing_score', detail: reason } });
    // Without an older week, the newest one shows what it has.
    const newest = run(justEnough({ ...rows, ...own }));
    assert.deepEqual([newest.weekEnding, newest.score, newest.newestWeek], [FRIDAY, null, null]);
    const { value, score, unavailable, history } = newest.input(name);
    assert.deepEqual([typeof value, unavailable.value?.detail, score, unavailable.score!.detail, history.available], [hasValue ? 'number' : 'object', hasValue ? undefined : reason, null, reason, available]);
  }
});

test('a gap in the history leaves out the values it touches, and no older ones take their place', () => {
  const rows = uneven();
  const [session, day] = ['2026-06-10', '2026-03-03'];
  const etf = change(rows.etf, { [session]: null });
  const futures = change(rows.futures, { [day]: { takerBuyUsd: null } });
  const onchain = change(rows.onchain, { [day]: null });
  const answer = run({ etf, futures, onchain });
  // A close belongs to three adjusted rates over five sessions, a day to five imbalances, and to the fees of two periods.
  for (const [name, values, available, full] of [
    ['etf', adjustedOf.etf(etf), 249, 252], ['futures', adjustedOf.futures(futures), 360, 365], ['onchain', adjustedOf.onchain(onchain), 351, 365],
  ] as const) {
    const earlier = yearBefore(values, values.length - 1, full);
    assert.deepEqual([earlier.length, answer.input(name).history, answer.input(name).isProvisional], [available, { available, full }, true]);
    near(answer.input(name).score, plainRank(values.at(-1)!, earlier), name);
  }
  assert.deepEqual([answer.weekEnding, typeof answer.score, answer.newestWeek], [FRIDAY, 'number', null]);

  // Six gaps leave out 84 of the 365 days, which is too much. So it is for the later ones of those days themselves.
  const gaps = ['01', '02', '03', '04', '05', '06'].map((month) => [`2026-${month}-20`, { blocks: null }]);
  const { score, newestWeek, input } = run({ onchain: change(rows.onchain, Object.fromEntries(gaps)) });
  assert.deepEqual([score, newestWeek, typeof input('onchain').value, input('onchain').history], [null, null, 'number', { available: 114, full: 365 }]);
  assert.equal(input('onchain').unavailable.score!.detail, 'On-chain history available for 114 of 365 days, and at least 292 are needed.');

  // Without a whole feed there is no history either, but more days of the others wouldn't help.
  const lacking = run({ futures: rows.futures.map((day) => ({ ...day, openInterestUsd: null })), onchain: rows.onchain.map((day) => ({ ...day, pendingFeesSats: null })) });
  assert.deepEqual(['futures', 'onchain'].map((name) => lacking.input(name as InputName).unavailable.score!.detail), [`No open interest for ${FRIDAY}.`, 'No pending fee data for 7 of these 7 days.']);
});

test('a changed set of funds is no history to compare with', () => {
  const rows = uneven();
  const joinedBy = (count: number) => rows.etf.map((row) => (row.date < datesTo(SESSIONS, FRIDAY, count)[0] ? row : { ...row, funds: '["A","B"]' }));
  const { score, input } = run({ etf: joinedBy(100) });
  // Of the 100 closes with both funds, the first ten have no momentum, the next 30 no volatility, and the last one is the newest.
  assert.deepEqual([score, typeof input('etf').value, input('etf').history], [null, 'number', { available: 59, full: 252 }]);
  assert.equal(input('etf').unavailable.score!.detail, 'ETF history available for 59 of 252 sessions, and at least 202 are needed.');
  const etf = joinedBy(260);
  const adjusted = adjustedOf.etf(etf.slice(-260));
  assert.deepEqual(run({ etf }).input('etf').history, { available: 219, full: 252 });
  near(run({ etf }).input('etf').score, plainRank(adjusted.at(-1)!, adjusted.slice(-220, -1)));
});

test('zero denominators leave no score, and a zero reading is a reading', () => {
  const rows = uneven();
  const oneDay: Periods = { ...USUAL, etf: 1, futures: 1 };
  const quiet = change(rows.futures, { [FRIDAY]: { takerBuyUsd: 0, takerSellUsd: 0 } });
  const daily = run(justEnough({ ...rows, futures: quiet }), oneDay).input('futures');
  assert.deepEqual([daily.value, daily.score, daily.history, daily.unavailable.score], [null, null, { available: 365, full: 365 }, { code: 'no_volume', detail: 'There was no taker volume up to 2026-12-18.' }]);
  assert.equal(typeof run({ futures: quiet }).score, 'number'); // Over five days there was some.
  const sold = run(justEnough({ ...rows, futures: change(rows.futures, { [FRIDAY]: { takerBuyUsd: 0, takerSellUsd: 7 } }) }), oneDay).input('futures');
  assert.deepEqual([sold.value, sold.score, sold.interpretation, sold.unavailable.score], [null, null, null, { code: 'one_sided', detail: 'Takers only sold in the period to 2026-12-18, and a ratio needs both sides.' }]);

  const empty = change(rows.etf, { '2026-12-17': { sats: 0 } });
  const opening = run(justEnough({ ...rows, etf: empty }), oneDay).input('etf');
  assert.deepEqual([opening.value, opening.score, opening.unavailable.score], [null, null, { code: 'zero_opening_balance', detail: 'Total holdings were zero on 2026-12-17.' }]);

  const balanced = run({ futures: change(rows.futures, { [FRIDAY]: { takerBuyUsd: 100, takerSellUsd: 100 } }) }, oneDay).input('futures');
  assert.deepEqual([balanced.value, balanced.interpretation, typeof balanced.score], [0, 'Balanced', 'number']);

  const none = run({ onchain: change(rows.onchain.slice(-586), { [FRIDAY]: { blocks: 0 } }) }, { ...USUAL, onchain: 1 }).input('onchain');
  assert.deepEqual([none.value, none.score, none.unavailable.score], [null, null, { code: 'no_blocks', detail: 'There were no blocks in the period to 2026-12-18.' }]);
  const free = run({ onchain: change(rows.onchain, { [FRIDAY]: { feesSats: 0 } }) }, { ...USUAL, onchain: 1 }).input('onchain');
  assert.deepEqual([free.value, free.score, free.interpretation, free.isProvisional], [0, 0, 'Very weak', false]);
});

test('an older complete week is shown for up to four weeks, and all its inputs belong to that week', () => {
  // The other two are already six days further, as far as they can get before the next Friday is over.
  const rows = { ...uneven('2026-12-24'), etf: uneven('2026-12-31').etf };
  const upTo = (last: string) => ({ ...rows, etf: rows.etf.filter(({ date }) => date <= last) });
  const waiting = { weekEnding: FRIDAY, unavailable: { code: 'missing_score', detail: 'Still waiting for the ETF balances of 2026-12-18.' } };
  for (const [last, weekEnding] of [['2026-12-17', '2026-12-11'], ['2026-12-10', '2026-12-04'], ['2026-11-25', '2026-11-20']]) {
    const { newestWeek, inputs, ...answer } = run(upTo(last));
    assert.deepEqual([answer.weekEnding, newestWeek], [weekEnding, waiting]);
    assert.deepEqual(inputs.map(({ endDate }) => endDate), Array(3).fill(weekEnding));
    // Its change is the one to the week before it, not to the newest one.
    const then = analyse(real({ ...rows, futures: rows.futures.filter(({ date }) => date <= weekEnding), onchain: rows.onchain.filter(({ date }) => date <= weekEnding) }), USUAL, weekEnding);
    assert.deepEqual([typeof then.change, answer.score, answer.previousScore, answer.change], ['number', then.score, then.previousScore, then.change]);
  }
  // Sessions that haven't arrived count without weekends and Thanksgiving: 21 are missing, the last one being Friday's own.
  const { weekEnding, score, newestWeek, input } = run(upTo('2026-11-18'));
  assert.deepEqual([weekEnding, score, newestWeek, input('etf').history], [FRIDAY, null, null, { available: 252 - 20, full: 252 }]);
  assert.equal(run(upTo('2025-12-01')).input('etf').history.available, 0); // More than a year late.
});

test('demo data never counts next to real data, and without any data nothing is zero', () => {
  const stored = real(uneven());
  const mixed = analyse({ ...stored, futures: { ...stored.futures, dataset: 'synthetic' } }, USUAL, FRIDAY);
  assert.deepEqual([mixed.dataMode, mixed.score, mixed.inputs.map((input) => typeof input.score === 'number'), mixed.inputs[1].sources], ['real', null, [true, false, true], []]);
  assert.equal(mixed.unavailable.score!.detail, 'Only demo data is loaded, and it never mixes with real data.');

  const later = run({ futures: takersOf([1, 2], '2026-12-20') }).input('futures'); // The first days came after the Friday.
  assert.deepEqual([later.value, later.interpretation, later.score, later.history.available], [null, null, null, 0]);

  const nothing = { dataset: null, sources: [], rows: [] };
  const empty = analyse({ etf: nothing, futures: nothing, onchain: nothing }, USUAL, FRIDAY);
  assert.deepEqual([empty.weekEnding, empty.score, empty.previousScore, empty.change, empty.newestWeek], [FRIDAY, null, null, null, null]);
  assert.deepEqual(empty.inputs.map(({ value, score, history }) => [value, score, history]), [252, 365, 365].map((full) => [null, null, { available: 0, full }]));
  assert.equal(empty.unavailable.score!.detail, 'No ETF balances loaded. No futures data loaded. No on-chain data loaded.');
});
