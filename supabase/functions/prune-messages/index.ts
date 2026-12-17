// 매일 한 번 DB 예약(pg_cron)이 불러서 오래된 글을 정리해요.
// 조건: 방마다 최근 300개에 들지 않고 + 60일이 지난 글 (두 조건 모두). 그 글의 사진 파일도 같이 지워요.
// 이 주소는 PRUNE_SECRET 을 아는 곳(DB 예약)만 부를 수 있어요. ?dry=1 이면 지우지 않고 개수만 알려 줘요.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { pruneOldMessages } from '../_shared/prune.js';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const PRUNE_SECRET = Deno.env.get('PRUNE_SECRET') || '';
const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (!PRUNE_SECRET || req.headers.get('x-prune-secret') !== PRUNE_SECRET) return json({ error: 'not allowed' }, 401);
  const dry = new URL(req.url).searchParams.get('dry') === '1';
  try {
    const result = await pruneOldMessages(db, { dry });
    console.log('prune', JSON.stringify(result));
    return json(result);
  } catch (e) {
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
