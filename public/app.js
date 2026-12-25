/** @typedef {import('../src/demand.ts').EtfDemand} EtfDemand */
/** @typedef {import('../src/demand.ts').Observation} Observation */
/** @typedef {import('../src/demand.ts').Current} Current */
/** @typedef {import('../src/demand.ts').MetricName} MetricName */

const CHART_HEIGHT = 220;

/** @type {Record<string, string>} */
const FUND_NAMES = {
  IBIT: 'BlackRock', FBTC: 'Fidelity', GBTC: 'Grayscale', BTC: 'Grayscale Mini', BITB: 'Bitwise', ARKB: 'ARK 21Shares',
  HODL: 'VanEck', BTCO: 'Invesco Galaxy', BRRR: 'CoinShares', EZBC: 'Franklin', BTCW: 'WisdomTree',
};

/** @param {string} id */
const byId = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

/**
 * Number of sessions chosen in a radio group.
 * @param {'period' | 'range'} name
 */
const selected = (name) =>
  Number(/** @type {HTMLInputElement} */ (document.querySelector(`input[name=${name}]:checked`)).value);

/** @param {Intl.NumberFormatOptions} options */
function formatter(options) {
  const { format } = new Intl.NumberFormat('en-US', options);
  return (/** @type {number} */ n) => format(n).replace('-', '−');
}
/** @type {Intl.NumberFormatOptions} */
const signed = { signDisplay: 'exceptZero' };
// The significant digits only matter for tiny values, so that a real change never reads as zero.
/** @type {Intl.NumberFormatOptions} */
const twoDecimals = { minimumFractionDigits: 2, maximumFractionDigits: 2, maximumSignificantDigits: 1, roundingPriority: 'morePrecision' };
/** @type {Intl.NumberFormatOptions} */
const wholeCoins = { maximumFractionDigits: 0, maximumSignificantDigits: 2, roundingPriority: 'morePrecision' };

const decimal = formatter(twoDecimals);
const signedDecimal = formatter({ ...twoDecimals, ...signed });
const coins = formatter(wholeCoins);
const signedCoins = formatter({ ...wholeCoins, ...signed });
const usd = formatter({ style: 'currency', currency: 'USD', maximumFractionDigits: 0, ...signed });
const short = formatter({ notation: 'compact', maximumFractionDigits: 4 });
const shortUsd = formatter({ style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 1 });
/** @param {number} n */
const percent = (n) => `${signedDecimal(n)}%`;
/** @param {number} n */
const points = (n) => `${signedDecimal(n)} pp`;
/** @param {number} n */
const btc = (n) => `${coins(n)} BTC`;
/** @param {number} n */
const btcChange = (n) => `${signedCoins(n)} BTC`;

const dayFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });
const weekFormat = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const monthFormat = new Intl.DateTimeFormat('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
/** @param {string} date */
const day = (date) => dayFormat.format(new Date(date));

/**
 * Why a metric has no value.
 * @param {Observation} o
 * @param {MetricName} metric
 */
const reason = (o, metric) => (o.unavailable[metric]?.detail ?? '').replace(/\d{4}-\d{2}-\d{2}/g, day);

/** @param {Observation} o */
const coverage = ({ coverage: { reported, missing, added, closed } }) =>
  [
    `${reported} fund${reported === 1 ? '' : 's'} reported`,
    ...Object.entries({ missing, added, closed }).flatMap(([change, funds]) => (funds.length ? [`${change} ${funds.join(', ')}`] : [])),
  ].join(', ');

/**
 * @template {keyof HTMLElementTagNameMap} T
 * @param {T} tag
 * @param {Partial<HTMLElementTagNameMap[T]>} properties
 * @param {(Node | string)[]} children
 * @returns {HTMLElementTagNameMap[T]}
 */
function html(tag, properties, ...children) {
  const element = Object.assign(document.createElement(tag), properties);
  element.append(...children);
  return element;
}

/**
 * @param {string} tag
 * @param {Record<string, string | number>} attributes
 * @param {string} [text]
 */
function svg(tag, attributes, text) {
  const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
  if (text !== undefined) element.textContent = text;
  return element;
}

/** @param {'loading' | 'error' | 'empty' | 'dashboard'} view */
function show(view) {
  for (const id of ['loading', 'error', 'empty', 'dashboard']) byId(id).hidden = id !== view;
}

/**
 * The next 1, 2, 5, 10, 20… at or above a positive number.
 * @param {number} n
 */
function roundUp(n) {
  const power = 10 ** Math.floor(Math.log10(n));
  return power * ([1, 2, 5].find((m) => m * power >= n) ?? 10);
}

/**
 * Round-number axis ticks that span the values.
 * @param {number[]} values
 */
function niceTicks(values) {
  const [low, high] = [Math.min(...values), Math.max(...values)];
  const step = roundUp((high - low || Math.abs(high) || 1) / 4);
  const first = Math.floor(low / step);
  const last = Math.max(Math.ceil(high / step), first + 1);
  return Array.from({ length: last - first + 1 }, (_, i) => (first + i) * step);
}

/**
 * Sessions that begin a new month, or a new week on short ranges, with their labels.
 * @param {Observation[]} observations
 * @returns {[index: number, label: string][]}
 */
function dateTicks(observations) {
  const byWeek = observations.length < 100;
  const format = byWeek ? weekFormat : monthFormat;
  const dates = observations.map((o) => new Date(o.date));
  const starts = dates.flatMap((date, i) => {
    if (i === 0) return [];
    const before = dates[i - 1];
    const isStart = byWeek ? date.getUTCDay() < before.getUTCDay() : date.getUTCMonth() !== before.getUTCMonth();
    return isStart ? [i] : [];
  });
  return (starts.length ? starts : [0]).map((i) => [i, format.format(dates[i])]);
}

/**
 * @typedef {object} ChartSpec
 * @property {MetricName} metric
 * @property {'line' | 'bars'} form Bars are coloured by sign.
 * @property {string} title
 * @property {(data: EtfDemand) => string} sub
 * @property {(value: number) => string} format
 * @property {(value: number) => string} tick
 * @property {number} [baseline] Marked with a line. Zero is always kept in view.
 * @property {number[]} [ticks] A fixed axis. Otherwise the axis fits the data.
 */
/** @type {ChartSpec[]} */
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
    sub: () => 'Each demand rate ranked against the 252 before it. The dashed line is the median.',
    format: (n) => `${n} of 100`, tick: short,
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
    format: usd, tick: shortUsd,
  },
];

/**
 * One metric's card: axes, resizing, and a hover, tap and arrow-key readout.
 * @param {ChartSpec} spec
 * @returns {{ card: HTMLElement, update: (data: EtfDemand, observations: Observation[]) => void }}
 */
