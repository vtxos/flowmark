import { LOOKBACK, multiplierOf } from './demand.ts';
import { compose, NAMES, windowOf, type Adjustments, type DemandIndex, type InputName, type Periods, type Week } from './demand-index.ts';
import { METHOD as FUTURES } from './futures.ts';
import { adjustmentOf, LOOKBACK_DAYS } from './series.ts';
import { METHOD as ONCHAIN } from './transactions.ts';

/** This Friday was a market holiday, so the ETF readings end a day earlier. */
const WEEK_ENDING = '2026-12-25';
const PREVIOUS = '2026-12-18';

/** An invented reading: its value, and what the adjustment makes of it like the real calculation. */
type Example<Name extends InputName> = { value: number; adjustment: Adjustments[Name] };

/** What momentum makes of a rate if it usually changes by one percentage point. */
function etf(value: number, before: number): Example<'etf'> {
  const [momentumPp, volatilityPp] = [value - before, 1];
  const multiplier = multiplierOf(value, momentumPp, volatilityPp);
  return { value, adjustment: { previousDemandRatePct: before, momentumPp, volatilityPp, multiplier, adjustedRatePct: value * multiplier, earlierMomentum: LOOKBACK, fallback: null, unavailable: {} } };
}

/** What open interest and funding make of two taker volumes, in any unit. Funding is usually 0.006%, give or take 0.002. */
function futures(buys: number, sells: number, openInterestChangePct: number, usual: number, averageFundingPct: number): Example<'futures'> {
  const [value, medianFundingPct, fundingVolatilityPp] = [Math.log(buys) - Math.log(sells), 0.006, 0.002];
  const openInterestAdjustment = adjustmentOf(FUTURES.openInterestWeight, openInterestChangePct, usual);
  const fundingAdjustment = adjustmentOf(FUTURES.fundingWeight, Math.sign(value) * (averageFundingPct - medianFundingPct), fundingVolatilityPp);
  const multiplier = 1 + (openInterestAdjustment + fundingAdjustment);
  return {
    value,
    adjustment: {
      openInterestChangePct, openInterestVolatilityPp: usual, openInterestAdjustment, averageFundingPct, medianFundingPct, fundingVolatilityPp, fundingAdjustment,
      multiplier, adjustedPressure: value * multiplier, earlierOpenInterest: LOOKBACK_DAYS, earlierFunding: LOOKBACK_DAYS, fallbacks: {}, unavailable: {},
    },
  };
}

/** What pending fees and momentum make of the fees per block. Their usual steps are a factor of 3 for pending fees and of 5/3 for momentum. */
function onchain(value: number, before: number, pendingFeesBtc: number, medianPendingBlocks: number): Example<'onchain'> {
  const [pendingBlocks, pendingVolatility] = [pendingFeesBtc / value, Math.log(3)];
  const [feeMomentum, momentumVolatility] = [Math.log(value) - Math.log(before), Math.log(5 / 3)];
  const pendingAdjustment = adjustmentOf(ONCHAIN.pendingWeight, Math.log(pendingBlocks) - Math.log(medianPendingBlocks), pendingVolatility);
  const momentumAdjustment = adjustmentOf(ONCHAIN.momentumWeight, feeMomentum, momentumVolatility);
  const multiplier = 1 + (pendingAdjustment + momentumAdjustment);
  return {
    value,
    adjustment: {
      pendingFeesBtc, pendingBlocks, medianPendingBlocks, pendingVolatility, pendingAdjustment, feeMomentum, momentumVolatility, momentumAdjustment, multiplier,
      adjustedFeesPerBlock: value * multiplier, earlierPending: LOOKBACK_DAYS, earlierPendingAboveZero: LOOKBACK_DAYS, earlierMomentum: LOOKBACK_DAYS, fallbacks: {}, unavailable: {},
    },
  };
}

/**
 * For each input and period: this week's score, last week's, and this week's reading. Over 20 sessions the ETFs score high
 * although they lost BTC, because even larger losses came before.
 */
const EXAMPLE: { [Name in InputName]: Record<number, [score: number, previousScore: number, reading: Example<Name>]> } = {
  etf: { 1: [39, 60, etf(-2, -3.5)], 5: [72, 54, etf(2, 0.5)], 20: [81.5, 84.2, etf(-2, -0.5)] },
  futures: {
    1: [33.6, 47.4, futures(7.42, 7.61, -1.1, 1.8, 0.007)],
    5: [61, 55, futures(41.32, 40.75, 4, 4, 0.008)],
    20: [52.3, 49.5, futures(168.9, 167.8, 2.4, 7.5, 0.005)],
  },
  onchain: { 1: [88.1, 71.6, onchain(0.052, 0.045, 0.17, 1.4)], 7: [77, 65, onchain(0.04, 0.024, 0.12, 1)], 30: [58.4, 61.9, onchain(0.031, 0.033, 0.06, 1.8)] },
};

/** The example at the chosen periods. Only its numbers are invented: the index is worked out like the real one. */
export function demoIndex(periods: Periods): DemandIndex {
  const week = (friday: string) =>
    Object.fromEntries(
      NAMES.map((name) => {
        const { full, ...window } = windowOf(name, periods[name], friday);
        const [score, previousScore, reading] = EXAMPLE[name][periods[name]];
        return [name, { ...window, history: { available: full, full }, isProvisional: false, sources: ['Invented example'], ...reading, score: friday === WEEK_ENDING ? score : previousScore }];
      }),
    ) as Week;
  return { dataMode: 'demo', ...compose(periods, WEEK_ENDING, week(WEEK_ENDING), week(PREVIOUS)), newestWeek: null };
}
