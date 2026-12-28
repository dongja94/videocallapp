// 영상통화 웹 클라이언트 (브라우저와 PC 앱이 함께 쓴다)
//
// PC 앱(Electron)에서 열리면 window.desktop 으로 트레이/창/자동 실행 기능을 쓴다.
// 창을 닫아도 PC 앱은 트레이에서 계속 실행되므로 이 페이지의 WebSocket 이 살아 있어 전화와 메시지를 받는다.
'use strict';

const bridge = window.desktop || null; // PC 앱(preload.js)이 주입하는 기능
const PLATFORM = bridge ? 'desktop' : 'web';
const $ = (id) => document.getElementById(id);
const show = (el, on = true) => (typeof el === 'string' ? $(el) : el).classList.toggle('hidden', !on);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const S = {
  token: localStorage.getItem('token'),
  me: null, // {id, name, guest}
  ws: null,
  wsReady: false,
  retry: 0,
  iceServers: [],
  contacts: [],
  rooms: new Map(),
  messages: new Map(), // roomId -> [message]
  hasMore: new Map(),
  current: null,
  tab: localStorage.getItem('tab') || 'chats',
  search: '',
  ring: null,
  call: null, // {roomId, callType, video, startedAt, screen, chatOpen, unseen}
  local: null,
  peers: new Map(),
  pendingCode: null, // 회의 링크 코드 (로그인 후 들어갈 방)
  authMode: 'login',
  sso: { enabled: false }, // 서버의 Begent 계정(SSO) 설정 (/api/auth/config)
  link: null, // 처음 들어온 Begent 계정: {linkToken, profile}
};
window.S = S; // 디버깅용

// ====================================================================
// 공용: API, 토스트, 모달, 아바타, 시간
// ====================================================================
async function api(method, url, body) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { 'content-type': 'application/json', ...(S.token ? { authorization: 'Bearer ' + S.token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error('서버에 연결할 수 없습니다. 네트워크를 확인하세요');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(data.message || `요청 실패 (${res.status})`);
    e.code = data.error;
    e.status = res.status;
    if (res.status === 401 && S.token && !/^\/api\/(login|signup|auth\/)/.test(url)) onAuthFailed();
    throw e;
  }
  return data;
}

function toast(text, ms = 2600) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = text;
  $('toasts').append(t);
  setTimeout(() => t.remove(), ms);
}

/**
 * 모달 창. content: HTML 문자열. buttons: [{label, value, cls, left}]
 * onOpen(root, close) 에서 이벤트를 연결한다. 값으로 닫히면 그 값, 바깥을 누르면 null 로 끝난다.
 */
function modal({ title, content = '', buttons = [{ label: '닫기', value: null }], onOpen, dismissable = true }) {
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'modalBack';
    back.innerHTML = `<div class="modal" role="dialog">${title ? `<h3>${esc(title)}</h3>` : ''}<div class="mbody">${content}</div>
      <div class="btns">${buttons.map((b, i) => `<button data-i="${i}" class="${b.cls || ''} ${b.left ? 'left' : ''}">${esc(b.label)}</button>`).join('')}</div></div>`;
    let done = false;
    const close = (v) => {
      if (done) return;
      done = true;
      back.remove();
      document.removeEventListener('keydown', onKey);
      resolve(v);
    };
    const onKey = (e) => { if (e.key === 'Escape' && dismissable) close(null); };
    document.addEventListener('keydown', onKey);
    back.addEventListener('mousedown', (e) => { if (e.target === back && dismissable) close(null); });
    back.querySelectorAll('.btns button').forEach((btn) => {
      btn.onclick = async () => {
        const b = buttons[Number(btn.dataset.i)];
        if (b.onClick) {
          btn.disabled = true;
          try {
            const r = await b.onClick(back, close);
            if (r !== false) close(b.value);
          } catch (e) {
            const err = back.querySelector('.error');
            if (err) err.textContent = e.message;
            else toast(e.message);
          } finally {
            btn.disabled = false;
          }
        } else close(b.value);
      };
    });
    $('modalRoot').append(back);
    onOpen?.(back, close);
    back.querySelector('input:not([type=checkbox]), textarea')?.focus();
  });
}

const confirmBox = (title, text, okLabel = '확인', danger = false) =>
  modal({ title, content: `<div>${esc(text)}</div>`, buttons: [{ label: '취소', value: false }, { label: okLabel, value: true, cls: danger ? 'red' : 'primary' }] });

const AVATAR_COLORS = ['#3B6EF5', '#2E9D4F', '#D9822B', '#9B51E0', '#D93838', '#16A2B8'];
function hashCode(s) {
  let h = 0;
  for (const ch of String(s)) h = (Math.imul(31, h) + ch.charCodeAt(0)) | 0;
  return h;
}
function avatar(name, { size = '', online = null, group = false } = {}) {
  const color = AVATAR_COLORS[((hashCode(name) % 6) + 6) % 6];
  const text = group ? '👥' : esc(String(name || '?').slice(0, 1).toUpperCase());
  const dot = online === null ? '' : `<i class="on ${online ? 'yes' : ''}"></i>`;
  return `<span class="avatar ${size}" style="background:${color}">${text}${dot}</span>`;
}

function fmtTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit' });
}
function fmtListTime(ts) {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return fmtTime(ts);
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return '어제';
  return d.getFullYear() === now.getFullYear() ? `${d.getMonth() + 1}월 ${d.getDate()}일` : `${d.getFullYear()}.${d.getMonth() + 1}.${d.getDate()}`;
}
function fmtDate(ts) {
  return new Date(ts).toLocaleDateString('ko-KR', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
}
function fmtDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
/** 메시지 본문: 링크를 누를 수 있게 */
function linkify(text) {
  return esc(text).replace(/https?:\/\/[^\s<]+/g, (u) => `<a href="${u}" target="_blank" rel="noopener">${u}</a>`);
}

const meetingUrl = (code) => `${location.origin}/m/${code}`;
const contactName = (id, fallback) => S.contacts.find((c) => c.id === id)?.alias || fallback;
const isForeground = () => document.visibilityState === 'visible' && document.hasFocus();

/** 링크/코드 문자열에서 회의 코드를 꺼낸다 */
function parseCode(text) {
  const m = String(text || '').trim().toLowerCase().match(/([a-z]{3}-[a-z]{4}-[a-z]{3})/);
  return m ? m[1] : null;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  toast('복사했습니다');
}

// ====================================================================
// 화면 전환: 로그인 / 회의 참여 / 메인
// ====================================================================
function showScreen(name) {
  for (const id of ['auth', 'join', 'link', 'app']) show(id, id === name);
}

function setAuthMode(mode) {
  S.authMode = mode;
  $('tabLogin').classList.toggle('on', mode === 'login');
  $('tabSignup').classList.toggle('on', mode === 'signup');
  show('authName', mode === 'signup');
  $('authSubmit').textContent = mode === 'login' ? '로그인' : '회원가입';
  $('authPw').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  $('authMsg').textContent = '';
}
$('tabLogin').onclick = () => setAuthMode('login');
$('tabSignup').onclick = () => setAuthMode('signup');
$('authForm').onsubmit = async (e) => {
  e.preventDefault();
  $('authSubmit').disabled = true;
  try {
    const path = S.authMode === 'login' ? '/api/login' : '/api/signup';
    const data = await api('POST', path, { userId: $('authId').value.trim(), password: $('authPw').value, name: $('authName').value.trim() });
    setToken(data.token);
    $('authPw').value = '';
    connect();
  } catch (err) {
    $('authMsg').textContent = err.message;
  } finally {
    $('authSubmit').disabled = false;
  }
};
$('authBackToJoin').onclick = () => showJoin();

function setToken(token) {
  S.token = token;
  if (token) localStorage.setItem('token', token);
  else localStorage.removeItem('token');
}

function showAuth(message = '') {
  showScreen('auth');
  show('ssoBox', S.sso.enabled);
  show('localBox', !S.sso.enabled);
  $('authMsg').textContent = message;
  show('authBackToJoin', !!S.pendingCode);
  setTimeout(() => (S.sso.enabled ? $('ssoLoginBtn') : $('authId')).focus(), 0);
}

// ---- Begent 계정(SSO) 로그인 ----
// 웹/PC 앱: /auth/sso/start → SSO 로그인 화면 → /auth/sso/callback → 돌아온 페이지의 #sso=<1회용 코드> 로 토큰을 받는다
$('ssoLoginBtn').onclick = () => {
  // 예전 PC 앱은 다른 사이트로 이동하면 브라우저로 열어 버려서 로그인을 마칠 수 없다
  if (bridge && !bridge.ssoInApp) {
    $('authMsg').textContent = 'PC 앱을 새 버전으로 업데이트해야 로그인할 수 있습니다. Begent Store 에서 영상통화 PC 앱을 다시 받아 설치하세요';
    return;
  }
  const back = S.pendingCode ? `/m/${S.pendingCode}` : '/';
  location.href = `/auth/sso/start?return=${encodeURIComponent(back)}`;
};

/** SSO 로그인 결과 처리: 바로 로그인되거나, 처음이면 계정 연결 화면 */
function onSsoResult(data) {
  if (data.token) {
    S.link = null;
    setToken(data.token);
    showScreen('app');
    setConn('서버에 연결하는 중...', false);
    connect();
    return;
  }
  S.link = { linkToken: data.linkToken, profile: data.profile || {} };
  showLink();
}

function showLink() {
  const p = S.link.profile;
  showScreen('link');
  $('linkTitle').textContent = p.name ? `${p.name}님, 환영합니다` : '환영합니다';
  $('linkNewInfo').textContent = p.username ? `아이디 @${p.username} 로 새로 만듭니다 (이미 있으면 숫자가 붙습니다)` : '';
  $('linkMsg').textContent = '';
  $('linkId').value = '';
  $('linkPw').value = '';
  setTimeout(() => $('linkId').focus(), 0);
}

async function linkAccount(body, button) {
  button.disabled = true;
  $('linkMsg').textContent = '';
  try {
    const data = await api('POST', '/api/auth/sso/link', { linkToken: S.link.linkToken, ...body });
    $('linkPw').value = '';
    onSsoResult(data);
  } catch (err) {
    if (err.code === 'bad_link_token') { S.link = null; showAuth(err.message); return; }
    $('linkMsg').textContent = err.message;
  } finally {
    button.disabled = false;
  }
}
$('linkForm').onsubmit = (e) => {
  e.preventDefault();
  linkAccount({ mode: 'existing', userId: $('linkId').value.trim(), password: $('linkPw').value }, $('linkExistingBtn'));
};
$('linkNewBtn').onclick = () => linkAccount({ mode: 'new' }, $('linkNewBtn'));
$('linkCancel').onclick = () => { S.link = null; if (S.pendingCode) showJoin(); else showAuth(); };

async function showJoin() {
  showScreen('join');
  const code = S.pendingCode;
  $('joinMsg').textContent = '';
  $('joinTitle').textContent = '...';
  $('joinInfo').textContent = '';
  $('joinName').value = localStorage.getItem('guestName') || '';
  $('joinAppLink').href = `videocall://meet/${code}`;
  show('joinAppLink', !bridge);
  try {
    const { meeting } = await api('GET', `/api/meetings/${encodeURIComponent(code)}`);
    $('joinTitle').textContent = meeting.name || '회의';
    $('joinInfo').textContent = `참여자 ${meeting.memberCount}명` + (meeting.inCall ? ` · 지금 ${meeting.inCall}명 통화 중` : '');
    show('joinForm', meeting.guestAllowed);
    if (!meeting.guestAllowed) $('joinInfo').textContent += ' · 로그인해야 들어갈 수 있는 방입니다';
    $('joinName').focus();
  } catch (e) {
    $('joinTitle').textContent = '링크를 열 수 없습니다';
    $('joinInfo').textContent = e.message;
    show('joinForm', false);
  }
}
$('joinForm').onsubmit = async (e) => {
  e.preventDefault();
  const name = $('joinName').value.trim();
  $('joinGuestBtn').disabled = true;
  try {
    const data = await api('POST', '/api/guest', { name, code: S.pendingCode });
    localStorage.setItem('guestName', name);
    setToken(data.token);
    S.rooms.set(data.room.id, data.room);
    S.pendingCode = null;
    S.afterConnect = () => { openRoom(data.room.id); prejoin(data.room.id); };
    connect();
  } catch (err) {
    $('joinMsg').textContent = err.message;
  } finally {
    $('joinGuestBtn').disabled = false;
  }
};
$('joinLoginBtn').onclick = () => showAuth();

function onAuthFailed() {
  if (!S.token) return;
  const wasGuest = S.me?.guest;
  setToken(null);
  resetState();
  toast(wasGuest ? '손님 참여 시간이 끝났습니다' : '다시 로그인하세요');
  if (S.pendingCode) showJoin();
  else showAuth();
}

function resetState() {
  endCall(null);
  stopRinging();
  S.me = null;
  S.contacts = [];
  S.rooms = new Map();
  S.messages = new Map();
  S.hasMore = new Map();
  S.current = null;
  const ws = S.ws;
  S.ws = null;
  ws?.close();
  updateUnread();
}

async function logout() {
  const r = await api('POST', '/api/logout').catch(() => null);
  setToken(null);
  resetState();
  // Begent 계정에서도 로그아웃하고 이 페이지로 돌아온다 (같은 PC 의 다른 사람이 바로 로그인되지 않게)
  if (r?.ssoLogout) location.href = r.ssoLogout;
  else showAuth();
}

// ====================================================================
// WebSocket
// ====================================================================
function connect() {
  if (!S.token) return;
  const ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/ws');
  S.ws = ws;
  S.wsReady = false;
  ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token: S.token, foreground: isForeground(), platform: PLATFORM }));
  ws.onmessage = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    onWs(m).catch((err) => console.error(err));
  };
  ws.onclose = () => {
    if (S.ws !== ws) return;
    S.wsReady = false;
    if (S.call) endCall('서버 연결이 끊겨 통화가 종료되었습니다');
    if (!S.token) return;
    const delay = Math.min(15000, 1000 * 2 ** S.retry++);
    setConn(`서버 연결이 끊겼습니다. ${Math.round(delay / 1000)}초 뒤 다시 연결합니다`, true);
    setTimeout(() => { if (S.ws === ws && S.token) connect(); }, delay);
  };
}

const send = (m) => {
  if (S.ws && S.ws.readyState === 1) {
    S.ws.send(JSON.stringify(m));
    return true;
  }
  return false;
};

function setConn(text, retry) {
  const el = $('conn');
  show(el, !!text);
  if (!text) return;
  el.innerHTML = `<span class="grow">${esc(text)}</span>${retry ? '<button class="link" id="reconnectBtn">지금 연결</button>' : ''}`;
  const b = $('reconnectBtn');
  if (b) b.onclick = () => { S.retry = 0; connect(); };
}

function reportForeground() {
  send({ type: 'app-state', foreground: isForeground() });
  if (isForeground() && S.current) markRead(S.current);
}
document.addEventListener('visibilitychange', reportForeground);
window.addEventListener('focus', reportForeground);
window.addEventListener('blur', reportForeground);

async function onWs(m) {
  switch (m.type) {
    case 'registered': {
      S.me = { id: m.id, name: m.name, guest: !!m.guest };
      S.iceServers = m.iceServers || [];
      S.wsReady = true;
      S.retry = 0;
      setConn(null);
      showApp();
      await refresh();
      const after = S.afterConnect;
      S.afterConnect = null;
      after?.();
      if (S.pendingCode) {
        const code = S.pendingCode;
        S.pendingCode = null;
        joinByCode(code);
      }
      break;
    }
    case 'error':
      if (m.code === 'auth_failed') onAuthFailed();
      else if (m.message) toast(m.message);
      break;
    case 'presence': {
      const c = S.contacts.find((x) => x.id === m.id);
      if (c) { c.online = m.online; renderList(); renderChatHead(); }
      break;
    }
    case 'profile': {
      const u = m.user;
      if (S.me && u.id === S.me.id) { S.me.name = u.name; renderMe(); }
      const c = S.contacts.find((x) => x.id === u.id);
      if (c) c.name = u.name;
      for (const list of S.messages.values()) for (const msg of list) if (msg.senderId === u.id) msg.senderName = u.name;
      renderList();
      if (S.current) renderMessages();
      break;
    }
    case 'room':
      upsertRoom(m.room);
      break;
    case 'room-removed':
      removeRoom(m.roomId);
      break;
    case 'message':
      onMessage(m.message, m.clientId);
      break;
    case 'call-state': {
      const r = S.rooms.get(m.roomId);
      if (r) { r.activeCall = m.call; renderList(); if (S.current === r.id) renderChatHead(); }
      break;
    }
    case 'call-ring':
      onRing(m);
      break;
    case 'call-joined':
      await onCallJoined(m);
      break;
    case 'call-peer-joined':
      if (S.call && S.call.roomId === m.roomId) { addTile(m.user.id, m.user.name); toast(`${m.user.name}님이 들어왔습니다`); }
      break;
    case 'call-peer-left':
      if (S.call && S.call.roomId === m.roomId) removePeer(m.userId);
      break;
    case 'call-ended':
      if (S.ring && S.ring.roomId === m.roomId) {
        const ring = S.ring;
        stopRinging();
        if (m.reason === 'missed' || m.reason === 'no_answer' || m.reason === 'canceled') {
          notify('부재중 통화', `${ring.fromName}님의 ${ring.callType === 'video' ? '영상' : '음성'}통화`, ring.roomId, 'missed');
        }
      }
      if (S.call && S.call.roomId === m.roomId) endCall(reasonText(m.reason));
      break;
    case 'rtc':
      await onRtc(m);
      break;
  }
}

function reasonText(r) {
  return {
    ended: '통화가 종료되었습니다',
    declined: '상대방이 받지 않았습니다',
    no_answer: '응답이 없습니다',
    full: '통화 인원이 가득 찼습니다',
    not_found: '이미 종료된 통화입니다',
    answered_elsewhere: '다른 기기에서 통화를 이어 갑니다',
  }[r] || '통화가 종료되었습니다';
}

// ====================================================================
// 메인 화면: 탭, 목록
// ====================================================================
function showApp() {
  showScreen('app');
  if (S.me.guest) S.tab = 'meetings';
  else if (!['contacts', 'chats', 'meetings'].includes(S.tab)) S.tab = 'chats';
  document.querySelectorAll('#rail [data-tab]').forEach((b) => show(b, !S.me.guest || b.dataset.tab === 'meetings'));
  show('guestNote', S.me.guest);
  renderMe();
  selectTab(S.tab);
  if (!S.current) showChat(false);
  askNotificationPermission();
}

function renderMe() {
  if (!S.me) return;
  $('meAvatar').outerHTML = `<span id="meAvatar">${avatar(S.me.name, { size: 'sm' })}</span>`;
}

