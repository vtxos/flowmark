import { tradingSessions } from './calendar.ts';
import { deviationOf, fill, leastOf, rankAmong, type Reason } from './series.ts';

/** How many sessions each volatility and percentile looks back. */
export const LOOKBACK = 252;
/** Trading sessions a demand rate can span. */
export const PERIODS = [1, 5, 20] as const;
export type Period = (typeof PERIODS)[number];

/**
 * How momentum adjusts a demand rate. The weight and the least numbers of earlier values are modelling assumptions, so
 * every answer includes them. Raise the version with each change. Version 1 showed the plain rate.
 */
export const METHOD = {
  version: 2,
  /** How far the multiplier can get from 1. */
  momentumWeight: 0.5,
  lookback: LOOKBACK,
  leastForVolatility: 30,
  leastForPercentile: leastOf(LOOKBACK),
};

const SATS_PER_BTC = 100_000_000;

export interface FundRecord {
  date: string;
  fundId: string;
  /** `missing`: expected but not reported. `closed`: the fund has stopped and is no longer expected. */
  status: 'reported' | 'missing' | 'closed';
  /** Closing balance in satoshis. Null unless reported. */
  closingSats: number | null;
  source: string;
}

/** One trading session's records, added up by `SESSION_ROWS`. The lists stay JSON text until they are needed. */
export interface SessionRow {
  date: string;
  /** Sum of the reported closing balances, in satoshis. */
  sats: number | null;
  /** The funds that reported, sorted. */
  funds: string;
  /** Their closing balances in satoshis, by fund. */
  balances: string;
  /** The status of every other fund with a record. */
  others: string;
  sources: string;
}

const METRICS = [
  'totalHoldingsBtc',
  'estimatedDailyChangeBtc',
  'estimatedNetFlowBtc',
  'demandRatePct',
  'previousDemandRatePct',
  'momentumPp',
  'volatilityPp',
  'multiplier',
  'adjustedRatePct',
  'adjustedPercentile',
  'percentile',
  'dailyFlowUsd',
  'periodFlowUsd',
] as const;
export type MetricName = (typeof METRICS)[number];

export interface Coverage {
  /** Complete when every expected fund reported a closing balance. */
  status: 'complete' | 'incomplete';
  reported: number;
  missing: string[];
  added: string[];
  closed: string[];
}

export type Observation = Record<MetricName, number | null> & {
  date: string;
  sources: string[];
  coverage: Coverage;
  /** How many earlier rates the percentile is ranked against. With fewer than `LOOKBACK`, it is provisional. */
  earlierRates: number;
  /** How many earlier momentum values the volatility comes from, `LOOKBACK` at most. */
  earlierMomentum: number;
  /** How many earlier adjusted readings the adjusted percentile is ranked against, `LOOKBACK` at most. */
  earlierAdjusted: number;
  /** Which of these two lack a part of their history, or build on values that do. */
  provisional: ('adjustedRatePct' | 'adjustedPercentile')[];
  /** Why the multiplier is 1 whatever the momentum is. Usually null. */
  fallback: Reason | null;
  /** Why each null metric has no value. */
  unavailable: Partial<Record<MetricName, Reason>>;
};

export interface FundContribution {
  fundId: string;
  openingBtc: number | null;
  closingBtc: number;
  estimatedChangeBtc: number | null;
  /** Percentage points of the demand rate. All funds together add up to it. */
  contributionPp: number | null;
}

/** Whether the net change was widespread or came from a few funds. */
export interface Concentration {
  /** Funds that moved in the same direction as the total. */
  fundCount: number;
  /** The one or two that moved most in that direction, largest first. */
  topFunds: string[];
  /** Their share of all the change in that direction. */
  topSharePct: number;
}

export type Current = Observation & {
  interpretation: string;
  /** Largest contribution first, whatever its direction. */
  funds: FundContribution[];
  /** Null when the demand rate is unavailable or zero. */
  concentration: Concentration | null;
};

