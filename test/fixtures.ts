import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { formatHoldings } from '../scripts/seed-holdings.ts';
import type { DailyFlow } from '../scripts/seed.ts';
import { tradingSessions } from '../src/calendar.ts';
import type { FundRecord, SessionRow } from '../src/demand.ts';
import type { FuturesDay } from '../src/futures.ts';
import { SESSION_ROWS } from '../src/holdings.ts';
import type { TransactionsDay } from '../src/transactions.ts';

/** Consecutive trading sessions for generated data. The first is a Tuesday after a holiday. */
export const SESSIONS = tradingSessions('2024-01-02', '2026-12-23');

/** Dollar flows on consecutive trading sessions. */
export const rowsFrom = (flows: number[]): DailyFlow[] =>
  flows.map((dailyFlowUsd, i) => ({ date: SESSIONS[i], dailyFlowUsd }));

export const toCsv = (rows: DailyFlow[]) =>
  ['session_date,net_flow_usd', ...rows.map((r) => `${r.date},${r.dailyFlowUsd}`)].join('\n') + '\n';

/** A closing balance in BTC, a record without one, or no record at all. */
type Close = number | 'missing' | 'closed' | undefined;

/** Each fund's closes on consecutive trading sessions. */
export const recordsFrom = (funds: Record<string, Close[]>, source = 'Synthetic test data'): FundRecord[] =>
  Object.entries(funds).flatMap(([fundId, closes]) =>
    closes.flatMap((close, i): FundRecord[] => {
      if (close === undefined) return [];
      const isReported = typeof close === 'number';
      const closingSats = isReported ? Math.round(close * 1e8) : null;
      return [{ date: SESSIONS[i], fundId, status: isReported ? 'reported' : close, closingSats, source }];
    }),
  );

/** Adds up records per session the way the Worker does, with the real table and query. */
export function sessionRows(records: FundRecord[]): SessionRow[] {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync('migrations/0003_fund_holdings.sql', 'utf8'));
  const insert = db.prepare(
    'INSERT INTO fund_holdings (session_date, fund_id, status, closing_sats, source) VALUES (?, ?, ?, ?, ?)',
  );
  for (const r of records) insert.run(r.date, r.fundId, r.status, r.closingSats, r.source);
  return db.prepare(SESSION_ROWS).all() as unknown as SessionRow[];
}

export const toHoldingsCsv = (records: FundRecord[]) =>
  formatHoldings(records.map((r) => ({ ...r, flowSats: null, flowUsd: null, aumUsd: null })));

/** Repeatable whole numbers from -10,000 to 10,000. */
export function pseudoRandom(count: number): number[] {
  let x = 1;
  return Array.from({ length: count }, () => {
    x = (x * 48271) % 2147483647;
    return (x % 20001) - 10000;
  });
}

/** Repeatable balances that wander by up to 1% a session. */
export function wander(count: number, start = 100_000): number[] {
  let btc = start;
  return pseudoRandom(count).map((n) => (btc = Math.round(btc * (1 + n / 1e6) * 1e8) / 1e8));
}

/** The known ones among the 252 values before position `i`, or among more of them. */
export const yearBefore = (values: number[], i: number, count = 252) => values.slice(Math.max(0, i - count), i).filter((value) => !Number.isNaN(value));
/** Every step from closing balances to adjusted rates, worked out the long way. NaN stands for a value that is missing. */
export function stepsOf(closes: number[], period: number) {
  const rates = closes.map((close, i) => (100 * (close - closes[i - period])) / closes[i - period]);
  const momentum = rates.map((rate, i) => rate - rates[i - period]);
  const volatility = momentum.map((_, i) => {
    const earlier = yearBefore(momentum, i);
    const mean = earlier.reduce((sum, value) => sum + value, 0) / earlier.length;
    return earlier.length < 30 ? NaN : Math.sqrt(earlier.reduce((sum, value) => sum + (value - mean) ** 2, 0) / earlier.length);
  });
  // The same as the rate times its multiplier, written another way.
  const adjusted = rates.map((rate, i) => rate + 0.5 * Math.abs(rate) * Math.tanh(momentum[i] / volatility[i]));
  return { rates, momentum, volatility, adjusted };
}

const meanOf = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
/** What is usual among the known values of the 365 days before position `i`. NaN with fewer than `least` of them. */
function usual(values: number[], i: number, least: number) {
  const earlier = yearBefore(values, i, 365).sort((a, b) => a - b);
  if (earlier.length < least) return { median: NaN, deviation: NaN };
  const half = Math.floor(earlier.length / 2);
  const mean = meanOf(earlier);
  return {
    median: earlier.length % 2 ? earlier[half] : (earlier[half - 1] + earlier[half]) / 2,
    deviation: Math.sqrt(meanOf(earlier.map((value) => (value - mean) ** 2))),
  };
}
/** The sum of an input over the days that end on position `i`. NaN if any of them is missing. */
const sumOver = <Day>(days: Day[], input: (day: Day) => number | null, i: number, period: number) =>
  i < period - 1 ? NaN : days.slice(i - period + 1, i + 1).reduce((sum, day) => sum + (input(day) ?? NaN), 0);

/** Every step from daily futures data to the adjusted pressure, worked out the long way. The days must follow each other. */
export function pressureSteps(days: FuturesDay[], period: number) {
  const imbalance = days.map((_, i) => Math.log(sumOver(days, (day) => day.takerBuyUsd, i, period) / sumOver(days, (day) => day.takerSellUsd, i, period)));
  const btc = days.map((day) => (day.openInterestUsd ?? NaN) / (day.closeUsd ?? NaN));
  const growth = btc.map((now, i) => 100 * (now / btc[i - period] - 1));
  const funding = days.map((_, i) => sumOver(days, (day) => day.fundingRatePct, i, period) / period);
  const multiplier = days.map((_, i) => {
    const { median, deviation } = usual(funding, i, 30);
    return 1 + 0.3 * Math.tanh(growth[i] / usual(growth, i, 30).deviation) + 0.2 * Math.tanh((Math.sign(imbalance[i]) * (funding[i] - median)) / deviation);
  });
  return { imbalance, growth, funding, multiplier, adjusted: imbalance.map((value, i) => value * multiplier[i]) };
}

/** Every step from daily on-chain data to the adjusted fees per block, like `pressureSteps`. There must be fees and something pending every day. */
export function feeSteps(days: TransactionsDay[], period: number) {
  const fees = days.map((_, i) => sumOver(days, (day) => day.feesSats, i, period) / 1e8 / sumOver(days, (day) => day.blocks, i, period));
  const pending = days.map((_, i) => sumOver(days, (day) => day.pendingFeesSats, i, period) / period / 1e8);
  const ratio = pending.map((btc, i) => btc / fees[i]);
  const logarithm = ratio.map((value) => Math.log(value));
  const momentum = fees.map((now, i) => Math.log(now / fees[i - period]));
  const multiplier = days.map((_, i) =>
    1 + 0.3 * Math.tanh(Math.log(ratio[i] / usual(ratio, i, 292).median) / usual(logarithm, i, 292).deviation) + 0.2 * Math.tanh(momentum[i] / usual(momentum, i, 292).deviation));
  return { fees, pending, ratio, momentum, multiplier, adjusted: fees.map((value, i) => value * multiplier[i]) };
}

/** Where a value ranks among others, from 0 to 100, with ties counting half. */
export const plainRank = (value: number, others: number[]) =>
  (100 * (others.filter((other) => other < value).length + 0.5 * others.filter((other) => other === value).length)) / others.length;
