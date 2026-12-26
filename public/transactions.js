/** @typedef {import('../src/transactions.ts').TransactionalDemand} TransactionalDemand */
/** @typedef {import('../src/transactions.ts').Observation} Observation */
/** @typedef {import('../src/transactions.ts').Reading} Reading */
/** @typedef {import('../src/transactions.ts').InputName} InputName */
/** @typedef {import('../src/transactions.ts').ComponentName} ComponentName */

import {
  belowBorder, byId, cell, createChart, day, dayRange, drawFeeds, drawScore, drawStats, drawTable, explain, formatter, html, inPoints, rate, selected,
  short, show, signed, spanBefore, start, wholeDay,
} from './common.js';

/** @type {Intl.NumberFormatOptions} One decimal, or more if a small amount would otherwise read as zero. */
const oneDecimal = { minimumFractionDigits: 1, maximumFractionDigits: 1, maximumSignificantDigits: 1, roundingPriority: 'morePrecision' };
const fixed = formatter(oneDecimal);
const signedFixed = formatter({ ...oneDecimal, ...signed });
const whole = formatter({ maximumFractionDigits: 0 });
const threeDigits = formatter({ minimumSignificantDigits: 3, maximumSignificantDigits: 3 });
const ratio = rate(2);

/** @param {string} text */
const bare = (text) => text.replace(/\.0$/, '');
/** @param {number} n */
const points = (n) => inPoints(bare(signedFixed(n)));
/** @param {number} n */
const indexText = (n) => fixed(belowBorder(n));
/** @param {number} n */
const outOf100 = (n) => `${bare(indexText(n))}/100`;

/** @type {Record<ComponentName, { title: string, about: string, format: (n: number) => string, unit: string }>} */
const MEASURES = {
  expenditure: { title: 'Settlement expenditure', about: 'The fees that transactions pay, per block', format: threeDigits, unit: 'BTC' },
  utilisation: { title: 'Network utilisation', about: 'Confirmed transactions per block', format: whole, unit: 'transactions' },
  congestion: { title: 'Settlement congestion', about: 'Pending transactions, compared with how many are confirmed in a day', format: threeDigits, unit: 'days' },
  volume: { title: 'Settlement volume', about: 'BTC transferred per day, including coins that stay with the same owner', format: whole, unit: 'BTC' },
};