/** Response body of GET /api/v1/etf-demand. */
export interface EtfDemand {
  period: Period;
  method: typeof METHOD;
  isSynthetic: boolean;
  usdSources: { name: string; url: string }[];
  /** The latest complete session, which can be earlier than the last observation. */
  current: Current | null;
  /** Oldest first. */
  observations: Observation[];
}

export const isSynthetic = (source: string) => /^synthetic/i.test(source);

type Metric = { value: number } | { value: null; reason: Reason };
const known = (value: number): Metric => (Number.isFinite(value) ? { value } : unknown('not_finite', 'The calculation gives no finite number.'));
const unknown = (code: Reason['code'], detail: string): Metric => ({ value: null, reason: { code, detail } });
const tooShort = (needed: number, index: number) =>
  unknown('insufficient_history', `Needs ${needed} closes, and only ${index + 1} ${index ? 'are' : 'is'} available up to this session.`);
const tooFew = (needed: number, count: number, what: string) =>
  unknown('insufficient_history', `Needs at least ${needed} of the ${LOOKBACK} earlier ${what}, and only ${count} ${count === 1 ? 'is' : 'are'} available.`);
const NO_VARIATION: Reason = { code: 'no_variation', detail: 'Past momentum had no variation, so the multiplier stays at 1.' };
/** A metric as the shared calculations write it. */
export const plain = (metric: Metric): number | Reason => (metric.value === null ? metric.reason : metric.value);
const inBtc = (sats: Metric): Metric => (sats.value === null ? sats : known(sats.value / SATS_PER_BTC));

/** One trading session's close. The first four are those of its `SessionRow`. */
interface Close extends Pick<SessionRow, 'date' | 'funds' | 'balances' | 'sources'> {
  total: Metric;
  coverage: Coverage;
}

const NO_RECORDS: Omit<SessionRow, 'date'> = { sats: null, funds: '[]', balances: '{}', others: '{}', sources: '[]' };

/**
 * One close per trading session, including sessions nobody reported. A fund is expected from its
 * first record until it is marked closed, so a gap in between counts as a missing report.
 */
function closesFrom(rows: readonly SessionRow[]): Close[] {
  if (!rows.length) return [];
  const byDate = new Map(rows.map((row) => [row.date, row]));
  let expected: string[] = [];
  let usual = '[]'; // `expected` as the database writes it.

  return tradingSessions(rows[0].date, rows[rows.length - 1].date).map((date, i) => {
    const { sats, funds, balances, others, sources } = byDate.get(date) ?? NO_RECORDS;
    let reported = expected;
    let missing: string[] = [];
    let added: string[] = [];
    let closed: string[] = [];
    // Nearly every session has exactly the expected funds, so only the rest take any work.
    if (funds !== usual || others !== '{}') {
      reported = JSON.parse(funds);
      const status: Record<string, FundRecord['status']> = JSON.parse(others);
      const late = Object.keys(status).filter((id) => status[id] === 'missing');
      closed = expected.filter((id) => status[id] === 'closed');
      added = [...reported, ...late].filter((id) => !expected.includes(id)).sort();
      expected = [...expected.filter((id) => !closed.includes(id)), ...added].sort();
      missing = expected.filter((id) => !reported.includes(id));
      usual = JSON.stringify(expected);
    }
    const isComplete = reported.length > 0 && !missing.length;
    return {
      date,
      funds,
      balances,
      sources,
      total: isComplete
        ? known(sats!)
        : unknown(
            'missing_report',
            reported.length ? `${missing.join(', ')} did not report a closing balance on ${date}.` : `No fund reported a closing balance on ${date}.`,
          ),
      coverage: {
        status: isComplete ? 'complete' : 'incomplete',
        reported: reported.length,
        missing,
        added: i ? added : [], // The first session is the starting point, not a change.
        closed,
      },
    };
  });
}

