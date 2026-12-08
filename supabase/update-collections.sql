-- Collections and driver pages: an additive update for a database that already ran schema.sql.
-- Run this whole file in Supabase -> SQL Editor. Safe to re-run. Nothing is renamed or dropped.
--
-- A collection is private by default: only its owner (and an admin) can see it. Mark it public to show it on
-- the owner's page to everyone, and to let other signed-in drivers add *their own* tracks to it. A public
-- collection's tracks can be removed by its owner, by the driver who added that track, or by an admin.

-- ---------------------------------------------------------------- tables
create table if not exists public.collections (
  id          uuid    primary key default gen_random_uuid(),
  name        text    not null check (char_length(name) between 1 and 60),
  description text    not null default '' check (char_length(description) <= 300),
  is_public   boolean not null default false,
  author_id   uuid    not null default auth.uid() references auth.users (id) on delete cascade,
  created_at  bigint  not null default (extract(epoch from now()) * 1000)::bigint
);

-- A database that ran the first version of this file has no is_public column yet.
alter table public.collections add column if not exists is_public boolean not null default false;

create table if not exists public.collection_tracks (
  collection_id uuid   not null references public.collections (id) on delete cascade,
  track_id      uuid   not null references public.tracks (id) on delete cascade,
  added_at      bigint not null default (extract(epoch from now()) * 1000)::bigint,
  primary key (collection_id, track_id)
);

create index if not exists collections_author_idx      on public.collections (author_id, created_at desc);
create index if not exists collection_tracks_track_idx on public.collection_tracks (track_id);

-- Collections for a profile page, with their size; never includes track codes.
-- is_public is appended at the end so CREATE OR REPLACE also works on the earlier version of this view.
create or replace view public.collection_summaries with (security_invoker = true) as
select c.id, c.name, c.description, c.author_id, c.created_at,
  (select count(*)::int from public.collection_tracks ct where ct.collection_id = c.id) as track_count,
  c.is_public
from public.collections c;

-- ---------------------------------------------------------------- Data API grants
grant usage on schema public to anon, authenticated;
grant select on public.collections, public.collection_tracks, public.collection_summaries to anon;
grant select, insert, delete on public.collections, public.collection_tracks to authenticated;
grant update (name, description, is_public) on public.collections to authenticated;
grant all on public.collections, public.collection_tracks to service_role;

-- ---------------------------------------------------------------- Row Level Security
alter table public.collections       enable row level security;
alter table public.collection_tracks enable row level security;

-- Everyone can read a public collection; a private one is visible only to its owner (and admins).
drop policy if exists "collections readable" on public.collections;
drop policy if exists "public collections and own" on public.collections;
create policy "public collections and own" on public.collections for select
  using (is_public or author_id = auth.uid() or public.is_admin());
drop policy if exists "signed-in users create own collections" on public.collections;
create policy "signed-in users create own collections" on public.collections for insert to authenticated
  with check (author_id = auth.uid());
drop policy if exists "owners edit collections" on public.collections;
create policy "owners edit collections" on public.collections for update to authenticated
  using (author_id = auth.uid()) with check (author_id = auth.uid());
drop policy if exists "owners and admins delete collections" on public.collections;
create policy "owners and admins delete collections" on public.collections for delete to authenticated
  using (author_id = auth.uid() or public.is_admin());

-- Membership follows its collection: readable when that collection is public or yours.
drop policy if exists "collection tracks readable" on public.collection_tracks;
create policy "collection tracks readable" on public.collection_tracks for select
  using (exists (select 1 from public.collections c
                  where c.id = collection_id
                    and (c.is_public or c.author_id = auth.uid() or public.is_admin())));
-- Put a track in a collection only if you authored that track and the collection is yours or public.
drop policy if exists "owners group their own tracks" on public.collection_tracks;
drop policy if exists "own tracks into own or public collections" on public.collection_tracks;
create policy "own tracks into own or public collections" on public.collection_tracks for insert to authenticated
  with check (exists (select 1 from public.collections c
                        join public.tracks t on t.id = track_id
                       where c.id = collection_id
                         and t.author_id = auth.uid()
                         and (c.author_id = auth.uid() or c.is_public)));
-- The collection owner removes anything; anyone else only removes their own track from a public collection.
drop policy if exists "owners and admins remove collection tracks" on public.collection_tracks;
drop policy if exists "owners and contributors remove collection tracks" on public.collection_tracks;
create policy "owners and contributors remove collection tracks" on public.collection_tracks for delete to authenticated
  using (exists (select 1 from public.collections c where c.id = collection_id and c.author_id = auth.uid())
         or exists (select 1 from public.collections c
                      join public.tracks t on t.id = track_id
                     where c.id = collection_id and c.is_public and t.author_id = auth.uid())
         or public.is_admin());

-- ---------------------------------------------------------------- live updates
do $$ declare t text; begin
  foreach t in array array['collections', 'collection_tracks'] loop
    begin
      execute format('alter publication supabase_realtime add table public.%I', t);
    exception when duplicate_object then null; when undefined_object then null; end;
  end loop;
end $$;
