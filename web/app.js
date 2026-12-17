// AI 팀방 - 화면 프로그램
import { TEMPLATES, PROVIDER_OPTIONS, APP_LINKS, AI_PRESETS } from './templates.js';
import { parseMentions, buildPrompt, isOffDuty, lastStopId } from './room-logic.js';

// ---------------------------------------------------------------------
// 준비
// ---------------------------------------------------------------------
const CFG = window.APP_CONFIG || {};
const configured = CFG.SUPABASE_URL && /^https:\/\/[a-z0-9-]+\.supabase\.co/.test(CFG.SUPABASE_URL) && CFG.SUPABASE_ANON_KEY && !CFG.SUPABASE_ANON_KEY.includes('여기에');
const sb = configured ? window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY) : null;
if (window.marked) window.marked.setOptions({ gfm: true, breaks: true });

const $app = document.getElementById('app');
const $modalRoot = document.getElementById('modal-root');

const S = {
  session: null,
  rooms: [],
  room: null,
  ais: [],
  members: [],
  messages: [],
  topics: [],
  status: {},
  agentSeen: {}, // 외부 에이전트가 마지막으로 방을 확인한 시각 (AI 이름 → 시각)
  stripTimer: null,
  channel: null,
  pendingImage: null,
  imageUrls: new Map(),
  navOpen: false,
  installPrompt: null,
};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const h = (html) => {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
};
const isOwner = () => S.room && S.session && S.room.owner === S.session.user.id;
const myName = () => S.members.find((m) => m.user_id === S.session?.user.id)?.display_name || '나';
const aiNames = () => S.ais.map((a) => a.ai_name);
const aiByName = (n) => S.ais.find((a) => a.ai_name === n);
const tpl = () => TEMPLATES[S.room?.template] || TEMPLATES.free;

function toast(text, ms = 2600) {
  const el = document.getElementById('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (el.hidden = true), ms);
  el.onclick = () => (el.hidden = true); // 눌러서 바로 닫기
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  S.installPrompt = e;
});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

