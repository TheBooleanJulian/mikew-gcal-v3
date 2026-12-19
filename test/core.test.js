// node --test   Pure-function tests for core.js (ports of scraper.py / overrides.py behaviour).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseDate, parseTime, parseTimeRange, fmtTime, parseCardsHtml, pageHtmlOf,
  consolidateEvents, applyOverrides, formatOverridesList, weekRange, buildMessage, buildDayMessage
} from '../core.js';

const TODAY = '2026-03-20'; // a Friday

test('parseTime handles NAC formats', () => {
  const cases = {
    '10:00:AM': '10:00', '06:00:PM': '18:00', '12:00:PM': '12:00', '12:00:AM': '00:00',
    '10:00 AM': '10:00', '10am': '10:00', '2pm': '14:00', '2:30pm': '14:30', '14:00': '14:00',
    '9:05': '09:05', 'bogus': null, '': null
  };
  for (const [input, want] of Object.entries(cases)) assert.equal(parseTime(input), want, input);
  assert.deepEqual(parseTimeRange('10:00:AM - 11:00:AM'), ['10:00', '11:00']);
  assert.deepEqual(parseTimeRange('nope'), [null, null]);
});

test('fmtTime renders am/pm shorthand', () => {
  assert.equal(fmtTime('10:00'), '10am');
  assert.equal(fmtTime('14:00'), '2pm');
  assert.equal(fmtTime('13:30'), '1:30pm');
  assert.equal(fmtTime('00:00'), '12am');
  assert.equal(fmtTime('12:00'), '12pm');
});

test('parseDate handles card and admin formats', () => {
  assert.equal(parseDate('Mon, 23 March', TODAY), '2026-03-23');
  assert.equal(parseDate('23 March 2026', TODAY), '2026-03-23');
  assert.equal(parseDate('23/3/2026', TODAY), '2026-03-23');
  assert.equal(parseDate('23/3', TODAY), '2026-03-23');
  assert.equal(parseDate('31/3', TODAY), '2026-03-31');
  assert.equal(parseDate('10 Apr', TODAY), '2026-04-10');
  assert.equal(parseDate('31/2', TODAY), null);
  assert.equal(parseDate('nonsense', TODAY), null);
});

test('weekRange is Monday-Sunday around today', () => {
  assert.deepEqual(weekRange(TODAY), ['2026-03-16', '2026-03-22']);
  assert.deepEqual(weekRange(TODAY, 1), ['2026-03-23', '2026-03-29']);
  assert.deepEqual(weekRange('2026-03-16'), ['2026-03-16', '2026-03-22']); // Monday itself
  assert.deepEqual(weekRange('2026-03-22'), ['2026-03-16', '2026-03-22']); // Sunday itself
});

const card = (date, time, loc) => `
  <div class="col-md-6 col-lg-3 col-cuttor" id="div-booking-x">
    <div class="dash-bx borderTopRed">
      <ul class="dash-bx-menus owner"></ul>
      <ul class="dash-bx-times">
        <li> ${date} </li>
        <li><span> ${time} </span></li>
        <li class="address"><a href="https://example.invalid/x"> ${loc} </a></li>
      </ul>
    </div>
  </div>`;

test('parseCardsHtml extracts cards and skips unparseable ones', () => {
  const html = '<html><body>' +
    card('Mon, 23 March', '10:00:AM - 11:00:AM', 'MRT STATION - CCL HARBOURFRONT') +
    card('Mon, 23 March', '11:00:AM - 12:00:PM', 'MRT STATION - CCL HARBOURFRONT') +
    card('Tue, 24 March', '06:00:PM - 09:00:PM', 'amk hub') +
    card('not a date', '10:00:AM - 11:00:AM', 'NOWHERE') +
    card('Wed, 25 March', 'bogus time', 'NOWHERE') +
    '</body></html>';
  const events = parseCardsHtml(html, TODAY);
  assert.equal(events.length, 3);
  assert.deepEqual(events[0], { date: '2026-03-23', location: 'MRT STATION - CCL HARBOURFRONT', start_time: '10:00', end_time: '11:00' });
  assert.equal(events[2].location, 'AMK HUB');
});

