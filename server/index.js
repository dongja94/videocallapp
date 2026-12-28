import http from 'node:http';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { Accounts, AccountError } from './accounts.js';
import { ChatStore, ChatError } from './chat.js';
import { CallHub } from './calls.js';
import { PushService, loadServiceAccount } from './push.js';
import * as sso from './sso.js';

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
//   PUBLIC_URL     외부에서 접속하는 주소 (SSO redirect_uri 에 씀, 기본 http://localhost:<PORT>)
//   SSO_ISSUER / SSO_CLIENT_ID / SSO_CLIENT_SECRET / SSO_WEBHOOK_SECRET   Begent 계정(SSO) 로그인 (sso.js 참고).
//                  SSO_CLIENT_ID 가 없으면 예전처럼 아이디/비밀번호로 가입·로그인한다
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
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
/** 웹/PC 앱의 SSO 콜백 주소 (SSO 에 등록한 값과 정확히 같아야 함) */
const SSO_REDIRECT = `${PUBLIC_URL}/auth/sso/callback`;
/** Android 앱의 SSO 콜백 (커스텀 스킴). 앱이 code 를 받아 /api/auth/sso/exchange 로 보낸다 */
const SSO_APP_REDIRECTS = ['videocall://oauth/callback'];
const PUBLIC_DIR = path.join(ROOT, 'public');
/** 웹 클라이언트 정적 파일 (경로 -> public/ 안의 파일) */
const STATIC_FILES = { 'app.js': 'app.js', 'app.css': 'app.css', 'icon.png': 'icon.png', 'favicon.ico': 'icon.png' };
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self' ws: wss:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
};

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
// 한 사용자가 여러 기기(휴대폰, PC 앱, 브라우저)로 동시에 접속할 수 있다.
/** userId -> Map<connId, conn>   conn = { ws, connId, id, name, guest, platform, foreground, sessionHash } */
const clients = new Map();
/** connId -> conn */
const conns = new Map();
const PLATFORMS = new Set(['android', 'desktop', 'web']);

function send(ws, msg) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

/** 사용자의 모든 기기로 보낸다 */
function sendTo(userId, msg) {
  const map = clients.get(userId);
  if (!map) return;
  const data = JSON.stringify(msg);
  for (const c of map.values()) if (c.ws.readyState === c.ws.OPEN) c.ws.send(data);
}

function sendToConn(connId, msg) {
  const c = conns.get(connId);
  if (c) send(c.ws, msg);
}

function sendToOthers(userId, exceptConnId, msg) {
  const map = clients.get(userId);
  if (!map) return;
  for (const c of map.values()) if (c.connId !== exceptConnId) send(c.ws, msg);
}

const isOnline = (userId) => clients.has(userId);

/**
 * 휴대폰으로 푸시를 보낼지 (푸시는 Android 만 받는다)
 *   message: 어느 기기에서도 앱을 보고 있지 않을 때 (PC 에서 읽고 있으면 휴대폰은 조용히)
 *   call:    휴대폰 앱이 화면에 떠 있지 않을 때 (PC 와 휴대폰이 함께 울린다)
 */
function shouldPush(userId, kind = 'message') {
  const map = clients.get(userId);
  if (!map) return true;
  const list = [...map.values()];
  if (kind === 'call') return !list.some((c) => c.platform === 'android' && c.foreground);
  return !list.some((c) => c.foreground);
}

function addConn(c) {
  conns.set(c.connId, c);
  let map = clients.get(c.id);
  const first = !map;
  if (!map) clients.set(c.id, (map = new Map()));
  map.set(c.connId, c);
  return first;
}

/** @returns {boolean} 그 사용자의 마지막 연결이었는지 */
function removeConn(c) {
  conns.delete(c.connId);
  const map = clients.get(c.id);
  if (!map || !map.delete(c.connId)) return false;
  if (map.size) return false;
  clients.delete(c.id);
  return true;
}

