import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { getPlatformProxy } from 'wrangler';
import { DAYS, fetchTransactions, summariseTransactions } from '../src/transactions-feed.ts';

// The same import as the Worker's daily run, into local D1. It needs no key.
setDefaultAutoSelectFamilyAttemptTimeout(5_000); // Node gives up on a distant server after 0.25 seconds.
const { env, dispose } = await getPlatformProxy<{ DB: D1Database }>();
try {
  const days = Number(process.argv[2] ?? DAYS);
  if (!Number.isInteger(days) || days < 2) throw new Error(`"${process.argv[2]}" is not a number of days from 2 up`);
  const saved = await fetchTransactions(env.DB, days);
  const total = await env.DB.prepare(`SELECT COUNT(DISTINCT date) AS n FROM transactions_daily WHERE dataset = 'real'`).first('n');
  console.log(`${summariseTransactions(saved)}\nThe database now holds ${total} real days.`);
} catch (error) {
  console.error(`Fetch failed: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
} finally {
  await dispose();
}
