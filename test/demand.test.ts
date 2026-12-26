import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseHoldings } from '../scripts/seed-holdings.ts';
import { analyse, interpret, multiplierOf, PERIODS, type FundRecord, type MetricName, type Period } from '../src/demand.ts';
import { deviationOf } from '../src/series.ts';
import { recordsFrom, SESSIONS, sessionRows, stepsOf, wander, yearBefore } from './fixtures.ts';

const run = (records: FundRecord[], period?: Period, usd: [string, number][] = []) => {
  const { current, observations } = analyse(sessionRows(records), new Map(usd), period);
  assert.ok(current);
  return { current, observations };
};
const near = (actual: number | null | undefined, expected: number, message?: string) =>
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) < 1e-9, `${message ?? ''} ${actual} ≠ ${expected}`);
const fill = (count: number, btc: number) => Array<number>(count).fill(btc);

test('the acceptance example', () => {
  const { current, observations } = run(parseHoldings(readFileSync('fixtures/acceptance-example.csv', 'utf8')));
  assert.equal(observations.length, 11);
  assert.ok(observations.every((o) => o.coverage.status === 'complete'));
  assert.deepEqual([0, 5, 10].map((i) => observations[i].totalHoldingsBtc), [1_000_000, 900_000, 805_000]);
  assert.deepEqual([5, 10].map((i) => observations[i].estimatedNetFlowBtc), [-100_000, -95_000]);

  near(current.previousDemandRatePct, -10);
  near(current.demandRatePct, -95 / 9);
  near(current.momentumPp, -5 / 9);
  assert.equal(current.demandRatePct?.toFixed(2), '-10.56');
  assert.equal(current.momentumPp?.toFixed(2), '-0.56');
  assert.equal(current.interpretation, 'Accelerating proportional withdrawals');
  assert.equal(current.percentile, null);
  assert.deepEqual(current.unavailable.percentile, {
    code: 'insufficient_history',
    detail: 'Needs at least 202 of the 252 earlier rates, and only 5 are available.',
  });
  assert.deepEqual(current.funds.map((f) => f.fundId), ['DEMO-A', 'DEMO-C', 'DEMO-B']);
  for (const [i, expected] of [-10, -10 / 9, 5 / 9].entries()) near(current.funds[i].contributionPp, expected);
  assert.deepEqual(current.concentration, { fundCount: 2, topFunds: ['DEMO-A', 'DEMO-C'], topSharePct: 100 });
});

for (const period of PERIODS) {
  const needed = {
    demandRatePct: period + 1,
    previousDemandRatePct: 2 * period + 1,
    momentumPp: 2 * period + 1,
    percentile: period + 203,
    volatilityPp: 2 * period + 1 + 30,
    multiplier: 2 * period + 1 + 30,
    adjustedRatePct: 2 * period + 1 + 30,
    adjustedPercentile: 2 * period + 1 + 30 + 202,
  };
  test(`${period}D: rate from ${needed.demandRatePct} closes, momentum from ${needed.momentumPp}, percentile from ${needed.percentile}, adjusted from ${needed.adjustedRatePct} and ${needed.adjustedPercentile}`, () => {
    const { observations } = run(recordsFrom({ A: wander(560) }), period);
    for (const [metric, closes] of Object.entries(needed) as [MetricName, number][]) {
      observations.forEach((o, i) => {
        const isEnough = i + 1 >= closes;
        assert.equal(o[metric] !== null, isEnough, `${metric} with ${i + 1} closes`);
        assert.equal(o.unavailable[metric]?.code, isEnough ? undefined : 'insufficient_history');
      });
    }
    // The volatility has a full history after 252 momentum values, and the ranking after 252 rates that were adjusted with one.
    const full = { adjustedRatePct: 2 * period + 1 + 252, adjustedPercentile: 2 * period + 1 + 252 + 252 };
    observations.forEach((o, i) => {
      const expected = (['adjustedRatePct', 'adjustedPercentile'] as const).filter((metric) => i + 1 >= needed[metric] && i + 1 < full[metric]);
      assert.deepEqual(o.provisional, expected, `${i + 1} closes`);
      assert.deepEqual([o.earlierMomentum, o.earlierAdjusted], [2 * period, 2 * period + 30].map((first) => Math.max(0, Math.min(252, i - first))));
    });
  });
}

