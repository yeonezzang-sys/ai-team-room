-- =====================================================================
-- AI 팀방 - 데이터베이스 설정
-- Supabase 대시보드 > SQL Editor 에 이 파일 전체를 붙여넣고 Run 하세요.
-- 여러 번 실행해도 안전하도록 만들었어요.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. 표(테이블)
-- ---------------------------------------------------------------------

-- 방
create table if not exists public.rooms (
  id              uuid primary key default gen_random_uuid(),
  name            text not null,
  owner           uuid not null default auth.uid() references auth.users(id) on delete cascade,
  template        text not null default 'free',      -- 'blog' | 'free' | 'helper'
  instructions    text not null default '',          -- (예전 자리) 방 규칙은 이제 room_rules 표에 있어요
  ai_chain_limit  int  not null default 6,           -- 사람 말 없이 AI끼리 이어질 수 있는 횟수
  current_topic   text,                              -- 블로그 방: 지금 작업 중인 주제
  invite_code     text unique,                       -- 지인 초대용 (없으면 초대 불가)
  created_at      timestamptz not null default now()
);

-- 방 멤버(사람)
create table if not exists public.room_members (
  room_id       uuid not null references public.rooms(id) on delete cascade,
  user_id       uuid not null references auth.users(id) on delete cascade,
  display_name  text not null default '나',
  joined_at     timestamptz not null default now(),
  primary key (room_id, user_id)
);

-- 방에 들어와 있는 AI
--   provider:
--     chat_connector     : AI 앱(Claude 앱 등)에 '단톡방 출입 주소'를 등록해 두고, 앱에서 "단톡 봐"라고 하면 답함 (구독 사용)
--     claude_code_bridge : J님 컴퓨터의 Claude Code가 답함 (구독 사용, 혼자 쓰는 방 전용)
--     claude_api         : Anthropic API 키로 답함 (쓴 만큼 요금, 지인 방용)
--     gemini_api         : Gemini API 키로 답함
--     openai_api         : OpenAI API 키로 답함 (쓴 만큼 요금)
--     manual_gpt         : (예전 방식) 복사해서 ChatGPT에 묻고 답을 붙여넣음
--     agent_link         : 피클·뮤즈 같은 외부 에이전트가 '설명서 주소'를 읽고 웹 주소로 방을 확인·답함 (agent-api)
create table if not exists public.room_ais (
  room_id      uuid not null references public.rooms(id) on delete cascade,
  ai_name      text not null,
  provider     text not null,
  role_prompt  text not null default '',
  color        text not null default '#7c8a9a',
  sort_order   int  not null default 0,
  primary key (room_id, ai_name)
);

-- 연결 방식 목록 (예전 버전에서 올린 경우에도 새 방식이 들어가도록 다시 만듦)
alter table public.room_ais drop constraint if exists room_ais_provider_check;
alter table public.room_ais add constraint room_ais_provider_check
  check (provider in ('chat_connector','claude_code_bridge','claude_api','gemini_api','openai_api','manual_gpt','agent_link'));

-- AI 앱용 '단톡방 출입 주소' (주소 안의 긴 비밀 문자열 = token)
--   한 주소는 한 AI 이름으로 말해요. 예: 클로드 주소, 지피티 주소
create table if not exists public.connector_tokens (
  token       text primary key check (length(token) >= 32),
  owner       uuid not null default auth.uid() references auth.users(id) on delete cascade,
  ai_name     text not null,
  created_at  timestamptz not null default now(),
  last_used   timestamptz,
  unique (owner, ai_name)
);

-- 메시지
create table if not exists public.messages (
  id           bigint generated always as identity primary key,
  room_id      uuid not null references public.rooms(id) on delete cascade,
  sender_type  text not null check (sender_type in ('human','ai','system')),
  sender_name  text not null,
  user_id      uuid default auth.uid() references auth.users(id) on delete set null,
  content      text not null,
  mentions     text[] not null default '{}',
  image_path   text,
  handled_by   text[] not null default '{}',   -- 이 메시지를 이미 처리한 AI 이름들
  chain_depth  int  not null default 0,         -- 사람 메시지 0, AI 답이 이어질수록 +1
  created_at   timestamptz not null default now()
);
create index if not exists messages_room_created_idx on public.messages (room_id, created_at);
create index if not exists messages_mentions_idx on public.messages using gin (mentions);

-- 블로그 주제 보관함
create table if not exists public.topics (
  id          bigint generated always as identity primary key,
  room_id     uuid not null references public.rooms(id) on delete cascade,
  title       text not null,
  note        text,
  status      text not null default 'todo' check (status in ('todo','doing','done','hold')),
  created_at  timestamptz not null default now()
);

