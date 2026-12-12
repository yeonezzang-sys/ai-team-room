// AI 답하기 (Gemini API / Claude API / OpenAI API)
// 누가 부르나: 웹 화면(사람이 @AI 를 부를 때), Claude 연결 프로그램, 이 함수 자신(AI끼리 이어질 때)
//
// 필요한 비밀값 (Supabase > Edge Functions > Secrets):
//   GEMINI_API_KEY      Gemini API 키 (Google AI Studio)
//   ANTHROPIC_API_KEY   Claude API 키 (지인 도우미방을 쓸 때만)
//   BRIDGE_SECRET       Claude 연결 프로그램과 이 함수가 서로 확인하는 비밀 문자열
// 선택:
//   GEMINI_MODEL        기본 gemini-flash-latest
//   GEMINI_SEARCH       on 이면 구글 검색 사용 (유료 키에서만 됨)
//   GEMINI_IMAGE_MODEL  AI가 [이미지: …]로 그림을 만들 때 쓰는 모델. 기본 gemini-3.1-flash-image
//   CLAUDE_MODEL        기본 claude-sonnet-5-5
//   CLAUDE_WEB_SEARCH   on 이면 Claude 웹 검색 사용 (검색당 추가 요금)
//   OPENAI_API_KEY      ChatGPT 를 API 로 자동 참여시킬 때만 (쓴 만큼 요금)
//   OPENAI_MODEL        기본 gpt-5-mini (OpenAI 에서 지금 쓰는 모델 이름으로 바꿔도 돼요)

import { createClient } from 'npm:@supabase/supabase-js@2';
import { buildPrompt } from '../_shared/room-logic.js';
import {
  API_PROVIDERS,
  loadContext,
  setStatus,
  postSystem,
  postReply,
  afterReply,
  recentImages,
  geminiImageMaker,
  latestStopId,
} from '../_shared/room-server.js';

type Img = { id: number; mime: string; base64: string };

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const BRIDGE_SECRET = Deno.env.get('BRIDGE_SECRET') || '';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-bridge-secret',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
}

const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

// ---------- AI 부르기 ----------

async function askGemini(system: string, user: string, images: Img[] = []) {
  const key = Deno.env.get('GEMINI_API_KEY');
  if (!key) throw new Error('GEMINI_API_KEY 비밀값이 없어요');
  const model = Deno.env.get('GEMINI_MODEL') || 'gemini-flash-latest';
  const wantSearch = (Deno.env.get('GEMINI_SEARCH') || '').toLowerCase() === 'on';
  const parts: unknown[] = [];
  for (const im of images) parts.push({ text: `[사진 #${im.id}]` }, { inline_data: { mime_type: im.mime, data: im.base64 } });
  parts.push({ text: user });

  async function call(withSearch: boolean) {
    const body: Record<string, unknown> = {
      system_instruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts }],
    };
    if (withSearch) body.tools = [{ google_search: {} }];
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key! },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }

  let r = await call(wantSearch);
  let searched = wantSearch;
  if (!r.ok && wantSearch) {
    // 무료 키 등으로 검색이 안 되면 검색 없이 다시
    r = await call(false);
    searched = false;
  }
  if (!r.ok) throw new Error(`Gemini 오류 ${r.status}: ${JSON.stringify(r.data?.error?.message || r.data).slice(0, 300)}`);
  const cand = r.data?.candidates?.[0];
  let text = (cand?.content?.parts || []).map((p: { text?: string }) => p.text || '').join('').trim();
  if (!text) text = `(답이 비어 있어요. 이유: ${cand?.finishReason || '알 수 없음'})`;
  const chunks = cand?.groundingMetadata?.groundingChunks || [];
  const links = chunks
    .map((c: { web?: { uri?: string; title?: string } }) => c.web)
    .filter((w: { uri?: string } | undefined) => w?.uri)
    .slice(0, 8);
  if (links.length) {
    text += '\n\n**검색 출처**\n' + links.map((w: { uri: string; title?: string }) => `- [${w.title || w.uri}](${w.uri})`).join('\n');
  }
  return { text, searched };
}

async function askClaude(system: string, user: string, images: Img[] = []) {
  const key = Deno.env.get('ANTHROPIC_API_KEY');
  if (!key) throw new Error('ANTHROPIC_API_KEY 비밀값이 없어요');
  const model = Deno.env.get('CLAUDE_MODEL') || 'claude-sonnet-5-5';
  const wantSearch = (Deno.env.get('CLAUDE_WEB_SEARCH') || '').toLowerCase() === 'on';
  const content: unknown[] = [];
  for (const im of images) content.push({ type: 'text', text: `[사진 #${im.id}]` }, { type: 'image', source: { type: 'base64', media_type: im.mime, data: im.base64 } });
  content.push({ type: 'text', text: user });

  async function call(withSearch: boolean) {
    const body: Record<string, unknown> = {
      model,
      max_tokens: 8000,
      system,
      messages: [{ role: 'user', content }],
    };
    if (withSearch) body.tools = [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }];
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key!, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }

  let r = await call(wantSearch);
  let searched = wantSearch;
  if (!r.ok && wantSearch) {
    r = await call(false);
    searched = false;
  }
  if (!r.ok) throw new Error(`Claude 오류 ${r.status}: ${JSON.stringify(r.data?.error?.message || r.data).slice(0, 300)}`);
  const text = (r.data?.content || [])
    .filter((b: { type: string }) => b.type === 'text')
    .map((b: { text: string }) => b.text)
    .join('')
    .trim();
  return { text: text || '(답이 비어 있어요)', searched };
}

