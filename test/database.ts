import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach } from 'node:test';
import { getPlatformProxy } from 'wrangler';
import worker, { indexInput } from '../src/index.ts';
import type { EtfDemand } from '../src/demand.ts';

// A throwaway local D1 per test file, separate from the one `wrangler dev` uses.
const state = mkdtempSync(join(tmpdir(), 'flowmark-test-'));
const proxy = await getPlatformProxy<Env>({ persist: { path: state } });
export const env: Env = {
  DB: proxy.env.DB,
  CRYPTOQUANT_API_KEY: 'test-key',
  CF_VERSION_METADATA: { id: 'test-version', tag: '', timestamp: '' },
};

const migrations = readdirSync('migrations').sort().map((file) => readFileSync(join('migrations', file), 'utf8'));
// A trigger is one line with two semicolons, and only the last one ends it.
const statements = migrations.join('\n').split(/;$/m).filter((sql) => sql.trim());

beforeEach(async () => {
  await env.DB.batch(
    [
      ...['etf_daily', 'fund_holdings', 'answers', 'futures_daily', 'futures_answers', 'transactions_daily', 'transactions_answers', 'index_answers', 'index_inputs', 'data_changes'].map(
        (table) => `DROP TABLE IF EXISTS ${table}`,
      ),
      ...statements,
    ].map((sql) => env.DB.prepare(sql)),
  );
});
after(async () => {
  await proxy.dispose();
  rmSync(state, { recursive: true, force: true });
});

/** Calls the Worker's other export the way Cloudflare does, except that everything runs in this process. */
const ctx = { exports: { indexInput: { fetch: (url: string, init: RequestInit) => indexInput.fetch(new Request(url, init), env) } } } as unknown as ExecutionContext;
export const call = (path = '/api/v1/etf-demand', method = 'GET') =>
  worker.fetch(new Request(`http://localhost${path}`, { method }), env, ctx);
export const getDemand = async (query = '') =>
  (await (await call(`/api/v1/etf-demand${query}`)).json()) as EtfDemand;
export const countRows = (table = 'etf_daily') =>
  env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<number>('n');
