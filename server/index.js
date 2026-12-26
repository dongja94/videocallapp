import http from 'node:http';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { Accounts, AccountError } from './accounts.js';
import { ChatStore, ChatError } from './chat.js';
import { CallHub } from './calls.js';
import { PushService, loadServiceAccount } from './push.js';

// ---------------------------------------------------------------------------
// 설정 (환경변수)
//   PORT           서버 포트 (기본 8080)
//   DB_FILE        SQLite 파일 경로 (기본 ./data/videocall.db)
//   TRUST_PROXY    1 이면 nginx 가 넘겨준 X-Real-IP 를 클라이언트 IP 로 사용
//   STUN_URLS      쉼표로 구분한 STUN 주소 (기본 Google STUN)
//   TURN_URLS      쉼표로 구분한 TURN 주소 (예: turn:1.2.3.4:3478?transport=udp)
//   TURN_SECRET    coturn 의 static-auth-secret (설정 시 임시 자격증명 발급)
//   TURN_USERNAME / TURN_PASSWORD   TURN_SECRET 대신 고정 계정을 쓸 때
//   TURN_TTL       임시 자격증명 유효시간(초, 기본 86400)
//   FCM_SERVICE_ACCOUNT_B64 / FCM_SERVICE_ACCOUNT_FILE   푸시 알림용 Firebase 서비스 계정 키 (없으면 푸시 끔)
//   PUSH_TEST      1 이면 푸시를 실제로 보내지 않고 기록만 한다 (GET /test/pushes, 테스트 전용)
// ---------------------------------------------------------------------------
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8080;
const DB_FILE = process.env.DB_FILE || path.join(ROOT, 'data', 'videocall.db');
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const STUN_URLS = splitList(process.env.STUN_URLS ?? 'stun:stun.l.google.com:19302');
const TURN_URLS = splitList(process.env.TURN_URLS);
const TURN_SECRET = process.env.TURN_SECRET || '';
const TURN_USERNAME = process.env.TURN_USERNAME || '';
const TURN_PASSWORD = process.env.TURN_PASSWORD || '';
const TURN_TTL = Number(process.env.TURN_TTL) || 86400;
const PUBLIC_DIR = path.join(ROOT, 'public');

const accounts = new Accounts(DB_FILE);
const store = new ChatStore(accounts.db);

const PUSH_TEST = process.env.PUSH_TEST === '1';
/** PUSH_TEST 모드에서 보낸 푸시 기록 */
const testPushes = [];
const push = new PushService({
  db: accounts.db,
  serviceAccount: PUSH_TEST ? null : await loadServiceAccount(),
  transport: PUSH_TEST
    ? async (userId, token, message) => {
        testPushes.push({ userId, token, data: message.data, ttl: message.android.ttl });
        return { ok: true, unregistered: token.startsWith('dead-') };
      }
    : null,
  log,
});

function splitList(value) {
  return (value || '').split(',').map((s) => s.trim()).filter(Boolean);
}

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

/** 사용자별 ICE 서버 목록. TURN_SECRET 이 있으면 coturn REST API 방식의 임시 계정을 만든다. */
function iceServersFor(userId) {
  const servers = [];
  if (STUN_URLS.length) servers.push({ urls: STUN_URLS });
  if (TURN_URLS.length) {
    if (TURN_SECRET) {
      const username = `${Math.floor(Date.now() / 1000) + TURN_TTL}:${userId}`;
      const credential = createHmac('sha1', TURN_SECRET).update(username).digest('base64');
      servers.push({ urls: TURN_URLS, username, credential });
    } else {
      servers.push({ urls: TURN_URLS, username: TURN_USERNAME, credential: TURN_PASSWORD });
    }
  }
  return servers;
}

function clientIp(req) {
  if (TRUST_PROXY) {
    const real = req.headers['x-real-ip'];
    if (typeof real === 'string' && real) return real;
  }
  return req.socket.remoteAddress || '';
}