test('pageHtmlOf unwraps a JSON string body', () => {
  assert.equal(pageHtmlOf('"a<b>c"'), 'a<b>c');
  assert.equal(pageHtmlOf('<b>raw</b>'), '<b>raw</b>');
});

test('consolidateEvents merges adjacent hourly slots', () => {
  const merged = consolidateEvents([
    { date: '2026-03-23', location: 'A', start_time: '10:00', end_time: '11:00' },
    { date: '2026-03-23', location: 'A', start_time: '11:00', end_time: '13:00' },
    { date: '2026-03-23', location: 'A', start_time: '15:00', end_time: '16:00' },
    { date: '2026-03-23', location: 'B', start_time: '11:00', end_time: '12:00' }
  ]);
  assert.equal(merged.length, 3);
  assert.deepEqual([merged[0].start_time, merged[0].end_time], ['10:00', '13:00']);
});

const ov = (type, extra) => ({ id: 'x1', type, date: '2026-03-23', location: 'A', start_time: null, end_time: null, new_start_time: null, new_end_time: null, ...extra });

test('applyOverrides: add/remove/modify, out-of-range ignored', () => {
  const base = [
    { date: '2026-03-23', location: 'A', start_time: '10:00', end_time: '12:00' },
    { date: '2026-03-23', location: 'B', start_time: '18:00', end_time: '19:00' }
  ];
  const range = ['2026-03-23', '2026-03-29'];
  assert.equal(applyOverrides(base, [ov('add', { start_time: '20:00', end_time: '21:00' })], ...range).length, 3);
  assert.deepEqual(applyOverrides(base, [ov('remove', {})], ...range).map((e) => e.location), ['B']);
  const mod = applyOverrides(base, [ov('modify', { new_start_time: '09:00', new_end_time: '09:30' })], ...range);
  assert.deepEqual(mod.map((e) => [e.location, e.start_time]), [['B', '18:00'], ['A', '09:00']]);
  const outside = { ...ov('remove', {}), date: '2026-04-01' };
  assert.equal(applyOverrides(base, [outside], ...range).length, 2);
  // Location matching is case-insensitive, as in overrides.py.
  assert.equal(applyOverrides(base, [{ ...ov('remove', {}), location: 'a' }], ...range).length, 1);
});

test('formatOverridesList mirrors overrides.py', () => {
  assert.equal(formatOverridesList([]), 'No active overrides.');
  const text = formatOverridesList([
    ov('add', { start_time: '10:00', end_time: '12:00' }),
    ov('remove', {}),
    ov('modify', { new_start_time: '09:00', new_end_time: '10:00' })
  ]);
  assert.match(text, /\[x1\] ADD 2026-03-23 \| A \| 10:00–12:00/);
  assert.match(text, /\[x1\] REMOVE 2026-03-23 \| A/);
  assert.match(text, /\[x1\] MODIFY 2026-03-23 \| A → 09:00–10:00/);
  assert.ok(text.includes('/clearoverride &lt;id&gt;'));
});

test('buildMessage / buildDayMessage format and consolidate', () => {
  const events = [
    { date: '2026-03-23', location: 'A & B STATION', start_time: '10:00', end_time: '11:00' },
    { date: '2026-03-23', location: 'A & B STATION', start_time: '11:00', end_time: '12:00' }
  ];
  const week = buildMessage(events, '2026-03-23', '2026-03-29', 'https://example.invalid/nac');
  assert.match(week, /23 Mar – 29 Mar 2026/);
  assert.match(week, /<b>MON 23\/3<\/b>/);
  assert.match(week, /A &amp; B STATION\n10am-12pm/);
  assert.ok(week.includes('© 2026 TheBooleanJulian'));

  const day = buildDayMessage(events, '2026-03-23', 'https://example.invalid/nac');
  assert.match(day, /Today's Busking Schedule/);
  assert.match(day, /<b>MON 23\/3\/2026<\/b>/);

  assert.match(buildDayMessage([], '2026-03-23', 'https://example.invalid/nac'), /No bookings found for today/);
  assert.match(buildMessage([], '2026-03-23', '2026-03-29', 'https://example.invalid/nac'), /No upcoming bookings/);
});