function createChart({ metric, form, title, sub, format, tick, baseline, ticks: fixedTicks }) {
  /** @type {Observation[]} */
  let observations = [];
  /** @type {{ left: number, slot: number, x: (index: number) => number } | undefined} */
  let plot;
  /** @type {number | null} */
  let active = null;
  /** @type {(index: number | null) => void} */
  let highlight = () => {};

  const heading = html('h2', { id: `chart-${metric}`, textContent: title });
  const subheading = html('p', { className: 'sub' });
  const empty = html('p', { className: 'unavailable' });
  const host = html('div', { className: 'chart', tabIndex: 0 });
  const [value, date, note] = [html('strong', {}), html('span', {}), html('span', {})];
  const tooltip = html('div', { className: 'tooltip', hidden: true }, value, date, note);
  const card = html('section', { className: 'card' }, heading, subheading, empty, host);
  card.setAttribute('aria-labelledby', heading.id);
  // A slider lets screen readers announce each session as the arrow keys move.
  host.setAttribute('role', 'slider');
  host.setAttribute('aria-labelledby', heading.id);
  host.setAttribute('aria-valuemin', '0');

  /** @param {number} index */
  const clamp = (index) => Math.max(0, Math.min(observations.length - 1, index));

  /** @param {number} index */
  function describe(index) {
    const o = observations[index];
    const amount = o[metric];
    value.textContent = amount === null ? 'Unavailable' : format(amount);
    date.textContent = day(o.date);
    note.textContent = reason(o, metric);
    host.setAttribute('aria-valuenow', String(index));
    host.setAttribute('aria-valuetext', `${date.textContent}: ${value.textContent}. ${note.textContent}`);
  }

  /** @param {number | null} index */
  function select(index) {
    active = index;
    highlight(index);
    tooltip.hidden = index === null;
    if (index === null || !plot) return;
    describe(index);
    const x = plot.x(index);
    const beside = x > host.clientWidth / 2 ? x - tooltip.offsetWidth - 12 : x + 12;
    tooltip.style.left = `${Math.max(0, Math.min(beside, host.clientWidth - tooltip.offsetWidth))}px`;
  }

  function draw() {
    const width = host.clientWidth;
    const values = observations.map((o) => o[metric]);
    const known = values.filter((v) => v !== null);
    if (!width || !known.length) return;
    const ticks = fixedTicks ?? niceTicks(baseline === undefined ? known : [baseline, ...known]);
    const [left, right, top, bottom] = [60, width - 8, 12, CHART_HEIGHT - 28];
    const slot = (right - left) / observations.length;
    const [low, high] = [ticks[0], ticks[ticks.length - 1]];
    const x = (/** @type {number} */ i) => left + (i + 0.5) * slot;
    const y = (/** @type {number} */ v) => bottom - ((v - low) / (high - low)) * (bottom - top);
    const root = svg('svg', { width, height: CHART_HEIGHT, 'aria-hidden': 'true' });

    for (const t of ticks) {
      root.append(
        svg('line', { class: 'grid', x1: left, x2: right, y1: y(t), y2: y(t) }),
        svg('text', { class: 'tick', x: left - 6, y: y(t), dy: '0.32em', 'text-anchor': 'end' }, tick(t)),
      );
    }
    const dates = dateTicks(observations);
    const every = Math.ceil((70 * dates.length) / (right - left));
    for (const [n, [i, text]] of dates.entries()) {
      if (n % every || x(i) + 30 > width) continue; // Skip labels that would collide or be cut off.
      root.append(svg('text', { class: 'tick', x: x(i), y: CHART_HEIGHT - 8, 'text-anchor': 'middle' }, text));
    }

    const crosshair = svg('line', { class: 'crosshair', y1: top, y2: bottom });
    root.append(crosshair);
    const mark = (form === 'bars' ? drawBars : drawLine)(root, values, { slot, x, y });
    if (baseline !== undefined) {
      const line = svg('line', { class: baseline ? 'reference' : 'zero', x1: left, x2: right, y1: y(baseline), y2: y(baseline) });
      form === 'bars' ? root.append(line) : crosshair.before(line);
    }
    plot = { left, slot, x };
    highlight = (index) => {
      crosshair.toggleAttribute('hidden', index === null);
      crosshair.setAttribute('x1', String(x(index ?? 0)));
      crosshair.setAttribute('x2', String(x(index ?? 0)));
      mark(index);
    };
    host.replaceChildren(root, tooltip);
    select(active);
  }

  /** @param {PointerEvent} event */
  function selectNearest(event) {
    if (!plot) return;
    const offset = event.clientX - host.getBoundingClientRect().left - plot.left;
    select(clamp(Math.floor(offset / plot.slot)));
  }
  host.addEventListener('pointermove', selectNearest);
  host.addEventListener('pointerdown', selectNearest);
  // After a tap the readout stays until the reader taps elsewhere.
  host.addEventListener('pointerleave', (event) => event.pointerType === 'mouse' && select(null));
  document.addEventListener('pointerdown', (event) => {
    if (!host.contains(/** @type {Node} */ (event.target))) select(null);
  });
  host.addEventListener('focus', () => active === null && select(observations.length - 1));
  host.addEventListener('blur', () => select(null));
  host.addEventListener('keydown', (event) => {
    const last = observations.length - 1;
    const from = active ?? last;
    const to = { ArrowLeft: from - 1, ArrowRight: from + 1, Home: 0, End: last }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    select(clamp(to));
  });
  new ResizeObserver(draw).observe(host);

  return {
    card,
    update(data, next) {
      observations = next;
      active = null;
      card.hidden = metric === 'dailyFlowUsd' && !data.usdSources.length;
      subheading.textContent = sub(data);
      const latest = next[next.length - 1];
      host.hidden = next.every((o) => o[metric] === null);
      empty.hidden = !host.hidden;
      empty.textContent = `Unavailable. ${reason(latest, metric)}`;
      host.setAttribute('aria-valuemax', String(next.length - 1));
      describe(next.length - 1);
      draw();
    },
  };
}

