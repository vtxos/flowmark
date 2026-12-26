// What the pages share: formatting, the dial, the charts, the table and loading.

const CHART_HEIGHT = 220;

/**
 * One session or day. Each null metric has its reason in `unavailable`.
 * @typedef {{ date: string, unavailable: Partial<Record<string, { detail: string }>>, [metric: string]: any }} Point
 */

/** @param {string} id */
export const byId = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

/**
 * Number of sessions or days chosen in a radio group.
 * @param {string} name
 */
export const selected = (name) =>
  Number(/** @type {HTMLInputElement} */ (document.querySelector(`input[name=${name}]:checked`)).value);

/** @param {Intl.NumberFormatOptions} options */
export function formatter(options) {
  const { format } = new Intl.NumberFormat('en-US', options);
  return (/** @type {number} */ n) => format(n).replace('-', '−');
}
/** @type {Intl.NumberFormatOptions} */
export const signed = { signDisplay: 'exceptZero' };
// The significant digits only matter for tiny values, so that a real change never reads as zero.
/** @type {Intl.NumberFormatOptions} */
const twoDecimals = { minimumFractionDigits: 2, maximumFractionDigits: 2, maximumSignificantDigits: 1, roundingPriority: 'morePrecision' };
/** @type {Intl.NumberFormatOptions} */
export const wholeCoins = { maximumFractionDigits: 0, maximumSignificantDigits: 2, roundingPriority: 'morePrecision' };

export const decimal = formatter(twoDecimals);
export const signedDecimal = formatter({ ...twoDecimals, ...signed });
export const threeDigits = formatter({ minimumSignificantDigits: 3, maximumSignificantDigits: 3 });
/** For natural logarithms of ratios, which are mostly small. */
export const logarithm = formatter({ ...twoDecimals, minimumFractionDigits: 4, maximumFractionDigits: 4, ...signed });
const coins = formatter(wholeCoins);
export const short = formatter({ notation: 'compact', maximumFractionDigits: 4 });
export const shortUsd = formatter({ style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 1 });
/** @param {number} n */
export const percent = (n) => `${signedDecimal(n)}%`;
/** @param {number} n */
export const times = (n) => `×${decimal(n)}`;
const ordinals = new Intl.PluralRules('en-US', { type: 'ordinal' });
/** @param {number} n */
export const nth = (n) => `${Math.round(n)}${{ one: 'st', two: 'nd', few: 'rd' }[/** @type {string} */ (ordinals.select(Math.round(n)))] ?? 'th'}`;
/**
 * For a rate that is a percentage already. Has no plus sign, and shows more decimals only where needed.
 * @param {number} decimals
 */
export const rate = (decimals) => {
  const format = formatter({ ...twoDecimals, maximumFractionDigits: decimals });
  return (/** @type {number} */ n) => `${format(n)}%`;
};
/** @param {number} n */
export const btc = (n) => `${coins(n)} BTC`;
/**
 * An on-chain index just below the border of a label is rounded down, so that 59.97 never reads as "60" next to "Moderate".
 * @param {number} n
 */
export const belowBorder = (n) => (n % 20 >= 19.95 ? Math.floor(10 * n) / 10 : n);
/** @param {string} amount How many index points, as the page writes it. */
export const inPoints = (amount) => `${amount} point${/^\D?1$/.test(amount) ? '' : 's'}`;

const dayFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });
const weekFormat = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const monthFormat = new Intl.DateTimeFormat('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
/** @param {string} date */
export const day = (date) => dayFormat.format(new Date(date));
/**
 * For running text, where a date should stay on one line.
 * @param {string} date
 */
export const wholeDay = (date) => day(date).replaceAll(' ', '\u00a0');
/**
 * Can only break around the dash, where the format has thin spaces.
 * @param {string} first
 * @param {string} last
 */
export const dayRange = (first, last) => dayFormat.formatRange(new Date(first), new Date(last)).replaceAll(' ', '\u00a0');
/** @param {number} period */
export const spanBefore = (period) => (period === 1 ? 'the day before' : `the ${period} days before`);

/**
 * An explanation from the server, with its dates as the page writes them.
 * @param {{ detail: string } | null | undefined} reason
 */
export const explain = (reason) => (reason?.detail ?? '').replace(/\d{4}-\d{2}-\d{2}/g, day);

/**
 * A table cell with a dash for a missing value.
 * @template {string} M
 * @param {M} metric
 * @param {(n: number) => string} format
 * @returns {(point: Record<M, number | null>) => string}
 */
export const cell = (metric, format) => (point) => {
  const value = point[metric];
  return value === null ? '—' : format(value);
};

/**
 * @template {keyof HTMLElementTagNameMap} T
 * @param {T} tag
 * @param {Partial<HTMLElementTagNameMap[T]>} properties
 * @param {(Node | string)[]} children
 * @returns {HTMLElementTagNameMap[T]}
 */
export function html(tag, properties, ...children) {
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
export function show(view) {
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
 * Points that begin a new month, or a new week on short ranges, with their labels.
 * @param {Point[]} points
 * @returns {[index: number, label: string][]}
 */
function dateTicks(points) {
  const byWeek = points.length < 100;
  const format = byWeek ? weekFormat : monthFormat;
  const dates = points.map((o) => new Date(o.date));
  const starts = dates.flatMap((date, i) => {
    if (i === 0) return [];
    const before = dates[i - 1];
    const isStart = byWeek ? date.getUTCDay() < before.getUTCDay() : date.getUTCMonth() !== before.getUTCMonth();
    return isStart ? [i] : [];
  });
  return (starts.length ? starts : [0]).map((i) => [i, format.format(dates[i])]);
}

/**
 * @template D The endpoint's whole answer.
 * @typedef {object} ChartSpec
 * @property {string} metric
 * @property {string} [against] A second metric, drawn as bars down from zero.
 * @property {'line' | 'bars'} form Bars are coloured by sign.
 * @property {string} title
 * @property {(data: D) => string} sub
 * @property {(value: number) => string} format
 * @property {(point: any, data: D) => string} [note] A last line for the readout.
 * @property {(value: number) => string} tick
 * @property {number} [baseline] Marked with a line. Zero is always kept in view.
 * @property {number[]} [ticks] A fixed axis. Otherwise the axis fits the data.
 * @property {(data: D) => boolean} [isHidden]
 */

/**
 * One metric's card: axes, resizing, and a hover, tap and arrow-key readout.
 * @template D
 * @param {ChartSpec<D>} spec
 * @returns {{ card: HTMLElement, update: (data: D, points: Point[]) => void }}
 */
export function createChart({ metric, against, form, title, sub, format, note: describeMore, tick, baseline, ticks: fixedTicks, isHidden }) {
  /** @type {D} */
  let data;
  /** @type {Point[]} */
  let points = [];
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
  // A slider lets screen readers announce each point as the arrow keys move.
  host.setAttribute('role', 'slider');
  host.setAttribute('aria-labelledby', heading.id);
  host.setAttribute('aria-valuemin', '0');

  /** @param {number} index */
  const clamp = (index) => Math.max(0, Math.min(points.length - 1, index));

  /** @param {number} index */
  function describe(index) {
    const point = points[index];
    const amount = point[metric];
    value.textContent = amount === null ? 'Unavailable' : format(amount);
    date.textContent = day(point.date);
    note.textContent = amount === null ? explain(point.unavailable[metric]) : (describeMore?.(point, data) ?? '');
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
    /** @type {(number | null)[][]} */
    const series = [points.map((o) => o[metric])];
    if (against) series.push(points.map((o) => (o[against] === null ? null : -o[against])));
    const known = series.flat().filter((v) => v !== null);
    if (!width || !known.length) return;
    const ticks = fixedTicks ?? niceTicks(baseline === undefined ? known : [baseline, ...known]);
    const [left, right, top, bottom] = [60, width - 8, 12, CHART_HEIGHT - 28];
    const slot = (right - left) / points.length;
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
    const dates = dateTicks(points);
    const every = Math.ceil((70 * dates.length) / (right - left));
    for (const [n, [i, text]] of dates.entries()) {
      if (n % every || x(i) + 30 > width) continue; // Skip labels that would collide or be cut off.
      root.append(svg('text', { class: 'tick', x: x(i), y: CHART_HEIGHT - 8, 'text-anchor': 'middle' }, text));
    }

    const crosshair = svg('line', { class: 'crosshair', y1: top, y2: bottom });
    root.append(crosshair);
    const marks = series.map((values) => (form === 'bars' ? drawBars : drawLine)(root, values, { slot, x, y }));
    if (baseline !== undefined) {
      const line = svg('line', { class: baseline ? 'reference' : 'zero', x1: left, x2: right, y1: y(baseline), y2: y(baseline) });
      form === 'bars' ? root.append(line) : crosshair.before(line);
    }
    plot = { left, slot, x };
    highlight = (index) => {
      crosshair.toggleAttribute('hidden', index === null);
      crosshair.setAttribute('x1', String(x(index ?? 0)));
      crosshair.setAttribute('x2', String(x(index ?? 0)));
      for (const mark of marks) mark(index);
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
  host.addEventListener('focus', () => active === null && select(points.length - 1));
  host.addEventListener('blur', () => select(null));
  host.addEventListener('keydown', (event) => {
    const last = points.length - 1;
    const from = active ?? last;
    const to = { ArrowLeft: from - 1, ArrowRight: from + 1, Home: 0, End: last }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    select(clamp(to));
  });
  new ResizeObserver(draw).observe(host);

  return {
    card,
    update(nextData, next) {
      data = nextData;
      points = next;
      active = null;
      card.hidden = isHidden?.(data) ?? false;
      subheading.textContent = sub(data);
      host.hidden = next.every((o) => o[metric] === null);
      empty.hidden = !host.hidden;
      empty.textContent = `Unavailable. ${explain(next[next.length - 1].unavailable[metric])}`;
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

/**
 * Points the dial at a percentage or another signed value. Its scale is centred on zero and has room for the others too.
 * @param {string} name What the dial shows, for screen readers.
 * @param {number | null} value
 * @param {(number | null)[]} others
 * @param {(n: number) => string} format
 * @param {string} unit Follows the numbers at both ends of the scale.
 */
export function drawDial(name, value, others, format = percent, unit = '%') {
  const scale = roundUp(Math.max(0.01, ...[value, ...others].map((n) => Math.abs(n ?? 0))));
  const share = (100 * Math.abs(value ?? 0)) / scale;
  byId('gauge-out').setAttribute('stroke-dasharray', `${(value ?? 0) < 0 ? share : 0} 100`);
  byId('gauge-in').setAttribute('stroke-dasharray', `${(value ?? 0) > 0 ? share : 0} 100`);
  /** Marks centred on every multiple of a round step. The dial is 180 units long. */
  const marks = (/** @type {string} */ id, /** @type {number} */ step, /** @type {number} */ width) => {
    byId(id).setAttribute('stroke-dasharray', `${width} ${(90 * step) / scale - width}`);
    byId(id).setAttribute('stroke-dashoffset', String(width / 2));
  };
  marks('gauge-major', roundUp(scale / 5), 0.5);
  marks('gauge-minor', roundUp(scale / 25), 0.9); // Gaps that cut the band into blocks of one small step.
  byId('gauge-pointer').toggleAttribute('hidden', value === null);
  byId('gauge-pointer').setAttribute('transform', `rotate(${(90 * (value ?? 0)) / scale} 160 164)`);
  const [low, high] = ['−', '+'].map((sign) => `${sign}${short(scale)}${unit}`);
  byId('gauge-low').textContent = low;
  byId('gauge-high').textContent = high;
  byId('gauge-value').textContent = value === null ? '—' : format(value);
  byId('gauge').setAttribute('aria-label', value === null ? `No ${name.toLowerCase()}` : `${name} ${format(value)}, on a scale from ${low} to ${high}`);
}

/**
 * Fills the dial that runs from 0 to 100.
 * @param {number | null} score
 * @param {string} text What it says in the middle.
 * @param {string} label What the dial shows, for screen readers.
 */
export function drawScore(score, text, label) {
  byId('gauge-in').setAttribute('stroke-dasharray', `${score ?? 0} 100`);
  byId('gauge-pointer').toggleAttribute('hidden', score === null);
  byId('gauge-pointer').setAttribute('transform', `rotate(${1.8 * (score ?? 0) - 90} 160 164)`);
  byId('gauge-value').textContent = text;
  byId('gauge-of').toggleAttribute('hidden', score === null);
  byId('gauge').setAttribute('aria-label', label);
}

/**
 * @param {[label: string, value: string, note: string][]} stats
 * @param {string} [id]
 */
export function drawStats(stats, id = 'stats') {
  byId(id).replaceChildren(
    ...stats.map(([label, value, note]) =>
      html('div', {}, html('dt', {}, label), html('dd', {}, value), ...(note ? [html('dd', { className: 'note' }, note)] : [])),
    ),
  );
}

/**
 * @typedef {object} Feed
 * @property {string} name
 * @property {string} [url]
 * @property {(Node | string)[]} covers
 * @property {string | null} firstDate
 * @property {string | null} lastDate
 * @property {number} days
 * @property {number} [partialDays]
 */

/**
 * Says how current each source is. Returns the late ones, and shows the notice about them, which the page has to fill.
 * @param {{ dataset: string | null, expectedDate: string }} data
 * @param {Feed[]} feeds
 */
export function drawFeeds({ dataset, expectedDate }, feeds) {
  const isReal = dataset === 'real';
  const isLate = (/** @type {string | null} */ date) => isReal && (date ?? '') < expectedDate;
  const late = feeds.filter(({ lastDate }) => isLate(lastDate));
  byId('delayed').hidden = !late.length;
  byId('feeds').replaceChildren(
    ...feeds.map(({ name, url, covers, firstDate, lastDate, days, partialDays }) => {
      const missing = firstDate && lastDate ? (Date.parse(lastDate) - Date.parse(firstDate)) / 86_400_000 + 1 - days : 0;
      const status = !lastDate ? 'Unavailable' : !isReal ? 'Synthetic' : isLate(lastDate) ? 'Delayed' : missing ? 'Partial' : 'Up to date';
      const stored = lastDate
        ? `${days} day${days === 1 ? '' : 's'}, until ${day(lastDate)}${missing ? `, with ${missing} missing` : ''}${partialDays ? `, ${partialDays} of them measured in part` : ''}`
        : 'No days loaded';
      return html('li', {}, url ? html('a', { href: url }, name) : html('span', {}, name), html('span', {}, status), html('small', {}, ...covers), html('small', {}, stored));
    }),
  );
  return late;
}

/**
 * Newest first.
 * @param {[heading: string, cell: (point: any) => string][]} columns
 * @param {Point[]} points Oldest first.
 */
export function drawTable(columns, points) {
  byId('table-head').replaceChildren(html('tr', {}, ...columns.map(([heading]) => html('th', { scope: 'col' }, heading))));
  byId('table-body').replaceChildren(
    ...points.toReversed().map((point) => html('tr', {}, ...columns.map(([, text]) => html('td', {}, text(point))))),
  );
}

/**
 * Loads the page's data now, after every change of period, and on "Try again".
 * @param {(period: number) => string} address
 * @param {(data: any) => void} render
 */
export function start(address, render) {
  /** Counts the requests, so that only the answer to the newest one is ever shown. */
  let newest = 0;
  async function load() {
    const request = ++newest;
    // Keep the current view, dimmed, while another period loads.
    if (byId('dashboard').hidden) show('loading');
    byId('dashboard').ariaBusy = 'true';
    try {
      const response = await fetch(address(selected('period')));
      if (!response.ok) throw new Error(`The server responded with status ${response.status}.`);
      const next = await response.json();
      if (request !== newest) return;
      render(next);
    } catch (error) {
      if (request !== newest) return;
      console.error(error);
      byId('error-detail').textContent = error instanceof Error ? error.message : String(error);
      show('error');
    }
    byId('dashboard').ariaBusy = 'false';
  }
  byId('retry').addEventListener('click', load);
  byId('period').addEventListener('change', load);
  load();
}
