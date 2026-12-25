alter table public.words
  add column if not exists example text not null default '',
  add column if not exists part_of_speech text[] not null default '{}'::text[];

create index if not exists words_part_of_speech_idx
  on public.words using gin (part_of_speech);