document.querySelectorAll('#rail [data-tab]').forEach((b) => (b.onclick = () => selectTab(b.dataset.tab)));
function selectTab(tab) {
  S.tab = tab;
  if (!S.me?.guest) localStorage.setItem('tab', tab);
  document.querySelectorAll('#rail [data-tab]').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  $('listTitle').textContent = { contacts: '친구', chats: '대화', meetings: '회의' }[tab];
  const actions = $('listActions');
  actions.innerHTML = '';
  const addBtn = (label, title, fn) => {
    const b = document.createElement('button');
    b.className = 'icon';
    b.textContent = label;
    b.title = title;
    b.onclick = fn;
    actions.append(b);
  };
  if (S.me?.guest) {
    // 손님은 회의방만
  } else if (tab === 'contacts') {
    addBtn('➕', '친구 추가', addContactDialog);
  } else if (tab === 'chats') {
    addBtn('👥', '단체방 만들기', newGroupDialog);
  } else if (tab === 'meetings') {
    addBtn('🔗', '링크로 참여', joinByLinkDialog);
    addBtn('➕', '새 회의', newMeetingDialog);
  }
  $('search').value = S.search = '';
  renderList();
}
$('search').oninput = () => { S.search = $('search').value.trim().toLowerCase(); renderList(); };
$('meBtn').onclick = () => settingsDialog();

function sortedRooms(filter) {
  return [...S.rooms.values()].filter(filter).sort((a, b) => (b.lastMessage?.id || 0) - (a.lastMessage?.id || 0) || b.id - a.id);
}

function renderList() {
  if (!S.me) return;
  const list = $('list');
  const q = S.search;
  list.innerHTML = '';
  if (S.tab === 'contacts') {
    const contacts = S.contacts.filter((c) => !q || [c.alias, c.name, c.id].some((x) => x && x.toLowerCase().includes(q)));
    if (!S.contacts.length) {
      list.innerHTML = '<div class="emptyList">➕ 버튼으로 친구의 아이디를 추가하세요.<br>휴대폰 앱의 QR 코드로도 추가할 수 있습니다.</div>';
    } else {
      list.insertAdjacentHTML('beforeend', `<div class="section">친구 ${S.contacts.length}명 · 접속 중 ${S.contacts.filter((c) => c.online).length}</div>`);
    }
    for (const c of contacts) {
      const d = document.createElement('div');
      d.className = 'item';
      const name = c.alias || c.name;
      d.innerHTML = `${avatar(name, { online: !!c.online })}
        <div class="grow"><div class="title ellipsis">${esc(name)}</div><div class="sub ellipsis">${c.alias ? esc(c.name) + ' · ' : ''}@${esc(c.id)}${c.online ? ' · 접속 중' : ''}</div></div>
        <div class="hover"><button class="icon" data-a="audio" title="음성통화">📞</button><button class="icon" data-a="video" title="영상통화">🎥</button><button class="icon" data-a="edit" title="편집">✏️</button></div>`;
      d.onclick = (e) => {
        const a = e.target.closest('[data-a]')?.dataset.a;
        if (a === 'edit') return editContactDialog(c);
        if (a) return callContact(c.id, a);
        openDirect(c.id);
      };
      d.oncontextmenu = (e) => { e.preventDefault(); editContactDialog(c); };
      list.append(d);
    }
    return;
  }
  const meetings = S.tab === 'meetings';
  const rooms = sortedRooms((r) => !!r.meeting === meetings && (!q || r.name.toLowerCase().includes(q)));
  if (!rooms.length && !q) {
    list.innerHTML = meetings
      ? '<div class="emptyList">➕ 새 회의를 만들고 링크를 보내 사람들을 초대하세요.<br>받은 링크가 있으면 🔗 로 참여합니다.</div>'
      : '<div class="emptyList">친구를 눌러 대화를 시작하거나<br>👥 로 단체방을 만드세요.</div>';
  }
  for (const r of rooms) {
    const d = document.createElement('div');
    d.className = 'item' + (r.id === S.current ? ' sel' : '');
    const call = r.activeCall;
    const preview = call
      ? `<span class="callTag">● ${call.callType === 'video' ? '영상' : '음성'}${r.meeting ? ' 회의' : '통화'} 중 · ${call.participants.length}명</span>`
      : esc(r.lastMessage ? (r.isGroup && r.lastMessage.senderName && r.lastMessage.kind !== 'system' ? `${r.lastMessage.senderName}: ` : '') + r.lastMessage.body : '');
    d.innerHTML = `${avatar(r.name, { group: r.isGroup })}
      <div class="grow"><div class="ellipsis"><span class="title">${esc(r.name)}</span>${r.isGroup ? ` <span class="sub">${r.members.length}</span>` : ''}</div><div class="sub ellipsis">${preview}</div></div>
      <div class="meta">${r.lastMessage ? `<span class="sub">${fmtListTime(r.lastMessage.createdAt)}</span>` : ''}${r.unread ? `<b class="badge">${r.unread > 99 ? '99+' : r.unread}</b>` : ''}</div>`;
    d.onclick = () => openRoom(r.id);
    list.append(d);
  }
}

function updateUnread() {
  let chats = 0, meetings = 0;
  for (const r of S.rooms.values()) {
    if (r.meeting) meetings += r.unread || 0;
    else chats += r.unread || 0;
  }
  const set = (id, n) => { const b = $(id); b.textContent = n > 99 ? '99+' : n; show(b, n > 0); };
  set('badgeChats', chats);
  set('badgeMeetings', meetings);
  const total = chats + meetings;
  document.title = total ? `(${total}) 영상통화` : '영상통화';
  bridge?.setUnread(total);
}

// ====================================================================
// 데이터
// ====================================================================
async function refresh() {
  try {
    const [c, r] = await Promise.all([S.me.guest ? { contacts: [] } : api('GET', '/api/contacts'), api('GET', '/api/rooms')]);
    S.contacts = c.contacts;
    S.rooms = new Map(r.rooms.map((x) => [x.id, x]));
    renderList();
    updateUnread();
    if (S.current) {
      if (S.rooms.has(S.current)) { renderChatHead(); loadMessages(S.current); }
      else showChat(false);
    }
  } catch (e) {
    toast(e.message);
  }
}

function upsertRoom(room) {
  S.rooms.set(room.id, room);
  renderList();
  updateUnread();
  if (S.current === room.id) renderChatHead();
  if (S.call?.roomId === room.id) updateCallHeader();
}

function removeRoom(roomId) {
  S.rooms.delete(roomId);
  S.messages.delete(roomId);
  if (S.current === roomId) showChat(false);
  renderList();
  updateUnread();
}

async function loadMessages(roomId) {
  try {
    const { messages } = await api('GET', `/api/rooms/${roomId}/messages?limit=50`);
    const pending = (S.messages.get(roomId) || []).filter((m) => m.pending);
    S.messages.set(roomId, [...messages, ...pending]);
    S.hasMore.set(roomId, messages.length >= 50);
    if (S.current === roomId) { renderMessages(true); markRead(roomId); }
    if (S.call?.roomId === roomId) renderCallMessages(true);
  } catch (e) {
    toast(e.message);
  }
}

let loadingOlder = false;
async function loadOlder(roomId) {
  const list = S.messages.get(roomId) || [];
  const oldest = list.find((m) => !m.pending);
  if (!oldest || loadingOlder || S.hasMore.get(roomId) === false) return;
  loadingOlder = true;
  try {
    const { messages } = await api('GET', `/api/rooms/${roomId}/messages?limit=50&before=${oldest.id}`);
    S.hasMore.set(roomId, messages.length >= 50);
    S.messages.set(roomId, [...messages, ...(S.messages.get(roomId) || [])]);
    if (S.current === roomId) {
      const box = $('msgs');
      const fromBottom = box.scrollHeight - box.scrollTop;
      renderMessages();
      box.scrollTop = box.scrollHeight - fromBottom;
    }
  } catch (e) {
    toast(e.message);
  } finally {
    loadingOlder = false;
  }
}
$('msgs').addEventListener('scroll', () => { if ($('msgs').scrollTop < 60 && S.current) loadOlder(S.current); });

function onMessage(msg, clientId) {
  const list = S.messages.get(msg.roomId);
  if (list && !list.some((x) => x.id === msg.id)) {
    const i = clientId ? list.findIndex((x) => x.clientId === clientId) : -1;
    if (i >= 0) list.splice(i, 1);
    list.push(msg);
  }
  const r = S.rooms.get(msg.roomId);
  if (!r) { refresh(); return; }
  r.lastMessage = msg;
  const mine = msg.senderId === S.me.id;
  const viewing = (S.current === msg.roomId && isForeground()) || (S.call?.roomId === msg.roomId && S.call.chatOpen);
  if (!mine && !viewing) {
    r.unread = (r.unread || 0) + 1;
    if (msg.kind !== 'system' || /부재중/.test(msg.body)) {
      notify(r.isGroup && msg.senderName ? `${r.name} · ${msg.senderName}` : r.name, msg.body, msg.roomId, `room-${msg.roomId}`);
    }
  }
  renderList();
  updateUnread();
  if (S.current === msg.roomId) {
    renderMessages(nearBottom($('msgs')) || mine);
    if (viewing) markRead(msg.roomId);
  }
  if (S.call?.roomId === msg.roomId) {
    renderCallMessages(nearBottom($('callMsgs')) || mine);
    if (!S.call.chatOpen && !mine && msg.kind !== 'system') show('callChatDot', true);
    else if (S.call.chatOpen) markRead(msg.roomId);
  }
}

