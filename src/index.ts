import { analyse, isSynthetic, PERIODS, type EtfDemand, type FundRecord, type Period } from './demand.ts';
import { fetchHoldings, summarise, USD_SOURCE } from './holdings.ts';

const DISPLAYED = 252;

async function etfDemand(db: D1Database, period: Period): Promise<EtfDemand> {
  // ponytail: reads every record, about 3,000 a year, and Cloudflare's free plan allows 10 ms of CPU per request.
  // When that runs out, limit this to recent sessions, but carry over which funds were expected before them,
  // or a fund that went silent would vanish.
  const { results: records } = await db
    .prepare(
      `SELECT session_date AS date, fund_id AS fundId, status, closing_sats AS closingSats, source
       FROM fund_holdings ORDER BY session_date, fund_id`,
    )
    .all<FundRecord>();
  if (!records.length) return { period, isSynthetic: false, usdSources: [], current: null, observations: [] };

  const { results: flows } = await db
    .prepare(
      `SELECT session_date AS date, net_flow_usd AS usd
       FROM etf_daily WHERE session_date BETWEEN ? AND ? ORDER BY session_date`,
    )
    .bind(records[0].date, records[records.length - 1].date)
    .all<{ date: string; usd: number }>();
  const { current, observations } = analyse(records, new Map(flows.map((f) => [f.date, f.usd])), period);
  return {
    period,
    isSynthetic: records.some((r) => isSynthetic(r.source)),
    usdSources: flows.length ? [USD_SOURCE] : [],
    current,
    observations: observations.slice(-DISPLAYED),
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname !== '/api/v1/etf-demand') {
      return Response.json({ error: 'Not found' }, { status: 404 });
    }
    if (request.method !== 'GET') {
      return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { Allow: 'GET' } });
    }
    const requested = searchParams.get('period') ?? '5';
    const period = PERIODS.find((p) => String(p) === requested);
    if (!period) {
      return Response.json({ error: `period must be one of ${PERIODS.join(', ')}` }, { status: 400 });
    }
    try {
      return Response.json(await etfDemand(env.DB, period), { headers: { 'Cache-Control': 'no-store' } });
    } catch (error) {
      console.error('etf-demand query failed', error);
      return Response.json({ error: 'ETF demand data is unavailable' }, { status: 500 });
    }
  },

  /** The weekly import. When it throws, Cloudflare lists the run as failed. */
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    console.log(summarise(await fetchHoldings(env.DB, env.CRYPTOQUANT_API_KEY)));
  },
};
