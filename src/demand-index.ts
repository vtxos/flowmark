import { calendarDays, tradingSessions } from './calendar.ts';
import { demandReadings, interpret, LOOKBACK, plain, type Observation as EtfSession, type Period as MarketPeriod, type SessionRow } from './demand.ts';
import { pressureReadings, type DetailedObservation as FuturesObservation, type FuturesDay } from './futures.ts';
import { combine, fill, leastOf, LOOKBACK_DAYS, unknown, type Metric, type Reason } from './series.ts';
import { feeReadings, labelOf as strengthOf, type DetailedObservation as OnchainObservation, type Period as OnchainPeriod, type TransactionsDay } from './transactions.ts';

/**
 * The version of the method: which scores count, how much, what each is ranked against, and the labels. Raise it with
 * each change, also with one to a calculation that gives a score.
 */
export const VERSION = 4;

/** The period of each input, in trading sessions for ETFs and in completed UTC days for the others. */
export interface Periods {
  etf: MarketPeriod;
  futures: MarketPeriod;
  onchain: OnchainPeriod;
}
export type InputName = keyof Periods;

interface InputSettings {
  title: string;
  data: string;
  unit: string;
  per: string;
  calendar: (first: string, last: string) => string[];
  /** How many earlier readings a score is ranked against. 80% of them must exist. */
  full: number;
  describe(value: number, score: number | null): string | null;
}
const INPUTS: Record<InputName, InputSettings> = {
  etf: {
    title: 'ETF', data: 'ETF balances', unit: 'percent of opening BTC holdings', per: 'sessions', calendar: tradingSessions, full: LOOKBACK,
    describe: (rate) => interpret(rate, null),
  },
  futures: {
    title: 'Futures', data: 'futures data', unit: 'natural logarithm of taker buys divided by taker sells', per: 'days', calendar: calendarDays, full: LOOKBACK_DAYS,
    describe: (imbalance) => (imbalance > 0 ? 'Buying pressure' : imbalance < 0 ? 'Selling pressure' : 'Balanced'),
  },
  onchain: {
    title: 'On-chain', data: 'on-chain data', unit: 'BTC of fees per block', per: 'days', calendar: calendarDays, full: LOOKBACK_DAYS,
    describe: (_, score) => (score === null ? null : strengthOf(score)),
  },
};
export const NAMES = Object.keys(INPUTS) as InputName[];

const LABELS = ['Very low', 'Low', 'Typical', 'High', 'Very high'];
/** Each label covers 20 points, its lower border included. It goes by the displayed score, which has one decimal at most. */
export const labelOf = (score: number): string => LABELS[Math.min(4, Math.floor(Number(score.toFixed(1)) / 20))];

const DAY = 86_400_000;
const shift = (date: string, days: number) => new Date(Date.parse(date) + days * DAY).toISOString().slice(0, 10);

/** The newest Friday that is over in UTC. */
export function latestFriday(now: number): string {
  const yesterday = new Date(now - DAY);
  return shift(yesterday.toISOString().slice(0, 10), -((yesterday.getUTCDay() + 2) % 7));
}

const STEPS = {
  etf: ['previousDemandRatePct', 'momentumPp', 'volatilityPp', 'multiplier', 'adjustedRatePct'],
  futures: [
    'openInterestChangePct', 'openInterestVolatilityPp', 'openInterestAdjustment', 'averageFundingPct', 'medianFundingPct', 'fundingVolatilityPp',
    'fundingAdjustment', 'multiplier', 'adjustedPressure',
  ],
  onchain: [
    'pendingFeesBtc', 'pendingBlocks', 'medianPendingBlocks', 'pendingVolatility', 'pendingAdjustment', 'feeMomentum', 'momentumVolatility',
    'momentumAdjustment', 'multiplier', 'adjustedFeesPerBlock',
  ],
} as const;
/** Every step from the value of each input to the reading that is ranked, with the names of the input's own endpoint. */
export interface Adjustments {
  etf: Pick<EtfSession, (typeof STEPS.etf)[number] | 'earlierMomentum' | 'fallback' | 'unavailable'>;
  futures: Pick<FuturesObservation, (typeof STEPS.futures)[number] | 'earlierOpenInterest' | 'earlierFunding' | 'fallbacks' | 'unavailable'>;
  onchain: Pick<OnchainObservation, (typeof STEPS.onchain)[number] | 'earlierPending' | 'earlierPendingAboveZero' | 'earlierMomentum' | 'fallbacks' | 'unavailable'>;
}

