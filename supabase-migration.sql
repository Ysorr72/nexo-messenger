-- NEXO 1.1 isolated schema. Uses nexo_* tables so the existing schema is not overwritten.
create extension if not exists pgcrypto;
create table if not exists public.nexo_profiles (
 id uuid primary key references auth.users(id) on delete cascade,
 username text unique,
 display_name text,
 avatar_url text,
 created_at timestamptz not null default now()
);
create table if not exists public.nexo_conversations (
 id uuid primary key default gen_random_uuid(),
 kind text not null default 'direct' check (kind in ('direct','group')),
 title text,
 created_by uuid references auth.users(id) on delete set null,
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now()
);
create table if not exists public.nexo_members (
 conversation_id uuid not null references public.nexo_conversations(id) on delete cascade,
 user_id uuid not null references auth.users(id) on delete cascade,
 role text not null default 'member',
 joined_at timestamptz not null default now(),
 last_read_at timestamptz,
 primary key(conversation_id,user_id)
);
create table if not exists public.nexo_messages (
 id uuid primary key default gen_random_uuid(),
 conversation_id uuid not null references public.nexo_conversations(id) on delete cascade,
 sender_id uuid not null references auth.users(id) on delete cascade,
 body text not null check (char_length(body) between 1 and 10000),
 created_at timestamptz not null default now(),
 edited_at timestamptz
);
create index if not exists nexo_members_user_idx on public.nexo_members(user_id);
create index if not exists nexo_messages_conversation_created_idx on public.nexo_messages(conversation_id,created_at);
create index if not exists nexo_profiles_username_idx on public.nexo_profiles(username);

create or replace function public.nexo_profile_on_signup() returns trigger language plpgsql security definer set search_path=public as $$
begin
 insert into public.nexo_profiles(id,display_name) values(new.id,coalesce(new.raw_user_meta_data->>'display_name',split_part(new.email,'@',1))) on conflict(id) do nothing;
 return new;
end; $$;
drop trigger if exists nexo_auth_user_created on auth.users;
create trigger nexo_auth_user_created after insert on auth.users for each row execute procedure public.nexo_profile_on_signup();

create or replace function public.nexo_is_member(cid uuid) returns boolean language sql stable security definer set search_path=public as $$
 select exists(select 1 from public.nexo_members where conversation_id=cid and user_id=auth.uid());
$$;
create or replace function public.nexo_start_direct(other_user uuid) returns uuid language plpgsql security definer set search_path=public as $$
declare cid uuid;
begin
 if auth.uid() is null or other_user is null or other_user=auth.uid() then raise exception 'Invalid participant'; end if;
 if not exists(select 1 from public.nexo_profiles where id=other_user) then raise exception 'User not found'; end if;
 select c.id into cid from public.nexo_conversations c
 join public.nexo_members a on a.conversation_id=c.id and a.user_id=auth.uid()
 join public.nexo_members b on b.conversation_id=c.id and b.user_id=other_user
 where c.kind='direct'
 and (select count(*) from public.nexo_members m where m.conversation_id=c.id)=2 limit 1;
 if cid is null then
  insert into public.nexo_conversations(kind,created_by) values('direct',auth.uid()) returning id into cid;
  insert into public.nexo_members(conversation_id,user_id) values(cid,auth.uid()),(cid,other_user);
 end if;
 return cid;
end; $$;
grant execute on function public.nexo_start_direct(uuid) to authenticated;
grant execute on function public.nexo_is_member(uuid) to authenticated;

alter table public.nexo_profiles enable row level security;
alter table public.nexo_conversations enable row level security;
alter table public.nexo_members enable row level security;
alter table public.nexo_messages enable row level security;
drop policy if exists "nexo profiles readable" on public.nexo_profiles;
create policy "nexo profiles readable" on public.nexo_profiles for select to authenticated using (true);
drop policy if exists "nexo profile update self" on public.nexo_profiles;
create policy "nexo profile update self" on public.nexo_profiles for update to authenticated using(id=auth.uid()) with check(id=auth.uid());
drop policy if exists "nexo profile insert self" on public.nexo_profiles;
create policy "nexo profile insert self" on public.nexo_profiles for insert to authenticated with check(id=auth.uid());
drop policy if exists "nexo conversations member read" on public.nexo_conversations;
create policy "nexo conversations member read" on public.nexo_conversations for select to authenticated using(public.nexo_is_member(id));
drop policy if exists "nexo conversations member update" on public.nexo_conversations;
create policy "nexo conversations member update" on public.nexo_conversations for update to authenticated using(public.nexo_is_member(id)) with check(public.nexo_is_member(id));
drop policy if exists "nexo members self or fellow member read" on public.nexo_members;
create policy "nexo members self or fellow member read" on public.nexo_members for select to authenticated using(user_id=auth.uid() or public.nexo_is_member(conversation_id));
drop policy if exists "nexo members self read marker" on public.nexo_members;
create policy "nexo members self read marker" on public.nexo_members for update to authenticated using(user_id=auth.uid()) with check(user_id=auth.uid());
drop policy if exists "nexo messages member read" on public.nexo_messages;
create policy "nexo messages member read" on public.nexo_messages for select to authenticated using(public.nexo_is_member(conversation_id));
drop policy if exists "nexo messages member send" on public.nexo_messages;
create policy "nexo messages member send" on public.nexo_messages for insert to authenticated with check(sender_id=auth.uid() and public.nexo_is_member(conversation_id));

do $$ begin
 alter publication supabase_realtime add table public.nexo_messages;
exception when duplicate_object then null;
when undefined_object then null;
end $$;