test('momentum in the same direction strengthens a rate and against it softens it, by half at most', () => {
  for (const [previous, rate, multiplier, adjusted] of [
    [0.5, 2, '1.4526', '2.91'], [2, 2, '1.0000', '2.00'], [3.5, 2, '0.5474', '1.09'],
    [-0.5, -2, '1.4526', '-2.91'], [-2, -2, '1.0000', '-2.00'], [-3.5, -2, '0.5474', '-1.09'],
  ] as const) {
    const found = multiplierOf(rate, rate - previous, 1);
    assert.deepEqual([found.toFixed(4), (rate * found).toFixed(2)], [multiplier, adjusted]);
    assert.equal(multiplierOf(-rate, previous - rate, 1), found);
  }
  for (const [rate, momentum, volatility, expected] of [
    [2, 1e300, 1e-300, 1.5], [2, -1e300, 1e-300, 0.5], [-2, 1e300, 1e-300, 0.5], [-2, -40, 1, 1.5], // Extremes level off,
    [0, 5, 1, 1], [0, -5, 1, 1], [5, 0, 1, 1], [5, 3, 0, 1], [0, 0, 0, 1], // and nothing to go by changes nothing.
  ]) assert.equal(multiplierOf(rate, momentum, volatility), expected, `${rate} ${momentum} ${volatility}`);
});

test('the standard deviation divides by the number of values, and equal values have none', () => {
  assert.equal(deviationOf([2, 4, 4, 4, 5, 5, 7, 9]), 2);
  assert.equal(deviationOf([2, 4, 4, 4, 5, 5, 7, 9].map((value) => value + 2 ** 40)), 2);
  assert.equal(deviationOf(Array(100).fill(0.1)), 0);
  assert.equal(deviationOf([5, ...Array(252).fill(0.1), 7], 1, 253), 0);
});

test('each adjusted rate and its percentile only use what was known at that close', () => {
  const closes: (number | 'missing')[] = wander(740);
  closes[100] = closes[150] = 'missing'; // Each blanks three momentum values: its own, and those one and two periods later.
  for (const period of PERIODS) {
    const { rates, momentum, volatility, adjusted } = stepsOf(closes.map((close) => (close === 'missing' ? NaN : close)), period);
    const { observations } = run(recordsFrom({ A: closes }), period);
    observations.forEach((o, i) => {
      const what = `${period}D at close ${i + 1}`;
      const [earlierMomentum, earlier] = [yearBefore(momentum, i), yearBefore(adjusted, i)];
      assert.deepEqual([o.earlierMomentum, o.earlierAdjusted], [earlierMomentum.length, earlier.length], what);
      const rank = (100 * (earlier.filter((rate) => rate < adjusted[i]).length + earlier.filter((rate) => rate === adjusted[i]).length / 2)) / earlier.length;
      for (const [metric, expected] of Object.entries({
        volatilityPp: volatility[i],
        multiplier: adjusted[i] / rates[i],
        adjustedRatePct: adjusted[i],
        adjustedPercentile: earlier.length < 202 || Number.isNaN(adjusted[i]) ? NaN : rank,
      })) {
        const actual = o[metric as MetricName];
        if (Number.isNaN(expected)) assert.deepEqual([actual, typeof o.unavailable[metric as MetricName]?.code], [null, 'string'], `${metric} ${what}`);
        else near(actual, expected, `${metric} ${what}`);
      }
      assert.ok(o.multiplier === null || (o.multiplier > 0.5 && o.multiplier < 1.5 && Math.sign(o.adjustedRatePct!) === Math.sign(o.demandRatePct!)));
    });
    // The last blank has to leave the history of the volatility, and then 252 rates have to be adjusted with a full one.
    assert.equal(observations.findIndex((o) => o.adjustedPercentile !== null && !o.provisional.length), 150 + 2 * period + 1 + 252 + 252);
  }
});

