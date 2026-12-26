import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseHoldings } from '../scripts/seed-holdings.ts';
import { analyse, interpret, PERIODS, type FundRecord, type MetricName, type Period } from '../src/demand.ts';
import { recordsFrom, SESSIONS, sessionRows, wander } from './fixtures.ts';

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
  };
  test(`${period}D: rate from ${needed.demandRatePct} closes, momentum from ${needed.momentumPp}, percentile from ${needed.percentile}`, () => {
    const { observations } = run(recordsFrom({ A: wander(300) }), period);
    for (const [metric, closes] of Object.entries(needed) as [MetricName, number][]) {
      observations.forEach((o, i) => {
        const isEnough = i + 1 >= closes;
        assert.equal(o[metric] !== null, isEnough, `${metric} with ${i + 1} closes`);
        assert.equal(o.unavailable[metric]?.code, isEnough ? undefined : 'insufficient_history');
      });
    }
  });
}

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
  for (const count of [6, 11, 258, 300]) assert.deepEqual(upTo(count), all.slice(0, count));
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
