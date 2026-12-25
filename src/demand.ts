import { tradingSessions } from './calendar.ts';

/** Earlier rates each percentile is ranked against. */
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

export interface Reason {
  code:
    | 'insufficient_history'
    | 'missing_report'
    | 'coverage_changed'
    | 'zero_opening_balance'
    | 'comparison_unavailable'
    | 'missing_usd_flow';
  detail: string;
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

export type Current = Observation & {
  interpretation: string;
  funds: FundContribution[];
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

/** One trading session's closing balances, in satoshis. */
interface Close {
  date: string;
  sources: string[];
  balances: Map<string, number>;
  total: Metric;
  coverage: Coverage;
}

/**
 * One close per trading session, including sessions nobody reported. A fund is expected from its
 * first record until it is marked closed, so a gap in between counts as a missing report.
 */
function closesFrom(records: readonly FundRecord[]): Close[] {
  const byDate = Map.groupBy(records, (r) => r.date);
  const dates = [...byDate.keys()].sort();
  if (!dates.length) return [];
  const expected = new Set<string>();

  return tradingSessions(dates[0], dates[dates.length - 1]).map((date, i) => {
    const today = byDate.get(date) ?? [];
    const closed = today.filter((r) => r.status === 'closed' && expected.delete(r.fundId)).map((r) => r.fundId);
    const added = today.filter((r) => r.status !== 'closed' && !expected.has(r.fundId)).map((r) => r.fundId);
    for (const fundId of added) expected.add(fundId);

    const balances = new Map(today.flatMap((r) => (r.closingSats === null ? [] : [[r.fundId, r.closingSats]])));
    const missing = [...expected].filter((fundId) => !balances.has(fundId)).sort();
    const isComplete = balances.size > 0 && !missing.length;
    return {
      date,
      sources: [...new Set(today.map((r) => r.source))].sort(),
      balances,
      total: isComplete
        ? known([...balances.values()].reduce((sum, sats) => sum + sats, 0))
        : unknown(
            'missing_report',
            balances.size ? `${missing.join(', ')} did not report a closing balance on ${date}.` : `No fund reported a closing balance on ${date}.`,
          ),
      coverage: {
        status: isComplete ? 'complete' : 'incomplete',
        reported: balances.size,
        missing,
        added: i ? added.sort() : [], // The first session is the starting point, not a change.
        closed: closed.sort(),
      },
    };
  });
}

/** Change in total holdings between two closes, provided both cover the same funds. */
function change(opening: Close, closing: Close): Metric {
  if (opening.total.value === null) return opening.total;
  if (closing.total.value === null) return closing.total;
  const added = [...closing.balances.keys()].filter((id) => !opening.balances.has(id)).sort();
  const closed = [...opening.balances.keys()].filter((id) => !closing.balances.has(id)).sort();
  if (added.length || closed.length) {
    const changes = [added.length && `added ${added.join(', ')}`, closed.length && `closed ${closed.join(', ')}`];
    return unknown(
      'coverage_changed',
      `The funds covered changed between ${opening.date} and ${closing.date}: ${changes.filter(Boolean).join('; ')}.`,
    );
  }
  return known(closing.total.value - opening.total.value);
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
  return [...closing.balances]
    .map(([fundId, closingSats]) => {
      const closingBtc = closingSats / SATS_PER_BTC;
      if (rate === null || !openingTotal) {
        return { fundId, openingBtc: null, closingBtc, estimatedChangeBtc: null, contributionPp: null };
      }
      const openingSats = opening!.balances.get(fundId)!;
      return {
        fundId,
        openingBtc: openingSats / SATS_PER_BTC,
        closingBtc,
        estimatedChangeBtc: (closingSats - openingSats) / SATS_PER_BTC,
        contributionPp: ((closingSats - openingSats) / openingTotal) * 100,
      };
    })
    .sort((a, b) => (b.contributionPp ?? 0) - (a.contributionPp ?? 0) || a.fundId.localeCompare(b.fundId));
}

/**
 * Demand rate, momentum and percentile for every trading session from the first record to the last.
 * A session's values depend only on that close and earlier ones.
 */
export function analyse(
  records: readonly FundRecord[],
  usdFlows: ReadonlyMap<string, number>,
  period: Period = 5,
): Pick<EtfDemand, 'current' | 'observations'> {
  const closes = closesFrom(records);
  const changesOver = (span: number) =>
    closes.map((close, i) => (i < span ? tooShort(span + 1, i) : change(closes[i - span], close)));

  const dailyChanges = changesOver(1);
  const netFlows = changesOver(period);
  const rates = netFlows.map((flow, i): Metric => {
    if (flow.value === null) return flow;
    const opening = closes[i - period];
    if (!opening.total.value) return unknown('zero_opening_balance', `Total holdings were zero on ${opening.date}.`);
    // Dividing first keeps equal ratios exactly equal, which ties and unchanged rates rely on.
    return known((flow.value / opening.total.value) * 100);
  });
  const previousRates = rates.map((_, i) => (i < 2 * period ? tooShort(2 * period + 1, i) : rates[i - period]));
  const momentum = rates.map((rate, i): Metric => {
    const previous = previousRates[i];
    if (previous.value === null) return previous;
    return rate.value === null ? rate : known(rate.value - previous.value);
  });
  const percentiles = rates.map((rate, i): Metric => {
    if (i < LOOKBACK + period) return tooShort(LOOKBACK + period + 1, i);
    if (rate.value === null) return rate;
    let [lower, tied, gaps] = [0, 0, 0];
    for (const { value } of rates.slice(i - LOOKBACK, i)) {
      if (value === null) gaps++;
      else if (value < rate.value) lower++;
      else if (value === rate.value) tied++;
    }
    if (gaps) {
      return unknown('comparison_unavailable', `${gaps} of the ${LOOKBACK} earlier rates ${gaps === 1 ? 'is' : 'are'} unavailable.`);
    }
    return known(Math.round((100 * (lower + 0.5 * tied)) / LOOKBACK));
  });
  const usdOver = (span: number, i: number): Metric => {
    if (i < span - 1) return tooShort(span, i);
    const dates = closes.slice(i - span + 1, i + 1).map((close) => close.date);
    const absent = dates.find((date) => !usdFlows.has(date));
    if (absent) return unknown('missing_usd_flow', `No dollar flow is loaded for ${absent}.`);
    return known(dates.reduce((sum, date) => sum + usdFlows.get(date)!, 0));
  };

  const observations = closes.map(({ date, sources, coverage, total }, i): Observation => {
    const metrics = Object.entries({
      totalHoldingsBtc: inBtc(total),
      estimatedDailyChangeBtc: inBtc(dailyChanges[i]),
      estimatedNetFlowBtc: inBtc(netFlows[i]),
      demandRatePct: rates[i],
      previousDemandRatePct: previousRates[i],
      momentumPp: momentum[i],
      percentile: percentiles[i],
      dailyFlowUsd: usdOver(1, i),
      periodFlowUsd: usdOver(period, i),
    } satisfies Record<MetricName, Metric>);
    return {
      date,
      sources,
      coverage,
      ...(Object.fromEntries(metrics.map(([name, { value }]) => [name, value])) as Record<MetricName, number | null>),
      unavailable: Object.fromEntries(metrics.flatMap(([name, m]) => (m.value === null ? [[name, m.reason]] : []))),
    };
  });

  const t = closes.findLastIndex((close) => close.total.value !== null);
  if (t < 0) return { current: null, observations };
  const rate = rates[t].value;
  return {
    current: {
      ...observations[t],
      interpretation: interpret(rate, previousRates[t].value),
      funds: contributions(closes[t - period], closes[t], rate),
    },
    observations,
  };
}
