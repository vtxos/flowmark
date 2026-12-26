import type { Period } from './demand.ts';
import {
  adjustmentOf, column, columns, describeAdjustments, everyDay, fill, finite, isFlat, isMissing, leastOf, LOOKBACK_DAYS, noVariation, ranksOf, tooFew,
  tooShort, totalOf, trailingDeviation, trailingMedian, unknown, whyNoTotal, type Range, type Reason,
} from './series.ts';

/**
 * How open interest and funding adjust the taker imbalance. The weights and the least numbers of earlier values are
 * modelling assumptions, so every answer includes them. Raise the version with each change. Version 1 showed the plain
 * imbalance in percent.
 */
export const METHOD = {
  version: 2,
  /** How far each of the two can move the multiplier away from 1. */
  openInterestWeight: 0.3,
  fundingWeight: 0.2,
  lookback: LOOKBACK_DAYS,
  leastForCalibration: 30,
  leastForPercentile: leastOf(LOOKBACK_DAYS),
};
/** The days it takes to show `shown` of them: two more years to compare with, and the period before those for the first change in open interest. */
export const daysFor = (shown: number, period: Period): number => shown + 2 * METHOD.lookback + period;

/** One completed UTC day as the provider reported it, unrounded. Null means missing, never zero. */
export interface FuturesDay {
  date: string;
  openInterestUsd: number | null;
  closeUsd: number | null;
  /** In percent, on the provider's own scale. */
  fundingRatePct: number | null;
  takerBuyUsd: number | null;
  takerSellUsd: number | null;
}
type InputName = Exclude<keyof FuturesDay, 'date'>;

const INPUTS: Record<InputName, string> = {
  openInterestUsd: 'open interest',
  closeUsd: 'BTC price',
  fundingRatePct: 'funding rate',
  takerBuyUsd: 'taker volume',
  takerSellUsd: 'taker volume',
};
const INPUT_NAMES = Object.keys(INPUTS) as InputName[];

/** Worked out over the gauge period that ends on a day. Changes compare with the period just before it. */
const HISTORY = [
  'periodBuyUsd',
  'periodSellUsd',
  'imbalancePct',
  'imbalanceChangePp',
  /** The natural logarithm of buys divided by sells. */
  'logImbalance',
  'openInterestBtc',
  'openInterestChangePct',
  'averageFundingPct',
  /** The median over the 365 days before. */
  'medianFundingPct',
  'multiplier',
  /** The log imbalance times the multiplier. The gauge shows it, and the Bitcoin Demand Index ranks it. */
  'adjustedPressure',
  'adjustedChange',
] as const;
/** The steps in between. Only the newest reading lists them, because a year of them would make the answer a third longer. */
const STEPS = [
  /** How widely the change in open interest and the average funding varied over the 365 days before. */
  'openInterestVolatilityPp',
  'fundingVolatilityPp',
  /** What each of the two adds to a multiplier of 1. */
  'openInterestAdjustment',
  'fundingAdjustment',
] as const;
type SeriesName = (typeof HISTORY | typeof STEPS)[number];
export type MetricName = SeriesName | 'adjustedPercentile';
const SHOWN = [...INPUT_NAMES, ...HISTORY, 'adjustedPercentile'] as const;

/** One day of the charts and the table. */
export type Observation = FuturesDay &
  Record<Exclude<MetricName, (typeof STEPS)[number]>, number | null> & {
    /** Which of these two lack a part of their history, or build on values that do. */
    provisional: ('adjustedPressure' | 'adjustedPercentile')[];
    /** Why each null value is missing. */
    unavailable: Partial<Record<InputName | MetricName, Reason>>;
  };
/** A day with every step of its reading. */
export type DetailedObservation = Observation &
  Record<(typeof STEPS)[number], number | null> & {
    /** How many earlier values the volatilities and the percentile come from, 365 at most. */
    earlierOpenInterest: number;
    earlierFunding: number;
    earlierAdjusted: number;
    /** Why an adjustment is zero whatever its input is. Usually empty. */
    fallbacks: Partial<Record<'openInterestAdjustment' | 'fundingAdjustment', Reason>>;
  };

export interface Reading {
  /** The day the value ends on: the newest one its own feed has. */
  date: string | null;
  value: number | null;
  /** The same metric one period earlier. */
  previousDate: string | null;
  previous: number | null;
  /** Why the value is null. */
  unavailable: Reason | null;
}