// ---------- 카카오톡 등 앱 안 브라우저 ----------
// 카톡 안에서 열린 화면은 '홈 화면에 추가'가 안 되고, 거기서 로그인하면 크롬과 따로 놀아요.
const UA = navigator.userAgent;
const inKakao = /KAKAOTALK/i.test(UA);
const inOtherApp = /NAVER\(inapp|Instagram|FBAN|FBAV|Line\//i.test(UA);
const isIOS = /iPhone|iPad|iPod/i.test(UA);
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
// 카톡이면 기본 브라우저(안드로이드: 크롬, 아이폰: 사파리)로 이 주소를 다시 열어요
function openInBrowser(url = location.href) {
  if (inKakao) location.href = 'kakaotalk://web/openExternal?url=' + encodeURIComponent(url);
}
const browserName = isIOS ? '사파리' : '크롬';

// ---------------------------------------------------------------------
// 시작
// ---------------------------------------------------------------------
async function boot() {
  if (!configured) return renderNotConfigured();
  const { data } = await sb.auth.getSession();
  S.session = data.session;
  sb.auth.onAuthStateChange((event, session) => {
    // 처음 열 때 오는 알림은 아래에서 직접 처리해요 (초대 화면을 로그인 화면으로 덮지 않게)
    if (event === 'INITIAL_SESSION') return;
    const was = S.session?.user?.id;
    S.session = session;
    if (S.joining) return; // 초대 링크로 들어가는 중에는 화면을 바꾸지 않아요
    if (!session) renderLogin();
    else if (was !== session.user.id) afterLogin();
  });
  const joinCode = new URLSearchParams(location.search).get('join');
  if (joinCode && S.session) return rejoin(joinCode);
  if (joinCode && inKakao) return renderOpenOutside();
  if (joinCode) return renderJoin(joinCode);
  if (!S.session) return renderLogin();
  afterLogin();
}

function renderNotConfigured() {
  $app.innerHTML = `
    <div class="center-card">
      <h1>설정이 아직 안 됐어요</h1>
      <p><b>web/config.js</b> 파일에 Supabase 주소와 공개용 키를 넣어 주세요.<br>안내서 '3단계'를 보면 돼요.</p>
    </div>`;
}

// ---------------------------------------------------------------------
// 로그인
// ---------------------------------------------------------------------
function renderLogin() {
  $app.innerHTML = `
    <div class="center-card">
      <h1>AI 팀방</h1>
      <p>사람과 AI가 한 방에서 같이 일하는 곳이에요.</p>
      <label class="field"><span>이메일</span><input id="email" type="email" autocomplete="email"></label>
      <label class="field"><span>비밀번호 (6자 이상)</span><input id="pw" type="password" autocomplete="current-password"></label>
      <div class="err" id="err"></div>
      <button class="btn full" id="login">로그인</button>
      <div style="height:8px"></div>
      <button class="btn ghost full" id="signup">처음이에요 (가입)</button>
    </div>`;
  const val = () => ({ email: document.getElementById('email').value.trim(), password: document.getElementById('pw').value });
  const err = (t) => (document.getElementById('err').textContent = t);
  document.getElementById('login').onclick = async () => {
    const { error } = await sb.auth.signInWithPassword(val());
    if (error) err('로그인하지 못했어요: ' + error.message);
  };
  document.getElementById('signup').onclick = async () => {
    const { data, error } = await sb.auth.signUp(val());
    if (error) return err('가입하지 못했어요: ' + error.message);
    if (!data.session) err('메일함에서 확인 링크를 누른 뒤 로그인해 주세요.');
  };
}

// 카톡에서 초대 링크를 열었을 때: 크롬(아이폰은 사파리)으로 넘겨서 거기서 입장하게 해요
function renderOpenOutside() {
  $app.innerHTML = `
    <div class="center-card">
      <h1>${browserName}에서 열게요</h1>
      <p>카카오톡 안에서 들어가면 다음에 다시 열 때 방이 사라질 수 있어요. ${browserName}에서 열면 계속 쓸 수 있고, 바탕화면에 앱처럼 추가할 수도 있어요.</p>
      <button class="btn full" id="ext">${browserName}로 열기</button>
      <div style="height:8px"></div>
      <button class="btn ghost full" id="stay">그냥 카카오톡에서 들어가기</button>
    </div>`;
  document.getElementById('ext').onclick = () => openInBrowser();
  document.getElementById('stay').onclick = () => renderJoin(new URLSearchParams(location.search).get('join'));
  setTimeout(() => openInBrowser(), 300); // 자동으로 한 번 시도
}

function renderJoin(code) {
  $app.innerHTML = `
    <div class="center-card">
      <h1>초대받은 방에 들어가요</h1>
      <p>가입은 필요 없어요. 방에서 보일 이름만 적어 주세요.</p>
      <label class="field"><span>내 이름</span><input id="nm" maxlength="20" placeholder="예: 김선생"></label>
      <div class="err" id="err"></div>
      <button class="btn full" id="go">들어가기</button>
    </div>`;
  document.getElementById('go').onclick = async () => {
    const name = document.getElementById('nm').value.trim();
    const err = (t) => (document.getElementById('err').textContent = t);
    if (!name) return err('이름을 적어 주세요.');
    S.joining = true;
    const btn = document.getElementById('go');
    btn.disabled = true;
    const fail = (t) => {
      S.joining = false;
      btn.disabled = false;
      err(t);
    };
    // 로그인 안 된 기기면 서버가 손님 계정을 만들어 주고, 한 번만 쓰는 입장 표(token_hash)를 돌려줘요
    const { data, error } = await sb.functions.invoke('join-room', { body: { invite_code: code, display_name: name } });
    if (error || !data?.ok) return fail(data?.error || (await readFnError(error)) || '들어가지 못했어요.');
    if (data.token_hash) {
      const { data: v, error: e2 } = await sb.auth.verifyOtp({ token_hash: data.token_hash, type: 'email' });
      if (e2 || !v?.session) return fail('들어가지 못했어요: ' + (e2?.message || '입장 표 확인 실패'));
      S.session = v.session;
    }
    S.joining = false;
    history.replaceState(null, '', location.pathname);
    localStorage.setItem('lastRoom', data.room_id);
    afterLogin();
  };
}

// 이미 로그인한 기기(지인이 다시 링크를 누름, 또는 J님)가 초대 링크를 열었을 때
// 새 방이면 지금 계정으로 들어가고, 이미 쓴 링크면 들어와 있는 방으로 그냥 가요
async function rejoin(code) {
  const name = S.session.user?.user_metadata?.display_name || '';
  const { data } = await sb.functions.invoke('join-room', { body: { invite_code: code, display_name: name } }).catch(() => ({}));
  history.replaceState(null, '', location.pathname);
  if (data?.ok) localStorage.setItem('lastRoom', data.room_id);
  await afterLogin();
  if (!data?.ok) toast('이미 사용한 초대 링크라서, 들어와 있는 방으로 왔어요.', 4000);
}

async function readFnError(error) {
  try {
    const body = await error?.context?.json?.();
    return body?.error || error?.message;
  } catch {
    return error?.message;
  }
}

async function afterLogin() {
  renderShell();
  await loadRooms();
  const last = localStorage.getItem('lastRoom');
  const pick = S.rooms.find((r) => r.id === last) || S.rooms[0];
  if (pick) openRoom(pick.id);
  else renderEmptyMain();
}

// ---------------------------------------------------------------------
// 큰 틀
// ---------------------------------------------------------------------
function renderShell() {
  $app.innerHTML = `
    <div class="layout" id="layout">
      <aside class="sidebar">
        <header><span>AI 팀방</span><button class="btn small" id="new-room">+ 새 방</button></header>
        <div class="room-list" id="room-list"></div>
        <footer>
          <button class="btn ghost small" id="connectors">🔑 AI 앱 연결 주소</button>
          <button class="btn ghost small" id="install">📲 홈 화면·바탕화면에 추가</button>
          <button class="btn ghost small" id="logout">로그아웃</button>
          <div class="muted" id="whoami"></div>
        </footer>
      </aside>
      <main class="main" id="main"></main>
    </div>`;
  document.getElementById('new-room').onclick = openNewRoomModal;
  document.getElementById('logout').onclick = async () => {
    await sb.auth.signOut();
    location.reload();
  };
  document.getElementById('install').onclick = async () => {
    if (isStandalone()) return toast('이미 홈 화면 앱으로 열려 있어요.', 3000);
    if (S.installPrompt) {
      // 크롬·삼성 인터넷: 버튼 한 번으로 설치 창
      S.installPrompt.prompt();
      const { outcome } = await S.installPrompt.userChoice.catch(() => ({}));
      S.installPrompt = null;
      if (outcome === 'accepted') toast('홈 화면에 추가했어요. 이제 바탕화면 아이콘으로 열어 주세요.', 4000);
      return;
    }
    if (inKakao) {
      const guest = S.session?.user?.app_metadata?.guest === true || S.session?.user?.is_anonymous;
      const msg = guest
        ? `카카오톡 안에서는 바로 추가가 안 돼요. ${browserName}로 열면 버튼 한 번으로 추가할 수 있어요.\n\n단, 지금 손님 입장은 카카오톡 안에만 저장돼 있어서 ${browserName}에서는 다시 들어와야 해요. 방장에게 새 초대 링크를 받아 ${browserName}에서 열어 주세요.\n\n${browserName}로 열까요?`
        : `카카오톡 안에서는 바로 추가가 안 돼요. ${browserName}로 열면 버튼 한 번으로 추가할 수 있어요. (${browserName}에서 한 번 로그인해야 해요)\n\n${browserName}로 열까요?`;
      if (confirm(msg)) openInBrowser(location.origin + location.pathname);
      return;
    }
    if (isIOS) return alert('아이폰은 사파리에서만 추가할 수 있어요.\n\n사파리 아래쪽 공유 버튼(네모에 위 화살표) → "홈 화면에 추가" → "추가"를 눌러 주세요.');
    if (inOtherApp) return alert('이 앱 안의 브라우저에서는 추가가 안 돼요. 오른쪽 위 메뉴에서 "다른 브라우저로 열기"(크롬)를 누른 뒤 다시 이 버튼을 눌러 주세요.');
    toast('브라우저 메뉴(⋮)에서 "앱 설치" 또는 "홈 화면에 추가"를 눌러 주세요. 이미 설치돼 있으면 바탕화면 아이콘으로 열어 주세요.', 5000);
  };
  // 손님: 예전 익명 계정 또는 초대 링크로 서버가 만든 손님 계정
  const anon = S.session?.user?.is_anonymous || S.session?.user?.app_metadata?.guest === true;
  document.getElementById('whoami').textContent = anon ? '초대받은 손님으로 들어와 있어요' : S.session?.user?.email || '';
  if (anon) {
    document.getElementById('new-room').hidden = true;
    document.getElementById('connectors').hidden = true;
  }
  document.getElementById('connectors').onclick = () => openConnectorModal();
  document.getElementById('layout').addEventListener('click', (e) => {
    if (e.target.id === 'layout' && S.navOpen) toggleNav(false);
  });
}

function toggleNav(open) {
  S.navOpen = open ?? !S.navOpen;
  document.getElementById('layout')?.classList.toggle('nav-open', S.navOpen);
}

async function loadRooms() {
  const { data, error } = await sb.from('rooms').select('*').order('created_at');
  if (error) return toast('방 목록을 못 불러왔어요: ' + error.message);
  S.rooms = data || [];
  renderRoomList();
}

function renderRoomList() {
  const el = document.getElementById('room-list');
  if (!el) return;
  el.innerHTML = S.rooms.length
    ? S.rooms
        .map(
          (r) => `<button class="room-item ${S.room?.id === r.id ? 'active' : ''}" data-id="${r.id}">
            <div class="name">${esc(r.name)}</div><div class="kind">${esc(TEMPLATES[r.template]?.label || '')}</div></button>`,
        )
        .join('')
    : '<div class="muted" style="padding:12px">아직 방이 없어요.</div>';
  el.querySelectorAll('.room-item').forEach((b) => (b.onclick = () => openRoom(b.dataset.id)));
}

function renderEmptyMain() {
  document.getElementById('main').innerHTML = `
    <div class="topbar"><button class="icon-btn menu-btn" id="menu">☰</button><div class="title">AI 팀방</div></div>
    <div class="empty">왼쪽 위 <b>+ 새 방</b>을 눌러 첫 방을 만들어 보세요.<br>블로그 작업방을 추천해요.</div>`;
  document.getElementById('menu').onclick = () => toggleNav();
}

// ---------------------------------------------------------------------
// 방 열기
// ---------------------------------------------------------------------
async function openRoom(id) {
  toggleNav(false);
  if (S.channel) sb.removeChannel(S.channel);
  S.channel = null;
  S.pendingImage = null;
  localStorage.setItem('lastRoom', id);

  const [room, ais, members, msgs, topics, status] = await Promise.all([
    sb.from('rooms').select('*').eq('id', id).single(),
    sb.from('room_ais').select('*').eq('room_id', id).order('sort_order'),
    sb.from('room_members').select('*').eq('room_id', id),
    sb.from('messages').select('*').eq('room_id', id).order('id', { ascending: false }).limit(300), // 방마다 최근 300개 (더 오래되고 60일 지난 글은 매일 새벽 정리돼요)
    sb.from('topics').select('*').eq('room_id', id).order('id'),
    sb.from('ai_status').select('*').eq('room_id', id),
  ]);
  if (room.error) return toast('방을 열지 못했어요: ' + room.error.message);
  S.room = room.data;
  S.ais = ais.data || [];
  S.members = members.data || [];
  S.messages = (msgs.data || []).reverse();
  S.topics = topics.data || [];
  S.status = Object.fromEntries((status.data || []).map((s) => [s.ai_name, s]));
  renderRoomList();
  renderRoom();
  subscribeRoom(id);
  loadAgentSeen();
  // 1분마다 확인 시각을 새로 읽어서 칩을 다시 그려요 (클로드 '대기'↔'"출근해"' 바뀌는 것도 여기서)
  if (!S.stripTimer) S.stripTimer = setInterval(() => { renderAiStrip(); loadAgentSeen(); }, 60000);
}

// 외부 에이전트(피클·뮤즈)와 클로드(AI 앱 연결)가 마지막으로 방을 확인한 시각. 방 멤버 모두 볼 수 있어요.
async function loadAgentSeen() {
  if (!S.ais.some((a) => a.provider === 'agent_link' || a.provider === 'chat_connector')) return;
  const data = await fetchAgentSeen();
  S.agentSeen = Object.fromEntries(data.map((t) => [t.ai_name, t.last_used]));
  renderAiStrip();
}

// 이 방 외부 AI들의 마지막 확인 시각 (방 멤버라면 손님도 볼 수 있어요. 출입 주소는 안 보여요)
async function fetchAgentSeen() {
  if (!S.room) return [];
  const { data } = await sb.rpc('room_agent_seen', { rid: S.room.id });
  return data || [];
}

function agoText(ts) {
  if (!ts) return '';
  const min = Math.floor((Date.now() - new Date(ts).getTime()) / 60000);
  if (min < 1) return '방금 확인';
  if (min < 60) return `${min}분 전 확인`;
  if (min < 60 * 24) return `${Math.floor(min / 60)}시간 전 확인`;
  return `${Math.floor(min / 1440)}일 전 확인`;
}

function subscribeRoom(id) {
  S.channel = sb
    .channel('room-' + id)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages', filter: `room_id=eq.${id}` }, (p) => {
      if (S.room?.id !== id || S.messages.some((m) => m.id === p.new.id)) return;
      S.messages.push(p.new);
      appendMessage(p.new);
      if (p.new.sender_type === 'ai' && ['agent_link', 'chat_connector'].includes(aiByName(p.new.sender_name)?.provider)) loadAgentSeen();
    })
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'messages', filter: `room_id=eq.${id}` }, (p) => {
      const m = S.messages.find((x) => x.id === p.new.id);
      if (m) Object.assign(m, p.new);
      renderAiStrip();
    })
    .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'messages' }, (p) => {
      S.messages = S.messages.filter((m) => m.id !== p.old.id);
      document.querySelector(`[data-msg="${p.old.id}"]`)?.remove();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'ai_status', filter: `room_id=eq.${id}` }, (p) => {
      if (p.new?.ai_name) S.status[p.new.ai_name] = p.new;
      renderAiStrip();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'topics', filter: `room_id=eq.${id}` }, async () => {
      const { data } = await sb.from('topics').select('*').eq('room_id', id).order('id');
      S.topics = data || [];
      if (document.getElementById('topic-modal')) renderTopicModalBody();
    })
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'rooms', filter: `id=eq.${id}` }, (p) => {
      S.room = { ...S.room, ...p.new };
      renderTopicPill();
    })
    .subscribe();
}

// ---------------------------------------------------------------------
// 방 화면
// ---------------------------------------------------------------------
function renderRoom() {
  const t = tpl();
  const main = document.getElementById('main');
  main.innerHTML = `
    <div class="topbar">
      <button class="icon-btn menu-btn" id="menu">☰</button>
      <div class="title">${esc(S.room.name)}</div>
      ${t.usesTopics ? '<button class="icon-btn" id="topics" title="주제 보관함">🗂️</button>' : ''}
      <button class="icon-btn" id="settings" title="방 설정">⚙️</button>
    </div>
    <div class="ai-strip" id="ai-strip"></div>
    <div id="topic-pill-wrap"></div>
    <div class="messages" id="messages"></div>
    <div class="composer">
      <div class="steps" id="steps"></div>
      <div class="mention-row" id="mentions"></div>
      <div id="attach-preview"></div>
      <div class="input-row">
        <button class="icon-btn" id="attach" title="사진 올리기">📷</button>
        <input type="file" id="file" accept="image/*" hidden>
        <textarea id="input" rows="1" placeholder="메시지 입력 · @이름으로 AI 부르기" title="PC에서는 Enter 보내기, Shift+Enter 줄바꿈"></textarea>
        <button class="btn send-btn" id="send">보내기</button>
      </div>
    </div>`;
  document.getElementById('menu').onclick = () => toggleNav();
  document.getElementById('settings').onclick = openSettingsModal;
  if (t.usesTopics) document.getElementById('topics').onclick = openTopicModal;

  renderAiStrip();
  renderTopicPill();
  renderSteps();
  renderMentionButtons();
  renderMessages();

  const input = document.getElementById('input');
  input.addEventListener('input', autoGrow);
  input.addEventListener('keydown', (e) => {
    const mobile = matchMedia('(max-width: 860px)').matches;
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !mobile) {
      e.preventDefault();
      send();
    }
  });
  input.addEventListener('paste', (e) => {
    const file = [...(e.clipboardData?.files || [])].find((f) => f.type.startsWith('image/'));
    if (file) {
      e.preventDefault();
      setPendingImage(file);
    }
  });
  document.getElementById('send').onclick = send;
  document.getElementById('attach').onclick = () => document.getElementById('file').click();
  document.getElementById('file').onchange = (e) => e.target.files[0] && setPendingImage(e.target.files[0]);
}