/** Change in total holdings between two closes, provided both cover the same funds. */
function change(opening: Close, closing: Close): Metric {
  if (opening.total.value === null) return opening.total;
  if (closing.total.value === null) return closing.total;
  if (opening.funds !== closing.funds) {
    const [before, after]: string[][] = [JSON.parse(opening.funds), JSON.parse(closing.funds)];
    const added = after.filter((id) => !before.includes(id));
    const closed = before.filter((id) => !after.includes(id));
    const changes = [added.length && `added ${added.join(', ')}`, closed.length && `closed ${closed.join(', ')}`];
    return unknown(
      'coverage_changed',
      `The funds covered changed between ${opening.date} and ${closing.date}: ${changes.filter(Boolean).join('; ')}.`,
    );
  }
  return known(closing.total.value - opening.total.value);
}

/** The change in total holdings over the `span` sessions up to each close. */
const changesOver = (closes: readonly Close[], span: number) =>
  closes.map((close, i) => (i < span ? tooShort(span + 1, i) : change(closes[i - span], close)));

/** The demand rate at each close: its change over the period, in percent of the holdings the period opened with. */
const ratesFrom = (closes: readonly Close[], changes: readonly Metric[], period: Period) =>
  changes.map((flow, i): Metric => {
    if (flow.value === null) return flow;
    const opening = closes[i - period];
    if (!opening.total.value) return unknown('zero_opening_balance', `Total holdings were zero on ${opening.date}.`);
    // Dividing first keeps equal ratios exactly equal, which ties and unchanged rates rely on.
    return known((flow.value / opening.total.value) * 100);
  });

/**
 * Finds what the value at position `i` is compared with: the known ones among the `LOOKBACK` before it, as far back as the
 * covered funds stay the same. The position can also be that of a session that hasn't arrived yet.
 */
function earlierValues(closes: readonly Close[], values: readonly { value: number | null }[]) {
  const found: number[] = [];
  /** How many of them come before each session, and how many of those before the last change of funds. */
  const [before, outdated]: number[][] = [[], []];
  let funds: string | undefined;
  let changed = 0;
  closes.forEach((close, i) => {
    if (close.total.value !== null && close.funds !== funds) {
      funds = close.funds;
      changed = found.length;
    }
    before.push(found.length);
    outdated.push(changed);
    const { value } = values[i];
    if (value !== null) found.push(value);
  });
  before.push(found.length);
  outdated.push(changed);
  const at = (i: number) => Math.max(0, Math.min(i, closes.length));
  const from = (i: number) => Math.max(outdated[at(i)], before[at(i - LOOKBACK)]);
  const to = (i: number) => before[at(i)];
  return { found, from, to, count: (i: number) => to(i) - from(i) };
}

/** The rank of the value at position `i` among the earlier ones, if there are enough of them. */
function rankOf(metric: Metric, earlier: ReturnType<typeof earlierValues>, i: number, what: string): Metric {
  if (metric.value === null) return metric;
  const least = METHOD.leastForPercentile;
  const count = earlier.count(i);
  return count < least ? tooFew(least, count, what) : known(rankAmong(metric.value, earlier.found, earlier.from(i), earlier.to(i)));
}

/**
 * What a demand rate is multiplied by. Momentum in the same direction strengthens it, and momentum against it softens it.
 * It counts by how large it is next to its usual changes, and levels off, so that no extreme session takes over.
 */
export const multiplierOf = (rate: number, momentum: number, volatility: number): number =>
  volatility === 0 ? 1 : 1 + METHOD.momentumWeight * Math.tanh((Math.sign(rate) * momentum) / volatility);

/**
 * The demand rate at every close and what momentum makes of it, which the gauge shows and the Bitcoin Demand Index ranks.
 * What it tells about a session depends only on that close and earlier ones.
 */
