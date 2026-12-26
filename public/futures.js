/** @typedef {import('../src/futures.ts').FuturesDemand} FuturesDemand */
/** @typedef {import('../src/futures.ts').Observation} Observation */
/** @typedef {import('../src/futures.ts').Current} Current */
/** @typedef {import('../src/futures.ts').MetricName} MetricName */
/** @typedef {import('./common.js').ChartSpec<FuturesDemand> & { metric: keyof Observation, note: (o: Observation, data: FuturesDemand) => string }} FuturesChart */

import {
  btc, byId, cell, createChart, day, decimal, drawDial, drawFeeds, drawStats, drawTable, explain, formatter, html, logarithm, nth, percent, rate,
  selected, short, shortUsd, show, signedDecimal, spanBefore, start, times, wholeDay,
} from './common.js';

const DOCS = 'https://docs.cryptoquant.com/api-reference/btc-market-data/';
/** @type {Record<string, [name: string, covers: string]>} */
const FEEDS = {
  'open-interest': ['Open interest', 'BTC perpetual contracts in USD, USDT and BUSD on Binance, Bitfinex, BitMEX, Bybit, Deribit, Gate.io, HTX, Kraken and OKX'],
  'funding-rates': ['Funding rates', 'One BTC perpetual contract each on Binance, BitMEX, Bybit, Deribit, HTX and OKX'],
  'taker-buy-sell-stats': ['Taker buys and sells', 'The same six contracts as the funding rates'],
  'price-ohlcv': ['BTC price', 'CryptoQuant’s volume-weighted index, only used to convert open interest to BTC'],
};

