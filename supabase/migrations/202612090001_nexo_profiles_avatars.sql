-- NEXO 1.3: additive migration. Existing conversations/messages are not modified.
-- The live NEXO schema already contains nexo_profiles, nexo_conversations,
-- nexo_members, nexo_messages and E2EE device tables.
create unique index if not exists nexo_profiles_username_lower_uidx
  on public.nexo_profiles (lower(username))
  where username is not null;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'nexo-avatars',
  'nexo-avatars',
  true,
  5242880,
  array['image/jpeg','image/png','image/webp']
)
on conflict (id) do update
set public = true,
    file_size_limit = 5242880,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "NEXO avatars public read" on storage.objects;
create policy "NEXO avatars public read"
on storage.objects for select
to public
using (bucket_id = 'nexo-avatars');

drop policy if exists "NEXO users upload own avatar" on storage.objects;
create policy "NEXO users upload own avatar"
on storage.objects for insert
to authenticated
with check (
  bucket_id = 'nexo-avatars'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

drop policy if exists "NEXO users update own avatar" on storage.objects;
create policy "NEXO users update own avatar"
on storage.objects for update
to authenticated
using (
  bucket_id = 'nexo-avatars'
  and (storage.foldername(name))[1] = (select auth.uid())::text
)
with check (
  bucket_id = 'nexo-avatars'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

drop policy if exists "NEXO users delete own avatar" on storage.objects;
create policy "NEXO users delete own avatar"
on storage.objects for delete
to authenticated
using (
  bucket_id = 'nexo-avatars'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);