// ---------------------------------------------------------------------------
// 접속 중인 사용자와 메시지 전송
// ---------------------------------------------------------------------------
/** userId -> { ws, id, name, foreground, sessionHash } */
const clients = new Map();

function send(ws, msg) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function sendTo(userId, msg) {
  const c = clients.get(userId);
  if (c) send(c.ws, msg);
}

const isOnline = (userId) => clients.has(userId);

/** 앱이 꺼져 있거나(연결 없음) 백그라운드에 있으면 푸시로 알린다 */
function shouldPush(userId) {
  const c = clients.get(userId);
  return !c || !c.foreground;
}

function sendPush(userId, data, opts) {
  push.send(userId, data, opts).catch((e) => log('푸시 오류', e));
}

/** 새 메시지를 푸시가 필요한 멤버에게 알린다 */
function notifyMessage(message) {
  if (!push.enabled) return;
  const items = [];
  for (const m of store.members(message.roomId)) {
    if (m.id === message.senderId || !shouldPush(m.id)) continue;
    const room = store.roomFor(message.roomId, m.id);
    if (!room) continue;
    items.push({
      userId: m.id,
      data: {
        type: 'message',
        roomId: message.roomId,
        roomName: room.name,
        isGroup: room.isGroup,
        messageId: message.id,
        senderId: message.senderId,
        senderName: message.senderName,
        body: message.body.length > 500 ? `${message.body.slice(0, 500)}…` : message.body,
        createdAt: message.createdAt,
        unread: room.unread,
      },
      opts: { ttlSec: 7 * 86400 },
    });
  }
  if (items.length) push.sendMany(items).catch((e) => log('푸시 오류', e));
}

/** 방 멤버 각자에게 (멤버 기준으로 계산한) 방 정보를 보낸다 */
function pushRoom(roomId, userIds) {
  const ids = userIds ?? store.members(roomId).map((m) => m.id);
  for (const id of ids) {
    if (!isOnline(id)) continue;
    const room = store.roomFor(roomId, id);
    if (room) sendTo(id, { type: 'room', room: withCall(room) });
  }
}

function withCall(room) {
  return { ...room, activeCall: calls.stateOf(room.id) };
}

function broadcastMessage(roomId, message, senderClientId) {
  for (const m of store.members(roomId)) {
    if (!isOnline(m.id)) continue;
    const out = { type: 'message', message };
    if (senderClientId && m.id === message.senderId) out.clientId = senderClientId;
    sendTo(m.id, out);
  }
}

function postSystemMessage(roomId, text) {
  broadcastMessage(roomId, store.addMessage(roomId, null, 'system', text));
}

function broadcastPresence(userId, online) {
  for (const id of store.interestedIn(userId)) sendTo(id, { type: 'presence', id: userId, online });
}

/** 이름이 바뀌면 본인과 친구/대화 상대에게 알리고, 방 이름이 달라질 수 있으니 방 정보도 다시 보낸다 */
function broadcastProfile(user) {
  const c = clients.get(user.id);
  if (c) c.name = user.name;
  const msg = { type: 'profile', user };
  sendTo(user.id, msg);
  for (const id of store.interestedIn(user.id)) sendTo(id, msg);
  for (const room of store.roomsFor(user.id)) pushRoom(room.id);
}

const calls = new CallHub({ store, sendTo, isOnline, postSystemMessage, shouldPush, push: sendPush, log });

// ---------------------------------------------------------------------------
// 로그인/가입 시도 제한: IP 당 10분에 20회
// ---------------------------------------------------------------------------
const attempts = new Map();
const LIMIT = 20;
const WINDOW_MS = 10 * 60_000;

function rateLimited(ip) {
  const now = Date.now();
  const a = attempts.get(ip);
  if (!a || a.reset < now) {
    attempts.set(ip, { count: 1, reset: now + WINDOW_MS });
    return false;
  }
  a.count += 1;
  return a.count > LIMIT;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, a] of attempts) if (a.reset < now) attempts.delete(ip);
}, WINDOW_MS).unref();

