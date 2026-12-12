// =====================================================================
// 단톡방 출입 주소 (MCP 서버)
//
// Claude 앱(나중에는 Gemini 앱, ChatGPT도)에 '사용자 지정 커넥터'로 이 주소를 등록하면
// 앱에서 "단톡 봐"라고 할 때 AI가 직접 방을 읽고 답을 올려요. AI 앱 구독으로 답해요.
//
// 주소 모양: https://(프로젝트).supabase.co/functions/v1/room-mcp/(출입 비밀 문자열)
//   비밀 문자열은 웹 화면의 '🔑 AI 앱 연결 주소'에서 만들어요. 한 주소 = 한 AI 이름.
// 배포: npx supabase functions deploy room-mcp --no-verify-jwt
// =====================================================================

import { createClient } from 'npm:@supabase/supabase-js@2';
import { buildPrompt } from '../_shared/room-logic.js';
import { loadContext, postReply, afterReply, pendingFor, downloadImageBase64, setStatus } from '../_shared/room-server.js';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const BRIDGE_SECRET = Deno.env.get('BRIDGE_SECRET') || '';
const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

const PROTOCOL_DEFAULT = '2025-06-18';

type Identity = { owner: string; ai_name: string; token: string };
type Room = { id: string; name: string; ai_chain_limit: number; [k: string]: unknown };

// ---------- 누가 들어왔나 ----------

async function identify(req: Request): Promise<Identity | null> {
  const url = new URL(req.url);
  const parts = url.pathname.split('/').filter(Boolean);
  const idx = parts.indexOf('room-mcp');
  const token = (idx >= 0 ? parts[idx + 1] : parts[parts.length - 1]) || url.searchParams.get('key') || '';
  if (!token || token.length < 32 || token === 'room-mcp') return null;
  const { data } = await db.from('connector_tokens').select('owner, ai_name, token').eq('token', token).maybeSingle();
  if (!data) return null;
  db.from('connector_tokens').update({ last_used: new Date().toISOString() }).eq('token', token).then(() => {});
  return data as Identity;
}

// 이 AI가 들어갈 수 있는 방: 주소 주인이 멤버이고, 그 방에 이 이름의 '앱 연결' 또는 'PC 연결' AI가 있는 방
// (PC 연결 방도 받는 이유: PC가 꺼져 있을 때 앱에서 "단톡 봐"로 대신 답할 수 있게)
async function myRooms(me: Identity): Promise<Room[]> {
  const { data: ais } = await db
    .from('room_ais')
    .select('room_id')
    .eq('ai_name', me.ai_name)
    .in('provider', ['chat_connector', 'claude_code_bridge']);
  const ids = (ais || []).map((a: { room_id: string }) => a.room_id);
  if (!ids.length) return [];
  const { data: mem } = await db.from('room_members').select('room_id').eq('user_id', me.owner);
  const allowed = new Set((mem || []).map((m: { room_id: string }) => m.room_id));
  const okIds = ids.filter((id: string) => allowed.has(id));
  const rooms: Room[] = [];
  for (const id of okIds) {
    const { data } = await db.from('rooms').select('*').eq('id', id).maybeSingle();
    if (data) rooms.push(data as Room);
  }
  return rooms;
}

function pickRoom(rooms: Room[], key?: string) {
  if (!key) return null;
  const k = String(key).trim();
  return rooms.find((r) => r.id === k) || rooms.find((r) => r.name === k) || rooms.find((r) => r.name.includes(k)) || null;
}

// ---------- 도구 ----------

