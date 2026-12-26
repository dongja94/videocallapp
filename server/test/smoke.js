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

function wsClient(label, token) {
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
  c.opened.then(() => c.send({ type: 'auth', token }));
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
  assert.deepEqual(r.body.user, { id: 'alice', name: '앨리스2' });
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

  console.log('✔ 서버 스모크 테스트 통과 (계정/친구/대화방/메시지/다자간 통화/푸시)');
  for (const x of [A2, D]) x.ws.close();
} catch (e) {
  console.error(`✘ 테스트 실패 [${step}]:`, e.message);
  process.exitCode = 1;
} finally {
  server.kill();
  setTimeout(() => rmSync(tmp, { recursive: true, force: true }), 300);
}
