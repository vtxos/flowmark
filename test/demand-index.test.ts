import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calendarDays, tradingSessions } from '../src/calendar.ts';
import { PERIODS, type SessionRow } from '../src/demand.ts';
import { analyseDemandIndex, compose, labelOf, latestFriday, NAMES, type InputName, type Periods, type StoredInputs, type Week } from '../src/demand-index.ts';
import { demoIndex } from '../src/demand-index-demo.ts';
import type { FuturesDay } from '../src/futures.ts';
import { rankAmong } from '../src/series.ts';
import { analyseTransactions, PERIODS as ONCHAIN_PERIODS, type TransactionsDay } from '../src/transactions.ts';
import { pseudoRandom, stepsOf, wander, yearBefore } from './fixtures.ts';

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
/** Takers who trade $200 a day, with these imbalances in percent, on the days up to `last`. */
const takersOf = (imbalances: number[], last = FRIDAY): FuturesDay[] =>
  datesTo(DATES, last, imbalances.length).map((date, i) => ({
    date, takerBuyUsd: 100 + imbalances[i], takerSellUsd: 100 - imbalances[i], openInterestUsd: null, closeUsd: null, fundingRatePct: null,
  }));
/** Days on which all four on-chain measures move together, so that a day's index is the rank of its level. */
const chainOf = (levels: number[], last = FRIDAY): TransactionsDay[] =>
  datesTo(DATES, last, levels.length).map((date, i) => ({
    date, feesSats: levels[i], blocks: 1, transactions: levels[i], pending: levels[i] ** 2, transferredSats: levels[i], coverage: 1,
  }));

/** Uneven histories up to `last`, the same ones on every run. */
const uneven = (last = FRIDAY, counts = { etf: 560, futures: 420, onchain: 430 }) => ({
  etf: sessionsOf(wander(counts.etf).map((btc) => Math.round(btc * 1e8)), last),
  futures: takersOf(pseudoRandom(counts.futures + 7).slice(7).map((n) => n / 500), last),
  onchain: chainOf(pseudoRandom(counts.onchain + 31).slice(31).map((n) => n + 20_000), last),
});
type Rows = ReturnType<typeof uneven>;
const real = (rows: Rows): StoredInputs => {
  const stored = <Row>(rows: Row[], source: string) => ({ dataset: 'real' as const, sources: [source], rows });
  return { etf: stored(rows.etf, 'E'), futures: stored(rows.futures, 'F'), onchain: stored(rows.onchain, 'C') };
};
const run = (rows: Partial<Rows>, periods = USUAL, friday = FRIDAY) => {
  const answer = analyseDemandIndex(real({ ...uneven(friday), ...rows }), periods, friday);
  return { ...answer, input: (name: InputName) => answer.inputs.find((input) => input.name === name)! };
};
/** What the usual periods need for a Friday and nothing older, so that no earlier week can be shown instead. */
const justEnough = (rows: Rows, friday = FRIDAY): Rows => {
  const since = { etf: 293, futures: 370, onchain: 372 };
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
const plainRank = (value: number, others: number[]) =>
  (100 * (others.filter((other) => other < value).length + 0.5 * others.filter((other) => other === value).length)) / others.length;
/** The adjusted rates and the imbalances of these rows over 5 sessions or days, worked out the long way. NaN where a row is missing. */
const adjustedOf = (rows: SessionRow[], dates = datesTo(SESSIONS, rows.at(-1)!.date, 560)) =>
  stepsOf(dates.map((date) => rows.find((row) => row.date === date)?.sats ?? NaN), 5).adjusted;
const imbalancesOf = (rows: FuturesDay[], dates = datesTo(DATES, rows.at(-1)!.date, 420)) => {
  const total = (name: 'takerBuyUsd' | 'takerSellUsd', i: number) =>
    [0, 1, 2, 3, 4].reduce((sum, k) => sum + (rows.find((row) => row.date === dates[i - k])?.[name] ?? NaN), 0);
  return dates.map((_, i) => [total('takerBuyUsd', i), total('takerSellUsd', i)]).map(([buys, sells]) => (100 * (buys - sells)) / (buys + sells));
};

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
  assert.deepEqual(PERIODS.map((etf) => read({ ...USUAL, etf }).inputs[0]).map(({ value, adjustment }) => [value, adjustment!.previousDemandRatePct, adjustment!.volatilityPp, adjustment!.adjustedRatePct!.toFixed(2)]), [
    [-2, -3.5, 1, '-1.09'], [2, 0.5, 1, '2.91'], [-2, -0.5, 1, '-2.91'],
  ]);
  assert.deepEqual(read(USUAL), usual);
});