const nearBottom = (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 120;

const readTimers = new Map();
function markRead(roomId) {
  const r = S.rooms.get(roomId);
  const last = (S.messages.get(roomId) || []).filter((m) => !m.pending).pop();
  if (!r || !last) return;
  if (r.unread) { r.unread = 0; renderList(); updateUnread(); }
  clearTimeout(readTimers.get(roomId));
  readTimers.set(roomId, setTimeout(() => api('POST', `/api/rooms/${roomId}/read`, { messageId: last.id }).catch(() => {}), 300));
}

function sendMessage(roomId, text) {
  const body = text.trim();
  if (!body || !S.me) return false;
  const clientId = 'w' + Date.now() + Math.random().toString(36).slice(2, 6);
  if (!send({ type: 'msg', roomId, body, clientId })) {
    toast('서버에 연결되어 있지 않아 메시지를 보내지 못했습니다');
    return false;
  }
  const list = S.messages.get(roomId);
  if (list) {
    list.push({ id: Number.MAX_SAFE_INTEGER, roomId, senderId: S.me.id, senderName: S.me.name, kind: 'text', body, createdAt: Date.now(), pending: true, clientId });
    if (S.current === roomId) renderMessages(true);
    if (S.call?.roomId === roomId) renderCallMessages(true);
  }
  return true;
}

// ====================================================================
// 대화방 화면
// ====================================================================
function showChat(on) {
  show('chatView', on);
  show('chatEmpty', !on);
  $('app').classList.toggle('chatOpen', on);
  if (!on) { S.current = null; renderList(); }
}

async function openDirect(userId) {
  try {
    const { room } = await api('POST', '/api/rooms', { members: [userId] });
    upsertRoom(room);
    openRoom(room.id);
    return room;
  } catch (e) {
    toast(e.message);
    return null;
  }
}

function openRoom(roomId) {
  const r = S.rooms.get(roomId);
  if (!r) return;
  S.current = roomId;
  const tab = r.meeting ? 'meetings' : 'chats';
  if (S.tab !== tab && S.tab !== 'contacts') selectTab(tab);
  else renderList();
  showChat(true);
  renderChatHead();
  if (S.messages.has(roomId)) { renderMessages(true); markRead(roomId); }
  else $('msgs').innerHTML = '';
  loadMessages(roomId);
  $('msgInput').focus();
}

function renderChatHead() {
  const r = S.rooms.get(S.current);
  if (!r) return;
  $('chatAvatar').innerHTML = avatar(r.name, { group: r.isGroup, online: r.isGroup ? null : !!S.contacts.find((c) => r.members.some((m) => m.id === c.id && m.id !== S.me.id))?.online });
  $('chatTitle').textContent = r.name;
  const others = r.members.filter((m) => m.id !== S.me.id);
  $('chatSub').textContent = r.meeting
    ? `회의 · 참여자 ${r.members.length}명${r.inviteCode ? ' · 링크로 초대 가능' : ''}`
    : r.isGroup ? `${r.members.length}명 · ${r.members.map((m) => m.name).join(', ')}` : `@${others[0]?.id ?? ''}`;

  const acts = $('chatActions');
  acts.innerHTML = '';
  const btn = (html, title, fn, cls = 'icon') => {
    const b = document.createElement('button');
    b.className = cls;
    b.innerHTML = html;
    b.title = title;
    b.onclick = fn;
    acts.append(b);
  };
  if (window.matchMedia('(max-width: 760px)').matches) btn('←', '목록', () => showChat(false));
  const call = r.activeCall;
  const inThis = S.call?.roomId === r.id;
  if (r.meeting) {
    btn(call ? '🎥 회의 참여' : '🎥 회의 시작', '회의 통화', () => prejoin(r.id), 'primary');
  } else {
    btn('📞', '음성통화', () => startOrJoin(r.id, 'audio'));
    btn('🎥', '영상통화', () => startOrJoin(r.id, 'video'));
  }
  if (r.isGroup && !S.me.guest) btn('🔗', '초대 링크', () => linkDialog(r.id));
  if (r.isGroup && !S.me.guest) btn('➕', '친구 초대', () => inviteDialog(r.id));
  if (r.isGroup) btn('⋯', '참여자 / 나가기', () => roomInfoDialog(r.id));

  show('callBanner', !!call && !inThis && !r.meeting);
  if (call) $('callBannerText').textContent = `${call.callType === 'video' ? '영상' : '음성'}통화 중 · ${call.participants.length}명`;
}
$('callBannerJoin').onclick = () => { const r = S.rooms.get(S.current); if (r?.activeCall) joinCall(r.id, r.activeCall.callType); };

function messagesHtml(roomId) {
  const r = S.rooms.get(roomId);
  const list = S.messages.get(roomId) || [];
  let html = '';
  let prev = null;
  for (const m of list) {
    const day = new Date(m.createdAt).toDateString();
    if (!prev || new Date(prev.createdAt).toDateString() !== day) html += `<div class="dateSep">${fmtDate(m.createdAt)}</div>`;
    if (m.kind === 'system') {
      html += `<div class="sys">${esc(m.body)}</div>`;
      prev = m;
      continue;
    }
    const mine = m.senderId === S.me.id;
    const sameAsPrev = prev && prev.kind !== 'system' && prev.senderId === m.senderId && m.createdAt - prev.createdAt < 5 * 60_000 && new Date(prev.createdAt).toDateString() === day;
    const name = contactName(m.senderId, m.senderName || m.senderId || '(알 수 없음)');
    const showWho = !mine && r?.isGroup && !sameAsPrev;
    html += `<div class="msgRow ${mine ? 'mine' : ''} ${m.pending ? 'pending' : ''}" style="${sameAsPrev ? '' : 'margin-top:6px'}">
      ${mine ? '' : sameAsPrev ? '<span class="spacer"></span>' : avatar(name)}
      <div class="msgCol">${showWho ? `<div class="who">${esc(name)}</div>` : ''}<div class="bubble">${linkify(m.body)}</div></div>
      <span class="time">${m.pending ? '전송 중' : fmtTime(m.createdAt)}</span></div>`;
    prev = m;
  }
  return html || '<div class="empty"><div class="sub">아직 메시지가 없습니다</div></div>';
}

function renderMessages(scrollToEnd = false) {
  if (!S.current) return;
  const box = $('msgs');
  box.innerHTML = messagesHtml(S.current);
  if (scrollToEnd) box.scrollTop = box.scrollHeight;
}

function renderCallMessages(scrollToEnd = false) {
  if (!S.call) return;
  const box = $('callMsgs');
  box.innerHTML = messagesHtml(S.call.roomId);
  if (scrollToEnd) box.scrollTop = box.scrollHeight;
}

/** Enter 보내기, Shift+Enter 줄바꿈, 입력에 맞춰 높이 조절 */
function setupComposer(form, input, roomIdFn) {
  const grow = () => { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 140) + 'px'; };
  input.addEventListener('input', grow);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); }
  });
  form.onsubmit = (e) => {
    e.preventDefault();
    const roomId = roomIdFn();
    if (roomId && sendMessage(roomId, input.value)) { input.value = ''; grow(); }
  };
}
setupComposer($('composer'), $('msgInput'), () => S.current);
setupComposer($('callComposer'), $('callMsgInput'), () => S.call?.roomId);

// ====================================================================
// 대화상자: 친구, 단체방, 회의, 링크, 설정
// ====================================================================
function addContactDialog() {
  const addFriend = async (userId) => {
    const { contact } = await api('POST', '/api/contacts', { userId });
    S.contacts = [...S.contacts.filter((c) => c.id !== contact.id), contact].sort(byContactName);
    renderList();
    toast(`${contact.alias || contact.name}님을 친구로 추가했습니다`);
    return contact;
  };
  modal({
    title: '친구 추가',
    content: `<input id="mContactQ" placeholder="아이디 또는 이름으로 검색" maxlength="40" autocomplete="off">
      <div id="mResults" class="searchResults"><div class="sub">두 글자 이상 입력하면 사용자를 찾습니다. 검색을 꺼 둔 사용자는 정확한 아이디로 추가하세요.</div></div>
      <div class="error"></div>`,
    buttons: [
      { label: '닫기', value: null },
      {
        label: '아이디로 추가', cls: 'primary',
        onClick: async (root) => {
          const id = root.querySelector('#mContactQ').value.trim().toLowerCase();
          if (!id) throw new Error('친구 아이디를 입력하세요');
          await addFriend(id);
        },
      },
    ],
    onOpen: (root) => {
      const input = root.querySelector('#mContactQ');
      const list = root.querySelector('#mResults');
      const err = root.querySelector('.error');
      let timer = 0;
      let seq = 0;
      const render = (q, users) => {
        if (!users.length) {
          list.innerHTML = `<div class="sub">'${esc(q)}'에 맞는 사용자가 없습니다. 정확한 아이디를 알면 [아이디로 추가]를 누르세요.</div>`;
          return;
        }
        list.innerHTML = users.map((u) => `<div class="item" data-id="${esc(u.id)}">${avatar(u.name, { size: 'sm' })}
          <div class="grow"><div class="title ellipsis">${esc(u.name)}</div><div class="sub ellipsis">@${esc(u.id)}</div></div>
          ${u.contact ? '<span class="sub">친구</span>' : '<button class="primary">추가</button>'}</div>`).join('');
        list.querySelectorAll('.item button').forEach((btn) => {
          btn.onclick = async () => {
            const row = btn.closest('.item');
            btn.disabled = true;
            err.textContent = '';
            try {
              await addFriend(row.dataset.id);
              btn.outerHTML = '<span class="sub">친구</span>';
            } catch (e) {
              err.textContent = e.message;
              btn.disabled = false;
            }
          };
        });
      };
      input.addEventListener('input', () => {
        clearTimeout(timer);
        const q = input.value.trim();
        err.textContent = '';
        if (q.length < 2) {
          seq++;
          list.innerHTML = '<div class="sub">두 글자 이상 입력하면 사용자를 찾습니다.</div>';
          return;
        }
        timer = setTimeout(async () => {
          const my = ++seq;
          try {
            const { users } = await api('GET', `/api/users/search?q=${encodeURIComponent(q)}`);
            if (my === seq) render(q, users);
          } catch (e) {
            if (my === seq) err.textContent = e.message;
          }
        }, 250);
      });
      input.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        // 검색 결과가 하나뿐이면 그 사람을, 아니면 입력한 아이디를 추가한다
        const only = list.querySelectorAll('.item button');
        if (list.querySelectorAll('.item').length === 1 && only.length === 1) only[0].click();
        else root.querySelector('.btns .primary').click();
      });
    },
  });
}

