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
const spread = (n) => `${decimal(n)} pp`;
/** @param {number} n */
const times = (n) => `×${decimal(n)}`;
/** @param {number} n */
const btcChange = (n) => `${signedCoins(n)} BTC`;

/**
 * Why a metric has no value.
 * @param {Observation} o
 * @param {MetricName} metric
 */
const reason = (o, metric) => explain(o.unavailable[metric]);

const ordinals = new Intl.PluralRules('en-US', { type: 'ordinal' });
/** @param {number} n */
const nth = (n) => `${Math.round(n)}${{ one: 'st', two: 'nd', few: 'rd' }[/** @type {string} */ (ordinals.select(Math.round(n)))] ?? 'th'}`;

/** How much history a figure has, if it has less than it should. @param {Observation} o @param {Observation['provisional'][number]} metric */
const note = (o, metric) =>
  o.provisional.includes(metric) ? `Provisional, ${metric === 'adjustedRatePct' ? `volatility from ${o.earlierMomentum}` : `among ${o.earlierAdjusted}`} of ${data.method.lookback} earlier sessions` : '';

/** @param {Observation} o */
const coverage = ({ coverage: { reported, missing, added, closed } }) =>
  [
    `${reported} fund${reported === 1 ? '' : 's'} reported`,
    ...Object.entries({ missing, added, closed }).flatMap(([change, funds]) => (funds.length ? [`${change} ${funds.join(', ')}`] : [])),
  ].join(', ');

/** @type {(import('./common.js').ChartSpec<EtfDemand> & { metric: MetricName })[]} */
const CHARTS = [
  {
    metric: 'adjustedRatePct', form: 'bars', title: 'Momentum-adjusted demand', baseline: 0,
    sub: ({ period }) => `${period}-session change in BTC holdings, in percent, times the multiplier from momentum`,
    format: percent, tick: (n) => `${short(n)}%`,
    note: (o) => `${percent(o.demandRatePct)} ${times(o.multiplier)}. ${note(o, 'adjustedRatePct')}`,
  },
  {
    metric: 'momentumPp', form: 'line', title: 'Momentum', baseline: 0,
    sub: ({ period }) => `Change in holdings minus the change ${period === 1 ? 'one session' : `${period} sessions`} earlier, in percentage points`,
    format: points, tick: short,
  },
  {
    metric: 'adjustedPercentile', form: 'line', title: 'Historical percentile', baseline: 50, ticks: [0, 25, 50, 75, 100],
    sub: () => 'Each adjusted reading ranked against the 252 before it, or at least 202 of them. The dashed line is the median.',
    format: nth, tick: short, note: (o) => note(o, 'adjustedPercentile'),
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
  const { period, observations, method: { lookback, momentumWeight } } = data;
  const { demandRatePct: rate, previousDemandRatePct: previous, adjustedRatePct: adjusted, estimatedNetFlowBtc: flow, provisional } = now;
  drawDial('Momentum-adjusted demand', adjusted, observations.map((o) => o.adjustedRatePct));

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
        }. ${
          adjusted === null
            ? `The adjusted reading is unavailable. ${reason(now, 'adjustedRatePct')}`
            : `Momentum ${adjusted === rate ? 'left the model’s reading at' : `${adjusted > rate ? 'raised' : 'lowered'} the model’s reading to`} ${percent(adjusted)}.`
        }`;

  byId('provisional').hidden = !provisional.length;
  byId('provisional').replaceChildren(
    html('strong', {}, 'Provisional:'),
    now.earlierMomentum === lookback && now.earlierAdjusted === lookback
      ? ` some of the ${lookback} earlier readings are provisional themselves.`
      : ` the volatility comes from ${now.earlierMomentum} of ${lookback} earlier sessions${now.adjustedPercentile === null ? '' : `, and the percentile from ${now.earlierAdjusted}`}.`,
  );

  /** @type {(metric: MetricName, format: (n: number) => string, note?: string) => [value: string, note: string]} */
  const stat = (metric, format, note = '') => {
    const value = now[metric];
    return value === null ? ['Unavailable', reason(now, metric)] : [format(value), note];
  };
  const [change, whyNoChange] = stat('demandRatePct', percent);
  const [rank, whyNoRank] = stat('adjustedPercentile', nth,
    `${provisional.includes('adjustedPercentile') ? 'Provisional, among' : 'Among'} ${now.earlierAdjusted} of ${lookback} earlier adjusted readings.`);
  drawStats([
    ['Change in holdings', change, [
      whyNoChange,
      flow === null ? '' : `An estimated ${btcChange(flow)} over ${period === 1 ? 'one session' : `${period} sessions`}.`,
      previous === null ? '' : `The change one period earlier was ${percent(previous)}.`,
    ].filter(Boolean).join(' ')],
    ['Momentum', ...stat('momentumPp', points, now.volatilityPp === null ? '' : `Its volatility is ${spread(now.volatilityPp)}, from ${now.earlierMomentum} of ${lookback} earlier sessions.`)],
    ['Multiplier', ...stat('multiplier', times, explain(now.fallback) || `Between ${1 - momentumWeight} and ${1 + momentumWeight}. Above 1 strengthens the change, and below 1 softens it.`)],
    ['Historical percentile', rank, `${whyNoRank}${now.percentile === null ? '' : ` Without momentum, it would be the ${nth(now.percentile)} among ${now.earlierRates}.`}`],
    ['Total holdings', ...stat('totalHoldingsBtc', btc)],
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
    ? 'Percentage points each fund adds to the change in holdings, with its estimated change in BTC and as a percentage of its own holdings. Momentum plays no part here.'
    : `Contributions need a change in holdings. ${reason(now, 'demandRatePct')}`;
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
  const { period, method: { lookback } } = data;
  const observations = data.observations.slice(-selected('range'));
  for (const chart of charts) chart.update(data, observations);
  /** @type {(isMarked: boolean) => string} */
  const mark = (isMarked) => (isMarked ? ', provisional' : '');

  /** @type {[heading: string, cell: (o: Observation) => string][]} */
  const columns = [
    ['Session', (o) => day(o.date)],
    ['Adjusted reading', (o) => `${cell('adjustedRatePct', percent)(o)}${mark(o.provisional.includes('adjustedRatePct'))}`],
    ['Change in holdings', cell('demandRatePct', percent)],
    ['Momentum', cell('momentumPp', points)],
    ['Volatility', cell('volatilityPp', spread)],
    ['Multiplier', cell('multiplier', times)],
    ['Percentile', (o) => `${cell('adjustedPercentile', (n) => String(Math.round(n)))(o)}${mark(o.provisional.includes('adjustedPercentile'))}`],
    ['Percentile of the change', (o) => `${cell('percentile', String)(o)}${mark(o.percentile !== null && o.earlierRates < lookback)}`],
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
