// node --test   The webhook + cron flow of worker.js against a real (embedded) Postgres: PGlite runs
// schema.sql, and a small adapter gives it the postgres.js tagged-template shape (env.SQL, as bot-core/db
// allows). Telegram and the NAC site are stubbed through global fetch.
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import worker from '../worker.js';

let pg;
before(async () => {
  pg = new PGlite();
  await pg.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
});
beforeEach(async () => {
  await pg.exec('truncate mikew_gcal_v3.overrides');
});

const sql = async (strings, ...values) => {
  const text = strings.reduce((acc, s, i) => acc + s + (i < values.length ? `$${i + 1}` : ''), '');
  return (await pg.query(text, values)).rows;
};
sql.end = async () => {};

// Card dates must be "today" in SGT (the worker asks for today's schedule), in the NAC card format.
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function sgtDate(offsetDays = 0) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Singapore', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date()).split('-').map(Number);
  const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + offsetDays));
  return { iso: dt.toISOString().slice(0, 10), card: `${DAYS[dt.getUTCDay()]}, ${dt.getUTCDate()} ${MONTHS[dt.getUTCMonth()]}` };
}
const card = (date, time, loc) => `
  <div class="col-md-6 col-lg-3 col-cuttor"><div class="dash-bx borderTopRed">
    <ul class="dash-bx-times">
      <li> ${date} </li><li><span> ${time} </span></li>
      <li class="address"><a href="https://example.invalid"> ${loc} </a></li>
    </ul>
  </div></div>`;

function setup({ nacFails = false } = {}) {
  const calls = [];
  const today = sgtDate(0);
  const tomorrow = sgtDate(1);
  const page1 = card(today.card, '10:00:AM - 11:00:AM', 'HARBOURFRONT') + card(today.card, '11:00:AM - 12:00:PM', 'HARBOURFRONT') +
    card(tomorrow.card, '06:00:PM - 07:00:PM', 'AMK HUB');
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('api.telegram.org')) {
      const method = u.split('/').pop();
      calls.push({ method, body: JSON.parse(init.body || '{}') });
      return Response.json({ ok: true, result: { message_id: 1 } });
    }
    if (u.includes('eservices.nac.gov.sg')) {
      if (nacFails) return new Response('boom', { status: 500 });
      // First page answers a JSON string of HTML; /more pages answer raw HTML, then run empty.
      if (u.includes('/more')) {
        const skip = Number(new URL(u).searchParams.get('skip'));
        return new Response(skip <= 8 ? card(tomorrow.card, '07:00:PM - 08:00:PM', 'AMK HUB') : '');
      }
      return Response.json(page1);
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  const env = {
    SQL: sql, BOT_TOKEN: '123:abc', WEBHOOK_SECRET: 's3', BOT_USERNAME: 'mikew_nac_bot',
    ADMIN_IDS: '7', CHAT_ID: '-100123'
  };
  return { env, calls, today };
}

