import { analyse, isSynthetic, PERIODS, type EtfDemand, type Period, type SessionRow } from './demand.ts';
import { fetchHoldings, SESSION_ROWS, summarise, USD_SOURCE } from './holdings.ts';

const DISPLAYED = 252;

/**
 * Differs after any change to a balance, a status or a dollar flow. Multiplying by `rowid` ties each
 * amount to its row, so amounts that trade places count as a change too.
 */
const DATA_VERSION = `(
  SELECT COUNT(*) || ' ' || COUNT(*) FILTER (WHERE status = 'closed') || ' ' || IFNULL(SUM(closing_sats % 1000003 * rowid), 0)
  FROM fund_holdings
) || ' ' || (SELECT COUNT(*) || ' ' || IFNULL(SUM(net_flow_usd % 1000003 * rowid), 0) FROM etf_daily)`;

/**
 * One period's answer, as JSON text. Working it out can take more than the 10 ms of CPU that Cloudflare's
 * free plan allows per request, so it is stored, and only worked out again when the data or the code changes.
 */
async function etfDemand({ DB: db, CF_VERSION_METADATA: code }: Env, period: Period): Promise<string> {
  const stored = await db
    .prepare(`SELECT body FROM answers WHERE period = ? AND version = ? || ' ' || ${DATA_VERSION}`)
    .bind(period, code.id)
    .first<string>('body');
  if (stored) return stored;

  // A batch is one transaction, so the version belongs to exactly these sessions and flows.
  const [sessions, flows, [{ version }]] = (
    await db.batch([
      db.prepare(SESSION_ROWS),
      db.prepare(
        `SELECT session_date AS date, net_flow_usd AS usd FROM etf_daily
         WHERE session_date BETWEEN (SELECT MIN(session_date) FROM fund_holdings) AND (SELECT MAX(session_date) FROM fund_holdings)
         ORDER BY session_date`,
      ),
      db.prepare(`SELECT ? || ' ' || ${DATA_VERSION} AS version`).bind(code.id),
    ])
  ).map(({ results }) => results) as [SessionRow[], { date: string; usd: number }[], [{ version: string }]];

  // ponytail: works out every session, about 250 a year. If that ever fails, limit it to the 545 sessions the page
  // can need, but carry over which funds were expected before them, or a fund that went silent would vanish.
  const { current, observations } = analyse(sessions, new Map(flows.map((f) => [f.date, f.usd])), period);
  const body = JSON.stringify({
    period,
    isSynthetic: observations.some((o) => o.sources.some(isSynthetic)),
    usdSources: flows.length ? [USD_SOURCE] : [],
    current,
    observations: observations.slice(-DISPLAYED),
  } satisfies EtfDemand);
  await db
    .prepare('INSERT OR REPLACE INTO answers (period, version, body) VALUES (?, ?, ?)')
    .bind(period, version, body)
    .run()
    .catch((error) => console.error('The answer could not be stored', error)); // It is still a good answer.
  return body;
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
      return new Response(await etfDemand(env, period), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      });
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
