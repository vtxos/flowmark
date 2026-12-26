/** @typedef {import('../src/demand-index.ts').DemandIndex} DemandIndex */
/** @typedef {import('../src/demand-index.ts').Input} Input */
/** @typedef {import('../src/demand-index.ts').InputName} InputName */

import {
  byId, day, dayRange, decimal, drawScore, drawStats, explain, formatter, html, inPoints, logarithm, percent, rate, selected, signed, signedDecimal,
  threeDigits, times, wholeDay,
} from './common.js';

const coins = (/** @type {number} */ n) => `${threeDigits(n)} BTC`;
/**
 * How each row names and writes its reading before and after its adjustment.
 * @type {Record<InputName, { name: string, days: string, history: string, read: (value: number) => string, of: string, adjusted: string }>}
 */
const ROWS = {
  etf: { name: 'ETFs', days: 'U.S. trading session', history: 'ETF sessions', read: percent, of: 'of BTC holdings', adjusted: 'momentum-adjusted' },
  futures: { name: 'futures', days: 'day', history: 'futures days', read: logarithm, of: 'log imbalance', adjusted: 'adjusted pressure' },
  onchain: { name: 'on-chain settlement', days: 'day', history: 'on-chain days', read: coins, of: 'fees per block', adjusted: 'adjusted fees per block' },
};
const NAMES = /** @type {InputName[]} */ (Object.keys(ROWS));

const oneDecimal = formatter({ maximumFractionDigits: 1 });
const signedOneDecimal = formatter({ maximumFractionDigits: 1, ...signed });
/** One decimal at most. Rounds like the server, whose label goes by this number. */
const number = (/** @type {number} */ n) => oneDecimal(Number(n.toFixed(1)));
const outOf100 = (/** @type {number} */ n) => `${number(n)}/100`;
const change = (/** @type {number} */ n) => signedOneDecimal(Number(n.toFixed(1)));
const list = new Intl.ListFormat('en-GB'); // “A, B and C”, as in the rest of the text.

/** For screen readers, which don't get the dial's number any other way. */
const unseen = (/** @type {string} */ text) => html('span', { className: 'unseen' }, text);

/** What a row shows and ranks: its reading after the adjustment. @param {Input} input */
const adjustedOf = ({ name, adjustment }) =>
  adjustment && (name === 'etf' ? adjustment.adjustedRatePct : name === 'futures' ? adjustment.adjustedPressure : adjustment.adjustedFeesPerBlock);
/** The fewest earlier sessions or days that any part of the adjustment is based on. @param {Input} input */
const calibration = ({ name, adjustment }) =>
  !adjustment ? 0
  : name === 'etf' ? adjustment.earlierMomentum
  : name === 'futures' ? Math.min(adjustment.earlierOpenInterest, adjustment.earlierFunding)
  : Math.min(adjustment.earlierPending, adjustment.earlierPendingAboveZero, adjustment.earlierMomentum);

/** @param {DemandIndex} data */
function drawIndex({ weekEnding, score, label, previousScore, change: moved, unavailable, inputs }) {
  const sinceLastWeek = moved === null ? 'Weekly change unavailable' : `${inPoints(change(moved))} since last week`;
  const partial = inputs.filter(({ isProvisional }) => isProvisional);
  byId('provisional').hidden = !partial.length;
  if (partial.length) {
    const histories = partial.map((input) => {
      const { name, history: { available, full } } = input;
      const usual = calibration(input);
      const isWhole = Math.min(available, usual) === full;
      return `${isWhole ? '' : `${available} of `}${full} ${ROWS[name].history} (${isWhole ? 'some provisional themselves' : `${name === 'etf' ? 'volatility' : 'calibrated'} from ${usual}`})`;
    });
    byId('provisional').replaceChildren(html('strong', {}, 'Provisional:'), ` compared with ${list.format(histories)}.`);
  }
  byId('week').textContent = `Week ending Friday, ${wholeDay(weekEnding)}`;
  if (score === null) {
    const missing = inputs.filter((input) => input.score === null).map(({ name }) => ROWS[name].name.replace('ETFs', 'ETF'));
    drawScore(null, '—', 'Bitcoin Demand Index: unavailable');
    byId('result').replaceChildren(html('h2', {}, 'Index unavailable'));
    byId('sentence').textContent = `The index needs all three scores. The ${list.format(missing)} score${missing.length === 1 ? ' is' : 's are'} unavailable.`;
    return;
  }
  const mark = partial.length ? ' · Provisional' : '';
  drawScore(score, number(score), `Bitcoin Demand Index: ${number(score)} / 100 · ${label} · ${sinceLastWeek}${mark}`);
  byId('result').replaceChildren(unseen(`${number(score)} / 100 · `), html('h2', {}, label ?? ''), unseen(' · '), html('span', {}, sinceLastWeek), unseen(mark));
  byId('sentence').textContent = previousScore === null
    ? `For the week before: ${explain(unavailable.previousScore)}`
    : `It was ${number(previousScore)} the week before. ${list.format(
        inputs.map(({ name, pointsChange }, i) => `${ROWS[name].name}${i ? '' : ' changed it'} by ${i ? change(pointsChange ?? 0) : inPoints(change(pointsChange ?? 0))}`),
      )}.`;
}

