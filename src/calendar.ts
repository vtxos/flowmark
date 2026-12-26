const DAY = 86_400_000;
const iso = (time: number) => new Date(time).toISOString().slice(0, 10);

/** Whether a string is a real date in YYYY-MM-DD form. */
export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

/** Closures outside the regular holiday rules. Add new ones here. */
const UNSCHEDULED_CLOSURES = ['2025-01-09']; // National day of mourning for Jimmy Carter

/** The nth given weekday of a month (months from 1, Sunday is 0). A week count of -1 means the last one. */
function nthWeekday(year: number, month: number, weekday: number, nth: number): number {
  if (nth < 0) return nthWeekday(year, month + 1, weekday, 1) - 7 * DAY;
  const first = Date.UTC(year, month - 1, 1);
  return first + (((weekday - new Date(first).getUTCDay() + 7) % 7) + 7 * (nth - 1)) * DAY;
}

/** Easter Sunday, by the Meeus/Jones/Butcher method. */
function easter(year: number): number {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const n = h + l - 7 * Math.floor((a + 11 * h + 22 * l) / 451) + 114;
  return Date.UTC(year, Math.floor(n / 31) - 1, (n % 31) + 1);
}

/** U.S. stock market holidays, as observed. */
function holidays(year: number): Set<string> {
  // A Saturday holiday closes the Friday before, a Sunday one the Monday after. New Year's Day on a
  // Saturday isn't observed: its Friday falls in the previous year, which this set isn't used for.
  const observed = (month: number, day: number) => {
    const time = Date.UTC(year, month - 1, day);
    return time + ({ 6: -DAY, 0: DAY }[new Date(time).getUTCDay()] ?? 0);
  };
  return new Set([
    ...[
      observed(1, 1), // New Year's Day
      nthWeekday(year, 1, 1, 3), // Martin Luther King Jr. Day
      nthWeekday(year, 2, 1, 3), // Washington's Birthday
      easter(year) - 2 * DAY, // Good Friday
      nthWeekday(year, 5, 1, -1), // Memorial Day
      observed(6, 19), // Juneteenth
      observed(7, 4), // Independence Day
      nthWeekday(year, 9, 1, 1), // Labor Day
      nthWeekday(year, 11, 4, 4), // Thanksgiving
      observed(12, 25), // Christmas
    ].map(iso),
    ...UNSCHEDULED_CLOSURES,
  ]);
}

const holidaysByYear = new Map<number, Set<string>>();

/** Whether U.S. exchanges open on a YYYY-MM-DD date. Half days count. */
export function isTradingSession(date: string, weekday = new Date(date).getUTCDay()): boolean {
  if (weekday % 6 === 0) return false;
  const year = Number(date.slice(0, 4));
  if (!holidaysByYear.has(year)) holidaysByYear.set(year, holidays(year));
  return !holidaysByYear.get(year)!.has(date);
}

/** Every date from `first` to `last`, inclusive. */
export function calendarDays(first: string, last: string): string[] {
  const days: string[] = [];
  const end = Date.parse(last);
  for (let time = Date.parse(first); time <= end; time += DAY) days.push(iso(time));
  return days;
}

/** Every trading session from `first` to `last`, inclusive. */
export function tradingSessions(first: string, last: string): string[] {
  const weekday = new Date(first).getUTCDay();
  return calendarDays(first, last).filter((date, i) => isTradingSession(date, (weekday + i) % 7));
}