-- AI 상태 표시 (작성 중 / 접속 중)
create table if not exists public.ai_status (
  room_id     uuid not null references public.rooms(id) on delete cascade,
  ai_name     text not null,
  state       text not null default 'idle',   -- idle | writing
  updated_at  timestamptz not null default now(),
  primary key (room_id, ai_name)
);

-- Claude Code 연결 프로그램이 켜져 있는지 (컴퓨터 켜짐 표시)
create table if not exists public.bridge_heartbeat (
  id          int primary key default 1 check (id = 1),
  seen_at     timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- 2. 도우미 함수
-- ---------------------------------------------------------------------

-- 지금 로그인한 사람이 이 방 멤버인지
create or replace function public.is_room_member(rid uuid)
returns boolean
language sql
security definer
set search_path = public
stable
as $$
  select exists (
    select 1 from public.room_members m
    where m.room_id = rid and m.user_id = auth.uid()
  );
$$;

-- 지금 로그인한 사람이 이 방 주인인지
create or replace function public.is_room_owner(rid uuid)
returns boolean
language sql
security definer
set search_path = public
stable
as $$
  select exists (
    select 1 from public.rooms r
    where r.id = rid and r.owner = auth.uid()
  );
$$;

-- 익명(초대 링크로 들어온) 사용자인지
create or replace function public.is_anonymous_user()
returns boolean
language sql
stable
as $$
  -- 예전 익명 계정, 또는 초대 링크로 서버(join-room)가 만든 손님 계정(app_metadata.guest)
  select coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false)
      or coalesce((auth.jwt() -> 'app_metadata' ->> 'guest')::boolean, false);
$;