/** 조건에 맞는 연결을 끊는다 (로그아웃, 비밀번호 변경) */
function closeConns(userId, pred, code, reason) {
  for (const c of [...(clients.get(userId)?.values() ?? [])]) {
    if (!pred(c)) continue;
    send(c.ws, { type: 'error', code: 'auth_failed' });
    c.ws.close(code, reason);
  }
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
  for (const c of clients.get(user.id)?.values() ?? []) c.name = user.name;
  const msg = { type: 'profile', user };
  sendTo(user.id, msg);
  for (const id of store.interestedIn(user.id)) sendTo(id, msg);
  for (const room of store.roomsFor(user.id)) pushRoom(room.id);
}

const calls = new CallHub({ store, sendTo, sendToConn, sendToOthers, isOnline, postSystemMessage, shouldPush, push: sendPush, log });

/** 방에 새 멤버가 들어왔음을 알린다 */
function announceJoin(roomId, user, how) {
  postSystemMessage(roomId, `${user.name}님이 ${how}`);
  pushRoom(roomId);
}

// 만료된 세션과 손님 정리 (1시간마다)
setInterval(() => {
  accounts.purgeExpired();
  const removed = store.removeExpiredGuests();
  const rooms = new Set(removed.map((r) => r.roomId));
  for (const roomId of rooms) if (store.roomFor(roomId, '')) pushRoom(roomId);
  if (removed.length) log(`만료된 손님 ${removed.length}명을 방에서 내보냄`);
}, 3600_000).unref();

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
// Begent 계정(SSO) 로그인 결과 보관
//   ticket:    웹 콜백 → 웹 페이지로 넘기는 1회용 코드 (2분). 토큰을 URL 에 싣지 않기 위해 쓴다
//   linkToken: 처음 들어온 SSO 사용자가 "기존 계정 연결 / 새로 시작" 을 고르는 동안 SSO 정보를 서버에 보관 (10분)
// 둘 다 서버 메모리에만 있고, 클라이언트가 보낸 sub 는 믿지 않는다
// ---------------------------------------------------------------------------
const ssoTickets = new Map(); // ticket -> {claims, exp}
const ssoPending = new Map(); // linkToken -> {claims, exp}
setInterval(() => {
  const now = Date.now();
  for (const m of [ssoTickets, ssoPending]) for (const [k, v] of m) if (v.exp < now) m.delete(k);
}, 60_000).unref();

function takeOnce(map, key) {
  const v = typeof key === 'string' ? map.get(key) : undefined;
  if (!v) return null;
  map.delete(key);
  return v.exp >= Date.now() ? v : null;
}