test('missing closes are left out of both histories, and nothing older fills them up', () => {
  // At 1D, a run of missing closes takes away two values more than it is long.
  const after = (missing: number) => run(recordsFrom({ A: wander(600).map((btc, i) => (i >= 590 - missing && i < 590 ? 'missing' : btc)) }), 1).current;
  for (const [missing, available] of [[48, 202], [49, 201]]) {
    const { earlierMomentum, earlierAdjusted, adjustedRatePct, adjustedPercentile, unavailable, provisional } = after(missing);
    assert.deepEqual([earlierMomentum, earlierAdjusted, typeof adjustedRatePct, adjustedPercentile !== null], [available, available, 'number', available === 202]);
    assert.deepEqual(provisional, available === 202 ? ['adjustedRatePct', 'adjustedPercentile'] : ['adjustedRatePct']);
    assert.equal(unavailable.adjustedPercentile?.detail, available === 202 ? undefined : 'Needs at least 202 of the 252 earlier adjusted readings, and only 201 are available.');
  }
  for (const [missing, available] of [[220, 30], [221, 29]]) {
    const { earlierMomentum, demandRatePct, momentumPp, unavailable, ...rest } = after(missing);
    assert.deepEqual([earlierMomentum, typeof demandRatePct, typeof momentumPp], [available, 'number', 'number']); // The plain figures stay.
    const reason = { code: 'insufficient_history', detail: 'Needs at least 30 of the 252 earlier momentum values, and only 29 are available.' };
    for (const metric of ['volatilityPp', 'multiplier', 'adjustedRatePct'] as const) {
      assert.deepEqual([typeof rest[metric], unavailable[metric]], available === 30 ? ['number', undefined] : ['object', reason], metric);
    }
  }
});

test('without any variation in past momentum the multiplier stays at 1 and the answer says so', () => {
  const doubling = Array.from({ length: 40 }, (_, i) => 2 ** i / 1e8);
  const tripled = [...doubling, (3 * 2 ** 39) / 1e8];
  const reason = { code: 'no_variation', detail: 'Past momentum had no variation, so the multiplier stays at 1.' };
  const { observations } = run(recordsFrom({ A: [...tripled, (4 * 2 ** 39) / 1e8] }), 1);
  assert.deepEqual(
    [31, 32, 39, 40].map((i) => observations[i]).map((o) => [o.demandRatePct, o.momentumPp, o.volatilityPp, o.multiplier, o.adjustedRatePct, o.fallback]),
    [[100, 0, null, null, null, null], [100, 0, 0, 1, 100, reason], [100, 0, 0, 1, 100, reason], [200, 100, 0, 1, 200, reason]],
  );
  // That jump is variation, so it counts from the next session on.
  assert.ok(observations[41].volatilityPp! > 0 && observations[41].multiplier! < 1);
  assert.equal(observations[41].fallback, null);
});

test('flat holdings stay a real zero, whatever came before', () => {
  for (const before of [120_000, 80_000]) {
    const { current } = run(recordsFrom({ A: [...wander(60), before, 100_000, 100_000] }), 1);
    assert.deepEqual([current.demandRatePct, current.multiplier, current.adjustedRatePct, current.fallback, current.interpretation], [0, 1, 0, null, 'Flat holdings']);
    assert.ok(current.momentumPp && current.volatilityPp);
  }
  const { current, observations } = run(recordsFrom({ A: [...fill(290, 100), 'missing', ...fill(12, 100)] }));
  assert.deepEqual([current.volatilityPp, current.multiplier, current.adjustedRatePct, current.adjustedPercentile, current.fallback?.code], [0, 1, 0, 50, 'no_variation']);
  // Without a rate there is no multiplier that could be explained.
  assert.deepEqual([observations[290].volatilityPp, observations[290].multiplier, observations[290].fallback], [0, null, null]);
});

