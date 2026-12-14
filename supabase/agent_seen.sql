-- 방 멤버(손님 포함)가 그 방 외부 AI(피클·뮤즈 등)의 '마지막 확인 시각'만 볼 수 있게 해요.
-- connector_tokens 표는 출입 주소(비밀값)가 들어 있어서 그대로 열지 않고, 이름과 시각만 돌려줘요.
create or replace function public.room_agent_seen(rid uuid)
returns table (ai_name text, last_used timestamptz)
language sql
security definer
set search_path = public
stable
as $$
  select a.ai_name, max(t.last_used) as last_used
  from public.room_ais a
  join public.connector_tokens t
    on t.ai_name = a.ai_name
   and (t.owner = (select r.owner from public.rooms r where r.id = rid)
        or exists (select 1 from public.room_members m where m.room_id = rid and m.user_id = t.owner))
  where a.room_id = rid
    and a.provider in ('agent_link', 'chat_connector')
    and (public.is_room_member(rid) or public.is_room_owner(rid))
  group by a.ai_name;
$$;

revoke all on function public.room_agent_seen(uuid) from public, anon;
grant execute on function public.room_agent_seen(uuid) to authenticated;