function autoGrow() {
  const el = document.getElementById('input');
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, innerHeight * 0.4) + 'px';
}

function renderAiStrip() {
  const el = document.getElementById('ai-strip');
  if (!el || !S.room) return;
  el.innerHTML = S.ais
    .map((a) => {
      const st = S.status[a.ai_name];
      const writing = st?.state === 'writing' && Date.now() - new Date(st.updated_at).getTime() < 20 * 60000;
      let label = '대기';
      let off = false;
      if (a.provider === 'manual_gpt') label = '복사해서 묻기';
      // PC 연결(claude_code_bridge)도 지금은 앱에서 "출근해"로 답해요
      const viaApp = a.provider === 'chat_connector' || a.provider === 'claude_code_bridge' || a.provider === 'agent_link';
      // 칩에는 요청 수와 마지막 확인 시각(피클·뮤즈) 또는 대기/"출근해"(클로드)만 보여요. 칩을 누르면 "출근해"가 복사되고 그 앱이 열려요.
      if (viaApp) {
        const n = pendingCount(a.ai_name);
        const parts = n ? [`요청 ${n}건`] : [];
        if (a.provider === 'agent_link') {
          const seen = S.agentSeen[a.ai_name];
          parts.push(seen ? agoText(seen) : '아직 연결 안 됨');
        } else {
          // 클로드(AI 앱 연결): 출근해서 대기 중이면(3분 안에 방을 확인) '대기', 퇴근했거나 30분 조용해서 끝났으면 '"출근해"'
          const seen = S.agentSeen[a.ai_name];
          const onDuty = seen && Date.now() - new Date(seen).getTime() < ON_DUTY_MS;
          parts.push(onDuty ? '대기' : '"출근해"');
        }
        label = parts.length ? parts.join(' · ') : '대기';
      }
      if (writing) label = '작성 중…';
      const pend = viaApp && pendingCount(a.ai_name) ? 'pending' : '';
      return `<span class="ai-chip ${writing ? 'writing' : ''} ${off ? 'off' : ''} ${pend}" data-ai="${esc(a.ai_name)}" title="${esc(providerLabel(a.provider))}">
        <span class="dot" style="background:${esc(a.color)}"></span>${esc(a.ai_name)} <span class="state">${label}</span></span>`;
    })
    .join('');
  el.querySelectorAll('.ai-chip').forEach((chip) => {
    const a = aiByName(chip.dataset.ai);
    if (a?.provider === 'chat_connector' || a?.provider === 'claude_code_bridge' || a?.provider === 'agent_link') {
      chip.style.cursor = 'pointer';
      chip.onclick = () => openAiApp(a.ai_name);
    }
  });
}

function pendingCount(name) {
  const limit = S.room?.ai_chain_limit ?? 6;
  const stopId = lastStopId(S.messages); // "멈춰/퇴근" 전 요청은 끝난 걸로 봐요
  return S.messages.filter(
    (m) =>
      m.id >= stopId &&
      (m.mentions || []).includes(name) &&
      !(m.handled_by || []).includes(name) &&
      m.sender_name !== name &&
      (m.chain_depth || 0) < limit,
  ).length;
}

function appLinkFor(name) {
  return APP_LINKS.find((l) => l.match.test(name)) || { label: 'AI 앱', url: '' };
}

// 칩을 누르면 "출근해"를 복사하고 그 AI 앱을 열어요
async function openAiApp(name) {
  const link = appLinkFor(name);
  try {
    await navigator.clipboard.writeText('출근해');
  } catch {}
  toast(`"출근해"를 복사했어요. ${link.label}에 붙여넣어 보내 주세요.`, 4000);
  if (link.url) window.open(link.url, '_blank', 'noopener');
}

function providerLabel(p) {
  return PROVIDER_OPTIONS.find((o) => o.value === p)?.label || p;
}

function renderTopicPill() {
  const wrap = document.getElementById('topic-pill-wrap');
  if (!wrap) return;
  if (!tpl().usesTopics) return (wrap.innerHTML = '');
  wrap.innerHTML = `<div class="topic-pill"><span>📝 지금 주제: <b>${esc(S.room.current_topic || '(아직 안 정함)')}</b></span>
    <button class="btn ghost small" id="pick-topic">주제 고르기</button></div>`;
  document.getElementById('pick-topic').onclick = openTopicModal;
}

// 버튼 글의 {solver} {checkers} {writer} 를 이 방의 실제 AI로 바꿔요 (역할 칸의 [풀이 담당] 등을 보고)
function roleTeam() {
  const has = (a, tag) => (a.role_prompt || '').includes(tag);
  const solver = S.ais.filter((a) => has(a, '[풀이 담당]'));
  const s1 = solver.length ? solver : S.ais.slice(0, 1);
  const checkers = S.ais.filter((a) => has(a, '[검산 담당]'));
  const c1 = checkers.length ? checkers : S.ais.filter((a) => !s1.includes(a));
  const writer = S.ais.filter((a) => has(a, '[리포트 담당]'));
  const at = (list) => list.map((a) => '@' + a.ai_name).join(' ');
  return { solver: at(s1), checkers: at(c1), writer: at(writer.length ? writer : S.ais.slice(0, 1)) };
}
const fillTeam = (text) => {
  const t = roleTeam();
  return text.replaceAll('{solver}', t.solver).replaceAll('{checkers}', t.checkers).replaceAll('{writer}', t.writer).replace(/^\s+/, '');
};

function renderSteps() {
  const el = document.getElementById('steps');
  // 방에 없는 AI를 부르는 버튼은 숨겨요 (예: 지피티가 없으면 GPT 검토 버튼 숨김)
  const steps = (tpl().steps || []).filter((s) => {
    if (s.needs === 'checkers' && !roleTeam().checkers) return false;
    const m = s.text.match(/^@(\S+)/);
    return !m || m[1] === '모두' || !!aiByName(m[1]);
  });
  el.innerHTML = steps.map((s, i) => `<button class="step-btn ${s.optional ? 'optional' : ''}" data-i="${i}">${esc(s.label)}</button>`).join('');
  el.querySelectorAll('.step-btn').forEach((b) => (b.onclick = () => useStep(steps[+b.dataset.i])));
}

function useStep(step) {
  if (step.needsTopic && !S.room.current_topic) {
    toast('먼저 주제를 골라 주세요.');
    return openTopicModal();
  }
  const input = document.getElementById('input');
  const cur = input.value.trim();
  // 직접 쓰던 글이 있으면 그냥 덮어쓰지 않고 물어봐요 (버튼 글을 그대로 둔 경우는 바로 바꿔요)
  const fill = (x) => fillTeam(x.text.replaceAll('{topic}', S.room.current_topic || ''));
  const untouched = !cur || (tpl().steps || []).some((x) => fill(x).trim() === cur);
  if (!untouched && !confirm('입력칸에 쓰던 글이 있어요. 지우고 이 버튼 글로 바꿀까요?')) return;
  input.value = fill(step);
  // '풀이 맞춰보기'처럼 더 적을 게 없는 버튼은 바로 보내요
  if (step.autoSend) return send();
  autoGrow();
  input.focus();
  if (step.needsImage && !S.pendingImage) document.getElementById('file').click();
}

function renderMentionButtons() {
  const el = document.getElementById('mentions');
  const auto = S.ais.filter((a) => a.provider !== 'manual_gpt');
  el.innerHTML =
    S.ais.map((a) => `<button class="mention-btn" style="background:${esc(a.color)}" data-n="${esc(a.ai_name)}">@${esc(a.ai_name)}</button>`).join('') +
    (auto.length > 1 ? '<button class="mention-btn all" data-n="모두">@모두</button>' : '');
  el.querySelectorAll('.mention-btn').forEach((b) => (b.onclick = () => insertMention(b.dataset.n)));
}

function insertMention(name) {
  const input = document.getElementById('input');
  const tag = `@${name} `;
  const pos = input.selectionStart ?? input.value.length;
  input.value = input.value.slice(0, pos) + tag + input.value.slice(pos);
  input.focus();
  input.selectionStart = input.selectionEnd = pos + tag.length;
  autoGrow();
}

// ---------------------------------------------------------------------
// 메시지 그리기
// ---------------------------------------------------------------------
function renderMessages() {
  const el = document.getElementById('messages');
  el.innerHTML = '';
  if (!S.messages.length) {
    el.innerHTML = `<div class="empty">아직 대화가 없어요.<br>아래 작업 버튼을 누르거나 <b>@이름</b>으로 AI를 불러 보세요.</div>`;
    return;
  }
  S.messages.forEach((m) => el.appendChild(messageEl(m)));
  scrollDown(true);
}

function appendMessage(m) {
  const el = document.getElementById('messages');
  if (!el) return;
  el.querySelector('.empty')?.remove();
  const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 200;
  el.appendChild(messageEl(m));
  if (nearBottom || m.user_id === S.session.user.id) scrollDown();
  renderAiStrip();
}

function scrollDown(instant) {
  const el = document.getElementById('messages');
  if (!el) return;
  if (instant) el.style.scrollBehavior = 'auto';
  el.scrollTop = el.scrollHeight;
  if (instant) setTimeout(() => (el.style.scrollBehavior = ''), 50);
}