test('no balance, however extreme, gives anything but a number or a reason', () => {
  const [first, ...rest] = sessionRows(recordsFrom({ A: wander(340) }));
  for (const [sats, codes] of [[0, ['zero_opening_balance']], [1, []], [9e15, []], [NaN, ['not_finite']], [Infinity, ['not_finite']]] as const) {
    for (const period of PERIODS) {
      const rows = [first, ...rest.map((row, i) => (i === 289 ? { ...row, sats } : row))];
      const { current, observations } = analyse(rows, new Map(), period);
      // JSON has no NaN and no Infinity.
      assert.deepEqual(JSON.parse(JSON.stringify([current, observations])), [current, observations]);
      const touched = [290, 290 + period, 290 + 2 * period].map((i) => observations[i]);
      for (const [k, o] of touched.entries()) {
        const code = k === 0 && sats === 0 ? undefined : codes[0]; // It can be a closing balance.
        assert.deepEqual([o.unavailable.multiplier?.code, o.unavailable.adjustedRatePct?.code, o.unavailable.adjustedPercentile?.code], Array(3).fill(code), `${sats} ${period}D ${k}`);
        assert.ok(code || (o.multiplier! >= 0.5 && o.multiplier! <= 1.5));
      }
    }
  }
});

test('the percentile counts lower rates in full and ties at half', () => {
  // Swinging between 100 and 110 BTC gives daily rates of +10% and −9.09% in turn.
  const swinging = Array.from({ length: 300 }, (_, i) => (i % 2 ? 110 : 100));
  assert.deepEqual(run(recordsFrom({ A: swinging }), 1).observations.slice(-2).map((o) => o.percentile), [25, 75]);
  assert.equal(run(recordsFrom({ A: fill(258, 100) })).current.percentile, 50);
});

test('a new high ranks 100 and a new low ranks 0', () => {
  for (const [btc, expected] of [[101, 100], [99, 0]]) {
    assert.equal(run(recordsFrom({ A: [...fill(257, 100), btc] })).current.percentile, expected);
  }
});

test('the percentile ranks each rate against only the 252 before it, or those of them that exist', () => {
  const closes: (number | 'missing')[] = wander(600);
  closes[100] = closes[400] = 'missing'; // Each blanks two rates: its own, and the one a period later.
  for (const period of PERIODS) {
    const { observations } = run(recordsFrom({ A: closes }), period);
    const rates = observations.map((o) => o.demandRatePct);
    observations.forEach(({ percentile, earlierRates, demandRatePct: rate, unavailable }, i) => {
      const window = rates.slice(Math.max(0, i - 252), i).filter((r) => r !== null);
      assert.equal(earlierRates, window.length);
      if (rate === null) return assert.deepEqual([percentile, unavailable.percentile], [null, unavailable.demandRatePct]);
      if (window.length < 202) return assert.equal(percentile, null);
      const rank = window.reduce((sum, r) => sum + (r < rate ? 1 : r === rate ? 0.5 : 0), 0);
      assert.equal(percentile, Math.round((rank / window.length) * 100), `${period}D at close ${i + 1}`);
    });
    // Once both of the first gap have left the 252.
    assert.equal(observations.findIndex((o) => o.earlierRates === 252), 353 + period);
  }
});

test('the demo file gives the results calculated separately outside this codebase', () => {
  const records = parseHoldings(readFileSync('fixtures/synthetic-holdings.csv', 'utf8'));
  for (const [period, rate, momentum, percentiles] of [
    [1, 0.09827453757549583, 0.017165788256889098, [88, 59, 64]],
    [5, 0.5612673699466673, -0.5242506474465717, [54, 73, 67]],
    [20, 3.791385277656549, 4.069470954951315, [6, 85, 83]],
  ] as const) {
    const { current, observations } = run(records, period);
    near(current.totalHoldingsBtc, 995198.79804763);
    near(current.demandRatePct, rate);
    near(current.momentumPp, momentum);
    assert.deepEqual([-252, -2, -1].map((i) => observations.at(i)!.percentile), percentiles);
    near(current.funds.reduce((sum, f) => sum + f.contributionPp!, 0), rate, 'contributions');
  }
});

