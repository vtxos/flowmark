import { combine, everyDay, fill, tooShort, totals, unknown, type Metric, type Range, type Reason } from './series.ts';

/**
 * The settings of the Transactional Demand Index. They are research assumptions, so every answer includes
 * them. Raise the version with each change.
 */
export const METHOD = {
  version: 1,
  /** Percent of the index, 100 together. */
  weights: { expenditure: 40, utilisation: 25, congestion: 25, volume: 10 },
  /** Each value is ranked against this many values just before it. */
  referenceDays: 365,
  /** What Bitcoin aims for. */
  blocksPerDay: 144,
};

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
  /** Confirmed ones, without the transaction in each block that pays the miner. */
  transactions: number | null;
  /** Average number of transactions waiting for a block. */
  pending: number | null;
  /** Everything these transactions sent, change included. */
  transferredSats: number | null;
  /** The share of the day that was measured, by the input that has least of it. Missing inputs don't count. */
  coverage: number | null;
}
export type InputName = Exclude<keyof TransactionsDay, 'date' | 'coverage'>;

const INPUTS: Record<InputName, string> = {
  feesSats: 'fee data',
  blocks: 'block data',
  transactions: 'transaction data',
  pending: 'pending transaction data',
  transferredSats: 'transfer data',
};

const UNITS = {
  expenditure: 'BTC per block',
  utilisation: 'transactions per block',
  congestion: 'days of equivalent throughput',
  volume: 'BTC per day',
};
/** The measures that make up the index. */
export type ComponentName = keyof typeof UNITS;
const COMPONENTS = Object.keys(UNITS) as ComponentName[];

/** Worked out over the gauge period that ends on a day. */
export type MetricName = ComponentName | 'blockRatioPct' | 'score' | 'momentum';

export type Observation = TransactionsDay &
  Record<MetricName, number | null> & {
    /** Why each null value above is missing. */
    unavailable: Partial<Record<InputName | MetricName, Reason>>;
  };

const PARTS = ['value', 'percentile', 'points', 'pointsChange'] as const;
type Part = (typeof PARTS)[number];
/**
 * One measure: its value, its rank from 0 to 100, percentile × weight as points of the index, and how
 * those changed since the period before. Over all measures the points add up to the score, and their
 * changes to the momentum.
 */
export type Component = { name: ComponentName; unit: string; weight: number } & Record<Part, number | null> & {
    unavailable: Partial<Record<Part, Reason>>;
  };

/** The index for one period. */
export interface Reading {
  startDate: string;
  endDate: string;
  score: number | null;
  label: string | null;
  /** Change in the score since the period before, in index points. */
  momentum: number | null;
  components: Component[];
  /** The measure whose points changed most, unless nothing changed. */
  largestDriver: ComponentName | null;
  /** For comparison only. The score doesn't use it. */
  blockProduction: { actual: number | null; expected: number; ratioPct: number | null };
  unavailable: Observation['unavailable'];
}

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
  /** The newest UTC day with all five inputs. */
  lastCompleteDate: string | null;
  coverage: InputCoverage[];
  /** Ends on the last complete day, or on the newest one if none is complete. */
  current: Reading | null;
  /** The period just before the current one, ranked against its own year. */
  previous: Reading | null;
  /** One per UTC day, oldest first. */
  observations: Observation[];
}

const SATS = 1e8;

/** How many numbers of an ascending list are lower than this one. */
function countLower(sorted: readonly number[], number: number): number {
  let from = 0;
  let to = sorted.length;
  while (from < to) {
    const middle = (from + to) >> 1;
    if (sorted[middle] < number) from = middle + 1;
    else to = middle;
  }
  return from;
}

/**
 * The index and its measures for every UTC day from the first stored one to the last, of which it returns
 * the newest `shown`. A day's values depend only on that day and earlier ones.
 */
