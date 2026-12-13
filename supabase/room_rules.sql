-- =====================================================================
-- 방 규칙을 '방장만 읽을 수 있는 칸'으로 옮기기
-- 예전에는 방 규칙이 rooms 표에 있어서, 초대받은 멤버도 (화면엔 안 보여도) 데이터로는 읽을 수 있었어요.
-- 이제 규칙은 room_rules 표에 따로 두고 방장만 읽고 쓸 수 있어요. AI는 서버에서 관리자 권한으로 읽어요.
-- Supabase > SQL Editor 에 붙여넣고 Run. 여러 번 실행해도 안전해요. (schema.sql 에도 반영돼 있어요)
-- =====================================================================

create table if not exists public.room_rules (
  room_id      uuid primary key references public.rooms(id) on delete cascade,
  instructions text not null default '',
  updated_at   timestamptz not null default now()
);

alter table public.room_rules enable row level security;

drop policy if exists rules_owner on public.room_rules;
create policy rules_owner on public.room_rules for all to authenticated
  using (public.is_room_owner(room_id)) with check (public.is_room_owner(room_id));

-- 지금 있는 방 규칙을 그대로 옮기고, 멤버가 읽을 수 있던 자리는 비워요 (내용은 바뀌지 않아요)
insert into public.room_rules (room_id, instructions)
  select id, instructions from public.rooms where instructions <> ''
  on conflict (room_id) do nothing;
update public.rooms set instructions = '' where instructions <> '';