test('later sessions never change earlier results', () => {
  const records = recordsFrom({ A: wander(400), B: wander(400, 5_000) });
  const all = run(records).observations;
  const upTo = (count: number) => run(records.filter((r) => r.date < SESSIONS[count])).observations;
  for (const count of [6, 11, 41, 243, 258, 300]) assert.deepEqual(upTo(count), all.slice(0, count));
});

test('interpretations cover both directions, reversals, flat holdings and unchanged rates', () => {
  for (const [rate, previous, expected] of [
    [2, 1, 'Faster proportional accumulation'],
    [1, 2, 'Slower proportional accumulation'],
    [-1, -2, 'Easing proportional withdrawals'],
    [-2, -1, 'Accelerating proportional withdrawals'],
    [1, -1, 'Reversal to accumulation'],
    [-1, 1, 'Reversal to withdrawals'],
    [0, 1, 'Flat holdings'],
    [0, 0, 'Flat holdings'],
    [0, null, 'Flat holdings'],
    [1, 1, 'Unchanged rate of accumulation'],
    [-1, -1, 'Unchanged rate of withdrawals'],
    [1, 0, 'Net accumulation after flat holdings'],
    [-1, 0, 'Net withdrawals after flat holdings'],
    [1, null, 'Net accumulation'],
    [-1, null, 'Net withdrawals'],
    [null, 1, 'Demand rate unavailable'],
  ] as const) {
    assert.equal(interpret(rate, previous), expected);
  }
});

test('equal proportions give zero momentum, and a change of sign is a reversal', () => {
  const after = (...closes: number[]) => run(recordsFrom({ A: closes.flatMap((btc) => fill(5, btc)).slice(4) })).current;
  const unchanged = after(1000, 900, 810);
  assert.deepEqual([unchanged.demandRatePct, unchanged.momentumPp], [-10, 0]);
  assert.equal(unchanged.interpretation, 'Unchanged rate of withdrawals');
  const reversal = after(1000, 900, 990);
  assert.deepEqual([reversal.demandRatePct, reversal.momentumPp], [10, 20]);
  assert.equal(reversal.interpretation, 'Reversal to accumulation');
});

test('a zero opening balance gives a change in BTC but no rate', () => {
  const { current } = run(recordsFrom({ A: [0, 0, 0, 0, 0, 50] }));
  assert.equal(current.estimatedNetFlowBtc, 50);
  assert.equal(current.demandRatePct, null);
  assert.equal(current.unavailable.demandRatePct?.code, 'zero_opening_balance');
  assert.equal(current.interpretation, 'Demand rate unavailable');
  assert.deepEqual(current.funds, [
    { fundId: 'A', openingBtc: null, closingBtc: 50, estimatedChangeBtc: null, contributionPp: null },
  ]);
});

test('unequal funds are weighted by their opening holdings', () => {
  const { current } = run(recordsFrom({ BIG: [900, 909], SMALL: [100, 80] }), 1);
  near(current.demandRatePct, -1.1); // The average of +1% and −20% would be −9.5%.
  near(current.funds[0].contributionPp, -2);
  near(current.funds[1].contributionPp, 0.9);
});

test('concentration compares the top two funds with every fund moving the same way as the total', () => {
  const latest = (funds: Parameters<typeof recordsFrom>[0]) => run(recordsFrom(funds), 1).current.concentration;
  // The net is −40, so UP must not count, and the top two make up 60 of the 80 that left.
  const falling = latest({ A: [100, 65], B: [100, 75], C: [100, 80], UP: [100, 140] });
  assert.deepEqual([falling?.fundCount, falling?.topFunds], [3, ['A', 'B']]);
  near(falling?.topSharePct, 75);
  const rising = latest({ A: [100, 95], B: [100, 101], C: [100, 106], D: [100, 103], SAME: [100, 100] });
  assert.deepEqual([rising?.fundCount, rising?.topFunds], [3, ['C', 'D']]);
  near(rising?.topSharePct, 90);
  assert.deepEqual(latest({ A: [100, 110], B: [100, 100] }), { fundCount: 1, topFunds: ['A'], topSharePct: 100 });
  // No direction to compare with, or no rate at all.
  assert.equal(latest({ A: [100, 110], B: [100, 90] }), null);
  assert.equal(latest({ A: [100], B: [100] }), null);
  assert.equal(latest({ A: [0, 10] }), null);
});