/** 검증된 SSO 클레임 → 연결된 계정이면 {token, user}, 처음이면 {needLink, linkToken, profile} */
function ssoResult(claims) {
  const session = accounts.ssoLogin(claims.sub);
  if (session) {
    log(`SSO 로그인: ${session.user.id}`);
    return session;
  }
  const linkToken = randomBytes(24).toString('base64url');
  ssoPending.set(linkToken, { claims, exp: Date.now() + 10 * 60_000 });
  return {
    needLink: true,
    linkToken,
    profile: { name: claims.name || '', username: claims.preferred_username || '' },
  };
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const SECURE_COOKIE = PUBLIC_URL.startsWith('https:') ? '; Secure' : '';

function readRaw(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError('too_large', '요청이 너무 큽니다', 413)); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** /auth/sso/* (웹 페이지 이동과 웹훅) */
async function handleSso(req, res, url, query) {
  const redirect = (location, cookie) => {
    res.writeHead(302, { location, 'cache-control': 'no-store', ...(cookie ? { 'set-cookie': cookie } : {}) });
    res.end();
  };
  if (!sso.enabled) return json(res, 404, { error: 'sso_disabled', message: 'SSO 로그인이 설정되지 않았습니다' });

  if (req.method === 'GET' && url === '/auth/sso/start') {
    const { url: to, txCookie } = sso.startLogin({ redirectUri: SSO_REDIRECT, returnTo: query.get('return') || '/' });
    return redirect(to, `sso_tx=${txCookie}; HttpOnly; SameSite=Lax; Path=/auth/sso; Max-Age=600${SECURE_COOKIE}`);
  }
  if (req.method === 'GET' && url === '/auth/sso/callback') {
    const clear = `sso_tx=; HttpOnly; SameSite=Lax; Path=/auth/sso; Max-Age=0${SECURE_COOKIE}`;
    try {
      const { claims, returnTo } = await sso.finishLogin({ query, txCookie: parseCookies(req).sso_tx, redirectUri: SSO_REDIRECT });
      const ticket = randomBytes(24).toString('base64url');
      ssoTickets.set(ticket, { claims, exp: Date.now() + 2 * 60_000 });
      return redirect(`${returnTo}#sso=${ticket}`, clear);
    } catch (e) {
      log('SSO 콜백 실패:', e.message);
      return redirect(`${sso.safePath(e.returnTo)}#sso_error=${encodeURIComponent(e.message)}`, clear);
    }
  }
  if (req.method === 'POST' && url === '/auth/sso/webhook') {
    let ev;
    try {
      ev = sso.verifyWebhook(await readRaw(req), req.headers['x-sso-signature']);
    } catch {
      res.writeHead(401);
      return res.end();
    }
    const sub = ev?.data?.sub;
    if (ev.type === 'user.deleted' && sub) {
      const userId = accounts.ssoDeleted(sub);
      if (userId) {
        log(`SSO 탈퇴: ${userId} 의 로그인을 모두 해제`);
        closeConns(userId, () => true, 4001, 'sso account deleted');
      }
    }
    // user.updated: 이름은 앱 안에서 따로 정하므로 바꾸지 않는다. user.logout: 여러 기기 로그인을 유지하려고 무시
    res.writeHead(200);
    return res.end();
  }
  res.writeHead(404);
  res.end('not found');
}

// ---------------------------------------------------------------------------
// HTTP REST API  (인증: Authorization: Bearer <token>)
//
//   GET    /api/auth/config            -> {sso:{enabled, issuer, clientId, accountUrl, appRedirect}}
//   POST   /api/auth/sso/ticket        {ticket}  웹 콜백(/auth/sso/callback)이 넘긴 1회용 코드
//   POST   /api/auth/sso/exchange      {code, code_verifier, redirect_uri}  Android 앱 (커스텀 스킴 콜백)
//          둘 다 -> {token, user}  또는 처음 들어온 Begent 계정이면 {needLink:true, linkToken, profile:{name, username}}
//   POST   /api/auth/sso/link          {linkToken, mode:'existing', userId, password} | {linkToken, mode:'new'} -> {token, user}
//   POST   /api/signup                 {userId, password, name}  -> {token, user}   (SSO 를 쓰면 막힘)
//   POST   /api/login                  {userId, password}        -> {token, user}   (예전 앱 호환용)
//   POST   /api/logout                 -> {ok, ssoLogout?}  웹은 ssoLogout 으로 이동해 Begent 계정에서도 로그아웃
//   GET    /api/me                     -> {user}
//   POST   /api/me                     {name?, searchable?} -> {user}    표시 이름 변경, 사용자 검색에 나올지 설정
//   GET    /api/users/search?q=        -> {users:[{id,name,contact}]}  아이디 앞부분/이름 일부로 검색 (2자 이상, 최대 20명)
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
//   GET    /api/meetings/:code         (로그인 불필요) 링크의 방 정보 {meeting:{code,name,meeting,guestAllowed,memberCount,inCall}}
//   POST   /api/guest                  (로그인 불필요) {name, code} -> {token, user, room}  손님으로 회의방 입장 (세션 24시간)
//   POST   /api/meetings               {name?} -> {room}   회의방 만들기 (초대 링크 포함)
//   POST   /api/meetings/:code/join    -> {room}   링크로 방 들어가기 (손님은 회의방만)
//   POST   /api/rooms/:id/link         -> {room}   단체방 초대 링크 만들기/새로 만들기
//   DELETE /api/rooms/:id/link         -> {room}   초대 링크 끄기
//   손님 토큰으로는 /api/me, /api/rooms(조회/메시지/읽음/나가기), /api/meetings/:code/join 만 쓸 수 있다
//
//   room = {id, name, isGroup, meeting, inviteCode, members:[{id,name,guest?}], lastMessage, unread, activeCall}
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
    // ---- Begent 계정(SSO) ----
    if (method === 'GET' && url === '/api/auth/config') {
      return json(res, 200, {
        sso: sso.enabled
          ? { enabled: true, issuer: sso.ISSUER, clientId: sso.CLIENT_ID, accountUrl: sso.accountUrl, appRedirect: SSO_APP_REDIRECTS[0] }
          : { enabled: false },
      });
    }
    if (method === 'POST' && url.startsWith('/api/auth/sso/')) {
      if (!sso.enabled) throw new HttpError('sso_disabled', 'SSO 로그인이 설정되지 않았습니다', 404);
      if (rateLimited(clientIp(req))) {
        throw new HttpError('rate_limited', '시도 횟수가 너무 많습니다. 잠시 후 다시 시도하세요', 429);
      }
      const body = await readJson(req);
      if (url === '/api/auth/sso/ticket') {
        const t = takeOnce(ssoTickets, body.ticket);
        if (!t) throw new HttpError('bad_ticket', '로그인 정보가 만료되었습니다. 다시 로그인하세요', 400);
        return json(res, 200, ssoResult(t.claims));
      }
      if (url === '/api/auth/sso/exchange') {
        if (!SSO_APP_REDIRECTS.includes(body.redirect_uri)) throw new HttpError('bad_redirect', '허용되지 않은 redirect_uri 입니다', 400);
        let claims;
        try {
          const tokens = await sso.exchangeCode({ code: body.code, redirectUri: body.redirect_uri, codeVerifier: body.code_verifier });
          claims = await sso.verifyIdToken(tokens.id_token);
        } catch (e) {
          log('SSO 교환 실패:', e.message);
          throw new HttpError('sso_failed', `로그인에 실패했습니다: ${e.message}`, 401);
        }
        return json(res, 200, ssoResult(claims));
      }
      if (url === '/api/auth/sso/link') {
        const p = typeof body.linkToken === 'string' ? ssoPending.get(body.linkToken) : undefined;
        if (!p || p.exp < Date.now()) throw new HttpError('bad_link_token', '시간이 지났습니다. 다시 로그인하세요', 400);
        const { claims } = p;
        let result;
        if (body.mode === 'existing') {
          result = await accounts.linkExisting(claims.sub, body.userId, body.password);
          log(`SSO 연결(기존 계정): ${result.user.id}`);
        } else if (body.mode === 'new') {
          result = accounts.createSsoUser(claims.sub, claims.preferred_username, claims.name);
          log(`SSO 가입(새 계정): ${result.user.id}`);
        } else {
          throw new HttpError('bad_mode', "mode 는 'existing' 또는 'new' 입니다", 400);
        }
        ssoPending.delete(body.linkToken);
        return json(res, 200, result);
      }
      throw new HttpError('not_found', '없는 API 입니다', 404);
    }

    // ---- 계정 ----
    if (method === 'POST' && url === '/api/signup' && sso.enabled) {
      throw new HttpError('signup_moved', 'Begent 계정으로 가입하세요. 로그인 화면의 "Begent 계정으로 로그인" 에서 가입할 수 있습니다', 410);
    }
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
      if (user) {
        const hash = accounts.sessionHash(token);
        for (const c of [...(clients.get(user.id)?.values() ?? [])]) if (c.sessionHash === hash) c.ws.close(4001, 'logout');
      }
      return json(res, 200, { ok: true, ...(sso.enabled && user && !user.guest ? { ssoLogout: sso.logoutUrl(`${PUBLIC_URL}/`) } : {}) });
    }

    // ---- 회의 링크 (로그인 없이) ----
    if (method === 'GET' && (m = url.match(/^\/api\/meetings\/([^/]+)$/))) {
      // 링크를 연 사람에게 보여 줄 방 정보 (이름, 인원, 통화 중인지)
      const room = store.roomByCode(decodeURIComponent(m[1]));
      if (!room) throw new HttpError('link_not_found', '없거나 만료된 링크입니다', 404);
      const members = store.members(room.id);
      const call = calls.stateOf(room.id);
      return json(res, 200, {
        meeting: {
          code: room.invite_code,
          name: room.name || members.map((u) => u.name).slice(0, 4).join(', '),
          meeting: !!room.meeting,
          guestAllowed: !!room.meeting,
          memberCount: members.length,
          inCall: call ? call.participants.length : 0,
        },
      });
    }
    if (method === 'POST' && url === '/api/guest') {
      // 손님으로 회의방 들어가기: {name, code} -> {token, user, room}
      if (rateLimited(clientIp(req))) {
        throw new HttpError('rate_limited', '시도 횟수가 너무 많습니다. 잠시 후 다시 시도하세요', 429);
      }
      const body = await readJson(req);
      const room = store.roomByCode(body.code);
      if (!room) throw new HttpError('link_not_found', '없거나 만료된 링크입니다', 404);
      if (!room.meeting) throw new HttpError('login_required', '로그인해야 들어갈 수 있는 방입니다', 403);
      const result = accounts.createGuest(body.name);
      const { roomId } = store.joinByCode(body.code, result.user);
      log(`손님 입장: ${result.user.id} (${result.user.name}) -> 방 ${roomId}`);
      announceJoin(roomId, result.user, '손님으로 들어왔습니다');
      return json(res, 200, { ...result, room: withCall(store.roomFor(roomId, result.user.id)) });
    }

    const me = requireUser(req);

    // 손님은 자기가 들어간 회의방만 쓸 수 있다
    if (me.guest) {
      const allowed =
        (method === 'GET' && (url === '/api/me' || url === '/api/rooms')) ||
        /^\/api\/rooms\/\d+(\/(messages|read|leave))?$/.test(url) ||
        /^\/api\/meetings\/[^/]+\/join$/.test(url);
      if (!allowed) throw new HttpError('guest_forbidden', '손님은 사용할 수 없는 기능입니다. 회원가입 후 이용하세요', 403);
    }

    if (method === 'GET' && url === '/api/me') return json(res, 200, { user: me });
    if (method === 'POST' && url === '/api/me') {
      const body = await readJson(req);
      let { name, searchable } = me;
      if (body.searchable !== undefined) {
        accounts.setSearchable(me.id, body.searchable);
        searchable = body.searchable;
      }
      if (body.name !== undefined) {
        name = accounts.updateName(me.id, body.name).name;
        if (name !== me.name) {
          log(`이름 변경: ${me.id} ${me.name} -> ${name}`);
          broadcastProfile({ id: me.id, name });
        }
      }
      return json(res, 200, { user: { id: me.id, name, guest: false, searchable } });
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
      const hash = accounts.sessionHash(token);
      closeConns(me.id, (c) => c.sessionHash !== hash, 4001, 'password changed');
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

    // ---- 사용자 검색 ----
    if (method === 'GET' && url === '/api/users/search') {
      const contacts = new Set(store.contacts(me.id).map((c) => c.id));
      const users = accounts.search(me.id, query.get('q')).map((u) => ({ ...u, contact: contacts.has(u.id) }));
      return json(res, 200, { users });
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

    // ---- 회의방 / 초대 링크 ----
    if (method === 'POST' && url === '/api/meetings') {
      const body = await readJson(req);
      const name = typeof body.name === 'string' && body.name.trim() ? body.name : `${me.name}님의 회의`;
      const roomId = store.createMeeting(me.id, name);
      log(`회의방 생성: ${roomId} by ${me.id}`);
      pushRoom(roomId);
      return json(res, 200, { room: withCall(store.roomFor(roomId, me.id)) });
    }
    if (method === 'POST' && (m = url.match(/^\/api\/meetings\/([^/]+)\/join$/))) {
      const { roomId, added } = store.joinByCode(decodeURIComponent(m[1]), me);
      if (added) {
        log(`링크로 입장: ${me.id} -> 방 ${roomId}`);
        announceJoin(roomId, me, me.guest ? '손님으로 들어왔습니다' : '링크로 들어왔습니다');
      }
      return json(res, 200, { room: withCall(store.roomFor(roomId, me.id)) });
    }
    if ((m = url.match(/^\/api\/rooms\/(\d+)\/link$/))) {
      // 초대 링크 만들기/새로 만들기(POST), 끄기(DELETE)
      const roomId = Number(m[1]);
      if (method === 'POST') store.resetInviteCode(roomId, me.id);
      else if (method === 'DELETE') store.clearInviteCode(roomId, me.id);
      else throw new HttpError('not_found', '없는 API 입니다', 404);
      pushRoom(roomId);
      return json(res, 200, { room: withCall(store.roomFor(roomId, me.id)) });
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
  if (url.startsWith('/auth/sso/')) return handleSso(req, res, url, u.searchParams).catch((e) => {
    log('SSO 처리 오류', e);
    if (!res.headersSent) json(res, 500, { error: 'server_error', message: '서버 오류가 발생했습니다' });
  });
  if (url === '/health') return json(res, 200, { ok: true, online: clients.size, connections: conns.size, push: push.enabled });
  if (PUSH_TEST && url === '/test/pushes') return json(res, 200, { pushes: testPushes.splice(0) });
  // 웹 클라이언트 (브라우저와 PC 앱이 함께 쓴다). /m/<코드> 는 회의 링크
  const file = url === '/' || url === '/index.html' || /^\/m\/[^/]+\/?$/.test(url) ? 'index.html' : STATIC_FILES[url.slice(1)];
  if (file) {
    try {
      const data = await readFile(path.join(PUBLIC_DIR, file));
      res.writeHead(200, {
        'content-type': CONTENT_TYPES[path.extname(file)] ?? 'application/octet-stream',
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        ...(file === 'index.html' ? { 'content-security-policy': CSP } : {}),
      });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end('not found');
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
//   {type:'auth', token, foreground?, platform?}           접속 후 첫 메시지 (foreground 기본 true,
//                                                          platform: android(기본) | desktop | web)
//   {type:'app-state', foreground}                         앱이 화면에 보이는지. false 면 메시지/전화를 푸시로도 보낸다
//   {type:'msg', roomId, body, clientId}                   메시지 보내기
//   {type:'call-start', roomId, callType:'audio'|'video'}  통화 시작 (진행 중이면 참가)
//   {type:'call-join', roomId}                             통화 받기/참가
//   {type:'call-decline', roomId}                          수신 거절
//   {type:'call-leave', roomId}                            통화 나가기
//   {type:'rtc', roomId, to, kind:'offer'|'answer'|'ice', sdp?, candidate?}
//
// 서버 -> 클라이언트
//   {type:'registered', id, name, guest, iceServers}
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
//   {type:'error', code, message?}        code: auth_failed | ...
//   한 계정으로 여러 기기가 동시에 접속할 수 있다 (예전의 replaced 는 더 이상 보내지 않음)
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
      me = {
        ws,
        connId: randomUUID(),
        id: user.id,
        name: user.name,
        guest: user.guest,
        platform: PLATFORMS.has(msg.platform) ? msg.platform : 'android',
        foreground: msg.foreground !== false,
        sessionHash: accounts.sessionHash(msg.token),
      };
      const first = addConn(me);
      log(`접속: ${me.id} [${me.platform}] (${clientIp(req)}) 현재 ${clients.size}명 / 연결 ${conns.size}개`);
      send(ws, { type: 'registered', id: me.id, name: me.name, guest: me.guest, iceServers: iceServersFor(me.id) });
      if (first) broadcastPresence(me.id, true);
      calls.resendRings(me.id, me.connId);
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
          return calls.leave(me.id, { connId: me.connId });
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
    const last = removeConn(me);
    calls.disconnected(me.id, me.connId);
    log(`퇴장: ${me.id} [${me.platform}] 현재 ${clients.size}명 / 연결 ${conns.size}개`);
    if (last) broadcastPresence(me.id, false);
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
  log(`로그인: ${sso.enabled ? `Begent 계정 (SSO ${sso.ISSUER}, client ${sso.CLIENT_ID}, 콜백 ${SSO_REDIRECT})` : '아이디/비밀번호 (SSO 미설정)'}`);
  log(`TURN: ${TURN_URLS.length ? TURN_URLS.join(', ') : '미설정 (일부 네트워크에서는 통화 연결이 안 될 수 있음)'}`);
});
