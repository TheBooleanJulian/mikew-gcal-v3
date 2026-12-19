// MikewNACBot core (pure functions, no fetch/DB): NAC card parsing, slot consolidation, overrides and message
// building. Ported from scraper.py / overrides.py; the HTML shape is the one documented there:
//
//   <div class="col-md-6 col-lg-3 col-cuttor" id="div-booking-{uuid}">
//     ...
//     <ul class="dash-bx-times">
//       <li> Mon, 23 March </li>
//       <li><span> 10:00:AM - 11:00:AM </span></li>
//       <li class="address"><a href="..."> MRT STATION - CCL HARBOURFRONT </a></li>
//     </ul>
//
// Key quirk: the time format uses a COLON before AM/PM ("10:00:AM").
// Dates are ISO strings ("YYYY-MM-DD") everywhere; "today" is always the SGT date.

export const BUSKER_ID = 'dbc5b6bc-e22a-4e60-9fe4-f4d6a1aa17a4';
export const NAC_PROFILE_URL = `https://eservices.nac.gov.sg/Busking/busker/profile/${BUSKER_ID}`;
export const NAC_EVENTS_URL = `https://eservices.nac.gov.sg/Busking/events/buskers/${BUSKER_ID}/public`;
export const NAC_EVENTS_MORE_URL = `${NAC_EVENTS_URL}/more`;

export const NAC_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-SG,en;q=0.9'
};

const DAY_NAMES = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];
const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_MAP = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
};

// ── dates (SGT) ───────────────────────────────────────────────────────────────

export function sgtToday(now = new Date()) {
  // en-CA gives YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Singapore', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

const pad2 = (n) => String(n).padStart(2, '0');
const toIso = (y, m, d) => `${y}-${pad2(m)}-${pad2(d)}`;
const parts = (iso) => iso.split('-').map(Number);
const weekdayMon0 = (iso) => {
  const [y, m, d] = parts(iso);
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7; // Mon=0 .. Sun=6
};

export function addDays(iso, n) {
  const [y, m, d] = parts(iso);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return toIso(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

/** Monday..Sunday of the week `offsetWeeks` from the week containing todayIso. */
export function weekRange(todayIso, offsetWeeks = 0) {
  const start = addDays(todayIso, -weekdayMon0(todayIso) + offsetWeeks * 7);
  return [start, addDays(start, 6)];
}

function guessYear(todayIso, month, day) {
  const [y] = parts(todayIso);
  for (const yr of [y, y + 1]) {
    const cand = toIso(yr, month, day);
    if (cand >= addDays(todayIso, -7)) return yr;
  }
  return y;
}

/** Parse "Mon, 23 March" / "23 March 2026" / "23/3/2026" → ISO date, or null. Ported from scraper._parse_date. */
export function parseDate(s, todayIso) {
  if (!s) return null;
  s = String(s).trim().replace(/^[A-Za-z]+,?\s+/, '');
  let m = s.match(/^(\d{1,2})\s+([A-Za-z]+)(?:\s+(\d{4}))?$/);
  if (m) {
    const mo = MONTH_MAP[m[2].toLowerCase().slice(0, 3)];
    const day = Number(m[1]);
    const year = m[3] ? Number(m[3]) : mo ? guessYear(todayIso, mo, day) : parts(todayIso)[0];
    if (mo && validDate(year, mo, day)) return toIso(year, mo, day);
  }
  m = s.match(/^(\d{1,2})[/-](\d{1,2})(?:[/-](\d{4}))?$/);
  if (m) {
    const day = Number(m[1]);
    const mo = Number(m[2]);
    const year = m[3] ? Number(m[3]) : guessYear(todayIso, mo, day);
    if (validDate(year, mo, day)) return toIso(year, mo, day);
  }
  return null;
}

function validDate(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

// ── times ─────────────────────────────────────────────────────────────────────

/** Parse "10:00:AM" / "10:00 AM" / "10am" / "2:30pm" / "14:00" → "HH:MM" 24h, or null. Ported from scraper._parse_time. */
export function parseTime(s) {
  if (!s) return null;
  s = String(s).trim();
  let m = s.match(/^(\d{1,2}):(\d{2})\s*:?\s*(AM|PM)$/i);
  if (m) {
    let h = Number(m[1]);
    const mn = Number(m[2]);
    const period = m[3].toUpperCase();
    if (period === 'PM' && h !== 12) h += 12;
    else if (period === 'AM' && h === 12) h = 0;
    return `${pad2(h)}:${pad2(mn)}`;
  }
  m = s.match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)$/i);
  if (m) {
    let h = Number(m[1]);
    const mn = m[2] ? Number(m[2]) : 0;
    const period = m[3].toUpperCase();
    if (period === 'PM' && h !== 12) h += 12;
    else if (period === 'AM' && h === 12) h = 0;
    return `${pad2(h)}:${pad2(mn)}`;
  }
  m = s.match(/^(\d{1,2}):(\d{2})$/);
  if (m) return `${pad2(Number(m[1]))}:${pad2(Number(m[2]))}`;
  return null;
}

export function parseTimeRange(s) {
  const parts2 = String(s).split(/\s*[-–]\s*/);
  if (parts2.length === 2) return [parseTime(parts2[0]), parseTime(parts2[1])];
  return [null, null];
}

/** '10:00'→'10am'  '14:00'→'2pm'  '13:30'→'1:30pm'. Ported from scraper._fmt_time. */
export function fmtTime(t) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || ''));
  if (!m) return t;
  let h = Number(m[1]);
  const mn = Number(m[2]);
  const period = h < 12 ? 'am' : 'pm';
  h = h % 12 || 12;
  return mn ? `${h}:${pad2(mn)}${period}` : `${h}${period}`;
}

