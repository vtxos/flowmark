import { getPlatformProxy } from 'wrangler';
import { saveTransactions, type TransactionsValue } from '../src/transactions-feed.ts';
import type { InputName } from '../src/transactions.ts';
import { generator } from './seed-futures.ts';

const DAY = 86_400_000;

/** Invented values for the 1,200 UTC days before `today`, enough for a year of 30-day scores with a full history. */
export function syntheticValues(today: string): TransactionsValue[] {
  const end = Date.parse(today) / DAY;
  return Array.from({ length: 1_200 }, (_, i) => end - 1_200 + i).flatMap((n) => {
    const { wave, noise } = generator(n);
    const blocks = Math.round(144 + 5 * wave(90) + 12 * noise(1));
    const pressure = 0.8 * wave(140) + 0.5 * wave(29);
    const values: Record<InputName, number> = {
      feesSats: Math.round(blocks * 4e6 * Math.exp(pressure + 0.3 * noise(2))),
      blocks,
      pendingFeesSats: 1.2e7 * Math.exp(1.3 * pressure + 0.4 * wave(53) + 0.3 * noise(3)),
    };
    const date = new Date(n * DAY).toISOString().slice(0, 10);
    return Object.entries(values).map(([metric, value]) => ({ date, metric: metric as InputName, value, coverage: 1 }));
  });
}

if (import.meta.main) {
  const { env, dispose } = await getPlatformProxy<{ DB: D1Database }>();
  try {
    const values = syntheticValues(new Date().toISOString().slice(0, 10));
    await saveTransactions(env.DB, 'synthetic', 'Synthetic demo', values);
    const real = await env.DB.prepare(`SELECT COUNT(DISTINCT date) AS n FROM transactions_daily WHERE dataset = 'real'`).first<number>('n');
    console.log(
      `Loaded SYNTHETIC on-chain data from ${values[0].date} to ${values.at(-1)!.date}.${
        real ? ` The page keeps showing the ${real} real days that are loaded too.` : ''
      }`,
    );
  } catch (error) {
    console.error(`Seed failed: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  } finally {
    await dispose();
  }
}