/** @type {Record<InputName, [name: string, covers: string]>} */
const INPUTS = {
  feesSats: ['Fees', 'What transactions pay to miners, without the newly created coins.'],
  blocks: ['Blocks', 'Blocks added to the chain.'],
  transactions: ['Confirmed transactions', 'Without the one in each block that pays its miner.'],
  transferredSats: ['BTC transferred', 'Everything these transactions send, change included.'],
  pending: ['Pending transactions', 'Waiting for a block. This is the average of hourly counts by one node, and other nodes can see different numbers.'],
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

/** @type {import('./common.js').ChartSpec<TransactionalDemand>[]} */
const CHARTS = [
  {
    metric: 'score', form: 'line', title: 'Transactional Demand Index', ticks: [0, 20, 40, 60, 80, 100],
    sub: ({ period }) => `${period === 1 ? 'Each day' : `Each period of ${period} days`} compared with the year before it`,
    format: outOf100, tick: short,
    note: (/** @type {Observation} */ { momentum, unavailable }, { period }) =>
      (momentum === null ? `Change unavailable. ${explain(unavailable.momentum)}` : `${points(momentum)} from ${spanBefore(period)}`),
  },
  {
    metric: 'momentum', form: 'bars', title: 'Momentum', baseline: 0,
    sub: ({ period }) => `Change in the index from ${spanBefore(period)}, in index points`,
    format: points, tick: short,
  },
  ...Object.entries(MEASURES).map(([metric, { title, about, format, unit }]) => /** @type {const} */ ({
    metric, form: 'line', title, baseline: 0,
    sub: (/** @type {TransactionalDemand} */ { period }) => (period === 1 ? about : `${about}, over ${period} days`),
    format: (/** @type {number} */ n) => `${format(n)} ${unit}`, tick: short,
  })),
];

const charts = CHARTS.map((spec) => createChart(spec));
byId('charts').append(...charts.map((chart) => chart.card));

/** @type {TransactionalDemand} */
let data;

/** @param {Reading} now */
function renderGauge({ startDate, endDate, score, label, momentum, unavailable }) {
  const { period, previous, dataset, expectedDate, lastCompleteDate, coverage } = data;
  const before = spanBefore(period);
  drawScore(score, score === null ? '—' : bare(indexText(score)), `Transactional Demand Index: ${score === null ? 'unavailable' : `${outOf100(score)} · ${label}`}`);
  byId('verdict').textContent = label ?? 'Index unavailable';

  const moved =
    momentum === null ? `Its change from ${before} is unavailable. ${explain(unavailable.momentum)}`
    : momentum === 0 ? `The index is the same as for ${before}.`
    : `The index ${momentum > 0 ? 'rose' : 'fell'} by ${points(Math.abs(momentum)).replace('+', '')} from ${before}.`;
  byId('sentence').textContent = label === null
    ? explain(unavailable.score)
    : `${period === 1 ? 'On' : `In the ${period} days to`} ${wholeDay(endDate)}, the pressure on Bitcoin’s own settlement network was ${label.toLowerCase()} compared with the past year. ${moved}`;

  const status = dataset === 'synthetic' ? 'Invented demo data' : (lastCompleteDate ?? '') < expectedDate ? `Delayed. ${day(expectedDate)} should be complete by now` : 'Up to date';
  const providers = [...new Set(coverage.flatMap((input) => input.providers))];
  drawStats([
    ['Momentum', momentum === null ? 'Unavailable' : points(momentum), momentum === null ? explain(unavailable.momentum) : `Change in the index from ${before}`],
    [
      'Previous score', previous?.score == null ? 'Unavailable' : outOf100(previous.score),
      previous?.score == null ? explain(previous?.unavailable.score ?? unavailable.momentum) : `${previous.label}, ${dayRange(previous.startDate, previous.endDate)}`,
    ],
    [period === 1 ? 'Gauge day' : 'Gauge period', dayRange(startDate, endDate), `${period === 1 ? 'A full day' : `${period} full days`} in UTC`],
    ['Latest complete day', lastCompleteDate ? day(lastCompleteDate) : 'None', status],
    ['Data source', dataset === 'synthetic' ? 'Generated' : `${providers.length} public source${providers.length === 1 ? '' : 's'}`, list.format(providers)],
  ]);
}

/** @param {Reading} now */
function renderComponents(now) {
  const { components, largestDriver, momentum } = now;
  const largest = components.find(({ name }) => name === largestDriver);
  byId('driver').textContent =
    largest ? `${MEASURES[largest.name].title} changed most, by ${points(largest.pointsChange ?? 0)}.`
    : momentum === null ? `The change from ${spanBefore(data.period)} is unavailable.`
    : `No measure changed from ${spanBefore(data.period)}.`;

  /** @type {(title: (Node | string)[], ...numbers: string[]) => HTMLElement} */
  const row = (title, ...numbers) =>
    html('tr', { role: 'row' }, html('th', { role: 'rowheader', scope: 'row' }, ...title), ...numbers.map((text) => html('td', { role: 'cell' }, text)));
  byId('components').replaceChildren(
    ...components.map((component) => {
      const { name, unit, weight, value, unavailable: why } = component;
      const { title, format } = MEASURES[name];
      return row(
        [
          title,
          ...(component === largest ? ['\u2002', html('em', {}, 'Largest change')] : []),
          html('small', {}, value === null ? '' : `${format(value)} ${unit}`),
          html('small', {}, explain(why.value ?? why.percentile)),
        ],
        cell('percentile', fixed)(component), `${weight}%`, cell('points', fixed)(component), cell('pointsChange', signedFixed)(component),
      );
    }),
    row(['Index'], '', '100%', cell('score', indexText)(now), cell('momentum', signedFixed)(now)),
  );
  // The method section gets its weights from the same answer.
  byId('measures').replaceChildren(
    ...components.map(({ name, weight }) => html('li', {}, html('strong', {}, `${MEASURES[name].title}, ${weight}%.`), ` ${MEASURES[name].about}.`)),
  );
  byId('version').textContent = String(data.method.version);
}

/** @param {Reading} now */
function renderBlocks({ blockProduction: { actual, expected, ratioPct }, unavailable }) {
  drawStats([
    ['Share of the expected blocks', ratioPct === null ? 'Unavailable' : ratio(ratioPct), explain(unavailable.blockRatioPct)],
    ['Actual blocks', actual === null ? 'Unavailable' : whole(actual), ''],
    ['Expected blocks', whole(expected), `${data.method.blocksPerDay} a day, the pace Bitcoin aims for`],
  ], 'block-stats');
}

/** @param {Reading} now */
function renderSources({ startDate, endDate, score }) {
  const { coverage, dataset, expectedDate } = data;
  const isReal = dataset === 'real';
  const late = drawFeeds(data, coverage.map(({ input, providers, ...stored }) => ({
    name: INPUTS[input][0],
    covers: [INPUTS[input][1], ...(isReal && providers.length ? [' From ', ...links(providers), '.'] : [])],
    ...stored,
  })));
  byId('delayed').textContent =
    `Delayed data. ${day(expectedDate)} should be complete by now, but it still lacks ${list.format(late.map(({ name }) => inText(name)))}.${score === null ? '' : ` The gauge shows ${dayRange(startDate, endDate)}.`}`;
  byId('feeds-sub').textContent = isReal
    ? 'Everything comes from free public sources. mempool.space fills in the newest day until Bitcoin Visuals has it.'
    : 'These values are invented.';
}

/** @param {Observation} o */
function coverage(o) {
  const names = /** @type {InputName[]} */ (Object.keys(INPUTS));
  const missing = names.filter((name) => o[name] === null).map((name) => inText(INPUTS[name][0]));
  if (missing.length) return missing.length === names.length ? 'No data' : `Partial, without ${list.format(missing)}`;
  return o.coverage === 1 ? 'Complete' : `Partial, ${whole(24 * (o.coverage ?? 0))} of 24 hourly counts of pending transactions`;
}

/** Draws the chosen range in the charts and the table. */
function renderRange() {
  const observations = data.observations.slice(-selected('range'));
  for (const chart of charts) chart.update(data, observations);
  /** @type {(sats: number) => string} */
  const coins = (sats) => whole(sats / 1e8);
  drawTable([
    ['Day (UTC)', (/** @type {Observation} */ o) => day(o.date)],
    [`${data.period}-day index`, cell('score', indexText)],
    ['Momentum, points', cell('momentum', signedFixed)],
    ['Fees per block, BTC', cell('expenditure', threeDigits)],
    ['Transactions per block', cell('utilisation', whole)],
    ['Congestion, days', cell('congestion', threeDigits)],
    ['BTC transferred per day', cell('volume', whole)],
    ['Blocks, share of expected', cell('blockRatioPct', ratio)],
    ['Fees that day, BTC', cell('feesSats', (n) => threeDigits(n / 1e8))],
    ['Blocks that day', cell('blocks', whole)],
    ['Transactions that day', cell('transactions', whole)],
    ['Pending that day', cell('pending', whole)],
    ['BTC transferred that day', cell('transferredSats', coins)],
    ['Coverage', coverage],
  ], observations);
}

/** @param {TransactionalDemand} next */
function render(next) {
  data = next;
  const { current, dataset, expectedDate, lastCompleteDate } = data;
  if (!current) return show('empty');
  const isSynthetic = dataset === 'synthetic';
  byId('badge').textContent = isSynthetic ? 'Synthetic demo data' : `Data through ${day(current.endDate)} · ${(lastCompleteDate ?? '') < expectedDate ? 'delayed' : 'not live'}`;
  byId('badge').hidden = false;
  byId('synthetic').hidden = !isSynthetic;

  show('dashboard');
  renderGauge(current);
  renderComponents(current);
  renderBlocks(current);
  renderSources(current);
  renderRange();
}

byId('range').addEventListener('change', renderRange);
// Always a whole year, so that another chart range needs no new answer.
start((period) => `/api/v1/transactional-demand?period=${period}&range=1Y`, render);