const byContactName = (a, b) => (a.alias || a.name).localeCompare(b.alias || b.name, 'ko');

function editContactDialog(c) {
  modal({
    title: `${c.name} (@${c.id})`,
    content: `<div class="sub" style="margin-bottom:6px">별명은 나에게만 보이는 이름입니다. 비우면 원래 이름으로 보입니다.</div>
      <input id="mAlias" placeholder="${esc(c.name)}" maxlength="20" value="${esc(c.alias || '')}"><div class="error"></div>`,
    buttons: [
      {
        label: '친구 삭제', cls: 'red', left: true,
        onClick: async (root, close) => {
          close(null);
          if (!(await confirmBox('친구 삭제', `${c.alias || c.name}(@${c.id})님을 친구 목록에서 삭제할까요? 대화방과 메시지는 그대로 남습니다.`, '삭제', true))) return false;
          await api('DELETE', `/api/contacts/${encodeURIComponent(c.id)}`).catch((e) => toast(e.message));
          S.contacts = S.contacts.filter((x) => x.id !== c.id);
          renderList();
          return false;
        },
      },
      { label: '취소', value: null },
      {
        label: '저장', cls: 'primary',
        onClick: async (root) => {
          const { contact } = await api('POST', `/api/contacts/${encodeURIComponent(c.id)}`, { alias: root.querySelector('#mAlias').value.trim() });
          S.contacts = S.contacts.map((x) => (x.id === contact.id ? contact : x)).sort(byContactName);
          renderList();
          if (S.current) renderMessages();
        },
      },
    ],
  });
}

function pickContactsHtml(exclude = []) {
  const list = S.contacts.filter((c) => !exclude.includes(c.id));
  if (!list.length) return '<div class="sub">선택할 수 있는 친구가 없습니다. 먼저 친구를 추가하세요.</div>';
  return `<div class="pickList">${list
    .map((c) => `<label class="check"><input type="checkbox" value="${esc(c.id)}">${avatar(c.alias || c.name, { size: 'sm' })}<span class="grow">${esc(c.alias || c.name)} <span class="sub">@${esc(c.id)}</span></span></label>`)
    .join('')}</div>`;
}
const pickedIds = (root) => [...root.querySelectorAll('.pickList input:checked')].map((i) => i.value);

function newGroupDialog() {
  modal({
    title: '단체방 만들기',
    content: `<input id="mRoomName" placeholder="방 이름 (선택)" maxlength="40" style="margin-bottom:8px">${pickContactsHtml()}<div class="error"></div>`,
    buttons: [
      { label: '취소', value: null },
      {
        label: '만들기', cls: 'primary',
        onClick: async (root) => {
          const ids = pickedIds(root);
          if (!ids.length) throw new Error('친구를 한 명 이상 고르세요');
          const { room } = await api('POST', '/api/rooms', { members: ids, name: root.querySelector('#mRoomName').value.trim(), group: true });
          upsertRoom(room);
          openRoom(room.id);
        },
      },
    ],
  });
}

function inviteDialog(roomId) {
  const r = S.rooms.get(roomId);
  modal({
    title: '친구 초대',
    content: `${pickContactsHtml(r.members.map((m) => m.id))}<div class="error"></div>`,
    buttons: [
      { label: '취소', value: null },
      {
        label: '초대', cls: 'primary',
        onClick: async (root) => {
          const ids = pickedIds(root);
          if (!ids.length) throw new Error('친구를 한 명 이상 고르세요');
          const { room } = await api('POST', `/api/rooms/${roomId}/invite`, { userIds: ids });
          upsertRoom(room);
        },
      },
    ],
  });
}

function roomInfoDialog(roomId) {
  const r = S.rooms.get(roomId);
  const members = r.members
    .map((m) => `<div class="row">${avatar(m.name, { size: 'sm' })}<span class="grow">${esc(contactName(m.id, m.name))}${m.id === S.me.id ? ' (나)' : ''} ${m.guest ? '<span class="sub">손님</span>' : `<span class="sub">@${esc(m.id)}</span>`}</span></div>`)
    .join('');
  modal({
    title: `${r.name} · ${r.members.length}명`,
    content: `<div style="display:flex;flex-direction:column;gap:8px;max-height:320px;overflow-y:auto">${members}</div>`,
    buttons: [
      {
        label: S.me.guest ? '회의 나가기' : '방 나가기', cls: 'red', left: true,
        onClick: async (root, close) => {
          close(null);
          if (!(await confirmBox('방 나가기', S.me.guest ? '회의에서 나가면 다시 링크로 들어와야 합니다. 나갈까요?' : `${r.name} 방을 나갈까요? 대화 내용을 더 이상 볼 수 없습니다.`, '나가기', true))) return false;
          if (S.call?.roomId === roomId) hangup();
          await api('POST', `/api/rooms/${roomId}/leave`).catch((e) => toast(e.message));
          removeRoom(roomId);
          if (S.me.guest) { setToken(null); resetState(); showAuth(); }
          return false;
        },
      },
      { label: '닫기', value: null },
    ],
  });
}

function newMeetingDialog() {
  modal({
    title: '새 회의',
    content: `<input id="mMeetName" placeholder="회의 이름 (예: 주간 회의)" maxlength="40" value="${esc(S.me.name)}님의 회의"><div class="sub" style="margin-top:8px">회의 링크를 받은 사람은 계정이 없어도 이름만 입력하고 참여할 수 있습니다.</div><div class="error"></div>`,
    buttons: [
      { label: '취소', value: null },
      {
        label: '만들기', cls: 'primary',
        onClick: async (root, close) => {
          const { room } = await api('POST', '/api/meetings', { name: root.querySelector('#mMeetName').value.trim() });
          upsertRoom(room);
          openRoom(room.id);
          close(null);
          linkDialog(room.id, true);
          return false;
        },
      },
    ],
    onOpen: (root) => root.querySelector('#mMeetName').select(),
  });
}

function joinByLinkDialog() {
  modal({
    title: '링크로 참여',
    content: `<input id="mLink" placeholder="회의 링크 또는 코드 (예: abc-defg-hij)"><div class="error"></div>`,
    buttons: [
      { label: '취소', value: null },
      {
        label: '참여', cls: 'primary',
        onClick: async (root) => {
          const code = parseCode(root.querySelector('#mLink').value);
          if (!code) throw new Error('올바른 회의 링크나 코드가 아닙니다');
          await joinByCode(code);
        },
      },
    ],
  });
}

/** 초대 링크 보기/만들기/새로 만들기/끄기 */
function linkDialog(roomId, justCreated = false) {
  const r = S.rooms.get(roomId);
  if (!r) return;
  const url = r.inviteCode ? meetingUrl(r.inviteCode) : null;
  const who = r.meeting ? '링크를 받은 사람은 누구나(계정이 없어도) 이 회의에 참여할 수 있습니다.' : '링크를 받은 회원은 로그인 후 이 방에 들어올 수 있습니다.';
  modal({
    title: justCreated ? '회의를 만들었습니다' : '초대 링크',
    content: url
      ? `<div class="sub" style="margin-bottom:8px">${who}</div><div class="linkBox"><input id="mUrl" readonly value="${esc(url)}"><button class="primary" id="mCopy">복사</button></div>
         <div class="sub" style="margin-top:8px">코드: <b>${esc(r.inviteCode)}</b></div>`
      : `<div class="sub">아직 초대 링크가 없습니다. ${who}</div>`,
    buttons: url
      ? [
          { label: '링크 끄기', left: true, onClick: async () => { upsertRoom((await api('DELETE', `/api/rooms/${roomId}/link`)).room); toast('링크를 껐습니다'); } },
          { label: '새 링크', onClick: async (root, close) => { upsertRoom((await api('POST', `/api/rooms/${roomId}/link`)).room); close(null); linkDialog(roomId); return false; } },
          ...(justCreated ? [{ label: '지금 입장', cls: 'primary', onClick: () => { setTimeout(() => prejoin(roomId), 0); } }] : [{ label: '닫기', value: null }]),
        ]
      : [
          { label: '닫기', value: null },
          { label: '링크 만들기', cls: 'primary', onClick: async (root, close) => { upsertRoom((await api('POST', `/api/rooms/${roomId}/link`)).room); close(null); linkDialog(roomId); return false; } },
        ],
    onOpen: (root) => {
      const c = root.querySelector('#mCopy');
      if (c) c.onclick = () => copyText(url);
      root.querySelector('#mUrl')?.addEventListener('focus', (e) => e.target.select());
    },
  });
}

