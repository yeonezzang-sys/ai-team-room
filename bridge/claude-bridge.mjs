// =====================================================================
// Claude 연결 프로그램 (J님 컴퓨터에서 켜 두는 프로그램)
//
// 하는 일: 단톡방에서 @클로드 를 부르면, 이 컴퓨터의 Claude Code(구독)로
//          답을 만들어 방에 올려요. 부르지 않으면 아무것도 안 해서
//          Claude 사용량이 줄지 않아요.
//
// 켜는 법: start-bridge.bat 더블클릭 (또는 node --env-file=.env claude-bridge.mjs)
// 끄는 법: 창 닫기
//
// 안전장치:
//  - Claude Code 는 빈 작업 폴더(claude-workspace)에서만 돌고,
//    읽기·웹 검색만 할 수 있어요. 파일 수정·명령 실행은 막혀 있어요.
//  - 'claude_code_bridge' 로 설정된 방에서만 답해요. (지인 방은 API 연결)
// =====================================================================

import { createClient } from '@supabase/supabase-js';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPrompt } from '../supabase/functions/_shared/room-logic.js';
import {
  loadContext,
  setStatus,
  postSystem,
  postReply,
  afterReply,
  downloadImageBase64,
} from '../supabase/functions/_shared/room-server.js';

const env = process.env;
const SUPABASE_URL = env.SUPABASE_URL;
const SECRET_KEY = env.SUPABASE_SECRET_KEY;
const BRIDGE_SECRET = env.BRIDGE_SECRET || '';
const CLAUDE_CMD = env.CLAUDE_CMD || 'claude';
const CLAUDE_MODEL = env.CLAUDE_MODEL || '';
const POLL_SECONDS = Math.max(2, Number(env.POLL_SECONDS || 5));
const TIMEOUT_MIN = Math.max(1, Number(env.CLAUDE_TIMEOUT_MIN || 15));
const WORKSPACE = resolve(env.WORKSPACE || './claude-workspace');

if (!SUPABASE_URL || !SECRET_KEY) {
  console.error('[설정 필요] .env 파일에 SUPABASE_URL 과 SUPABASE_SECRET_KEY 를 넣어 주세요.');
  process.exit(1);
}

const defaultDb = createClient(SUPABASE_URL, SECRET_KEY, { auth: { persistSession: false } });
const db = defaultDb;

mkdirSync(join(WORKSPACE, 'attachments'), { recursive: true });
if (!existsSync(join(WORKSPACE, 'README.txt'))) {
  writeFileSync(
    join(WORKSPACE, 'README.txt'),
    'AI 팀방의 Claude 연결 프로그램이 쓰는 빈 작업 폴더예요. 여기에 다른 파일을 넣지 마세요.\n',
  );
}

const log = (...a) => console.log(new Date().toLocaleTimeString('ko-KR'), ...a);

// ---------- Claude Code 실행 ----------

