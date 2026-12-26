import { getPlatformProxy } from 'wrangler';
import { saveFutures, type FuturesValue } from '../src/futures-feed.ts';

const DAY = 86_400_000;

/** Waves and noise from -1 to 1 for a day, given as its number since 1970. The same day always gets the same ones. */
export const generator = (n: number) => ({
  wave: (days: number) => Math.sin((2 * Math.PI * n) / days),
  noise: (salt: number) => {
    const x = Math.sin(n * 12.9898 + salt * 78.233) * 43758.5453;
    return 2 * (x - Math.floor(x)) - 1;
  },
  isWeekend: new Date(n * DAY).getUTCDay() % 6 === 0,
});

/** Invented values for the 800 UTC days before `today`, enough for an index with a full history at every period. */
export function syntheticValues(today: string): FuturesValue[] {
  const end = Date.parse(today) / DAY;
  return Array.from({ length: 800 }, (_, i) => end - 800 + i).flatMap((n) => {
    const { wave, noise, isWeekend } = generator(n);
    const close = 64_000 + 9_000 * wave(210) + 3_500 * wave(47) + 900 * noise(1);
    const openInterestBtc = 340_000 + 35_000 * wave(160) + 12_000 * wave(33) + 4_000 * noise(2);
    const volume = 13e9 * (1 + 0.35 * wave(61) + 0.3 * noise(3)) * (isWeekend ? 0.5 : 1);
    const imbalance = 0.012 * wave(23) + 0.02 * noise(4);
    return Object.entries({
      open_interest: openInterestBtc * close,
      funding_rates: 0.004 + 0.006 * wave(75) + 0.003 * noise(5),
      taker_buy_volume: (volume * (1 + imbalance)) / 2,
      taker_sell_volume: (volume * (1 - imbalance)) / 2,
      close,
    }).map(([metric, value]) => ({ date: new Date(n * DAY).toISOString().slice(0, 10), metric, value, marketScope: 'invented' }));
  });
}

if (import.meta.main) {
  const { env, dispose } = await getPlatformProxy<{ DB: D1Database }>();
  try {
    const values = syntheticValues(new Date().toISOString().slice(0, 10));
    await saveFutures(env.DB, 'synthetic', 'Synthetic demo', values);
    const real = await env.DB.prepare(`SELECT COUNT(DISTINCT date) AS n FROM futures_daily WHERE dataset = 'real'`).first<number>('n');
    console.log(
      `Loaded SYNTHETIC futures data from ${values[0].date} to ${values.at(-1)!.date}.${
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