/** 회의 링크 코드로 방에 들어가기 (회원) */
async function joinByCode(code) {
  try {
    const { room } = await api('POST', `/api/meetings/${encodeURIComponent(code)}/join`);
    upsertRoom(room);
    openRoom(room.id);
    if (room.meeting) prejoin(room.id);
    return room;
  } catch (e) {
    toast(e.message);
    throw e;
  }
}

/** 회의 입장 전 선택: 영상/음성/채팅만 */
function prejoin(roomId) {
  const r = S.rooms.get(roomId);
  if (!r) return;
  if (S.call?.roomId === roomId) return;
  const call = r.activeCall;
  const info = call ? `지금 ${call.participants.length}명이 ${call.callType === 'video' ? '영상' : '음성'} 통화 중입니다.` : '아직 통화 중인 사람이 없습니다. 입장하면 회의 통화가 시작됩니다.';
  const audioOnly = call && call.callType === 'audio';
  modal({
    title: r.name,
    content: `<div class="sub">${esc(info)}</div>`,
    buttons: [
      { label: '채팅만 보기', value: null, left: true },
      ...(audioOnly ? [] : [{ label: '🎤 음성으로', value: 'audio-only' }]),
      { label: audioOnly ? '📞 음성 통화 참여' : '🎥 영상으로 입장', value: audioOnly ? 'audio' : 'video', cls: 'primary' },
    ],
  }).then((v) => {
    if (!v) return;
    if (v === 'audio-only') startOrJoin(roomId, 'video', { camera: false });
    else startOrJoin(roomId, v);
  });
}

async function settingsDialog() {
  const s = bridge ? await bridge.getSettings().catch(() => ({})) : null;
  const guest = S.me.guest;
  // 검색 표시 설정은 다른 기기에서 바뀌었을 수 있어 새로 받아 온다
  const me = guest ? S.me : (await api('GET', '/api/me').catch(() => null))?.user || S.me;
  const html = `
    <div class="row" style="gap:14px">${avatar(S.me.name, { size: 'lg' })}<div><div style="font-size:18px;font-weight:700">${esc(S.me.name)}</div><div class="sub">${guest ? '손님' : '@' + esc(S.me.id)}</div></div></div>
    ${guest ? '' : `<hr><b>이름</b><div class="row"><input id="mName" maxlength="20" value="${esc(S.me.name)}"><button id="mSaveName">저장</button></div>
    ${S.sso.enabled
      ? `<b>Begent 계정</b><div class="row"><span class="sub grow">비밀번호, 이메일 변경과 탈퇴는 Begent 계정에서 합니다</span><a class="btn" href="${esc(S.sso.accountUrl)}" target="_blank" rel="noopener">Begent 계정 관리</a></div>`
      : `<b>비밀번호 변경</b><input id="mPw0" type="password" placeholder="현재 비밀번호" autocomplete="current-password">
    <input id="mPw1" type="password" placeholder="새 비밀번호 (8자 이상)" autocomplete="new-password"><div class="row"><span class="sub grow">바꾸면 다른 기기에서는 로그아웃됩니다</span><button id="mSavePw">변경</button></div>`}`}
    ${guest ? '' : `<hr><b>개인정보</b>
      <div class="settingRow"><div class="grow">사용자 검색에 내 계정 표시<small>끄면 다른 사람이 이름이나 아이디로 검색해도 나오지 않습니다. 정확한 아이디나 QR 코드로는 계속 친구 추가할 수 있습니다</small></div><button class="switch ${me.searchable !== false ? 'on' : ''}" id="mSearchable"></button></div>`}
    ${s ? `<hr><b>PC 앱</b>
      <div class="settingRow"><div class="grow">Windows 시작 시 자동 실행<small>트레이에서 대기하며 전화와 메시지를 받습니다</small></div><button class="switch ${s.autoStart ? 'on' : ''}" data-k="autoStart"></button></div>
      <div class="settingRow"><div class="grow">창을 닫으면 트레이로<small>끄면 창을 닫을 때 앱이 종료됩니다</small></div><button class="switch ${s.closeToTray ? 'on' : ''}" data-k="closeToTray"></button></div>
      <div class="sub">버전 ${esc(s.version || '')}</div>` : ''}
    <hr><div class="row"><button id="mTestNotify">알림 테스트</button><span class="sub grow">${notifyStateText()}</span></div>
    <div class="error"></div>`;
  modal({
    title: '내 정보 / 설정',
    content: html,
    buttons: [{ label: guest ? '회의 나가기' : '로그아웃', cls: 'red', left: true, value: 'logout' }, { label: '닫기', value: null }],
    onOpen: (root, close) => {
      const err = root.querySelector('.error');
      const run = (fn) => async () => { err.textContent = ''; try { await fn(); } catch (e) { err.textContent = e.message; } };
      const nb = root.querySelector('#mSaveName');
      if (nb) nb.onclick = run(async () => { const { user } = await api('POST', '/api/me', { name: root.querySelector('#mName').value.trim() }); S.me.name = user.name; renderMe(); toast('이름을 바꿨습니다'); close(null); });
      const pb = root.querySelector('#mSavePw');
      if (pb) pb.onclick = run(async () => { await api('POST', '/api/me/password', { currentPassword: root.querySelector('#mPw0').value, newPassword: root.querySelector('#mPw1').value }); toast('비밀번호를 바꿨습니다'); close(null); });
      const ss = root.querySelector('#mSearchable');
      if (ss) ss.onclick = run(async () => {
        const on = !ss.classList.contains('on');
        const { user } = await api('POST', '/api/me', { searchable: on });
        S.me.searchable = user.searchable;
        ss.classList.toggle('on', user.searchable);
        toast(user.searchable ? '이제 사용자 검색에 내 계정이 나옵니다' : '사용자 검색에 내 계정이 나오지 않습니다');
      });
      root.querySelectorAll('.switch[data-k]').forEach((sw) => (sw.onclick = run(async () => {
        const on = !sw.classList.contains('on');
        await bridge.setSetting(sw.dataset.k, on);
        sw.classList.toggle('on', on);
      })));
      root.querySelector('#mTestNotify').onclick = async () => {
        await askNotificationPermission(true);
        notify('알림 테스트', '이렇게 알림이 표시됩니다', null, 'test', true);
      };
    },
  }).then((v) => {
    if (v !== 'logout') return;
    if (guest) roomInfoDialogLeaveGuest();
    else logout();
  });
}

async function roomInfoDialogLeaveGuest() {
  const room = [...S.rooms.values()][0];
  if (room) await api('POST', `/api/rooms/${room.id}/leave`).catch(() => {});
  await api('POST', '/api/logout').catch(() => {});
  setToken(null);
  resetState();
  showAuth();
}

// ====================================================================
// 알림 (브라우저/PC 앱 공통: Notification API. PC 앱에서는 Windows 알림으로 표시)
// ====================================================================
function notifyStateText() {
  if (!('Notification' in window)) return '이 브라우저는 알림을 지원하지 않습니다';
  return { granted: '알림 허용됨', denied: '알림이 차단되어 있습니다 (브라우저 설정에서 허용)', default: '알림 권한을 아직 정하지 않았습니다' }[Notification.permission];
}

async function askNotificationPermission(force) {
  if (!('Notification' in window) || Notification.permission !== 'default') return;
  if (!force && localStorage.getItem('notifyAsked')) return;
  localStorage.setItem('notifyAsked', '1');
  try { await Notification.requestPermission(); } catch {}
}

function notify(title, body, roomId, tag, force = false) {
  if (!force && isForeground() && (roomId == null || S.current === roomId)) return;
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    const n = new Notification(title, { body: String(body).slice(0, 200), icon: '/icon.png', tag, renotify: true, silent: false });
    n.onclick = () => {
      bridge?.showWindow();
      window.focus();
      if (roomId != null && S.rooms.has(roomId)) openRoom(roomId);
      n.close();
    };
  } catch {}
}

// ====================================================================
// 전화 수신
// ====================================================================
let ringAudio = null;
function playRingtone() {
  stopRingtone();
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const gain = ctx.createGain();
    gain.gain.value = 0;
    gain.connect(ctx.destination);
    const o1 = ctx.createOscillator();
    const o2 = ctx.createOscillator();
    o1.frequency.value = 440;
    o2.frequency.value = 480;
    o1.connect(gain);
    o2.connect(gain);
    o1.start();
    o2.start();
    // 2초 울림 / 2초 쉼을 반복
    const pattern = () => {
      const t = ctx.currentTime;
      gain.gain.setValueAtTime(0.12, t);
      gain.gain.setValueAtTime(0, t + 1.6);
    };
    pattern();
    const timer = setInterval(pattern, 3500);
    ringAudio = { ctx, timer };
  } catch {}
}
function stopRingtone() {
  if (!ringAudio) return;
  clearInterval(ringAudio.timer);
  ringAudio.ctx.close().catch(() => {});
  ringAudio = null;
}

