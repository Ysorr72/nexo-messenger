-- NEXO voice storage, Web Push prerequisites and Realtime publication.
-- Voice blobs are encrypted in the browser before upload. Only conversation members
-- can read an encrypted blob; only its sender can upload or delete it.

insert into storage.buckets (id,name,public,file_size_limit,allowed_mime_types)
values ('nexo-voice','nexo-voice',false,2097152,array['application/octet-stream'])
on conflict (id) do update set
  public=false,
  file_size_limit=excluded.file_size_limit,
  allowed_mime_types=excluded.allowed_mime_types;

drop policy if exists "NEXO voice upload own conversation" on storage.objects;
create policy "NEXO voice upload own conversation"
on storage.objects for insert to authenticated
with check (
  bucket_id='nexo-voice'
  and (storage.foldername(name))[1]=(select auth.uid())::text
  and exists (
    select 1 from public.nexo_members m
    where m.user_id=(select auth.uid())
      and m.conversation_id::text=(storage.foldername(name))[2]
  )
);

drop policy if exists "NEXO voice members read" on storage.objects;
create policy "NEXO voice members read"
on storage.objects for select to authenticated
using (
  bucket_id='nexo-voice'
  and exists (
    select 1 from public.nexo_members m
    where m.user_id=(select auth.uid())
      and m.conversation_id::text=(storage.foldername(name))[2]
  )
);

drop policy if exists "NEXO voice sender delete own" on storage.objects;
create policy "NEXO voice sender delete own"
on storage.objects for delete to authenticated
using (
  bucket_id='nexo-voice'
  and (storage.foldername(name))[1]=(select auth.uid())::text
);

create table if not exists public.nexo_push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  endpoint text not null unique,
  subscription jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint nexo_push_subscription_endpoint_length check (char_length(endpoint) between 1 and 2048)
);
create index if not exists nexo_push_subscriptions_user_idx on public.nexo_push_subscriptions(user_id);
alter table public.nexo_push_subscriptions enable row level security;
revoke all on public.nexo_push_subscriptions from anon;
grant select,insert,update,delete on public.nexo_push_subscriptions to authenticated;

drop policy if exists "nexo push subscriptions read own" on public.nexo_push_subscriptions;
create policy "nexo push subscriptions read own" on public.nexo_push_subscriptions for select to authenticated using (user_id=(select auth.uid()));
drop policy if exists "nexo push subscriptions insert own" on public.nexo_push_subscriptions;
create policy "nexo push subscriptions insert own" on public.nexo_push_subscriptions for insert to authenticated with check (user_id=(select auth.uid()));
drop policy if exists "nexo push subscriptions update own" on public.nexo_push_subscriptions;
create policy "nexo push subscriptions update own" on public.nexo_push_subscriptions for update to authenticated using (user_id=(select auth.uid())) with check (user_id=(select auth.uid()));
drop policy if exists "nexo push subscriptions delete own" on public.nexo_push_subscriptions;
create policy "nexo push subscriptions delete own" on public.nexo_push_subscriptions for delete to authenticated using (user_id=(select auth.uid()));

create table if not exists public.nexo_push_dispatches (
  message_id uuid primary key references public.nexo_messages(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.nexo_push_dispatches enable row level security;
revoke all on public.nexo_push_dispatches from public,anon,authenticated;
grant select,insert,delete on public.nexo_push_dispatches to service_role;
grant select,delete on public.nexo_push_subscriptions to service_role;

do $$
begin
  if exists(select 1 from pg_publication where pubname='supabase_realtime') then
    if not exists(select 1 from pg_publication_tables where pubname='supabase_realtime' and schemaname='public' and tablename='nexo_messages') then
      execute 'alter publication supabase_realtime add table public.nexo_messages';
    end if;
    if not exists(select 1 from pg_publication_tables where pubname='supabase_realtime' and schemaname='public' and tablename='nexo_conversations') then
      execute 'alter publication supabase_realtime add table public.nexo_conversations';
    end if;
    if not exists(select 1 from pg_publication_tables where pubname='supabase_realtime' and schemaname='public' and tablename='nexo_members') then
      execute 'alter publication supabase_realtime add table public.nexo_members';
    end if;
  end if;
end $$;
