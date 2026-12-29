-- HALO° sync: database setup (v26.2).
--
-- What this is: the full setup of the online database, as run in Supabase on
-- 2 Dec 2026 (project "halo", Paris). It's kept here so the database can be rebuilt.
-- When to run it: only on a new, empty project (SQL Editor → paste → Run).
-- On the existing project it stops with "relation records already exists" and
-- changes nothing.
-- No password or key belongs in this file.

-- 1. The table: one row per task or inbox item
create table public.records (
  id          uuid primary key,                 -- made on the device, so retries never duplicate
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  kind        text not null check (kind in ('task', 'inbox')),
  data        jsonb not null default '{}'::jsonb,   -- the whole task or inbox item
  modified_at timestamptz not null,             -- when it was last changed, on the device
  deleted     boolean not null default false,   -- deletions are flags, so an old device can't undo them
  updated_at  timestamptz not null default now()    -- server time, used for "what changed since"
);
create index records_user_updated_idx on public.records (user_id, updated_at);

-- 2. Access rules: each signed-in user sees and changes only their own rows
alter table public.records enable row level security;
revoke all on public.records from anon;
grant select, insert, update on public.records to authenticated;

create policy "read own rows"   on public.records for select to authenticated
  using ((select auth.uid()) = user_id);
create policy "insert own rows" on public.records for insert to authenticated
  with check ((select auth.uid()) = user_id);
create policy "update own rows" on public.records for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

-- 3. "Newer edit wins", enforced by the database itself
create or replace function public.records_guard()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'UPDATE' then
    if new.modified_at <= old.modified_at then
      return null;               -- older or same edit: ignore it
    end if;
    new.user_id := old.user_id;  -- ownership can never change
  end if;
  new.updated_at := now();       -- server clock
  return new;
end $$;

create trigger records_guard before insert or update on public.records
  for each row execute function public.records_guard();

-- 4. "Delete my cloud data": erases the signed-in user's rows and their account
create or replace function public.delete_my_account()
returns void language plpgsql security definer set search_path = '' as $$
begin
  delete from public.records where user_id = auth.uid();
  delete from auth.users where id = auth.uid();
end $$;
revoke execute on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;

-- 5. Check (read-only, safe to run any time). Expected: 1 · true · 3 · 1 · 1
-- select
--   (select count(*) from pg_tables where schemaname = 'public' and tablename = 'records') as table_exists,
--   (select relrowsecurity from pg_class where oid = 'public.records'::regclass)          as rls_on,
--   (select count(*) from pg_policies where schemaname = 'public' and tablename = 'records') as policies,
--   (select count(*) from pg_trigger where tgname = 'records_guard')                       as guard,
--   (select count(*) from pg_proc where proname = 'delete_my_account')                     as delete_fn;
