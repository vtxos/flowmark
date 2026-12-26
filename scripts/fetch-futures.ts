import { getPlatformProxy } from 'wrangler';
import { DAYS, fetchFutures, summariseFutures } from '../src/futures-feed.ts';

// The same import as the Worker's daily run, into local D1. Reads the key from .dev.vars.
const { env, dispose } = await getPlatformProxy<Env>();
try {
  const days = Number(process.argv[2] ?? DAYS);
  if (!Number.isInteger(days) || days < 1) throw new Error(`"${process.argv[2]}" is not a number of days`);
  const saved = await fetchFutures(env.DB, env.CRYPTOQUANT_API_KEY, days);
  const total = await env.DB.prepare(`SELECT COUNT(DISTINCT date) AS n FROM futures_daily WHERE dataset = 'real'`).first('n');
  console.log(`${summariseFutures(saved)}\nThe database now holds ${total} real days.`);
} catch (error) {
  console.error(`Fetch failed: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
} finally {
  await dispose();
}