/** One input at the end of one week. */
export interface Reading {
  /** First and last session or day of its period. */
  startDate: string;
  endDate: string;
  /** How many earlier values the score is ranked against, and how many a full history has. With fewer, it is provisional. */
  history: { available: number; full: number };
  /** Whether there is a score that lacks a part of its history, or is ranked against values that do. */
  isProvisional: boolean;
  sources: string[];
  value: Metric;
  /** Null if there is no such session or day. */
  adjustment: Adjustments[InputName] | null;
  score: Metric;
}
export type Week = Record<InputName, Reading>;

/** The part of a reading that only depends on the calendar. After a market holiday, the ETFs' last session is before Friday. */
export function windowOf(name: InputName, period: number, friday: string) {
  const { calendar, full } = INPUTS[name];
  const dates = calendar(shift(friday, -2 * period - 5), friday).slice(-period); // Leaves room for weekends and holidays.
  return { startDate: dates[0], endDate: dates[dates.length - 1], full };
}

const PARTS = ['value', 'score', 'previousScore', 'pointsChange'] as const;
type Part = (typeof PARTS)[number];
export type Input = { [Name in InputName]: { name: Name; adjustment: Adjustments[Name] | null } }[InputName] & Pick<Reading, 'startDate' | 'endDate' | 'history' | 'isProvisional' | 'sources'> & {
  weight: number;
  /** What the value is measured in. Its sign is kept, because even a high score can stand for withdrawals or selling. */
  unit: string;
  interpretation: string | null;
} & Record<Part, number | null> & {
    /** Why each null value above is missing. */
    unavailable: Partial<Record<Part, Reason>>;
  };

/** Response body of GET /api/v1/demand-index. */
export interface DemandIndex {
  /** Real figures and the invented example are never mixed. */
  dataMode: 'real' | 'demo';
  methodologyVersion: number;
  periods: Periods;
  /** The Friday of the week shown. */
  weekEnding: string;
  score: number | null;
  label: string | null;
  previousWeekEnding: string;
  previousScore: number | null;
  /** In index points. The `pointsChange` of the three inputs add up to it. */
  change: number | null;
  unavailable: Partial<Record<'score' | 'previousScore' | 'change', Reason>>;
  inputs: Input[];
  /** The newest finished week and why it has no index, if an older week is shown in its place. */
  newestWeek: { weekEnding: string; unavailable: Reason } | null;
}

/** A score that is out of range or not a number counts as missing. */
const checked = (score: Metric): Metric =>
  typeof score !== 'number' || (score >= 0 && score <= 100) ? score : unknown('invalid_score', `A score of ${score} is not between 0 and 100.`);

/** The index of one week: the average of its three scores, unrounded, or why there is none. */
export function indexOf(week: Week): Metric {
  const scores = NAMES.map((name) => checked(week[name].score));
  const missing = scores.filter((score) => typeof score !== 'number');
  if (missing.length) return unknown('missing_score', missing.map(({ detail }) => detail).join(' '));
  // Dividing only at the end keeps whole results exact.
  return (scores as number[]).reduce((sum, score) => sum + score) / NAMES.length;
}

