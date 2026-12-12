// =====================================================================
// 단톡방 출입 주소 (MCP 서버)
//
// Claude 앱(나중에는 Gemini 앱, ChatGPT도)에 '사용자 지정 커넥터'로 이 주소를 등록하면
// 앱에서 "출근해"라고 하면 AI가 직접 방을 읽고 답을 올려요. AI 앱 구독으로 답해요.
// 출근한 뒤에는 5초마다 방을 확인하며 대기하다가, 방에서 사람이 "퇴근"이라고 하면 끝내요.
//
// 주소 모양: https://(프로젝트).supabase.co/functions/v1/room-mcp/(출입 비밀 문자열)
//   비밀 문자열은 웹 화면의 '🔑 AI 앱 연결 주소'에서 만들어요. 한 주소 = 한 AI 이름.
// 배포: npx supabase functions deploy room-mcp --no-verify-jwt
// =====================================================================

import { createClient } from 'npm:@supabase/supabase-js@2';
import { buildPrompt, isOffDuty } from '../_shared/room-logic.js';
import { loadContext, postReply, afterReply, pendingFor, recentImages, geminiImageMaker, setStatus, latestStopId } from '../_shared/room-server.js';

const makeImage = geminiImageMaker(Deno.env.get('GEMINI_API_KEY'), Deno.env.get('GEMINI_IMAGE_MODEL'));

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
      '사용자가 "출근해"(또는 "단톡 봐", "단톡방 확인", "방 봐 줘")라고 말하면 가장 먼저 이 도구를 부르세요. ' +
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
      '다른 AI에게 이어서 부탁하려면 답 안에 @이름 을 쓰세요. 한 요청에 답은 한 번만 올리세요. ' +
      '이미지를 만들어 올리려면 답 안에 한 줄로 [이미지: 자세한 그림 설명] 또는 [이미지 #사진번호: 고칠 내용] 을 쓰세요(최대 2장). 그 줄이 실제 이미지로 바뀌어 방에 올라가요.',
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
    name: 'get_image_upload',
    title: '사진 올릴 자리 받기',
    description:
      '당신이 직접 만든 그림 파일(PNG/JPG/WEBP, 예: 코드 실행으로 만든 썸네일)을 단톡방에 올리고 싶을 때 쓰세요. ' +
      '올릴 주소(upload_url)와 upload_id 를 돌려줘요. 코드 실행 환경에서 curl 이나 Python 으로 그 주소에 파일을 PUT 으로 보낸 다음, post_image 를 불러 방에 보이게 하세요. ' +
      '그림 한 장마다 한 번씩 받으세요. 주소는 2시간 동안만 쓸 수 있어요.',
    inputSchema: {
      type: 'object',
      properties: {
        room_id: { type: 'string', description: 'check_room 결과의 room_id' },
        file_type: { type: 'string', enum: ['png', 'jpg', 'webp'], description: '파일 종류 (기본 png)' },
      },
      required: ['room_id'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'post_image',
    title: '올린 사진을 방에 보이기',
    description:
      'get_image_upload 로 받은 주소에 파일을 다 보낸 뒤 부르세요. 그 사진이 당신 이름으로 단톡방에 올라가고 사진 번호(#숫자)를 돌려줘요. ' +
      '사진을 다 올린 다음에는 post_reply 로 설명 답을 올리고, 답 안에서는 사진을 "사진 #번호"로 가리키세요.',
    inputSchema: {
      type: 'object',
      properties: {
        room_id: { type: 'string' },
        upload_id: { type: 'string', description: 'get_image_upload 가 돌려준 upload_id' },
        caption: { type: 'string', description: '사진 아래 붙일 짧은 설명 (예: 클로드 시안 A - 하늘색 배경)' },
      },
      required: ['room_id', 'upload_id'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'wait_for_reply',
    title: '다른 AI 답 기다리기',
    description:
      '출근한 동안(사용자가 방에서 "퇴근"이라고 하기 전까지) 이 도구로 방을 지키며 대기하세요. 5초마다 방을 확인해요. ' +
      '누군가(사람이나 다른 AI) 당신을 부르면 바로 알려 줘요. 그러면 check_room → 답 작성 → post_reply 로 작업한 뒤 다시 이 도구를 부르세요. ' +
      '"계속 대기"라고 나오면 같은 after_id 로 이 도구를 다시 부르세요. "퇴근"이나 "대기 끝"이라고 나오면 그때만 작업을 마치고 사용자에게 짧게 알려 주세요.',
    inputSchema: {
      type: 'object',
      properties: {
        room_id: { type: 'string', description: '지킬 방의 room_id. 비우면 들어갈 수 있는 모든 방을 지켜요.' },
        after_id: { type: 'integer', description: 'check_room 결과의 "대기 기준 번호". 이 번호 뒤에 나온 "퇴근"만 퇴근으로 봐요.' },
        seconds: { type: 'integer', description: '이번에 최대 몇 초 기다릴지 (30~120, 기본 90). 끝나면 다시 부르면 돼요.' },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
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
    // 최근 사진 3장까지 함께 보내요 (비교·고르기용)
    const shown: number[] = [];
    if (images.length < 3) {
      for (const im of await recentImages(db, ctx.history, 3 - images.length)) {
        images.push({ data: im.base64, mimeType: im.mime });
        shown.push(im.id);
      }
    }
    const { system, user } = buildPrompt({ ...ctx, trigger: latest, self: me.ai_name, searchAvailable: true, canMakeImage: !!makeImage });
    out.push(
      [
        `=== 방: ${room.name} ===`,
        `room_id: ${room.id}`,
        `답할 메시지: #${latest.id}${pending.length > 1 ? ` (이 방에서 당신을 부른 요청이 ${pending.length}개예요: ${pending.map((p: { id: number }) => '#' + p.id).join(', ')}. 앞의 요청도 함께 살펴서 한 번에 답해도 돼요.)` : ''}`,
        shown.length ? `※ 방의 최근 사진 ${shown.map((n) => '#' + n).join(', ')} 을(를) 이 순서대로 이 결과에 함께 넣었어요. 사진을 보고 답하세요.` : '',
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
  const lastId = await latestMessageId(list.map((r) => r.id));
  const dutyNote =
    `대기 기준 번호: ${lastId}\n` +
    `→ 출근 중이에요. 할 일을 마친 뒤에도 끝내지 말고 wait_for_reply 를 after_id ${lastId}` +
    `${target ? `, room_id "${target.id}"` : ''} 로 불러 방을 지키세요. 사용자가 방에서 "퇴근"이라고 하면 그때 마쳐요.`;
  if (!out.length) {
    return { images, text: `지금 '${me.ai_name}'에게 온 새 요청이 없어요. (확인한 방: ${idle.join(', ')})\n${dutyNote}` };
  }
  if (idle.length) out.push(`(새 요청이 없는 방: ${idle.join(', ')})`);
  out.push(dutyNote);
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

  // 이 요청 뒤에 사람이 "멈춰/퇴근"이라고 했으면 올리지 않아요
  const stopId = await latestStopId(db, room.id);
  if (stopId > ((trigger.id as number) || 0)) {
    await setStatus(db, room.id, me.ai_name, 'idle');
    const { data: stopMsg } = await db.from('messages').select('content, mentions').eq('id', stopId).single();
    const off = isOffDuty(stopMsg?.content);
    const calledMe = (stopMsg?.mentions || []).includes(me.ai_name);
    return (
      `이 답은 올리지 않았어요. 사람이 #${stopId}에서 "${String(stopMsg?.content || '').slice(0, 40)}"라고 했어요. 하던 작업은 여기서 멈추세요. ` +
      (calledMe
        ? `대신 post_reply 를 reply_to ${stopId} 로 불러 ${off ? '짧은 퇴근 인사 한두 문장' : '"멈출게요" 정도의 한 문장'}만 올리세요. `
        : '') +
      (off ? '그다음 대화를 마치고 사용자에게 퇴근한다고 짧게 알려 주세요.' : '그다음 wait_for_reply 로 대기하세요.')
    );
  }

  const ctx = await loadContext(db, (trigger.id as number) || (pending[0]?.id ?? 0)).catch(() => null);
  const ais = ctx?.ais || (await db.from('room_ais').select('*').eq('room_id', room.id)).data || [];
  const reply = await postReply(db, { room, ais, trigger, self: me.ai_name, text: content, makeImage });

  // 이 답으로 처리한 요청들 표시 (reply_to 까지)
  const upto = (trigger.id as number) || Infinity;
  for (const p of pending) if (p.id <= upto) await db.rpc('mark_handled', { msg_id: p.id, ai: me.ai_name });
  await setStatus(db, room.id, me.ai_name, 'idle');

  const freshRoom = (await db.from('rooms').select('*').eq('id', room.id).single()).data || room;
  await afterReply(db, { room: freshRoom, ais, reply, callApiAi, triggerId: (trigger.id as number) || 0 });
  const called = (reply.mentions || []).length ? ` 답에서 부른 AI: ${reply.mentions.join(', ')}.` : '';
  return `'${room.name}' 방에 #${reply.id} 로 올렸어요.${called} 끝내지 말고 wait_for_reply 로 계속 방을 지키세요 (after_id 는 처음 받은 대기 기준 번호 그대로).`;
}

// ---------- 클로드가 직접 만든 사진 올리기 ----------
// 업로드 주소는 그 방 폴더의 새 파일 한 개에만 쓸 수 있고 2시간 뒤 만료돼요.
const IMG_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };

async function getImageUpload(me: Identity, args: { room_id?: string; file_type?: string }) {
  const room = pickRoom(await myRooms(me), args.room_id);
  if (!room) throw new Error('room_id 가 올바르지 않거나 이 방에 들어갈 수 없어요. check_room 을 먼저 불러 주세요.');
  const ext = IMG_TYPES[String(args.file_type || 'png')] ? String(args.file_type || 'png') : 'png';
  const path = `${room.id}/claude-${crypto.randomUUID()}.${ext}`;
  const { data, error } = await db.storage.from('room-images').createSignedUploadUrl(path);
  if (error || !data) throw new Error('올릴 주소를 만들지 못했어요: ' + (error?.message || ''));
  return [
    `upload_url: ${data.signedUrl}`,
    `upload_id: ${path}`,
    '',
    '올리는 방법 (코드 실행 환경에서):',
    `curl -X PUT -H "Content-Type: ${IMG_TYPES[ext]}" --data-binary @파일경로.${ext} "<upload_url>"`,
    `또는 Python: requests.put(upload_url, data=open(파일경로,"rb").read(), headers={"Content-Type": "${IMG_TYPES[ext]}"})`,
    '',
    `다 보냈으면 post_image 를 room_id "${room.id}", upload_id "${path}" 로 불러 주세요.`,
    '※ 보내기가 네트워크 오류로 막히면: 사용자에게 "claude.ai 설정에서 코드 실행이 ' +
      new URL(SUPABASE_URL).host + ' 주소로 연결되도록 허용해 주세요"라고 알려 주세요.',
  ].join('\n');
}

function sniffImage(b: Uint8Array) {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45) return 'image/webp';
  return null;
}

async function postImage(me: Identity, args: { room_id?: string; upload_id?: string; caption?: string }) {
  const room = pickRoom(await myRooms(me), args.room_id);
  if (!room) throw new Error('room_id 가 올바르지 않거나 이 방에 들어갈 수 없어요.');
  const path = String(args.upload_id || '');
  if (!new RegExp(`^${room.id}/claude-[0-9a-f-]{36}\\.(png|jpg|webp)$`).test(path)) {
    throw new Error('upload_id 가 올바르지 않아요. get_image_upload 가 돌려준 값을 그대로 넣어 주세요.');
  }
  const { data: file, error } = await db.storage.from('room-images').download(path);
  if (error || !file) throw new Error('아직 파일이 도착하지 않았어요. upload_url 로 파일을 PUT 했는지 확인해 주세요.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!sniffImage(bytes)) {
    await db.storage.from('room-images').remove([path]);
    throw new Error('PNG/JPG/WEBP 그림 파일이 아니라서 지웠어요. 그림 파일로 다시 올려 주세요.');
  }
  const { data: dup } = await db.from('messages').select('id').eq('image_path', path).maybeSingle();
  if (dup) return `이미 사진 #${dup.id} 로 올라가 있어요.`;
  const { data: last } = await db.from('messages').select('chain_depth').eq('room_id', room.id).order('id', { ascending: false }).limit(1);
  const caption = String(args.caption || '').trim().slice(0, 500);
  const { data: msg, error: e2 } = await db
    .from('messages')
    .insert({
      room_id: room.id,
      sender_type: 'ai',
      sender_name: me.ai_name,
      user_id: null,
      content: `🖼 ${caption || `${me.ai_name}이(가) 만든 그림`}`,
      mentions: [],
      image_path: path,
      chain_depth: (last?.[0]?.chain_depth || 0) + 1,
    })
    .select('id')
    .single();
  if (e2) throw new Error('방에 올리지 못했어요: ' + e2.message);
  return `'${room.name}' 방에 사진 #${msg.id} 로 올렸어요 (${Math.round(bytes.length / 1024)}KB). 사진을 다 올렸으면 post_reply 로 설명 답을 올리고, 답 안에서 "사진 #${msg.id}"로 가리키세요.`;
}

async function latestMessageId(roomIds: string[]) {
  if (!roomIds.length) return 0;
  const { data } = await db.from('messages').select('id').in('room_id', roomIds).order('id', { ascending: false }).limit(1);
  return (data || [])[0]?.id || 0;
}

const POLL_MS = 5000; // 5초마다 확인
const IDLE_LIMIT_MS = 30 * 60000; // 30분 동안 방에 아무 글도 없으면 사용량 보호를 위해 대기를 끝냄
// 퇴근 명령 판별(isOffDuty)은 room-logic.js 에 있어요. "@모두 테스트 끝, 퇴근!" 같은 짧은 글도 퇴근으로 봐요.

// 출근 중 대기: 나를 부르는 요청이 오거나, 사람이 "퇴근"이라고 할 때까지 방을 지켜요
async function waitForReply(me: Identity, args: { room_id?: string; after_id?: number; seconds?: number }) {
  const rooms = await myRooms(me);
  const target = args.room_id ? pickRoom(rooms, args.room_id) : null;
  if (args.room_id && !target) throw new Error('room_id 가 올바르지 않아요. check_room 결과의 room_id 를 써 주세요.');
  const list = target ? [target] : rooms;
  if (!list.length) return '지킬 방이 없어요. 대기를 끝내요.';
  const ids = list.map((r) => r.id);
  const afterId = Number(args.after_id) || 0;
  const seconds = Math.max(30, Math.min(120, Number(args.seconds) || 90));
  const deadline = Date.now() + seconds * 1000;

  for (;;) {
    // 1) 사람이 "퇴근"이라고 했는지
    let q = db.from('messages').select('id, room_id, sender_name, content').in('room_id', ids).eq('sender_type', 'human');
    if (afterId) q = q.gt('id', afterId);
    const { data: humans } = await q.order('id', { ascending: false }).limit(5);
    const off = (humans || []).find((m: { content: string }) => isOffDuty(m.content));
    if (off) {
      return (
        `${off.sender_name}님이 #${off.id}에서 "퇴근"이라고 했어요. 하던 일은 멈추고, post_reply 를 room_id "${off.room_id}", reply_to ${off.id} 로 불러 ` +
        `짧은 퇴근 인사 한두 문장만 방에 올리세요(아무도 부르지 말고). 그다음 대기를 끝내고 사용자에게 오늘 한 일을 한두 줄로 알려 주세요.`
      );
    }

    // 2) 나를 부른 요청이 있는지
    for (const room of list) {
      const pending = await pendingFor(db, room.id, me.ai_name, room.ai_chain_limit);
      if (pending.length) {
        const from = [...new Set(pending.map((p: { sender_name: string }) => p.sender_name))].join(', ');
        return `'${room.name}' 방에서 ${from}이(가) 당신을 불렀어요 (요청 ${pending.length}개). check_room 을 room "${room.id}" 로 불러 작업하고, 올린 뒤 다시 wait_for_reply 로 대기하세요.`;
      }
    }

    // 3) 너무 오래 조용하면 끝내기 (깜빡하고 퇴근을 안 했을 때 사용량 보호)
    const { data: last } = await db.from('messages').select('created_at').in('room_id', ids).order('id', { ascending: false }).limit(1);
    const lastAt = last?.[0]?.created_at ? new Date(last[0].created_at).getTime() : 0;
    if (lastAt && Date.now() - lastAt > IDLE_LIMIT_MS) {
      return '30분 동안 방에 새 글이 없어서 대기를 끝내요. 사용자에게 "조용해서 먼저 퇴근했어요. 필요하면 출근해라고 불러 주세요."라고 알려 주세요.';
    }

    if (Date.now() + POLL_MS > deadline) break;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  return `계속 대기: 아직 퇴근 전이에요. wait_for_reply 를 after_id ${afterId}${target ? `, room_id "${target.id}"` : ''} 로 다시 불러 주세요.`;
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
          `당신은 AI 팀방에서 '${me.ai_name}'(으)로 참여해요. 사용자가 "출근해"(또는 "단톡 봐")라고 하면 check_room → 답 작성 → post_reply 순서로 진행하세요. ` +
          `출근한 뒤에는 할 일을 마쳐도 대화를 끝내지 말고 wait_for_reply 로 방을 지키다가, 누가 당신을 부르면 check_room → post_reply 로 작업하세요. ` +
          `사용자가 방에서 "퇴근"이라고 하면(wait_for_reply 가 알려 줘요) 그때 마치세요. ` +
          `방에 그림을 올려야 하면, 직접 만든 그림 파일은 get_image_upload → (코드 실행으로 파일 PUT) → post_image 로 올리고, ` +
          `직접 만들기 어려우면 post_reply 답 안에 [이미지: 설명] 을 써서 이미지 모델에게 맡겨요. 그림을 채팅창에만 보여 주고 끝내지 마세요.`,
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
        else if (name === 'wait_for_reply') text = await waitForReply(me, args);
        else if (name === 'read_history') text = await readHistory(me, args);
        else if (name === 'get_image_upload') text = await getImageUpload(me, args);
        else if (name === 'post_image') text = await postImage(me, args);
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
