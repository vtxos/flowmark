/** @typedef {import('../src/demand.ts').EtfDemand} EtfDemand */
/** @typedef {import('../src/demand.ts').Observation} Observation */
/** @typedef {import('../src/demand.ts').Current} Current */
/** @typedef {import('../src/demand.ts').MetricName} MetricName */

import {
  btc, byId, cell, createChart, day, decimal, drawDial, drawStats, drawTable, explain, formatter, html, percent, selected, short, shortUsd,
  show, signed, signedDecimal, start, wholeCoins,
} from './common.js';

/** @type {Record<string, string>} */
const FUND_NAMES = {
  IBIT: 'BlackRock', FBTC: 'Fidelity', GBTC: 'Grayscale', BTC: 'Grayscale Mini', BITB: 'Bitwise', ARKB: 'ARK 21Shares',
  HODL: 'VanEck', BTCO: 'Invesco Galaxy', BRRR: 'CoinShares', EZBC: 'Franklin', BTCW: 'WisdomTree',
};

const signedCoins = formatter({ ...wholeCoins, ...signed });
const usd = formatter({ style: 'currency', currency: 'USD', maximumFractionDigits: 0, ...signed });
/** @param {number} n */
const points = (n) => `${signedDecimal(n)} pp`;
/** @param {number} n */
const btcChange = (n) => `${signedCoins(n)} BTC`;

/**
 * Why a metric has no value.
 * @param {Observation} o
 * @param {MetricName} metric
 */
const reason = (o, metric) => explain(o.unavailable[metric]);

const LOOKBACK = 252; // As in src/demand.ts.
/** Whether the percentile still lacks a part of the rates it is ranked against. @param {Observation} o */
const isProvisional = ({ percentile, earlierRates }) => percentile !== null && earlierRates < LOOKBACK;
/** @param {Observation} o */
const earlier = ({ earlierRates }) => `${earlierRates} of ${LOOKBACK} earlier rates`;
const ordinals = new Intl.PluralRules('en-US', { type: 'ordinal' });
/** @param {number} n */
const nth = (n) => `${n}${{ one: 'st', two: 'nd', few: 'rd' }[/** @type {string} */ (ordinals.select(n))] ?? 'th'}`;

/** @param {Observation} o */
const coverage = ({ coverage: { reported, missing, added, closed } }) =>
  [
    `${reported} fund${reported === 1 ? '' : 's'} reported`,
    ...Object.entries({ missing, added, closed }).flatMap(([change, funds]) => (funds.length ? [`${change} ${funds.join(', ')}`] : [])),
  ].join(', ');

/** @type {(import('./common.js').ChartSpec<EtfDemand> & { metric: MetricName })[]} */
const CHARTS = [
  {
    metric: 'demandRatePct', form: 'bars', title: 'Demand rate', baseline: 0,
    sub: ({ period }) => `${period}-session change in BTC holdings, as a percentage of opening holdings`,
    format: percent, tick: (n) => `${short(n)}%`,
  },
  {
    metric: 'momentumPp', form: 'line', title: 'Momentum', baseline: 0,
    sub: ({ period }) => `Demand rate minus the rate ${period === 1 ? 'one session' : `${period} sessions`} earlier, in percentage points`,
    format: points, tick: short,
  },
  {
    metric: 'percentile', form: 'line', title: 'Historical percentile', baseline: 50, ticks: [0, 25, 50, 75, 100],
    sub: () => 'Each demand rate ranked against the 252 before it, or at least 202 of them. The dashed line is the median.',
    format: nth, tick: short, note: (o) => (isProvisional(o) ? `Provisional, among ${earlier(o)}` : ''),
  },
  {
    metric: 'totalHoldingsBtc', form: 'line', title: 'Total holdings',
    sub: () => 'BTC held by all covered funds at the close. This axis doesn’t start at zero.',
    format: btc, tick: short,
  },
  {
    metric: 'estimatedDailyChangeBtc', form: 'bars', title: 'Estimated daily change in BTC', baseline: 0,
    sub: () => 'Change in total holdings since the previous close',
    format: btcChange, tick: short,
  },
  {
    metric: 'dailyFlowUsd', form: 'bars', title: 'Reported daily net flow in USD', baseline: 0,
    sub: ({ isSynthetic, usdSources }) =>
      `From ${usdSources.map((s) => s.name).join(' and ')}, for context only.${
        isSynthetic ? ' These are real, so they don’t match the synthetic holdings.' : ''
      }`,
    format: usd, tick: shortUsd, isHidden: ({ usdSources }) => !usdSources.length,
  },
];

