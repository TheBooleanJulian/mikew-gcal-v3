// MikewNACBot on Cloudflare Workers. Replaces bot.py (polling + APScheduler) on Zeabur.
//
//   POST /webhook   Telegram updates, checked against WEBHOOK_SECRET
//   cron            Fri 20:00 SGT: next week's schedule; every day 00:00 SGT: today's schedule
//   GET  /healthz   bot-core health JSON (the bot-core fan-out gates on it); / and /status branded page
//
// The NAC schedule is scraped fresh on every request (core.js); the only stored data is the admin schedule
// overrides (schema mikew_gcal_v3, via Hyperdrive), which the old bot kept in a JSON file on its container disk.

import { log, api, verifyWebhook, parseCommand, healthz, statusPage, serveBrand } from 'thebooleanjulian-bot-core';
import { withDb, dbCheck } from 'thebooleanjulian-bot-core/db';
import {
  NAC_PROFILE_URL, NAC_HEADERS, NAC_EVENTS_URL, NAC_EVENTS_MORE_URL,
  sgtToday, weekRange, parseDate, parseTime, parseCardsHtml, pageHtmlOf,
  applyOverrides, formatOverridesList, buildDayMessage, buildMessage
} from './core.js';

const HELP_TEXT =
  "👋 Hey! I'm the Mikew NAC Bot.\n\n" +
  "I track Mikew aka FattKew the OneBoyBand's busking schedule on NAC and post it here " +
  "every Friday at 8 PM SGT so you're always ready for the week ahead.\n\n" +
  "Automagically pulling Mikew busking gigs from NAC! 🎸 Built by TheBooleanJulian.\n\n" +
  "Join the Mikew community server for live Mikew updates, exclusive media, and decentralised chatting: https://t.me/mikewmikewbeam\n\n" +
  '📅 <b>Public Commands:</b>\n' +
  '/thisweek — this week\'s schedule\n' +
  '/nextweek — next week\'s schedule\n' +
  "/today — today's schedule\n" +
  '/help — show this message\n\n' +
  '🔐 <b>Admin-Only Commands:</b> (for authorised users)\n' +
  '/addshow &lt;date&gt; &lt;start&gt; &lt;end&gt; &lt;location...&gt; — add custom show\n' +
  '/removeshow &lt;date&gt; &lt;location...&gt; — remove show\n' +
  '/modifyshow &lt;date&gt; &lt;start&gt; &lt;end&gt; &lt;location...&gt; — modify timing\n' +
  '/overrides — list all active overrides\n' +
  '/clearoverride &lt;id&gt; — remove specific override\n\n' +
  '⚠️ Disclaimer: This bot is built and maintained by TheBooleanJulian. Not affiliated with or endorsed by NAC or any government entity. ' +
  'Schedule data is sourced from NAC eServices and may not always be accurate — always verify with Kew or NAC directly.\n' +
  '© 2026 TheBooleanJulian';

// ── storage (schema mikew_gcal_v3) ────────────────────────────────────────────
const store = {
  all: (env) => withDb(env, null, (sql) =>
    sql`select id, type, date::text as date, location, start_time, end_time, new_start_time, new_end_time
        from mikew_gcal_v3.overrides order by created_at, id`),
  add: (env, row) => withDb(env, null, (sql) =>
    sql`insert into mikew_gcal_v3.overrides (id, type, date, location, start_time, end_time, new_start_time, new_end_time)
        values (${row.id}, ${row.type}, ${row.date}, ${row.location}, ${row.start_time}, ${row.end_time}, ${row.new_start_time}, ${row.new_end_time})`),
  clear: async (env, id) =>
    (await withDb(env, null, (sql) => sql`delete from mikew_gcal_v3.overrides where id = ${id} returning id`)).length > 0
};

const newOverrideId = () => crypto.randomUUID().slice(0, 8); // as in overrides.py: uuid4()[:8]

