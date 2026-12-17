// AI가 답할 때 쓰는 공통 작업 (Edge Function과 Claude 연결 프로그램이 같이 씀)
// db 는 관리자 키로 만든 Supabase 클라이언트예요.
import { parseMentions, cleanReply, CHAIN_STOP_MESSAGE, lastStopId } from './room-logic.js';

// 이 방에서 사람이 마지막으로 "멈춰/중지/퇴근"이라고 한 메시지 번호 (없으면 0)
// 이 번호보다 앞선 요청은 모두 끝난 걸로 봐요. (명령 메시지 자체에는 짧게 답할 수 있어요)
export async function latestStopId(db, roomId) {
  const { data } = await db
    .from('messages')
    .select('id, sender_type, content')
    .eq('room_id', roomId)
    .eq('sender_type', 'human')
    .order('id', { ascending: false })
    .limit(30);
  return lastStopId(data || []);
}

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
  // 방 규칙은 방장만 읽을 수 있는 room_rules 표에 있어요 (없으면 예전 자리 rooms.instructions)
  const { data: rules } = await db.from('room_rules').select('instructions').eq('room_id', msg.room_id).maybeSingle();
  if (rules) room.instructions = rules.instructions;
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

// makeImage: (설명, 참고사진?) => { mime, base64 }  — 주면 답 안의 [이미지: …] 줄을 실제 이미지로 바꿔요.
// 이미지는 답 글보다 먼저 올려요. 그래야 다음 AI가 답을 읽을 때 이미지도 대화 기록에 들어 있어요.
export async function postReply(db, { room, ais, trigger, self, text, makeImage = null }) {
  let content = cleanReply(text, self);
  if (makeImage) content = await renderImageTags(db, { room, trigger, self, content, makeImage });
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
// triggerId: 이 답이 답한 요청 번호. 그 뒤에 사람이 멈추라고 했으면 이어 부르지 않아요.
export async function afterReply(db, { room, ais, reply, callApiAi, triggerId = 0 }) {
  if (!reply.mentions || reply.mentions.length === 0) return;
  const stopId = await latestStopId(db, room.id);
  if (stopId && stopId >= triggerId) return; // 멈춤·퇴근 뒤이거나, 멈춤 명령에 대한 답이면 이어가지 않아요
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

// 최근 대화 속 사진들 (최근 것 max장, 오래된 것부터 돌려줘요)
export async function recentImages(db, history, max = 4) {
  const out = [];
  for (const m of [...history].reverse()) {
    if (out.length >= max) break;
    if (!m.image_path) continue;
    try {
      const img = await downloadImageBase64(db, m.image_path);
      out.push({ id: m.id, mime: img.mime, base64: img.base64 });
    } catch (_) { /* 못 불러온 사진은 건너뛰어요 */ }
  }
  return out.reverse();
}

// [이미지: 설명] 또는 [이미지 #12: 고칠 내용]
const IMAGE_TAG = /\[이미지(?:\s*#(\d+))?\s*[:：]\s*([^\]\n]{2,1500})\]/g;
const MAX_IMAGES_PER_REPLY = 2;

async function renderImageTags(db, { room, trigger, self, content, makeImage }) {
  const tags = [...content.matchAll(IMAGE_TAG)];
  if (!tags.length) return content;
  let out = content;
  for (const [i, tag] of tags.entries()) {
    const [whole, refId, rawPrompt] = tag;
    const prompt = rawPrompt.trim();
    if (i >= MAX_IMAGES_PER_REPLY) {
      out = out.replace(whole, `(이미지는 한 답에 ${MAX_IMAGES_PER_REPLY}장까지라 이 이미지는 만들지 않았어요: ${prompt.slice(0, 60)})`);
      continue;
    }
    try {
      let ref = null;
      if (refId) {
        const { data: rm } = await db.from('messages').select('image_path').eq('id', Number(refId)).eq('room_id', room.id).maybeSingle();
        if (!rm?.image_path) throw new Error(`사진 #${refId}을(를) 찾지 못했어요`);
        ref = await downloadImageBase64(db, rm.image_path);
      }
      const img = await makeImage(prompt, ref);
      const ext = img.mime.includes('png') ? 'png' : 'jpg';
      const path = `${room.id}/ai-${crypto.randomUUID()}.${ext}`;
      const bytes = Uint8Array.from(atob(img.base64), (c) => c.charCodeAt(0));
      const up = await db.storage.from('room-images').upload(path, bytes, { contentType: img.mime });
      if (up.error) throw new Error('이미지를 저장하지 못했어요: ' + up.error.message);
      const { data: im, error } = await db
        .from('messages')
        .insert({
          room_id: room.id,
          sender_type: 'ai',
          sender_name: self,
          user_id: null,
          content: `🖼 ${refId ? `사진 #${refId}을(를) 고친 이미지: ` : ''}${prompt}`,
          mentions: [],
          image_path: path,
          chain_depth: (trigger.chain_depth || 0) + 1,
        })
        .select('id')
        .single();
      if (error) throw new Error(error.message);
      out = out.replace(whole, `🖼 (위에 올린 사진 #${im.id})`);
    } catch (e) {
      out = out.replace(whole, `(이미지 만들기 실패: ${String(e?.message || e).slice(0, 150)})`);
    }
  }
  return out;
}

// Gemini 이미지 모델로 이미지 만들기 (키가 없으면 null)
const RATIOS = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'];
export function geminiImageMaker(apiKey, model) {
  if (!apiKey) return null;
  const m = model || 'gemini-3.1-flash-image';
  return async (prompt, ref) => {
    const parts = [];
    if (ref) parts.push({ inline_data: { mime_type: ref.mime, data: ref.base64 } });
    parts.push({ text: prompt });
    const generationConfig = { responseModalities: ['IMAGE'] };
    const ratio = RATIOS.find((r) => prompt.includes(r));
    if (ratio) generationConfig.imageConfig = { aspectRatio: ratio };
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Gemini 이미지 오류 ${res.status}: ${String(data?.error?.message || '').slice(0, 120)}`);
    const cand = data?.candidates?.[0];
    const p = (cand?.content?.parts || []).find((x) => x.inlineData || x.inline_data);
    const d = p?.inlineData || p?.inline_data;
    if (!d?.data) throw new Error('이미지가 오지 않았어요 (' + (cand?.finishReason || '이유 모름') + ')');
    return { mime: d.mimeType || d.mime_type || 'image/png', base64: d.data };
  };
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
    .order('id', { ascending: false }) // 가장 최근 30개를 봐요 (오래된 30개만 보면 대화가 많은 방에서 새 요청이 빠져요)
    .limit(30);
  const stopId = await latestStopId(db, roomId);
  return (data || []).reverse().filter(
    (m) =>
      m.id >= stopId &&
      m.sender_name !== aiName &&
      !(m.handled_by || []).includes(aiName) &&
      (m.chain_depth || 0) < limitDepth,
  );
}
