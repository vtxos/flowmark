import { readFileSync } from 'node:fs';
import { getPlatformProxy } from 'wrangler';
import { isCalendarDate } from '../src/calendar.ts';
import { USD_SOURCE } from '../src/holdings.ts';

const HEADER = 'session_date,net_flow_usd';

export interface DailyFlow {
  date: string;
  dailyFlowUsd: number;
}

/** Validates the whole file and throws on the first problem. Amounts are already whole dollars. */
export function parseCsv(text: string): DailyFlow[] {
  const [header, ...lines] = text.replace(/^\uFEFF/, '').trimEnd().split(/\r?\n/);
  if (header !== HEADER) throw new Error(`Line 1: expected header "${HEADER}"`);
  if (lines.length === 0) throw new Error('No data rows');

  const seen = new Set<string>();
  return lines.map((line, i) => {
    const fail = (message: string) => new Error(`Line ${i + 2}: ${message}`);
    const cells = line.split(',');
    if (cells.length !== 2) throw fail(`expected 2 columns, found ${cells.length}`);
    const [date, amount] = cells;
    if (!isCalendarDate(date)) throw fail(`invalid date "${date}"`);
    if (seen.has(date)) throw fail(`duplicate date ${date}`);
    seen.add(date);
    if (amount.trim() === '') throw fail('missing amount');
    const dailyFlowUsd = Number(amount);
    if (!/^-?\d+$/.test(amount) || !Number.isSafeInteger(dailyFlowUsd)) {
      throw fail(`amount "${amount}" is not a whole number of dollars`);
    }
    return { date, dailyFlowUsd };
  });
}

/** Upserts every row in one transaction, so a failure leaves the table unchanged. */
export async function seed(db: D1Database, csv: string): Promise<number> {
  const rows = parseCsv(csv);
  const upsert = db.prepare(
    `INSERT INTO etf_daily (session_date, net_flow_usd, source) VALUES (?, ?, ?)
     ON CONFLICT (session_date) DO UPDATE SET net_flow_usd = excluded.net_flow_usd, source = excluded.source`,
  );
  await db.batch(rows.map((r) => upsert.bind(r.date, r.dailyFlowUsd, USD_SOURCE.name)));
  return rows.length;
}

if (import.meta.main) {
  const path = process.argv[2] ?? 'data/flowmark-etf-sessions.csv';
  // Uses the same local D1 state directory as `wrangler dev`.
  const { env, dispose } = await getPlatformProxy<{ DB: D1Database }>();
  try {
    const imported = await seed(env.DB, readFileSync(path, 'utf8'));
    const total = await env.DB.prepare('SELECT COUNT(*) FROM etf_daily').first('COUNT(*)');
    console.log(`Imported ${imported} sessions from ${path}. etf_daily now holds ${total} rows.`);
  } catch (error) {
    console.error(`Seed failed: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  } finally {
    await dispose();
  }
}