/** The index of a week and its change, from the readings of that week and of the one before at the same periods. */
export function compose(periods: Periods, weekEnding: string, now: Week, before: Week): Omit<DemandIndex, 'dataMode' | 'newestWeek'> {
  const [current, previous] = [indexOf(now), indexOf(before)];
  const metrics = { score: current, previousScore: previous, change: combine(current, previous, (a, b) => a - b) };
  const { score, previousScore, change, unavailable } = fill({}, Object.keys(metrics) as (keyof typeof metrics)[], (name) => metrics[name]);
  return {
    methodologyVersion: VERSION,
    periods,
    weekEnding,
    score,
    label: score === null ? null : labelOf(score),
    previousWeekEnding: shift(weekEnding, -7),
    previousScore,
    change,
    unavailable,
    inputs: NAMES.map((name) => {
      const { startDate, endDate, history, isProvisional, sources, value, adjustment } = now[name];
      const [own, earlier] = [checked(now[name].score), checked(before[name].score)];
      const parts = { value, score: own, previousScore: earlier, pointsChange: combine(own, earlier, (a, b) => (a - b) / NAMES.length) };
      const { unit, describe } = INPUTS[name];
      const interpretation = typeof value === 'number' ? describe(value, typeof own === 'number' ? own : null) : null;
      return fill({ name, weight: 1 / NAMES.length, unit, startDate, endDate, interpretation, history, isProvisional, sources, adjustment }, PARTS, (part) => parts[part]) as Input;
    }),
  };
}

/** What is stored of one input. */
interface Stored<Row> {
  dataset: 'real' | 'synthetic' | null;
  sources: string[];
  /** Oldest first. */
  rows: readonly Row[];
}
export interface StoredInputs {
  etf: Stored<SessionRow>;
  futures: Stored<FuturesDay>;
  onchain: Stored<TransactionsDay>;
}

/**
 * One input at one period, with one position for each session or day from the first stored one to the last. What it tells
 * about a position depends only on that one and earlier ones, so nothing after a Friday can change its week.
 */
interface Series {
  /** The newest stored date. */
  last: string | undefined;
  indexOf(date: string): number;
  /** How many of the earlier readings that a full history has exist. */
  available(i: number): number;
  /** What the input's own page shows there, unless nothing is stored that far back. */
  at(i: number): Pick<Reading, 'value' | 'adjustment' | 'score' | 'isProvisional'> | undefined;
}

function etfSeries(rows: readonly SessionRow[], period: MarketPeriod): Series {
  const { closes, earlierAdjusted, session } = demandReadings(rows, period);
  return {
    last: closes.at(-1)?.date,
    indexOf: (date) => closes.findIndex((close) => close.date === date),
    available: earlierAdjusted.count,
    at(i) {
      if (!closes[i]) return undefined;
      const { metrics, earlierMomentum, provisional, fallback } = session(i);
      return {
        value: plain(metrics.demandRatePct),
        adjustment: fill({ earlierMomentum, fallback }, STEPS.etf, (step) => plain(metrics[step])),
        score: plain(metrics.adjustedPercentile),
        isProvisional: provisional.includes('adjustedPercentile'),
      };
    },
  };
}

/** Where a UTC day is, counted from the first stored one. */
const daily = (days: readonly { date: string }[]): Pick<Series, 'last' | 'indexOf'> => ({
  last: days.at(-1)?.date,
  indexOf: (date) => (Date.parse(date) - Date.parse(days[0].date)) / DAY,
});
/** A metric of a day as the calculations write it. */
const metricOf = <Name extends string>(day: Record<Name, number | null> & { unavailable: Partial<Record<Name, Reason>> }, name: Name): Metric =>
  day[name] ?? day.unavailable[name]!;

function futuresSeries(rows: readonly FuturesDay[], period: MarketPeriod): Series {
  const { days, detail, earlierAdjusted } = pressureReadings(rows, period);
  return {
    ...daily(days),
    available: earlierAdjusted,
    at(i) {
      if (!days[i]) return undefined;
      const day = detail(i);
      const { earlierOpenInterest, earlierFunding, fallbacks } = day;
      return {
        value: metricOf(day, 'logImbalance'),
        adjustment: fill({ earlierOpenInterest, earlierFunding, fallbacks }, STEPS.futures, (step) => metricOf(day, step)),
        score: metricOf(day, 'adjustedPercentile'),
        isProvisional: day.provisional.includes('adjustedPercentile'),
      };
    },
  };
}