/** The feed that dates each current reading. */
const DATED_BY = {
  imbalancePct: 'takerBuyUsd',
  imbalanceChangePp: 'takerBuyUsd',
  periodBuyUsd: 'takerBuyUsd',
  periodSellUsd: 'takerBuyUsd',
  openInterestUsd: 'openInterestUsd',
  openInterestBtc: 'openInterestUsd',
  openInterestChangePct: 'openInterestUsd',
  averageFundingPct: 'fundingRatePct',
} as const satisfies Partial<Record<InputName | SeriesName, InputName>>;

export type Current = Record<keyof typeof DATED_BY, Reading> & {
  /** The newest day that every feed has, or the newest one if there is none. The adjusted pressure needs all of them. */
  adjusted: DetailedObservation;
  interpretation: string;
  fundingInterpretation: string;
};

/** What is stored of one provider feed. */
export interface FeedCoverage {
  feed: string;
  provider: string | null;
  marketScope: string | null;
  firstDate: string | null;
  lastDate: string | null;
  days: number;
  retrievedAt: string | null;
}

/** Response body of GET /api/v1/futures-demand. */
export interface FuturesDemand {
  period: Period;
  range: Range;
  /** Real figures as soon as there are any. Never both. Null without data. */
  dataset: 'real' | 'synthetic' | null;
  method: typeof METHOD;
  /** The newest UTC day that should have arrived by now. */
  expectedDate: string;
  /** The newest UTC day that every feed has. */
  lastCompleteDate: string | null;
  feeds: FeedCoverage[];
  current: Current | null;
  /** One per UTC day, oldest first. */
  observations: Observation[];
}

/**
 * Which side initiated more volume, and what open interest and funding make of it. It leaves out motives, because closing a
 * position, hedging and arbitrage move these numbers too.
 */
export function interpret(day: Pick<DetailedObservation, SeriesName>): string {
  const { periodBuyUsd: buys, periodSellUsd: sells, imbalancePct, multiplier } = day;
  if (imbalancePct === null) return 'No reading available.';
  if (!buys || !sells) return `Only ${buys ? 'buyers' : 'sellers'} initiated trades.`;
  if (!imbalancePct) return 'Buyers and sellers initiated the same volume.';
  const side = `${imbalancePct > 0 ? 'Buyers' : 'Sellers'} initiated more volume.`;
  if (multiplier === null) return side;
  const describe = (n: number, up: string, down: string, flat: string) => (isFlat(Math.abs(n)) ? flat : n > 0 ? up : down);
  return `${side} ${describeAdjustments(
    [`Outstanding exposure ${describe(day.openInterestChangePct!, 'grew', 'shrank', 'was unchanged')}`, day.openInterestAdjustment!],
    [`funding was ${describe(day.averageFundingPct! - day.medianFundingPct!, 'above', 'below', 'at')} its usual level`, day.fundingAdjustment!],
  )}`;
}

/** Which side paid to keep its position. */
export function interpretFunding(averagePct: number | null, period: Period): string {
  if (averagePct === null) return 'Funding is unavailable.';
  if (averagePct === 0) return period === 1 ? 'Neither side paid the other.' : 'Funding averaged out to zero.';
  return `${averagePct > 0 ? 'Longs paid shorts' : 'Shorts paid longs'}${period === 1 ? '' : ' on average'}.`;
}

/** What each metric is worked out from on the same day. The first of these that is missing explains why the metric is missing too. */
const SOURCES: Partial<Record<InputName | MetricName, (InputName | SeriesName)[]>> = {
  imbalancePct: ['periodBuyUsd', 'periodSellUsd'],
  logImbalance: ['imbalancePct'],
  openInterestBtc: ['openInterestUsd', 'closeUsd'],
  openInterestAdjustment: ['openInterestChangePct', 'openInterestVolatilityPp'],
  fundingAdjustment: ['logImbalance', 'averageFundingPct', 'medianFundingPct', 'fundingVolatilityPp'],
  multiplier: ['openInterestAdjustment', 'fundingAdjustment'],
  adjustedPressure: ['logImbalance', 'multiplier'],
  adjustedPercentile: ['adjustedPressure'],
};

/**
 * Every metric for every UTC day from the first stored one to the last. The futures page shows them, and the Bitcoin Demand
 * Index ranks the same adjusted pressure. A day's values depend only on that day and earlier ones.
 */
