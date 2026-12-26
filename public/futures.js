/** @typedef {import('../src/futures.ts').FuturesDemand} FuturesDemand */
/** @typedef {import('../src/futures.ts').Observation} Observation */
/** @typedef {import('../src/futures.ts').Current} Current */
/** @typedef {Exclude<keyof Current, 'interpretation' | 'fundingInterpretation'>} ReadingName */
/** @typedef {import('./common.js').ChartSpec<FuturesDemand> & { metric: keyof Observation, note: (o: Observation, data: FuturesDemand) => string }} FuturesChart */

import {
  btc, byId, cell, createChart, day, decimal, drawDial, drawFeeds, drawStats, drawTable, explain, formatter, percent, rate, selected, short,
  shortUsd, show, signedDecimal, spanBefore, start, wholeDay,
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

/** @type {FuturesChart[]} */
const CHARTS = [
  {
    metric: 'imbalancePct', form: 'bars', title: 'Taker imbalance', baseline: 0,
    sub: ({ period }) => `${period === 1 ? 'Daily taker' : 'Taker'} buys minus sells${period === 1 ? '' : ` over ${period} days`}, as a percentage of both`,
    format: percent, tick: (n) => `${short(n)}%`,
    note: ({ imbalanceChangePp: change, unavailable }, { period }) =>
      (change === null ? `Change unavailable. ${explain(unavailable.imbalanceChangePp)}` : `${signedDecimal(change)} percentage points from ${spanBefore(period)}`),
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

/**
 * @param {Current} now
 * @param {string} newest The newest day of any feed.
 */
function renderGauge(now, newest) {
  const { period, observations, lastCompleteDate } = data;
  const { imbalancePct: imbalance, imbalanceChangePp: change, openInterestBtc, openInterestChangePct, averageFundingPct } = now;
  drawDial('Taker imbalance', imbalance.value, observations.map((o) => o.imbalancePct));

  const span = period === 1 ? 'on' : `in the ${period} days to`;
  const before = spanBefore(period);
  const changed =
    change.value === null ? `. Its change from ${before} is unavailable. ${explain(change.unavailable)}`
    : change.value === 0 ? `, the same as ${before}.`
    : `, ${change.value > 0 ? 'up' : 'down'} ${decimal(Math.abs(change.value))} percentage points from ${before}.`;
  byId('verdict').textContent = now.interpretation;
  byId('sentence').textContent = [
    imbalance.value === null || !imbalance.date
      ? explain(imbalance.unavailable)
      : `Taker imbalance was ${percent(imbalance.value)} ${span} ${wholeDay(imbalance.date)}${changed}`,
    imbalance.value !== null && openInterestChangePct.value !== null && openInterestChangePct.date && openInterestChangePct.date !== imbalance.date
      ? `Open interest ends on ${wholeDay(openInterestChangePct.date)}, so the two aren’t read together.`
      : '',
    averageFundingPct.value !== null && averageFundingPct.date === imbalance.date ? now.fundingInterpretation : '',
  ].filter(Boolean).join(' ');

  /** @type {(name: ReadingName, format: (n: number) => string, note?: string) => [value: string, note: string]} */
  const stat = (name, format, note = '') => {
    const { value, date, unavailable } = now[name];
    if (value === null || !date) return ['Unavailable', explain(unavailable)];
    return [format(value), `${note}${date === newest ? '' : `${note && '. '}Ends on ${day(date)}`}`];
  };
  const over = period === 1 ? 'on the latest day' : `over ${period} days`;
  drawStats([
    ['Open interest', ...stat('openInterestUsd', billions, openInterestBtc.value === null ? explain(openInterestBtc.unavailable) : `About ${btc(openInterestBtc.value)} at that day’s closing price`)],
    [`Change in open interest ${over}`, ...stat('openInterestChangePct', percent, 'Compared in BTC, so a price move alone doesn’t count')],
    [period === 1 ? 'Reported funding rate' : `Average reported funding ${over}`, ...stat('averageFundingPct', funding, now.fundingInterpretation.replace(/\.$/, ''))],
    [`Taker buys ${over}`, ...stat('periodBuyUsd', billions)],
    [`Taker sells ${over}`, ...stat('periodSellUsd', billions)],
    ['Latest complete day', lastCompleteDate ? day(lastCompleteDate) : 'None', 'In UTC, with values from all four sources'],
  ]);
}

function renderFeeds() {
  const { dataset, expectedDate, feeds } = data;
  const late = drawFeeds(data, feeds.map(({ feed, ...stored }) => ({ name: FEEDS[feed][0], url: DOCS + feed, covers: [FEEDS[feed][1]], ...stored })));
  const ends = late.map(({ name, lastDate }) => `${name} ${lastDate ? `until ${day(lastDate)}` : 'not available'}`);
  byId('delayed').textContent = `Delayed or partial data. ${day(expectedDate)} should be complete by now, but it isn’t: ${ends.join(', ')}.`;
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
  /** @type {[heading: string, cell: (o: Observation) => string][]} */
  const columns = [
    ['Day (UTC)', (o) => day(o.date)],
    [`${period}-day imbalance`, cell('imbalancePct', percent)],
    ['Change, percentage points', cell('imbalanceChangePp', signedDecimal)],
    ['Taker buys', cell('takerBuyUsd', dollars)],
    ['Taker sells', cell('takerSellUsd', dollars)],
    ['Open interest', cell('openInterestUsd', dollars)],
    ['Open interest, about', cell('openInterestBtc', btc)],
    [`${period}-day change in open interest`, cell('openInterestChangePct', percent)],
    ['Funding rate', cell('fundingRatePct', exactFunding)],
    [`${period}-day average funding`, cell('averageFundingPct', exactFunding)],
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
  renderGauge(current, newest);
  renderFeeds();
  renderRange();
}

byId('range').addEventListener('change', renderRange);
// The dial's scale fits the whole year, so the range only decides what the charts and the table show.
start((period) => `/api/v1/futures-demand?period=${period}&range=1Y`, render);
