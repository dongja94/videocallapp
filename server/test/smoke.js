// 서버 스모크 테스트: node test/smoke.js
// 임시 포트와 임시 DB로 서버를 띄운 뒤 계정, 친구, 대화방/메시지, 다자간 통화 시그널링을 검증한다.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import WebSocket from 'ws';

const PORT = 18080 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(path.join(tmpdir(), 'videocall-test-'));
const server = spawn(process.execPath, ['index.js'], {
  cwd: root,
  env: { ...process.env, PORT: String(PORT), DB_FILE: path.join(tmp, 'test.db'), TURN_URLS: 'turn:127.0.0.1:3478', TURN_SECRET: 'test', PUSH_TEST: '1', NODE_NO_WARNINGS: '1' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await new Promise((resolve) => server.stdout.once('data', resolve));

async function api(method, url, body, token) {
  const res = await fetch(BASE + url, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

const pushes = async () => (await (await fetch(`${BASE}/test/pushes`)).json()).pushes;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function wsClient(label, token, extra = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const queue = [];
  const waiters = [];
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    const i = waiters.findIndex((w) => w.match(m));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(m);
    else queue.push(m);
  });
  const c = {
    ws,
    label,
    send: (m) => ws.send(JSON.stringify(m)),
    /** type 과 (선택) 조건이 맞는 다음 메시지 */
    next(type, pred = () => true, ms = 3000) {
      const match = (m) => m.type === type && pred(m);
      const i = queue.findIndex(match);
      if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        const w = { match, resolve };
        waiters.push(w);
        setTimeout(() => {
          const k = waiters.indexOf(w);
          if (k >= 0) waiters.splice(k, 1);
          reject(new Error(`${label}: '${type}' 대기 시간 초과`));
        }, ms);
      });
    },
    /** 일정 시간 동안 해당 메시지가 오지 않아야 함 */
    async none(type, pred = () => true, ms = 300) {
      await new Promise((r) => setTimeout(r, ms));
      assert.ok(!queue.some((m) => m.type === type && pred(m)), `${label}: '${type}' 이 오면 안 됨`);
    },
    opened: new Promise((r) => ws.once('open', r)),
  };
  c.opened.then(() => c.send({ type: 'auth', token, ...extra }));
  return c;
}

async function signup(id, name) {
  const r = await api('POST', '/api/signup', { userId: id, password: 'password123', name });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.token;
}

let step = '';
try {
  // ---------------- 계정 ----------------
  step = '계정';
  const tA = await signup('alice', '앨리스');
  const tB = await signup('bob_1', '밥');
  const tC = await signup('carol', '캐롤');
  const tD = await signup('dave_', '데이브');
  assert.equal((await api('POST', '/api/signup', { userId: 'alice', password: 'password123' })).body.error, 'id_taken');
  assert.equal((await api('POST', '/api/login', { userId: 'alice', password: 'wrong-pass' })).status, 401);
  assert.equal((await api('GET', '/api/contacts')).status, 401, '토큰 없이 API 호출 불가');

  // ---------------- 친구 / 접속 상태 ----------------
  step = '친구';
  let r = await api('POST', '/api/contacts', { userId: 'BOB_1' }, tA);
  assert.deepEqual(r.body.contact, { id: 'bob_1', name: '밥', alias: null, online: false });
  assert.equal((await api('POST', '/api/contacts', { userId: 'nobody' }, tA)).body.error, 'user_not_found');
  assert.equal((await api('POST', '/api/contacts', { userId: 'alice' }, tA)).body.error, 'self');
  await api('POST', '/api/contacts', { userId: 'carol' }, tA);
  await api('POST', '/api/contacts', { userId: 'dave_' }, tA);

  const A = wsClient('A', tA);
  assert.equal((await A.next('registered')).id, 'alice');
  const B = wsClient('B', tB);
  await B.next('registered');
  assert.deepEqual(await A.next('presence', (m) => m.id === 'bob_1'), { type: 'presence', id: 'bob_1', online: true });
  r = await api('GET', '/api/contacts', null, tA);
  assert.ok(r.body.contacts.find((c) => c.id === 'bob_1').online);
  assert.ok(!r.body.contacts.find((c) => c.id === 'carol').online);
  const C = wsClient('C', tC);
  await C.next('registered');
  const D = wsClient('D', tD);
  await D.next('registered');
  await api('DELETE', '/api/contacts/dave_', null, tA);
  assert.equal((await api('GET', '/api/contacts', null, tA)).body.contacts.length, 2);

  // ---------------- 1:1 대화방 / 메시지 ----------------
  step = '1:1 대화';
  r = await api('POST', '/api/rooms', { members: ['bob_1'] }, tA);
  const direct = r.body.room;
  assert.equal(direct.isGroup, false);
  assert.equal(direct.name, '밥', 'A 기준 1:1 방 이름은 상대 이름');
  assert.equal((await B.next('room', (m) => m.room.id === direct.id)).room.name, '앨리스');
  r = await api('POST', '/api/rooms', { members: ['bob_1'] }, tA);
  assert.equal(r.body.room.id, direct.id, '같은 상대와의 1:1 방은 하나');

  // 친구 별명: 나에게만 보이고, 이름 없는 방 이름에도 쓰인다
  step = '친구 별명';
  r = await api('POST', '/api/contacts/bob_1', { alias: '  밥 친구 ' }, tA);
  assert.equal(r.body.contact.alias, '밥 친구');
  assert.equal(r.body.contact.name, '밥');
  assert.equal((await A.next('room', (m) => m.room.id === direct.id && m.room.name === '밥 친구')).room.name, '밥 친구');
  assert.equal((await api('GET', `/api/rooms/${direct.id}`, null, tA)).body.room.name, '밥 친구');
  assert.equal((await api('GET', `/api/rooms/${direct.id}`, null, tB)).body.room.name, '앨리스', '상대에게는 영향 없음');
  r = await api('GET', '/api/contacts', null, tA);
  assert.equal(r.body.contacts.find((c) => c.id === 'bob_1').alias, '밥 친구');
  assert.equal((await api('POST', '/api/contacts/carol', { alias: 'x'.repeat(21) }, tA)).body.error, 'invalid_alias');
  assert.equal((await api('POST', '/api/contacts/dave_', { alias: '데' }, tB)).body.error, 'not_contact');
  r = await api('POST', '/api/contacts/bob_1', { alias: '' }, tA);
  assert.equal(r.body.contact.alias, null, '빈 별명은 지움');
  await A.next('room', (m) => m.room.id === direct.id && m.room.name === '밥');
  step = '1:1 대화';

  A.send({ type: 'msg', roomId: direct.id, body: '안녕 밥', clientId: 'c-1' });
  const echo = await A.next('message');
  assert.equal(echo.clientId, 'c-1');
  const got = await B.next('message');
  assert.equal(got.message.body, '안녕 밥');
  assert.equal(got.message.senderName, '앨리스');
  assert.equal(got.clientId, undefined, '받는 사람에게는 clientId 없음');
  r = await api('GET', '/api/rooms', null, tB);
  assert.equal(r.body.rooms[0].unread, 1);
  await api('POST', `/api/rooms/${direct.id}/read`, { messageId: got.message.id }, tB);
  assert.equal((await api('GET', '/api/rooms', null, tB)).body.rooms[0].unread, 0);
  // 멤버가 아니면 메시지 못 보냄 / 못 읽음
  C.send({ type: 'msg', roomId: direct.id, body: '끼어들기' });
  assert.equal((await C.next('error')).code, 'not_found');
  assert.equal((await api('GET', `/api/rooms/${direct.id}/messages`, null, tC)).status, 404);
  // 메시지 페이지
  for (let i = 0; i < 5; i++) A.send({ type: 'msg', roomId: direct.id, body: `메시지 ${i}` });
  for (let i = 0; i < 5; i++) await B.next('message', (m) => m.message.body === `메시지 ${i}`);
  r = await api('GET', `/api/rooms/${direct.id}/messages?limit=3`, null, tB);
  assert.deepEqual(r.body.messages.map((m) => m.body), ['메시지 2', '메시지 3', '메시지 4']);
  r = await api('GET', `/api/rooms/${direct.id}/messages?limit=3&before=${r.body.messages[0].id}`, null, tB);
  assert.deepEqual(r.body.messages.map((m) => m.body), ['안녕 밥', '메시지 0', '메시지 1']);

  // ---------------- 단체방 ----------------
  step = '단체방';
  r = await api('POST', '/api/rooms', { members: ['bob_1', 'carol'], name: '우리팀' }, tA);
  const group = r.body.room;
  assert.equal(group.isGroup, true);
  assert.equal(group.members.length, 3);
  await B.next('room', (m) => m.room.id === group.id);
  await C.next('room', (m) => m.room.id === group.id);
  A.send({ type: 'msg', roomId: group.id, body: '단체 메시지' });
  const inGroup = (m) => m.message.roomId === group.id;
  await Promise.all([A.next('message', inGroup), B.next('message', inGroup), C.next('message', inGroup)]);
  await D.none('message');

  // 초대
  r = await api('POST', `/api/rooms/${group.id}/invite`, { userIds: ['dave_'] }, tB);
  assert.equal(r.body.room.members.length, 4);
  assert.match((await D.next('message', (m) => m.message.kind === 'system')).message.body, /데이브님을 초대했습니다/);
  assert.equal((await D.next('room', (m) => m.room.id === group.id)).room.unread, 1, '초대 이전 대화는 안 읽음으로 세지 않음(초대 안내만)');
  assert.equal((await api('POST', `/api/rooms/${direct.id}/invite`, { userIds: ['carol'] }, tA)).body.error, 'not_group');

  // ---------------- 다자간 통화 ----------------
  step = '다자간 통화';
  A.send({ type: 'call-start', roomId: group.id, callType: 'video' });
  assert.deepEqual((await A.next('call-joined')).participants, []);
  const ringB = await B.next('call-ring');
  assert.deepEqual([ringB.roomId, ringB.roomName, ringB.isGroup, ringB.callType, ringB.from], [group.id, '우리팀', true, 'video', 'alice']);
  await C.next('call-ring');
  await D.next('call-ring');
  assert.deepEqual((await B.next('call-state', (m) => m.call)).call.participants, ['alice']);

  // B 참가 -> 기존 참가자(A) 목록 받음, A 는 peer-joined
  B.send({ type: 'call-join', roomId: group.id });
  assert.deepEqual((await B.next('call-joined')).participants, [{ id: 'alice', name: '앨리스' }]);
  assert.equal((await A.next('call-peer-joined')).user.id, 'bob_1');

  // offer/answer/ice 중계 (참가자끼리만)
  B.send({ type: 'rtc', roomId: group.id, to: 'alice', kind: 'offer', sdp: 'offer-b' });
  const offer = await A.next('rtc');
  assert.deepEqual([offer.from, offer.kind, offer.sdp], ['bob_1', 'offer', 'offer-b']);
  A.send({ type: 'rtc', roomId: group.id, to: 'bob_1', kind: 'answer', sdp: 'answer-a' });
  assert.equal((await B.next('rtc')).sdp, 'answer-a');
  A.send({ type: 'rtc', roomId: group.id, to: 'bob_1', kind: 'ice', candidate: { candidate: 'c1', sdpMid: '0', sdpMLineIndex: 0 } });
  assert.equal((await B.next('rtc')).candidate.candidate, 'c1');
  // 아직 통화에 없는 C 에게는 중계하지 않음
  A.send({ type: 'rtc', roomId: group.id, to: 'carol', kind: 'offer', sdp: 'x' });
  await C.none('rtc');

  // C 참가 -> 기존 2명 목록, D 는 거절
  C.send({ type: 'call-join', roomId: group.id });
  assert.deepEqual((await C.next('call-joined')).participants.map((p) => p.id), ['alice', 'bob_1']);
  await A.next('call-peer-joined', (m) => m.user.id === 'carol');
  await B.next('call-peer-joined', (m) => m.user.id === 'carol');
  D.send({ type: 'call-decline', roomId: group.id });
  await A.none('call-ended');

  // 방 목록에 진행 중 통화 표시
  r = await api('GET', `/api/rooms/${group.id}`, null, tD);
  assert.deepEqual(r.body.room.activeCall.participants, ['alice', 'bob_1', 'carol']);

  // D 늦게 참가 후 나가기
  D.send({ type: 'call-join', roomId: group.id });
  assert.equal((await D.next('call-joined')).participants.length, 3);
  D.send({ type: 'call-leave', roomId: group.id });
  assert.equal((await A.next('call-peer-left', (m) => m.userId === 'dave_')).userId, 'dave_');

  // A 가 연결이 끊김 -> 나머지에게 peer-left, 통화는 B, C 로 계속
  A.ws.close();
  await B.next('call-peer-left', (m) => m.userId === 'alice');
  await C.next('call-peer-left', (m) => m.userId === 'alice');
  await B.none('call-ended');
  // B 나감 -> C 혼자 남으므로 통화 종료
  B.send({ type: 'call-leave', roomId: group.id });
  assert.equal((await C.next('call-ended')).reason, 'ended');
  assert.match((await C.next('message', (m) => m.message.kind === 'system' && m.message.body.includes('종료'))).message.body, /영상통화가 종료되었습니다 \(\d\d:\d\d\)/);
  assert.equal((await C.next('call-state', (m) => m.roomId === group.id && m.call === null)).call, null);

  // ---------------- 1:1 통화 거절 ----------------
  step = '1:1 통화 거절';
  const A2 = wsClient('A2', tA);
  await A2.next('registered');
  A2.send({ type: 'call-start', roomId: direct.id, callType: 'audio' });
  await A2.next('call-joined');
  await B.next('call-ring', (m) => m.roomId === direct.id);
  B.send({ type: 'call-decline', roomId: direct.id });
  assert.equal((await A2.next('call-ended')).reason, 'declined');
  assert.equal((await B.next('message', (m) => m.message.body.includes('받지 않았습니다'))).message.kind, 'system');

  // ---------------- 푸시 알림 ----------------
  step = '푸시 등록';
  assert.equal((await api('POST', '/api/push/register', { token: 'short' }, tB)).status, 400);
  assert.equal((await api('POST', '/api/push/register', { token: 'tok-bob-0123456789abcdef' }, tB)).body.enabled, true);
  await api('POST', '/api/push/register', { token: 'tok-carol-0123456789abcdef' }, tC);
  await api('POST', '/api/push/register', { token: 'dead-carol-0123456789abcdef' }, tC);
  await api('POST', '/api/push/register', { token: 'tok-dave-0123456789abcdef' }, tD);
  await pushes();

  step = '메시지 푸시';
  // B 는 백그라운드, C 는 연결 끊김(앱 꺼짐), D 는 화면을 보는 중
  B.send({ type: 'app-state', foreground: false });
  C.ws.close();
  await sleep(200);
  A2.send({ type: 'msg', roomId: group.id, body: '푸시 테스트' });
  await D.next('message', (m) => m.message.body === '푸시 테스트');
  await B.next('message', (m) => m.message.body === '푸시 테스트'); // 백그라운드여도 연결돼 있으면 WebSocket 으로도 받음
  await sleep(200);
  let p = await pushes();
  assert.deepEqual(p.map((x) => x.token).sort(), ['dead-carol-0123456789abcdef', 'tok-bob-0123456789abcdef', 'tok-carol-0123456789abcdef']);
  const pb = p.find((x) => x.userId === 'bob_1').data;
  assert.deepEqual(
    [pb.type, pb.roomId, pb.roomName, pb.isGroup, pb.senderName, pb.body],
    ['message', String(group.id), '우리팀', 'true', '앨리스', '푸시 테스트'],
  );
  assert.ok(Number(pb.unread) >= 1);
  // 쓸 수 없는 토큰(dead-)은 지워져서 다음부터는 보내지 않음
  A2.send({ type: 'msg', roomId: group.id, body: '두 번째' });
  await D.next('message', (m) => m.message.body === '두 번째');
  await sleep(200);
  p = await pushes();
  assert.deepEqual(p.map((x) => x.token).sort(), ['tok-bob-0123456789abcdef', 'tok-carol-0123456789abcdef']);
  // 화면을 보는 중이면 푸시 안 함
  B.send({ type: 'app-state', foreground: true });
  await sleep(100);
  A2.send({ type: 'msg', roomId: group.id, body: '세 번째' });
  await B.next('message', (m) => m.message.body === '세 번째');
  await sleep(200);
  assert.deepEqual((await pushes()).map((x) => x.userId), ['carol']);
  B.send({ type: 'app-state', foreground: false });

  step = '통화 푸시';
  A2.send({ type: 'call-start', roomId: group.id, callType: 'audio' });
  await A2.next('call-joined', (m) => m.roomId === group.id);
  await B.next('call-ring', (m) => m.roomId === group.id);
  await D.next('call-ring', (m) => m.roomId === group.id);
  await sleep(200);
  p = await pushes();
  const callPushes = p.filter((x) => x.data.type === 'call');
  assert.deepEqual(callPushes.map((x) => x.userId).sort(), ['bob_1', 'carol'], '백그라운드/꺼진 사용자에게만 벨 푸시');
  const cp = callPushes[0];
  assert.deepEqual([cp.data.callType, cp.data.fromName, cp.data.roomName, cp.ttl], ['audio', '앨리스', '우리팀', '45s']);
  // C 가 푸시를 보고 앱을 열면(다시 접속) 벨을 다시 받는다
  const C3 = wsClient('C3', tC);
  await C3.next('registered');
  const reRing = await C3.next('call-ring');
  assert.deepEqual([reRing.roomId, reRing.fromName, reRing.startedAt], [group.id, '앨리스', Number(cp.data.startedAt)]);
  C3.send({ type: 'call-join', roomId: group.id });
  await C3.next('call-joined');
  D.send({ type: 'call-decline', roomId: group.id });
  await sleep(200);
  p = await pushes();
  assert.deepEqual(p.map((x) => [x.userId, x.data.type, x.data.reason]), [['carol', 'call-cancel', 'answered']]);
  // A2 가 나가면 통화 종료 -> 아직 벨이 울리던 B 에게 부재중 푸시
  A2.send({ type: 'call-leave', roomId: group.id });
  await C3.next('call-ended', (m) => m.roomId === group.id);
  assert.equal((await B.next('call-ended', (m) => m.roomId === group.id)).reason, 'missed');
  await sleep(200);
  p = await pushes();
  const missed = p.find((x) => x.data.type === 'call-cancel');
  assert.deepEqual([missed.userId, missed.data.reason, missed.ttl], ['bob_1', 'missed', '86400s']);

  step = '알림에서 거절';
  A2.send({ type: 'call-start', roomId: direct.id, callType: 'video' });
  await A2.next('call-joined', (m) => m.roomId === direct.id);
  await B.next('call-ring', (m) => m.roomId === direct.id);
  B.ws.close(); // 연결이 끊겨도 벨은 계속 (푸시 알림으로 받을 수 있음)
  await A2.none('call-ended', () => true, 300);
  assert.equal((await api('POST', `/api/rooms/${direct.id}/decline-call`, null, tB)).status, 200);
  assert.equal((await A2.next('call-ended', (m) => m.roomId === direct.id)).reason, 'declined');
  await sleep(200);
  p = await pushes();
  assert.deepEqual(p.filter((x) => x.data.type !== 'message').map((x) => [x.userId, x.data.type, x.data.reason ?? '']), [
    ['bob_1', 'call', ''],
    ['bob_1', 'call-cancel', 'declined'],
  ]);

  step = '로그아웃하면 푸시 중지';
  await api('POST', '/api/logout', null, tC);
  await sleep(100);
  A2.send({ type: 'msg', roomId: group.id, body: '로그아웃 후' });
  await D.next('message', (m) => m.message.body === '로그아웃 후');
  await sleep(200);
  assert.deepEqual((await pushes()).map((x) => x.userId), ['bob_1']);

  // ---------------- 프로필 ----------------
  step = '프로필';
  assert.equal((await api('POST', '/api/me', { name: '  ' }, tA)).body.error, 'invalid_name');
  r = await api('POST', '/api/me', { name: ' 앨리스2 ' }, tA);
  assert.deepEqual(r.body.user, { id: 'alice', name: '앨리스2', guest: false, searchable: true });
  assert.deepEqual((await A2.next('profile')).user, { id: 'alice', name: '앨리스2' });
  assert.deepEqual((await D.next('profile')).user, { id: 'alice', name: '앨리스2' }, '같은 방 멤버에게 알림');
  await D.next('room', (m) => m.room.id === group.id && m.room.members.some((u) => u.name === '앨리스2'));
  assert.equal((await api('GET', '/api/me', null, tA)).body.user.name, '앨리스2');
  A2.send({ type: 'msg', roomId: group.id, body: '이름 바꿨어' });
  assert.equal((await D.next('message', (m) => m.message.body === '이름 바꿨어')).message.senderName, '앨리스2');

  step = '비밀번호 변경';
  const tOther = (await api('POST', '/api/login', { userId: 'alice', password: 'password123' })).body.token;
  r = await api('POST', '/api/me/password', { currentPassword: 'wrong-pass', newPassword: 'newpass123' }, tA);
  assert.equal(r.body.error, 'bad_password');
  r = await api('POST', '/api/me/password', { currentPassword: 'password123', newPassword: 'short' }, tA);
  assert.equal(r.body.error, 'invalid_password');
  r = await api('POST', '/api/me/password', { currentPassword: 'password123', newPassword: 'newpass123' }, tA);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await api('GET', '/api/me', null, tA)).status, 200, '지금 기기의 로그인은 유지');
  assert.equal((await api('GET', '/api/me', null, tOther)).status, 401, '다른 기기의 로그인은 해제');
  assert.equal((await api('POST', '/api/login', { userId: 'alice', password: 'password123' })).status, 401);
  assert.equal((await api('POST', '/api/login', { userId: 'alice', password: 'newpass123' })).status, 200);

  // ---------------- 나가기 ----------------
  step = '나가기';
  r = await api('POST', `/api/rooms/${group.id}/leave`, null, tD);
  assert.equal(r.status, 200);
  await D.next('room-removed');
  assert.match((await A2.next('message', (m) => m.message.body.includes('나갔습니다'))).message.body, /데이브님이 나갔습니다/);
  assert.equal((await api('GET', `/api/rooms/${group.id}`, null, tD)).status, 404);
  assert.equal((await api('POST', `/api/rooms/${direct.id}/leave`, null, tA)).body.error, 'not_group');

  // ---------------- 여러 기기 동시 접속 ----------------
  step = '여러 기기';
  await pushes();
  assert.equal((await api('POST', '/api/signup', { userId: 'guest_abc', password: 'password123' })).body.error, 'invalid_id');
  const tE = await signup('erin_', '에린');
  const tE2 = (await api('POST', '/api/login', { userId: 'erin_', password: 'password123' })).body.token;
  const tF = await signup('frank', '프랭크');
  assert.equal((await api('POST', '/api/push/register', { token: 'fcm-erin-phone-token' }, tE)).status, 200);
  const E1 = wsClient('E1', tE, { platform: 'android' });
  const E2 = wsClient('E2', tE2, { platform: 'desktop' });
  const F = wsClient('F', tF, { platform: 'desktop' });
  await Promise.all([E1.next('registered'), E2.next('registered'), F.next('registered')]);
  await E1.none('error');
  const fe = (await api('POST', '/api/rooms', { members: ['erin_'] }, tF)).body.room;
  F.send({ type: 'msg', roomId: fe.id, body: '두 기기 모두' });
  await E1.next('message', (m) => m.message.body === '두 기기 모두');
  await E2.next('message', (m) => m.message.body === '두 기기 모두');

  F.send({ type: 'call-start', roomId: fe.id, callType: 'video' });
  await F.next('call-joined', (m) => m.roomId === fe.id);
  await E1.next('call-ring', (m) => m.roomId === fe.id);
  await E2.next('call-ring', (m) => m.roomId === fe.id);
  await sleep(100);
  assert.ok(!(await pushes()).some((x) => x.userId === 'erin_' && x.data.type === 'call'), '휴대폰 앱이 화면에 있으면 전화 푸시 없음');
  E2.send({ type: 'call-join', roomId: fe.id });
  assert.deepEqual((await E2.next('call-joined', (m) => m.roomId === fe.id)).participants, [{ id: 'frank', name: '프랭크' }]);
  assert.equal((await E1.next('call-ended', (m) => m.roomId === fe.id)).reason, 'answered_elsewhere', '다른 기기의 벨은 멈춤');
  await F.next('call-peer-joined', (m) => m.user.id === 'erin_');
  F.send({ type: 'rtc', roomId: fe.id, to: 'erin_', kind: 'offer', sdp: 'v=0' });
  assert.equal((await E2.next('rtc')).sdp, 'v=0', 'rtc 는 통화 중인 기기로만');
  await E1.none('rtc');
  // 통화 중이 아닌 기기(E1)가 끊어져도 통화는 계속, 통화 중인 기기(E2)가 끊어지면 통화에서 빠진다
  E2.ws.close();
  assert.equal((await F.next('call-ended', (m) => m.roomId === fe.id)).reason, 'ended');

  step = '여러 기기: 거절과 푸시';
  const E3 = wsClient('E3', tE2, { platform: 'desktop' });
  await E3.next('registered');
  E1.send({ type: 'app-state', foreground: false });
  await sleep(100);
  await pushes();
  F.send({ type: 'msg', roomId: fe.id, body: 'PC 로 보는 중' });
  await E3.next('message', (m) => m.message.body === 'PC 로 보는 중');
  await sleep(100);
  assert.equal((await pushes()).length, 0, 'PC 앱을 보고 있으면 메시지 푸시 없음');
  F.send({ type: 'call-start', roomId: fe.id, callType: 'audio' });
  await E1.next('call-ring', (m) => m.roomId === fe.id);
  await E3.next('call-ring', (m) => m.roomId === fe.id);
  await sleep(100);
  assert.deepEqual((await pushes()).map((x) => [x.userId, x.data.type]), [['erin_', 'call']], '휴대폰이 백그라운드면 전화 푸시');
  E1.send({ type: 'call-decline', roomId: fe.id });
  assert.equal((await E3.next('call-ended', (m) => m.roomId === fe.id)).reason, 'declined', 'PC 의 벨도 멈춤');
  assert.equal((await F.next('call-ended', (m) => m.roomId === fe.id)).reason, 'declined');

  // ---------------- 회의방 / 초대 링크 / 손님 ----------------
  step = '회의방';
  r = await api('POST', '/api/meetings', { name: '주간 회의' }, tF);
  const meet = r.body.room;
  assert.equal(meet.meeting, true);
  assert.equal(meet.name, '주간 회의');
  assert.match(meet.inviteCode, /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
  r = await api('GET', `/api/meetings/${meet.inviteCode.toUpperCase()}`);
  assert.equal(r.body.meeting.name, '주간 회의', '링크 정보는 로그인 없이 볼 수 있음');
  assert.equal(r.body.meeting.guestAllowed, true);
  assert.equal((await api('GET', '/api/meetings/abc-defg-hij')).status, 404);
  r = await api('POST', `/api/meetings/${meet.inviteCode}/join`, null, tE);
  assert.equal(r.body.room.id, meet.id);
  assert.match((await F.next('message', (m) => m.message.roomId === meet.id && m.message.kind === 'system' && m.message.body.includes('링크'))).message.body, /에린님이 링크로 들어왔습니다/);
  assert.equal((await api('POST', `/api/meetings/${meet.inviteCode}/join`, null, tE)).status, 200, '이미 멤버여도 성공');

  step = '손님';
  assert.equal((await api('POST', '/api/guest', { name: '', code: meet.inviteCode })).body.error, 'invalid_name');
  r = await api('POST', '/api/guest', { name: '손님1', code: meet.inviteCode });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const tG = r.body.token;
  assert.equal(r.body.user.guest, true);
  assert.equal(r.body.room.id, meet.id);
  const guestId = r.body.user.id;
  assert.ok(guestId.startsWith('guest_'));
  assert.equal((await api('GET', '/api/contacts', null, tG)).body.error, 'guest_forbidden');
  assert.equal((await api('POST', '/api/rooms', { members: ['frank'] }, tG)).body.error, 'guest_forbidden');
  assert.equal((await api('POST', '/api/meetings', {}, tG)).body.error, 'guest_forbidden');
  assert.deepEqual((await api('GET', '/api/rooms', null, tG)).body.rooms.map((x) => x.id), [meet.id]);
  assert.equal((await api('POST', '/api/contacts', { userId: guestId }, tF)).body.error, 'user_not_found', '손님은 친구로 추가할 수 없음');
  assert.equal((await api('POST', '/api/login', { userId: guestId, password: 'guest' })).status, 401, '손님 아이디로 로그인 불가');
  r = await api('GET', `/api/rooms/${meet.id}`, null, tF);
  assert.ok(r.body.room.members.some((u) => u.id === guestId && u.guest === true));

  step = '회의 통화';
  const G = wsClient('G', tG, { platform: 'web' });
  assert.equal((await G.next('registered')).guest, true);
  F.send({ type: 'call-start', roomId: meet.id, callType: 'video' });
  await F.next('call-joined', (m) => m.roomId === meet.id);
  await G.next('call-state', (m) => m.roomId === meet.id && m.call);
  await E3.none('call-ring', (m) => m.roomId === meet.id);
  await G.none('call-ring');
  G.send({ type: 'call-join', roomId: meet.id });
  assert.deepEqual((await G.next('call-joined', (m) => m.roomId === meet.id)).participants, [{ id: 'frank', name: '프랭크' }]);
  assert.deepEqual((await F.next('call-peer-joined', (m) => m.roomId === meet.id)).user, { id: guestId, name: '손님1', guest: true });
  F.send({ type: 'call-leave', roomId: meet.id });
  await G.next('call-peer-left', (m) => m.userId === 'frank');
  await G.none('call-ended', (m) => m.roomId === meet.id);
  G.send({ type: 'call-leave', roomId: meet.id });
  assert.match((await F.next('message', (m) => m.message.roomId === meet.id && m.message.body.startsWith('회의 통화가 종료'))).message.body, /회의 통화가 종료되었습니다/);

  step = '단체방 초대 링크';
  const grp = (await api('POST', '/api/rooms', { members: ['erin_'], group: true, name: '링크방' }, tF)).body.room;
  assert.equal(grp.inviteCode, null);
  r = await api('POST', `/api/rooms/${grp.id}/link`, null, tF);
  const code = r.body.room.inviteCode;
  assert.match(code, /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
  assert.equal((await api('POST', '/api/guest', { name: '손님2', code })).body.error, 'login_required', '일반 단체방은 손님 불가');
  assert.equal((await api('POST', `/api/meetings/${code}/join`, null, tG)).body.error, 'login_required');
  assert.equal((await api('POST', `/api/rooms/${fe.id}/link`, null, tF)).body.error, 'not_group');
  r = await api('DELETE', `/api/rooms/${grp.id}/link`, null, tF);
  assert.equal(r.body.room.inviteCode, null);
  assert.equal((await api('GET', `/api/meetings/${code}`)).status, 404, '끈 링크는 쓸 수 없음');

  step = '사용자 검색';
  const search = async (q, t) => (await api('GET', `/api/users/search?q=${encodeURIComponent(q)}`, null, t)).body;
  r = await search('bob', tA);
  assert.deepEqual(r.users, [{ id: 'bob_1', name: '밥', contact: true }], '아이디 앞부분 + 친구 표시');
  assert.deepEqual((await search('프랭', tA)).users, [{ id: 'frank', name: '프랭크', contact: false }], '이름 일부');
  assert.deepEqual((await search('b', tA)).users, [], '2자 미만은 빈 목록');
  assert.deepEqual((await search('alice', tA)).users, [], '자기 자신은 안 나옴');
  assert.deepEqual((await search('%%', tA)).users, [], 'LIKE 와일드카드는 글자 그대로');
  assert.ok(!(await search('손님', tA)).users.length, '손님은 안 나옴');
  assert.equal((await api('GET', '/api/users/search?q=bob', null, tG)).body.error, 'guest_forbidden');
  r = await api('GET', '/api/me', null, tF);
  assert.equal(r.body.user.searchable, true, '기본은 검색 허용');
  r = await api('POST', '/api/me', { searchable: false }, tF);
  assert.deepEqual(r.body.user, { id: 'frank', name: '프랭크', guest: false, searchable: false });
  assert.deepEqual((await search('frank', tA)).users, [], '검색을 끄면 안 나옴');
  assert.equal((await api('POST', '/api/contacts', { userId: 'frank' }, tA)).status, 200, '검색을 꺼도 아이디로는 추가 가능');
  assert.equal((await api('GET', '/api/me', null, tF)).body.user.searchable, false, '설정이 저장됨');
  assert.equal((await api('POST', '/api/me', { searchable: 'no' }, tF)).body.error, 'invalid_searchable');
  r = await api('POST', '/api/me', { searchable: true }, tF);
  assert.equal(r.body.user.searchable, true);
  assert.equal(r.body.user.name, '프랭크', '설정만 바꾸면 이름은 그대로');
  assert.deepEqual((await search('frank', tA)).users, [{ id: 'frank', name: '프랭크', contact: true }]);

  console.log('✔ 서버 스모크 테스트 통과 (계정/친구/대화방/메시지/다자간 통화/푸시/여러 기기/회의방/손님/사용자 검색)');
  for (const x of [A2, D, E1, E3, F, G]) x.ws.close();
} catch (e) {
  console.error(`✘ 테스트 실패 [${step}]:`, e.message);
  process.exitCode = 1;
} finally {
  server.kill();
  setTimeout(() => rmSync(tmp, { recursive: true, force: true }), 300);
}