function onRing(m) {
  if (S.call) return; // 통화 중이면 무시 (상대에게는 계속 울리다가 끝남)
  if (S.ring && S.ring.roomId === m.roomId) return;
  S.ring = m;
  const kind = m.callType === 'video' ? '영상' : '음성';
  $('ringAvatar').innerHTML = avatar(m.isGroup ? m.roomName : m.fromName, { size: 'lg', group: m.isGroup });
  $('ringTitle').textContent = m.isGroup ? m.roomName : contactName(m.from, m.fromName);
  $('ringSub').textContent = m.isGroup ? `${m.fromName}님의 ${kind}통화` : `${kind}통화가 왔습니다`;
  show('ring', true);
  playRingtone();
  bridge?.setRinging(true);
  notify(`${kind}통화`, m.isGroup ? `${m.roomName} · ${m.fromName}님` : `${m.fromName}님`, m.roomId, 'ring', true);
}
function stopRinging() {
  S.ring = null;
  show('ring', false);
  stopRingtone();
  bridge?.setRinging(false);
}
$('acceptBtn').onclick = () => {
  const r = S.ring;
  stopRinging();
  if (r) { if (S.rooms.has(r.roomId)) openRoom(r.roomId); joinCall(r.roomId, r.callType); }
};
$('declineBtn').onclick = () => {
  const r = S.ring;
  stopRinging();
  if (r) send({ type: 'call-decline', roomId: r.roomId });
};

// ====================================================================
// 다자간 통화 (메시: 참가자마다 직접 연결)
// ====================================================================
async function callContact(userId, callType) {
  const room = await openDirect(userId);
  if (room) startOrJoin(room.id, callType);
}

function startOrJoin(roomId, callType, opts = {}) {
  const r = S.rooms.get(roomId);
  if (r?.activeCall) return joinCall(roomId, r.activeCall.callType, opts);
  return startCall(roomId, callType, opts);
}

/** 카메라/마이크 열기. 없거나 거부되면 가능한 것만 연다 (둘 다 없으면 듣기만) */
async function getLocalMedia(video, camera = true) {
  const tries = [];
  if (video && camera) tries.push({ audio: true, video: { width: { ideal: 1280 }, height: { ideal: 720 } } });
  tries.push({ audio: true, video: false });
  if (video && camera) tries.push({ audio: false, video: true });
  let lastErr = null;
  for (const c of tries) {
    try {
      const s = await navigator.mediaDevices.getUserMedia(c);
      if (video && camera && !c.video) toast('카메라를 열 수 없어 카메라 없이 참여합니다');
      if (!c.audio) toast('마이크를 열 수 없어 마이크 없이 참여합니다');
      return s;
    } catch (e) {
      lastErr = e;
    }
  }
  toast('카메라와 마이크를 열 수 없어 듣기만 합니다' + (lastErr ? ` (${lastErr.name})` : ''));
  return new MediaStream();
}

async function beginCall(roomId, callType, opts) {
  if (S.call) { toast('이미 통화 중입니다'); return false; }
  if (!S.wsReady) { toast('서버에 연결되어 있지 않습니다'); return false; }
  const video = callType === 'video';
  S.call = { roomId, callType, video, startedAt: Date.now(), screen: null, chatOpen: false };
  stopRinging();
  S.local = await getLocalMedia(video, opts.camera !== false);
  if (!S.call || S.call.roomId !== roomId) { S.local.getTracks().forEach((t) => t.stop()); return false; }
  openCallUi();
  return true;
}

async function startCall(roomId, callType, opts = {}) {
  if (await beginCall(roomId, callType, opts)) send({ type: 'call-start', roomId, callType });
}

async function joinCall(roomId, callType, opts = {}) {
  if (await beginCall(roomId, callType, opts)) send({ type: 'call-join', roomId });
}

function hangup() {
  if (!S.call) return;
  send({ type: 'call-leave', roomId: S.call.roomId });
  endCall('통화에서 나갔습니다');
}

let callTimer = null;
function openCallUi() {
  $('tiles').innerHTML = '';
  show('call', true);
  show('callChat', false);
  show('callChatDot', false);
  show('camBtn', S.call.video);
  show('screenBtn', S.call.video && !!navigator.mediaDevices?.getDisplayMedia);
  addTile(S.me.id, S.me.name + ' (나)', S.local, true);
  updateControls();
  updateCallHeader();
  clearInterval(callTimer);
  callTimer = setInterval(updateCallHeader, 1000);
  if (S.messages.has(S.call.roomId)) renderCallMessages(true);
  else loadMessages(S.call.roomId);
}

function updateCallHeader() {
  if (!S.call) return;
  const r = S.rooms.get(S.call.roomId);
  $('callTitle').textContent = r ? r.name : '';
  $('callTimer').textContent = fmtDuration(Date.now() - S.call.startedAt);
  const n = $('tiles').children.length;
  $('callCount').textContent = n <= 1 ? '다른 참가자를 기다리는 중...' : `${n}명 참여 중`;
  show('linkBtn', !!r?.isGroup && !S.me.guest || !!r?.inviteCode);
}

function localVideoTrack() {
  return S.local?.getVideoTracks()[0] || null;
}

function updateControls() {
  const a = S.local?.getAudioTracks()[0];
  const v = localVideoTrack();
  const mic = $('micBtn');
  mic.classList.toggle('off', !a || !a.enabled);
  mic.querySelector('small').textContent = !a ? '마이크 없음' : a.enabled ? '마이크' : '음소거';
  mic.disabled = !a;
  const cam = $('camBtn');
  cam.classList.toggle('off', !v || !v.enabled);
  cam.querySelector('small').textContent = v && v.enabled ? '카메라' : '카메라 켜기';
  $('screenBtn').classList.toggle('active', !!S.call?.screen);
  $('screenBtn').querySelector('small').textContent = S.call?.screen ? '공유 중지' : '화면 공유';
  $('chatBtn').classList.toggle('active', !!S.call?.chatOpen);
  // 내 화면: 화면 공유 중이면 공유 화면, 카메라가 꺼져 있으면 아바타
  const tile = document.getElementById('tile-' + S.me.id);
  if (tile && S.call) {
    const vid = tile.querySelector('video');
    const track = S.call.screen || (v && v.enabled ? v : null);
    vid.srcObject = track ? new MediaStream([track]) : null;
    vid.classList.toggle('mirror', !S.call.screen);
    vid.classList.toggle('contain', !!S.call.screen);
    show(vid, !!track);
  }
}

$('micBtn').onclick = () => {
  const a = S.local?.getAudioTracks()[0];
  if (a) a.enabled = !a.enabled;
  updateControls();
};
$('camBtn').onclick = async () => {
  const v = localVideoTrack();
  if (v) {
    v.enabled = !v.enabled;
    updateControls();
    return;
  }
  // 카메라 없이 들어왔으면 지금 연다
  try {
    const s = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } } });
    const track = s.getVideoTracks()[0];
    if (!S.call || !S.local) { track.stop(); return; }
    S.local.addTrack(track);
    if (!S.call.screen) for (const p of S.peers.values()) videoSender(p.pc)?.replaceTrack(track).catch(() => {});
  } catch (e) {
    toast('카메라를 열 수 없습니다: ' + (e.message || e.name));
  }
  updateControls();
};
$('hangupBtn').onclick = hangup;
$('chatBtn').onclick = () => toggleCallChat();
$('callChatClose').onclick = () => toggleCallChat(false);
$('linkBtn').onclick = () => S.call && linkDialog(S.call.roomId);
$('screenBtn').onclick = () => (S.call?.screen ? stopScreenShare() : startScreenShare());

function toggleCallChat(on = !S.call?.chatOpen) {
  if (!S.call) return;
  S.call.chatOpen = on;
  show('callChat', on);
  show('callChatDot', false);
  if (on) { renderCallMessages(true); markRead(S.call.roomId); $('callMsgInput').focus(); }
  updateControls();
  layoutTiles();
}

/** 화면 공유: 모든 연결의 영상 트랙을 공유 화면으로 바꾼다 (재협상 없이 replaceTrack) */
async function startScreenShare() {
  if (!S.call) return;
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15, max: 30 } }, audio: false });
  } catch (e) {
    if (e.name !== 'NotAllowedError' && e.name !== 'AbortError') toast('화면을 공유할 수 없습니다: ' + e.message);
    return;
  }
  const track = stream.getVideoTracks()[0];
  if (!track || !S.call) { stream.getTracks().forEach((t) => t.stop()); return; }
  track.contentHint = 'detail';
  S.call.screen = track;
  track.onended = () => stopScreenShare();
  for (const p of S.peers.values()) videoSender(p.pc)?.replaceTrack(track).catch(() => {});
  updateControls();
  toast('화면을 공유하고 있습니다');
}

function stopScreenShare() {
  if (!S.call?.screen) return;
  const t = S.call.screen;
  S.call.screen = null;
  t.onended = null;
  t.stop();
  const cam = localVideoTrack();
  for (const p of S.peers.values()) videoSender(p.pc)?.replaceTrack(cam).catch(() => {});
  updateControls();
}

/** 연결의 영상 송신기 (카메라가 없어도 영상 트랜시버는 만들어 둔다) */
function videoSender(pc) {
  const t = pc.getTransceivers().find((x) => x.receiver.track?.kind === 'video' && !x.stopped);
  return t?.sender || null;
}

