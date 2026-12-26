/** @typedef {import('../src/transactions.ts').TransactionalDemand} TransactionalDemand */
/** @typedef {import('../src/transactions.ts').Observation} Observation */
/** @typedef {import('../src/transactions.ts').Current} Current */
/** @typedef {import('../src/transactions.ts').InputName} InputName */
/** @typedef {import('../src/transactions.ts').MetricName} MetricName */

import {
  belowBorder, byId, cell, createChart, day, dayRange, drawFeeds, drawScore, drawStats, drawTable, explain, formatter, html, inPoints, logarithm,
  percent, selected, short, show, signed, signedDecimal, spanBefore, start, threeDigits, times, wholeDay,
} from './common.js';

/** @type {Intl.NumberFormatOptions} One decimal, or more if a small amount would otherwise read as zero. */
const oneDecimal = { minimumFractionDigits: 1, maximumFractionDigits: 1, maximumSignificantDigits: 1, roundingPriority: 'morePrecision' };
const fixed = formatter(oneDecimal);
const signedFixed = formatter({ ...oneDecimal, ...signed });
const whole = formatter({ maximumFractionDigits: 0 });

/** @param {string} text */
const bare = (text) => text.replace(/\.0$/, '');
/** @param {number} n */
const points = (n) => inPoints(bare(signedFixed(n)));
/** @param {number} n */
const scoreText = (n) => fixed(belowBorder(n));
/** @param {number} n */
const outOf100 = (n) => `${bare(scoreText(n))}/100`;
/** @param {number} n */
const coins = (n) => `${threeDigits(n)} BTC`;
/** The change that a momentum stands for. @param {number} logarithm */
const growth = (logarithm) => percent(100 * Math.expm1(logarithm));

/** @type {Record<InputName, [name: string, covers: string]>} */
const INPUTS = {
  feesSats: ['Fees', 'What transactions pay to miners, without the newly created coins.'],
  blocks: ['Blocks', 'Blocks added to the chain.'],
  pendingFeesSats: ['Pending fees', 'What all transactions that wait for a block offer together. This is the average of hourly readings by one node, and other nodes can see different amounts.'],
};
/** @type {Record<string, string>} */
const PROVIDERS = {
  'Bitcoin Visuals': 'https://bitcoinvisuals.com/',
  'mempool.space': 'https://mempool.space/',
  'Johoe’s Mempool Statistics': 'https://johoe.jochen-hoenicke.de/queue/',
};
const list = new Intl.ListFormat('en-GB'); // “A, B and C”, as in the rest of the text.
/**
 * For the middle of a sentence. Keeps “BTC” as it is.
 * @param {string} name
 */
const inText = (name) => name.replace(/^[A-Z](?=[a-z])/, (letter) => letter.toLowerCase());
/** @param {string[]} providers */
const links = (providers) =>
  list.formatToParts(providers).map(({ value }) => (PROVIDERS[value] ? html('a', { href: PROVIDERS[value] }, value) : value));

/** Says so if a figure lacks a part of its history. @param {Observation} o @param {Observation['provisional'][number]} metric */
const mark = (o, metric) => (o.provisional.includes(metric) ? 'Provisional' : '');

/** @type {(import('./common.js').ChartSpec<TransactionalDemand> & { metric: MetricName })[]} */
const CHARTS = [
  {
    metric: 'score', form: 'line', title: 'Transactional demand', ticks: [0, 20, 40, 60, 80, 100],
    sub: ({ period }) => `Adjusted fees of ${period === 1 ? 'each day' : `each ${period} days`}, ranked against those of the 365 days before`,
    format: outOf100, tick: short,
    note: (/** @type {Observation} */ o, { period }) =>
      `${o.scoreChange === null ? `Change unavailable. ${explain(o.unavailable.scoreChange)}` : `${points(o.scoreChange)} from ${spanBefore(period)}.`} ${mark(o, 'score')}`,
  },
  {
    metric: 'adjustedFeesPerBlock', form: 'line', title: 'Adjusted fees per block', baseline: 0,
    sub: ({ period }) => `A model estimate: fees per block${period === 1 ? '' : ` over ${period} days`}, times the multiplier from pending fees and momentum`,
    format: coins, tick: short,
    note: (/** @type {Observation} */ o) => `${coins(o.feesPerBlock ?? 0)}${o.multiplier === null ? '' : ` ${times(o.multiplier)}`}. ${mark(o, 'adjustedFeesPerBlock')}`,
  },
  {
    metric: 'pendingFeesBtc', form: 'line', title: 'Pending fees', baseline: 0,
    sub: ({ period }) => `What all waiting transactions offer together, on average ${period === 1 ? 'over the day' : `over ${period} days`}`,
    format: coins, tick: short,
  },
  {
    metric: 'pendingBlocks', form: 'line', title: 'Pending fees in blocks', baseline: 0,
    sub: () => 'How many blocks’ worth of the current fees are waiting. It can’t tell how long a confirmation takes.',
    format: (n) => `${threeDigits(n)} blocks`, tick: short,
    note: (/** @type {Observation} */ { medianPendingBlocks: median }) => (median === null ? '' : `The median before was ${threeDigits(median)}`),
  },
];