export const fmtTimeRange = (start, end) => `${fmtTime(start)}-${fmtTime(end)}`;

// ── HTML cards ────────────────────────────────────────────────────────────────

const decodeEntities = (s) =>
  s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));

const stripTags = (html) => decodeEntities(html.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();

/** Parse one page of NAC HTML into BuskEvents: {date, location, start_time, end_time}. Ported from scraper._parse_html. */
export function parseCardsHtml(html, todayIso) {
  const events = [];
  if (!html) return events;
  // One chunk per booking card; chunk[0] is the page preamble.
  const chunks = String(html).split('col-cuttor').slice(1);
  for (const chunk of chunks) {
    const timesMatch = chunk.match(/dash-bx-times[\s\S]*?<\/ul>/);
    if (!timesMatch) continue;
    const lis = [...timesMatch[0].matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)].map((m) => stripTags(m[1]));
    if (lis.length < 2) continue;

    const evDate = parseDate(lis[0], todayIso);
    if (!evDate) continue;
    const [startT, endT] = parseTimeRange(lis[1]);
    if (!startT) continue;

    let location = 'See NAC website';
    const addr = chunk.match(/class="[^"]*\baddress\b[^"]*"[^>]*>([\s\S]*?)<\/li>/i);
    if (addr) location = stripTags(addr[1]);
    else if (lis[2]) location = lis[2];

    events.push({ date: evDate, location: location.toUpperCase(), start_time: startT, end_time: endT || startT });
  }
  return events;
}

/** The /public endpoint answers with a JSON string of HTML (or raw HTML): unwrap like scraper.scrape_schedule. */
export function pageHtmlOf(text) {
  try {
    const j = JSON.parse(text);
    return typeof j === 'string' ? j : text;
  } catch {
    return text;
  }
}

// ── consolidation + overrides ────────────────────────────────────────────────

/** Merge consecutive slots at the same location on the same day into one block. Ported from scraper.consolidate_events. */
export function consolidateEvents(events) {
  if (!events.length) return events;
  const sorted = [...events].sort((a, b) =>
    a.date.localeCompare(b.date) || a.location.localeCompare(b.location) || a.start_time.localeCompare(b.start_time));
  const merged = [];
  let cur = sorted[0];
  for (const nxt of sorted.slice(1)) {
    if (nxt.date === cur.date && nxt.location === cur.location && nxt.start_time === cur.end_time) {
      cur = { ...cur, end_time: nxt.end_time };
    } else {
      merged.push(cur);
      cur = nxt;
    }
  }
  merged.push(cur);
  merged.sort((a, b) => a.date.localeCompare(b.date) || a.start_time.localeCompare(b.start_time));
  return merged;
}

/**
 * Apply stored overrides (rows: id, type, date, location, start_time, end_time, new_start_time, new_end_time)
 * in list order. Ported from overrides.apply_overrides.
 */
export function applyOverrides(events, overrides, rangeStart, rangeEnd) {
  let result = [...events];
  for (const ov of overrides) {
    if (!(rangeStart <= ov.date && ov.date <= rangeEnd)) continue;
    const loc = String(ov.location).toUpperCase();
    if (ov.type === 'remove') {
      result = result.filter((e) => !(e.date === ov.date && e.location.toUpperCase() === loc));
    } else if (ov.type === 'modify') {
      result = result.filter((e) => !(e.date === ov.date && e.location.toUpperCase() === loc));
      result.push({ date: ov.date, location: loc, start_time: ov.new_start_time, end_time: ov.new_end_time });
    } else if (ov.type === 'add') {
      result.push({ date: ov.date, location: loc, start_time: ov.start_time, end_time: ov.end_time });
    }
  }
  return result;
}