/** @typedef {{ slot: number, x: (index: number) => number, y: (value: number) => number }} Scale */

/**
 * A line that breaks wherever a value is missing. Returns its highlighter.
 * @param {SVGElement} root
 * @param {(number | null)[]} values
 * @param {Scale} scale
 */
function drawLine(root, values, { x, y }) {
  const d = values.map((v, i) => {
    if (v === null) return '';
    const point = `${x(i)} ${y(v)}`;
    return (values[i - 1] ?? null) === null ? `M${point}L${point}` : `L${point}`;
  });
  const dot = svg('circle', { class: 'dot', r: 4 });
  root.append(svg('path', { class: 'line', d: d.join('') }), dot);
  const latest = values.findLastIndex((v) => v !== null);
  return (/** @type {number | null} */ index) => {
    const i = index ?? latest;
    const v = values[i];
    dot.toggleAttribute('hidden', v === null);
    dot.setAttribute('cx', String(x(i)));
    dot.setAttribute('cy', String(y(v ?? 0)));
  };
}

/**
 * Bars from zero, with none where a value is missing. Returns their highlighter.
 * @param {SVGElement} root
 * @param {(number | null)[]} values
 * @param {Scale} scale
 */
function drawBars(root, values, { slot, x, y }) {
  const width = Math.min(24, Math.max(1, slot - Math.min(2, slot * 0.35)));
  const zero = y(0);
  const bars = values.map((v, i) => {
    if (v === null) return null;
    const [start, end, tip] = [x(i) - width / 2, x(i) + width / 2, y(v)];
    const r = Math.min(4, width / 4, Math.abs(zero - tip)); // Rounded at the tip, square at zero.
    const shoulder = tip + r * Math.sign(zero - tip);
    const d = `M${start} ${zero}V${shoulder}Q${start} ${tip} ${start + r} ${tip}H${end - r}Q${end} ${tip} ${end} ${shoulder}V${zero}Z`;
    return svg('path', { class: `bar ${v < 0 ? 'out' : 'in'}`, d });
  });
  root.append(...bars.filter((bar) => bar !== null));
  return (/** @type {number | null} */ index) => bars.forEach((bar, i) => bar?.classList.toggle('active', i === index));
}

const charts = CHARTS.map(createChart);
byId('charts').append(...charts.map((chart) => chart.card));

/** @type {EtfDemand} */
let data;