// AI가 수식을 LaTeX 코드($9 \\times 10$, $3^2$ 등)로 쓰면 보통 기호(9 × 10, 3²)로 바꿔서 보여 줘요.
// $…$ / $…$ / \\(…\\) / \\[…\\] 안쪽만 바꾸고, 코드 블록(```)은 건드리지 않아요.
const MATH_CMD = {
  times: '×', div: '÷', cdot: '·', pm: '±', mp: '∓', le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠',
  approx: '≈', angle: '∠', triangle: '△', square: '□', perp: '⊥', parallel: '//', sim: '∽', cong: '≡', equiv: '≡',
  circ: '°', degree: '°', pi: 'π', theta: 'θ', alpha: 'α', beta: 'β', gamma: 'γ', infty: '∞', therefore: '∴',
  because: '∵', rightarrow: '→', Rightarrow: '⇒', to: '→', leftrightarrow: '↔', Leftrightarrow: '⇔', cdots: '⋯',
  ldots: '…', dots: '…', in: '∈', notin: '∉', subset: '⊂', cup: '∪', cap: '∩', emptyset: '∅', lt: '<', gt: '>',
};
const SUP = { 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹', '+': '⁺', '-': '⁻', n: 'ⁿ', '(': '⁽', ')': '⁾' };
const SUB = { 0: '₀', 1: '₁', 2: '₂', 3: '₃', 4: '₄', 5: '₅', 6: '₆', 7: '₇', 8: '₈', 9: '₉', '+': '₊', '-': '₋', n: 'ₙ' };
function mathToPlain(t) {
  let x = t;
  const group = '\\{((?:[^{}]|\\{[^{}]*\\})*)\\}';
  const wrap = (v) => (/^[\w.]+$/.test(v.trim()) ? v.trim() : `(${v.trim()})`);
  for (let i = 0; i < 3; i++) {
    x = x
      .replace(new RegExp('\\\\[dt]?frac' + group + group, 'g'), (_, a, b) => `${wrap(a)}/${wrap(b)}`)
      .replace(new RegExp('\\\\sqrt' + group, 'g'), (_, a) => '√' + wrap(a))
      .replace(new RegExp('\\\\(?:overline|bar)' + group, 'g'), (_, a) => [...a.trim()].map((c) => c + '\u0305').join(''))
      .replace(new RegExp('\\\\(?:text|mathrm|mathbf|textbf|operatorname)' + group, 'g'), (_, a) => a);
  }
  x = x
    .replace(/\^\{?\\circ\}?/g, '°')
    .replace(/\\left|\\right/g, '')
    .replace(/\\[{}]/g, (m) => m[1])
    .replace(/\\[,;:! ]|\\q?quad/g, ' ')
    .replace(/\\([A-Za-z]+)/g, (m, name) => MATH_CMD[name] ?? m)
    .replace(/\^\{([^{}]*)\}|\^(\S)/g, (m, a, b) => {
      const v = a ?? b;
      return [...v].every((c) => SUP[c]) ? [...v].map((c) => SUP[c]).join('') : '^(' + v + ')';
    })
    .replace(/_\{([^{}]*)\}|_([0-9n])/g, (m, a, b) => {
      const v = a ?? b;
      return [...v].every((c) => SUB[c]) ? [...v].map((c) => SUB[c]).join('') : '_' + v;
    })
    .replace(/[{}]/g, '')
    .replace(/([∠△]) +/g, '$1');
  return x;
}
function plainMath(text) {
  return String(text)
    .split(/(```[\s\S]*?```)/)
    .map((part, i) =>
      i % 2
        ? part
        : part
            .replace(/\$\$([\s\S]+?)\$\$/g, (_, a) => mathToPlain(a))
            .replace(/\\\[([\s\S]+?)\\\]/g, (_, a) => mathToPlain(a))
            .replace(/\\\(([\s\S]+?)\\\)/g, (_, a) => mathToPlain(a))
            .replace(/\$([^$\n]+?)\$/g, (m, a) => (/[\\^_{}=+×]|^[A-Za-z0-9 ]+$/.test(a) ? mathToPlain(a) : m)),
    )
    .join('');
}

function messageEl(m) {
  const mine = m.sender_type === 'human' && m.user_id === S.session.user.id;
  const ai = m.sender_type === 'ai' ? aiByName(m.sender_name) : null;
  const kind = m.sender_type === 'system' ? 'system' : m.sender_type === 'ai' ? 'ai' : 'human';
  const time = new Date(m.created_at).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const wrap = h(`<div class="msg ${kind} ${mine ? 'me' : ''}" data-msg="${m.id}"></div>`);
  if (kind !== 'system' && !mine) {
    const color = ai?.color || '#7c8a9a';
    wrap.appendChild(
      h(`<div class="who">${kind === 'ai' ? `<span class="tag" style="background:${esc(color)}">${esc(m.sender_name)}</span>` : `<span class="ptag">👤 ${esc(m.sender_name)}</span>`}</div>`),
    );
  }
  const bubble = h('<div class="bubble"></div>');
  if (ai) bubble.style.setProperty('--ai-color', ai.color);
  if (m.image_path) {
    const img = h(`<img class="attached" alt="사진 #${m.id}" loading="lazy">`);
    signedUrl(m.image_path).then((u) => u && (img.src = u));
    // 링크가 만료돼서 안 열리면 새 링크로 한 번 더 시도해요
    img.onerror = () => {
      if (img.dataset.retried) return;
      img.dataset.retried = '1';
      signedUrl(m.image_path, true).then((u) => u && (img.src = u));
    };
    img.onclick = () => img.src && openImageViewer(img.src, m);
    bubble.appendChild(img);
    bubble.appendChild(h(`<div class="img-no">사진 #${m.id}</div>`));
  }
  if (kind === 'ai') {
    const body = h('<div></div>');
    body.innerHTML = window.DOMPurify.sanitize(window.marked.parse(plainMath(m.content || '')));
    enhanceCode(body);
    body.querySelectorAll('a').forEach((a) => {
      a.target = '_blank';
      a.rel = 'noopener';
    });
    bubble.appendChild(body);
  } else {
    bubble.appendChild(document.createTextNode(m.content || ''));
  }
  wrap.appendChild(bubble);

  if (kind !== 'system') {
    const meta = h(`<div class="meta"><span>${time}<span class="msg-no">#${m.id}</span></span></div>`);
    const copyBtn = h('<button>복사</button>');
    copyBtn.onclick = () => copyText(kind === 'ai' ? plainMath(m.content) : m.content);
    meta.appendChild(copyBtn);
    // 주제 보관함이 있는 방: AI가 번호 목록으로 주제를 추천했으면 골라서 🗂️ 에 담을 수 있어요 (누르면 고르는 창만 떠요)
    if (kind === 'ai' && tpl().usesTopics && /주제/.test(m.content || '') && extractTopics(m.content).length) {
      const keep = h('<button>🗂️ 담기</button>');
      keep.onclick = () => openTopicPickModal(m);
      meta.appendChild(keep);
    }
    // 다른 AI가 ChatGPT(수동)를 불렀으면 '묻기' 버튼을 보여 줘요
    for (const n of m.mentions || []) {
      if (aiByName(n)?.provider === 'manual_gpt' && m.sender_type === 'ai') {
        const ask = h(`<button>👉 ${esc(n)}에게 묻기</button>`);
        ask.onclick = () => openGptModal(m, n);
        meta.appendChild(ask);
      }
    }
    if (kind === 'ai' && aiByName('지피티')?.provider === 'manual_gpt' && m.sender_name !== '지피티') {
      const gptBtn = h('<button>GPT에게 검토</button>');
      gptBtn.onclick = () => {
        const input = document.getElementById('input');
        input.value = `@지피티 위 ${m.sender_name}의 답(#${m.id})을 검토해 주세요. 틀리거나 빠진 부분이 있으면 번호를 매겨 짚어 주세요.`;
        autoGrow();
        input.focus();
      };
      meta.appendChild(gptBtn);
    }
    if (isOwner()) {
      const del = h('<button>삭제</button>');
      del.onclick = async () => {
        if (!confirm(m.image_path ? '이 메시지와 사진을 지울까요? 사진 파일도 저장소에서 지워져요.' : '이 메시지를 지울까요?')) return;
        const { error } = await sb.from('messages').delete().eq('id', m.id);
        if (error) toast('지우지 못했어요: ' + error.message);
        else {
          if (m.image_path) {
            const r = await sb.storage.from('room-images').remove([m.image_path]);
            if (r.error) toast('메시지는 지웠는데 사진 파일은 못 지웠어요: ' + r.error.message, 5000);
          }
          S.messages = S.messages.filter((x) => x.id !== m.id);
          wrap.remove();
        }
      };
      meta.appendChild(del);
    }
    wrap.appendChild(meta);
  }
  return wrap;
}

// 코드 덩어리에 복사 버튼 붙이기. ```html 은 서식째 복사(네이버 붙여넣기용)
function enhanceCode(root) {
  root.querySelectorAll('pre > code').forEach((code) => {
    const pre = code.parentElement;
    const lang = ((code.className || '').match(/language-([\w-]+)/) || [])[1] || '';
    const raw = code.textContent;
    if (raw.length > 600) pre.classList.add('long');
    const tools = h('<div class="code-tools"></div>');
    const label = { title: '제목', html: '본문', tags: '태그' }[lang];
    if (label) tools.appendChild(h(`<span class="label">${label}</span>`));
    if (lang === 'html') {
      const rich = h('<button class="btn small">네이버에 붙여넣기용 복사</button>');
      rich.onclick = () => copyRich(raw);
      const prev = h('<button class="btn ghost small">미리보기</button>');
      let box = null;
      prev.onclick = () => {
        if (box) {
          box.remove();
          box = null;
          return;
        }
        box = h('<div class="html-preview"></div>');
        box.innerHTML = window.DOMPurify.sanitize(raw);
        tools.after(box);
      };
      const plain = h('<button class="btn ghost small">코드로 복사</button>');
      plain.onclick = () => copyText(raw);
      tools.append(rich, prev, plain);
    } else {
      const b = h(`<button class="btn small">${label ? label + ' 복사' : '복사'}</button>`);
      b.onclick = () => copyText(raw.trim());
      tools.appendChild(b);
    }
    pre.after(tools);
  });
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('복사했어요');
  } catch {
    fallbackCopy(text);
  }
}

