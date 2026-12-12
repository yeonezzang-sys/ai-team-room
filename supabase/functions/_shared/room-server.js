// AI가 답할 때 쓰는 공통 작업 (Edge Function과 Claude 연결 프로그램이 같이 씀)
// db 는 관리자 키로 만든 Supabase 클라이언트예요.
import { parseMentions, cleanReply, CHAIN_STOP_MESSAGE } from './room-logic.js';

export const API_PROVIDERS = ['gemini_api', 'claude_api', 'openai_api'];

export async function loadContext(db, messageId) {
  const { data: msg, error: e1 } = await db.from('messages').select('*').eq('id', messageId).single();
  if (e1 || !msg) throw new Error('메시지를 찾지 못했어요: ' + (e1?.message || messageId));
  const [{ data: room, error: e2 }, { data: ais }, { data: members }, { data: recent }, { data: topics }] = await Promise.all([
    db.from('rooms').select('*').eq('id', msg.room_id).single(),
    db.from('room_ais').select('*').eq('room_id', msg.room_id).order('sort_order'),
    db.from('room_members').select('display_name').eq('room_id', msg.room_id),
    db.from('messages').select('*').eq('room_id', msg.room_id).lte('id', msg.id).order('id', { ascending: false }).limit(40),
    db.from('topics').select('*').eq('room_id', msg.room_id).order('id'),
  ]);
  if (e2 || !room) throw new Error('방을 찾지 못했어요');
  return {
    msg,
    room,
    ais: ais || [],
    members: (members || []).map((m) => m.display_name),
    history: (recent || []).reverse(),
    topics: room.template === 'blog' ? topics || [] : [],
  };
}

export async function setStatus(db, roomId, aiName, state) {
  await db.from('ai_status').upsert({ room_id: roomId, ai_name: aiName, state, updated_at: new Date().toISOString() });
}

export async function postSystem(db, roomId, text) {
  await db.from('messages').insert({ room_id: roomId, sender_type: 'system', sender_name: '안내', content: text, user_id: null });
}

export async function postReply(db, { room, ais, trigger, self, text }) {
  const content = cleanReply(text, self);
  const names = ais.map((a) => a.ai_name);
  const mentions = parseMentions(content, names, self);
  const { data, error } = await db
    .from('messages')
    .insert({
      room_id: room.id,
      sender_type: 'ai',
      sender_name: self,
      user_id: null,
      content,
      mentions,
      chain_depth: (trigger.chain_depth || 0) + 1,
    })
    .select()
    .single();
  if (error) throw new Error('답을 저장하지 못했어요: ' + error.message);
  return data;
}

// 답 안에서 다른 AI를 불렀으면 이어서 부르기 (API로 연결된 AI만 직접 부름.
// Claude Code 연결 AI는 연결 프로그램이 알아서 읽어 가요.)
export async function afterReply(db, { room, ais, reply, callApiAi }) {
  if (!reply.mentions || reply.mentions.length === 0) return;
  if (reply.chain_depth >= room.ai_chain_limit) {
    await postSystem(db, room.id, CHAIN_STOP_MESSAGE(room.ai_chain_limit));
    return;
  }
  for (const name of reply.mentions) {
    const ai = ais.find((a) => a.ai_name === name);
    if (ai && API_PROVIDERS.includes(ai.provider)) {
      await callApiAi(reply.id, name);
    }
  }
}

// 사진을 base64 로 (Edge Function, Node 둘 다 동작)
export async function downloadImageBase64(db, path) {
  const { data, error } = await db.storage.from('room-images').download(path);
  if (error || !data) throw new Error('사진을 불러오지 못했어요');
  const buf = new Uint8Array(await data.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  const mime = data.type && data.type.startsWith('image/') ? data.type : 'image/jpeg';
  return { mime, base64: btoa(bin), bytes: buf };
}

// 앱 연결(chat_connector) AI에게 아직 답 안 한 요청들
export async function pendingFor(db, roomId, aiName, limitDepth) {
  const since = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
  const { data } = await db
    .from('messages')
    .select('*')
    .eq('room_id', roomId)
    .contains('mentions', [aiName])
    .gte('created_at', since)
    .order('id', { ascending: true })
    .limit(30);
  return (data || []).filter(
    (m) => m.sender_name !== aiName && !(m.handled_by || []).includes(aiName) && (m.chain_depth || 0) < limitDepth,
  );
}