async function askOpenAI(system: string, user: string, images: Img[] = []) {
  const key = Deno.env.get('OPENAI_API_KEY');
  if (!key) throw new Error('OPENAI_API_KEY 비밀값이 없어요');
  const model = Deno.env.get('OPENAI_MODEL') || 'gpt-5-mini';
  const content: unknown[] = [{ type: 'text', text: user }];
  for (const im of images) content.push({ type: 'text', text: `[사진 #${im.id}]` }, { type: 'image_url', image_url: { url: `data:${im.mime};base64,${im.base64}` } });
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, messages: [{ role: 'system', content: system }, { role: 'user', content }] }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`OpenAI 오류 ${res.status}: ${JSON.stringify(data?.error?.message || data).slice(0, 300)}`);
  const text = String(data?.choices?.[0]?.message?.content || '').trim();
  return { text: text || '(답이 비어 있어요)', searched: false };
}

// 같은 함수를 다시 불러 AI끼리 대화를 이어가기
function callSelf(messageId: number, aiName: string) {
  const p = fetch(`${SUPABASE_URL}/functions/v1/ai-reply`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-bridge-secret': BRIDGE_SECRET },
    body: JSON.stringify({ message_id: messageId, ai_name: aiName }),
  }).catch((e) => console.error('chain call failed', e));
  // @ts-ignore EdgeRuntime 은 Supabase 에서만 있어요
  if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(p);
  return Promise.resolve();
}

// ---------- 요청 처리 ----------

async function isAllowed(req: Request, roomId: string) {
  const secret = req.headers.get('x-bridge-secret');
  if (BRIDGE_SECRET && secret && secret === BRIDGE_SECRET) return true;
  const auth = req.headers.get('Authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '');
  if (!token) return false;
  const { data } = await db.auth.getUser(token);
  const uid = data?.user?.id;
  if (!uid) return false;
  const { data: m } = await db.from('room_members').select('user_id').eq('room_id', roomId).eq('user_id', uid).maybeSingle();
  return !!m;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);

  let body: { message_id?: number; ai_name?: string };
  try {
    body = await req.json();
  } catch {
    return json({ error: 'bad json' }, 400);
  }
  const messageId = Number(body.message_id);
  const aiName = String(body.ai_name || '');
  if (!messageId || !aiName) return json({ error: 'message_id, ai_name 이 필요해요' }, 400);

  let ctx;
  try {
    ctx = await loadContext(db, messageId);
  } catch (e) {
    return json({ error: String(e) }, 404);
  }
  const { msg, room, ais } = ctx;

  if (!(await isAllowed(req, room.id))) return json({ error: '이 방에 들어와 있지 않아요' }, 403);

  const ai = ais.find((a: { ai_name: string }) => a.ai_name === aiName);
  if (!ai || !API_PROVIDERS.includes(ai.provider)) return json({ error: `${aiName} 은(는) API로 연결된 AI가 아니에요` }, 400);
  if (msg.sender_name === aiName) return json({ skipped: 'self' });
  if (!(msg.mentions || []).includes(aiName)) return json({ skipped: 'not mentioned' });
  if ((msg.chain_depth || 0) >= room.ai_chain_limit) return json({ skipped: 'chain limit' });

  // 사람이 이 요청 뒤에 "멈춰/퇴근"이라고 했으면 답하지 않아요
  if ((await latestStopId(db, room.id)) > messageId) return json({ skipped: 'stopped' });

  const { data: first } = await db.rpc('mark_handled', { msg_id: messageId, ai: aiName });
  if (!first) return json({ skipped: 'already handled' });

  await setStatus(db, room.id, aiName, 'writing');
  try {
    const search =
      ai.provider === 'gemini_api'
        ? (Deno.env.get('GEMINI_SEARCH') || '').toLowerCase() === 'on'
        : ai.provider === 'claude_api'
          ? (Deno.env.get('CLAUDE_WEB_SEARCH') || '').toLowerCase() === 'on'
          : false;
    const makeImage = geminiImageMaker(Deno.env.get('GEMINI_API_KEY'), Deno.env.get('GEMINI_IMAGE_MODEL'));
    const { system, user } = buildPrompt({ ...ctx, trigger: msg, self: aiName, searchAvailable: search, canMakeImage: !!makeImage });
    // 최근 사진 4장까지 번호와 함께 보내요 (비교·고르기용)
    const images: Img[] = await recentImages(db, ctx.history, 4);
    const result =
      ai.provider === 'gemini_api'
        ? await askGemini(system, user, images)
        : ai.provider === 'openai_api'
          ? await askOpenAI(system, user, images)
          : await askClaude(system, user, images);
    // 답을 쓰는 사이에 사람이 멈추라고 했으면 올리지 않아요
    if ((await latestStopId(db, room.id)) > messageId) return json({ skipped: 'stopped while writing' });
    const reply = await postReply(db, { room, ais, trigger: msg, self: aiName, text: result.text, makeImage });
    await afterReply(db, { room, ais, reply, callApiAi: callSelf, triggerId: messageId });
    return json({ ok: true, reply_id: reply.id, searched: result.searched });
  } catch (e) {
    await postSystem(db, room.id, `${aiName} 답하기에 실패했어요: ${String((e as Error).message || e).slice(0, 300)}`);
    return json({ error: String(e) }, 500);
  } finally {
    await setStatus(db, room.id, aiName, 'idle');
  }
});