const post = async (env, update, secret = 's3') => {
  const tasks = [];
  const res = await worker.fetch(new Request('https://x/webhook', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': secret }, body: JSON.stringify(update) }), env, { waitUntil: (p) => tasks.push(p) });
  await Promise.all(tasks);
  return res;
};
const msg = (text, from = 42) => ({ update_id: 1, message: { message_id: 10, from: { id: from }, chat: { id: 42, type: 'group' }, text } });
const sent = (calls) => calls.filter((c) => c.method === 'sendMessage').map((c) => c.body);

test('rejects a webhook without the secret', async () => {
  const { env, calls } = setup();
  assert.equal((await post(env, msg('/today'), 'wrong')).status, 403);
  assert.equal(calls.length, 0);
});

test('/today scrapes NAC, consolidates slots and applies overrides', async () => {
  const { env, calls, today } = setup();
  await post(env, msg('/today'));
  const [first] = sent(calls);
  assert.equal(first.chat_id, 42);
  assert.equal(first.parse_mode, 'HTML');
  assert.match(first.text, /Today's Busking Schedule/);
  assert.match(first.text, /HARBOURFRONT\n10am-12pm/); // two hourly slots merged
  assert.equal((await pg.query('select count(*)::int as n from mikew_gcal_v3.overrides')).rows[0].n, 0);
});

test('admin override commands add, list and clear (admins only)', async () => {
  const { env, calls, today } = setup();
  const [, tm, td] = today.iso.split('-').map(Number);
  const adminToday = `${td}/${tm}`; // D/M without leading zeros, as admins type it (e.g. 10/4 = 10 April)

  await post(env, msg(`/addshow ${adminToday} 20:00 21:00 Late Venue`, 7));
  const added = sent(calls).at(-1).text;
  assert.match(added, /✅ Show added!/);
  const id = added.match(/\[([0-9a-f]{8})\]/)[1];
  assert.equal((await pg.query('select count(*)::int as n from mikew_gcal_v3.overrides')).rows[0].n, 1);

  // The override shows up in today's schedule.
  await post(env, msg('/today'));
  assert.match(sent(calls).at(-1).text, /LATE VENUE\n8pm-9pm/);

  await post(env, msg('/overrides', 7));
  assert.match(sent(calls).at(-1).text, new RegExp(`ADD ${today.iso} \\| LATE VENUE \\| 20:00–21:00`));

  await post(env, msg('/clearoverride ' + id, 7));
  assert.match(sent(calls).at(-1).text, /removed/);
  assert.equal((await pg.query('select count(*)::int as n from mikew_gcal_v3.overrides')).rows[0].n, 0);

  await post(env, msg('/clearoverride ' + id, 7));
  assert.match(sent(calls).at(-1).text, /No override found/);

  // Non-admins are refused, and bad input gets the Python bot's messages.
  await post(env, msg(`/addshow ${adminToday} 20:00 21:00 Late Venue`, 99));
  assert.match(sent(calls).at(-1).text, /admin-only/);
  await post(env, msg('/addshow', 7));
  assert.match(sent(calls).at(-1).text, /Usage: \/addshow/);
  await post(env, msg('/addshow someday 20:00 21:00 X', 7));
  assert.match(sent(calls).at(-1).text, /Couldn't read the date/);
  await post(env, msg(`/addshow ${adminToday} teatime 21:00 X`, 7));
  assert.match(sent(calls).at(-1).text, /Couldn't read the time/);
});

test('/start and /help send the help text; unknown commands stay quiet', async () => {
  const { env, calls } = setup();
  await post(env, msg('/help'));
  assert.match(sent(calls).at(-1).text, /Mikew NAC Bot/);
  assert.match(sent(calls).at(-1).text, /\/addshow/);
  const before2 = calls.length;
  await post(env, msg('/bogus'));
  await post(env, msg('just chatting'));
  assert.equal(calls.length, before2);
});

test('NAC failure gets a friendly reply, not a crash', async () => {
  const { env, calls } = setup({ nacFails: true });
  await post(env, msg('/thisweek'));
  assert.match(sent(calls).at(-1).text, /Couldn't load the schedule/);
});

test('crons post to CHAT_ID: midnight = today, Friday = next week', async () => {
  const { env, calls } = setup();
  await worker.scheduled({ cron: '0 16 * * *' }, env);
  let last = sent(calls).at(-1);
  assert.equal(last.chat_id, '-100123');
  assert.match(last.text, /Today's Busking Schedule/);

  await worker.scheduled({ cron: '0 12 * * 5' }, env);
  last = sent(calls).at(-1);
  assert.equal(last.chat_id, '-100123');
  assert.match(last.text, /Busking Schedule/); // empty-week title has no "Upcoming" (as in scraper.py)
});

test('healthz reports postgres', async () => {
  const { env } = setup();
  const res = await worker.fetch(new Request('https://x/healthz'), env, { waitUntil() {} });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.checks.postgres, 'ok');
});
