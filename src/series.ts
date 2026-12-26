// What the calculations share: chart ranges, sums over a period, ranks, medians, deviations, and why a value is missing.
import { calendarDays } from './calendar.ts';

/** Calendar days in each chart range. */
export const RANGES = { '1M': 30, '3M': 90, '6M': 180, '1Y': 365 } as const;
export type Range = keyof typeof RANGES;

/** How many days before it a day is compared with, for the inputs that have a value every day. */
export const LOOKBACK_DAYS = 365;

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
    | 'one_sided'
    | 'invalid_price'
    | 'zero_open_interest'
    | 'no_blocks'
    | 'no_fees'
    | 'zero_median'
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
export const NOT_FINITE = unknown('not_finite', 'The calculation gives no finite number.');
export const tooShort = (needed: number, index: number): Reason =>
  unknown('insufficient_history', `Needs ${needed} days, and only ${index + 1} ${index ? 'are' : 'is'} available up to this day.`);
export const tooFew = (least: number, count: number, what: string): Reason =>
  unknown('insufficient_history', `Needs at least ${least} of the ${LOOKBACK_DAYS} earlier ${what}, and only ${count} ${count === 1 ? 'is' : 'are'} available.`);

/** Calculates with two metrics, or passes on why one of them is missing. */
export const combine = (a: Metric, b: Metric, calculate: (a: number, b: number) => Metric): Metric =>
  typeof a !== 'number' ? a : typeof b !== 'number' ? b : calculate(a, b);

// The daily calculations go through years of days for one answer. There, NaN stands for a missing number, since everything worked
// out from it is NaN as well, and the reason is only looked up for the days that are shown.
export const isMissing = (value: number | undefined): boolean => !Number.isFinite(value);
/** A result that isn't a finite number counts as missing. */
export const finite = (value: number): number => (Number.isFinite(value) ? value : NaN);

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

/** How many of the first `count` numbers of an ascending list are lower than this one. */
function countLower(sorted: Float64Array, count: number, number: number): number {
  let from = 0;
  let to = count;
  while (from < to) {
    const middle = (from + to) >> 1;
    if (sorted[middle] < number) from = middle + 1;
    else to = middle;
  }
  return from;
}

/**
 * The median of the known values among the `LOOKBACK_DAYS` before a day. It moves on a day at a time: one ascending list takes in the
 * newest value and lets go of the oldest, as sorting for every day would be slow.
 */
export function trailingMedian(values: Float64Array, least: number) {
  const sorted = new Float64Array(LOOKBACK_DAYS + 1);
  let count = 0;
  return {
    count: () => count,
    value: () => (count < least ? NaN : (sorted[(count - 1) >> 1] + sorted[count >> 1]) / 2),
    /** Adds the value of day `i`, for the days after it. */
    add(i: number) {
      if (!Number.isNaN(values[i])) {
        const at = countLower(sorted, count, values[i]);
        sorted.copyWithin(at + 1, at, count++);
        sorted[at] = values[i];
      }
      if (i >= LOOKBACK_DAYS && !Number.isNaN(values[i - LOOKBACK_DAYS])) {
        const at = countLower(sorted, count, values[i - LOOKBACK_DAYS]);
        sorted.copyWithin(at, at + 1, count--);
      }
    },
  };
}

/**
 * The population standard deviation of the known values among the `LOOKBACK_DAYS` before a day, moving on a day at a time. Going through
 * all of them for every day would take most of the CPU time that an answer may use. So there are two pieces, before and after a fixed
 * date, and only their sizes, means and squared distances from the mean are put together. Such a date comes every `LOOKBACK_DAYS`. As
 * they are always the same dates, the result doesn't depend on how many older days were read.
 */
export function trailingDeviation(values: Float64Array, firstDate: string, least: number) {
  /** Which day comes next, counted from the last fixed date. */
  let next = (Date.parse(firstDate) / 86_400_000) % LOOKBACK_DAYS;
  /** The piece since that date, and the one before it from each of its days on. */
  let [size, mean, squares] = [0, 0, 0];
  const [sizes, means, allSquares] = [new Float64Array(LOOKBACK_DAYS), new Float64Array(LOOKBACK_DAYS), new Float64Array(LOOKBACK_DAYS)];
  const include = (value: number) => {
    if (Number.isNaN(value)) return;
    const distance = value - mean;
    mean += distance / ++size;
    squares += distance * (value - mean);
  };
  const count = () => size + sizes[next];
  return {
    count,
    /** Exactly zero if all values are equal. */
    value() {
      const all = count();
      if (all < least) return NaN;
      const distance = mean - means[next];
      return Math.sqrt((squares + allSquares[next] + (distance * distance * size * sizes[next]) / all) / all);
    },
    /** Adds the value of day `i`, for the days after it. */
    add(i: number) {
      include(values[i]);
      if (++next < LOOKBACK_DAYS) return;
      size = mean = squares = 0;
      while (next--) {
        const day = i + 1 - LOOKBACK_DAYS + next;
        if (day >= 0) include(values[day]);
        sizes[next] = size;
        means[next] = mean;
        allSquares[next] = squares;
      }
      next = size = mean = squares = 0;
    },
  };
}

/**
 * The adjusted readings of all days, to rank each among those of the `LOOKBACK_DAYS` before it, of which it needs at least `least`. A
 * reading is provisional if it isn't calibrated with a full history, and its rank also if any of the readings it is compared with is
 * missing or provisional.
 */
