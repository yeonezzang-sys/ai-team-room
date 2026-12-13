// 초대 링크로 방에 들어오기 (지인 도우미방용)
// 이미 로그인한 기기면 그 계정으로, 아니면 초대 코드가 맞을 때만 서버가 '손님 계정'을 만들어 줘요.
// (Supabase 의 '가입 허용'과 '익명 로그인'은 꺼 둔 채로 쓸 수 있어요)
// 손님 계정에는 app_metadata.guest = true 표시가 붙고, DB 규칙이 이 표시를 보고 방 만들기 등을 막아요.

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
  const { data: u } = token ? await db.auth.getUser(token) : { data: null };
  let uid = u?.user?.id || '';

  let body: { invite_code?: string; display_name?: string };
  try {
    body = await req.json();
  } catch {
    return json({ error: 'bad json' }, 400);
  }
  const code = String(body.invite_code || '').trim();
  const name = String(body.display_name || '').trim().slice(0, 20) || '손님';
  if (code.length < 8) return json({ error: '초대 코드가 올바르지 않아요' }, 400);

  const { data: room } = await db.from('rooms').select('id, name, owner').eq('invite_code', code).maybeSingle();
  if (!room) return json({ error: '이미 사용됐거나 만료된 초대 링크예요. 방 주인에게 새 링크를 받아 주세요.' }, 404);

  // 이미 이 방 멤버(방 주인 포함)면 코드를 쓰지 않고 그냥 들어가요
  if (uid) {
    const { data: mem } = await db.from('room_members').select('user_id').eq('room_id', room.id).eq('user_id', uid).maybeSingle();
    if (mem || room.owner === uid) return json({ ok: true, room_id: room.id, room_name: room.name, token_hash: '' });
  }

  // 초대 코드는 한 사람만 한 번 쓸 수 있어요: 쓰는 순간 지워요 (동시에 두 번 눌러도 한 번만 성공)
  const { data: used } = await db.from('rooms').update({ invite_code: null }).eq('id', room.id).eq('invite_code', code).select('id');
  if (!used?.length) return json({ error: '이미 사용된 초대 링크예요. 방 주인에게 새 링크를 받아 주세요.' }, 409);

  // 로그인 안 된 기기: 손님 계정을 만들고, 한 번만 쓰는 로그인 표를 돌려줘요
  let token_hash = '';
  if (!uid) {
    const email = `guest-${crypto.randomUUID()}@guest.ai-team-room.app`;
    const { data: made, error: e1 } = await db.auth.admin.createUser({
      email,
      email_confirm: true,
      app_metadata: { guest: true },
      user_metadata: { display_name: name },
    });
    if (e1 || !made?.user) {
      await db.from('rooms').update({ invite_code: code }).eq('id', room.id).is('invite_code', null);
      return json({ error: '손님 계정을 만들지 못했어요: ' + (e1?.message || '') }, 500);
    }
    uid = made.user.id;
    const { data: link, error: e2 } = await db.auth.admin.generateLink({ type: 'magiclink', email });
    token_hash = link?.properties?.hashed_token || '';
    if (e2 || !token_hash) {
      await db.auth.admin.deleteUser(uid);
      await db.from('rooms').update({ invite_code: code }).eq('id', room.id).is('invite_code', null);
      return json({ error: '입장 표를 만들지 못했어요: ' + (e2?.message || '') }, 500);
    }
  }

  const { error } = await db.from('room_members').upsert({ room_id: room.id, user_id: uid, display_name: name });
  if (error) return json({ error: error.message }, 500);
  return json({ ok: true, room_id: room.id, room_name: room.name, token_hash });
});