export function demandReadings(rows: readonly SessionRow[], period: Period) {
  const closes = closesFrom(rows);
  const netFlows = changesOver(closes, period);
  const rates = ratesFrom(closes, netFlows, period);
  const previousRates = rates.map((_, i) => (i < 2 * period ? tooShort(2 * period + 1, i) : rates[i - period]));
  const momentum = rates.map((rate, i): Metric => {
    const previous = previousRates[i];
    if (previous.value === null) return previous;
    return rate.value === null ? rate : known(rate.value - previous.value);
  });

  const earlierMomentum = earlierValues(closes, momentum);
  const volatility = closes.map((_, i) => {
    const least = METHOD.leastForVolatility;
    const count = earlierMomentum.count(i);
    return count < least ? tooFew(least, count, 'momentum values') : known(deviationOf(earlierMomentum.found, earlierMomentum.from(i), earlierMomentum.to(i)));
  });
  const multipliers = momentum.map((change, i): Metric => {
    if (change.value === null) return change;
    const usual = volatility[i];
    return usual.value === null ? usual : known(multiplierOf(rates[i].value!, change.value, usual.value));
  });
  const adjusted = multipliers.map((multiplier, i): Metric => (multiplier.value === null ? multiplier : known(rates[i].value! * multiplier.value)));

  const earlierAdjusted = earlierValues(closes, adjusted);
  const isCalibrated = (i: number) => earlierMomentum.count(i) === LOOKBACK;
  const earlierCalibrated = earlierValues(closes, adjusted.map((rate, i) => (isCalibrated(i) ? rate : { value: null })));
  /** Everything about the session at a position. */
  const session = (i: number) => {
    const metrics = {
      demandRatePct: rates[i],
      previousDemandRatePct: previousRates[i],
      momentumPp: momentum[i],
      volatilityPp: volatility[i],
      multiplier: multipliers[i],
      adjustedRatePct: adjusted[i],
      adjustedPercentile: rankOf(adjusted[i], earlierAdjusted, i, 'adjusted readings'),
    };
    const provisional: Observation['provisional'] = [];
    if (metrics.adjustedRatePct.value !== null && !isCalibrated(i)) provisional.push('adjustedRatePct');
    if (metrics.adjustedPercentile.value !== null && earlierCalibrated.count(i) < LOOKBACK) provisional.push('adjustedPercentile');
    const fallback = metrics.multiplier.value !== null && metrics.volatilityPp.value === 0 ? NO_VARIATION : null;
    return { metrics, earlierMomentum: earlierMomentum.count(i), earlierAdjusted: earlierAdjusted.count(i), provisional, fallback };
  };
  return { closes, netFlows, rates, earlierAdjusted, session };
}

/** Names the direction of the current rate and how it compares with the previous period's. */
export function interpret(rate: number | null, previous: number | null): string {
  if (rate === null) return 'Demand rate unavailable';
  if (rate === 0) return 'Flat holdings';
  const direction = rate > 0 ? 'accumulation' : 'withdrawals';
  if (previous === null) return `Net ${direction}`;
  if (previous === 0) return `Net ${direction} after flat holdings`;
  if (Math.sign(previous) !== Math.sign(rate)) return `Reversal to ${direction}`;
  if (rate === previous) return `Unchanged rate of ${direction}`;
  if (rate > 0) return `${rate > previous ? 'Faster' : 'Slower'} proportional accumulation`;
  return `${rate > previous ? 'Easing' : 'Accelerating'} proportional withdrawals`;
}

function contributions(opening: Close | undefined, closing: Close, rate: number | null): FundContribution[] {
  const openingTotal = opening?.total.value;
  const before: Record<string, number> = JSON.parse(opening?.balances ?? '{}');
  return Object.entries<number>(JSON.parse(closing.balances))
    .map(([fundId, closingSats]) => {
      const closingBtc = closingSats / SATS_PER_BTC;
      if (rate === null || !openingTotal) {
        return { fundId, openingBtc: null, closingBtc, estimatedChangeBtc: null, contributionPp: null };
      }
      const openingSats = before[fundId];
      return {
        fundId,
        openingBtc: openingSats / SATS_PER_BTC,
        closingBtc,
        estimatedChangeBtc: (closingSats - openingSats) / SATS_PER_BTC,
        contributionPp: ((closingSats - openingSats) / openingTotal) * 100,
      };
    })
    .sort((a, b) => Math.abs(b.contributionPp ?? 0) - Math.abs(a.contributionPp ?? 0) || a.fundId.localeCompare(b.fundId));
}