const charts = CHARTS.map((spec) => createChart(spec));
byId('charts').append(...charts.map((chart) => chart.card));

/** @type {TransactionalDemand} */
let data;

/** @param {Current} now */
function renderGauge(now) {
  const { period, expectedDate, lastCompleteDate, method: { version, lookback, pendingWeight, momentumWeight } } = data;
  const { date, score, label, scoreChange, feesPerBlock, feeMomentum, earlierPending, earlierPendingAboveZero, earlierMomentum, earlierAdjusted } = now;
  const reason = (/** @type {MetricName} */ metric) => explain(now.unavailable[metric]);
  const before = spanBefore(period);
  drawScore(score, score === null ? '—' : bare(scoreText(score)), `Transactional demand: ${score === null ? 'unavailable' : `${outOf100(score)} · ${label}`}`);
  byId('verdict').textContent = label ?? 'Score unavailable';

  const paid = feesPerBlock === null ? '' : `Transactions paid ${coins(feesPerBlock)} per block ${period === 1 ? 'on' : `in the ${period} days to`} ${wholeDay(date)}.`;
  const moved =
    scoreChange === null ? `The score’s change from ${before} is unavailable. ${reason('scoreChange')}`
    : scoreChange === 0 ? `The score is the same as for ${before}.`
    : `The score ${scoreChange > 0 ? 'rose' : 'fell'} by ${points(Math.abs(scoreChange)).replace('+', '')} from ${before}.`;
  byId('sentence').textContent = [paid, now.interpretation, score === null ? `The score is unavailable. ${reason('score')}` : moved].filter(Boolean).join(' ');

  const earlier = Math.min(earlierPending, earlierPendingAboveZero);
  byId('provisional').hidden = !now.provisional.length;
  byId('provisional').replaceChildren(
    html('strong', {}, 'Provisional:'),
    Math.min(earlier, earlierMomentum, earlierAdjusted) === lookback
      ? ` some of the ${lookback} earlier readings are provisional themselves.`
      : ` pending fees are compared with ${earlier} of ${lookback} earlier days, momentum with ${earlierMomentum}${score === null ? '' : `, and the adjusted fees with ${earlierAdjusted}`}.`,
  );

  /** @type {(metric: MetricName, format: (n: number) => string, ...notes: (string | false)[]) => [value: string, note: string]} */
  const stat = (metric, format, ...notes) => {
    const value = now[metric];
    return [value === null ? 'Unavailable' : format(value), [value === null && reason(metric), ...notes].filter(Boolean).join(' ')];
  };
  const most = pendingWeight + momentumWeight;
  drawStats([
    ['Fees per block', ...stat('feesPerBlock', coins,
      feeMomentum !== null && `${growth(feeMomentum)} from ${before}. As a logarithm, this momentum is ${logarithm(feeMomentum)}.`)],
    ['Pending fees', ...stat('pendingFeesBtc', coins, `What all waiting transactions offer together, on average over ${period === 1 ? 'the day' : `${period} days`}.`)],
    ['Pending fees in blocks', ...stat('pendingBlocks', threeDigits,
      'At the current fees per block.',
      now.medianPendingBlocks !== null && `The median is ${threeDigits(now.medianPendingBlocks)}, from ${earlierPending} of ${lookback} earlier days.`)],
    ['Multiplier', ...stat('multiplier', times,
      now.multiplier !== null && `${signedDecimal(now.pendingAdjustment ?? 0)} from pending fees and ${signedDecimal(now.momentumAdjustment ?? 0)} from momentum. It stays between ${1 - most} and ${1 + most}.`,
      ...Object.values(now.fallbacks).map(explain))],
    ['Adjusted fees per block', ...stat('adjustedFeesPerBlock', coins,
      now.adjustedFeesPerBlock !== null && `A model estimate.${score === null ? '' : ` The score ranks it among ${earlierAdjusted} of ${lookback} earlier ones.`}`)],
    ['Latest complete day', lastCompleteDate ? day(lastCompleteDate) : 'None',
      data.dataset !== 'synthetic' && (lastCompleteDate ?? '') < expectedDate ? `Delayed. ${day(expectedDate)} should be complete by now` : 'In UTC, with fees, blocks and pending fees'],
  ]);
  byId('version').textContent = String(version);
}

