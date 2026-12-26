import { LOOKBACK, multiplierOf } from './demand.ts';
import { compose, NAMES, windowOf, type Adjustment, type DemandIndex, type InputName, type Periods, type Week } from './demand-index.ts';

/** This Friday was a market holiday, so the ETF readings end a day earlier. */
const WEEK_ENDING = '2026-12-25';
const PREVIOUS = '2026-12-18';

/**
 * The invented example, for each input and period: this week's score, last week's, this week's reading, and for ETFs
 * the one a period earlier. Over 20 sessions the ETFs score high although they lost BTC, because even larger losses
 * came before.
 */
const EXAMPLE: Record<InputName, Record<number, [score: number, previousScore: number, value: number, before?: number]>> = {
  etf: { 1: [39, 60, -2, -3.5], 5: [72, 54, 2, 0.5], 20: [81.5, 84.2, -2, -0.5] },
  futures: { 1: [33.6, 47.4, -1.27], 5: [61, 55, 0.69], 20: [52.3, 49.5, 0.31] },
  onchain: { 1: [88.1, 71.6, 88.1], 7: [77, 65, 77], 30: [58.4, 61.9, 58.4] },
};

/** What momentum makes of a rate if it usually changes by one percentage point. */
function adjust(rate: number, before: number): Adjustment {
  const [momentumPp, volatilityPp] = [rate - before, 1];
  const multiplier = multiplierOf(rate, momentumPp, volatilityPp);
  return { previousDemandRatePct: before, momentumPp, volatilityPp, multiplier, adjustedRatePct: rate * multiplier, earlierMomentum: LOOKBACK, fallback: null, unavailable: {} };
}

/** The example at the chosen periods. Only its numbers are invented: the index is worked out like the real one. */
export function demoIndex(periods: Periods): DemandIndex {
  const week = (friday: string) =>
    Object.fromEntries(
      NAMES.map((name) => {
        const { full, ...window } = windowOf(name, periods[name], friday);
        const [score, previousScore, value, before] = EXAMPLE[name][periods[name]];
        const adjustment = before === undefined ? null : adjust(value, before);
        return [name, { ...window, history: { available: full, full }, isProvisional: false, sources: ['Invented example'], value, adjustment, score: friday === WEEK_ENDING ? score : previousScore }];
      }),
    ) as Week;
  return { dataMode: 'demo', ...compose(periods, WEEK_ENDING, week(WEEK_ENDING), week(PREVIOUS)), newestWeek: null };
}
