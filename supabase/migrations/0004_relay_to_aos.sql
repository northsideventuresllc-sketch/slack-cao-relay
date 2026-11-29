-- 0004_relay_to_aos.sql: a copy of nv-vault 'Infrastructure Code/database/NI Brain/012_relay_to_aos.sql'.
-- The canonical copy is the nv-vault file; this one is the same text so there is one source. Applies after 0003_cao_agent_names.sql, in the cutover window only.

-- 012_relay_to_aos.sql (apply name: aos_012_relay_to_aos)
-- S4 Comms and Relay, v4.0 finish, item 46 (Fable decision B).
-- Relay data: the lease and heartbeat tables stay in NI Brain but move into the aos schema; message text
-- stays in Slack; the brain keeps only a pointer row (Slack link, fire id, state) in a new pointer-only table.
-- After the relay repo is repointed (branch aos/v4-relay-cutover) and live, agent_comms is dropped
-- (wave 3; SQL: Logs/Agent OS Build/Parked SQL/s4-drop-agent-comms-wave3.sql).
-- Idempotent: every step checks first. Moving a table keeps its rows, columns and indexes.
-- Not applied by hand: applies only after the council gate scores 95+ on this exact file (Rules 6, 13.7).
--
-- agent_comms drop (item 46), JB order 2026-11-29: NO week-long wait. It runs THE SAME DAY, right after this file has moved the relay
-- tables and the relay is confirmed posting (four lease rows held, a test post per channel). File: Logs/Agent OS Build/Parked SQL/s4-drop-agent-comms-wave3.sql.
-- v2 (2026-11-29, Slack relay unblock): one transaction (begin/commit) with a VERIFY block that raises, so a
-- wrong result rolls everything back. Guards: NI Brain only, old relay stopped (no live lease or heartbeat), live
-- lease check is the expected one. The relay wrappers are now called with the harness IDENTITY TOKEN (first
-- argument p_token, checked against aos_safe.harness_identities as public.aos_mirror_status_report does). Gate try 2 (D1 to D5): pointers are written by
-- the RECEIVING relay (to_cao = caller); muse reads every pointer (its sweeps), the others only theirs; the merge never changes to_cao, from_cao or
-- created_at; slack_link is an exact Slack permalink and fire_id a short id (no message text fits, rule 14.5); heartbeat updates touch heartbeat_at only over the
-- publishable key, so the relay holds no database key (Rules 20.4, 20.7). aos_relay_delete stays service_role only.
-- Target: NI Brain (uaztknnipdxxptrmlxlb). Never qtesdsxrfggdlxdaraaq.

begin;
set local lock_timeout = '10s';
set local statement_timeout = '60s';

-- Guards. Read-only; each raises and rolls the whole file back.
do $$
declare def text;
begin
  if to_regnamespace('aos') is null or to_regnamespace('aos_safe') is null or to_regclass('aos_safe.harness_identities') is null
     or to_regprocedure('aos._lock(regclass)') is null or to_regnamespace('extensions') is null then
    raise exception 'not NI Brain: aos, aos_safe.harness_identities, aos._lock or extensions is missing; stop and report';
  end if;
  -- The old VM relay must be stopped (Apply List Part 4 step 3). While the tables are still in public, any unexpired
  -- lease or a heartbeat in the last 10 minutes means an old relay is still writing; the rename would race it.
  if to_regclass('public.cao_relay_lease') is not null then
    lock table public.cao_relay_lease, public.cao_heartbeat in access exclusive mode;
    if exists (select 1 from public.cao_relay_lease where expires_at > now()) then
      raise exception 'an unexpired lease exists in public.cao_relay_lease: the old relay is not stopped; stop and report';
    end if;
    if exists (select 1 from public.cao_heartbeat where heartbeat_at > now() - interval '10 minutes') then
      raise exception 'a heartbeat newer than 10 minutes exists in public.cao_heartbeat: the old relay is not stopped; stop and report';
    end if;
  end if;
  -- The lease check must read the old list (or already the new one); anything else is unknown, so stop.
  select pg_get_constraintdef(oid) into def from pg_constraint
   where conname = 'cao_relay_lease_name_known' and conrelid = coalesce(to_regclass('aos.cao_relay_lease'), to_regclass('public.cao_relay_lease'));
  if def is not null and not (def like '%axon-hermes%' or def like '%''axon''%') then
    raise exception 'unexpected cao_relay_lease_name_known: %; stop and report', def;
  end if;
