import type { Period } from './demand.ts';
import { combine, everyDay, fill, tooShort, totals, unknown, type Metric, type Range, type Reason } from './series.ts';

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

/** Worked out over the gauge period that ends on a day. Changes compare with the period just before it. */
export type MetricName =
  | 'periodBuyUsd'
  | 'periodSellUsd'
  | 'imbalancePct'
  | 'imbalanceChangePp'
  | 'openInterestBtc'
  | 'openInterestChangePct'
  | 'averageFundingPct';

export type Observation = FuturesDay &
  Record<MetricName, number | null> & {
    /** Why each null value above is missing. */
    unavailable: Partial<Record<InputName | MetricName, Reason>>;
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
} as const satisfies Partial<Record<InputName | MetricName, InputName>>;

export type Current = Record<keyof typeof DATED_BY, Reading> & { interpretation: string; fundingInterpretation: string };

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
 * Puts the two directions into one sentence, but only if both end on the same day. It leaves out
 * motives, because closing a position, hedging and arbitrage move these numbers too.
 */
export function interpret(imbalance: Reading, openInterestChange: Reading): string {
  const describe = ({ value }: Reading, up: string, down: string, flat: string) =>
    value === null ? null : value > 0 ? up : value < 0 ? down : flat;
  const side = describe(imbalance, 'Buyers were more aggressive', 'Selling pressure was stronger', 'Buying and selling were balanced');
  const exposure = describe(openInterestChange, 'open interest rose', 'exposure contracted', 'open interest was unchanged');
  if (side && exposure && imbalance.date === openInterestChange.date) return `${side} while ${exposure}.`;
  if (side) return `${side}.`;
  return exposure ? `${exposure[0].toUpperCase()}${exposure.slice(1)}.` : 'No reading available.';
}

/** Which side paid to keep its position. */
export function interpretFunding(averagePct: number | null, period: Period): string {
  if (averagePct === null) return 'Funding is unavailable.';
  if (averagePct === 0) return period === 1 ? 'Neither side paid the other.' : 'Funding averaged out to zero.';
  return `${averagePct > 0 ? 'Longs paid shorts' : 'Shorts paid longs'}${period === 1 ? '' : ' on average'}.`;
}

/**
 * Every UTC day from the first stored one to the last, with what takers bought and sold over the period that ends on
 * it, and by how much one side outweighs the other. The Bitcoin Demand Index needs no more than this.
 */
export function takerFlows(stored: readonly FuturesDay[], period: Period) {
  const days = everyDay(stored, { openInterestUsd: null, closeUsd: null, fundingRatePct: null, takerBuyUsd: null, takerSellUsd: null });
  const [periodBuyUsd, periodSellUsd] = (['takerBuyUsd', 'takerSellUsd'] as const).map((name) => totals(days, name, INPUTS[name], period));
  const imbalancePct = days.map(({ date }, i) =>
    combine(periodBuyUsd[i], periodSellUsd[i], (buys, sells) =>
      buys + sells > 0 ? (100 * (buys - sells)) / (buys + sells) : unknown('no_volume', `There was no taker volume up to ${date}.`),
    ),
  );
  return { days, flows: { periodBuyUsd, periodSellUsd, imbalancePct } };
}

/**
 * Every metric for every UTC day from the first stored one to the last. A day's values depend only on
 * that day and earlier ones.
 */
export function analyseFutures(
  stored: readonly FuturesDay[],
  period: Period,
): Pick<FuturesDemand, 'lastCompleteDate' | 'current' | 'observations'> {
  const { days, flows } = takerFlows(stored, period);
  const inputs = Object.keys(INPUTS) as InputName[];
  const series = {} as Record<InputName | MetricName, Metric[]>;
  const define = (name: InputName | MetricName, calculate: (index: number) => Metric) => {
    series[name] = days.map((_, i) => calculate(i));
  };

  for (const name of inputs) {
    define(name, (i) => days[i][name] ?? unknown('missing_input', `No ${INPUTS[name]} for ${days[i].date}.`));
  }
  Object.assign(series, flows);
  define('imbalanceChangePp', (i) =>
    i < 2 * period - 1
      ? tooShort(2 * period, i)
      : combine(series.imbalancePct[i], series.imbalancePct[i - period], (now, before) => now - before),
  );
  define('openInterestBtc', (i) =>
    combine(series.openInterestUsd[i], series.closeUsd[i], (usd, close) =>
      close > 0 ? usd / close : unknown('invalid_price', `The BTC price for ${days[i].date} is not above zero.`),
    ),
  );
  define('openInterestChangePct', (i) =>
    i < period
      ? tooShort(period + 1, i)
      : combine(series.openInterestBtc[i], series.openInterestBtc[i - period], (now, before) =>
          before > 0 ? (100 * (now - before)) / before : unknown('zero_open_interest', `Open interest was zero on ${days[i - period].date}.`),
        ),
  );
  series.averageFundingPct = totals(days, 'fundingRatePct', INPUTS.fundingRatePct, period).map((sum) => combine(sum, period, (rates, count) => rates / count));

  const names = Object.keys(series) as (InputName | MetricName)[];
  const observations = days.map(({ date }, i): Observation => fill({ date }, names, (name) => series[name][i]));

  const read = (name: keyof typeof DATED_BY): Reading => {
    const feed = DATED_BY[name];
    const t = days.findLastIndex((day) => day[feed] !== null);
    const metric = series[name][t] ?? unknown('missing_input', `No ${INPUTS[feed]} is loaded.`);
    const before = series[name][t - period];
    return {
      date: days[t]?.date ?? null,
      value: typeof metric === 'number' ? metric : null,
      previousDate: days[t - period]?.date ?? null,
      previous: typeof before === 'number' ? before : null,
      unavailable: typeof metric === 'number' ? null : metric,
    };
  };
  const readings = Object.fromEntries(
    (Object.keys(DATED_BY) as (keyof typeof DATED_BY)[]).map((name) => [name, read(name)]),
  ) as Record<keyof typeof DATED_BY, Reading>;

  return {
    lastCompleteDate: days.findLast((day) => inputs.every((name) => day[name] !== null))?.date ?? null,
    current: days.length
      ? {
          ...readings,
          interpretation: interpret(readings.imbalancePct, readings.openInterestChangePct),
          fundingInterpretation: interpretFunding(readings.averageFundingPct.value, period),
        }
      : null,
    observations,
  };
}

/** A day is due two hours after it ends, one hour after the daily import. */
export const expectedDate = (now: number): string => new Date(now - 26 * 3_600_000).toISOString().slice(0, 10);
