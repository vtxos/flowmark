import {
  adjustmentOf, column, columns, describeAdjustments, everyDay, fill, finite, isFlat, isMissing, leastOf, LOOKBACK_DAYS, noVariation, ranksOf, tooFew,
  tooShort, totalOf, trailingDeviation, trailingMedian, unknown, whyNoTotal, type Range, type Reason,
} from './series.ts';

/**
 * How pending fees and momentum adjust the fees per block. The weights and the least number of earlier values are modelling
 * assumptions, so every answer includes them. Raise the version with each change. Version 1 was the weighted average of the
 * ranks of four measures.
 */
export const METHOD = {
  version: 2,
  /** How far each of the two can move the multiplier away from 1. */
  pendingWeight: 0.3,
  momentumWeight: 0.2,
  lookback: LOOKBACK_DAYS,
  leastForCalibration: leastOf(LOOKBACK_DAYS),
  leastForPercentile: leastOf(LOOKBACK_DAYS),
};
/** The days it takes to show `shown` of them: two more years to compare with, the two periods of the first momentum, and one more for the oldest change. */
export const daysFor = (shown: number, period: Period): number => shown + 2 * METHOD.lookback + 3 * period - 1;

/** Completed UTC days in the gauge period. */
export const PERIODS = [1, 7, 30] as const;
export type Period = (typeof PERIODS)[number];

const LABELS = ['Very weak', 'Weak', 'Moderate', 'Strong', 'Very strong'];
/** Each label covers 20 points, its lower border included. */
export const labelOf = (score: number): string => LABELS[Math.min(4, Math.floor(score / 20))];

/** One completed UTC day. Null means missing, never zero. */
export interface TransactionsDay {
  date: string;
  /** Paid to miners in fees, without the block subsidy. */
  feesSats: number | null;
  blocks: number | null;
  /** The fees of all transactions waiting for a block, averaged over the day. */
  pendingFeesSats: number | null;
  /** The share of the day that was measured, by the input that has least of it. Missing inputs don't count. */
  coverage: number | null;
}
export type InputName = Exclude<keyof TransactionsDay, 'date' | 'coverage'>;

const INPUTS: Record<InputName, string> = { feesSats: 'fee data', blocks: 'block data', pendingFeesSats: 'pending fee data' };
const INPUT_NAMES = Object.keys(INPUTS) as InputName[];

/** Worked out over the gauge period that ends on a day. */
const HISTORY = [
  /** In BTC. */
  'feesPerBlock',
  'pendingFeesBtc',
  /** How many blocks of the period's average fees are waiting. It can't tell how long a confirmation takes. */
  'pendingBlocks',
  /** The median of that over the 365 days before. */
  'medianPendingBlocks',
  /** The change in the natural logarithm of the fees per block since the period before. */
  'feeMomentum',
  'multiplier',
  /** The fees per block times the multiplier. The score is its rank. */
  'adjustedFeesPerBlock',
] as const;
/** The steps in between. Only the newest reading lists them, because a year of them would make the answer half as long again. */
const STEPS = [
  /** How widely the logarithm of `pendingBlocks` and the momentum varied over the 365 days before. */
  'pendingVolatility',
  'momentumVolatility',
  /** What each of the two adds to a multiplier of 1. */
  'pendingAdjustment',
  'momentumAdjustment',
] as const;
type SeriesName = (typeof HISTORY | typeof STEPS)[number];
export type MetricName = SeriesName | 'score' | 'scoreChange';
const SHOWN = [...INPUT_NAMES, ...HISTORY, 'score', 'scoreChange'] as const;

/** One day of the charts and the table. */
export type Observation = TransactionsDay &
  Record<Exclude<MetricName, (typeof STEPS)[number]>, number | null> & {
    /** Which of these two lack a part of their history, or build on values that do. */
    provisional: ('adjustedFeesPerBlock' | 'score')[];
    /** Why each null value is missing. */
    unavailable: Partial<Record<InputName | MetricName, Reason>>;
  };