end $$;

do $$
begin
  -- the 0002 compatibility views keep the old cto_* names alive in public; they go first
  drop view if exists public.cto_relay_lease;
  drop view if exists public.cto_heartbeat;
  if to_regclass('public.cao_relay_lease') is not null and to_regclass('aos.cao_relay_lease') is null then
    alter table public.cao_relay_lease set schema aos;
  end if;
  if to_regclass('public.cao_heartbeat') is not null and to_regclass('aos.cao_heartbeat') is null then
    alter table public.cao_heartbeat set schema aos;
  end if;
  if to_regclass('aos.cao_relay_lease') is null or to_regclass('aos.cao_heartbeat') is null then
    raise exception 'relay tables not found in public or aos; stop and report';
  end if;
end $$;

-- The relay program for AXON CAO is now named 'axon' (it was 'axon-hermes'). The lease row name and its check follow.
-- BEFORE applying, run this read-only and keep the answer (the live constraint text must match what is replaced here):
--   select conname, pg_get_constraintdef(oid) from pg_constraint where conrelid = 'aos.cao_relay_lease'::regclass;
-- Idempotent: the constraint comes off, the row is renamed (only if no 'axon' row exists yet), the constraint goes back on with the new name list.
do $$
begin
  -- Both rows at once would make the new check fail half way; stop before anything changes in this block.
  if exists (select 1 from aos.cao_relay_lease where name = 'axon-hermes') and exists (select 1 from aos.cao_relay_lease where name = 'axon') then
    raise exception 'lease rows axon and axon-hermes both exist; stop and report to Claude CAO';
  end if;
  alter table aos.cao_relay_lease drop constraint if exists cao_relay_lease_name_known;
  update aos.cao_relay_lease set name = 'axon'
   where name = 'axon-hermes' and not exists (select 1 from aos.cao_relay_lease where name = 'axon');
  alter table aos.cao_relay_lease add constraint cao_relay_lease_name_known check (name in ('muse', 'claude', 'gemini', 'axon'));
end $$;

-- Pointer-only: where a relayed message lives in Slack and what state it is in. No message text column.
-- Target: NI Brain (uaztknnipdxxptrmlxlb). Never qtesdsxrfggdlxdaraaq.
-- Rollback:
--   drop function if exists public.aos_relay_select(text, text, jsonb, int), public.aos_relay_upsert(text, text, jsonb, text, text),
--     public.aos_relay_update(text, text, jsonb, jsonb), public.aos_relay_delete(text, jsonb),
--     aos._relay_check(text, text[]), aos._relay_where(text, jsonb), aos._relay_caller(text), aos._relay_scope(text, text, jsonb, boolean);
--   drop trigger if exists relay_pointers_touch on aos.relay_pointers;
--   drop function if exists aos._relay_pointers_touch();
--   drop table if exists aos.relay_pointers;

