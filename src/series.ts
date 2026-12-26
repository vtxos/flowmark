// What the calculations share: chart ranges, sums over a period, ranks, deviations, and why a value is missing.
import { calendarDays } from './calendar.ts';

/** Calendar days in each chart range. */
export const RANGES = { '1M': 30, '3M': 90, '6M': 180, '1Y': 365 } as const;
export type Range = keyof typeof RANGES;

export interface Reason {
  code:
    | 'insufficient_history'
    | 'missing_report'
    | 'coverage_changed'
    | 'zero_opening_balance'
    | 'no_variation'
    | 'not_finite'
    | 'missing_usd_flow'
    | 'missing_input'
    | 'no_volume'
    | 'invalid_price'
    | 'zero_open_interest'
    | 'no_blocks'
    | 'no_transactions'
    | 'no_data'
    | 'demo_data'
    | 'not_arrived'
    | 'invalid_score'
    | 'missing_score';
  detail: string;
}

/** A value, or why there is none. */
export type Metric = number | Reason;
export const unknown = (code: Reason['code'], detail: string): Reason => ({ code, detail });
export const tooShort = (needed: number, index: number): Reason =>
  unknown('insufficient_history', `Needs ${needed} days, and only ${index + 1} ${index ? 'are' : 'is'} available up to this day.`);

/** Calculates with two metrics, or passes on why one of them is missing. */
export const combine = (a: Metric, b: Metric, calculate: (a: number, b: number) => Metric): Metric =>
  typeof a !== 'number' ? a : typeof b !== 'number' ? b : calculate(a, b);

/** How a value ranks among others, or a range of them, from 0 below all of them to 100 above them all. Ties count half. */
export function rankAmong(value: number, others: readonly number[], from = 0, to = others.length): number {
  let [lower, tied] = [0, 0];
  for (let i = from; i < to; i++) {
    if (others[i] < value) lower++;
    else if (others[i] === value) tied++;
  }
  return (100 * (lower + 0.5 * tied)) / (to - from);
}

/**
 * The population standard deviation of a range of values. Measuring from the first one keeps it exact far away from zero,
 * and gives exactly zero if all are equal.
 */
export function deviationOf(values: readonly number[], from = 0, to = values.length): number {
  const first = values[from];
  let sum = 0;
  let squares = 0;
  for (let i = from; i < to; i++) sum += values[i] - first;
  const mean = sum / (to - from);
  for (let i = from; i < to; i++) squares += (values[i] - first - mean) ** 2;
  return Math.sqrt(squares / (to - from));
}

/** Earlier values that a rank needs at least: 80% of a full history. With fewer than all of them, it is provisional. */
export const leastOf = (full: number): number => Math.ceil((4 * full) / 5);

/** One entry per UTC day from the first stored one to the last, so that a missing day stays a gap. */
export function everyDay<Day extends { date: string }>(stored: readonly Day[], gap: Omit<Day, 'date'>): Day[] {
  if (!stored.length) return [];
  const byDate = new Map(stored.map((day) => [day.date, day]));
  const dates = [...byDate.keys()].sort();
  const [first, last] = [dates[0], dates[dates.length - 1]];
  // Nearly always there is a row for every day, and then no date has to be made.
  const isGapless = Date.parse(last) - Date.parse(first) === (dates.length - 1) * 86_400_000;
  return (isGapless ? dates : calendarDays(first, last)).map((date) => byDate.get(date) ?? ({ ...gap, date } as Day));
}

/** Adds up an input over the `period` days that end on each day. A single missing day leaves the sum unknown. */
export function totals<Name extends string>(
  days: readonly (Record<Name, number | null> & { date: string })[],
  name: Name,
  label: string,
  period: number,
): Metric[] {
  const values = days.map((day) => day[name]);
  return values.map((_, i) => {
    if (i < period - 1) return tooShort(period, i);
    let sum = 0;
    let gaps = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const value = values[j];
      if (value === null) gaps++;
      else sum += value;
    }
    if (!gaps) return sum;
    const dates = days.slice(i - period + 1, i + 1).filter((day) => day[name] === null).map((day) => day.date);
    return unknown('missing_input', `No ${label} for ${gaps > 3 ? `${gaps} of these ${period} days` : dates.join(', ')}.`);
  });
}

/** Adds every metric to `row` as a number or null, and under `unavailable` why each null is missing. */
export function fill<Row extends object, Name extends string>(row: Row, names: readonly Name[], metric: (name: Name) => Metric) {
  const filled = row as Row & Record<Name, number | null> & { unavailable: Partial<Record<Name, Reason>> };
  const unavailable: Partial<Record<Name, Reason>> = {};
  for (const name of names) {
    const found = metric(name);
    if (typeof found !== 'number') unavailable[name] = found;
    (filled as Record<Name, number | null>)[name] = typeof found === 'number' ? found : null;
  }
  filled.unavailable = unavailable;
  return filled;
}
