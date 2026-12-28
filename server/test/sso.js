// Begent SSO 계정 연결 테스트 (accounts.js) — 서버 없이 임시 DB 로
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Accounts } from '../accounts.js';

const dir = mkdtempSync(path.join(tmpdir(), 'vc-sso-'));
const a = new Accounts(path.join(dir, 'test.db'));
const rejects = async (p, code) => assert.equal((await p.then(() => null, (e) => e))?.code, code);
const throws = (f, code) => { try { f(); } catch (e) { return assert.equal(e.code, code); } assert.fail('should throw ' + code); };

try {
  await a.signup('hong_gd', '홍길동', 'pass1234');
  await a.signup('kim', '김', 'pass1234').catch(() => {}); // 4자 미만이라 실패해도 됨
  await a.signup('kimm', '김씨', 'pass1234');

  // 연결 안 된 sub
  assert.equal(a.ssoLogin('sub-1'), null);

  // 새 계정: preferred_username 이 이미 있으면 _2
  const n1 = a.createSsoUser('sub-1', 'hong_gd', '홍길동');
  assert.equal(n1.user.id, 'hong_gd_2');
  assert.equal(n1.user.name, '홍길동');
  assert.ok(n1.token);
  assert.equal(a.userForToken(n1.token).id, 'hong_gd_2');
  // 같은 sub 로 다시 만들 수 없음, 로그인하면 바로 그 계정
  throws(() => a.createSsoUser('sub-1', 'other', 'x'), 'already_linked');
  assert.equal(a.ssoLogin('sub-1').user.id, 'hong_gd_2');
  // SSO 계정은 비밀번호로 로그인할 수 없다
  await rejects(a.login('hong_gd_2', '!sso'), 'bad_credentials');
  await rejects(a.login('hong_gd_2', ''), 'bad_credentials');

  // 아이디 규칙에 안 맞으면 user, 이름이 규칙에 안 맞으면 아이디를 이름으로
  const n2 = a.createSsoUser('sub-2', 'guest_abc', '<b>!</b>');
  assert.equal(n2.user.id, 'user');
  assert.equal(n2.user.name, 'user');
  assert.equal(a.createSsoUser('sub-3', '', '').user.id, 'user_2');
  // 20자 아이디 + 접미사는 20자 안으로 자름
  a.createSsoUser('sub-4', 'abcdefghijklmnopqrst', 'L');
  assert.equal(a.createSsoUser('sub-5', 'abcdefghijklmnopqrst', 'L').user.id, 'abcdefghijklmnopqr_2');

  // 기존 계정 연결
  await rejects(a.linkExisting('sub-6', 'kimm', 'wrong'), 'bad_credentials');
  await rejects(a.linkExisting('sub-6', 'nobody', 'pass1234'), 'bad_credentials');
  await rejects(a.linkExisting('sub-1', 'kimm', 'pass1234'), 'already_linked'); // sub-1 은 이미 hong_gd_2
  const l = await a.linkExisting('sub-6', 'kimm', 'pass1234');
  assert.equal(l.user.id, 'kimm');
  assert.equal(a.ssoLogin('sub-6').user.id, 'kimm');
  await rejects(a.linkExisting('sub-7', 'kimm', 'pass1234'), 'already_linked'); // kimm 은 이미 sub-6
  // 손님은 연결 불가
  const g = a.createGuest('손님');
  await rejects(a.linkExisting('sub-8', g.user.id, 'guest'), 'bad_credentials');

  // SSO 탈퇴: 세션 삭제, 연결 해제, 비밀번호 로그인도 막힘
  assert.equal(a.ssoDeleted('sub-6'), 'kimm');
  assert.equal(a.userForToken(l.token), null);
  assert.equal(a.ssoLogin('sub-6'), null);
  await rejects(a.login('kimm', 'pass1234'), 'bad_credentials');
  assert.equal(a.ssoDeleted('sub-unknown'), null);

  console.log('✔ SSO 계정 연결 테스트 통과');
} finally {
  a.db.close();
  rmSync(dir, { recursive: true, force: true });
}
