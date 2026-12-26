import { calendarDays, tradingSessions } from './calendar.ts';
import { demandRates, interpret, LOOKBACK, type Period as MarketPeriod, type SessionRow } from './demand.ts';
import { takerFlows, type FuturesDay } from './futures.ts';
import { combine, fill, rankAmong, unknown, type Metric, type Reason } from './series.ts';
import { analyseTransactions, labelOf as pressureOf, METHOD, type Period as OnchainPeriod, type TransactionsDay } from './transactions.ts';

/**
 * The version of the method: which scores count, how much, what each is ranked against, and the labels. Raise it with
 * each change, also with one to a calculation that gives a score.
 */
export const VERSION = 1;

/** The period of each input, in trading sessions for ETFs and in completed UTC days for the others. */
export interface Periods {
  etf: MarketPeriod;
  futures: MarketPeriod;
  onchain: OnchainPeriod;
}
export type InputName = keyof Periods;

/** Earlier imbalances that each one is ranked against. */
const FUTURES_LOOKBACK = 365;

/** `before` is how many sessions or days a score needs besides its own period. */
const INPUTS = {
  etf: {
    title: 'ETF', data: 'ETF balances', unit: 'percent of opening BTC holdings', per: 'sessions', calendar: tradingSessions, before: LOOKBACK + 1,
    describe: (rate: number) => interpret(rate, null),
  },
  futures: {
    title: 'Futures', data: 'taker volumes', unit: 'percent of taker volume', per: 'days', calendar: calendarDays, before: FUTURES_LOOKBACK,
    describe: (imbalance: number) => (imbalance > 0 ? 'Buying pressure' : imbalance < 0 ? 'Selling pressure' : 'Balanced'),
  },
  onchain: {
    title: 'On-chain', data: 'on-chain data', unit: 'index points', per: 'days', calendar: calendarDays, before: METHOD.referenceDays,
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

/** One input at the end of one week. */
export interface Reading {
  /** First and last session or day of its period. */
  startDate: string;
  endDate: string;
  /** Sessions or days that the score needs, and how many of them are complete. */
  history: { available: number; needed: number };
  sources: string[];
  value: Metric;
  score: Metric;
}
export type Week = Record<InputName, Reading>;

/** The part of a reading that only depends on the calendar. After a market holiday, the ETFs' last session is before Friday. */
export function windowOf(name: InputName, period: number, friday: string) {
  const { calendar, before } = INPUTS[name];
  const dates = calendar(shift(friday, -2 * period - 5), friday).slice(-period); // Leaves room for weekends and holidays.
  return { startDate: dates[0], endDate: dates[dates.length - 1], needed: before + period };
}

const PARTS = ['value', 'score', 'previousScore', 'pointsChange'] as const;
type Part = (typeof PARTS)[number];
export type Input = Pick<Reading, 'startDate' | 'endDate' | 'history' | 'sources'> & {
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
      const { startDate, endDate, history, sources, value } = now[name];
      const [own, earlier] = [checked(now[name].score), checked(before[name].score)];
      const parts = { value, score: own, previousScore: earlier, pointsChange: combine(own, earlier, (a, b) => (a - b) / NAMES.length) };
      const { unit, describe } = INPUTS[name];
      const interpretation = typeof value === 'number' ? describe(value) : null;
      return fill({ name, weight: 1 / NAMES.length, unit, startDate, endDate, interpretation, history, sources }, PARTS, (part) => parts[part]);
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
 * One input at one period, with one position for each session or day from the first stored one to the last. A value or
 * score depends only on that position and earlier ones, so nothing after a Friday can change its week.
 */
interface Series {
  /** The newest stored date. */
  last: string | undefined;
  indexOf(date: string): number;
  value(i: number): Metric | undefined;
  /** Only asked for when the history is long enough. A gap in it leaves no score. */
  score(i: number): Metric;
  /** Tells why a session or day can't be part of the history up to `end`, or null if it can. */
  faults(end: number): (i: number) => Reason | null;
}

/** Ranks a value among the `count` just before it. One that couldn't be worked out, for example without any volume, leaves no rank. */
function rankOf(values: readonly Metric[], i: number, count: number): Metric {
  const window = values.slice(i - count, i + 1);
  return window.findLast((value) => typeof value !== 'number') ?? rankAmong(window.pop() as number, window as number[]);
}

function etfSeries(rows: readonly SessionRow[], period: MarketPeriod): Series {
  const { dates, rates, compare } = demandRates(rows, period);
  const why = (opening: number, closing: number) => {
    const change = compare(opening, closing);
    return typeof change === 'number' ? null : change;
  };
  return {
    last: dates.at(-1),
    indexOf: (date) => dates.indexOf(date),
    value: (i) => rates[i],
    score: (i) => rankOf(rates, i, LOOKBACK),
    // The rates need the same funds throughout, so a session counts if it can be compared with the newest complete one.
    faults(end) {
      let newest = end;
      while (newest >= 0 && why(newest, newest)) newest--;
      return (i) => why(i, newest < 0 ? i : newest);
    },
  };
}

/** What the two inputs with one row per UTC day share. */
const dailySeries = <Row extends { date: string }>(rows: readonly Row[], isComplete: (row: Row) => boolean, missing: string): Omit<Series, 'value' | 'score'> => ({
  last: rows.at(-1)?.date,
  indexOf: (date) => (Date.parse(date) - Date.parse(rows[0].date)) / DAY,
  faults() {
    const complete = new Set(rows.filter(isComplete).map(({ date }) => (Date.parse(date) - Date.parse(rows[0].date)) / DAY));
    return (i) => (complete.has(i) ? null : unknown('missing_input', `No ${missing} for ${shift(rows[0].date, i)}.`));
  },
});

function futuresSeries(rows: readonly FuturesDay[], period: MarketPeriod): Series {
  const { imbalancePct } = takerFlows(rows, period).flows;
  return {
    ...dailySeries(rows, ({ takerBuyUsd, takerSellUsd }) => takerBuyUsd !== null && takerSellUsd !== null, 'taker volume'),
    value: (i) => imbalancePct[i],
    score: (i) => rankOf(imbalancePct, i, FUTURES_LOOKBACK),
  };
}

function onchainSeries(rows: readonly TransactionsDay[], period: OnchainPeriod): Series {
  const days = dailySeries(rows, (day) => !Object.values(day).includes(null), 'complete on-chain data');
  // The newest day is at most six days after a finished Friday, and the oldest week that can be needed ends five weeks before it.
  const { observations } = analyseTransactions(rows, period, 42);
  const score = (i: number) => {
    const day = observations[i - days.indexOf(observations[0].date)];
    return day && (day.score ?? day.unavailable.score!);
  };
  return { ...days, value: score, score };
}

/** Where the period that ends in one week lies in a series, and its score if the series allows one. */
function locate(name: InputName, series: Series, period: number, friday: string) {
  const window = windowOf(name, period, friday);
  /** Sessions or days up to the end of the period that haven't arrived. */
  const late = series.last ? Math.max(0, INPUTS[name].calendar(series.last, window.endDate).length - 1) : 0;
  const newest = series.last ? series.indexOf(late ? series.last : window.endDate) : -1;
  const score = !late && newest >= window.needed - 1 ? series.score(newest) : null;
  return { ...window, late, newest, score };
}

/** One input for the week that ends on a Friday. */
function read(name: InputName, series: Series, period: number, friday: string, { dataset, sources }: Stored<unknown>): Reading {
  const { title, data, per } = INPUTS[name];
  const { startDate, endDate, needed, late, newest, score } = locate(name, series, period, friday);
  const reading = (available: number, value: Metric, score: Metric) =>
    ({ startDate, endDate, history: { available, needed }, sources: series.last ? sources : [], value, score });
  if (typeof score === 'number') return reading(needed, series.value(newest)!, score);

  // Without a score, count what is there and find the newest gap.
  let cause: Reason | undefined;
  if (late) cause = unknown('not_arrived', `Still waiting for the ${data} of ${endDate}.`);
  else if (!series.last) cause = dataset ? unknown('demo_data', 'Only demo data is loaded, and it never mixes with real data.') : unknown('no_data', `No ${data} loaded.`);
  const value = cause ?? series.value(newest);
  let available = 0;
  if (series.last) {
    const why = series.faults(newest);
    for (let i = newest; i >= 0 && i > newest + late - needed; i--) {
      const fault = why(i);
      if (fault) cause ??= fault;
      else available++;
    }
  }
  // A complete history without a score has a period that nothing could be divided by, and the score says so.
  const reason =
    available === needed && score
      ? score
      : unknown(cause?.code ?? 'insufficient_history', `${title} history available for ${available} of ${needed} ${per}.${cause ? ` ${cause.detail}` : ''}`);
  return reading(available, value ?? reason, reason);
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
  const isComplete = (back: number) =>
    NAMES.every((name) => {
      const { score } = locate(name, series[name], periods[name], shift(friday, -7 * back));
      return score !== null && typeof checked(score) === 'number';
    });
  const shown = [0, 1, 2, 3, 4].find(isComplete) ?? 0;
  const week = (back: number) =>
    Object.fromEntries(NAMES.map((name) => [name, read(name, series[name], periods[name], shift(friday, -7 * back), stored[name])])) as Week;
  return {
    dataMode: 'real',
    ...compose(periods, shift(friday, -7 * shown), week(shown), week(shown + 1)),
    newestWeek: shown ? { weekEnding: friday, unavailable: indexOf(week(0)) as Reason } : null,
  };
}