function addTile(id, name, stream, isMe = false) {
  let t = document.getElementById('tile-' + id);
  if (!t) {
    t = document.createElement('div');
    t.className = 'tile';
    t.id = 'tile-' + id;
    t.innerHTML = `${avatar(name.replace(' (나)', ''), { size: 'lg' })}<video autoplay playsinline ${isMe ? 'muted' : ''} class="hidden"></video><span class="label">${esc(name)}</span><span class="state hidden"></span>`;
    $('tiles').append(t);
    layoutTiles();
  }
  if (stream && !isMe) {
    const v = t.querySelector('video');
    if (v.srcObject !== stream) v.srcObject = stream;
    v.play().catch(() => {});
    refreshRemoteTile(id);
  }
  updateCallHeader();
  return t;
}

/** 상대 영상이 실제로 들어오는지에 따라 영상/아바타를 바꾼다 (오디오는 계속 재생) */
function refreshRemoteTile(id) {
  const t = document.getElementById('tile-' + id);
  if (!t) return;
  const v = t.querySelector('video');
  const vt = v.srcObject?.getVideoTracks().find((x) => x.readyState === 'live' && !x.muted);
  v.style.opacity = vt ? '1' : '0';
  show(v, true);
}

function layoutTiles() {
  const box = $('tiles');
  const n = box.children.length;
  const w = box.clientWidth || window.innerWidth;
  const h = box.clientHeight || window.innerHeight - 140;
  // 화면을 가장 크게 채우는 열 수 고르기 (16:9 타일)
  let best = 1, bestSize = 0;
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const tw = Math.min((w - 6 * (cols + 1)) / cols, ((h - 6 * (rows + 1)) / rows) * 16 / 9);
    if (tw > bestSize) { bestSize = tw; best = cols; }
  }
  box.style.gridTemplateColumns = `repeat(${best}, minmax(0, ${Math.floor(bestSize)}px))`;
  box.style.justifyContent = 'center';
}
window.addEventListener('resize', () => { if (S.call) layoutTiles(); });

function createPeer(id, name) {
  const pc = new RTCPeerConnection({ iceServers: S.iceServers });
  const peer = { id, name, pc, pendingIce: [], remoteSet: false, stream: new MediaStream() };
  S.peers.set(id, peer);
  const audio = S.local.getAudioTracks()[0];
  const video = S.call.screen || localVideoTrack();
  if (audio) pc.addTrack(audio, S.local);
  else pc.addTransceiver('audio', { direction: 'sendrecv' });
  if (S.call.video) {
    if (video) pc.addTrack(video, S.local);
    else pc.addTransceiver('video', { direction: 'sendrecv' });
  }
  pc.onicecandidate = (e) => {
    if (e.candidate && e.candidate.candidate && S.call) send({ type: 'rtc', roomId: S.call.roomId, to: id, kind: 'ice', candidate: e.candidate.toJSON() });
  };
  pc.ontrack = (e) => {
    const track = e.track;
    if (!peer.stream.getTracks().includes(track)) peer.stream.addTrack(track);
    track.onmute = track.onunmute = track.onended = () => refreshRemoteTile(id);
    addTile(id, name, peer.stream);
  };
  pc.onconnectionstatechange = () => {
    const t = document.getElementById('tile-' + id);
    if (!t) return;
    const st = t.querySelector('.state');
    const map = { connecting: '연결 중...', disconnected: '연결 불안정', failed: '연결 실패' };
    st.textContent = map[pc.connectionState] || '';
    show(st, !!map[pc.connectionState]);
    if (pc.connectionState === 'failed') pc.restartIce?.();
  };
  addTile(id, name);
  return peer;
}

async function onCallJoined(m) {
  if (!S.call || S.call.roomId !== m.roomId) return;
  S.call.callType = m.callType;
  // 새로 들어온 쪽이 기존 참가자 각각에게 offer 를 보낸다
  for (const p of m.participants) {
    const peer = createPeer(p.id, p.name);
    const offer = await peer.pc.createOffer();
    await peer.pc.setLocalDescription(offer);
    send({ type: 'rtc', roomId: m.roomId, to: p.id, kind: 'offer', sdp: offer.sdp });
  }
}

async function onRtc(m) {
  if (!S.call || S.call.roomId !== m.roomId) return;
  let peer = S.peers.get(m.from);
  try {
    if (m.kind === 'offer') {
      if (!peer) {
        const member = S.rooms.get(m.roomId)?.members.find((x) => x.id === m.from);
        peer = createPeer(m.from, contactName(m.from, member?.name || m.from));
      }
      await peer.pc.setRemoteDescription({ type: 'offer', sdp: m.sdp });
      // 내 트랙이 없는 종류도 나중에 화면 공유 등으로 보낼 수 있게 sendrecv 로
      for (const t of peer.pc.getTransceivers()) if (t.direction === 'recvonly') t.direction = 'sendrecv';
      peer.remoteSet = true;
      await flushIce(peer);
      const answer = await peer.pc.createAnswer();
      await peer.pc.setLocalDescription(answer);
      send({ type: 'rtc', roomId: m.roomId, to: m.from, kind: 'answer', sdp: answer.sdp });
    } else if (m.kind === 'answer' && peer) {
      await peer.pc.setRemoteDescription({ type: 'answer', sdp: m.sdp });
      peer.remoteSet = true;
      await flushIce(peer);
    } else if (m.kind === 'ice' && peer) {
      if (peer.remoteSet) await peer.pc.addIceCandidate(m.candidate).catch(() => {});
      else peer.pendingIce.push(m.candidate);
    }
  } catch (e) {
    console.warn('rtc 처리 실패', e);
  }
}

async function flushIce(peer) {
  for (const c of peer.pendingIce.splice(0)) await peer.pc.addIceCandidate(c).catch(() => {});
}

function removePeer(id) {
  const p = S.peers.get(id);
  if (p) { p.pc.close(); S.peers.delete(id); }
  document.getElementById('tile-' + id)?.remove();
  layoutTiles();
  updateCallHeader();
}

function endCall(reason) {
  if (!S.call) return;
  for (const id of [...S.peers.keys()]) removePeer(id);
  if (S.call.screen) { S.call.screen.onended = null; S.call.screen.stop(); }
  S.local?.getTracks().forEach((t) => t.stop());
  S.local = null;
  S.call = null;
  clearInterval(callTimer);
  show('call', false);
  $('tiles').innerHTML = '';
  if (reason) toast(reason);
  if (S.current) renderChatHead();
}

window.addEventListener('beforeunload', () => {
  if (S.call) send({ type: 'call-leave', roomId: S.call.roomId });
});

// ====================================================================
// PC 앱 연동 (트레이, 링크 열기, 화면 공유 대상 고르기)
// ====================================================================
/** videocall://meet/<코드>, https://<서버>/m/<코드>, videocall://add-friend?id=<아이디> */
async function handleLink(url) {
  const code = /\/m\/|meet/.test(url) ? parseCode(url) : null;
  if (code) {
    if (S.me) joinByCode(code).catch(() => {});
    else { S.pendingCode = code; if (!S.token) showJoin(); }
    return;
  }
  const friend = String(url).match(/add-friend\?id=([a-z0-9_]{4,20})/i);
  if (friend && S.me && !S.me.guest) {
    const id = friend[1].toLowerCase();
    if (id === S.me.id) return toast('내 QR 코드입니다');
    if (!(await confirmBox('친구 추가', `@${id} 님을 친구로 추가할까요?`, '추가'))) return;
    try {
      const { contact } = await api('POST', '/api/contacts', { userId: id });
      S.contacts = [...S.contacts.filter((c) => c.id !== contact.id), contact].sort(byContactName);
      renderList();
      toast(`${contact.alias || contact.name}님을 친구로 추가했습니다`);
    } catch (e) {
      toast(e.message);
    }
  }
}

if (bridge) {
  bridge.onOpenLink((url) => handleLink(url));
  // 화면 공유 대상 고르기 (PC 앱은 브라우저처럼 선택 창이 없어서 직접 보여 준다)
  bridge.onPickSource((sources) => new Promise((resolve) => {
    const html = `<div class="sources">${sources.map((s, i) => `<div class="source" data-i="${i}"><img src="${s.thumbnail}" alt=""><span>${esc(s.name)}</span></div>`).join('')}</div>`;
    let chosen = null;
    modal({
      title: '공유할 화면 선택',
      content: html,
      buttons: [{ label: '취소', value: null }],
      onOpen: (root, close) => root.querySelectorAll('.source').forEach((el) => (el.onclick = () => { chosen = sources[Number(el.dataset.i)].id; close(chosen); })),
    }).then(() => resolve(chosen));
  }));
}

// ====================================================================
// 시작
// ====================================================================
(async function boot() {
  const m = location.pathname.match(/^\/m\/([^/]+)/);
  if (m) S.pendingCode = parseCode(decodeURIComponent(m[1]));
  // SSO 콜백이 붙여 준 #sso=<1회용 코드> 또는 #sso_error=<메시지>
  const hash = new URLSearchParams(location.hash.slice(1));
  const ticket = hash.get('sso');
  const ssoError = hash.get('sso_error');
  if (m || location.hash) history.replaceState(null, '', '/');
  setAuthMode('login');
  try {
    S.sso = (await api('GET', '/api/auth/config')).sso || { enabled: false };
  } catch {
    S.sso = { enabled: false };
  }
  if (ticket && !S.token) {
    try {
      onSsoResult(await api('POST', '/api/auth/sso/ticket', { ticket }));
    } catch (e) {
      showAuth(e.message);
    }
  } else if (ssoError && !S.token) {
    showAuth(ssoError);
  } else if (S.token) {
    showScreen('app');
    setConn('서버에 연결하는 중...', false);
    connect();
  } else if (S.pendingCode) {
    showJoin();
  } else {
    showAuth();
  }
  bridge?.ready();
})();