async function copyRich(html) {
  const clean = window.DOMPurify.sanitize(html);
  try {
    const tmp = document.createElement('div');
    tmp.innerHTML = clean;
    await navigator.clipboard.write([
      new ClipboardItem({
        'text/html': new Blob([clean], { type: 'text/html' }),
        'text/plain': new Blob([tmp.innerText], { type: 'text/plain' }),
      }),
    ]);
    toast('서식째 복사했어요. 네이버 에디터 본문에 붙여넣으세요.');
  } catch {
    // 서식 복사가 안 되는 브라우저: 화면에 그려서 선택 복사
    const box = document.createElement('div');
    box.innerHTML = clean;
    box.style.position = 'fixed';
    box.style.left = '-9999px';
    document.body.appendChild(box);
    const range = document.createRange();
    range.selectNodeContents(box);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.execCommand('copy');
    sel.removeAllRanges();
    box.remove();
    toast('복사했어요');
  }
}

function fallbackCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  document.body.appendChild(ta);
  ta.select();
  document.execCommand('copy');
  ta.remove();
  toast('복사했어요');
}

// 사진 크게 보기 + 내려받기
function openImageViewer(url, m) {
  $modalRoot.innerHTML = `<div class="modal-back img-viewer">
    <div class="img-viewer-box">
      <img src="${esc(url)}" alt="사진 #${m.id}">
      <div class="row wrap" style="justify-content:center;margin-top:10px">
        <button class="btn small" id="img-down">내려받기</button>
        <button class="btn ghost small" id="img-ref">이 사진 번호로 부르기</button>
        <button class="btn ghost small" id="img-close">닫기</button>
      </div>
    </div></div>`;
  const back = $modalRoot.firstElementChild;
  back.onclick = (e) => e.target === back && closeModal();
  document.getElementById('img-close').onclick = closeModal;
  document.getElementById('img-ref').onclick = () => {
    const input = document.getElementById('input');
    input.value = (input.value ? input.value + ' ' : '') + `사진 #${m.id} `;
    closeModal();
    input.focus();
  };
  document.getElementById('img-down').onclick = async () => {
    try {
      const blob = await (await fetch(url)).blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${(S.room?.name || 'room').replace(/[\\/:*?"<>|]/g, '_')}_사진${m.id}.${blob.type.includes('png') ? 'png' : 'jpg'}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } catch {
      window.open(url, '_blank');
    }
  };
}

// 사진 보기 링크는 1시간만 열려요. 그래서 50분까지만 다시 쓰고, 그 뒤에는 새로 받아요.
// (예전에는 창을 열어 둔 동안 계속 같은 링크를 써서, 컴퓨터에서 오래 열어 두면 사진이 안 보였어요)
const IMAGE_URL_TTL_MS = 50 * 60000;
async function signedUrl(path, fresh = false) {
  const hit = S.imageUrls.get(path);
  if (!fresh && hit && Date.now() - hit.at < IMAGE_URL_TTL_MS) return hit.url;
  const { data } = await sb.storage.from('room-images').createSignedUrl(path, 3600);
  const u = data?.signedUrl || null;
  if (u) S.imageUrls.set(path, { url: u, at: Date.now() });
  return u;
}

// ---------------------------------------------------------------------
// 보내기
// ---------------------------------------------------------------------
function setPendingImage(file) {
  S.pendingImage = file;
  const url = URL.createObjectURL(file);
  const el = document.getElementById('attach-preview');
  el.innerHTML = `<div class="attach-preview"><img src="${url}" alt=""><span>사진 1장 첨부됨</span><button class="btn ghost small" id="unattach">빼기</button></div>`;
  document.getElementById('unattach').onclick = () => {
    S.pendingImage = null;
    el.innerHTML = '';
  };
}

async function shrinkImage(file, max = 1600) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  return await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85));
}

let sending = false;
async function send() {
  if (sending) return;
  const input = document.getElementById('input');
  let text = input.value.trim();
  if (!text && !S.pendingImage) return;
  // 문제풀이방: 사진만 올리고 아무도 안 부르면 '문제 풀이'(1차)로 보내요
  const firstStep = (tpl().steps || [])[0];
  if (S.room.template === 'solve' && S.pendingImage && firstStep && !parseMentions(text, aiNames()).length) {
    text = (fillTeam(firstStep.text) + (text ? '\n\n' + text : '')).trim();
  }
  sending = true;
  document.getElementById('send').disabled = true;
  try {
    let image_path = null;
    if (S.pendingImage) {
      const blob = await shrinkImage(S.pendingImage);
      image_path = `${S.room.id}/${crypto.randomUUID()}.jpg`;
      const { error } = await sb.storage.from('room-images').upload(image_path, blob, { contentType: 'image/jpeg' });
      if (error) throw new Error('사진을 올리지 못했어요: ' + error.message);
    }
    let mentions = parseMentions(text, aiNames());
    // "퇴근"만 말해도 모든 AI가 짧게 인사하고 물러가요
    if (!mentions.length && isOffDuty(text)) mentions = aiNames();
    const { data: msg, error } = await sb
      .from('messages')
      .insert({ room_id: S.room.id, sender_type: 'human', sender_name: myName(), content: text || '(사진)', mentions, image_path })
      .select()
      .single();
    if (error) throw new Error('보내지 못했어요: ' + error.message);
    input.value = '';
    autoGrow();
    S.pendingImage = null;
    document.getElementById('attach-preview').innerHTML = '';
    if (!S.messages.some((m) => m.id === msg.id)) {
      S.messages.push(msg);
      appendMessage(msg);
    }
    dispatchToAis(msg);
  } catch (e) {
    toast(e.message, 4000);
  } finally {
    sending = false;
    document.getElementById('send').disabled = false;
  }
}

// 부른 AI 깨우기: API AI 는 바로 부르고, Claude Code 연결 AI 는 연결 프로그램이 읽어 가요
// 외부 AI가 이 시간 안에 방을 확인했으면 '출근 중'으로 봐요 (대기 중에는 30초마다 확인해요)
const ON_DUTY_MS = 3 * 60000;
function dispatchToAis(msg) {
  const sleepers = [];
  for (const name of msg.mentions || []) {
    const ai = aiByName(name);
    if (!ai) continue;
    if (ai.provider === 'gemini_api' || ai.provider === 'claude_api' || ai.provider === 'openai_api') {
      sb.functions.invoke('ai-reply', { body: { message_id: msg.id, ai_name: name } }).then(async ({ data, error }) => {
        if (error) toast(`${name} 부르기 실패: ${(await readFnError(error)) || ''}`, 5000);
        else if (data?.error) toast(`${name}: ${data.error}`, 5000);
      });
    } else if (ai.provider === 'manual_gpt') {
      openGptModal(msg, name);
    } else if (ai.provider === 'chat_connector' || ai.provider === 'claude_code_bridge' || ai.provider === 'agent_link') {
      sleepers.push(name);
    }
  }
  if (sleepers.length) remindToWake(sleepers);
}

// 이미 출근해서 방을 지켜보는 AI에게는 "출근해" 안내를 띄우지 않아요
async function remindToWake(names) {
  for (const t of await fetchAgentSeen()) S.agentSeen[t.ai_name] = t.last_used;
  const asleep = names.filter((n) => {
    const seen = S.agentSeen[n];
    return !seen || Date.now() - new Date(seen).getTime() > ON_DUTY_MS;
  });
  if (!asleep.length) return;
  const apps = [...new Set(asleep.map((n) => appLinkFor(n).label))].join('·');
  toast(`${asleep.join('·')}에게 요청했어요. ${apps}에서 "출근해"라고 말해 주세요. (위쪽 칩을 누르면 바로 열려요)`, 4000);
}

// ---------------------------------------------------------------------
// ChatGPT 복사·붙여넣기 다리
// ---------------------------------------------------------------------
function openGptModal(trigger, name) {
  const { system, user } = buildPrompt({
    room: S.room,
    ais: S.ais,
    members: S.members.map((m) => m.display_name),
    history: S.messages.filter((m) => m.id <= trigger.id),
    topics: tpl().usesTopics ? S.topics : [],
    trigger,
    self: name,
    searchAvailable: true,
  });
  const prompt = `${system}\n\n${user}`;
  const m = modal(`
    <h2>${esc(name)}에게 묻기</h2>
    <p class="muted">ChatGPT 무료 버전은 방에 직접 못 들어와서, 복사해서 물어보고 답을 붙여넣는 방식이에요.</p>
    <div class="actions" style="justify-content:flex-start;margin-top:0">
      <button class="btn" id="gpt-copy">1. 질문 복사하고 ChatGPT 열기</button>
    </div>
    <details style="margin:8px 0"><summary class="muted">복사될 내용 보기</summary><textarea class="mono" readonly>${esc(prompt)}</textarea></details>
    <label class="field"><span>2. ChatGPT 답을 여기에 붙여넣기</span><textarea id="gpt-answer" style="min-height:160px"></textarea></label>
    <div class="actions">
      <button class="btn ghost" data-close>나중에</button>
      <button class="btn" id="gpt-post">3. 방에 올리기</button>
    </div>`);
  m.querySelector('#gpt-copy').onclick = async () => {
    await copyText(prompt);
    window.open('https://chatgpt.com/', '_blank', 'noopener');
  };
  m.querySelector('#gpt-post').onclick = async () => {
    const answer = m.querySelector('#gpt-answer').value.trim();
    if (!answer) return toast('답을 붙여넣어 주세요.');
    const mentions = parseMentions(answer, aiNames(), name);
    const { data: msg, error } = await sb
      .from('messages')
      .insert({ room_id: S.room.id, sender_type: 'ai', sender_name: name, content: answer, mentions })
      .select()
      .single();
    if (error) return toast('올리지 못했어요: ' + error.message);
    closeModal();
    if (!S.messages.some((x) => x.id === msg.id)) {
      S.messages.push(msg);
      appendMessage(msg);
    }
    dispatchToAis(msg);
  };
}

// ---------------------------------------------------------------------
// 모달 공통
// ---------------------------------------------------------------------
function modal(inner, id = '') {
  $modalRoot.innerHTML = `<div class="modal-back"><div class="modal" ${id ? `id="${id}"` : ''}>${inner}</div></div>`;
  const back = $modalRoot.firstElementChild;
  back.addEventListener('click', (e) => {
    if (e.target === back || e.target.hasAttribute('data-close')) closeModal();
  });
  return back.firstElementChild;
}
function closeModal() {
  $modalRoot.innerHTML = '';
}

