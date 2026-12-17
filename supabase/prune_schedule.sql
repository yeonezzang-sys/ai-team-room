-- 매일 새벽 4시(한국 시간)에 오래된 글 정리 함수(prune-messages)를 불러요.
-- 지우는 조건: 방마다 '최근 300개에 들지 않고' + '60일이 지난' 글 (두 조건 모두). 그 글의 사진도 같이 지워요.
-- 함수 주소를 부를 때 쓰는 비밀값(PRUNE_SECRET)은 이 파일에 적지 않아요.
-- 먼저 Supabase Vault 에 'prune_secret' 이름으로 넣고, Edge Function 비밀값 PRUNE_SECRET 에도 같은 값을 넣어요.
create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.unschedule('prune-old-messages') where exists (select 1 from cron.job where jobname = 'prune-old-messages');
select cron.schedule(
  'prune-old-messages',
  '0 19 * * *', -- UTC 19:00 = 한국 새벽 4:00
  $$
  select net.http_post(
    url := 'https://axqtbwvqocrszysxboxe.supabase.co/functions/v1/prune-messages',
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'x-prune-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'prune_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $$
);
