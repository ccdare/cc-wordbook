create table if not exists public.words (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  term text not null default '',
  reading text not null default '',
  meaning text not null default '',
  notes text not null default '',
  cards jsonb not null default '{}'::jsonb,
  created_at bigint not null default 0,
  updated_at bigint not null default 0,
  deleted_at bigint
);

alter table public.words enable row level security;

create index if not exists words_user_updated_idx
  on public.words (user_id, updated_at desc);

drop policy if exists "Users can read own words" on public.words;
create policy "Users can read own words"
  on public.words
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users can insert own words" on public.words;
create policy "Users can insert own words"
  on public.words
  for insert
  to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can update own words" on public.words;
create policy "Users can update own words"
  on public.words
  for update
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can delete own words" on public.words;
create policy "Users can delete own words"
  on public.words
  for delete
  to authenticated
  using ((select auth.uid()) = user_id);

revoke all on table public.words from anon;
grant select, insert, update, delete on table public.words to authenticated;