export function runClaude(promptText, { cmd = CLAUDE_CMD, cwd = WORKSPACE, timeoutMin = TIMEOUT_MIN, model = CLAUDE_MODEL } = {}) {
  return new Promise((resolvePromise, reject) => {
    const args = [
      '-p',
      '--output-format', 'text',
      '--allowedTools', 'Read,WebSearch,WebFetch',
      '--disallowedTools', 'Bash,Edit,Write,NotebookEdit',
    ];
    if (model) args.push('--model', model);
    const child = spawn(cmd, args, { cwd, shell: process.platform === 'win32', windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Claude Code 가 ${timeoutMin}분 안에 답하지 않았어요`));
    }, timeoutMin * 60 * 1000);
    child.stdout.on('data', (d) => (out += d.toString('utf8')));
    child.stderr.on('data', (d) => (err += d.toString('utf8')));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`Claude Code 를 실행하지 못했어요 (${e.message}). 'claude' 명령이 설치돼 있는지 확인해 주세요.`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && out.trim()) resolvePromise(out.trim());
      else reject(new Error(`Claude Code 종료 코드 ${code}: ${(err || out).slice(0, 400)}`));
    });
    child.stdin.write(promptText, 'utf8');
    child.stdin.end();
  });
}

// ---------- API 로 연결된 AI(제미나이 등) 부르기 ----------

async function callApiAi(messageId, aiName) {
  try {
    const res = await fetch(`${SUPABASE_URL}/functions/v1/ai-reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bridge-secret': BRIDGE_SECRET },
      body: JSON.stringify({ message_id: messageId, ai_name: aiName }),
    });
    if (!res.ok) log(`[${aiName}] 부르기 실패`, res.status, await res.text());
  } catch (e) {
    log(`[${aiName}] 부르기 실패`, e.message);
  }
}

// ---------- 메시지 하나 처리 ----------

export async function handleMessage(msgId, aiName, deps = {}) {
  const run = deps.runClaude || runClaude;
  const callApi = deps.callApiAi || callApiAi;
  const db = deps.db || defaultDb;
  const ctx = await loadContext(db, msgId);
  const { msg, room, ais } = ctx;

  if (msg.sender_name === aiName) return 'self';
  if ((msg.chain_depth || 0) >= room.ai_chain_limit) return 'chain-limit';
  const { data: first, error } = await db.rpc('mark_handled', { msg_id: msgId, ai: aiName });
  if (error) throw new Error('mark_handled 실패: ' + error.message);
  if (!first) return 'already';

  // 약관 지키기: 구독(Claude Code)은 J님 혼자 있는 방에서만 답해요.
  if (ctx.members.length > 1) {
    await postSystem(
      db,
      room.id,
      `이 방에는 다른 사람도 있어서 ${aiName}(내 컴퓨터 Claude Code 구독)는 답하지 않아요. 구독 계정은 다른 사람이 쓰게 할 수 없어서예요. 방 설정에서 ${aiName}의 연결 방식을 'Claude API 키'로 바꿔 주세요.`,
    );
    return 'shared-room';
  }

  log(`[${room.name}] #${msg.id} ${msg.sender_name} → ${aiName} 답 만드는 중...`);
  await setStatus(db, room.id, aiName, 'writing');
  try {
    const { system, user } = buildPrompt({ ...ctx, trigger: msg, self: aiName, searchAvailable: true });
    let attach = '';
    if (msg.image_path) {
      const img = await downloadImageBase64(db, msg.image_path);
      const ext = img.mime.includes('png') ? 'png' : img.mime.includes('webp') ? 'webp' : 'jpg';
      const file = join('attachments', `msg-${msg.id}.${ext}`);
      writeFileSync(join(WORKSPACE, file), img.bytes);
      attach = `\n\n[첨부 사진] ${file.replace(/\\/g, '/')} 파일이에요. Read 도구로 열어서 보고 답해 주세요.`;
    }
    const prompt =
      `${system}\n\n` +
      `[작업 환경] 당신은 Claude Code 로 실행되고 있어요. 파일 읽기와 웹 검색(WebSearch, WebFetch)만 쓸 수 있어요. ` +
      `사실 확인이 필요하면 웹 검색으로 공식 출처를 찾아 링크를 붙여 주세요.\n\n` +
      `${user}${attach}`;
    const text = await run(prompt);
    const reply = await postReply(db, { room, ais, trigger: msg, self: aiName, text });
    await afterReply(db, { room, ais, reply, callApiAi: callApi });
    log(`[${room.name}] ${aiName} 답 올림 (#${reply.id})`);
    return 'replied';
  } catch (e) {
    log(`[${room.name}] ${aiName} 실패:`, e.message);
    await postSystem(db, room.id, `${aiName} 답하기에 실패했어요: ${String(e.message || e).slice(0, 300)}`);
    return 'error';
  } finally {
    await setStatus(db, room.id, aiName, 'idle');
  }
}

// ---------- 주기적으로 확인 ----------

let lastBeat = 0;
async function heartbeat() {
  if (Date.now() - lastBeat < 20000) return;
  lastBeat = Date.now();
  await db.from('bridge_heartbeat').upsert({ id: 1, seen_at: new Date().toISOString() });
}

export async function findWork() {
  const { data: bridgeAis, error } = await db.from('room_ais').select('room_id, ai_name').eq('provider', 'claude_code_bridge');
  if (error) throw new Error(error.message);
  const jobs = [];
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  for (const a of bridgeAis || []) {
    // 앱에서 "단톡 봐"로 이미 답을 쓰는 중이면(10분 이내) 겹쳐 답하지 않고 기다려요
    const { data: st } = await db
      .from('ai_status')
      .select('state, updated_at')
      .eq('room_id', a.room_id)
      .eq('ai_name', a.ai_name)
      .maybeSingle();
    if (st?.state === 'writing' && Date.now() - new Date(st.updated_at).getTime() < 10 * 60000) continue;
    const { data: msgs } = await db
      .from('messages')
      .select('id, sender_name, handled_by')
      .eq('room_id', a.room_id)
      .contains('mentions', [a.ai_name])
      .gte('created_at', since)
      .order('id', { ascending: true })
      .limit(10);
    for (const m of msgs || []) {
      if (m.sender_name !== a.ai_name && !(m.handled_by || []).includes(a.ai_name)) jobs.push({ id: m.id, ai: a.ai_name });
    }
  }
  return jobs.sort((x, y) => x.id - y.id);
}

async function loop() {
  log('Claude 연결 프로그램이 켜졌어요. 이 창을 닫으면 Claude 가 방에서 답하지 않아요.');
  log(`작업 폴더: ${WORKSPACE}`);
  for (;;) {
    try {
      await heartbeat();
      const jobs = await findWork();
      for (const j of jobs) await handleMessage(j.id, j.ai);
    } catch (e) {
      log('확인 중 오류:', e.message);
    }
    await new Promise((r) => setTimeout(r, POLL_SECONDS * 1000));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  loop();
}

export { db };
