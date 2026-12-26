import { compose, NAMES, windowOf, type DemandIndex, type InputName, type Periods, type Week } from './demand-index.ts';

/** This Friday was a market holiday, so the ETF readings end a day earlier. */
const WEEK_ENDING = '2026-12-25';
const PREVIOUS = '2026-12-18';

/**
 * The invented example, for each input and period: this week's score, last week's, and this week's reading. Over 20
 * sessions the ETFs score high although they lost BTC, because even larger losses came before.
 */
const EXAMPLE: Record<InputName, Record<number, [score: number, previousScore: number, value: number]>> = {
  etf: { 1: [39, 60, -0.03], 5: [72, 54, 0.42], 20: [81.5, 84.2, -0.68] },
  futures: { 1: [33.6, 47.4, -1.27], 5: [61, 55, 0.69], 20: [52.3, 49.5, 0.31] },
  onchain: { 1: [88.1, 71.6, 88.1], 7: [77, 65, 77], 30: [58.4, 61.9, 58.4] },
};

/** The example at the chosen periods. Only its numbers are invented: the index is worked out like the real one. */
export function demoIndex(periods: Periods): DemandIndex {
  const week = (friday: string) =>
    Object.fromEntries(
      NAMES.map((name) => {
        const { needed, ...window } = windowOf(name, periods[name], friday);
        const [score, previousScore, value] = EXAMPLE[name][periods[name]];
        return [name, { ...window, history: { available: needed, needed }, sources: ['Invented example'], value, score: friday === WEEK_ENDING ? score : previousScore }];
      }),
    ) as Week;
  return { dataMode: 'demo', ...compose(periods, WEEK_ENDING, week(WEEK_ENDING), week(PREVIOUS)), newestWeek: null };
}