/** @param {Current} now The latest complete session. */
function renderGauge(now) {
  const { period, observations } = data;
  const { demandRatePct: rate, previousDemandRatePct: previous } = now;
  const largest = Math.max(0.01, ...[now, ...observations].map((o) => Math.abs(o.demandRatePct ?? 0)));
  const scale = roundUp(largest);
  const share = (100 * Math.abs(rate ?? 0)) / scale;
  byId('gauge-out').setAttribute('stroke-dasharray', `${(rate ?? 0) < 0 ? share : 0} 100`);
  byId('gauge-in').setAttribute('stroke-dasharray', `${(rate ?? 0) > 0 ? share : 0} 100`);
  /** Marks centred on every multiple of a round step. The dial is 180 units long. */
  const marks = (/** @type {string} */ id, /** @type {number} */ step, /** @type {number} */ width) => {
    byId(id).setAttribute('stroke-dasharray', `${width} ${(90 * step) / scale - width}`);
    byId(id).setAttribute('stroke-dashoffset', String(width / 2));
  };
  marks('gauge-major', roundUp(scale / 5), 0.5);
  marks('gauge-minor', roundUp(scale / 25), 0.9); // Gaps that cut the band into blocks of one small step.
  byId('gauge-pointer').toggleAttribute('hidden', rate === null);
  byId('gauge-pointer').setAttribute('transform', `rotate(${(90 * (rate ?? 0)) / scale} 160 164)`);
  byId('gauge-low').textContent = `−${short(scale)}%`;
  byId('gauge-high').textContent = `+${short(scale)}%`;
  byId('gauge-value').textContent = rate === null ? '—' : percent(rate);
  byId('gauge').setAttribute(
    'aria-label',
    rate === null ? 'No demand rate' : `Demand rate ${percent(rate)}, on a scale from −${short(scale)}% to +${short(scale)}%`,
  );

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
  /** @type {[label: string, value: string, note: string][]} */
  const stats = [
    [`Estimated ${period}-session net flow`, ...stat('estimatedNetFlowBtc', btcChange)],
    ['Total holdings', ...stat('totalHoldingsBtc', btc)],
    ['Momentum', ...stat('momentumPp', points, `The rate one period earlier was ${percent(previous ?? 0)}`)],
    ['Historical percentile', ...stat('percentile', (n) => `${n} of 100`, 'Ranked against the 252 rates before it')],
    ['Latest complete session', day(now.date), coverage(now)],
  ];
  byId('stats').replaceChildren(
    ...stats.map(([label, value, note]) =>
      html('div', {}, html('dt', {}, label), html('dd', {}, value), ...(note ? [html('dd', { className: 'note' }, note)] : [])),
    ),
  );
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

  /** @type {(metric: MetricName, format: (n: number) => string) => (o: Observation) => string} */
  const cell = (metric, format) => (o) => {
    const value = o[metric];
    return value === null ? '—' : format(value);
  };
  /** @type {[heading: string, cell: (o: Observation) => string][]} */
  const columns = [
    ['Session', (o) => day(o.date)],
    ['Demand rate', cell('demandRatePct', percent)],
    ['Momentum', cell('momentumPp', points)],
    ['Percentile', cell('percentile', String)],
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
  byId('table-head').replaceChildren(html('tr', {}, ...shown.map(([heading]) => html('th', { scope: 'col' }, heading))));
  byId('table-body').replaceChildren(
    ...observations.toReversed().map((o) => html('tr', {}, ...shown.map(([, text]) => html('td', {}, text(o))))),
  );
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

async function load() {
  const period = selected('period');
  // Keep the current view, dimmed, while another period loads.
  if (byId('dashboard').hidden) show('loading');
  byId('dashboard').ariaBusy = 'true';
  try {
    const response = await fetch(`/api/v1/etf-demand?period=${period}`);
    if (!response.ok) throw new Error(`The server responded with status ${response.status}.`);
    const next = await response.json();
    if (period !== selected('period')) return; // A newer choice is already loading.
    render(next);
  } catch (error) {
    if (period !== selected('period')) return;
    console.error(error);
    byId('error-detail').textContent = error instanceof Error ? error.message : String(error);
    show('error');
  }
  byId('dashboard').ariaBusy = 'false';
}

byId('retry').addEventListener('click', load);
byId('period').addEventListener('change', load);
byId('range').addEventListener('change', renderRange);
load();
