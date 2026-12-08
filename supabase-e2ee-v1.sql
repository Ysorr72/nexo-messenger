-- NEXO E2EE v1 foundation + enforcement.
-- Safe to run after supabase-migration.sql on a new project or on the existing NEXO schema.
-- Historical plaintext messages are preserved and are not retroactively encrypted.

create extension if not exists pgcrypto;

alter table public.nexo_conversations
  add column if not exists encryption_mode text not null default 'legacy';

create table if not exists public.nexo_devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  device_name text not null check (char_length(device_name) between 1 and 80),
  identity_key_public text not null,
  signed_prekey_public text not null,
  signed_prekey_signature text not null,
  registration_id integer not null check (registration_id > 0),
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  revoked_at timestamptz
);

create index if not exists nexo_devices_user_active_idx
  on public.nexo_devices(user_id) where revoked_at is null;

alter table public.nexo_messages
  add column if not exists encrypted_payload text,
  add column if not exists encryption_version smallint,
  add column if not exists sender_device_id uuid;

alter table public.nexo_messages alter column body drop not null;

-- Add the encrypted-message shape constraint only if it is not already present.
do $$ begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'nexo_messages_encrypted_content_check'
      and conrelid = 'public.nexo_messages'::regclass
  ) then
    alter table public.nexo_messages
      add constraint nexo_messages_encrypted_content_check
      check (
        (body is not null and encrypted_payload is null and encryption_version is null)
        or
        (body is null and encrypted_payload is not null and encryption_version = 1 and sender_device_id is not null)
      );
  end if;
end $$;

do $$ begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'nexo_messages_encrypted_payload_size_check'
      and conrelid = 'public.nexo_messages'::regclass
  ) then
    alter table public.nexo_messages
      add constraint nexo_messages_encrypted_payload_size_check
      check (encrypted_payload is null or char_length(encrypted_payload) <= 200000);
  end if;
end $$;

do $$ begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'nexo_messages_sender_device_id_fkey'
      and conrelid = 'public.nexo_messages'::regclass
  ) then
    alter table public.nexo_messages
      add constraint nexo_messages_sender_device_id_fkey
      foreign key (sender_device_id) references public.nexo_devices(id);
  end if;
end $$;

alter table public.nexo_devices enable row level security;
grant select, insert, delete on public.nexo_devices to authenticated;
drop policy if exists "NEXO users read device public keys" on public.nexo_devices;
create policy "NEXO users read device public keys"
  on public.nexo_devices for select to authenticated using (revoked_at is null);
drop policy if exists "NEXO users register own devices" on public.nexo_devices;
create policy "NEXO users register own devices"
  on public.nexo_devices for insert to authenticated with check (user_id = auth.uid());
drop policy if exists "NEXO users revoke own devices" on public.nexo_devices;
create policy "NEXO users revoke own devices"
  on public.nexo_devices for delete to authenticated using (user_id = auth.uid());

-- New conversations default to E2EE; existing conversations are switched as well.
-- Old rows stay readable as legacy plaintext, while the trigger below blocks new plaintext inserts.
alter table public.nexo_conversations
  alter column encryption_mode set default 'e2ee';
update public.nexo_conversations
set encryption_mode = 'e2ee'
where encryption_mode is distinct from 'e2ee';

create or replace function public.nexo_enforce_e2ee_message()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (
    select 1 from public.nexo_conversations
    where id = new.conversation_id and encryption_mode = 'e2ee'
  ) then
    if new.body is not null
      or new.encrypted_payload is null
      or new.encryption_version is distinct from 1
      or new.sender_device_id is null then
      raise exception 'This conversation requires an encrypted NEXO message';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists nexo_require_encrypted_message on public.nexo_messages;
create trigger nexo_require_encrypted_message
before insert on public.nexo_messages
for each row execute function public.nexo_enforce_e2ee_message();
