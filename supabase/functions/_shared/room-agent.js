// 출입 주소(connector_tokens)로 들어오는 AI가 같이 쓰는 작업
//   - room-mcp  : Claude 앱 등 커넥터(MCP)로 들어오는 AI (chat_connector)
//   - agent-api : 피클·뮤즈 같은 외부 에이전트가 웹 주소로 들어오는 AI (agent_link)
// db 는 관리자 키로 만든 Supabase 클라이언트예요.
import { buildPrompt, isOffDuty } from './room-logic.js';
import { loadContext, postReply, afterReply, pendingFor, setStatus, latestStopId } from './room-server.js';

// 주소 끝의 비밀 문자열로 누가 들어왔는지 확인하고, 마지막 사용 시각을 적어요
export async function identifyToken(db, token) {
  if (!token || token.length < 32) return null;
  const { data } = await db.from('connector_tokens').select('owner, ai_name, token').eq('token', token).maybeSingle();
  if (!data) return null;
  await db.from('connector_tokens').update({ last_used: new Date().toISOString() }).eq('token', token);
  return data;
}

// 이 AI가 들어갈 수 있는 방: 주소 주인이 멤버이고, 그 방에 이 이름의 AI가 주어진 연결 방식으로 들어가 있는 방
export async function roomsFor(db, me, providers) {
  const { data: ais } = await db.from('room_ais').select('room_id').eq('ai_name', me.ai_name).in('provider', providers);
  const ids = (ais || []).map((a) => a.room_id);
  if (!ids.length) return [];
  const { data: mem } = await db.from('room_members').select('room_id').eq('user_id', me.owner).in('room_id', ids);
  const okIds = (mem || []).map((m) => m.room_id);
  if (!okIds.length) return [];
  const { data: rooms } = await db.from('rooms').select('*').in('id', okIds);
  return rooms || [];
}

export function pickRoom(rooms, key) {
  if (!key) return null;
  const k = String(key).trim();
  return rooms.find((r) => r.id === k) || rooms.find((r) => r.name === k) || rooms.find((r) => r.name.includes(k)) || null;
}

export async function latestMessageId(db, roomIds) {
  if (!roomIds.length) return 0;
  const { data } = await db.from('messages').select('id').in('room_id', roomIds).order('id', { ascending: false }).limit(1);
  return (data || [])[0]?.id || 0;
}

// 이 AI에게 온, 아직 답 안 한 요청 모으기 (방마다 가장 최근 요청 기준으로 규칙·역할·최근 대화를 만들어요)
export async function collectRequests(db, me, rooms, { searchAvailable = true, canMakeImage = false } = {}) {
  const items = [];
  const idle = [];
  for (const room of rooms) {
    const pending = await pendingFor(db, room.id, me.ai_name, room.ai_chain_limit);
    if (!pending.length) {
      idle.push(room.name);
      continue;
    }
    const latest = pending[pending.length - 1];
    await setStatus(db, room.id, me.ai_name, 'writing'); // 화면에 '작성 중…'
    const ctx = await loadContext(db, latest.id);
    const { system, user } = buildPrompt({ ...ctx, trigger: latest, self: me.ai_name, searchAvailable, canMakeImage });
    items.push({ room, latest, pending, ctx, system, user });
  }
  return { items, idle };
}

// 이 AI 이름으로 답 올리기
// 돌려주는 값: { status: 'posted', room, reply } | { status: 'stopped', ... } | { status: 'duplicate', triggerId }
export async function replyAs(db, me, room, { reply_to, content, makeImage = null, callApiAi }) {
  const text = String(content || '').trim();
  if (!text) throw new Error('content(답 내용)가 비어 있어요');

  const pending = await pendingFor(db, room.id, me.ai_name, 1e9);
  let found = null;
  if (reply_to) {
    const { data } = await db.from('messages').select('*').eq('id', Number(reply_to)).eq('room_id', room.id).maybeSingle();
    found = data;
  }
  if (!found) found = pending[pending.length - 1] || null;
  if (!found) {
    const { data } = await db.from('messages').select('*').eq('room_id', room.id).order('id', { ascending: false }).limit(1);
    found = (data || [])[0] || null;
  }
  const trigger = found || { id: 0, chain_depth: 0 };

  // 같은 요청에 두 번 답하지 않기
  if (reply_to && trigger.id && (trigger.handled_by || []).includes(me.ai_name)) {
    await setStatus(db, room.id, me.ai_name, 'idle');
    return { status: 'duplicate', triggerId: trigger.id };
  }

  // 이 요청 뒤에 사람이 "멈춰/퇴근"이라고 했으면 올리지 않아요
  const stopId = await latestStopId(db, room.id);
  if (stopId > (trigger.id || 0)) {
    await setStatus(db, room.id, me.ai_name, 'idle');
    const { data: stopMsg } = await db.from('messages').select('content, mentions').eq('id', stopId).single();
    return {
      status: 'stopped',
      stopId,
      stopText: String(stopMsg?.content || '').slice(0, 40),
      off: isOffDuty(stopMsg?.content),
      calledMe: (stopMsg?.mentions || []).includes(me.ai_name),
    };
  }

  const ctx = await loadContext(db, trigger.id || pending[0]?.id || 0).catch(() => null);
  const ais = ctx?.ais || (await db.from('room_ais').select('*').eq('room_id', room.id)).data || [];
  const reply = await postReply(db, { room, ais, trigger, self: me.ai_name, text, makeImage });

  // 이 답으로 처리한 요청들 표시 (reply_to 까지)
  const upto = trigger.id || Infinity;
  for (const p of pending) if (p.id <= upto) await db.rpc('mark_handled', { msg_id: p.id, ai: me.ai_name });
  await setStatus(db, room.id, me.ai_name, 'idle');

  const freshRoom = (await db.from('rooms').select('*').eq('id', room.id).single()).data || room;
  await afterReply(db, { room: freshRoom, ais, reply, callApiAi, triggerId: trigger.id || 0 });
  return { status: 'posted', room, reply };
}

// 요청에 대한 답이 아닌 '새 글' (예: 아침 9시 신문 정리처럼 예약해 둔 글)
//  - 아무도 부르지 않아요 (@이름 을 써도 다른 AI가 이어서 답하지 않음 → 비용·도배 방지)
//  - 어젯밤 "퇴근" 뒤에도 올릴 수 있어요
//  - 혼자 연달아 올리지 않게: 이 방의 마지막 글이 5분 안에 내가 쓴 글이면 막아요
export const NEW_POST_GAP_MS = 5 * 60000;
export async function postNewAs(db, me, room, { content, makeImage = null }) {
  const text = String(content || '').trim();
  if (!text) throw new Error('content(글 내용)가 비어 있어요');
  const { data: last } = await db.from('messages').select('id, sender_name, created_at').eq('room_id', room.id).order('id', { ascending: false }).limit(1);
  const l = (last || [])[0];
  if (l && l.sender_name === me.ai_name && Date.now() - new Date(l.created_at).getTime() < NEW_POST_GAP_MS) {
    return { status: 'too_soon', lastId: l.id };
  }
  const ais = (await db.from('room_ais').select('*').eq('room_id', room.id)).data || [];
  const reply = await postReply(db, { room, ais, trigger: { id: 0, chain_depth: 0 }, self: me.ai_name, text, makeImage });
  if ((reply.mentions || []).length) {
    await db.from('messages').update({ mentions: [] }).eq('id', reply.id);
    reply.mentions = [];
  }
  await setStatus(db, room.id, me.ai_name, 'idle');
  return { status: 'posted', room, reply };
}