const charts = CHARTS.map((spec) => createChart(spec));
byId('charts').append(...charts.map((chart) => chart.card));

/** @type {EtfDemand} */
let data;

/** @param {Current} now The latest complete session. */
function renderGauge(now) {
  const { period, observations } = data;
  const { demandRatePct: rate, previousDemandRatePct: previous } = now;
  drawDial('Demand rate', rate, observations.map((o) => o.demandRatePct));

  byId('verdict').textContent = now.interpretation;
  const [latest, before] =
    period === 1 ? ['in the latest session', 'in the one before'] : [`over the latest ${period} sessions`, `over the ${period} before`];
  const moved = (/** @type {number} */ r, up = 'rising', down = 'falling', flat = 'no change') =>
    r === 0 ? flat : `${r > 0 ? up : down} ${decimal(Math.abs(r))}%`;
  byId('sentence').textContent =
    rate === null
      ? reason(now, 'demandRatePct')
      : `The funds’ BTC holdings ${moved(rate, 'rose an estimated', 'fell an estimated', 'didn’t change')} ${latest}${
          previous === null ? '' : `, after ${moved(previous)} ${before}`
        }.`;

  /** @type {(metric: MetricName, format: (n: number) => string, note?: string) => [value: string, note: string]} */
  const stat = (metric, format, note = '') => {
    const value = now[metric];
    return value === null ? ['Unavailable', reason(now, metric)] : [format(value), note];
  };
  drawStats([
    [`Estimated ${period}-session net flow`, ...stat('estimatedNetFlowBtc', btcChange)],
    ['Total holdings', ...stat('totalHoldingsBtc', btc)],
    ['Momentum', ...stat('momentumPp', points, `The rate one period earlier was ${percent(previous ?? 0)}`)],
    ['Historical percentile', ...(isProvisional(now)
      ? stat('percentile', (n) => `${nth(n)} · provisional`, `Among ${earlier(now)}`)
      : stat('percentile', nth, 'Ranked against the 252 rates before it'))],
    ['Latest complete session', day(now.date), coverage(now)],
  ]);
}

/**
 * Whether the change was widespread or came from a few funds.
 * @param {Current} now
 */
function describeConcentration({ concentration, demandRatePct, funds }) {
  if (!concentration) return '';
  const { fundCount, topFunds, topSharePct } = concentration;
  const isUp = (demandRatePct ?? 0) > 0;
  const moved = `${fundCount} of ${funds.length} funds ${isUp ? 'rose' : 'fell'}`;
  const names = topFunds.map((id) => FUND_NAMES[id] ?? id).join(' and ');
  if (fundCount === topFunds.length) return `${moved}: ${names}.`;
  const share = Math.round(topSharePct);
  return `${moved}. ${names} accounted for ${share === 100 ? 'nearly all' : `an estimated ${share}%`} of the ${isUp ? 'accumulation' : 'withdrawals'}.`;
}