/** A day with every step of its reading. */
export type DetailedObservation = Observation &
  Record<(typeof STEPS)[number], number | null> & {
    /** How many earlier values each figure comes from, 365 at most: the median, the volatility of pending fees, which leaves out empty mempools, the one of momentum, and the score. */
    earlierPending: number;
    earlierPendingAboveZero: number;
    earlierMomentum: number;
    earlierAdjusted: number;
    /** Why an adjustment is zero whatever its input is. Usually empty. */
    fallbacks: Partial<Record<'pendingAdjustment' | 'momentumAdjustment', Reason>>;
  };

/** The reading of the gauge. Its period ends on `date`. */
export type Current = DetailedObservation & { startDate: string; label: string | null; interpretation: string };

/** What is stored of one input. */
export interface InputCoverage {
  input: InputName;
  providers: string[];
  firstDate: string | null;
  lastDate: string | null;
  days: number;
  /** Days of which only a part was measured. */
  partialDays: number;
  retrievedAt: string | null;
}

/** Response body of GET /api/v1/transactional-demand. */
export interface TransactionalDemand {
  period: Period;
  range: Range;
  /** Real figures as soon as there are any. Never both. Null without data. */
  dataset: 'real' | 'synthetic' | null;
  method: typeof METHOD;
  /** The newest UTC day that should have arrived by now. */
  expectedDate: string;
  /** The newest UTC day with all three inputs. */
  lastCompleteDate: string | null;
  coverage: InputCoverage[];
  /** Ends on the last complete day, or on the newest one if none is complete. */
  current: Current | null;
  /** One per UTC day, oldest first. */
  observations: Observation[];
}

const SATS = 1e8;

/** What fees, their momentum and pending fees make of the reading. */
export function interpret(day: Pick<DetailedObservation, SeriesName>): string {
  const { feesPerBlock, feeMomentum, pendingBlocks, medianPendingBlocks } = day;
  if (feesPerBlock === 0) return 'No fees were paid.';
  if (day.multiplier === null) return '';
  const describe = (n: number, up: string, down: string, flat: string) => (isFlat(Math.abs(n)) ? flat : n > 0 ? up : down);
  return describeAdjustments(
    // After a period without fees, momentum has no finite size, but it is a rise.
    [`Fees per block ${describe(feeMomentum ?? 1, 'rose', 'fell', 'stayed the same')}`, day.momentumAdjustment!],
    [`pending fees were worth ${describe(pendingBlocks! - medianPendingBlocks!, 'more blocks than', 'fewer blocks than', 'as many blocks as')} usual`, day.pendingAdjustment!],
  );
}

/** What each metric is worked out from on the same day. The first of these that is missing explains why the metric is missing too. */
const SOURCES: Partial<Record<InputName | MetricName, SeriesName[]>> = {
  pendingBlocks: ['pendingFeesBtc', 'feesPerBlock'],
  pendingAdjustment: ['pendingBlocks', 'medianPendingBlocks'],
  multiplier: ['pendingAdjustment', 'momentumAdjustment'],
  adjustedFeesPerBlock: ['feesPerBlock', 'pendingFeesBtc', 'multiplier'],
  score: ['adjustedFeesPerBlock'],
};

/**
 * Every metric for every UTC day from the first stored one to the last. The on-chain page shows them, and the score is the
 * one that counts in the Bitcoin Demand Index. A day's values depend only on that day and earlier ones.
 */