export function formatOverridesList(overrides) {
  if (!overrides.length) return 'No active overrides.';
  const lines = ['<b>Active Overrides</b>\n'];
  for (const ov of overrides) {
    const t = String(ov.type).toUpperCase();
    if (t === 'ADD') lines.push(`[${ov.id}] ${t} ${ov.date} | ${ov.location} | ${ov.start_time}–${ov.end_time}`);
    else if (t === 'REMOVE') lines.push(`[${ov.id}] ${t} ${ov.date} | ${ov.location}`);
    else if (t === 'MODIFY') lines.push(`[${ov.id}] ${t} ${ov.date} | ${ov.location} → ${ov.new_start_time}–${ov.new_end_time}`);
  }
  lines.push('\nUse /clearoverride &lt;id&gt; to remove one.');
  return lines.join('\n');
}

// ── messages (Telegram HTML) ─────────────────────────────────────────────────

const SIGNATURE =
  '\n\n—\n' +
  '🎸 Mikew Community Hub: https://t.me/mikewmikewbeam\n' +
  '⚠️ Built by TheBooleanJulian · Not affiliated with NAC · © 2026 TheBooleanJulian';

// Locations come from scraped HTML; escape them for Telegram's HTML parse mode
// (the Python bot sent them raw — rendered text is unchanged, this just can't break the markup).
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const dayLabel = (iso) => {
  const [y, m, d] = parts(iso);
  return `<b>${DAY_NAMES[weekdayMon0(iso)]} ${d}/${m}/${y}</b>`;
};

export function buildDayMessage(events, dayIso, nacUrl) {
  const label = dayLabel(dayIso);
  if (!events.length) {
    return (
      `📅 <b>Today's Busking Schedule</b>\n${label}\n\n` +
      'No bookings found for today.\n\n' +
      `Please check the <a href="${nacUrl}">NAC website</a> directly, ` +
      'or ask Kew in chat for updates! 🙏' +
      SIGNATURE
    );
  }
  const lines = [`📅 <b>Today's Busking Schedule</b>\n${label}\n`];
  for (const ev of [...consolidateEvents(events)].sort((a, b) => a.start_time.localeCompare(b.start_time))) {
    lines.push(esc(ev.location), fmtTimeRange(ev.start_time, ev.end_time));
  }
  lines.push('', 'Please ask Kew here in chat or check the ' +
    `<a href="${nacUrl}">NAC website</a>, ` +
    'in case of cancellations/timing/location changes 🙏');
  return lines.join('\n') + SIGNATURE;
}

export function buildMessage(events, weekStartIso, weekEndIso, nacUrl) {
  const [sy, sm, sd] = parts(weekStartIso);
  const [ey, em, ed] = parts(weekEndIso);
  const weekLabel = `${sd} ${MONTH_ABBR[sm - 1]} – ${ed} ${MONTH_ABBR[em - 1]} ${ey}`;
  if (!events.length) {
    return (
      `📅 <b>Busking Schedule</b> | ${weekLabel}\n\n` +
      'No upcoming bookings found for this week.\n\n' +
      `Please check the <a href="${nacUrl}">NAC website</a> directly, ` +
      'or ask Kew in chat for updates! 🙏' +
      SIGNATURE
    );
  }
  const byDate = new Map();
  for (const ev of consolidateEvents(events)) {
    if (!byDate.has(ev.date)) byDate.set(ev.date, []);
    byDate.get(ev.date).push(ev);
  }
  const lines = [`📅 <b>Upcoming Busking Schedule</b>\n${weekLabel}\n`];
  for (const d of [...byDate.keys()].sort()) {
    const [, dm, dd] = parts(d);
    lines.push(`<b>${DAY_NAMES[weekdayMon0(d)]} ${dd}/${dm}</b>`);
    for (const ev of byDate.get(d).sort((a, b) => a.start_time.localeCompare(b.start_time))) {
      lines.push(esc(ev.location), fmtTimeRange(ev.start_time, ev.end_time));
    }
    lines.push('');
  }
  lines.push('Please ask Kew here in chat or check the ' +
    `<a href="${nacUrl}">NAC website</a>, ` +
    'in case of cancellations/timing/location changes 🙏');
  return lines.join('\n') + SIGNATURE;
}