export function pressureReadings(stored: readonly FuturesDay[], period: Period) {
  const days = everyDay(stored, { openInterestUsd: null, closeUsd: null, fundingRatePct: null, takerBuyUsd: null, takerSellUsd: null });
  // One number per day, with NaN for what is missing. Only funding can be below zero.
  const inputs = Object.fromEntries(INPUT_NAMES.map((name) => [name, column(days, name, name === 'fundingRatePct' ? -Infinity : 0)])) as Record<InputName, Float64Array>;
  const series = { ...inputs, ...columns([...HISTORY, ...STEPS], days.length) };
  const {
    openInterestUsd, closeUsd, periodBuyUsd, periodSellUsd, imbalancePct, imbalanceChangePp, logImbalance, openInterestBtc, openInterestChangePct,
    averageFundingPct, openInterestVolatilityPp, fundingVolatilityPp, medianFundingPct, openInterestAdjustment, fundingAdjustment, multiplier,
    adjustedPressure, adjustedChange,
  } = series;
  const least = METHOD.leastForCalibration;
  const usualChange = trailingDeviation(openInterestChangePct, days[0]?.date, least);
  const usualFunding = trailingDeviation(averageFundingPct, days[0]?.date, least);
  const middleFunding = trailingMedian(averageFundingPct, least);
  const [earlierOpenInterest, earlierFunding, isCalibrated]: [number[], number[], boolean[]] = [[], [], []];

  for (let i = 0; i < days.length; i++) {
    // Volumes are added up before they are compared, so that a quiet day counts for less.
    periodBuyUsd[i] = totalOf(inputs.takerBuyUsd, i, period);
    periodSellUsd[i] = totalOf(inputs.takerSellUsd, i, period);
    imbalancePct[i] = finite((100 * (periodBuyUsd[i] - periodSellUsd[i])) / (periodBuyUsd[i] + periodSellUsd[i]));
    imbalanceChangePp[i] = imbalancePct[i] - imbalancePct[i - period];
    // Without volume on one side the logarithm is infinite, and so there is none.
    logImbalance[i] = finite(Math.log(periodBuyUsd[i]) - Math.log(periodSellUsd[i]));
    // In BTC, so that a higher price alone is no growth.
    openInterestBtc[i] = finite(openInterestUsd[i] / closeUsd[i]);
    openInterestChangePct[i] = finite((100 * (openInterestBtc[i] - openInterestBtc[i - period])) / openInterestBtc[i - period]);
    averageFundingPct[i] = totalOf(inputs.fundingRatePct, i, period) / period;

    openInterestVolatilityPp[i] = usualChange.value();
    fundingVolatilityPp[i] = usualFunding.value();
    medianFundingPct[i] = middleFunding.value();
    // More open contracts strengthen either side. Funding above its median strengthens buying and weakens selling.
    openInterestAdjustment[i] = adjustmentOf(METHOD.openInterestWeight, openInterestChangePct[i], openInterestVolatilityPp[i]);
    fundingAdjustment[i] = adjustmentOf(METHOD.fundingWeight, Math.sign(logImbalance[i]) * (averageFundingPct[i] - medianFundingPct[i]), fundingVolatilityPp[i]);
    // The two are added first, so that rounding can't get it past 0.5 or 1.5.
    multiplier[i] = 1 + (openInterestAdjustment[i] + fundingAdjustment[i]);
    adjustedPressure[i] = logImbalance[i] * multiplier[i];
    adjustedChange[i] = adjustedPressure[i] - adjustedPressure[i - period];

    earlierOpenInterest.push(usualChange.count());
    earlierFunding.push(usualFunding.count());
    isCalibrated.push(usualChange.count() === LOOKBACK_DAYS && usualFunding.count() === LOOKBACK_DAYS);
    // Only now, as a day isn't compared with itself.
    usualChange.add(i);
    usualFunding.add(i);
    middleFunding.add(i);
  }

  const ranks = ranksOf(adjustedPressure, isCalibrated, METHOD.leastForPercentile);
  const noTotal = (input: InputName, i: number) => whyNoTotal(days, inputs[input], INPUTS[input], i, period);
  /** Why there is no change since the period before. The first days don't have the `needed` ones yet. */
  const noChange = (other: SeriesName, needed: number, i: number) => (i < needed - 1 ? tooShort(needed, i) : why(other, isMissing(series[other][i]) ? i : i - period));
  const why = (name: InputName | MetricName, i: number): Reason => {
    const { date } = days[i];
    const source = SOURCES[name]?.find((other) => isMissing(series[other][i]));
    if (source) return why(source, i);
    switch (name) {
      case 'periodBuyUsd': return noTotal('takerBuyUsd', i);
      case 'periodSellUsd': return noTotal('takerSellUsd', i);
      case 'averageFundingPct': return noTotal('fundingRatePct', i);
      case 'imbalancePct': return unknown('no_volume', `There was no taker volume up to ${date}.`);
      case 'imbalanceChangePp': return noChange('imbalancePct', 2 * period, i);
      case 'logImbalance': return unknown('one_sided', `Takers only ${periodBuyUsd[i] ? 'bought' : 'sold'} in the period to ${date}, and a ratio needs both sides.`);
      case 'openInterestBtc': return unknown('invalid_price', `The BTC price for ${date} is not above zero.`);
      case 'openInterestChangePct':
        return openInterestBtc[i] >= 0 && openInterestBtc[i - period] === 0
          ? unknown('zero_open_interest', `Open interest was zero on ${days[i - period].date}.`)
          : noChange('openInterestBtc', period + 1, i);
      case 'openInterestVolatilityPp': return tooFew(least, earlierOpenInterest[i], 'changes in open interest');
      case 'fundingVolatilityPp':
      case 'medianFundingPct': return tooFew(least, earlierFunding[i], 'funding averages');
      case 'adjustedChange': return noChange('adjustedPressure', 0, i);
      case 'adjustedPercentile': return tooFew(METHOD.leastForPercentile, ranks.count(i), 'adjusted readings');
      default: return unknown('missing_input', `No ${INPUTS[name as InputName]} for ${date}.`);
    }
  };
  const tell = <Name extends InputName | MetricName>(i: number, names: readonly Name[]) => {
    const rank = ranks.rank(i);
    const provisional: Observation['provisional'] = [];
    if (ranks.isReadingProvisional(i)) provisional.push('adjustedPressure');
    if (ranks.isRankProvisional(i)) provisional.push('adjustedPercentile');
    return fill({ date: days[i].date, provisional }, names, (name) => {
      const value = name === 'adjustedPercentile' ? rank : series[name as InputName | SeriesName][i];
      return isMissing(value) ? why(name, i) : value;
    });
  };
  const observe = (i: number): Observation => tell(i, SHOWN);
  const detail = (i: number): DetailedObservation => {
    const fallbacks: DetailedObservation['fallbacks'] = {};
    if (openInterestAdjustment[i] === 0 && isFlat(openInterestVolatilityPp[i])) fallbacks.openInterestAdjustment = noVariation('The change in open interest');
    if (fundingAdjustment[i] === 0 && isFlat(fundingVolatilityPp[i])) fallbacks.fundingAdjustment = noVariation('Average funding');
    return { ...tell(i, [...SHOWN, ...STEPS]), earlierOpenInterest: earlierOpenInterest[i], earlierFunding: earlierFunding[i], earlierAdjusted: ranks.count(i), fallbacks };
  };
  /** The newest day that every feed has, or -1. */
  const complete = days.findLastIndex((_, i) => INPUT_NAMES.every((name) => !isMissing(inputs[name][i])));
  return { days, series, complete, observe, detail, why, earlierAdjusted: ranks.count };
}