// ---------------------------------------------------------------------------
// HTTP REST API  (인증: Authorization: Bearer <token>)
//
//   POST   /api/signup                 {userId, password, name}  -> {token, user}
//   POST   /api/login                  {userId, password}        -> {token, user}
//   POST   /api/logout
//   GET    /api/me                     -> {user}
//   POST   /api/me                     {name} -> {user}    표시 이름 변경
//   POST   /api/me/password            {currentPassword, newPassword}  다른 기기의 로그인은 해제된다
//   GET    /api/contacts               -> {contacts:[{id,name,alias,online}]}   alias: 내가 붙인 별명 (없으면 null)
//   POST   /api/contacts               {userId} -> {contact}
//   POST   /api/contacts/:userId       {alias} -> {contact}   별명 바꾸기 (빈 문자열이면 지움)
//   DELETE /api/contacts/:userId
//   GET    /api/rooms                  -> {rooms:[room]}
//   POST   /api/rooms                  {members:[id], name?, group?} -> {room}
//   GET    /api/rooms/:id              -> {room}
//   POST   /api/rooms/:id/invite       {userIds:[id]} -> {room}
//   POST   /api/rooms/:id/leave
//   GET    /api/rooms/:id/messages     ?before=<messageId>&limit=50 -> {messages}
//   POST   /api/rooms/:id/read         {messageId}
//   POST   /api/rooms/:id/decline-call 수신 거절 (앱이 서버에 연결되지 않은 상태에서 알림의 거절 버튼을 눌렀을 때)
//   POST   /api/push/register          {token, platform?}  FCM 기기 토큰 등록 (로그인 세션에 묶임)
//   POST   /api/push/unregister        {token}
//
//   room = {id, name, isGroup, members:[{id,name}], lastMessage, unread, activeCall}
//   message = {id, roomId, senderId, senderName, kind:'text'|'system', body, createdAt}
// ---------------------------------------------------------------------------
class HttpError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readJson(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError('too_large', '요청이 너무 큽니다', 413));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(new HttpError('bad_json', '잘못된 요청 형식입니다', 400));
      }
    });
    req.on('error', reject);
  });
}

function bearer(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
}

function requireUser(req) {
  const user = accounts.userForToken(bearer(req));
  if (!user) throw new HttpError('unauthorized', '로그인이 필요합니다', 401);
  return user;
}