/** @param {Current} now */
function renderFunds(now) {
  const { funds, demandRatePct, estimatedNetFlowBtc, sources } = now;
  const isKnown = demandRatePct !== null;
  byId('concentration').textContent = describeConcentration(now);
  byId('concentration').hidden = !now.concentration;
  byId('funds').hidden = !isKnown;
  byId('funds-sub').textContent = isKnown
    ? 'Percentage points each fund adds to the demand rate, with its estimated change in BTC and as a percentage of its own holdings.'
    : `Contributions need a demand rate. ${reason(now, 'demandRatePct')}`;
  if (sources.includes('CryptoQuant')) byId('funds-sub').append(' CryptoQuant doesn’t cover every U.S. fund. At least MSBT and DEFI are left out.');
  const widest = Math.max(...funds.map((f) => Math.abs(f.contributionPp ?? 0))) || 1;
  const row = (/** @type {string} */ name, /** @type {number} */ contribution, /** @type {string} */ change, /** @type {Node[]} */ ...bar) =>
    html('li', {}, html('span', {}, html('strong', {}, name), html('small', {}, FUND_NAMES[name] ?? '')), html('span', { className: 'track' }, ...bar), html('span', {}, points(contribution), html('small', {}, change)));
  byId('funds').replaceChildren(
    ...funds.map(({ fundId, contributionPp, estimatedChangeBtc, openingBtc }) => {
      const contribution = contributionPp ?? 0;
      const change = estimatedChangeBtc ?? 0;
      const bar = html('i', { className: contribution < 0 ? 'out' : 'in' });
      bar.style.width = `${(50 * Math.abs(contribution)) / widest}%`;
      // A fund that held nothing has no percentage.
      return row(fundId, contribution, `${btcChange(change)}${openingBtc ? ` (${percent((100 * change) / openingBtc)})` : ''}`, bar);
    }),
    row('All funds', demandRatePct ?? 0, `${btcChange(estimatedNetFlowBtc ?? 0)} (${percent(demandRatePct ?? 0)})`),
  );
}

/** Draws the chosen range in the charts and the table. */
function renderRange() {
  const { period } = data;
  const observations = data.observations.slice(-selected('range'));
  for (const chart of charts) chart.update(data, observations);

  /** @type {[heading: string, cell: (o: Observation) => string][]} */
  const columns = [
    ['Session', (o) => day(o.date)],
    ['Demand rate', cell('demandRatePct', percent)],
    ['Momentum', cell('momentumPp', points)],
    ['Percentile', (o) => `${cell('percentile', String)(o)}${isProvisional(o) ? ', provisional' : ''}`],
    ['Total holdings', cell('totalHoldingsBtc', btc)],
    ['Estimated daily change', cell('estimatedDailyChangeBtc', btcChange)],
    [`Estimated ${period}-session net flow`, cell('estimatedNetFlowBtc', btcChange)],
    ['Reported daily net flow, USD', cell('dailyFlowUsd', usd)],
    [`Reported ${period}-session net flow, USD`, cell('periodFlowUsd', usd)],
    ['Coverage', coverage],
  ];
  // Over one session these would repeat the daily columns. The dollar columns need dollar flows.
  const shown = columns.filter(
    ([heading]) => !heading.includes('1-session') && (data.usdSources.length > 0 || !heading.includes('USD')),
  );
  drawTable(shown, observations);
}

/** @param {EtfDemand} next */
function render(next) {
  data = next;
  const { observations, isSynthetic, usdSources } = data;
  const latest = observations.at(-1);
  if (!latest) return show('empty');
  const now = data.current ?? { ...latest, interpretation: 'Demand rate unavailable', funds: [], concentration: null };

  byId('badge').textContent = isSynthetic ? 'Synthetic demo data' : `Data through ${day(latest.date)} · not live`;
  byId('badge').hidden = false;
  byId('synthetic').hidden = !isSynthetic;
  byId('incomplete').hidden = latest.date === now.date;
  byId('incomplete').textContent = `The gauge shows ${day(now.date)}, the latest complete session. ${reason(latest, 'totalHoldingsBtc')}`;
  byId('sources').replaceChildren(
    `Holdings: ${[...new Set(observations.flatMap((o) => o.sources))].join(', ')}.`,
    ...usdSources.flatMap(({ name, url }, i) => [i ? ', ' : ' Dollar flows: ', html('a', { href: url }, name)]),
    usdSources.length ? '.' : '',
  );

  show('dashboard');
  renderGauge(now);
  renderFunds(now);
  renderRange();
}

byId('range').addEventListener('change', renderRange);
start((period) => `/api/v1/etf-demand?period=${period}`, render);
