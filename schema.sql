-- mikew-gcal-v3 (MikewNACBot on Cloudflare Workers): admin schedule overrides applied on top of the
-- scraped NAC events. Types: add (extra show), remove (cancel a location that day),
-- modify (replace a location's slots that day with new_start_time..new_end_time).
-- App role: mikew_gcal_v3_app (password via scripts/provision.mjs mikew_gcal_v3).
-- The database repo keeps the original: thebooleanjulian-db supabase/migrations/20261219130000_mikew_gcal_v3.sql.
-- Change both together.

create schema if not exists mikew_gcal_v3;

create table if not exists mikew_gcal_v3.overrides (
  id              text primary key,          -- uuid4()[:8], as in overrides.py
  type            text not null check (type in ('add', 'remove', 'modify')),
  date            date not null,
  location        text not null,             -- stored uppercased, as in overrides.py
  start_time      text,                      -- add only, "HH:MM"
  end_time        text,                      -- add only, "HH:MM"
  new_start_time  text,                      -- modify only, "HH:MM"
  new_end_time    text,                      -- modify only, "HH:MM"
  created_at      timestamptz not null default now()
);
create index if not exists overrides_date_idx on mikew_gcal_v3.overrides (date);

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'mikew_gcal_v3_app') then
    create role mikew_gcal_v3_app nologin;
  end if;
end $$;

revoke all on schema mikew_gcal_v3 from public;
grant usage on schema mikew_gcal_v3 to mikew_gcal_v3_app;
grant select, insert, delete on all tables in schema mikew_gcal_v3 to mikew_gcal_v3_app;
alter default privileges in schema mikew_gcal_v3 grant select, insert, delete on tables to mikew_gcal_v3_app;