async function handleApi(req, res, url, query) {
  const method = req.method;
  let m;
  try {
    // ---- 계정 ----
    if (method === 'POST' && (url === '/api/signup' || url === '/api/login')) {
      if (rateLimited(clientIp(req))) {
        throw new HttpError('rate_limited', '시도 횟수가 너무 많습니다. 잠시 후 다시 시도하세요', 429);
      }
      const body = await readJson(req);
      const result =
        url === '/api/signup'
          ? await accounts.signup(body.userId, body.name, body.password)
          : await accounts.login(body.userId, body.password);
      log(`${url === '/api/signup' ? '가입' : '로그인'}: ${result.user.id}`);
      return json(res, 200, result);
    }
    if (method === 'POST' && url === '/api/logout') {
      const token = bearer(req);
      const user = accounts.userForToken(token);
      accounts.logout(token);
      if (user) clients.get(user.id)?.ws.close(4001, 'logout');
      return json(res, 200, { ok: true });
    }

    const me = requireUser(req);

    if (method === 'GET' && url === '/api/me') return json(res, 200, { user: me });
    if (method === 'POST' && url === '/api/me') {
      const body = await readJson(req);
      const user = accounts.updateName(me.id, body.name);
      if (user.name !== me.name) {
        log(`이름 변경: ${me.id} ${me.name} -> ${user.name}`);
        broadcastProfile(user);
      }
      return json(res, 200, { user });
    }
    if (method === 'POST' && url === '/api/me/password') {
      if (rateLimited(clientIp(req))) {
        throw new HttpError('rate_limited', '시도 횟수가 너무 많습니다. 잠시 후 다시 시도하세요', 429);
      }
      const body = await readJson(req);
      const token = bearer(req);
      await accounts.changePassword(me.id, token, body.currentPassword, body.newPassword);
      log(`비밀번호 변경: ${me.id}`);
      // 다른 기기(지워진 세션)로 접속 중이면 끊는다
      const c = clients.get(me.id);
      if (c && c.sessionHash !== accounts.sessionHash(token)) {
        send(c.ws, { type: 'error', code: 'auth_failed' });
        c.ws.close(4001, 'password changed');
      }
      return json(res, 200, { ok: true });
    }

    // ---- 푸시 ----
    if (method === 'POST' && url === '/api/push/register') {
      const body = await readJson(req);
      try {
        push.register(me.id, accounts.sessionHash(bearer(req)), body.token, body.platform);
      } catch (e) {
        if (e.code === 'bad_token') throw new HttpError('bad_token', e.message, 400);
        throw e;
      }
      return json(res, 200, { ok: true, enabled: push.enabled });
    }
    if (method === 'POST' && url === '/api/push/unregister') {
      const body = await readJson(req);
      push.unregister(me.id, body.token);
      return json(res, 200, { ok: true });
    }

    // ---- 친구 ----
    if (url === '/api/contacts') {
      if (method === 'GET') {
        const contacts = store.contacts(me.id).map((c) => ({ ...c, online: isOnline(c.id) }));
        return json(res, 200, { contacts });
      }
      if (method === 'POST') {
        const body = await readJson(req);
        const contact = store.addContact(me.id, body.userId);
        return json(res, 200, { contact: { ...contact, online: isOnline(contact.id) } });
      }
    }
    if ((m = url.match(/^\/api\/contacts\/([^/]+)$/))) {
      const contactId = decodeURIComponent(m[1]);
      if (method === 'DELETE') {
        store.removeContact(me.id, contactId);
        return json(res, 200, { ok: true });
      }
      if (method === 'POST') {
        // 별명 바꾸기. 이름 없는 방은 별명으로 불리므로 그 친구와 함께 있는 방 정보를 다시 보낸다.
        const body = await readJson(req);
        const contact = store.setAlias(me.id, contactId, body.alias);
        for (const room of store.roomsFor(me.id)) {
          if (room.members.some((u) => u.id === contact.id)) pushRoom(room.id, [me.id]);
        }
        return json(res, 200, { contact: { ...contact, online: isOnline(contact.id) } });
      }
    }

    // ---- 대화방 ----
    if (url === '/api/rooms') {
      if (method === 'GET') return json(res, 200, { rooms: store.roomsFor(me.id).map(withCall) });
      if (method === 'POST') {
        const body = await readJson(req);
        const { roomId, created } = store.createRoom(me.id, body.members, { name: body.name, group: !!body.group });
        if (created) {
          log(`대화방 생성: ${roomId} by ${me.id}`);
          pushRoom(roomId);
        }
        return json(res, 200, { room: withCall(store.roomFor(roomId, me.id)) });
      }
    }
    if ((m = url.match(/^\/api\/rooms\/(\d+)(?:\/(invite|leave|messages|read|decline-call))?$/))) {
      const roomId = Number(m[1]);
      const action = m[2];
      store.requireMember(roomId, me.id);

      if (!action && method === 'GET') return json(res, 200, { room: withCall(store.roomFor(roomId, me.id)) });

      if (action === 'messages' && method === 'GET') {
        return json(res, 200, { messages: store.messages(roomId, query.get('before'), query.get('limit')) });
      }
      if (action === 'read' && method === 'POST') {
        const body = await readJson(req);
        store.markRead(roomId, me.id, body.messageId);
        return json(res, 200, { ok: true });
      }
      if (action === 'decline-call' && method === 'POST') {
        calls.decline(me.id, roomId);
        return json(res, 200, { ok: true });
      }
      if (action === 'invite' && method === 'POST') {
        const body = await readJson(req);
        const added = store.invite(roomId, me.id, body.userIds);
        if (added.length) {
          postSystemMessage(roomId, `${me.name}님이 ${added.map((u) => u.name).join(', ')}님을 초대했습니다`);
          pushRoom(roomId);
        }
        return json(res, 200, { room: withCall(store.roomFor(roomId, me.id)) });
      }
      if (action === 'leave' && method === 'POST') {
        calls.leftRoom(me.id, roomId);
        const { deleted } = store.leave(roomId, me.id);
        sendTo(me.id, { type: 'room-removed', roomId });
        if (!deleted) {
          postSystemMessage(roomId, `${me.name}님이 나갔습니다`);
          pushRoom(roomId);
        }
        return json(res, 200, { ok: true });
      }
    }
    throw new HttpError('not_found', '없는 API 입니다', 404);
  } catch (e) {
    if (e instanceof AccountError || e instanceof ChatError || e instanceof HttpError) {
      return json(res, e.status, { error: e.code, message: e.message });
    }
    log('API 오류', e);
    return json(res, 500, { error: 'server_error', message: '서버 오류가 발생했습니다' });
  }
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', 'http://localhost');
  const url = u.pathname;
  if (url.startsWith('/api/')) return handleApi(req, res, url, u.searchParams);
  if (url === '/health') return json(res, 200, { ok: true, online: clients.size, push: push.enabled });
  if (PUSH_TEST && url === '/test/pushes') return json(res, 200, { pushes: testPushes.splice(0) });
  if (url === '/' || url === '/index.html') {
    try {
      const html = await readFile(path.join(PUBLIC_DIR, 'index.html'));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
    } catch {
      res.writeHead(500);
      res.end('index.html not found');
    }
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

// ---------------------------------------------------------------------------
// WebSocket (경로 /ws)
//
// 클라이언트 -> 서버
//   {type:'auth', token, foreground?}                      접속 후 첫 메시지 (foreground 기본 true)
//   {type:'app-state', foreground}                         앱이 화면에 보이는지. false 면 메시지/전화를 푸시로도 보낸다
//   {type:'msg', roomId, body, clientId}                   메시지 보내기
//   {type:'call-start', roomId, callType:'audio'|'video'}  통화 시작 (진행 중이면 참가)
//   {type:'call-join', roomId}                             통화 받기/참가
//   {type:'call-decline', roomId}                          수신 거절
//   {type:'call-leave', roomId}                            통화 나가기
//   {type:'rtc', roomId, to, kind:'offer'|'answer'|'ice', sdp?, candidate?}
//
// 서버 -> 클라이언트
//   {type:'registered', id, name, iceServers}
//   {type:'presence', id, online}
//   {type:'profile', user:{id,name}}      본인 또는 친구/대화 상대의 이름이 바뀜
//   {type:'message', message, clientId?}
//   {type:'room', room} / {type:'room-removed', roomId}
//   {type:'call-ring', roomId, roomName, isGroup, callType, from, fromName, startedAt}  (다시 접속하면 다시 보냄)
//   {type:'call-joined', roomId, callType, participants:[{id,name}]}   (나보다 먼저 있던 참가자)
//   {type:'call-peer-joined', roomId, user:{id,name}}
//   {type:'call-peer-left', roomId, userId}
//   {type:'call-ended', roomId, reason}   reason: ended|declined|no_answer|canceled|missed|full|not_found|answered_elsewhere
//   {type:'call-state', roomId, call:null|{callType, participants:[id], startedAt}}
//   {type:'rtc', roomId, from, kind, sdp?, candidate?}
//   {type:'error', code, message?}        code: auth_failed | replaced | ...
// ---------------------------------------------------------------------------
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

wss.on('connection', (ws, req) => {
  let me = null;
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });
  const authTimer = setTimeout(() => {
    if (!me) ws.close(4000, 'auth timeout');
  }, 10_000);

  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      send(ws, { type: 'error', code: 'bad_json' });
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'auth') {
      if (me) return send(ws, { type: 'error', code: 'already_registered' });
      const user = accounts.userForToken(msg.token);
      if (!user) {
        send(ws, { type: 'error', code: 'auth_failed' });
        ws.close(4001, 'auth failed');
        return;
      }
      clearTimeout(authTimer);
      // 같은 계정으로 다른 기기에서 접속하면 기존 연결을 끊는다
      const old = clients.get(user.id);
      if (old) {
        calls.disconnected(old.id);
        clients.delete(user.id);
        send(old.ws, { type: 'error', code: 'replaced' });
        old.ws.close(4002, 'replaced');
      }
      me = {
        ws,
        id: user.id,
        name: user.name,
        foreground: msg.foreground !== false,
        sessionHash: accounts.sessionHash(msg.token),
      };
      clients.set(user.id, me);
      log(`접속: ${me.id} (${clientIp(req)}) 현재 ${clients.size}명`);
      send(ws, { type: 'registered', id: me.id, name: me.name, iceServers: iceServersFor(me.id) });
      if (!old) broadcastPresence(me.id, true);
      calls.resendRings(me.id);
      return;
    }

    if (!me) return send(ws, { type: 'error', code: 'not_registered' });

    try {
      switch (msg.type) {
        case 'msg': {
          store.requireMember(msg.roomId, me.id);
          const message = store.addMessage(msg.roomId, me.id, 'text', msg.body);
          const clientId = typeof msg.clientId === 'string' ? msg.clientId.slice(0, 64) : undefined;
          broadcastMessage(message.roomId, message, clientId);
          notifyMessage(message);
          return;
        }
        case 'app-state':
          me.foreground = msg.foreground !== false;
          return;
        case 'call-start':
          return calls.start(me, msg.roomId, msg.callType);
        case 'call-join':
          return calls.join(me, msg.roomId);
        case 'call-decline':
          return calls.decline(me.id, msg.roomId);
        case 'call-leave':
          return calls.leave(me.id);
        case 'rtc':
          return calls.relay(me, msg);
        default:
          send(ws, { type: 'error', code: 'unknown_type' });
      }
    } catch (e) {
      if (e instanceof ChatError) send(ws, { type: 'error', code: e.code, message: e.message });
      else {
        log('WS 처리 오류', e);
        send(ws, { type: 'error', code: 'server_error' });
      }
    }
  });

  ws.on('close', () => {
    clearTimeout(authTimer);
    if (!me) return;
    if (clients.get(me.id) !== me) return; // 다른 기기 접속으로 이미 교체됨
    clients.delete(me.id);
    calls.disconnected(me.id);
    log(`퇴장: ${me.id} 현재 ${clients.size}명`);
    broadcastPresence(me.id, false);
  });
});

// 응답 없는 연결 정리 (30초 주기)
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30_000);
wss.on('close', () => clearInterval(heartbeat));

server.listen(PORT, () => {
  log(`서버 실행: http://0.0.0.0:${PORT}  (WebSocket: /ws, DB: ${DB_FILE})`);
  log(`푸시: ${PUSH_TEST ? '테스트 모드 (기록만)' : push.enabled ? `FCM (${push.sa.project_id})` : '미설정 (앱이 꺼져 있으면 전화/메시지를 받을 수 없음)'}`);
  log(`TURN: ${TURN_URLS.length ? TURN_URLS.join(', ') : '미설정 (일부 네트워크에서는 통화 연결이 안 될 수 있음)'}`);
});
