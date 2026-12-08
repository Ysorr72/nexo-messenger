-- NEXO Web Push notifications v1
create table if not exists public.nexo_push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  endpoint text not null unique,
  subscription jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint nexo_push_subscription_endpoint_length check (char_length(endpoint) between 1 and 2048)
);

create index if not exists nexo_push_subscriptions_user_idx
  on public.nexo_push_subscriptions(user_id);

alter table public.nexo_push_subscriptions enable row level security;

revoke all on public.nexo_push_subscriptions from anon;
grant select, insert, update, delete on public.nexo_push_subscriptions to authenticated;

drop policy if exists "nexo push subscriptions read own" on public.nexo_push_subscriptions;
create policy "nexo push subscriptions read own"
  on public.nexo_push_subscriptions for select to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists "nexo push subscriptions insert own" on public.nexo_push_subscriptions;
create policy "nexo push subscriptions insert own"
  on public.nexo_push_subscriptions for insert to authenticated
  with check (user_id = (select auth.uid()));

drop policy if exists "nexo push subscriptions update own" on public.nexo_push_subscriptions;
create policy "nexo push subscriptions update own"
  on public.nexo_push_subscriptions for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

drop policy if exists "nexo push subscriptions delete own" on public.nexo_push_subscriptions;
create policy "nexo push subscriptions delete own"
  on public.nexo_push_subscriptions for delete to authenticated
  using (user_id = (select auth.uid()));


-- Prevent the same message from triggering repeated push sends.
create table if not exists public.nexo_push_dispatches (
  message_id uuid primary key references public.nexo_messages(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.nexo_push_dispatches enable row level security;
revoke all on public.nexo_push_dispatches from public, anon, authenticated;

-- Backend-only access for the Edge Function using the service_role key.
grant select, insert, delete on public.nexo_push_dispatches to service_role;
grant select, delete on public.nexo_push_subscriptions to service_role;
