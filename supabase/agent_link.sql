-- =====================================================================
-- 외부 에이전트(피클·뮤즈 등) 연결 방식 'agent_link' 추가
-- Supabase > SQL Editor 에 붙여넣고 Run. 여러 번 실행해도 안전해요.
-- (schema.sql 에도 같은 내용이 들어 있어요)
-- =====================================================================

alter table public.room_ais drop constraint if exists room_ais_provider_check;
alter table public.room_ais add constraint room_ais_provider_check
  check (provider in ('chat_connector','claude_code_bridge','claude_api','gemini_api','openai_api','manual_gpt','agent_link'));