/** @param {Current} now */
function renderSources({ startDate, date, score }) {
  const { coverage, dataset, expectedDate } = data;
  const isReal = dataset === 'real';
  const late = drawFeeds(data, coverage.map(({ input, providers, ...stored }) => ({
    name: INPUTS[input][0],
    covers: [INPUTS[input][1], ...(isReal && providers.length ? [' From ', ...links(providers), '.'] : [])],
    ...stored,
  })));
  byId('delayed').textContent =
    `Delayed data. ${day(expectedDate)} should be complete by now, but it still lacks ${list.format(late.map(({ name }) => inText(name)))}.${score === null ? '' : ` The gauge shows ${dayRange(startDate, date)}.`}`;
  byId('feeds-sub').textContent = isReal
    ? 'Everything comes from free public sources. mempool.space fills in the newest day until Bitcoin Visuals has it.'
    : 'These values are invented.';
}

/** @param {Observation} o */
function coverage(o) {
  const names = /** @type {InputName[]} */ (Object.keys(INPUTS));
  const missing = names.filter((name) => o[name] === null).map((name) => inText(INPUTS[name][0]));
  if (missing.length) return missing.length === names.length ? 'No data' : `Partial, without ${list.format(missing)}`;
  return o.coverage === 1 ? 'Complete' : `Partial, ${whole(24 * (o.coverage ?? 0))} of 24 hourly readings of pending fees`;
}

/** Draws the chosen range in the charts and the table. */
function renderRange() {
  const observations = data.observations.slice(-selected('range'));
  for (const chart of charts) chart.update(data, observations);
  /** @type {(metric: Observation['provisional'][number], format: (n: number) => string) => (o: Observation) => string} */
  const marked = (metric, format) => (o) => `${cell(metric, format)(o)}${mark(o, metric) && ', provisional'}`;
  const inCoins = (/** @type {number} */ sats) => threeDigits(sats / 1e8);
  drawTable([
    ['Day (UTC)', (/** @type {Observation} */ o) => day(o.date)],
    [`${data.period}-day score`, marked('score', scoreText)],
    ['Change, points', cell('scoreChange', signedFixed)],
    ['Adjusted fees per block, BTC', marked('adjustedFeesPerBlock', threeDigits)],
    ['Fees per block, BTC', cell('feesPerBlock', threeDigits)],
    ['Multiplier', cell('multiplier', times)],
    ['Pending fees, BTC', cell('pendingFeesBtc', threeDigits)],
    ['In blocks', cell('pendingBlocks', threeDigits)],
    ['Median before', cell('medianPendingBlocks', threeDigits)],
    ['Momentum', cell('feeMomentum', logarithm)],
    ['Fees that day, BTC', cell('feesSats', inCoins)],
    ['Blocks that day', cell('blocks', whole)],
    ['Pending fees that day, BTC', cell('pendingFeesSats', inCoins)],
    ['Coverage', coverage],
  ], observations);
}

/** @param {TransactionalDemand} next */
function render(next) {
  data = next;
  const { current, dataset, expectedDate, lastCompleteDate } = data;
  if (!current) return show('empty');
  const isSynthetic = dataset === 'synthetic';
  byId('badge').textContent = isSynthetic ? 'Synthetic demo data' : `Data through ${day(current.date)} · ${(lastCompleteDate ?? '') < expectedDate ? 'delayed' : 'not live'}`;
  byId('badge').hidden = false;
  byId('synthetic').hidden = !isSynthetic;

  show('dashboard');
  renderGauge(current);
  renderSources(current);
  renderRange();
}

byId('range').addEventListener('change', renderRange);
// Always a whole year, so that another chart range needs no new answer.
start((period) => `/api/v1/transactional-demand?period=${period}&range=1Y`, render);