test('a missing report gives null with a reason, never zero', () => {
  // The same gap, once marked as missing and once with no record at all.
  for (const gap of ['missing', undefined] as const) {
    const { observations } = run(recordsFrom({ A: fill(16, 100), B: [...fill(8, 50), gap, ...fill(7, 50)] }));
    const o = observations[8];
    assert.deepEqual(o.coverage, { status: 'incomplete', reported: 1, missing: ['B'], added: [], closed: [] });
    for (const metric of ['totalHoldingsBtc', 'estimatedDailyChangeBtc', 'estimatedNetFlowBtc', 'demandRatePct'] as const) {
      assert.equal(o[metric], null);
      assert.deepEqual(o.unavailable[metric], {
        code: 'missing_report',
        detail: `B did not report a closing balance on ${SESSIONS[8]}.`,
      });
    }
    // Only windows that start or end on the gap are affected.
    const unavailable = observations.flatMap((x, i) => (i >= 5 && x.demandRatePct === null ? [i] : []));
    assert.deepEqual(unavailable, [8, 13]);
    assert.equal(observations[13].unavailable.momentumPp?.code, 'missing_report');
  }
});

test('the gauge falls back to the latest complete session', () => {
  const { current, observations } = run(recordsFrom({ A: fill(8, 100), B: [...fill(6, 50), 'missing'] }));
  assert.equal(current.date, SESSIONS[5]);
  assert.equal(observations.length, 8);
  assert.deepEqual(observations.slice(6).map((o) => [o.totalHoldingsBtc, o.coverage.missing]), [[null, ['B']], [null, ['B']]]);

  const none = analyse(sessionRows(recordsFrom({ A: ['missing', 'missing'] })), new Map());
  assert.deepEqual([none.current, none.observations.length], [null, 2]);
});

test('a session nobody reported keeps its place in every window', () => {
  const { observations } = run(recordsFrom({ A: [100, 101, 102, undefined, 104, 105, 106] }));
  assert.equal(observations[3].date, SESSIONS[3]);
  assert.equal(observations[3].unavailable.totalHoldingsBtc?.detail, `No fund reported a closing balance on ${SESSIONS[3]}.`);
  near(observations[5].demandRatePct, 5);
  near(observations[6].demandRatePct, (100 * 5) / 101);
});

test('windows skip weekends and holidays', () => {
  const dates = ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-27', '2026-11-30', '2026-12-01']; // Thanksgiving week
  const records = dates.map((date, i): FundRecord => ({
    date, fundId: 'A', status: 'reported', closingSats: (100 + i) * 1e8, source: 'Synthetic test data',
  }));
  const { current, observations } = run(records);
  assert.deepEqual(observations.map((o) => o.date), dates);
  near(current.demandRatePct, 5);
});

test('a launch is flagged and blanks windows that compare different funds', () => {
  const { observations } = run(recordsFrom({ A: fill(20, 100), NEW: [...Array(10).fill(undefined), ...fill(10, 5)] }));
  assert.deepEqual(observations.map((o) => o.coverage.added.join()).filter(Boolean), ['NEW']);
  assert.deepEqual([observations[9].totalHoldingsBtc, observations[10].totalHoldingsBtc], [100, 105]);
  assert.deepEqual(observations.flatMap((o, i) => (i >= 5 && o.demandRatePct === null ? [i] : [])), [10, 11, 12, 13, 14]);
  assert.deepEqual(observations[10].unavailable.demandRatePct, {
    code: 'coverage_changed',
    detail: `The funds covered changed between ${SESSIONS[5]} and ${SESSIONS[10]}: added NEW.`,
  });
  assert.equal(observations[15].demandRatePct, 0);
});