/**
 * Compares the top funds with others moving the same way, not with the net change. Funds moving the
 * other way shrink the net, which could put a share of it above 100%.
 */
function concentrationOf(funds: readonly FundContribution[], rate: number | null): Concentration | null {
  if (!rate) return null;
  const moves = funds
    .map(({ fundId, contributionPp }) => ({ fundId, size: (contributionPp ?? 0) * Math.sign(rate) }))
    .filter(({ size }) => size > 0);
  const top = moves.slice(0, 2);
  const sum = (list: typeof moves) => list.reduce((total, { size }) => total + size, 0);
  return { fundCount: moves.length, topFunds: top.map(({ fundId }) => fundId), topSharePct: (sum(top) / sum(moves)) * 100 };
}

/**
 * Every metric for the last `shown` trading sessions up to the last row. A session's values depend only on that close
 * and earlier ones, all of which count, also those that aren't shown.
 */
export function analyse(
  rows: readonly SessionRow[],
  usdFlows: ReadonlyMap<string, number>,
  period: Period = 5,
  shown = Infinity,
): Pick<EtfDemand, 'current' | 'observations'> {
  const { closes, netFlows, rates, session } = demandReadings(rows, period);
  const dailyChanges = changesOver(closes, 1);
  const earlierRates = earlierValues(closes, rates);
  const usdOver = (span: number, i: number): Metric => {
    if (i < span - 1) return tooShort(span, i);
    let sum = 0;
    for (const { date } of closes.slice(i - span + 1, i + 1)) {
      const usd = usdFlows.get(date);
      if (usd === undefined) return unknown('missing_usd_flow', `No dollar flow is loaded for ${date}.`);
      sum += usd;
    }
    return known(sum);
  };

  // The first visit after new data works everything out before the engine has sped this up. Naming every field, so that all
  // sessions are built alike, saves about a fifth of that time.
  const observe = (i: number): Observation => {
    const { date, sources, coverage, total } = closes[i];
    const { metrics: own, earlierMomentum, earlierAdjusted, provisional, fallback } = session(i);
    const percentile = rankOf(rates[i], earlierRates, i, 'rates');
    const metrics: Record<MetricName, Metric> = {
      totalHoldingsBtc: inBtc(total),
      estimatedDailyChangeBtc: inBtc(dailyChanges[i]),
      estimatedNetFlowBtc: inBtc(netFlows[i]),
      ...own,
      percentile: percentile.value === null ? percentile : known(Math.round(percentile.value)),
      dailyFlowUsd: usdOver(1, i),
      periodFlowUsd: usdOver(period, i),
    };
    const row = {
      date,
      sources: (JSON.parse(sources) as string[]).sort(),
      coverage,
      earlierRates: earlierRates.count(i),
      earlierMomentum,
      earlierAdjusted,
      provisional,
      fallback,
    };
    return fill(row, METRICS, (name) => plain(metrics[name]));
  };
  const observations = closes.map((_, i) => i).slice(-shown).map(observe);

  const t = closes.findLastIndex((close) => close.total.value !== null);
  if (t < 0) return { current: null, observations };
  const rate = rates[t].value;
  const funds = contributions(closes[t - period], closes[t], rate);
  const latest = observe(t); // It can be older than those that are shown.
  return {
    current: {
      ...latest,
      interpretation: interpret(rate, latest.previousDemandRatePct),
      funds,
      concentration: concentrationOf(funds, rate),
    },
    observations,
  };
}