const dollars = formatter({ style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const billions = formatter({ style: 'currency', currency: 'USD', notation: 'compact', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const funding = rate(4);
const exactFunding = rate(6);

/** Says so if a figure lacks a part of its history. @param {Observation} o @param {Observation['provisional'][number]} metric */
const mark = (o, metric) => (o.provisional.includes(metric) ? 'Provisional' : '');

/** @type {FuturesChart[]} */
const CHARTS = [
  {
    metric: 'adjustedPressure', form: 'bars', title: 'Adjusted futures pressure', baseline: 0,
    sub: ({ period }) => `ln(taker buys ÷ taker sells) ${period === 1 ? 'of each day' : `over ${period} days`}, times the multiplier from open interest and funding`,
    format: logarithm, tick: short,
    note: (o) => `${logarithm(o.logImbalance ?? 0)} ${times(o.multiplier ?? 1)}. ${mark(o, 'adjustedPressure')}`,
  },
  {
    metric: 'takerBuyUsd', against: 'takerSellUsd', form: 'bars', title: 'Daily taker buys and sells', baseline: 0,
    sub: () => 'Buys rise above zero and sells hang below it, in dollars',
    format: (n) => `Buys ${dollars(n)}`, tick: (n) => shortUsd(Math.abs(n)),
    note: ({ takerSellUsd: n, unavailable }) => (n === null ? explain(unavailable.takerSellUsd) : `Sells ${dollars(n)}`),
  },
  {
    metric: 'openInterestUsd', form: 'line', title: 'Open interest',
    sub: () => 'Dollar value of the open contracts covered. This axis doesn’t start at zero.',
    format: dollars, tick: shortUsd,
    note: ({ openInterestBtc, closeUsd, unavailable }) =>
      openInterestBtc === null ? explain(unavailable.openInterestBtc) : `About ${btc(openInterestBtc)} at ${dollars(closeUsd ?? 0)}`,
  },
  {
    metric: 'fundingRatePct', form: 'line', title: 'Reported funding rate', baseline: 0,
    sub: () => 'Above zero, longs pay shorts. Below zero, shorts pay longs.',
    format: exactFunding, tick: (n) => `${short(n)}%`,
    note: ({ fundingRatePct: n }) => (!n ? 'Neither side paid the other' : n > 0 ? 'Longs paid shorts' : 'Shorts paid longs'),
  },
];

const charts = CHARTS.map((spec) => createChart(spec));
byId('charts').append(...charts.map((chart) => chart.card));

/** @type {FuturesDemand} */
let data;

/** Everything beside the gauge belongs to its own day, the newest one that all four sources have. @param {Current} current */
function renderGauge({ adjusted: now, interpretation, averageFundingPct, fundingInterpretation }) {
  const { period, observations, lastCompleteDate, method: { version, lookback, openInterestWeight, fundingWeight } } = data;
  const { date, logImbalance, adjustedPressure, adjustedChange: change, adjustedPercentile, earlierOpenInterest, earlierFunding, earlierAdjusted, fallbacks } = now;
  const reason = (/** @type {MetricName} */ metric) => explain(now.unavailable[metric]);
  drawDial('Adjusted futures pressure', adjustedPressure, observations.map((o) => o.adjustedPressure), logarithm, '');

  const [verdict, ...effect] = interpretation.split(/(?<=\.) /);
  byId('verdict').textContent = verdict.replace(/\.$/, '');
  const before = spanBefore(period);
  const changed =
    change === null ? `Its change from ${before} is unavailable. ${reason('adjustedChange')}`
    : change === 0 ? `It is the same as ${before}.`
    : `It is ${change > 0 ? 'up' : 'down'} ${logarithm(Math.abs(change)).replace('+', '')} from ${before}.`;
  byId('sentence').textContent = adjustedPressure === null
    ? `The adjusted reading is unavailable. ${reason('adjustedPressure')}`
    : [...effect, `The reading covers ${period === 1 ? '' : `the ${period} days to `}${wholeDay(date)}.`, changed].join(' ');

  byId('provisional').hidden = !now.provisional.length;
  byId('provisional').replaceChildren(
    html('strong', {}, 'Provisional:'),
    Math.min(earlierOpenInterest, earlierFunding, earlierAdjusted) === lookback
      ? ` some of the ${lookback} earlier readings are provisional themselves.`
      : ` open interest is compared with ${earlierOpenInterest} of ${lookback} earlier days, funding with ${earlierFunding}${adjustedPercentile === null ? '' : `, and the adjusted reading with ${earlierAdjusted}`}.`,
  );

  /** @type {(metric: MetricName, format: (n: number) => string, ...notes: (string | false)[]) => [value: string, note: string]} */
  const stat = (metric, format, ...notes) => {
    const value = now[metric];
    return [value === null ? 'Unavailable' : format(value), [value === null && reason(metric), ...notes].filter(Boolean).join(' ')];
  };
  const [buys, sells] = [now.periodBuyUsd, now.periodSellUsd];
  const [more, less] = [Math.max(buys ?? 0, sells ?? 0), Math.min(buys ?? 0, sells ?? 0)];
  const most = openInterestWeight + fundingWeight;
  drawStats([
    ['Log imbalance, ln(buys ÷ sells)', ...stat('logImbalance', logarithm,
      buys !== null && sells !== null && (more === less || !less
        ? `Taker buys ${billions(buys)}, taker sells ${billions(sells)}.`
        : `${buys > sells ? 'Buyers' : 'Sellers'} initiated ${decimal(100 * (more / less - 1))}% more, ${billions(more)} against ${billions(less)}.`))],
    ['Growth in open interest', ...stat('openInterestChangePct', percent,
      'Compared in BTC, so a price move alone doesn’t count.',
      now.openInterestVolatilityPp !== null && `Its volatility is ${decimal(now.openInterestVolatilityPp)} pp, from ${earlierOpenInterest} of ${lookback} earlier days.`)],
    [period === 1 ? 'Reported funding rate' : 'Average reported funding', ...stat('averageFundingPct', funding,
      averageFundingPct.date === date && fundingInterpretation,
      now.medianFundingPct !== null && `The median is ${funding(now.medianFundingPct)}, from ${earlierFunding} of ${lookback} earlier days.`)],
    ['Multiplier', ...stat('multiplier', times,
      now.multiplier !== null && `${signedDecimal(now.openInterestAdjustment ?? 0)} from open interest and ${signedDecimal(now.fundingAdjustment ?? 0)} from funding. It stays between ${1 - most} and ${1 + most}.`,
      ...Object.values(fallbacks).map(explain))],
    ['Historical percentile', ...stat('adjustedPercentile', nth,
      adjustedPercentile !== null && `${mark(now, 'adjustedPercentile') ? 'Provisional, among' : 'Among'} ${earlierAdjusted} of ${lookback} earlier adjusted readings.`)],
    ['Latest complete day', lastCompleteDate ? day(lastCompleteDate) : 'None', 'In UTC, with values from all four sources'],
  ]);
  byId('version').textContent = String(version);
}

function renderFeeds() {
  const { dataset, expectedDate, lastCompleteDate, feeds } = data;
  const late = drawFeeds(data, feeds.map(({ feed, ...stored }) => ({ name: FEEDS[feed][0], url: DOCS + feed, covers: [FEEDS[feed][1]], ...stored })));
  const ends = late.map(({ name, lastDate }) => `${name} ${lastDate ? `until ${day(lastDate)}` : 'not available'}`);
  byId('delayed').textContent = `Delayed or partial data. ${day(expectedDate)} should be complete by now, but it isn’t: ${ends.join(', ')}.${
    lastCompleteDate ? ` The gauge shows ${day(lastCompleteDate)}, the latest complete day.` : ''}`;
  byId('feeds-sub').textContent = dataset === 'real'
    ? 'Everything comes from CryptoQuant. The sources don’t cover the same contracts, so compare their directions rather than their sizes.'
    : 'These values are invented. The links describe the real sources.';
}

/** @param {Observation} o */
function coverage(o) {
  const missing = [
    o.openInterestUsd === null && 'open interest', o.fundingRatePct === null && 'funding rate',
    (o.takerBuyUsd === null || o.takerSellUsd === null) && 'taker volume', o.closeUsd === null && 'BTC price',
  ].filter(Boolean);
  return missing.length === 4 ? 'No data' : missing.length ? `Partial, without ${missing.join(' or ')}` : 'Complete';
}

/** Draws the chosen range in the charts and the table. */
function renderRange() {
  const { period } = data;
  const observations = data.observations.slice(-selected('range'));
  for (const chart of charts) chart.update(data, observations);
  /** @type {(metric: Observation['provisional'][number], format: (n: number) => string) => (o: Observation) => string} */
  const marked = (metric, format) => (o) => `${cell(metric, format)(o)}${mark(o, metric) && ', provisional'}`;
  /** @type {[heading: string, cell: (o: Observation) => string][]} */
  const columns = [
    ['Day (UTC)', (o) => day(o.date)],
    [`${period}-day adjusted pressure`, marked('adjustedPressure', logarithm)],
    ['Change', cell('adjustedChange', logarithm)],
    ['Percentile', marked('adjustedPercentile', (n) => String(Math.round(n)))],
    ['Log imbalance', cell('logImbalance', logarithm)],
    ['Multiplier', cell('multiplier', times)],
    ['Taker buys', cell('takerBuyUsd', dollars)],
    ['Taker sells', cell('takerSellUsd', dollars)],
    ['Open interest', cell('openInterestUsd', dollars)],
    ['Open interest, about', cell('openInterestBtc', btc)],
    [`${period}-day growth in open interest`, cell('openInterestChangePct', percent)],
    ['Funding rate', cell('fundingRatePct', exactFunding)],
    [`${period}-day average funding`, cell('averageFundingPct', exactFunding)],
    ['Median funding before', cell('medianFundingPct', exactFunding)],
    ['BTC price', cell('closeUsd', dollars)],
    ['Coverage', coverage],
  ];
  // Over one day the average is the day's own rate.
  drawTable(columns.filter(([heading]) => heading !== '1-day average funding'), observations);
}

/** @param {FuturesDemand} next */
function render(next) {
  data = next;
  const { current, dataset, expectedDate, observations } = data;
  const newest = observations.at(-1)?.date;
  if (!current || !newest) return show('empty');
  const isSynthetic = dataset === 'synthetic';
  byId('badge').textContent = isSynthetic ? 'Synthetic demo data' : `Data through ${day(newest)} · ${newest < expectedDate ? 'delayed' : 'not live'}`;
  byId('badge').hidden = false;
  byId('synthetic').hidden = !isSynthetic;

  show('dashboard');
  renderGauge(current);
  renderFeeds();
  renderRange();
}

byId('range').addEventListener('change', renderRange);
// The dial's scale fits the whole year, so the range only decides what the charts and the table show.
start((period) => `/api/v1/futures-demand?period=${period}&range=1Y`, render);