test('a closed fund is flagged, then no longer expected', () => {
  const { observations } = run(recordsFrom({ A: fill(20, 100), OLD: [...fill(10, 5), 'closed'] }));
  assert.deepEqual(observations.map((o) => o.coverage.closed.join()).filter(Boolean), ['OLD']);
  assert.ok(observations.every((o) => o.coverage.status === 'complete'));
  assert.equal(observations[14].unavailable.demandRatePct?.code, 'coverage_changed');
  assert.equal(observations[15].demandRatePct, 0);
});

test('swapping one fund for another is a coverage change, even with the same number of funds', () => {
  const { current } = run(recordsFrom({ A: fill(6, 100), OLD: [...fill(5, 5), 'closed'], NEW: [...Array(5).fill(undefined), 5] }));
  assert.equal(current.demandRatePct, null);
  assert.match(current.unavailable.demandRatePct!.detail, /added NEW; closed OLD\.$/);
});

test('the percentile needs 80% of the 252 earlier rates', () => {
  for (const [gaps, available] of [[25, 202], [26, 200]]) {
    const closes: (number | 'missing')[] = wander(400);
    for (let i = 0; i < gaps; i++) closes[150 + 9 * i] = 'missing'; // Each blanks two rates.
    const { percentile, earlierRates, unavailable } = run(recordsFrom({ A: closes })).current;
    assert.deepEqual([earlierRates, percentile === null], [available, available < 202]);
    assert.deepEqual(unavailable.percentile, available < 202 ? { code: 'insufficient_history', detail: 'Needs at least 202 of the 252 earlier rates, and only 200 are available.' } : undefined);
  }
});

test('the percentile only counts rates of the same funds', () => {
  const { observations } = run(recordsFrom({ A: wander(500), NEW: [...Array(250).fill(undefined), ...wander(250, 5_000)] }));
  assert.deepEqual([249, 250, 255, 256, 456, 457].map((i) => [observations[i].earlierRates, typeof observations[i].percentile]), [
    [244, 'number'], [0, 'object'], [0, 'object'], [1, 'object'], [201, 'object'], [202, 'number'],
  ]);
  assert.equal(observations[256].unavailable.percentile!.detail, 'Needs at least 202 of the 252 earlier rates, and only 1 is available.');
  const rates = observations.map((o) => o.demandRatePct!);
  assert.equal(observations[457].percentile, Math.round((100 * rates.slice(255, 457).filter((rate) => rate < rates[457]).length) / 202));

  // Volatility and the adjusted percentile start again as well.
  assert.deepEqual([249, 250, 260, 261, 289, 290, 291, 491, 492].map((i) => observations[i]).map((o) => [o.earlierMomentum, o.volatilityPp !== null, o.earlierAdjusted, o.adjustedPercentile !== null]), [
    [239, true, 209, true], [0, false, 0, false], [0, false, 0, false], [1, false, 0, false], [29, false, 0, false], [30, true, 0, false], [31, true, 1, false], [231, true, 201, false], [232, true, 202, true],
  ]);
  const adjusted = observations.map((o) => o.adjustedRatePct!);
  near(observations[492].adjustedPercentile, (100 * adjusted.slice(290, 492).filter((rate) => rate < adjusted[492]).length) / 202);
});

test('dollar flows are summed over the period, or null when a session has none', () => {
  const usd = SESSIONS.slice(0, 7).map((date, i): [string, number] => [date, 10 ** i]);
  const records = recordsFrom({ A: fill(7, 100) });
  const { observations } = run(records, 5, usd);
  assert.deepEqual(observations.map((o) => o.dailyFlowUsd), usd.map(([, amount]) => amount));
  assert.deepEqual(observations.map((o) => o.periodFlowUsd), [null, null, null, null, 11_111, 111_110, 1_111_100]);

  const gap = run(records, 5, usd.filter((_, i) => i !== 5)).current;
  assert.equal(gap.periodFlowUsd, null);
  assert.deepEqual(gap.unavailable.periodFlowUsd, {
    code: 'missing_usd_flow',
    detail: `No dollar flow is loaded for ${SESSIONS[5]}.`,
  });
});