/** What the futures page shows: the newest readings, and the newest `shown` days. */
export function analyseFutures(
  stored: readonly FuturesDay[],
  period: Period,
  shown = Infinity,
): Pick<FuturesDemand, 'lastCompleteDate' | 'current' | 'observations'> {
  const { days, series, complete, observe, detail, why } = pressureReadings(stored, period);
  if (!days.length) return { lastCompleteDate: null, current: null, observations: [] };

  const read = (name: keyof typeof DATED_BY): Reading => {
    const feed = DATED_BY[name];
    const t = series[feed].findLastIndex((value) => !isMissing(value));
    const [value, previous] = [t, t - period].map((i) => (isMissing(series[name][i]) ? null : series[name][i]));
    return {
      date: days[t]?.date ?? null,
      value,
      previousDate: days[t - period]?.date ?? null,
      previous,
      unavailable: value !== null ? null : t < 0 ? unknown('missing_input', `No ${INPUTS[feed]} is loaded.`) : why(name, t),
    };
  };
  const readings = Object.fromEntries(
    (Object.keys(DATED_BY) as (keyof typeof DATED_BY)[]).map((name) => [name, read(name)]),
  ) as Record<keyof typeof DATED_BY, Reading>;
  const adjusted = detail(complete < 0 ? days.length - 1 : complete);
  return {
    lastCompleteDate: days[complete]?.date ?? null,
    current: { ...readings, adjusted, interpretation: interpret(adjusted), fundingInterpretation: interpretFunding(readings.averageFundingPct.value, period) },
    observations: days.map((_, i) => i).slice(-shown).map(observe),
  };
}

/** A day is due two hours after it ends, one hour after the daily import. */
export const expectedDate = (now: number): string => new Date(now - 26 * 3_600_000).toISOString().slice(0, 10);
