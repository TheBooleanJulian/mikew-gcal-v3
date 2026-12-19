<div align="center">

# MikewNACBot (mikew-gcal-v3)

**Telegram bot that scrapes FattKew / OneBoyBand's NAC busking schedule and posts it to a group chat — automatically or on demand.**

![Python](https://img.shields.io/badge/-Python-3776AB?logo=python&logoColor=white)
![Telegram](https://img.shields.io/badge/-Telegram-26A5E4?logo=telegram&logoColor=white)
![Zeabur](https://img.shields.io/badge/-Zeabur-6C5CE7)
![License](https://img.shields.io/badge/license-AGPLv3%20%2B%20Commercial-00D4C8.svg)

![Hero](assets/hero.png)

</div>

---

> **Disclaimer:** This bot is built and maintained by TheBooleanJulian. It is not affiliated with, endorsed by, or associated with the National Arts Council (NAC) or any related government entities. Schedule data is sourced publicly from the NAC eServices website and may not always be accurate or up to date. Always verify directly with Kew or the [NAC website](https://eservices.nac.gov.sg/Busking/busker/profile/dbc5b6bc-e22a-4e60-9fe4-f4d6a1aa17a4).

---

## What it does

MikewNACBot scrapes FattKew / OneBoyBand's upcoming busking schedule from the NAC eServices website and formats it into clean Telegram messages. It auto-posts next week's full schedule every Friday at 8 PM SGT, and today's schedule every day at midnight SGT — so the group chat stays up to date without anyone having to lift a finger. Manual commands let anyone pull the current or next week's schedule on demand, and admins can add, remove, or modify show entries that aren't listed on NAC. This is the third iteration of the Mikew schedule tooling — it drops Google Calendar sync entirely in favor of posting straight to Telegram; see [mikew-gcal-v1](https://github.com/TheBooleanJulian/mikew-gcal-v1) and [mikew-gcal-v2](https://github.com/TheBooleanJulian/mikew-gcal-v2) for the earlier calendar-syncing versions.

## Features

- Auto-posts next week's Mon–Sun schedule every **Friday at 8 PM SGT**
- Auto-posts today's schedule every day at **midnight SGT**
- Manual commands: `/today`, `/thisweek`, `/nextweek`
- Admin-only schedule overrides — add, remove, or modify shows not on NAC
- Overrides are applied automatically to all queries and auto-posts
- Bot-core health check (`/healthz`) and branded status page
- Runs as a Cloudflare Worker (webhook + Cron Triggers); overrides stored in Supabase

## Tech Stack

| Layer | Choice |
|---|---|
| Bot | Cloudflare Worker (webhook), [thebooleanjulian-bot-core](https://github.com/TheBooleanJulian/thebooleanjulian-bot-core) JS edition |
| Scraper | fetch + a small HTML card parser (`core.js`) |
| Scheduler | Cron Triggers (Fri 20:00 SGT next-week post; daily 00:00 SGT today post) |
| Data | Supabase Postgres via Hyperdrive, schema `mikew_gcal_v3` (admin overrides only; the schedule itself is scraped fresh, never stored) |
| Hosting | Cloudflare Workers at mikew-gcal-v3.thebooleanjulian.dev |

## Commands

| Command | What it does |
|---|---|
| `/thisweek` | Post this week's schedule (Mon–Sun) |
| `/nextweek` | Post next week's schedule |
| `/today` | Post today's schedule |
| `/help` | Show help message |
| `/start` | Same as `/help` |

**Admin-only** (requires `ADMIN_IDS`):

| Command | What it does |
|---|---|
| `/addshow <date> <start> <end> <location...>` | Add a custom show override |
| `/removeshow <date> <location...>` | Remove a show override |
| `/modifyshow <date> <newstart> <newend> <location...>` | Modify an existing show override |
| `/overrides` | List all active overrides |
| `/clearoverride <id>` | Clear a specific override by ID |

## Screenshots

![Branded status page hero art](assets/hero.png)

_The image above is the branded status-page hero art; a full screenshot of the running `/healthz` status page is coming soon._

## Quick Start

```bash
git clone https://github.com/TheBooleanJulian/mikew-gcal-v3
cd mikew-gcal-v3
pip install -r requirements.txt
cp .env.example .env
# Fill in BOT_TOKEN, CHAT_ID, and optionally ADMIN_IDS in .env
python bot.py
```

## Configuration

| Variable | Required | Description |
|---|---|---|
| `BOT_TOKEN` | Yes | Telegram bot token from @BotFather (secret; was `TELEGRAM_BOT_TOKEN`) |
| `WEBHOOK_SECRET` | Yes | Long random string Telegram sends back on every update (secret) |
| `CHAT_ID` | Yes | Telegram chat/group ID the auto-posts go to (secret) |
| `ADMIN_IDS` | No | Comma-separated Telegram user IDs with access to admin commands (secret on Workers; unset = no admins) |

## Project Structure

```
mikew-gcal-v3/
|-- worker.js         webhook, commands, crons, NAC fetch (production)
|-- core.js           card parsing, consolidation, overrides, message building (pure)
|-- schema.sql        copy of the thebooleanjulian-db migration, for tests
|-- wrangler.jsonc
|-- test/
|-- bot.py            legacy Python bot (polling), kept for rollback until cutover is confirmed
|-- scraper.py        legacy scraper (requests + BeautifulSoup)
|-- overrides.py      legacy JSON-file overrides
|-- health.py         legacy Flask health check and status page (port 8080)
|-- requirements.txt  Python dependencies (legacy)
|-- Dockerfile        legacy container definition
|-- zeabur.json       legacy Zeabur deployment config
`-- .env.example      Environment variable template (legacy)
```

## Deployment (Cloudflare Workers)

Production is the Worker in `worker.js` (logic in `core.js`, overrides in Supabase schema `mikew_gcal_v3`).

1. **Database.** In `thebooleanjulian-db`: `node scripts/apply.mjs <supabase.env> --only 20261219130000`, then `node scripts/provision.mjs <supabase.env> mikew_gcal_v3 <secrets/db>`. It prints a Hyperdrive id.
2. **Config.** Put that id in `wrangler.jsonc` and uncomment `hyperdrive` and `routes`.
3. **Secrets** (`npx wrangler secret put <NAME>`): `BOT_TOKEN`, `WEBHOOK_SECRET`, `CHAT_ID`, `ADMIN_IDS`.
4. **Deploy.** `npx wrangler deploy`, then open `/healthz`: postgres should say `ok`.
5. **Webhook.** `https://api.telegram.org/bot<BOT_TOKEN>/setWebhook?url=https://mikew-gcal-v3.thebooleanjulian.dev/webhook&secret_token=<WEBHOOK_SECRET>`. This also stops the old polling bot, so suspend its Zeabur service right away.
6. Add the repo to `thebooleanjulian-bot-core/deploy/workers-fleet.json` so bot-core updates redeploy it.

Tests: `npm test` (core parsing/formatting plus the webhook and cron flow against an embedded Postgres, Telegram and NAC faked).

Rollback: `deleteWebhook` (or point it back), resume the Zeabur service. Overrides made on the Worker live in Supabase and are not copied back to the legacy JSON file.

## Status / Roadmap

- [x] NAC scraper with pagination
- [x] Friday auto-post (next week's schedule)
- [x] Daily midnight auto-post (today's schedule)
- [x] Admin override commands
- [x] Health check + status page
- [x] Ported from Zeabur (Python polling) to a Cloudflare Worker (webhook + Cron Triggers), overrides in Supabase
- [ ] Cancellation detection / change alerts

## Changelog

- **2026-12-19** — Ported to a Cloudflare Worker: webhook in place of polling, Cron Triggers replace APScheduler (Fri 20:00 SGT next-week post, daily 00:00 SGT today post), the NAC scraper is now a small HTML parser in `core.js`, and admin overrides live in Supabase (`mikew_gcal_v3`) instead of a JSON file on the container disk. The status page is the shared bot-core page; it no longer embeds live schedule sections. Locations are HTML-escaped before sending (rendered text unchanged). The Python bot stays in the repo until the cutover is confirmed.
- **2026-07-18** — Rebranded README with hero image and updated maintainer attribution; switched project to dual AGPLv3 + commercial licensing
- **2026-04-08** — Fixed HTML parse mode escaping for angle brackets in admin command examples; fixed missing module import in Docker build; added Flask health check server (`/healthz` + `/`) with branded status page; added admin commands (`/addshow`, `/removeshow`, `/modifyshow`, `/overrides`, `/clearoverride`) and schedule overrides system
- **2026-03-30** — Fixed duplicate auto-posts on redeploy using `misfire_grace_time` and `max_instances`; added copyright and disclaimer notices to all files and bot messages
- **2026-03-27/28** — Added `/today` command and daily midnight auto-post; renamed `/schedule` to `/thisweek`; fixed today's date resolving in SGT instead of server local timezone; added signature line to schedule outputs
- **2026-03-24** — Initial working bot: `bot.py`, NAC scraper with pagination fix, NAC events endpoint

<!-- tbj:license:start · managed by tbj-brand — edits inside are overwritten -->
## License

This project is dual licensed.

- **Community Edition** — [GNU Affero General Public License v3 (AGPLv3)](LICENSE). Free to use, modify, and self-host. If you distribute a modified version or run it as a network service, you must make the corresponding source available.
- **Commercial License** — for organisations that want to embed, modify, or distribute this software without AGPLv3's obligations. See [COMMERCIAL-LICENSE.md](COMMERCIAL-LICENSE.md).
<!-- tbj:license:end -->

---

<div align="center">
<sub>Built by <a href="https://github.com/TheBooleanJulian">@TheBooleanJulian</a></sub>
</div>