// ── NAC scrape ────────────────────────────────────────────────────────────────
async function fetchPage(url) {
  const res = await fetch(url, { headers: NAC_HEADERS, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`NAC ${res.status} for ${url}`);
  return pageHtmlOf(await res.text());
}

async function scrapeRange(start, end) {
  const today = sgtToday();
  const events = parseCardsHtml(await fetchPage(NAC_EVENTS_URL), today);
  const PAGE_SIZE = 8;
  for (let skip = PAGE_SIZE; skip <= PAGE_SIZE * 25; skip += PAGE_SIZE) {
    const page = parseCardsHtml(await fetchPage(`${NAC_EVENTS_MORE_URL}?skip=${skip}&take=${PAGE_SIZE}`), today);
    if (!page.length) break;
    events.push(...page);
  }
  return events
    .filter((e) => start <= e.date && e.date <= end)
    .sort((a, b) => a.date.localeCompare(b.date) || a.start_time.localeCompare(b.start_time));
}

async function scheduleText(env, start, end, kind) {
  const overrides = await store.all(env);
  const events = applyOverrides(await scrapeRange(start, end), overrides, start, end);
  return kind === 'day' ? buildDayMessage(events, start, NAC_PROFILE_URL) : buildMessage(events, start, end, NAC_PROFILE_URL);
}

// ── telegram ────────────────────────────────────────────────────────────────
const send = (env, chatId, text, extra = {}) => api(env, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', ...extra });

async function sendSchedule(env, chatId, start, end, kind) {
  try {
    await send(env, chatId, await scheduleText(env, start, end, kind));
  } catch (err) {
    log.error('schedule load failed', { error: err.message });
    await send(env, chatId, "⚠️ Couldn't load the schedule from NAC just now — please try again in a bit.");
  }
}

const isAdmin = (env, userId) =>
  (String(env.ADMIN_IDS || '').split(',').map((s) => s.trim()).filter(Boolean).includes(String(userId)));

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const prettyDate = (iso) => {
  const [y, m, d] = iso.split('-').map(Number);
  return `${d} ${MONTH_ABBR[m - 1]}`;
};

async function onAdminCommand(env, chatId, userId, cmd, args) {
  if (!isAdmin(env, userId)) {
    await send(env, chatId, '⛔ This command is admin-only.');
    return;
  }
  const words = args.split(/\s+/).filter(Boolean);
  const today = sgtToday();

  if (cmd.name === 'overrides') {
    return send(env, chatId, formatOverridesList(await store.all(env)));
  }
  if (cmd.name === 'clearoverride') {
    if (!words[0]) return send(env, chatId, 'Usage: /clearoverride <id>');
    return send(env, chatId, (await store.clear(env, words[0]))
      ? `✅ Override [${words[0]}] removed.`
      : `❌ No override found with ID [${words[0]}].`);
  }
  if (cmd.name === 'addshow' || cmd.name === 'modifyshow') {
    const verb = cmd.name === 'addshow' ? 'addshow' : 'modifyshow';
    if (words.length < 4) {
      return send(env, chatId,
        `Usage: /${verb} <date> <${verb === 'addshow' ? 'start' : 'newstart'}> <${verb === 'addshow' ? 'end' : 'newend'}> <location...>\n` +
        `e.g. /${verb} 10/4 10:00 14:00 Harbourfront MRT`);
    }
    const evDate = parseDate(words[0], today);
    const startT = parseTime(words[1]);
    const endT = parseTime(words[2]);
    const location = words.slice(3).join(' ');
    if (!evDate) return send(env, chatId, `❌ Couldn't read the date — you typed: ${words[0]}\nTry formats like: 10/4  or  10 April  or  10 Apr`);
    if (!startT || !endT) {
      return send(env, chatId, `❌ Couldn't read the ${verb === 'addshow' ? '' : 'new '}time${verb === 'addshow' ? '' : 's'} — you typed: ${words[1]} / ${words[2]}\nTry formats like: 10:00  10am  2pm  2:30pm`);
    }
    const id = newOverrideId();
    const row = cmd.name === 'addshow'
      ? { id, type: 'add', date: evDate, location: location.toUpperCase(), start_time: startT, end_time: endT, new_start_time: null, new_end_time: null }
      : { id, type: 'modify', date: evDate, location: location.toUpperCase(), start_time: null, end_time: null, new_start_time: startT, new_end_time: endT };
    await store.add(env, row);
    log.info('override added', { id, type: row.type, date: evDate, location: row.location });
    return send(env, chatId, cmd.name === 'addshow'
      ? `✅ Show added! [${id}]\n📅 ${prettyDate(evDate)} | ${location.toUpperCase()} | ${startT}–${endT}\n\nUse /overrides to see all, /clearoverride to undo.`
      : `✅ Show timing updated! [${id}]\n📅 ${prettyDate(evDate)} | ${location.toUpperCase()} → ${startT}–${endT}\n\nUse /overrides to see all, /clearoverride to undo.`);
  }
  if (cmd.name === 'removeshow') {
    if (words.length < 2) {
      return send(env, chatId, 'Usage: /removeshow <date> <location...>\ne.g. /removeshow 10/4 Harbourfront MRT');
    }
    const evDate = parseDate(words[0], today);
    const location = words.slice(1).join(' ');
    if (!evDate) return send(env, chatId, `❌ Couldn't read the date — you typed: ${words[0]}\nTry formats like: 10/4  or  10 April  or  10 Apr`);
    const id = newOverrideId();
    await store.add(env, { id, type: 'remove', date: evDate, location: location.toUpperCase(), start_time: null, end_time: null, new_start_time: null, new_end_time: null });
    log.info('override added', { id, type: 'remove', date: evDate, location: location.toUpperCase() });
    return send(env, chatId, `✅ Show removed! [${id}]\n📅 ${prettyDate(evDate)} | ${location.toUpperCase()} — all slots cancelled\n\nUse /overrides to see all, /clearoverride to undo.`);
  }
  return undefined;
}

async function onMessage(env, message) {
  const chatId = message.chat.id;
  const userId = message.from?.id;
  const cmd = parseCommand(message.text, env.BOT_USERNAME);
  if (!cmd) return undefined; // plain messages: stay quiet, as before

  if (cmd.name === 'start' || cmd.name === 'help') return send(env, chatId, HELP_TEXT);
  if (cmd.name === 'today') {
    const today = sgtToday();
    return sendSchedule(env, chatId, today, today, 'day');
  }
  if (cmd.name === 'thisweek') {
    const [start, end] = weekRange(sgtToday(), 0);
    return sendSchedule(env, chatId, start, end, 'week');
  }
  if (cmd.name === 'nextweek') {
    const [start, end] = weekRange(sgtToday(), 1);
    return sendSchedule(env, chatId, start, end, 'week');
  }
  if (['addshow', 'removeshow', 'modifyshow', 'overrides', 'clearoverride'].includes(cmd.name)) {
    return onAdminCommand(env, chatId, userId, cmd, cmd.args);
  }
  return undefined; // unknown command: stay quiet, as before
}

async function handleUpdate(env, update) {
  try {
    if (update.message) await onMessage(env, update.message);
  } catch (err) {
    // Never let one bad update fail the webhook: Telegram would retry it forever.
    log.error('update failed', { update_id: update.update_id, error: err.message });
  }
}

// ── cron ──────────────────────────────────────────────────────────────────────
async function scheduledPost(env, cron) {
  const today = sgtToday();
  if (cron === '0 12 * * 5') { // Fri 20:00 SGT: next week
    const [start, end] = weekRange(today, 1);
    await send(env, env.CHAT_ID, await scheduleText(env, start, end, 'week'));
    log.info('friday post sent');
  } else { // '0 16 * * *' = every day 00:00 SGT: today
    await send(env, env.CHAT_ID, await scheduleText(env, today, today, 'day'));
    log.info('midnight post sent');
  }
}

// ── http ────────────────────────────────────────────────────────────────────
export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);

    const brand = serveBrand(request);
    if (brand) return brand;
    if (pathname === '/healthz') {
      return healthz(env, { checks: { postgres: await dbCheck(env, ctx) } });
    }
    if (pathname === '/' || pathname === '/status') {
      return statusPage(env, {
        name: 'Mikew NAC Bot',
        username: env.BOT_USERNAME ? `@${env.BOT_USERNAME}` : '',
        icon: '🎸',
        description: "Scrapes FattKew's busking schedule from NAC and posts it to Telegram — today's schedule daily at midnight SGT, next week every Friday at 8 PM SGT.",
        ok: (await dbCheck(env, ctx)) === 'ok',
        commands: [
          ['/today', "Today's schedule"], ['/thisweek', "This week's schedule (Mon–Sun)"],
          ['/nextweek', "Next week's schedule (Mon–Sun)"], ['/help', 'What Mikew NAC Bot does']
        ]
      });
    }
    if (pathname === '/webhook' && request.method === 'POST') {
      if (!verifyWebhook(request, env)) return new Response('forbidden', { status: 403 });
      const update = await request.json().catch(() => null);
      if (update) ctx.waitUntil(handleUpdate(env, update));
      return new Response('ok');
    }
    return new Response('not found', { status: 404 });
  },

  async scheduled(controller, env) {
    try {
      await scheduledPost(env, controller.cron);
    } catch (err) {
      log.error('scheduled post failed', { cron: controller.cron, error: err.message });
    }
  }
};