// ---------------------------------------------------------------------
// 새 방 만들기
// ---------------------------------------------------------------------
function openNewRoomModal() {
  toggleNav(false);
  const m = modal(`
    <h2>새 방 만들기</h2>
    <label class="field"><span>방 이름</span><input id="room-name" placeholder="예: 블로그 작업방"></label>
    <div class="template-pick">
      ${Object.entries(TEMPLATES)
        .filter(([, t]) => !t.hidden)
        .map(
          ([k, t], i) => `<label><input type="radio" name="tpl" value="${k}" ${i === 0 ? 'checked' : ''}>
            <div><b>${esc(t.label)}</b><div class="muted">${esc(t.desc)}</div></div></label>`,
        )
        .join('')}
    </div>
    <div id="ai-pick" hidden>
      <p class="muted" style="margin:12px 0 6px">함께할 AI를 눌러 고르세요. (다시 누르면 선택 취소)</p>
      <div class="row wrap">${AI_PRESETS.map((p, i) => `<button type="button" class="btn ghost small ai-toggle" data-i="${i}" style="--c:${p.color}">${esc(p.name)}</button>`).join('')}</div>
      <div class="note" id="agent-note" hidden>⚠️ 이 방에 올라온 글은 이 AI의 회사 서버로도 전달돼요. 개인적인 이야기가 오가는 방에는 넣지 마세요. 외부 에이전트 전용 방을 따로 만드는 걸 추천해요.</div>
    </div>
    <div class="note" id="tpl-note" hidden>📷 학습지 사진에 <b>학생 이름</b>이 보이면 잘라내고 올려 주세요. 피클·뮤즈 같은 외부 AI는 그 앱에서 <b>"출근해"</b>라고 해야(또는 정해 둔 간격마다) 답을 올려요. 제미나이는 바로 답해요.<br>풀이 담당은 피클(없으면 처음 고른 AI)이에요. 방 설정에서 역할을 바꿀 수 있어요.</div>
    <div class="actions"><button class="btn ghost" data-close>취소</button><button class="btn" id="create">만들기</button></div>`);
  const note = m.querySelector('#tpl-note');
  const pickBox = m.querySelector('#ai-pick');
  const picked = new Set();
  const paintPicks = () => {
    m.querySelectorAll('.ai-toggle').forEach((b) => b.classList.toggle('on', picked.has(+b.dataset.i)));
    m.querySelector('#agent-note').hidden = ![...picked].some((j) => AI_PRESETS[j].provider === 'agent_link');
  };
  const syncTpl = () => {
    const key = m.querySelector('input[name=tpl]:checked').value;
    const t = TEMPLATES[key];
    note.hidden = key !== 'solve';
    pickBox.hidden = !t.pickAis;
    // 방 종류마다 기본으로 골라 둔 AI (다시 눌러 빼거나 더할 수 있어요)
    picked.clear();
    (t.defaultPick || []).forEach((n) => {
      const i = AI_PRESETS.findIndex((p) => p.name === n);
      if (i >= 0) picked.add(i);
    });
    paintPicks();
  };
  m.querySelectorAll('input[name=tpl]').forEach((r) => (r.onchange = syncTpl));
  syncTpl();
  m.querySelectorAll('.ai-toggle').forEach((b) => {
    b.onclick = () => {
      const i = +b.dataset.i;
      picked.has(i) ? picked.delete(i) : picked.add(i);
      paintPicks();
    };
  });
  m.querySelector('#create').onclick = async () => {
    const key = m.querySelector('input[name=tpl]:checked').value;
    const t = TEMPLATES[key];
    const name = m.querySelector('#room-name').value.trim() || t.label;
    let ais = t.ais;
    if (t.pickAis) {
      const chosen = [...picked].sort((a, b) => a - b).map((j) => AI_PRESETS[j]);
      if (!chosen.length && t.defaultPick) return toast('함께할 AI를 하나 이상 골라 주세요.');
      const roles = t.assignRoles ? t.assignRoles(chosen.map((p) => p.name)) : [];
      ais = chosen.map((p, i) => ({
        ai_name: p.name,
        provider: p.provider,
        color: p.color,
        role_prompt: roles[i] || '프로젝트 팀원이에요. 맡은 일을 하고, 다른 팀원의 결과를 점검해요.',
      }));
    }
    const { data: room, error } = await sb
      .from('rooms')
      .insert({ name, template: key })
      .select()
      .single();
    if (error) return toast('방을 만들지 못했어요: ' + error.message);
    // 방 규칙은 방장만 읽을 수 있는 room_rules 표에 따로 저장해요
    const { error: e1 } = await sb.from('room_rules').insert({ room_id: room.id, instructions: t.instructions });
    if (e1) toast('방 규칙을 저장하지 못했어요: ' + e1.message);
    const { error: e2 } = !ais.length ? {} : await sb.from('room_ais').insert(ais.map((a, i) => ({ ...a, room_id: room.id, sort_order: i })));
    if (e2) toast('AI를 넣지 못했어요: ' + e2.message);
    closeModal();
    await loadRooms();
    openRoom(room.id);
  };
}

// ---------------------------------------------------------------------
// 주제 보관함
// ---------------------------------------------------------------------
function openTopicModal() {
  modal(
    `<h2>주제 보관함</h2>
    <label class="field"><span>주제 추가 (한 줄에 하나씩, 여러 줄 붙여넣기 가능)</span><textarea id="topic-add" placeholder="예:\n연말정산 미리보기 서비스\n청년미래적금 2차 신청"></textarea></label>
    <div class="actions" style="margin-top:0"><button class="btn small" id="topic-save">추가</button></div>
    <div id="topic-body"></div>
    <div class="actions"><button class="btn ghost" data-close>닫기</button></div>`,
    'topic-modal',
  );
  document.getElementById('topic-save').onclick = async () => {
    const lines = document.getElementById('topic-add').value.split('\n').map((s) => s.trim()).filter(Boolean);
    if (!lines.length) return;
    const { error } = await sb.from('topics').insert(lines.map((title) => ({ room_id: S.room.id, title })));
    if (error) return toast('추가하지 못했어요: ' + error.message);
    document.getElementById('topic-add').value = '';
    const { data } = await sb.from('topics').select('*').eq('room_id', S.room.id).order('id');
    S.topics = data || [];
    renderTopicModalBody();
  };
  renderTopicModalBody();
}