create table if not exists aos.relay_pointers (
  row_id text primary key,                       -- made by the writer: relay-<yyyymmddhhmmss>-<rand>
  from_cao text not null check (from_cao in ('muse', 'claude', 'gemini', 'axon')),
  to_cao text not null check (to_cao in ('muse', 'claude', 'gemini', 'axon')),
  slack_channel text not null check (slack_channel in ('cao-bots', 'cao-muse', 'cao-claude', 'cao-gemini', 'cao-axon')),
  slack_link text not null,                       -- an exact Slack permalink (check below): a link, never message text
  fire_id text,                                   -- the run id this message started, if any (short id; check below)
  state text not null check (state in ('posted', 'delivered', 'answered', 'failed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (from_cao <> to_cao));
-- Rule 14.5: no message body can be stored. The link is an end-anchored permalink (channel id, optional message part, optional thread query); the id is short and plain.
alter table aos.relay_pointers drop constraint if exists relay_pointers_slack_link_check;
alter table aos.relay_pointers add constraint relay_pointers_slack_link_check
  check (slack_link ~ '^https://[a-z0-9-]+\.slack\.com/archives/[A-Z0-9]{9,12}(/p[0-9]{16}(\?thread_ts=[0-9]{10}\.[0-9]{6}&cid=[A-Z0-9]{9,12})?)?$');
alter table aos.relay_pointers drop constraint if exists relay_pointers_fire_id_check;
alter table aos.relay_pointers add constraint relay_pointers_fire_id_check check (fire_id is null or fire_id ~ '^[A-Za-z0-9._:-]{1,64}$');
create index if not exists relay_pointers_to_state_idx on aos.relay_pointers (to_cao, state);
-- updated_at is kept by the database, not trusted from the caller.
create or replace function aos._relay_pointers_touch() returns trigger language plpgsql set search_path = '' as $$
begin new.updated_at = now(); return new; end $$;
drop trigger if exists relay_pointers_touch on aos.relay_pointers;
create trigger relay_pointers_touch before update on aos.relay_pointers
  for each row execute function aos._relay_pointers_touch();
select aos._lock('aos.relay_pointers');
select aos._lock('aos.cao_relay_lease');
select aos._lock('aos.cao_heartbeat');

-- ---------------------------------------------------------------------------------------------
-- Public wrappers: the relay reaches aos over REST only through these (aos stays off the API,
-- same pattern as 005, 011 and aos_mirror_status_report). select, upsert and update take the caller's harness
-- identity token as p_token and are callable with the publishable key (anon): the token is the credential, and
-- what each identity may touch is fixed below. aos_relay_delete stays service_role only (no relay calls it).
-- Allow-listed to the three relay tables.
-- Column-agnostic on purpose: columns are checked against the real table at call time and every
-- value is cast to the column's own type, so the wrappers fit the tables whatever their columns are.
-- A filter is a json object: {"col": value} means equals; {"col": {"lt": v}} also takes eq, ne, lte, gt, gte. A null value is allowed only with eq or ne.
-- ---------------------------------------------------------------------------------------------
create or replace function aos._relay_check(p_table text, p_cols text[])
returns void language plpgsql set search_path = '' as $$
declare c text;
begin
  if p_table not in ('cao_relay_lease', 'cao_heartbeat', 'relay_pointers') then raise exception 'not a relay table'; end if;
  foreach c in array coalesce(p_cols, '{}') loop
    if not exists (select 1 from pg_attribute a where a.attrelid = ('aos.' || p_table)::regclass and a.attname = c
                   and a.attnum > 0 and not a.attisdropped) then
      raise exception 'no such column: %', c;
    end if;
  end loop;
end $$;

create or replace function aos._relay_where(p_table text, p_filter jsonb)
returns text language plpgsql set search_path = '' as $$
declare k text; v jsonb; op text; val jsonb; typ text; parts text[] := '{}'; sym text;
begin
  if p_filter is null or jsonb_typeof(p_filter) <> 'object' then raise exception 'filter must be an object'; end if;
  perform aos._relay_check(p_table, array(select jsonb_object_keys(p_filter)));
  for k, v in select * from jsonb_each(p_filter) loop
    select format_type(a.atttypid, a.atttypmod) into typ from pg_attribute a where a.attrelid = ('aos.' || p_table)::regclass and a.attname = k;
    if jsonb_typeof(v) = 'object' then
      if (select count(*) from jsonb_object_keys(v)) <> 1 then raise exception 'one operator per column'; end if;
      select key, value into op, val from jsonb_each(v);
      sym := case op when 'eq' then '=' when 'ne' then '<>' when 'lt' then '<' when 'lte' then '<=' when 'gt' then '>' when 'gte' then '>=' end;
      if sym is null then raise exception 'unknown operator'; end if;
    else sym := '='; val := v; end if;
    if jsonb_typeof(val) = 'null' then
      if sym not in ('=', '<>') then raise exception 'null is allowed only with eq or ne'; end if;
      parts := parts || format('%I %s null', k, case sym when '=' then 'is' else 'is not' end);
    else
      parts := parts || format('%I %s %L::%s', k, sym, val #>> '{}', typ);
    end if;
  end loop;
  return coalesce(nullif(array_to_string(parts, ' and '), ''), 'true');
end $$;

-- Who is calling: the harness identity token, hashed and matched in aos_safe.harness_identities (status complete).
-- Returns the relay name that identity runs (AXON CAO runs in Hermes, so hermes is axon), or null for an unknown token.
create or replace function aos._relay_caller(p_token text)
returns text language plpgsql stable security definer set search_path = '' as $$
declare ident text;
begin
  select harness into ident from aos_safe.harness_identities
   where status = 'complete' and token_hash = encode(extensions.digest(coalesce(p_token, ''), 'sha256'), 'hex');
  return case ident when 'muse' then 'muse' when 'claude_code' then 'claude' when 'gemini_antigravity' then 'gemini' when 'hermes' then 'axon' end;
end $$;

-- The row scope of a caller. p_write = false is a read, true is an update.
--   lease: its own row. Heartbeats: read all; written only for MUSE and MINI-POLLER. Pointers: the RECEIVER writes (to_cao = caller);
--   a read is the pointers the caller sent or is to receive, and muse (its sweeps look at every CAO's pointers) reads them all, read-only.
create or replace function aos._relay_scope(p_table text, p_cao text, p_filter jsonb, p_write boolean default false)
returns text language plpgsql set search_path = '' as $$
declare w text := aos._relay_where(p_table, p_filter);
begin
  return case
    when p_table = 'cao_relay_lease' then format('(%s) and name = %L', w, p_cao)
    when p_table = 'cao_heartbeat' and p_write then format('(%s) and agent in (''MUSE'', ''MINI-POLLER'')', w)
    when p_table = 'relay_pointers' and p_write then format('(%s) and to_cao = %L', w, p_cao)
    when p_table = 'relay_pointers' and p_cao <> 'muse' then format('(%s) and (from_cao = %L or to_cao = %L)', w, p_cao, p_cao)
    else w end;
end $$;

-- v1 had other argument lists; remove them so no old overload (service_role, no token) is left behind.
drop function if exists public.aos_relay_select(text, jsonb, int);
drop function if exists public.aos_relay_upsert(text, jsonb, text);
drop function if exists public.aos_relay_upsert(text, jsonb, text, text);
drop function if exists public.aos_relay_update(text, jsonb, jsonb);
drop function if exists aos._relay_scope(text, text, jsonb);   -- v2 first draft had 3 arguments

create or replace function public.aos_relay_select(p_token text, p_table text, p_filter jsonb default '{}'::jsonb, p_limit int default 100)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare cao text := aos._relay_caller(p_token); out jsonb;
begin
  if cao is null then raise exception 'identity not recognised'; end if;
  execute format('select coalesce(jsonb_agg(to_jsonb(t)), ''[]''::jsonb) from (select * from aos.%I where %s limit %s) t',
    p_table, aos._relay_scope(p_table, cao, p_filter), least(greatest(coalesce(p_limit, 100), 1), 1000)) into out;
  return out;
end $$;

-- p_on_conflict: 'update' (default) merges the row into the existing one; 'nothing' leaves an existing row alone and
-- returns no row (the relay's insertLease: null means another relay took the row first).
-- Per identity: a lease row only under its own name; a pointer only TO itself (the receiving relay writes it; the sender is data, an existing
-- pointer is merged only if this caller is its receiver, and the merge never changes from_cao, to_cao or created_at); heartbeats only by muse
-- (rows MUSE and MINI-POLLER). The conflict column is the table's key.
create or replace function public.aos_relay_upsert(p_token text, p_table text, p_row jsonb, p_conflict text, p_on_conflict text default 'update')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare cao text := aos._relay_caller(p_token); cols text[]; collist text; setlist text; action text; guard text := ''; out jsonb;
begin
  if cao is null then raise exception 'identity not recognised'; end if;
  if p_row is null or jsonb_typeof(p_row) <> 'object' then raise exception 'row must be an object'; end if;
  if coalesce(p_on_conflict, 'update') not in ('update', 'nothing') then raise exception 'p_on_conflict must be update or nothing'; end if;
  if p_table not in ('cao_relay_lease', 'cao_heartbeat', 'relay_pointers') then raise exception 'not a relay table'; end if;
  if p_conflict is distinct from (case p_table when 'cao_relay_lease' then 'name' when 'cao_heartbeat' then 'agent' else 'row_id' end) then
    raise exception 'conflict column must be the table key'; end if;
  if p_table = 'cao_relay_lease' and p_row->>'name' is distinct from cao then raise exception 'a relay may write only its own lease row'; end if;
  if p_table = 'relay_pointers' then
    if p_row->>'to_cao' is distinct from cao then raise exception 'a relay may write only pointers it receives'; end if;
    guard := format(' where aos.relay_pointers.to_cao = %L', cao);
  end if;
  if p_table = 'cao_heartbeat' and (cao <> 'muse' or coalesce(p_row->>'agent', '') not in ('MUSE', 'MINI-POLLER')) then
    raise exception 'only muse writes heartbeats (MUSE, MINI-POLLER)'; end if;
  cols := array(select jsonb_object_keys(p_row));
  perform aos._relay_check(p_table, cols || p_conflict);
  collist := (select string_agg(format('%I', c), ', ') from unnest(cols) c);
  -- the merge never moves a key column: the key, the sender, the receiver, the creation time (pointers) or the name/agent (lease, heartbeat)
  setlist := (select string_agg(format('%I = excluded.%I', c, c), ', ') from unnest(cols) c
               where c <> p_conflict and not (p_table = 'relay_pointers' and c in ('row_id', 'from_cao', 'to_cao', 'created_at')));
  action := case when coalesce(p_on_conflict, 'update') = 'nothing' or setlist is null then 'nothing' else 'update set ' || setlist || guard end;
  execute format('with ins as (insert into aos.%1$I (%2$s) select %2$s from jsonb_populate_record(null::aos.%1$I, $1) on conflict (%3$I) do %4$s returning *) select coalesce(jsonb_agg(to_jsonb(ins)), ''[]''::jsonb) from ins',
    p_table, collist, p_conflict, action) into out using p_row;
  return out;
end $$;

-- Compare-and-swap: updates only rows matching the filter, inside the caller's scope; returns how many changed (the lease uses this).
-- A lease patch cannot rename the row, a pointer patch cannot change its key, sender, receiver or created_at, a heartbeat patch only heartbeat_at.
-- Pointers are updated only by their receiver; the lease only by its owner.
create or replace function public.aos_relay_update(p_token text, p_table text, p_filter jsonb, p_patch jsonb)
returns int language plpgsql security definer set search_path = '' as $$
declare cao text := aos._relay_caller(p_token); cols text[]; setlist text; n int;
begin
  if cao is null then raise exception 'identity not recognised'; end if;
  if p_patch is null or jsonb_typeof(p_patch) <> 'object' then raise exception 'patch must be an object'; end if;
  if p_filter is null or p_filter = '{}'::jsonb then raise exception 'update needs a filter'; end if;
  if p_table = 'cao_heartbeat' and cao <> 'muse' then raise exception 'only muse writes heartbeats'; end if;
  cols := array(select jsonb_object_keys(p_patch));
  if p_table = 'cao_heartbeat' and not (cols <@ array['heartbeat_at']) then raise exception 'a heartbeat patch may change heartbeat_at only'; end if;
  if p_table = 'cao_relay_lease' and 'name' = any(cols) then raise exception 'a lease row cannot be renamed'; end if;
  if p_table = 'relay_pointers' and cols && array['row_id', 'from_cao', 'to_cao', 'created_at'] then raise exception 'pointer key, sender, receiver and created_at are fixed'; end if;
  perform aos._relay_check(p_table, cols);
  setlist := (select string_agg(format('%I = (jsonb_populate_record(null::aos.%I, $1)).%I', c, p_table, c), ', ') from unnest(cols) c);
  execute format('with u as (update aos.%I set %s where %s returning 1) select count(*) from u', p_table, setlist, aos._relay_scope(p_table, cao, p_filter, true)) into n using p_patch;
  return n;
end $$;

-- Not used by any relay; kept for the CAO's own clean-up through service_role. No token route.
create or replace function public.aos_relay_delete(p_table text, p_filter jsonb)
returns int language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  if p_filter is null or p_filter = '{}'::jsonb then raise exception 'delete needs a filter'; end if;
  execute format('with d as (delete from aos.%I where %s returning 1) select count(*) from d', p_table, aos._relay_where(p_table, p_filter)) into n;
  return n;
end $$;

revoke all on function aos._relay_check(text, text[]), aos._relay_where(text, jsonb), aos._relay_caller(text), aos._relay_scope(text, text, jsonb, boolean) from public, anon, authenticated;
revoke all on function public.aos_relay_select(text, text, jsonb, int), public.aos_relay_upsert(text, text, jsonb, text, text),
  public.aos_relay_update(text, text, jsonb, jsonb), public.aos_relay_delete(text, jsonb) from public, anon, authenticated;
-- The token is the credential: the three token wrappers are open to the publishable key (anon). Delete is not.
grant execute on function public.aos_relay_select(text, text, jsonb, int), public.aos_relay_upsert(text, text, jsonb, text, text),
  public.aos_relay_update(text, text, jsonb, jsonb) to anon, authenticated, service_role;
grant execute on function public.aos_relay_delete(text, jsonb) to service_role;

-- VERIFY. Raises on the first wrong answer, which rolls the whole file back (nothing is half applied).
do $$
declare n int; bad boolean := false;
begin
  if to_regclass('aos.cao_relay_lease') is null or to_regclass('aos.cao_heartbeat') is null or to_regclass('aos.relay_pointers') is null then
    raise exception 'VERIFY: an aos relay table is missing'; end if;
  if to_regclass('public.cao_relay_lease') is not null or to_regclass('public.cao_heartbeat') is not null
     or to_regclass('public.cto_relay_lease') is not null or to_regclass('public.cto_heartbeat') is not null then
    raise exception 'VERIFY: an old public relay table or cto_* view is still there'; end if;
  if (select count(*) from pg_proc p join pg_namespace s on s.oid = p.pronamespace where s.nspname = 'public' and p.proname like 'aos_relay_%') <> 4 then
    raise exception 'VERIFY: expected exactly 4 public aos_relay_* functions'; end if;
  if (select count(*) from pg_proc where proname = 'aos_relay_upsert') <> 1 or (select pronargs from pg_proc where proname = 'aos_relay_upsert') <> 5 then
    raise exception 'VERIFY: aos_relay_upsert must be one function with 5 arguments'; end if;
  if not (has_function_privilege('anon', 'public.aos_relay_select(text,text,jsonb,int)', 'execute')
      and has_function_privilege('anon', 'public.aos_relay_upsert(text,text,jsonb,text,text)', 'execute')
      and has_function_privilege('anon', 'public.aos_relay_update(text,text,jsonb,jsonb)', 'execute')) then
    raise exception 'VERIFY: the token wrappers are not callable by the publishable key'; end if;
  if has_function_privilege('anon', 'public.aos_relay_delete(text,jsonb)', 'execute') or has_function_privilege('authenticated', 'public.aos_relay_delete(text,jsonb)', 'execute') then
    raise exception 'VERIFY: aos_relay_delete is open to anon or authenticated'; end if;
  if has_function_privilege('anon', 'aos._relay_caller(text)', 'execute') or has_function_privilege('anon', 'aos._relay_scope(text,text,jsonb,boolean)', 'execute') then
    raise exception 'VERIFY: an aos helper function is open to anon'; end if;
  if has_table_privilege('anon', 'aos.relay_pointers', 'select') or has_table_privilege('authenticated', 'aos.cao_relay_lease', 'select')
     or has_table_privilege('anon', 'aos.cao_heartbeat', 'select') then
    raise exception 'VERIFY: a relay table is readable by anon or authenticated'; end if;
  select count(*) into n from pg_class where oid in ('aos.relay_pointers'::regclass, 'aos.cao_relay_lease'::regclass, 'aos.cao_heartbeat'::regclass) and relrowsecurity and relforcerowsecurity;
  if n <> 3 then raise exception 'VERIFY: row level security is not on and forced on all three relay tables'; end if;
  if not exists (select 1 from pg_constraint where conname = 'cao_relay_lease_name_known' and conrelid = 'aos.cao_relay_lease'::regclass
                 and pg_get_constraintdef(oid) like '%''muse''%' and pg_get_constraintdef(oid) like '%''claude''%' and pg_get_constraintdef(oid) like '%''gemini''%'
                 and pg_get_constraintdef(oid) like '%''axon''%' and pg_get_constraintdef(oid) not like '%axon-hermes%') then
    raise exception 'VERIFY: cao_relay_lease_name_known does not list muse, claude, gemini, axon'; end if;
  if exists (select 1 from aos.cao_relay_lease where name = 'axon-hermes') then raise exception 'VERIFY: a lease row axon-hermes is left'; end if;
  if not exists (select 1 from pg_constraint where conrelid = 'aos.relay_pointers'::regclass and conname = 'relay_pointers_slack_link_check' and pg_get_constraintdef(oid) like '%$''%')
     or not exists (select 1 from pg_constraint where conrelid = 'aos.relay_pointers'::regclass and conname = 'relay_pointers_fire_id_check') then
    raise exception 'VERIFY: the slack_link or fire_id check is missing or not end-anchored'; end if;
  if not exists (select 1 from pg_trigger where tgrelid = 'aos.relay_pointers'::regclass and tgname = 'relay_pointers_touch' and not tgisinternal) then
    raise exception 'VERIFY: relay_pointers_touch trigger is missing'; end if;
  if exists (select 1 from information_schema.columns where table_schema = 'aos' and table_name = 'relay_pointers' and column_name in ('body', 'text', 'message', 'content', 'task')) then
    raise exception 'VERIFY: relay_pointers must hold no message text column'; end if;
  -- Behaviour: an unknown token is refused by all three token wrappers (no database key and no valid token needed).
  begin perform public.aos_relay_select('not-a-token', 'cao_relay_lease'); bad := true; exception when others then if sqlerrm <> 'identity not recognised' then bad := true; end if; end;
  begin perform public.aos_relay_upsert('not-a-token', 'cao_relay_lease', '{"name":"muse"}'::jsonb, 'name'); bad := true; exception when others then if sqlerrm <> 'identity not recognised' then bad := true; end if; end;
  begin perform public.aos_relay_update('not-a-token', 'cao_relay_lease', '{"name":"muse"}'::jsonb, '{"epoch":2}'::jsonb); bad := true; exception when others then if sqlerrm <> 'identity not recognised' then bad := true; end if; end;
  begin perform public.aos_relay_select(null, 'cao_relay_lease'); bad := true; exception when others then if sqlerrm <> 'identity not recognised' then bad := true; end if; end;
  if bad then raise exception 'VERIFY: a token wrapper did not refuse an unknown token'; end if;
end $$;

commit;