export function feeReadings(stored: readonly TransactionsDay[], period: Period) {
  const days = everyDay(stored, { feesSats: null, blocks: null, pendingFeesSats: null, coverage: null });
  // One number per day, with NaN for what is missing.
  const inputs = Object.fromEntries(INPUT_NAMES.map((name) => [name, column(days, name)])) as Record<InputName, Float64Array>;
  const series = { ...inputs, ...columns([...HISTORY, ...STEPS], days.length) };
  const {
    feesPerBlock, pendingFeesBtc, pendingBlocks, feeMomentum, medianPendingBlocks, pendingVolatility, momentumVolatility, pendingAdjustment,
    momentumAdjustment, multiplier, adjustedFeesPerBlock,
  } = series;
  /** The logarithm of `pendingBlocks`. An empty mempool counts for the median, but zero has none. */
  const logPendingBlocks = new Float64Array(days.length);
  const least = METHOD.leastForCalibration;
  const middlePending = trailingMedian(pendingBlocks, least);
  const usualPending = trailingDeviation(logPendingBlocks, days[0]?.date, least);
  const usualMomentum = trailingDeviation(feeMomentum, days[0]?.date, least);
  const [earlierPending, earlierPendingAboveZero, earlierMomentum, isCalibrated]: [number[], number[], number[], boolean[]] = [[], [], [], []];

  for (let i = 0; i < days.length; i++) {
    // Whole numbers are divided only once, so that equal ratios are equal numbers and count as tied.
    feesPerBlock[i] = finite(totalOf(inputs.feesSats, i, period) / (totalOf(inputs.blocks, i, period) * SATS));
    pendingFeesBtc[i] = totalOf(inputs.pendingFeesSats, i, period) / (period * SATS);
    pendingBlocks[i] = finite(pendingFeesBtc[i] / feesPerBlock[i]);
    logPendingBlocks[i] = finite(Math.log(pendingBlocks[i]));
    // Infinite after a period without fees, which gives the whole weight but is no value to compare others with.
    const growth = feesPerBlock[i] > 0 ? Math.log(feesPerBlock[i]) - Math.log(feesPerBlock[i - period]) : NaN;
    feeMomentum[i] = finite(growth);

    medianPendingBlocks[i] = middlePending.value();
    pendingVolatility[i] = usualPending.value();
    momentumVolatility[i] = usualMomentum.value();
    // An empty mempool is infinitely far below the median, which gives the whole weight.
    const distance = medianPendingBlocks[i] > 0 ? Math.log(pendingBlocks[i]) - Math.log(medianPendingBlocks[i]) : NaN;
    pendingAdjustment[i] = adjustmentOf(METHOD.pendingWeight, distance, pendingVolatility[i]);
    momentumAdjustment[i] = adjustmentOf(METHOD.momentumWeight, growth, momentumVolatility[i]);
    // The two are added first, so that rounding can't get it past 0.5 or 1.5.
    multiplier[i] = 1 + (pendingAdjustment[i] + momentumAdjustment[i]);
    // Without any fees there is nothing to adjust, as long as all inputs are known.
    adjustedFeesPerBlock[i] = feesPerBlock[i] === 0 && !isMissing(pendingFeesBtc[i]) ? 0 : feesPerBlock[i] * multiplier[i];

    earlierPending.push(middlePending.count());
    earlierPendingAboveZero.push(usualPending.count());
    earlierMomentum.push(usualMomentum.count());
    isCalibrated.push(feesPerBlock[i] === 0 || Math.min(middlePending.count(), usualPending.count(), usualMomentum.count()) === LOOKBACK_DAYS);
    // Only now, as a day isn't compared with itself.
    middlePending.add(i);
    usualPending.add(i);
    usualMomentum.add(i);
  }

  const ranks = ranksOf(adjustedFeesPerBlock, isCalibrated, METHOD.leastForPercentile);
  const noTotal = (input: InputName, i: number) => whyNoTotal(days, inputs[input], INPUTS[input], i, period);
  const noFees = (i: number) => unknown('no_fees', `No fees were paid in the period to ${days[i].date}.`);
  const why = (name: InputName | MetricName, i: number): Reason => {
    const { date } = days[i];
    const source = SOURCES[name]?.find((other) => isMissing(series[other][i]));
    if (source) return why(source, i);
    switch (name) {
      case 'feesPerBlock':
        return isMissing(totalOf(inputs.feesSats, i, period)) ? noTotal('feesSats', i)
          : isMissing(totalOf(inputs.blocks, i, period)) ? noTotal('blocks', i)
          : unknown('no_blocks', `There were no blocks in the period to ${date}.`);
      case 'pendingFeesBtc': return noTotal('pendingFeesSats', i);
      case 'pendingBlocks': return noFees(i);
      case 'feeMomentum':
        return i < 2 * period - 1 ? tooShort(2 * period, i)
          : isMissing(feesPerBlock[i]) ? why('feesPerBlock', i)
          : isMissing(feesPerBlock[i - period]) ? why('feesPerBlock', i - period)
          : noFees(feesPerBlock[i] ? i - period : i);
      case 'medianPendingBlocks': return tooFew(least, earlierPending[i], 'values of pending fees');
      case 'pendingVolatility': return tooFew(least, earlierPendingAboveZero[i], 'values of pending fees above zero');
      case 'momentumVolatility': return tooFew(least, earlierMomentum[i], 'momentum values');
      case 'pendingAdjustment':
        return medianPendingBlocks[i] ? why('pendingVolatility', i)
          : unknown('zero_median', 'The median of the earlier pending fees is zero, so there is no level to compare with.');
      // A rise from zero has no momentum, but it does have an adjustment.
      case 'momentumAdjustment': return why(isMissing(feeMomentum[i]) && !(feesPerBlock[i] > 0 && feesPerBlock[i - period] === 0) ? 'feeMomentum' : 'momentumVolatility', i);
      case 'score': return tooFew(METHOD.leastForPercentile, ranks.count(i), 'adjusted readings');
      case 'scoreChange': return why('score', isMissing(ranks.rank(i)) ? i : i - period);
      default: return unknown('missing_input', `No ${INPUTS[name as InputName]} for ${date}.`);
    }
  };
  const tell = <Name extends InputName | MetricName>(i: number, names: readonly Name[]) => {
    const score = ranks.rank(i);
    const provisional: Observation['provisional'] = [];
    if (ranks.isReadingProvisional(i)) provisional.push('adjustedFeesPerBlock');
    if (ranks.isRankProvisional(i)) provisional.push('score');
    return fill({ date: days[i].date, coverage: days[i].coverage, provisional }, names, (name) => {
      const value = name === 'score' ? score : name === 'scoreChange' ? score - ranks.rank(i - period) : series[name as InputName | SeriesName][i];
      return isMissing(value) ? why(name, i) : value;
    });
  };
  const observe = (i: number): Observation => tell(i, SHOWN);
  const detail = (i: number): DetailedObservation => {
    const fallbacks: DetailedObservation['fallbacks'] = {};
    if (pendingAdjustment[i] === 0 && isFlat(pendingVolatility[i])) fallbacks.pendingAdjustment = noVariation('The level of pending fees');
    if (momentumAdjustment[i] === 0 && isFlat(momentumVolatility[i])) fallbacks.momentumAdjustment = noVariation('Momentum');
    return {
      ...tell(i, [...SHOWN, ...STEPS]), earlierPending: earlierPending[i], earlierPendingAboveZero: earlierPendingAboveZero[i],
      earlierMomentum: earlierMomentum[i], earlierAdjusted: ranks.count(i), fallbacks,
    };
  };
  /** The newest day with all three inputs, or -1. */
  const complete = days.findLastIndex((_, i) => INPUT_NAMES.every((name) => !isMissing(inputs[name][i])));
  return { days, complete, observe, detail, earlierAdjusted: ranks.count };
}

/** What the on-chain page shows: the newest reading, and the newest `shown` days. */
export function analyseTransactions(
  stored: readonly TransactionsDay[],
  period: Period,
  shown = Infinity,
): Pick<TransactionalDemand, 'lastCompleteDate' | 'current' | 'observations'> {
  const { days, complete, observe, detail } = feeReadings(stored, period);
  if (!days.length) return { lastCompleteDate: null, current: null, observations: [] };
  const latest = detail(complete < 0 ? days.length - 1 : complete);
  return {
    lastCompleteDate: days[complete]?.date ?? null,
    current: {
      ...latest,
      startDate: new Date(Date.parse(latest.date) - (period - 1) * 86_400_000).toISOString().slice(0, 10),
      label: latest.score === null ? null : labelOf(latest.score),
      interpretation: interpret(latest),
    },
    observations: days.map((_, i) => i).slice(-shown).map(observe),
  };
}

/** A day is due four hours after it ends, one hour after the daily import. */
export const expectedDate = (now: number): string => new Date(now - 28 * 3_600_000).toISOString().slice(0, 10);
