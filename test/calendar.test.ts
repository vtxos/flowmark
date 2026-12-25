import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { isTradingSession, tradingSessions } from '../src/calendar.ts';

const PRIVATE_CSV = 'data/flowmark-etf-sessions.csv';

test('weekday closures match the NYSE calendar for 2024 to 2027', () => {
  const closures: Record<string, string> = {
    2024: '01-01 01-15 02-19 03-29 05-27 06-19 07-04 09-02 11-28 12-25',
    2025: '01-01 01-09 01-20 02-17 04-18 05-26 06-19 07-04 09-01 11-27 12-25',
    2026: '01-01 01-19 02-16 04-03 05-25 06-19 07-03 09-07 11-26 12-25', // July 4 is a Saturday.
    2027: '01-01 01-18 02-15 03-26 05-31 06-18 07-05 09-06 11-25 12-24', // The last Friday, 12-31, is open.
  };
  for (const [year, expected] of Object.entries(closures)) {
    const closed: string[] = [];
    for (let time = Date.UTC(+year, 0, 1); time < Date.UTC(+year + 1, 0, 1); time += 86_400_000) {
      const date = new Date(time);
      const iso = date.toISOString().slice(0, 10);
      const isWeekend = date.getUTCDay() % 6 === 0;
      if (isWeekend) assert.equal(isTradingSession(iso), false, iso);
      else if (!isTradingSession(iso)) closed.push(iso.slice(5));
    }
    assert.equal(closed.join(' '), expected);
  }
});

test('lists sessions inclusively, across weekends and holidays', () => {
  assert.deepEqual(tradingSessions('2026-11-25', '2026-11-30'), ['2026-11-25', '2026-11-27', '2026-11-30']);
  assert.deepEqual(tradingSessions('2026-11-28', '2026-11-29'), []);
});

test('the private dollar snapshot covers exactly the calendar’s sessions', {
  skip: existsSync(PRIVATE_CSV) ? false : `${PRIVATE_CSV} not present`,
}, () => {
  const dates = readFileSync(PRIVATE_CSV, 'utf8').trim().split(/\r?\n/).slice(1).map((line) => line.split(',')[0]);
  assert.deepEqual(tradingSessions(dates[0], dates[dates.length - 1]), dates);
});