export function analyseTransactions(
  stored: readonly TransactionsDay[],
  period: Period,
  shown = Infinity,
): Pick<TransactionalDemand, 'lastCompleteDate' | 'current' | 'previous' | 'observations'> {
  const days = everyDay(stored, { feesSats: null, blocks: null, transactions: null, pending: null, transferredSats: null, coverage: null });
  const { weights, referenceDays, blocksPerDay } = METHOD;
  const each = (calculate: (i: number) => Metric) => days.map((_, i) => calculate(i));
  const sums = (name: InputName) => totals(days, name, INPUTS[name], period);

  const [blocks, transactions] = [sums('blocks'), sums('transactions')];
  // Whole numbers are divided only once, so that equal ratios are equal numbers and count as tied.
  const per = (count: Metric[], unit: number, amount: Metric[], code: Reason['code'], what: string) =>
    each((i) => combine(amount[i], count[i], (a, n) => (n > 0 ? a / (n * unit) : unknown(code, `There were no ${what} in the period to ${days[i].date}.`))));
  const values: Record<ComponentName, Metric[]> = {
    expenditure: per(blocks, SATS, sums('feesSats'), 'no_blocks', 'blocks'),
    utilisation: per(blocks, 1, transactions, 'no_blocks', 'blocks'),
    // Average backlog / average transactions a day. Both averages divide by the period, which cancels out.
    congestion: per(transactions, 1, sums('pending'), 'no_transactions', 'confirmed transactions'),
    volume: sums('transferredSats').map((sats) => combine(sats, period * SATS, (a, n) => a / n)),
  };

  const inputs = Object.keys(INPUTS) as InputName[];
  const complete = days.findLastIndex((day) => inputs.every((name) => day[name] !== null));
  /** The day of the current reading. */
  const t = complete < 0 ? days.length - 1 : complete;
  /** The first day with a whole period and 365 earlier ones. */
  const firstRanked = period - 1 + referenceDays;
  /** The first day whose rank anyone asks for: every day shown and both readings are compared with the period before. */
  const firstAsked = Math.max(0, Math.min(days.length - shown, t - period) - period);
  /** How many of the 365 values before each one are lower, from `firstAsked` on. Ties count half. */
  const rank = (metrics: readonly Metric[]) => {
    const start = Math.max(firstAsked, firstRanked);
    // Those 365 in ascending order. Comparing with each of them every day would be slow.
    const before = [...new Float64Array(metrics.slice(start - referenceDays, start).filter((metric) => typeof metric === 'number')).sort()];
    const ranks: Metric[] = [];
    for (let i = firstAsked; i < days.length; i++) {
      if (i > start) {
        const [outdated, newest] = [metrics[i - 1 - referenceDays], metrics[i - 1]];
        if (typeof outdated === 'number') before.splice(countLower(before, outdated), 1);
        if (typeof newest === 'number') before.splice(countLower(before, newest), 0, newest);
      }
      const metric = metrics[i];
      const missing = referenceDays - before.length;
      if (i < firstRanked) ranks[i] = tooShort(firstRanked + 1, i);
      else if (typeof metric !== 'number') ranks[i] = metric;
      else if (missing) {
        const { code, detail } = metrics.slice(i - referenceDays, i).find((m) => typeof m !== 'number') as Reason;
        ranks[i] = unknown(code, `Needs the ${referenceDays} values before it, and ${missing} of them ${missing === 1 ? 'is' : 'are'} missing. ${detail}`);
      } else {
        const lower = countLower(before, metric);
        let tied = 0;
        while (before[lower + tied] === metric) tied++;
        ranks[i] = lower + tied / 2;
      }
    }
    return ranks;
  };
  const ranks = Object.fromEntries(COMPONENTS.map((name) => [name, rank(values[name])])) as Record<ComponentName, Metric[]>;
  // Weights and ranks are whole or half numbers, so this sum is exact. Dividing only at the end keeps a score
  // on the right side of a label's border.
  const weighted = (i: number) => COMPONENTS.reduce<Metric>((sum, name) => combine(sum, ranks[name][i], (a, b) => a + weights[name] * b), 0);
  const share = (metric: Metric, factor: number) => combine(metric, factor, (a, b) => (a * b) / referenceDays);
  const change = (metric: (i: number) => Metric, i: number) =>
    i < firstRanked + period ? tooShort(firstRanked + period + 1, i) : combine(metric(i), metric(i - period), (now, before) => now - before);

  const metrics: Record<MetricName, (i: number) => Metric> = {
    expenditure: (i) => values.expenditure[i],
    utilisation: (i) => values.utilisation[i],
    congestion: (i) => values.congestion[i],
    volume: (i) => values.volume[i],
    blockRatioPct: (i) => combine(blocks[i], blocksPerDay * period, (actual, expected) => (100 * actual) / expected),
    score: (i) => share(weighted(i), 1),
    momentum: (i) => share(change(weighted, i), 1),
  };
  const names = [...inputs, ...(Object.keys(metrics) as MetricName[])];
  const observe = (i: number): Observation => {
    const day = days[i];
    return fill({ date: day.date, coverage: day.coverage }, names, (name) =>
      name in INPUTS ? (day[name as InputName] ?? unknown('missing_input', `No ${INPUTS[name as InputName]} for ${day.date}.`)) : metrics[name as MetricName](i),
    );
  };

  const read = (i: number): Reading => {
    const { date: endDate, score, momentum, blockRatioPct, unavailable } = observe(i);
    const components = COMPONENTS.map((name): Component => {
      const [weight, rank] = [weights[name], ranks[name]];
      const parts = { value: values[name][i], percentile: share(rank[i], 100), points: share(rank[i], weight), pointsChange: share(change((j) => rank[j], i), weight) };
      return fill({ name, unit: UNITS[name], weight }, PARTS, (part) => parts[part]);
    });
    const driver = components.reduce((a, b) => (Math.abs(b.pointsChange ?? 0) > Math.abs(a.pointsChange ?? 0) ? b : a));
    const actual = blocks[i];
    return {
      startDate: new Date(Date.parse(endDate) - (period - 1) * 86_400_000).toISOString().slice(0, 10),
      endDate,
      score,
      label: score === null ? null : labelOf(score),
      momentum,
      components,
      largestDriver: momentum !== null && driver.pointsChange ? driver.name : null,
      blockProduction: { actual: typeof actual === 'number' ? actual : null, expected: blocksPerDay * period, ratioPct: blockRatioPct },
      unavailable,
    };
  };
  return {
    lastCompleteDate: days[complete]?.date ?? null,
    current: t < 0 ? null : read(t),
    previous: t < period ? null : read(t - period),
    observations: days.map((_, i) => i).slice(-shown).map(observe),
  };
}

/** A day is due four hours after it ends, one hour after the daily import. */
export const expectedDate = (now: number): string => new Date(now - 28 * 3_600_000).toISOString().slice(0, 10);