/**
 * @param {InputName} name
 * @param {Input | undefined} input Left out when nothing could be loaded.
 * @param {string} [weekEnding]
 */
function drawRow(name, input, weekEnding = '') {
  const { days, read, of, adjusted: adjustedName } = ROWS[name];
  const row = byId(name);
  const part = (/** @type {string} */ selector) => /** @type {HTMLElement} */ (row.querySelector(selector));
  part('.score strong').textContent = input?.score == null ? '—' : outOf100(input.score);
  const period = selected(`${name}Period`);
  part('.dates').textContent = input
    ? `${period} ${days}${period === 1 ? '' : 's'}, ${dayRange(input.startDate, input.endDate)}${input.endDate < weekEnding ? `. Markets were closed on ${wholeDay(weekEnding)}.` : ''}`
    : '';
  const adjusted = input ? adjustedOf(input) : null;
  part('.value').replaceChildren(...(input?.value == null ? [] : [
    html('strong', {}, read(adjusted ?? input.value)), ` ${[adjusted === null ? of : adjustedName, input.interpretation].filter(Boolean).join(' · ')}`,
  ]));
  part('.why').textContent = explain(input?.unavailable.score);
  part('details').hidden = !input?.adjustment;
  if (input?.adjustment) drawStats(stepsOf(input).map(([label, value, format, ...notes]) => [label, value === null ? '—' : format(value), notes.filter(Boolean).join(' ')]), `${name}-steps`);
  row.ariaBusy = 'false';
}

/**
 * Every step from what the sources report to the score of a row.
 * @param {Input} input
 * @returns {[label: string, value: number | null, format: (n: number) => string, ...notes: (string | false)[]][]}
 */
function stepsOf({ name, value, adjustment, score, history: { available, full }, unavailable }) {
  if (!adjustment) return [];
  const pp = (/** @type {number} */ n) => `${signedDecimal(n)} pp`;
  const earlier = (/** @type {number} */ count) => `${count} of ${full} earlier ${name === 'etf' ? 'sessions' : 'days'}`;
  const why = explain(unavailable.value);
  if (name === 'etf') {
    const { previousDemandRatePct, momentumPp, volatilityPp, multiplier, adjustedRatePct, earlierMomentum, fallback, unavailable: reasons } = adjustment;
    return [
      ['Change in holdings', value, percent, why],
      ['Change one period earlier', previousDemandRatePct, percent, explain(reasons.previousDemandRatePct)],
      ['Momentum, the difference', momentumPp, pp],
      ['Its volatility', volatilityPp, (n) => `${decimal(n)} pp`, `From ${earlier(earlierMomentum)}`],
      ['Multiplier', multiplier, times, explain(fallback)],
      ['Adjusted reading', adjustedRatePct, percent],
      ['Score', score, outOf100, `Ranked among ${earlier(available)}`],
    ];
  }
  if (name === 'futures') {
    const {
      openInterestChangePct, openInterestVolatilityPp, openInterestAdjustment, averageFundingPct, medianFundingPct, fundingVolatilityPp, fundingAdjustment, multiplier,
      adjustedPressure, earlierOpenInterest, earlierFunding, fallbacks, unavailable: reasons,
    } = adjustment;
    return [
      ['Log imbalance, ln(buys ÷ sells)', value, logarithm, why],
      ['Growth in open interest', openInterestChangePct, percent, explain(reasons.openInterestChangePct),
        openInterestVolatilityPp !== null && `Volatility ${decimal(openInterestVolatilityPp)} pp, from ${earlier(earlierOpenInterest)}`],
      ['It adds to the multiplier', openInterestAdjustment, signedDecimal, explain(fallbacks.openInterestAdjustment)],
      ['Average funding', averageFundingPct, rate(4), explain(reasons.averageFundingPct),
        medianFundingPct !== null && fundingVolatilityPp !== null && `Median ${rate(4)(medianFundingPct)}, volatility ${rate(4)(fundingVolatilityPp).replace('%', ' pp')}, from ${earlier(earlierFunding)}`],
      ['It adds to the multiplier', fundingAdjustment, signedDecimal, explain(fallbacks.fundingAdjustment)],
      ['Multiplier', multiplier, times],
      ['Adjusted pressure', adjustedPressure, logarithm],
      ['Score', score, outOf100, `Ranked among ${earlier(available)}`],
    ];
  }
  const {
    pendingFeesBtc, pendingBlocks, medianPendingBlocks, pendingAdjustment, feeMomentum, momentumVolatility, momentumAdjustment, multiplier, adjustedFeesPerBlock,
    earlierPending, earlierMomentum, fallbacks, unavailable: reasons,
  } = adjustment;
  return [
    ['Fees per block', value, coins, why],
    ['Pending fees', pendingFeesBtc, coins, explain(reasons.pendingFeesBtc)],
    ['In blocks of these fees', pendingBlocks, threeDigits, medianPendingBlocks !== null && `Median ${threeDigits(medianPendingBlocks)}, from ${earlier(earlierPending)}`],
    ['They add to the multiplier', pendingAdjustment, signedDecimal, explain(fallbacks.pendingAdjustment)],
    ['Momentum, ln(fees ÷ fees before)', feeMomentum, logarithm, explain(reasons.feeMomentum),
      momentumVolatility !== null && `Volatility ${decimal(momentumVolatility)}, from ${earlier(earlierMomentum)}`],
    ['It adds to the multiplier', momentumAdjustment, signedDecimal, explain(fallbacks.momentumAdjustment)],
    ['Multiplier', multiplier, times],
    ['Adjusted fees per block', adjustedFeesPerBlock, coins, 'A model estimate'],
    ['Score', score, outOf100, `Ranked among ${earlier(available)}`],
  ];
}