export function ranksOf(readings: Float64Array, isCalibrated: readonly boolean[], least: number) {
  /** How many readings come before each day, and how many calibrated ones. */
  const [before, calibrated] = [new Int32Array(readings.length + 1), new Int32Array(readings.length + 1)];
  for (let i = 0; i < readings.length; i++) {
    const isKnown = !Number.isNaN(readings[i]);
    before[i + 1] = before[i] + (isKnown ? 1 : 0);
    calibrated[i + 1] = calibrated[i] + (isKnown && isCalibrated[i] ? 1 : 0);
  }
  /** The day can also be one that hasn't arrived yet. */
  const at = (day: number) => Math.max(0, Math.min(day, readings.length));
  const countIn = (counts: Int32Array, i: number) => counts[at(i)] - counts[at(i - LOOKBACK_DAYS)];
  const count = (i: number) => countIn(before, i);
  /** Those that are known already, as the change of a score needs an earlier one again. */
  const ranks = new Array<number>(readings.length);
  const rank = (i: number): number => {
    const reading = readings[i];
    if (isMissing(reading) || count(i) < least) return NaN;
    let [lower, tied] = [0, 0];
    // A missing reading is neither lower nor equal.
    for (let j = Math.max(0, i - LOOKBACK_DAYS); j < i; j++) {
      if (readings[j] < reading) lower++;
      else if (readings[j] === reading) tied++;
    }
    return (100 * (lower + 0.5 * tied)) / count(i);
  };
  return {
    count,
    rank: (i: number): number => (ranks[i] ??= rank(i)),
    isReadingProvisional: (i: number) => !isMissing(readings[i]) && !isCalibrated[i],
    isRankProvisional: (i: number) => !isMissing(readings[i]) && count(i) >= least && (!isCalibrated[i] || countIn(calibrated, i) < LOOKBACK_DAYS),
  };
}

/** Whether a size is zero, or so small that it only comes from rounding. */
export const isFlat = (size: number): boolean => size < 1e-9;
/**
 * How far a distance from normal moves a multiplier away from 1. It counts by how large it is next to its usual size, and
 * levels off at `weight`, so that no extreme day takes over. Without any usual size it doesn't count.
 */
export const adjustmentOf = (weight: number, distance: number, deviation: number): number =>
  isFlat(deviation) && !Number.isNaN(distance) ? 0 : weight * Math.tanh(distance / deviation);
export const noVariation = (what: string): Reason => unknown('no_variation', `${what} was the same on all earlier days, so it doesn’t adjust the reading.`);

/** What two adjustments do to a reading, in one sentence. */
export function describeAdjustments([first, a]: [text: string, adjustment: number], [second, b]: [text: string, adjustment: number]): string {
  const isMixed = a * b < 0;
  const effect = isFlat(Math.abs(a + b)) ? 'leaving the reading unchanged' : `${a + b > 0 ? 'strengthening' : 'weakening'} the reading`;
  return `${first} ${isMixed ? 'but' : 'and'} ${second}, ${isMixed ? 'on balance ' : ''}${effect}.`;
}

/** One entry per UTC day from the first stored one to the last, so that a missing day stays a gap. */
export function everyDay<Day extends { date: string }>(stored: readonly Day[], gap: Omit<Day, 'date'>): readonly Day[] {
  if (!stored.length) return stored;
  // Nearly always there is one row for every day in the right order, and then there is nothing to do.
  const isAscending = stored.every(({ date }, i) => !i || stored[i - 1].date < date);
  const span = Date.parse(stored[stored.length - 1].date) - Date.parse(stored[0].date);
  if (isAscending && span === (stored.length - 1) * 86_400_000) return stored;
  const byDate = new Map(stored.map((day) => [day.date, day]));
  const dates = [...byDate.keys()].sort();
  return calendarDays(dates[0], dates[dates.length - 1]).map((date) => byDate.get(date) ?? ({ ...gap, date } as Day));
}

/** One input of every day. A number that can't be right counts as missing. */
export function column<Name extends string>(days: readonly Record<Name, number | null>[], name: Name, lowest = 0): Float64Array {
  const values = new Float64Array(days.length);
  for (let i = 0; i < days.length; i++) {
    const value = days[i][name];
    values[i] = value !== null && value >= lowest ? finite(value) : NaN;
  }
  return values;
}

/** One column for each name, still empty. */
export const columns = <Name extends string>(names: readonly Name[], count: number) =>
  Object.fromEntries(names.map((name) => [name, new Float64Array(count)])) as Record<Name, Float64Array>;

/** Adds up an input over the `period` days that end on a day. A single missing day leaves the sum unknown. */
export function totalOf(values: Float64Array, i: number, period: number): number {
  if (i < period - 1) return NaN;
  let sum = 0;
  for (let j = i - period + 1; j <= i; j++) sum += values[j];
  return finite(sum);
}
export function whyNoTotal(days: readonly { date: string }[], values: Float64Array, label: string, i: number, period: number): Reason {
  if (i < period - 1) return tooShort(period, i);
  const dates = days.slice(i - period + 1, i + 1).filter((_, k) => isMissing(values[i - period + 1 + k])).map((day) => day.date);
  return dates.length ? unknown('missing_input', `No ${label} for ${dates.length > 3 ? `${dates.length} of these ${period} days` : dates.join(', ')}.`) : NOT_FINITE;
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
