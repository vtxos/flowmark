import { mkdirSync, writeFileSync } from 'node:fs';
import { getPlatformProxy } from 'wrangler';
import { fetchHoldings, summarise } from '../src/holdings.ts';
import { formatHoldings } from './seed-holdings.ts';

// The same import as the Worker's weekly run, into local D1. Reads the key from .dev.vars.
const { env, dispose } = await getPlatformProxy<Env>();
try {
  const rows = await fetchHoldings(env.DB, env.CRYPTOQUANT_API_KEY);
  // The free plan forgets sessions after a month, so keep every download.
  const copy = `data/holdings-${new Date().toISOString().slice(0, 10)}.csv`;
  mkdirSync('data', { recursive: true });
  writeFileSync(copy, formatHoldings(rows));
  const total = await env.DB.prepare('SELECT COUNT(DISTINCT session_date) AS n FROM fund_holdings').first('n');
  console.log(`${summarise(rows)} Copy: ${copy}\nThe database now holds ${total} sessions.`);
} catch (error) {
  console.error(`Fetch failed: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
} finally {
  await dispose();
}
