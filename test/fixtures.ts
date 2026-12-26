import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { formatHoldings } from '../scripts/seed-holdings.ts';
import type { DailyFlow } from '../scripts/seed.ts';
import { tradingSessions } from '../src/calendar.ts';
import type { FundRecord, SessionRow } from '../src/demand.ts';
import { SESSION_ROWS } from '../src/holdings.ts';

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

/** The known ones among the 252 values before position `i`. */
export const yearBefore = (values: number[], i: number) => values.slice(Math.max(0, i - 252), i).filter((value) => !Number.isNaN(value));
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