/** @param {DemandIndex} data */
function render(data) {
  const { dataMode, weekEnding, newestWeek, inputs, methodologyVersion } = data;
  const isDemo = dataMode === 'demo';
  byId('badge').textContent = isDemo ? 'Synthetic demo data' : `Week ending ${day(weekEnding)} · not live`;
  byId('badge').hidden = false;
  byId('synthetic').hidden = !isDemo;
  byId('older').hidden = !newestWeek;
  byId('older').textContent = newestWeek
    ? `This is the week ending ${wholeDay(weekEnding)}. The one ending ${wholeDay(newestWeek.weekEnding)} has no index yet. ${explain(newestWeek.unavailable)}`
    : '';
  drawIndex(data);
  for (const input of inputs) {
    drawRow(input.name, input, weekEnding);
    byId(`${input.name}-source`).textContent = input.sources.length ? `Source: ${list.format(input.sources)}.` : '';
  }
  byId('version').textContent = String(methodologyVersion);
}

/** @type {Partial<Record<InputName, number>>} The period that each row's figures belong to. */
let drawn = {};
/** Counts the requests, so that only the answer to the newest one is ever shown. */
let newest = 0;

async function load() {
  const request = ++newest;
  const periods = /** @type {Record<InputName, number>} */ (Object.fromEntries(NAMES.map((name) => [name, selected(`${name}Period`)])));
  byId('index').ariaBusy = 'true';
  byId('result').textContent = 'Calculating…';
  drawScore(null, '…', 'Bitcoin Demand Index: calculating');
  byId('retry').hidden = true;
  for (const name of NAMES) byId(name).ariaBusy = String(drawn[name] !== periods[name]);
  try {
    const response = await fetch(`/api/v1/demand-index?etfPeriod=${periods.etf}&futuresPeriod=${periods.futures}&onchainPeriod=${periods.onchain}`);
    if (!response.ok) throw new Error(`The server responded with status ${response.status}.`);
    const data = await response.json();
    if (request !== newest) return;
    drawn = periods;
    render(data);
  } catch (error) {
    if (request !== newest) return;
    console.error(error);
    // A row whose period hasn't changed keeps its figures.
    for (const name of NAMES.filter((name) => drawn[name] !== periods[name])) {
      delete drawn[name];
      drawRow(name, undefined);
    }
    drawScore(null, '—', 'Bitcoin Demand Index: unavailable');
    byId('result').replaceChildren(html('h2', {}, 'Index unavailable'));
    byId('week').textContent = '';
    byId('provisional').hidden = true;
    byId('older').hidden = true;
    byId('sentence').textContent = `It couldn’t be loaded. ${error instanceof Error ? error.message : error}`;
    byId('retry').hidden = false;
  }
  byId('index').ariaBusy = 'false';
}

for (const name of NAMES) byId(name).addEventListener('change', load);
byId('retry').addEventListener('click', load);
load();