-- 메시지를 'AI가 처리함'으로 표시. 처음 표시한 경우에만 true (두 번 답하는 것 방지)
create or replace function public.mark_handled(msg_id bigint, ai text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  changed int;
begin
  update public.messages
     set handled_by = array_append(handled_by, ai)
   where id = msg_id
     and not (ai = any(handled_by));
  get diagnostics changed = row_count;
  return changed > 0;
end;
$$;
revoke all on function public.mark_handled(bigint, text) from public, anon, authenticated;

-- 방을 만들면 주인을 자동으로 멤버에 넣기
create or replace function public.add_owner_as_member()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.room_members (room_id, user_id, display_name)
  values (new.id, new.owner, '나')
  on conflict do nothing;
  return new;
end;
$$;

drop trigger if exists rooms_add_owner on public.rooms;
create trigger rooms_add_owner
after insert on public.rooms
for each row execute function public.add_owner_as_member();

-- ---------------------------------------------------------------------
-- 3. 보안 규칙 (RLS): 방 멤버만 그 방 내용을 볼 수 있어요
-- ---------------------------------------------------------------------

alter table public.rooms            enable row level security;
alter table public.room_members     enable row level security;
alter table public.room_ais         enable row level security;
alter table public.messages         enable row level security;
alter table public.topics           enable row level security;
alter table public.ai_status        enable row level security;
alter table public.bridge_heartbeat enable row level security;
-- 방 멤버(손님 포함)가 그 방 외부 AI(피클·뮤즈 등)의 '마지막 확인 시각'만 볼 수 있게 해요.
-- connector_tokens 표는 출입 주소(비밀값)가 들어 있어서 그대로 열지 않고, 이름과 시각만 돌려줘요.
create or replace function public.room_agent_seen(rid uuid)
returns table (ai_name text, last_used timestamptz)
language sql
security definer
set search_path = public
stable
as $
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
$;

revoke all on function public.room_agent_seen(uuid) from public, anon;
grant execute on function public.room_agent_seen(uuid) to authenticated;

alter table public.connector_tokens enable row level security;

-- connector_tokens: 자기 주소만 보고 만들고 지울 수 있어요 (손님은 못 만듦)
drop policy if exists tokens_own on public.connector_tokens;
create policy tokens_own on public.connector_tokens for all to authenticated
  using (owner = auth.uid()) with check (owner = auth.uid() and not public.is_anonymous_user());

-- rooms
drop policy if exists rooms_select on public.rooms;
create policy rooms_select on public.rooms for select to authenticated
  using (owner = auth.uid() or public.is_room_member(id));

drop policy if exists rooms_insert on public.rooms;
create policy rooms_insert on public.rooms for insert to authenticated
  with check (owner = auth.uid() and not public.is_anonymous_user());

drop policy if exists rooms_update on public.rooms;
create policy rooms_update on public.rooms for update to authenticated
  using (owner = auth.uid()) with check (owner = auth.uid());

drop policy if exists rooms_delete on public.rooms;
create policy rooms_delete on public.rooms for delete to authenticated
  using (owner = auth.uid());

-- 블로그 방에서는 멤버가 '지금 주제'만 바꿀 수 있도록, 주인 외 수정은 막고
-- 주제 변경은 아래 함수로 처리
create or replace function public.set_current_topic(rid uuid, topic text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_room_member(rid) then
    raise exception 'not a member';
  end if;
  update public.rooms set current_topic = topic where id = rid;
end;
$$;
grant execute on function public.set_current_topic(uuid, text) to authenticated;

-- room_members
drop policy if exists members_select on public.room_members;
create policy members_select on public.room_members for select to authenticated
  using (public.is_room_member(room_id));

drop policy if exists members_update_self on public.room_members;
create policy members_update_self on public.room_members for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists members_delete on public.room_members;
create policy members_delete on public.room_members for delete to authenticated
  using (public.is_room_owner(room_id) or user_id = auth.uid());

-- room_ais (보기는 멤버, 바꾸기는 방 주인만)
drop policy if exists ais_select on public.room_ais;
create policy ais_select on public.room_ais for select to authenticated
  using (public.is_room_member(room_id));

drop policy if exists ais_write on public.room_ais;
create policy ais_write on public.room_ais for all to authenticated
  using (public.is_room_owner(room_id)) with check (public.is_room_owner(room_id));

-- messages
drop policy if exists messages_select on public.messages;
create policy messages_select on public.messages for select to authenticated
  using (public.is_room_member(room_id));

-- 사람은 자기 이름으로만 글을 쓸 수 있고,
-- 'manual_gpt'(복사해서 붙여넣는 GPT) 답은 사람이 대신 올릴 수 있어요.
drop policy if exists messages_insert on public.messages;
create policy messages_insert on public.messages for insert to authenticated
  with check (
    public.is_room_member(room_id)
    and user_id = auth.uid()
    and handled_by = '{}'
    and chain_depth = 0
    and (
      sender_type = 'human'
      or (
        sender_type = 'ai'
        and exists (
          select 1 from public.room_ais a
          where a.room_id = messages.room_id
            and a.ai_name = messages.sender_name
            and a.provider = 'manual_gpt'
        )
      )
    )
  );

drop policy if exists messages_delete on public.messages;
create policy messages_delete on public.messages for delete to authenticated
  using (public.is_room_owner(room_id));

-- topics
drop policy if exists topics_all on public.topics;
create policy topics_all on public.topics for all to authenticated
  using (public.is_room_member(room_id)) with check (public.is_room_member(room_id));

-- ai_status (보기만)
drop policy if exists status_select on public.ai_status;
create policy status_select on public.ai_status for select to authenticated
  using (public.is_room_member(room_id));

-- bridge_heartbeat (로그인한 사람은 보기만)
drop policy if exists heartbeat_select on public.bridge_heartbeat;
create policy heartbeat_select on public.bridge_heartbeat for select to authenticated
  using (true);

-- 방 규칙: 방장만 읽고 쓸 수 있어요 (rooms.instructions 는 예전 자리, 이제 비워 둬요)
create table if not exists public.room_rules (
  room_id      uuid primary key references public.rooms(id) on delete cascade,
  instructions text not null default '',
  updated_at   timestamptz not null default now()
);
alter table public.room_rules enable row level security;
drop policy if exists rules_owner on public.room_rules;
create policy rules_owner on public.room_rules for all to authenticated
  using (public.is_room_owner(room_id)) with check (public.is_room_owner(room_id));

-- ---------------------------------------------------------------------
-- 4. 실시간 전달 켜기
-- ---------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['messages','topics','ai_status','bridge_heartbeat','rooms'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------
-- 5. 사진 저장소 (비공개). 경로: 방ID/파일이름
-- ---------------------------------------------------------------------
insert into storage.buckets (id, name, public)
values ('room-images', 'room-images', false)
on conflict (id) do nothing;

drop policy if exists room_images_select on storage.objects;
create policy room_images_select on storage.objects for select to authenticated
  using (
    bucket_id = 'room-images'
    and public.is_room_member(((storage.foldername(name))[1])::uuid)
  );

drop policy if exists room_images_insert on storage.objects;
create policy room_images_insert on storage.objects for insert to authenticated
  with check (
    bucket_id = 'room-images'
    and public.is_room_member(((storage.foldername(name))[1])::uuid)
  );

-- 방장은 자기 방의 사진 파일을 지울 수 있어요 (사진 메시지나 방을 지울 때 파일도 같이 지워요)
drop policy if exists room_images_delete on storage.objects;
create policy room_images_delete on storage.objects for delete to authenticated
  using (
    bucket_id = 'room-images'
    and public.is_room_owner(((storage.foldername(name))[1])::uuid)
  );
