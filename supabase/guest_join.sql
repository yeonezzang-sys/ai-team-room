-- =====================================================================
-- 초대 링크 손님을 서버(join-room)가 직접 만드는 방식으로 바꾸면서 필요한 규칙
-- 서버가 만든 손님 계정에는 app_metadata.guest = true 표시가 붙어요.
-- 이 표시가 있어도 '손님'으로 보고, 방 만들기·AI 연결 주소 만들기를 막아요.
-- Supabase > SQL Editor 에 붙여넣고 Run. 여러 번 실행해도 안전해요. (schema.sql 에도 반영돼 있어요)
-- =====================================================================

create or replace function public.is_anonymous_user()
returns boolean
language sql
stable
as $$
  select coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false)
      or coalesce((auth.jwt() -> 'app_metadata' ->> 'guest')::boolean, false);
$$;
