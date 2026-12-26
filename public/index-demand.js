/** @typedef {import('../src/demand-index.ts').DemandIndex} DemandIndex */
/** @typedef {import('../src/demand-index.ts').Input} Input */
/** @typedef {import('../src/demand-index.ts').InputName} InputName */

import { belowBorder, byId, day, dayRange, decimal, drawScore, drawStats, explain, formatter, html, inPoints, percent, selected, signed, signedDecimal, wholeDay } from './common.js';

/** @type {Record<InputName, { name: string, days: string, history: string, read: (value: number) => string, of: string }>} */
const ROWS = {
  etf: { name: 'ETFs', days: 'U.S. trading session', history: 'ETF sessions', read: percent, of: 'of BTC holdings' },
  futures: { name: 'futures', days: 'day', history: 'futures days', read: percent, of: 'taker imbalance' },
  onchain: { name: 'on-chain settlement', days: 'day', history: 'on-chain days', read: (value) => outOf100(belowBorder(value)), of: 'settlement pressure' },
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

/** @param {DemandIndex} data */
function drawIndex({ weekEnding, score, label, previousScore, change: moved, unavailable, inputs }) {
  const sinceLastWeek = moved === null ? 'Weekly change unavailable' : `${inPoints(change(moved))} since last week`;
  const partial = inputs.filter(({ isProvisional }) => isProvisional);
  byId('provisional').hidden = !partial.length;
  if (partial.length) {
    const histories = partial.map(({ name, history: { available, full }, adjustment }) => {
      const isWhole = available === full && (adjustment?.earlierMomentum ?? full) === full;
      const more = !adjustment ? '' : isWhole ? ' (some provisional themselves)' : ` (volatility from ${adjustment.earlierMomentum})`;
      return `${isWhole ? '' : `${available} of `}${full} ${ROWS[name].history}${more}`;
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
  const { days, read, of } = ROWS[name];
  const row = byId(name);
  const part = (/** @type {string} */ selector) => /** @type {HTMLElement} */ (row.querySelector(selector));
  // The on-chain score is its reading, so both must look the same.
  part('.score strong').textContent = input?.score == null ? '—' : (name === 'onchain' ? read : outOf100)(input.score);
  const period = selected(`${name}Period`);
  part('.dates').textContent = input
    ? `${period} ${days}${period === 1 ? '' : 's'}, ${dayRange(input.startDate, input.endDate)}${input.endDate < weekEnding ? `. Markets were closed on ${wholeDay(weekEnding)}.` : ''}`
    : '';
  const adjusted = input?.adjustment?.adjustedRatePct;
  part('.value').replaceChildren(...(input?.value == null ? [] : [html('strong', {}, read(adjusted ?? input.value)), ` ${adjusted == null ? of : 'momentum-adjusted'} · ${input.interpretation}`]));
  part('.why').textContent = explain(input?.unavailable.score);
  if (name === 'etf') drawAdjustment(input);
  row.ariaBusy = 'false';
}

/** Every step from the change in ETF holdings to its score. @param {Input | undefined} input */
function drawAdjustment(input) {
  const adjustment = input?.adjustment;
  byId('adjustment').hidden = !adjustment;
  if (!adjustment) return;
  const { earlierMomentum, fallback, unavailable } = adjustment;
  const { available, full } = input.history;
  const pp = (/** @type {number} */ n) => `${signedDecimal(n)} pp`;
  /** @type {[label: string, value: number | null, format: (n: number) => string, note: string][]} */
  const steps = [
    ['Change in holdings', input.value, percent, explain(input.unavailable.value)],
    ['Change one period earlier', adjustment.previousDemandRatePct, percent, explain(unavailable.previousDemandRatePct)],
    ['Momentum, the difference', adjustment.momentumPp, pp, ''],
    ['Its volatility', adjustment.volatilityPp, (n) => `${decimal(n)} pp`, `From ${earlierMomentum} of ${full} earlier sessions`],
    ['Multiplier', adjustment.multiplier, (n) => `×${decimal(n)}`, explain(fallback)],
    ['Adjusted reading', adjustment.adjustedRatePct, percent, ''],
    ['Score', input.score, outOf100, `Ranked among ${available} of ${full} earlier sessions`],
  ];
  drawStats(steps.map(([label, value, format, note]) => [label, value === null ? '—' : format(value), note]), 'steps');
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
