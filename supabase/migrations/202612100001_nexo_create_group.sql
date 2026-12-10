create or replace function public.nexo_create_group(p_title text, p_member_ids uuid[])
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor uuid := auth.uid();
  v_conversation uuid;
  v_member_ids uuid[];
  v_profile_count integer;
begin
  if v_actor is null then
    raise exception 'Authentication required';
  end if;
  if nullif(btrim(p_title), '') is null or length(btrim(p_title)) > 60 then
    raise exception 'Название группы должно содержать от 1 до 60 символов';
  end if;

  select coalesce(array_agg(distinct member_id), '{}'::uuid[])
    into v_member_ids
    from unnest(coalesce(p_member_ids, '{}'::uuid[])) as input_ids(member_id)
   where member_id is not null and member_id <> v_actor;

  if cardinality(v_member_ids) < 1 or cardinality(v_member_ids) > 49 then
    raise exception 'Добавьте от 1 до 49 участников';
  end if;

  select count(*) into v_profile_count
    from public.nexo_profiles where id = any(v_member_ids);
  if v_profile_count <> cardinality(v_member_ids) then
    raise exception 'Один или несколько участников не найдены';
  end if;

  insert into public.nexo_conversations(kind, title, created_by, encryption_mode)
  values ('group', btrim(p_title), v_actor, 'e2ee_v1')
  returning id into v_conversation;

  insert into public.nexo_members(conversation_id, user_id, role)
  values (v_conversation, v_actor, 'owner');

  insert into public.nexo_members(conversation_id, user_id, role)
  select v_conversation, member_id, 'member' from unnest(v_member_ids) as input_ids(member_id);

  return v_conversation;
end;
$$;

revoke all on function public.nexo_create_group(text, uuid[]) from public;
grant execute on function public.nexo_create_group(text, uuid[]) to authenticated;

