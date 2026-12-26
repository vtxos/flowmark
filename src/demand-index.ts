import { calendarDays, tradingSessions } from './calendar.ts';
import { demandReadings, interpret, LOOKBACK, plain, type MetricName, type Observation, type Period as MarketPeriod, type SessionRow } from './demand.ts';
import { takerFlows, type FuturesDay } from './futures.ts';
import { combine, fill, leastOf, rankAmong, unknown, type Metric, type Reason } from './series.ts';
import { analyseTransactions, labelOf as pressureOf, METHOD, type Period as OnchainPeriod, type TransactionsDay } from './transactions.ts';

/**
 * The version of the method: which scores count, how much, what each is ranked against, and the labels. Raise it with
 * each change, also with one to a calculation that gives a score.
 */
export const VERSION = 3;

/** The period of each input, in trading sessions for ETFs and in completed UTC days for the others. */
export interface Periods {
  etf: MarketPeriod;
  futures: MarketPeriod;
  onchain: OnchainPeriod;
}
export type InputName = keyof Periods;

/** Earlier imbalances that each one is ranked against, as far as they exist. */
const FUTURES_LOOKBACK = 365;

/** `full` is how many earlier values a score is ranked against, and `least` how many of them must exist. */
const INPUTS = {
  etf: {
    title: 'ETF', data: 'ETF balances', unit: 'percent of opening BTC holdings', per: 'sessions', calendar: tradingSessions, full: LOOKBACK, least: leastOf(LOOKBACK),
    describe: (rate: number) => interpret(rate, null),
  },
  futures: {
    title: 'Futures', data: 'taker volumes', unit: 'percent of taker volume', per: 'days', calendar: calendarDays, full: FUTURES_LOOKBACK, least: leastOf(FUTURES_LOOKBACK),
    describe: (imbalance: number) => (imbalance > 0 ? 'Buying pressure' : imbalance < 0 ? 'Selling pressure' : 'Balanced'),
  },
  onchain: {
    title: 'On-chain', data: 'on-chain data', unit: 'index points', per: 'days', calendar: calendarDays, full: METHOD.referenceDays, least: METHOD.referenceDays,
    describe: pressureOf,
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

const STEPS = ['previousDemandRatePct', 'momentumPp', 'volatilityPp', 'multiplier', 'adjustedRatePct'] as const satisfies MetricName[];
/** How momentum turns the change in ETF holdings into the rate that is ranked, with the names of the ETF endpoint. */
export type Adjustment = Pick<Observation, (typeof STEPS)[number] | 'earlierMomentum' | 'fallback' | 'unavailable'>;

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
  /** Null for the inputs that are ranked by their value itself. */
  adjustment: Adjustment | null;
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
export type Input = Pick<Reading, 'startDate' | 'endDate' | 'history' | 'isProvisional' | 'sources' | 'adjustment'> & {
  name: InputName;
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
      const interpretation = typeof value === 'number' ? describe(value) : null;
      return fill({ name, weight: 1 / NAMES.length, unit, startDate, endDate, interpretation, history, isProvisional, sources, adjustment }, PARTS, (part) => parts[part]);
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
  value(i: number): Metric | undefined;
  /** How many of the earlier values that a full history has exist. */
  available(i: number): number;
  /** Only asked for when there is a value and enough earlier ones. */
  score(i: number): Metric;
  /** Only the ETFs have these two. The first tells whether a score is ranked against values with a short history. */
  isProvisional?(i: number): boolean;
  adjustment?(i: number): Adjustment | null;
}

/** The change in holdings is the value, but its score is the rank of what momentum makes of it, as on the ETF page. */
function etfSeries(rows: readonly SessionRow[], period: MarketPeriod): Series {
  const { closes, earlierAdjusted, session } = demandReadings(rows, period);
  return {
    last: closes.at(-1)?.date,
    indexOf: (date) => closes.findIndex((close) => close.date === date),
    value: (i) => closes[i] && plain(session(i).metrics.demandRatePct),
    available: earlierAdjusted.count,
    score: (i) => plain(session(i).metrics.adjustedPercentile),
    isProvisional: (i) => session(i).provisional.includes('adjustedPercentile'),
    adjustment(i) {
      if (!closes[i]) return null;
      const { metrics, earlierMomentum, fallback } = session(i);
      return fill({ earlierMomentum, fallback }, STEPS, (step) => plain(metrics[step]));
    },
  };
}

/** Where a UTC day is, counted from the first stored one. */
const daily = (rows: readonly { date: string }[]): Pick<Series, 'last' | 'indexOf'> => ({
  last: rows.at(-1)?.date,
  indexOf: (date) => (Date.parse(date) - Date.parse(rows[0].date)) / DAY,
});
/** The `count` entries before position `i`, or as many as there are. */
const before = <Entry>(entries: readonly Entry[], i: number, count: number): Entry[] => entries.slice(Math.max(0, i - count), Math.max(0, i));

function futuresSeries(rows: readonly FuturesDay[], period: MarketPeriod): Series {
  const { imbalancePct } = takerFlows(rows, period).flows;
  const earlier = (i: number) => before(imbalancePct, i, FUTURES_LOOKBACK).filter((value) => typeof value === 'number');
  return { ...daily(rows), value: (i) => imbalancePct[i], available: (i) => earlier(i).length, score: (i) => rankAmong(imbalancePct[i] as number, earlier(i)) };
}

function onchainSeries(rows: readonly TransactionsDay[], period: OnchainPeriod): Series {
  const days = daily(rows);
  /** How many complete days in a row end on each day. */
  const streaks: number[] = [];
  for (const row of rows) {
    const i = days.indexOf(row.date);
    streaks[i] = Object.values(row).includes(null) ? 0 : (streaks[i - 1] ?? 0) + 1;
  }
  // The newest day is at most six days after a finished Friday, and the oldest week that can be needed ends five weeks before it.
  const { observations } = analyseTransactions(rows, period, 42);
  // This index has ranked its own measures already. They need every earlier value.
  const score = (i: number) => {
    const day = observations[i - days.indexOf(observations[0].date)];
    return day && (day.score ?? day.unavailable.score!);
  };
  return { ...days, value: score, available: (i) => before(streaks, i, METHOD.referenceDays).filter((streak) => streak >= period).length, score };
}

/** One input for the week that ends on a Friday. */
function read(name: InputName, series: Series, period: number, friday: string, { dataset, sources }: Stored<unknown>): Reading {
  const { title, data, per, calendar, full, least } = INPUTS[name];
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
  const tooShort = unknown('insufficient_history', `${title} history available for ${available} of ${full} ${per}, and ${least < full ? `at least ${least}` : 'all'} are needed.`);
  const value = late ? unknown('not_arrived', `Still waiting for the ${data} of ${endDate}.`) : (series.value(end) ?? tooShort);
  const score = !late && available < least ? tooShort : typeof value === 'number' ? series.score(end) : value;
  const isProvisional = typeof score === 'number' && (available < full || !!series.isProvisional?.(end));
  return { startDate, endDate, history: { available, full }, isProvisional, sources, value, adjustment: series.adjustment?.(end) ?? null, score };
}

/**
 * The Bitcoin Demand Index for the week that ends on `friday`. While that one isn't complete, it shows the newest week
 * that is, but none that ended more than four weeks before it.
 */
export function analyseDemandIndex(stored: StoredInputs, periods: Periods, friday: string): DemandIndex {
  // Only real data counts. An input that has none is unavailable.
  const real = <Row>({ dataset, rows }: Stored<Row>) => (dataset === 'real' ? rows : []);
  const series: Record<InputName, Series> = {
    etf: etfSeries(real(stored.etf), periods.etf),
    futures: futuresSeries(real(stored.futures), periods.futures),
    onchain: onchainSeries(real(stored.onchain), periods.onchain),
  };
  const week = (back: number) =>
    Object.fromEntries(NAMES.map((name) => [name, read(name, series[name], periods[name], shift(friday, -7 * back), stored[name])])) as Week;
  const shown = [0, 1, 2, 3, 4].find((back) => typeof indexOf(week(back)) === 'number') ?? 0;
  return {
    dataMode: 'real',
    ...compose(periods, shift(friday, -7 * shown), week(shown), week(shown + 1)),
    newestWeek: shown ? { weekEnding: friday, unavailable: indexOf(week(0)) as Reason } : null,
  };
}
