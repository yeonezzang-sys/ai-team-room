// 초대 링크로 방에 들어오기 (지인 도우미방용)
// 지인은 가입 없이 '익명 로그인'으로 들어오고, 초대 코드가 맞으면 방 멤버가 돼요.

import { createClient } from 'npm:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const { data: u } = await db.auth.getUser(token);
  const uid = u?.user?.id;
  if (!uid) return json({ error: '먼저 로그인이 필요해요' }, 401);

  let body: { invite_code?: string; display_name?: string };
  try {
    body = await req.json();
  } catch {
    return json({ error: 'bad json' }, 400);
  }
  const code = String(body.invite_code || '').trim();
  const name = String(body.display_name || '').trim().slice(0, 20) || '손님';
  if (code.length < 8) return json({ error: '초대 코드가 올바르지 않아요' }, 400);

  const { data: room } = await db.from('rooms').select('id, name').eq('invite_code', code).maybeSingle();
  if (!room) return json({ error: '초대 링크가 만료됐거나 잘못됐어요. 방 주인에게 새 링크를 받아 주세요.' }, 404);

  const { error } = await db.from('room_members').upsert({ room_id: room.id, user_id: uid, display_name: name });
  if (error) return json({ error: error.message }, 500);
  return json({ ok: true, room_id: room.id, room_name: room.name });
});