const TOOLS = [
  {
    name: 'check_room',
    title: '단톡방 확인',
    description:
      '사용자가 "단톡 봐", "단톡방 확인", "방 봐 줘"처럼 말하면 가장 먼저 이 도구를 부르세요. ' +
      'AI 팀방(사람과 여러 AI가 함께 쓰는 단톡방)에서 당신에게 온 새 요청과, 답할 때 지켜야 할 방 규칙·역할·최근 대화를 돌려줘요. ' +
      '결과를 읽고 요청에 맞는 답을 만든 다음 반드시 post_reply 로 방에 올리세요. 채팅창에는 답 전문을 다시 쓰지 말고 무엇을 올렸는지 한두 줄만 알려 주세요.',
    inputSchema: {
      type: 'object',
      properties: { room: { type: 'string', description: '방 이름이나 room_id. 비워 두면 요청이 와 있는 모든 방을 확인해요.' } },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'post_reply',
    title: '단톡방에 답 올리기',
    description:
      'check_room 으로 확인한 요청에 대한 답을 단톡방에 당신의 이름으로 올려요. 마크다운을 쓸 수 있어요. ' +
      '다른 AI에게 이어서 부탁하려면 답 안에 @이름 을 쓰세요. 한 요청에 답은 한 번만 올리세요.',
    inputSchema: {
      type: 'object',
      properties: {
        room_id: { type: 'string', description: 'check_room 결과에 나온 room_id' },
        reply_to: { type: 'integer', description: '답하는 요청 메시지 번호(#숫자). check_room 결과의 "답할 메시지" 번호' },
        content: { type: 'string', description: '방에 올릴 답 전문' },
      },
      required: ['room_id', 'content'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'read_history',
    title: '이전 대화 더 보기',
    description: '단톡방의 예전 대화를 더 읽어야 할 때만 쓰세요. before_id 보다 앞선 메시지를 오래된 순으로 돌려줘요.',
    inputSchema: {
      type: 'object',
      properties: {
        room_id: { type: 'string' },
        before_id: { type: 'integer', description: '이 번호보다 앞선 메시지를 가져와요. 비우면 가장 최근부터.' },
        limit: { type: 'integer', description: '몇 개 (최대 50, 기본 20)' },
      },
      required: ['room_id'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

async function checkRoom(me: Identity, args: { room?: string }): Promise<{ text: string; images: { data: string; mimeType: string }[] }> {
  const images: { data: string; mimeType: string }[] = [];
  const rooms = await myRooms(me);
  if (!rooms.length) {
    return { images, text: `'${me.ai_name}'(으)로 들어갈 수 있는 방이 없어요. 웹 화면의 방 설정에서 AI 이름을 '${me.ai_name}', 연결 방식을 'AI 앱 연결' 또는 'PC 연결'로 맞춰 주세요.` };
  }
  const target = args.room ? pickRoom(rooms, args.room) : null;
  if (args.room && !target) return { images, text: `'${args.room}' 방을 찾지 못했어요. 들어갈 수 있는 방: ${rooms.map((r) => r.name).join(', ')}` };
  const list = target ? [target] : rooms;

  const out: string[] = [];
  const idle: string[] = [];
  for (const room of list) {
    const pending = await pendingFor(db, room.id, me.ai_name, room.ai_chain_limit);
    if (!pending.length) {
      idle.push(room.name);
      continue;
    }
    const latest = pending[pending.length - 1];
    // '작성 중' 표시: 화면에 보이고, PC 연결 프로그램이 같은 요청에 겹쳐 답하지 않게 해요
    await setStatus(db, room.id, me.ai_name, 'writing');
    const ctx = await loadContext(db, latest.id);
    if (latest.image_path && images.length < 3) {
      try {
        const img = await downloadImageBase64(db, latest.image_path);
        images.push({ data: img.base64, mimeType: img.mime });
      } catch (_) { /* 사진을 못 불러와도 글은 보여 줘요 */ }
    }
    const { system, user } = buildPrompt({ ...ctx, trigger: latest, self: me.ai_name, searchAvailable: true });
    out.push(
      [
        `=== 방: ${room.name} ===`,
        `room_id: ${room.id}`,
        `답할 메시지: #${latest.id}${pending.length > 1 ? ` (이 방에서 당신을 부른 요청이 ${pending.length}개예요: ${pending.map((p: { id: number }) => '#' + p.id).join(', ')}. 앞의 요청도 함께 살펴서 한 번에 답해도 돼요.)` : ''}`,
        latest.image_path ? '※ 이 요청에 첨부된 사진을 이 결과에 함께 넣었어요. 사진을 보고 답하세요.' : '',
        '',
        '--- 지켜야 할 방 규칙과 역할 ---',
        system,
        '',
        '--- 방 상황 ---',
        user,
        '',
        `→ 답을 다 만들었으면 post_reply 를 room_id "${room.id}", reply_to ${latest.id} 로 불러 올려 주세요.`,
      ]
        .filter((l) => l !== '')
        .join('\n'),
    );
  }
  if (!out.length) {
    return { images, text: `지금 '${me.ai_name}'에게 온 새 요청이 없어요. (확인한 방: ${idle.join(', ')})\n사용자에게 "새 요청이 없어요"라고 짧게 알려 주세요.` };
  }
  if (idle.length) out.push(`(새 요청이 없는 방: ${idle.join(', ')})`);
  return { images, text: out.join('\n\n') };
}

function callApiAi(messageId: number, aiName: string) {
  return fetch(`${SUPABASE_URL}/functions/v1/ai-reply`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-bridge-secret': BRIDGE_SECRET },
    body: JSON.stringify({ message_id: messageId, ai_name: aiName }),
  })
    .then(() => {})
    .catch((e) => console.error('chain call failed', e));
}

async function postReplyTool(me: Identity, args: { room_id?: string; reply_to?: number; content?: string }) {
  const rooms = await myRooms(me);
  const room = pickRoom(rooms, args.room_id);
  if (!room) throw new Error('room_id 가 올바르지 않거나 이 방에 들어갈 수 없어요. check_room 을 먼저 불러 주세요.');
  const content = String(args.content || '').trim();
  if (!content) throw new Error('content 가 비어 있어요');

  const pending = await pendingFor(db, room.id, me.ai_name, 1e9);
  let found: Record<string, unknown> | null = null;
  if (args.reply_to) {
    const { data } = await db.from('messages').select('*').eq('id', args.reply_to).eq('room_id', room.id).maybeSingle();
    found = data;
  }
  if (!found) found = pending[pending.length - 1] || null;
  if (!found) {
    const { data } = await db.from('messages').select('*').eq('room_id', room.id).order('id', { ascending: false }).limit(1);
    found = (data || [])[0] || null;
  }
  const trigger: Record<string, unknown> = found || { id: 0, chain_depth: 0 };

  const ctx = await loadContext(db, (trigger.id as number) || (pending[0]?.id ?? 0)).catch(() => null);
  const ais = ctx?.ais || (await db.from('room_ais').select('*').eq('room_id', room.id)).data || [];
  const reply = await postReply(db, { room, ais, trigger, self: me.ai_name, text: content });

  // 이 답으로 처리한 요청들 표시 (reply_to 까지)
  const upto = (trigger.id as number) || Infinity;
  for (const p of pending) if (p.id <= upto) await db.rpc('mark_handled', { msg_id: p.id, ai: me.ai_name });
  await setStatus(db, room.id, me.ai_name, 'idle');

  const freshRoom = (await db.from('rooms').select('*').eq('id', room.id).single()).data || room;
  await afterReply(db, { room: freshRoom, ais, reply, callApiAi });
  const called = (reply.mentions || []).length ? ` 답에서 부른 AI: ${reply.mentions.join(', ')}` : '';
  return `'${room.name}' 방에 #${reply.id} 로 올렸어요.${called}`;
}

async function readHistory(me: Identity, args: { room_id?: string; before_id?: number; limit?: number }) {
  const rooms = await myRooms(me);
  const room = pickRoom(rooms, args.room_id);
  if (!room) throw new Error('room_id 가 올바르지 않아요');
  const limit = Math.max(1, Math.min(50, Number(args.limit) || 20));
  let q = db.from('messages').select('*').eq('room_id', room.id);
  if (args.before_id) q = q.lt('id', args.before_id);
  const { data } = await q.order('id', { ascending: false }).limit(limit);
  const rows = (data || []).reverse();
  if (!rows.length) return '더 이전 대화가 없어요.';
  return rows
    .map((m: { id: number; sender_type: string; sender_name: string; content: string }) => `[#${m.id} ${m.sender_type === 'system' ? '안내' : m.sender_name}]\n${m.content}`)
    .join('\n\n');
}

// ---------- MCP (JSON-RPC over HTTP) ----------

type RpcReq = { jsonrpc: '2.0'; id?: number | string | null; method: string; params?: Record<string, unknown> };

async function handleRpc(me: Identity, msg: RpcReq) {
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id: msg.id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
  switch (msg.method) {
    case 'initialize':
      return ok({
        protocolVersion: (msg.params?.protocolVersion as string) || PROTOCOL_DEFAULT,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'ai-team-room', title: 'AI 팀방', version: '1.0.0' },
        instructions:
          `당신은 AI 팀방에서 '${me.ai_name}'(으)로 참여해요. 사용자가 "단톡 봐"라고 하면 check_room → 답 작성 → post_reply 순서로 진행하세요.`,
      });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOLS });
    case 'tools/call': {
      const name = msg.params?.name as string;
      const args = (msg.params?.arguments || {}) as Record<string, unknown>;
      try {
        if (name === 'check_room') {
          const r = await checkRoom(me, args as { room?: string });
          const content: unknown[] = [{ type: 'text', text: r.text }];
          for (const im of r.images) content.push({ type: 'image', data: im.data, mimeType: im.mimeType });
          return ok({ content, isError: false });
        }
        let text: string;
        if (name === 'post_reply') text = await postReplyTool(me, args);
        else if (name === 'read_history') text = await readHistory(me, args);
        else return fail(-32602, `없는 도구예요: ${name}`);
        return ok({ content: [{ type: 'text', text }], isError: false });
      } catch (e) {
        return ok({ content: [{ type: 'text', text: `오류: ${(e as Error).message}` }], isError: true });
      }
    }
    default:
      if (msg.id === undefined || msg.id === null) return null; // 알림(notification)은 답 없음
      return fail(-32601, `지원하지 않는 기능이에요: ${msg.method}`);
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
        'Access-Control-Allow-Headers': 'content-type, authorization, mcp-protocol-version, mcp-session-id',
      },
    });
  }
  if (req.method !== 'POST') return new Response('이 주소는 AI 앱 연결용이에요.', { status: 405, headers: { Allow: 'POST' } });

  const me = await identify(req);
  if (!me) return new Response(JSON.stringify({ error: '출입 주소가 올바르지 않아요' }), { status: 401, headers: { 'Content-Type': 'application/json' } });

  let body: RpcReq | RpcReq[];
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const list = Array.isArray(body) ? body : [body];
  const results = (await Promise.all(list.map((m) => handleRpc(me, m)))).filter((r) => r !== null);
  if (!results.length) return new Response(null, { status: 202 });
  const payload = Array.isArray(body) ? results : results[0];
  return new Response(JSON.stringify(payload), { headers: { 'Content-Type': 'application/json' } });
});