// AI 답에서 주제 후보 뽑기: "1. **주제** — 이유", "- 주제: 이유" 같은 목록 줄
function extractTopics(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^\s*(?:\d+[.)]|[-*•])\s+(.+)$/);
    if (!m) continue;
    let t = m[1].trim();
    const bold = t.match(/\*\*(.+?)\*\*/);
    if (bold) t = bold[1];
    else t = t.split(/\s+[—–-]\s+|:\s|\s\(/)[0];
    t = t.replace(/[*_`#]/g, '').replace(/^["'“‘]|["'”’]$/g, '').trim();
    if (t.length >= 2 && t.length <= 80 && !out.includes(t)) out.push(t);
  }
  return out.slice(0, 30);
}

// 추천된 주제 중 체크한 것만 🗂️ 에 '대기'로 담아요. 글자는 담기 전에 고칠 수 있어요.
function openTopicPickModal(m) {
  const have = new Set(S.topics.map((t) => t.title.trim()));
  const items = extractTopics(m.content);
  const box = modal(
    `<h2>🗂️ 주제 담기</h2>
    <p class="muted">담을 주제만 체크하세요. 글자를 눌러 고칠 수도 있어요. '대기' 상태로 들어가요.</p>
    <div class="topic-pick">${items
      .map((t, i) => {
        const dup = have.has(t);
        return `<label class="row" style="gap:8px;margin:6px 0">
          <input type="checkbox" data-i="${i}" ${dup ? 'disabled' : ''}>
          <input type="text" class="pick-text" data-i="${i}" value="${esc(t)}" style="flex:1" ${dup ? 'disabled' : ''}>
          ${dup ? '<span class="muted">이미 있음</span>' : ''}
        </label>`;
      })
      .join('')}</div>
    <div class="actions"><button class="btn ghost" data-close>닫기</button><button class="btn" id="pick-save">담기</button></div>`,
  );
  box.querySelector('#pick-save').onclick = async () => {
    const titles = [...box.querySelectorAll('input[type=checkbox]:checked')]
      .map((c) => box.querySelector(`.pick-text[data-i="${c.dataset.i}"]`).value.trim())
      .filter((t) => t && !have.has(t));
    if (!titles.length) return toast('담을 주제를 체크해 주세요.');
    const { error } = await sb.from('topics').insert(titles.map((title) => ({ room_id: S.room.id, title })));
    if (error) return toast('담지 못했어요: ' + error.message);
    const { data } = await sb.from('topics').select('*').eq('room_id', S.room.id).order('id');
    S.topics = data || [];
    closeModal();
    toast(`🗂️ 에 ${titles.length}개 담았어요.`);
  };
}

function renderTopicModalBody() {
  const el = document.getElementById('topic-body');
  if (!el) return;
  const order = { doing: 0, todo: 1, hold: 2, done: 3 };
  const list = [...S.topics].sort((a, b) => order[a.status] - order[b.status] || a.id - b.id);
  const badge = { todo: '대기', doing: '작업 중', hold: '보류', done: '완료' };
  el.innerHTML = list.length
    ? `<h3>목록 (${list.length})</h3><div class="topic-list">${list
        .map(
          (t) => `<div class="topic-item ${t.status}" data-id="${t.id}">
          <span class="badge">${badge[t.status]}</span><span class="t">${esc(t.title)}</span>
          ${t.status !== 'done' ? '<button class="btn small" data-a="start">이걸로 시작</button>' : ''}
          <select data-a="status" class="btn ghost small">
            ${['todo', 'doing', 'hold', 'done'].map((s) => `<option value="${s}" ${s === t.status ? 'selected' : ''}>${badge[s]}</option>`).join('')}
          </select>
          <button class="btn ghost small" data-a="del">✕</button></div>`,
        )
        .join('')}</div>`
    : '<p class="muted">아직 주제가 없어요.</p>';
  el.querySelectorAll('.topic-item').forEach((row) => {
    const id = +row.dataset.id;
    const t = S.topics.find((x) => x.id === id);
    row.querySelector('[data-a=start]')?.addEventListener('click', async () => {
      await sb.rpc('set_current_topic', { rid: S.room.id, topic: t.title });
      await sb.from('topics').update({ status: 'doing' }).eq('id', id);
      S.room.current_topic = t.title;
      renderTopicPill();
      closeModal();
      toast(`"${t.title}"로 시작해요. ② 자료수집 버튼을 눌러 보세요.`, 4000);
    });
    row.querySelector('[data-a=status]').onchange = async (e) => {
      await sb.from('topics').update({ status: e.target.value }).eq('id', id);
      t.status = e.target.value;
      renderTopicModalBody();
    };
    row.querySelector('[data-a=del]').onclick = async () => {
      await sb.from('topics').delete().eq('id', id);
      S.topics = S.topics.filter((x) => x.id !== id);
      renderTopicModalBody();
    };
  });
}

// ---------------------------------------------------------------------
// 방 설정
// ---------------------------------------------------------------------
async function openSettingsModal() {
  const owner = isOwner();
  // 방 규칙은 방장만 읽을 수 있어요 (초대받은 멤버에게는 데이터로도 안 보내요)
  let rules = '';
  if (owner) {
    const { data } = await sb.from('room_rules').select('instructions').eq('room_id', S.room.id).maybeSingle();
    rules = data ? data.instructions : S.room.instructions || '';
  }
  const me = S.members.find((x) => x.user_id === S.session.user.id);
  const others = S.members.filter((x) => x.user_id !== S.room.owner);
  const hasBridge = S.ais.some((a) => a.provider === 'claude_code_bridge');
  const connectorAis = S.ais.filter((a) => a.provider === 'chat_connector').map((a) => a.ai_name);

  const m = modal(`
    <h2>방 설정</h2>
    <label class="field"><span>이 방에서 내 이름</span><input id="my-name" value="${esc(me?.display_name || '')}" maxlength="20"></label>
    ${
      owner
        ? `
    <label class="field"><span>방 이름</span><input id="s-name" value="${esc(S.room.name)}"></label>
    <label class="field"><span>방 규칙 (모든 AI가 읽어요)</span><textarea id="s-rules" style="min-height:180px">${esc(rules)}</textarea></label>
    <label class="field"><span>사람 말 없이 AI끼리 이어서 말할 수 있는 횟수</span><input id="s-limit" type="number" min="1" max="20" value="${S.room.ai_chain_limit}"></label>

    <h3>AI 멤버</h3>
    <div id="ai-edit-list"></div>
    <button class="btn ghost small" id="add-ai">+ AI 추가</button>

    <h3>지인 초대</h3>
    ${
      hasBridge
        ? `<div class="note">이 방에는 <b>내 컴퓨터 Claude Code(구독)</b>로 연결된 AI가 있어서 초대할 수 없어요. 구독 계정은 다른 사람이 쓰게 할 수 없어요. 지인과 쓰려면 '도우미방'을 새로 만들어 주세요.</div>`
        : `${connectorAis.length ? `<div class="note">${esc(connectorAis.join(', '))}(AI 앱 연결)는 J님이 앱에서 "출근해"라고 할 때만 답해요. 지인이 혼자 언제든 쓰게 하려면 연결 방식을 'Claude API 키'로 바꿔 주세요. 구독 계정을 지인이 직접 쓰게 하는 건 약관상 안 돼요.</div>` : ''}
          <div id="invite-box"></div>
          <p class="muted">초대 링크는 <b>한 사람이 한 번만</b> 쓸 수 있어요. 누가 들어오면 링크가 사라지니, 다른 사람은 새 링크를 만들어 보내 주세요.</p>`
    }
    ${
      others.length
        ? `<h3>함께 있는 사람</h3>${others
            .map((p) => `<div class="row" style="margin-bottom:6px"><span style="flex:1">${esc(p.display_name)}</span><button class="btn danger small" data-kick="${p.user_id}">내보내기</button></div>`)
            .join('')}`
        : ''
    }
    <div class="actions">
      <button class="btn danger" id="del-room" style="margin-right:auto">방 삭제</button>
      <button class="btn ghost" data-close>취소</button>
      <button class="btn" id="save">저장</button>
    </div>`
        : `<div class="actions">
      <button class="btn danger" id="leave" style="margin-right:auto">방 나가기</button>
      <button class="btn ghost" data-close>취소</button>
      <button class="btn" id="save-me">저장</button>
    </div>`
    }`);

  const saveMyName = async () => {
    const v = m.querySelector('#my-name').value.trim();
    if (v && v !== me?.display_name) {
      await sb.from('room_members').update({ display_name: v }).eq('room_id', S.room.id).eq('user_id', S.session.user.id);
    }
  };

  if (!owner) {
    m.querySelector('#save-me').onclick = async () => {
      await saveMyName();
      closeModal();
      openRoom(S.room.id);
    };
    m.querySelector('#leave').onclick = async () => {
      if (!confirm('이 방에서 나갈까요?')) return;
      await sb.from('room_members').delete().eq('room_id', S.room.id).eq('user_id', S.session.user.id);
      closeModal();
      location.reload();
    };
    return;
  }

  const draft = S.ais.map((a) => ({ ...a, _orig: a.ai_name }));
  const listEl = m.querySelector('#ai-edit-list');
  const renderAis = () => {
    listEl.innerHTML = draft
      .map(
        (a, i) => `<div class="ai-edit" data-i="${i}">
        <div class="row"><input type="text" data-f="ai_name" value="${esc(a.ai_name)}" maxlength="12" style="padding:8px;border:1px solid var(--line);border-radius:8px">
          <input type="color" data-f="color" value="${esc(a.color)}"><button class="btn danger small" data-rm>빼기</button></div>
        <select data-f="provider">${PROVIDER_OPTIONS.filter((o) => !o.hidden || o.value === a.provider)
          .map((o) => `<option value="${o.value}" ${o.value === a.provider ? 'selected' : ''}>${esc(o.label)}</option>`)
          .join('')}</select>
        ${a.provider === 'agent_link' ? `<div class="note">⚠️ 이 방에 올라온 글은 이 AI의 회사 서버로도 전달돼요. 개인적인 이야기가 오가는 방에는 넣지 마세요. 외부 에이전트 전용 방을 따로 만드는 걸 추천해요.</div>` : ''}
        <textarea data-f="role_prompt" placeholder="이 AI의 역할">${esc(a.role_prompt)}</textarea>
      </div>`,
      )
      .join('');
    listEl.querySelectorAll('.ai-edit').forEach((row) => {
      const a = draft[+row.dataset.i];
      row.querySelectorAll('[data-f]').forEach((inp) => (inp.oninput = inp.onchange = () => (a[inp.dataset.f] = inp.value)));
      row.querySelector('[data-f=provider]').onchange = (e) => {
        a.provider = e.target.value;
        renderAis(); // 경고 문구를 보이거나 숨겨요
      };
      row.querySelector('[data-rm]').onclick = () => {
        draft.splice(+row.dataset.i, 1);
        renderAis();
      };
    });
  };
  renderAis();
  // '+ AI 추가' → 어떤 AI를 넣을지 고르기. 같은 AI를 또 고르면 '제미나이2'처럼 번호가 붙어요.
  const nextName = (base) => {
    const used = new Set(draft.map((a) => a.ai_name.trim()));
    if (!used.has(base)) return base;
    let n = 2;
    while (used.has(base + n)) n++;
    return base + n;
  };
  m.querySelector('#add-ai').onclick = (ev) => {
    const btn = ev.currentTarget;
    if (btn.nextElementSibling?.classList.contains('ai-pick')) return btn.nextElementSibling.remove();
    const pick = document.createElement('div');
    pick.className = 'row wrap ai-pick';
    pick.style.margin = '8px 0';
    pick.innerHTML =
      AI_PRESETS.map((p, i) => `<button class="btn ghost small" data-p="${i}">${esc(p.name)}</button>`).join('') +
      '<button class="btn ghost small" data-p="custom">직접 설정</button>';
    btn.after(pick);
    pick.querySelectorAll('[data-p]').forEach((b) => {
      b.onclick = () => {
        const p = AI_PRESETS[+b.dataset.p];
        draft.push(
          p
            ? { ai_name: nextName(p.name), provider: p.provider, color: p.color, role_prompt: '' }
            : { ai_name: nextName('새AI'), provider: 'gemini_api', color: '#8a6bd1', role_prompt: '' },
        );
        pick.remove();
        renderAis();
        if (p?.provider === 'agent_link') alert('이 방에 올라온 글은 이 AI의 회사 서버로도 전달돼요. 개인적인 이야기가 오가는 방에는 넣지 마세요. 외부 에이전트 전용 방을 따로 만드는 걸 추천해요.');
        toast(p ? `${draft[draft.length - 1].ai_name}을(를) 추가했어요. 역할을 적고 저장해 주세요.` : '이름과 연결 방식을 정하고 저장해 주세요.');
      };
    });
  };

  // 초대 링크 칸만 다시 그려요 (설정창 전체를 다시 열면 화면이 맨 위로 가고, 저장 안 한 수정도 사라져서)
  const renderInviteBox = () => {
    const box = m.querySelector('#invite-box');
    if (!box) return;
    const url = S.room.invite_code ? `${location.origin}${location.pathname}?join=${S.room.invite_code}` : '';
    box.innerHTML = `<div class="row wrap">
        <button class="btn small" data-inv="make">${url ? '새 초대 링크로 바꾸기' : '초대 링크 만들기'}</button>
        ${url ? '<button class="btn ghost small" data-inv="copy">링크 복사</button><button class="btn danger small" data-inv="stop">초대 끄기</button>' : ''}
      </div>
      ${url ? `<p class="muted" style="word-break:break-all">${esc(url)}</p>` : ''}`;
    box.querySelector('[data-inv=make]').onclick = async () => {
      const code = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
      const { error } = await sb.from('rooms').update({ invite_code: code }).eq('id', S.room.id);
      if (error) return toast('초대 링크를 만들지 못했어요: ' + error.message);
      S.room.invite_code = code;
      renderInviteBox();
      toast('초대 링크를 만들었어요. 링크 복사를 눌러 보내 주세요.');
    };
    const cp = box.querySelector('[data-inv=copy]');
    if (cp) cp.onclick = () => copyText(url);
    const st = box.querySelector('[data-inv=stop]');
    if (st)
      st.onclick = async () => {
        await sb.from('rooms').update({ invite_code: null }).eq('id', S.room.id);
        S.room.invite_code = null;
        renderInviteBox();
      };
  };
  renderInviteBox();
  m.querySelectorAll('[data-kick]').forEach((b) =>
    b.addEventListener('click', async () => {
      if (!confirm('이 사람을 방에서 내보낼까요?')) return;
      await sb.from('room_members').delete().eq('room_id', S.room.id).eq('user_id', b.dataset.kick);
      S.members = S.members.filter((x) => x.user_id !== b.dataset.kick);
      openSettingsModal();
    }),
  );

  m.querySelector('#del-room').onclick = async () => {
    if (!confirm('방과 대화 기록, 사진이 모두 지워져요. 삭제할까요?')) return;
    // 방을 지우기 전에 이 방의 사진 파일부터 지워요 (방이 없어지면 지울 권한도 사라져요)
    for (;;) {
      const { data: files } = await sb.storage.from('room-images').list(S.room.id, { limit: 100 });
      if (!files?.length) break;
      const r = await sb.storage.from('room-images').remove(files.map((f) => `${S.room.id}/${f.name}`));
      if (r.error) return toast('사진 파일을 지우지 못해서 방 삭제를 멈췄어요: ' + r.error.message, 5000);
    }
    const { error } = await sb.from('rooms').delete().eq('id', S.room.id);
    if (error) return toast('삭제하지 못했어요: ' + error.message);
    closeModal();
    localStorage.removeItem('lastRoom');
    location.reload();
  };

  m.querySelector('#save').onclick = async () => {
    const names = draft.map((a) => a.ai_name.trim());
    if (names.some((n) => !n) || new Set(names).size !== names.length) return toast('AI 이름은 비어 있거나 겹치면 안 돼요.');
    if (others.length && draft.some((a) => a.provider === 'claude_code_bridge')) {
      return toast('다른 사람이 있는 방에서는 "내 컴퓨터 Claude Code(구독)" 연결을 쓸 수 없어요.', 5000);
    }
    const newAgents = draft.filter((a) => a.provider === 'agent_link' && !S.ais.some((o) => o.ai_name === a.ai_name.trim() && o.provider === 'agent_link'));
    if (newAgents.length && !confirm(`${newAgents.map((a) => a.ai_name).join(', ')}: 이 방에 올라온 글은 이 AI의 회사 서버로도 전달돼요. 개인적인 이야기가 오가는 방에는 넣지 마세요. 외부 에이전트 전용 방을 따로 만드는 걸 추천해요.\n\n이 방에 넣을까요?`)) return;
    await saveMyName();
    const { error } = await sb
      .from('rooms')
      .update({
        name: m.querySelector('#s-name').value.trim() || S.room.name,
        ai_chain_limit: Math.max(1, Math.min(20, +m.querySelector('#s-limit').value || 6)),
      })
      .eq('id', S.room.id);
    if (error) return toast('저장하지 못했어요: ' + error.message);
    const r = await sb
      .from('room_rules')
      .upsert({ room_id: S.room.id, instructions: m.querySelector('#s-rules').value, updated_at: new Date().toISOString() });
    if (r.error) return toast('방 규칙을 저장하지 못했어요: ' + r.error.message);
    const del = await sb.from('room_ais').delete().eq('room_id', S.room.id);
    if (del.error) return toast('AI 설정을 저장하지 못했어요: ' + del.error.message);
    const ins = await sb.from('room_ais').insert(
      draft.map((a, i) => ({ room_id: S.room.id, ai_name: a.ai_name.trim(), provider: a.provider, color: a.color, role_prompt: a.role_prompt, sort_order: i })),
    );
    if (ins.error) return toast('AI 설정을 저장하지 못했어요: ' + ins.error.message);
    closeModal();
    await loadRooms();
    openRoom(S.room.id);
    toast('저장했어요');
  };
}

// ---------------------------------------------------------------------
// AI 앱 연결 주소 (Claude 앱 등에 커넥터로 등록하는 주소)
// ---------------------------------------------------------------------
async function openConnectorModal(selected = null) {
  toggleNav(false);
  const uid = S.session.user.id;
  const own = S.rooms.filter((r) => r.owner === uid).map((r) => r.id);
  let names = [];
  const agentNames = new Set(); // 외부 에이전트(피클·뮤즈)로 들어간 AI 이름
  if (own.length) {
    const { data } = await sb.from('room_ais').select('ai_name, room_id, provider').in('provider', ['chat_connector', 'claude_code_bridge', 'agent_link']);
    const mine = (data || []).filter((a) => own.includes(a.room_id));
    names = [...new Set(mine.map((a) => a.ai_name))];
    mine.forEach((a) => a.provider === 'agent_link' && agentNames.add(a.ai_name));
  }
  const { data: tokens } = await sb.from('connector_tokens').select('*');
  const byName = Object.fromEntries((tokens || []).map((t) => [t.ai_name, t]));
  names = [...new Set([...names, ...Object.keys(byName)])];
  const base = `${CFG.SUPABASE_URL.replace(/\/$/, '')}/functions/v1/room-mcp/`;
  const agentBase = `${CFG.SUPABASE_URL.replace(/\/$/, '')}/functions/v1/agent-api/`;
  const guideUrl = (t) => `${agentBase}${t.token}/guide`;
  const agentMsg = (n, t) =>
    `내가 만든 AI 팀방에 너를 '${n}'(이)라는 이름으로 초대하고 싶어. 설명서는 아래 주소에 있어. 읽고 연결한 다음, 내가 "출근해"라고 하면 방을 확인해서 너에게 온 요청에 답해 줘. 답을 올린 뒤에는 바로 끝내지 말고 설명서 3번처럼 대기 주소를 열어 기다렸다가, 이어지는 요청에도 답해 줘. (자동으로 확인하려면 5분 이상 간격으로 예약해 줘.)\n${guideUrl(t)}`;
  if (selected && !names.includes(selected)) selected = null;

  // 이름 버튼 목록
  const list = names.length
    ? `<div class="row wrap">${names
        .map((n) => `<button class="btn ${n === selected ? '' : 'ghost'} small" data-pick="${esc(n)}">${esc(n)}${byName[n] ? '' : ' ·주소 없음'}</button>`)
        .join('')}</div>`
    : '<p class="muted">앱이나 외부 에이전트로 연결하는 AI가 아직 없어요. 방 설정에서 AI를 넣으면 여기에 나와요.</p>';

  // 고른 AI의 버튼들
  let detail = '';
  if (selected) {
    const n = selected;
    const t = byName[n];
    const agent = agentNames.has(n);
    const link = appLinkFor(n);
    const seen = t?.last_used ? `마지막 확인: ${new Date(t.last_used).toLocaleString('ko-KR')}` : '아직 연결 안 됨';
    detail = `<div class="ai-edit" style="margin-top:12px">
      <div class="row"><b style="flex:1">${esc(n)}</b><span class="muted">${agent ? '외부 에이전트' : 'AI 앱 연결'}</span></div>
      ${
        !t
          ? `<div class="row" style="margin-top:8px"><button class="btn small" data-a="make">주소 만들기</button></div>`
          : `<div class="row wrap" style="margin-top:8px">
              ${
                agent
                  ? `<button class="btn small" data-a="copy-msg">대화 복사 (${esc(n)}에게 보낼 말)</button>
                     <button class="btn ghost small" data-a="copy-guide">링크 복사</button>`
                  : `<button class="btn small" data-a="copy">링크 복사</button>`
              }
              ${link.url ? `<button class="btn ghost small" data-a="open">${esc(link.label)} 열기</button>` : ''}
            </div>
            <p class="muted" style="margin:8px 0 0">${seen}</p>
            <details style="margin-top:8px"><summary class="muted">연결하는 법 · 주소 관리</summary>
              <p class="muted">${
                agent
                  ? `'대화 복사'를 누르고 ${esc(link.label)} 대화창에 붙여넣어 보내요. 설명서를 읽고 연결되면 위에 '마지막 확인' 시각이 떠요.`
                  : `컴퓨터의 claude.ai → 설정 → 커넥터 → 사용자 지정 커넥터 추가 → 이름 "AI 팀방", 링크 붙여넣기 → 로그인 없음 → 추가. 그다음 앱에서 "출근해".`
              }</p>
              <p class="muted">이 링크는 비밀번호와 같아요. 남에게 보내지 마세요.</p>
              <div class="row wrap"><button class="btn ghost small" data-a="renew">새 주소로 바꾸기</button>
              <button class="btn danger small" data-a="del">주소 없애기</button></div>
            </details>`
      }</div>`;
  }

  const m = modal(`
    <h2>AI 앱 연결 주소</h2>
    ${list}
    ${detail}
    <div class="actions"><button class="btn ghost" data-close>닫기</button></div>`);

  m.querySelectorAll('[data-pick]').forEach((b) => (b.onclick = () => openConnectorModal(b.dataset.pick)));
  if (!selected) return;
  const n = selected;
  const make = async () => {
    const token = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, '0')).join('');
    await sb.from('connector_tokens').delete().eq('ai_name', n).eq('owner', uid);
    const { error } = await sb.from('connector_tokens').insert({ token, ai_name: n });
    if (error) return toast('주소를 만들지 못했어요: ' + error.message);
    openConnectorModal(n);
  };
  const on = (a, f) => m.querySelector(`[data-a=${a}]`)?.addEventListener('click', f);
  on('make', make);
  on('renew', () => confirm('지금 주소는 더 이상 못 써요. 앱에도 새 주소로 다시 연결해야 해요. 바꿀까요?') && make());
  on('copy', () => copyText(base + byName[n].token));
  on('copy-guide', () => copyText(guideUrl(byName[n])));
  on('copy-msg', () => copyText(agentMsg(n, byName[n])));
  on('open', () => window.open(appLinkFor(n).url, '_blank', 'noopener'));
  on('del', async () => {
    if (!confirm('이 주소를 없앨까요? 그 앱에서 더 이상 방에 들어오지 못해요.')) return;
    await sb.from('connector_tokens').delete().eq('ai_name', n).eq('owner', uid);
    openConnectorModal(n);
  });
}

boot();
