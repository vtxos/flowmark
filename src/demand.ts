import { tradingSessions } from './calendar.ts';
import { leastOf, rankAmong, type Reason } from './series.ts';

/** Earlier rates each percentile is ranked against, as far as they exist. */
export const LOOKBACK = 252;
/** Trading sessions a demand rate can span. */
export const PERIODS = [1, 5, 20] as const;
export type Period = (typeof PERIODS)[number];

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

export type MetricName =
  | 'totalHoldingsBtc'
  | 'estimatedDailyChangeBtc'
  | 'estimatedNetFlowBtc'
  | 'demandRatePct'
  | 'previousDemandRatePct'
  | 'momentumPp'
  | 'percentile'
  | 'dailyFlowUsd'
  | 'periodFlowUsd';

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
  isSynthetic: boolean;
  usdSources: { name: string; url: string }[];
  /** The latest complete session, which can be earlier than the last observation. */
  current: Current | null;
  /** Oldest first. */
  observations: Observation[];
}

export const isSynthetic = (source: string) => /^synthetic/i.test(source);

type Metric = { value: number } | { value: null; reason: Reason };
const known = (value: number): Metric => ({ value });
const unknown = (code: Reason['code'], detail: string): Metric => ({ value: null, reason: { code, detail } });
const tooShort = (needed: number, index: number) =>
  unknown('insufficient_history', `Needs ${needed} closes, and only ${index + 1} ${index ? 'are' : 'is'} available up to this session.`);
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
    let [missing, added, closed]: string[][] = [[], [], []];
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
 * Finds what the rate at position `i` is ranked against: the known ones among the `LOOKBACK` before it, as far back as the
 * covered funds stay the same. The position can also be that of a session that hasn't arrived yet.
 */
function earlierRates(closes: readonly Close[], rates: readonly Metric[]): (i: number) => number[] {
  const found: number[] = [];
  /** How many of them come before each session, and how many of those before the last change of funds. */
  const [before, outdated]: number[][] = [[], []];
  let funds: string | undefined;
  let changed = 0;
  closes.forEach((close, i) => {
    if (close.total.value !== null && close.funds !== funds) [funds, changed] = [close.funds, found.length];
    [before[i], outdated[i]] = [found.length, changed];
    const { value } = rates[i];
    if (value !== null) found.push(value);
  });
  before.push(found.length);
  outdated.push(changed);
  const at = (i: number) => Math.max(0, Math.min(i, closes.length));
  return (i) => found.slice(Math.max(outdated[at(i)], before[at(i - LOOKBACK)]), before[at(i)]);
}

/** Only the demand rates, and what each is ranked against, for the Bitcoin Demand Index. */
export function demandRates(rows: readonly SessionRow[], period: Period) {
  const closes = closesFrom(rows);
  const rates = ratesFrom(closes, changesOver(closes, period), period);
  return {
    dates: closes.map(({ date }) => date),
    rates: rates.map((rate) => (rate.value === null ? rate.reason : rate.value)),
    earlier: earlierRates(closes, rates),
  };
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
 * Demand rate, momentum and percentile for every trading session from the first row to the last.
 * A session's values depend only on that close and earlier ones.
 */
export function analyse(
  rows: readonly SessionRow[],
  usdFlows: ReadonlyMap<string, number>,
  period: Period = 5,
): Pick<EtfDemand, 'current' | 'observations'> {
  const closes = closesFrom(rows);
  const dailyChanges = changesOver(closes, 1);
  const netFlows = changesOver(closes, period);
  const rates = ratesFrom(closes, netFlows, period);
  const previousRates = rates.map((_, i) => (i < 2 * period ? tooShort(2 * period + 1, i) : rates[i - period]));
  const momentum = rates.map((rate, i): Metric => {
    const previous = previousRates[i];
    if (previous.value === null) return previous;
    return rate.value === null ? rate : known(rate.value - previous.value);
  });
  const history = earlierRates(closes, rates);
  const earlier = rates.map((_, i) => history(i));
  const percentiles = rates.map((rate, i): Metric => {
    if (rate.value === null) return rate;
    const [least, { length }] = [leastOf(LOOKBACK), earlier[i]];
    if (length >= least) return known(Math.round(rankAmong(rate.value, earlier[i])));
    return unknown('insufficient_history', `Needs at least ${least} of the ${LOOKBACK} earlier rates, and only ${length} ${length === 1 ? 'is' : 'are'} available.`);
  });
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

  const observations = closes.map(({ date, sources, coverage, total }, i): Observation => {
    const metrics: Record<MetricName, Metric> = {
      totalHoldingsBtc: inBtc(total),
      estimatedDailyChangeBtc: inBtc(dailyChanges[i]),
      estimatedNetFlowBtc: inBtc(netFlows[i]),
      demandRatePct: rates[i],
      previousDemandRatePct: previousRates[i],
      momentumPp: momentum[i],
      percentile: percentiles[i],
      dailyFlowUsd: usdOver(1, i),
      periodFlowUsd: usdOver(period, i),
    };
    const values = {} as Record<MetricName, number | null>;
    const unavailable: Observation['unavailable'] = {};
    for (const name of Object.keys(metrics) as MetricName[]) {
      const metric = metrics[name];
      values[name] = metric.value;
      if (metric.value === null) unavailable[name] = metric.reason;
    }
    return { date, sources: (JSON.parse(sources) as string[]).sort(), coverage, ...values, earlierRates: earlier[i].length, unavailable };
  });

  const t = closes.findLastIndex((close) => close.total.value !== null);
  if (t < 0) return { current: null, observations };
  const rate = rates[t].value;
  const funds = contributions(closes[t - period], closes[t], rate);
  return {
    current: {
      ...observations[t],
      interpretation: interpret(rate, previousRates[t].value),
      funds,
      concentration: concentrationOf(funds, rate),
    },
    observations,
  };
}