test('all 27 combinations follow the formulas on both Fridays, and each input only follows its own period', () => {
  const rows = uneven();
  const total = (values: number[], end: number, period: number) => values.slice(end - period + 1, end + 1).reduce((a, b) => a + b);
  const closes = rows.etf.map((row) => row.sats!);
  const steps = Object.fromEntries(PERIODS.map((period) => [period, stepsOf(closes, period)]));
  const [buys, sells] = [rows.futures.map((day) => day.takerBuyUsd!), rows.futures.map((day) => day.takerSellUsd!)];
  /** Reading and score of an input, worked out the long way. */
  const expected = {
    etf(period: number, back: number) {
      const { rates, adjusted } = steps[period];
      const end = closes.length - 1 - 5 * back;
      return [rates[end], plainRank(adjusted[end], adjusted.slice(end - 252, end))];
    },
    futures(period: number, back: number) {
      const imbalance = (i: number) => (100 * (total(buys, i, period) - total(sells, i, period))) / (total(buys, i, period) + total(sells, i, period));
      const end = buys.length - 1 - 7 * back;
      return [imbalance(end), plainRank(imbalance(end), Array.from({ length: 365 }, (_, k) => imbalance(end - 1 - k)))];
    },
    onchain(period: number, back: number) {
      const { score } = analyseTransactions(rows.onchain.slice(0, rows.onchain.length - 7 * back), period as Periods['onchain']).current!;
      return [score!, score!];
    },
  };
  const seen = new Set<string>();
  for (const periods of ALL_PERIODS) {
    const what = JSON.stringify(periods);
    const answer = run(rows, periods);
    const scores = NAMES.map((name) => {
      const input = answer.input(name);
      const [[value, score], [, previousScore]] = [expected[name](periods[name], 0), expected[name](periods[name], 1)];
      near(input.value, value, what);
      near(input.score, score, what);
      near(input.previousScore, previousScore, what);
      near(input.pointsChange, (score - previousScore) / 3, what);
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
    assert.equal(analyseDemandIndex(real(rows), periods, '2026-12-11').score, answer.previousScore);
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
  for (const periods of ALL_PERIODS) assert.deepEqual(analyseDemandIndex(real(wild), periods, FRIDAY), analyseDemandIndex(real(rows), periods, FRIDAY));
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
  for (const [etf, day] of [[[0, 0], [0, 0]], [[252, 0], [365, 0]], [[63, 0], [73, 0]], [[100, 52], [150, 65]], [[188, 2], [219, 0]]]) {
    const onchain = chainOf(levels(365, day[0], day[1]).map((level) => level + 2));
    const answer = run({ etf: sessionsOf(closes(levels(252, etf[0], etf[1]))), futures: takersOf(levels(365, day[0], day[1])), onchain }, oneDay);
    const [a, b] = [(100 * (etf[0] + etf[1] / 2)) / 252, (100 * (day[0] + day[1] / 2)) / 365];
    near(answer.input('etf').score, a);
    near(answer.input('futures').score, b);
    near(answer.input('onchain').score, b);
    near(answer.score, (a + 2 * b) / 3);
  }
  const flat = run({ etf: sessionsOf(Array(300).fill(5e13)), futures: takersOf(Array(400).fill(0)), onchain: chainOf(Array(400).fill(7)) });
  assert.deepEqual([flat.score, flat.label, flat.previousScore, flat.change], [50, 'Typical', 50, 0]);
  assert.deepEqual(flat.inputs.map((i) => [i.value, i.score, i.interpretation]), [[0, 50, 'Flat holdings'], [0, 50, 'Balanced'], [50, 50, 'Moderate']]);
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
  const week = (scores: number[]) =>
    Object.fromEntries(NAMES.map((name, i) => [name, { startDate: '', endDate: '', history: { available: 1, full: 1 }, sources: [], value: 0, score: scores[i] }])) as unknown as Week;
  const { score, previousScore, change, inputs } = compose(USUAL, FRIDAY, week([etf + 15, 60, 45]), week([etf, 60, 45]));
  assert.deepEqual([etf, previousScore, score, change, inputs.map((input) => input.pointsChange)], [75, 60, 65, 5, [5, 0, 0]]);
});

test('the same change in holdings scores lower after a stronger period than after a weaker one', () => {
  const rows = uneven();
  const [start, , , , , , , , , , end] = datesTo(SESSIONS, FRIDAY, 11);
  // Only the close that opens the period before changes, so the latest rate is the same.
  const after = (sats: number) => run({ etf: change(rows.etf, { [start]: { sats } }) });
  const opening = rows.etf.at(-6)!.sats!;
  const [weaker, stronger] = [after(Math.round(opening * 1.02)), after(Math.round(opening * 0.98))];
  const [a, b] = [weaker, stronger].map(({ input }) => input('etf'));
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
    const full = { etf: first + 252 + 252, futures: 365 + periods.futures, onchain: 365 + periods.onchain };
    const least = { etf: first + 30 + 202, futures: 292 + periods.futures, onchain: full.onchain };
    for (const [counts, available, isProvisional] of [
      [full, [252, 365, 365], [false, false, false]],
      [{ ...full, etf: full.etf - 1 }, [252, 365, 365], [true, false, false]], // One earlier adjusted rate had 251.
      [least, [202, 292, 365], [true, true, false]],
    ] as const) {
      const answer = analyseDemandIndex(real(uneven(FRIDAY, counts)), periods, FRIDAY);
      assert.equal(typeof answer.score, 'number', JSON.stringify(periods));
      assert.deepEqual(answer.inputs.map(({ name, history }) => [name, history]), NAMES.map((name, i) => [name, { available: available[i], full: name === 'etf' ? 252 : 365 }]));
      assert.deepEqual(answer.inputs.map((input) => input.isProvisional), isProvisional);
      // The week before has too few days or sessions, so only the change is missing.
      assert.deepEqual([answer.previousScore, answer.change, Object.keys(answer.unavailable)], [null, null, ['previousScore', 'change']]);
      const reasons = ['ETF history available for 197 of 252 sessions, and at least 202 are needed.', 'Futures history available for 285 of 365 days, and at least 292 are needed.', 'On-chain history available for 358 of 365 days, and all are needed.'];
      assert.equal(answer.unavailable.change!.detail, reasons.slice(counts === least ? 0 : 2).join(' '));
    }
  }
  const least = { etf: 243, futures: 297, onchain: 372 };
  for (const [name, text] of [
    ['etf', 'ETF history available for 201 of 252 sessions, and at least 202 are needed.'],
    ['futures', 'Futures history available for 291 of 365 days, and at least 292 are needed.'],
    ['onchain', 'On-chain history available for 364 of 365 days, and all are needed.'],
  ] as const) {
    const { score, label, unavailable, inputs } = analyseDemandIndex(real(uneven(FRIDAY, { ...least, [name]: least[name] - 1 })), USUAL, FRIDAY);
    assert.deepEqual([score, label, unavailable.score], [null, null, { code: 'missing_score', detail: text }]);
    assert.deepEqual(inputs.map((input) => [input.name, typeof input.score === 'number', input.weight]), NAMES.map((other) => [other, other !== name, 1 / 3]));
    const input = inputs.find((input) => input.name === name)!;
    assert.deepEqual([input.unavailable.score!.code, input.isProvisional], ['insufficient_history', false]);
    // The ETF page already shows this adjusted rate, but it doesn't count.
    if (name === 'etf') assert.deepEqual([typeof input.value, typeof input.adjustment!.adjustedRatePct, input.adjustment!.earlierMomentum], ['number', 'number', 231]);
  }
});

test('a provisional score is the rank among the earlier values that exist', () => {
  const rows = uneven(FRIDAY, { etf: 260, futures: 320, onchain: 430 });
  const [rates, imbalances] = [adjustedOf(rows.etf), imbalancesOf(rows.futures)];
  for (const [back, weekEnding] of [[0, FRIDAY], [1, '2026-12-11']] as const) {
    const answer = analyseDemandIndex(real(rows), USUAL, weekEnding);
    for (const [name, values, end, count] of [['etf', rates, 559 - 5 * back, 252], ['futures', imbalances, 419 - 7 * back, 365]] as const) {
      const earlier = values.slice(end - count, end).filter((value) => !Number.isNaN(value));
      const { score, history } = answer.inputs.find((input) => input.name === name)!;
      near(score, plainRank(values[end], earlier), `${name} ${weekEnding}`);
      assert.deepEqual(history, { available: earlier.length, full: count });
      assert.ok(earlier.length < count);
    }
  }
});

test('on a Friday when U.S. markets are closed, the ETF week ends on the last session before it', () => {
  for (const [friday, last, first] of [['2026-12-25', '2026-12-24', '2026-12-18'], ['2026-04-03', '2026-04-02', '2026-03-27']]) {
    const rows = { ...uneven(friday), etf: sessionsOf(wander(300).map((btc) => Math.round(btc * 1e8)), last) };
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
  for (const [name, own, reason, available] of [
    ['etf', { etf: change(both, { [FRIDAY]: { funds: '["A"]', others: '{"B":"missing"}' } }) }, 'B did not report a closing balance on 2026-12-18.', 252],
    ['etf', { etf: change(rows.etf, { [FRIDAY]: null }) }, 'No fund reported a closing balance on 2026-12-18.', 252],
    ['etf', { etf: rows.etf.filter(({ date }) => date < FRIDAY) }, 'Still waiting for the ETF balances of 2026-12-18.', 252],
    ['futures', { futures: change(rows.futures, { [FRIDAY]: null }) }, noTakers, 365],
    ['futures', { futures: change(rows.futures, { [FRIDAY]: { takerSellUsd: null } }) }, noTakers, 365],
    ['futures', { futures: rows.futures.filter(({ date }) => date < '2026-12-17') }, 'Still waiting for the taker volumes of 2026-12-18.', 364],
    ['onchain', { onchain: change(rows.onchain, { [FRIDAY]: { pending: null } }) }, 'No pending transaction data for 2026-12-18.', 365],
    ['onchain', { onchain: rows.onchain.filter(({ date }) => date < '2026-12-17') }, 'Still waiting for the on-chain data of 2026-12-18.', 364],
  ] as const) {
    // The week before is complete, so it is shown, and the newest one says what it lacks.
    const older = run({ ...rows, ...own });
    assert.deepEqual([older.weekEnding, typeof older.score], ['2026-12-11', 'number']);
    assert.deepEqual(older.newestWeek, { weekEnding: FRIDAY, unavailable: { code: 'missing_score', detail: reason } });
    // Without an older week, the newest one shows what it has.
    const newest = run(justEnough({ ...rows, ...own }));
    assert.deepEqual([newest.weekEnding, newest.score, newest.newestWeek], [FRIDAY, null, null]);
    const { value, score, unavailable, history } = newest.input(name);
    assert.deepEqual([value, unavailable.value!.detail, score, unavailable.score!.detail, history.available], [null, reason, null, reason, available]);
  }
});

test('a gap in the history leaves out the values it touches, but never a part of the on-chain score', () => {
  const rows = uneven();
  const [session, day] = ['2026-06-10', '2026-03-03'];
  const etf = change(rows.etf, { [session]: null });
  const futures = change(rows.futures, { [day]: { takerBuyUsd: null } });
  const answer = run({ etf, futures });
  // A close belongs to three adjusted rates over five sessions, and a day to five imbalances.
  for (const [name, values, available, full] of [['etf', adjustedOf(etf), 249, 252], ['futures', imbalancesOf(futures), 360, 365]] as const) {
    const earlier = values.slice(-1 - full, -1).filter((value) => !Number.isNaN(value));
    assert.deepEqual([earlier.length, answer.input(name).history], [available, { available, full }]);
    near(answer.input(name).score, plainRank(values.at(-1)!, earlier), name);
  }
  assert.deepEqual([answer.weekEnding, typeof answer.score, answer.newestWeek], [FRIDAY, 'number', null]);

  const { score, weekEnding, input } = run({ onchain: change(rows.onchain, { '2025-12-14': null, [day]: { blocks: null } }) });
  // The first of the two gaps is only as far back as the four oldest of the 365 earlier weeks.
  assert.deepEqual([score, weekEnding, input('onchain').value, input('onchain').history], [null, FRIDAY, null, { available: 365 - 7 - 3, full: 365 }]);
  assert.equal(input('onchain').unavailable.score!.detail, 'On-chain history available for 355 of 365 days, and all are needed.');
});

test('a changed set of funds is no history to compare with', () => {
  const rows = uneven();
  const joinedBy = (count: number) => rows.etf.map((row) => (row.date < datesTo(SESSIONS, FRIDAY, count)[0] ? row : { ...row, funds: '["A","B"]' }));
  const { score, input } = run({ etf: joinedBy(100) });
  // Of the 100 closes with both funds, the first ten have no momentum, the next 30 no volatility, and the last one is the newest.
  assert.deepEqual([score, typeof input('etf').value, input('etf').history], [null, 'number', { available: 59, full: 252 }]);
  assert.equal(input('etf').unavailable.score!.detail, 'ETF history available for 59 of 252 sessions, and at least 202 are needed.');
  const etf = joinedBy(260);
  const adjusted = adjustedOf(etf.slice(-260));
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

  const empty = change(rows.etf, { '2026-12-17': { sats: 0 } });
  const opening = run(justEnough({ ...rows, etf: empty }), oneDay).input('etf');
  assert.deepEqual([opening.value, opening.score, opening.unavailable.score], [null, null, { code: 'zero_opening_balance', detail: 'Total holdings were zero on 2026-12-17.' }]);

  const balanced = run({ futures: change(rows.futures, { [FRIDAY]: { takerBuyUsd: 100, takerSellUsd: 100 } }) }, oneDay).input('futures');
  assert.deepEqual([balanced.value, balanced.interpretation, typeof balanced.score], [0, 'Balanced', 'number']);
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
    const then = analyseDemandIndex(real({ ...rows, futures: rows.futures.filter(({ date }) => date <= weekEnding), onchain: rows.onchain.filter(({ date }) => date <= weekEnding) }), USUAL, weekEnding);
    assert.deepEqual([typeof then.change, answer.score, answer.previousScore, answer.change], ['number', then.score, then.previousScore, then.change]);
  }
  // Sessions that haven't arrived count without weekends and Thanksgiving: 21 are missing, the last one being Friday's own.
  const { weekEnding, score, newestWeek, input } = run(upTo('2026-11-18'));
  assert.deepEqual([weekEnding, score, newestWeek, input('etf').history], [FRIDAY, null, null, { available: 252 - 20, full: 252 }]);
  assert.equal(run(upTo('2025-12-01')).input('etf').history.available, 0); // More than a year late.
});

test('demo data never counts next to real data, and without any data nothing is zero', () => {
  const stored = real(uneven());
  const mixed = analyseDemandIndex({ ...stored, futures: { ...stored.futures, dataset: 'synthetic' } }, USUAL, FRIDAY);
  assert.deepEqual([mixed.dataMode, mixed.score, mixed.inputs.map((input) => typeof input.score === 'number'), mixed.inputs[1].sources], ['real', null, [true, false, true], []]);
  assert.equal(mixed.unavailable.score!.detail, 'Only demo data is loaded, and it never mixes with real data.');

  const later = run({ futures: takersOf([1, 2], '2026-12-20') }).input('futures'); // The first days came after the Friday.
  assert.deepEqual([later.value, later.interpretation, later.score, later.history.available], [null, null, null, 0]);

  const nothing = { dataset: null, sources: [], rows: [] };
  const empty = analyseDemandIndex({ etf: nothing, futures: nothing, onchain: nothing }, USUAL, FRIDAY);
  assert.deepEqual([empty.weekEnding, empty.score, empty.previousScore, empty.change, empty.newestWeek], [FRIDAY, null, null, null, null]);
  assert.deepEqual(empty.inputs.map(({ value, score, history }) => [value, score, history]), [252, 365, 365].map((full) => [null, null, { available: 0, full }]));
  assert.equal(empty.unavailable.score!.detail, 'No ETF balances loaded. No taker volumes loaded. No on-chain data loaded.');
});