function onchainSeries(rows: readonly TransactionsDay[], period: OnchainPeriod): Series {
  const { days, detail, earlierAdjusted } = feeReadings(rows, period);
  return {
    ...daily(days),
    available: earlierAdjusted,
    at(i) {
      if (!days[i]) return undefined;
      const day = detail(i);
      const { earlierPending, earlierPendingAboveZero, earlierMomentum, fallbacks } = day;
      return {
        value: metricOf(day, 'feesPerBlock'),
        adjustment: fill({ earlierPending, earlierPendingAboveZero, earlierMomentum, fallbacks }, STEPS.onchain, (step) => metricOf(day, step)),
        score: metricOf(day, 'score'),
        isProvisional: day.provisional.includes('score'),
      };
    },
  };
}

/** One input for the week that ends on a Friday. */
function read(name: InputName, series: Series, period: number, friday: string, { dataset, sources }: Stored<unknown>): Reading {
  const { title, data, per, calendar, full } = INPUTS[name];
  const least = leastOf(full);
  const { startDate, endDate } = windowOf(name, period, friday);
  const { last } = series;
  if (!last) {
    const reason = dataset ? unknown('demo_data', 'Only demo data is loaded, and it never mixes with real data.') : unknown('no_data', `No ${data} loaded.`);
    return { startDate, endDate, history: { available: 0, full }, isProvisional: false, sources: [], value: reason, adjustment: null, score: reason };
  }
  /** Sessions or days up to the end of the period that haven't arrived. */
  const late = Math.max(0, calendar(last, endDate).length - 1);
  const end = late ? series.indexOf(last) + late : series.indexOf(endDate);
  const available = series.available(end);
  const tooShort = unknown('insufficient_history', `${title} history available for ${available} of ${full} ${per}, and at least ${least} are needed.`);
  const now = late ? undefined : series.at(end);
  const value = late ? unknown('not_arrived', `Still waiting for the ${data} of ${endDate}.`) : (now?.value ?? tooShort);
  const own = now && typeof value === 'number' ? now.score : value;
  // Says how much history there is, unless something else is missing as well, such as a whole feed.
  const score = available < least && typeof own !== 'number' && own.code === 'insufficient_history' ? tooShort : own;
  const isProvisional = typeof score === 'number' && !!now?.isProvisional;
  return { startDate, endDate, history: { available, full }, isProvisional, sources, value, adjustment: now?.adjustment ?? null, score };
}

const SERIES: { [Name in InputName]: (rows: StoredInputs[Name]['rows'], period: Periods[Name]) => Series } = { etf: etfSeries, futures: futuresSeries, onchain: onchainSeries };

/** One input's readings for the week that ends on `friday` and the five before it, newest first. The index never needs an older one. */
export function weeksOf<Name extends InputName>(name: Name, stored: StoredInputs[Name], period: Periods[Name], friday: string): Reading[] {
  // Only real data counts. An input that has none is unavailable.
  const series = SERIES[name](stored.dataset === 'real' ? stored.rows : [], period);
  return [0, 1, 2, 3, 4, 5].map((back) => read(name, series, period, shift(friday, -7 * back), stored));
}

/**
 * The Bitcoin Demand Index for the week that ends on `friday`, from the `weeksOf` each input. While that week isn't complete,
 * it shows the newest one that is, but none that ended more than four weeks before it.
 */
export function analyseDemandIndex(weeks: Record<InputName, Reading[]>, periods: Periods, friday: string): DemandIndex {
  /** The week that ended `back` weeks earlier. */
  const week = (back: number) => Object.fromEntries(NAMES.map((name) => [name, weeks[name][back]])) as Week;
  const shown = [0, 1, 2, 3, 4].find((back) => typeof indexOf(week(back)) === 'number') ?? 0;
  return {
    dataMode: 'real',
    ...compose(periods, shift(friday, -7 * shown), week(shown), week(shown + 1)),
    newestWeek: shown ? { weekEnding: friday, unavailable: indexOf(week(0)) as Reason } : null,
  };
}
