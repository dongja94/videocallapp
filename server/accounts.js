// 회원 계정과 로그인 세션 (SQLite: Node 내장 node:sqlite)
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { scrypt, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const SCRYPT = { N: 16384, r: 8, p: 1 };
const SESSION_DAYS = 180;
/** 회의 링크로 들어온 손님의 세션 유효기간 */
const GUEST_SESSION_HOURS = 24;
/** 손님 아이디 접두사 (회원 가입에는 쓸 수 없다) */
export const GUEST_PREFIX = 'guest_';
/** SSO 로 만든 계정의 password_hash. scrypt 형식이 아니라 비밀번호 로그인은 절대 성공하지 않는다 */
const SSO_PASSWORD = '!sso';

/** 아이디: 영문 소문자/숫자/_ 4~20자 (대문자는 소문자로 변환) */
export const USER_ID_RE = /^[a-z0-9_]{4,20}$/;
/** 표시 이름: 한글/영문/숫자/공백/_ . - 1~20자 */
const DISPLAY_NAME_RE = /^[\p{L}\p{N}_. -]{1,20}$/u;

export class AccountError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, 64, SCRYPT);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

async function verifyPassword(password, stored) {
  const [alg, saltB64, keyB64] = String(stored).split('$');
  if (alg !== 'scrypt' || !saltB64 || !keyB64) return false;
  const expected = Buffer.from(keyB64, 'base64');
  const key = await scryptAsync(password, Buffer.from(saltB64, 'base64'), expected.length, SCRYPT);
  return timingSafeEqual(key, expected);
}

const hashToken = (token) => createHash('sha256').update(token).digest('hex');

export class Accounts {
  constructor(file) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS users (
        id            TEXT PRIMARY KEY,
        name          TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        created_at    INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
    `);
    // 예전 DB 에는 손님 표시 열이 없다
    if (!this.db.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'is_guest')) {
      this.db.exec('ALTER TABLE users ADD COLUMN is_guest INTEGER NOT NULL DEFAULT 0');
    }
    // 사용자 검색에 나올지 (기본: 나옴)
    if (!this.db.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'searchable')) {
      this.db.exec('ALTER TABLE users ADD COLUMN searchable INTEGER NOT NULL DEFAULT 1');
    }
    // Begent SSO 사용자 (OIDC sub). 연결된 로컬 계정을 찾는 데 쓴다
    if (!this.db.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'sso_sub')) {
      this.db.exec('ALTER TABLE users ADD COLUMN sso_sub TEXT');
    }
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_sso_sub ON users(sso_sub) WHERE sso_sub IS NOT NULL');
    this.q = {
      insertUser: this.db.prepare('INSERT INTO users (id, name, password_hash, created_at) VALUES (?, ?, ?, ?)'),
      insertGuest: this.db.prepare(
        'INSERT INTO users (id, name, password_hash, created_at, is_guest) VALUES (?, ?, \'guest\', ?, 1)'
      ),
      getUser: this.db.prepare('SELECT id, name, password_hash, searchable, sso_sub, is_guest FROM users WHERE id = ?'),
      getUserBySub: this.db.prepare('SELECT id, name, searchable FROM users WHERE sso_sub = ?'),
      setSsoSub: this.db.prepare('UPDATE users SET sso_sub = ? WHERE id = ?'),
      insertSsoUser: this.db.prepare(
        `INSERT INTO users (id, name, password_hash, created_at, sso_sub) VALUES (?, ?, '${SSO_PASSWORD}', ?, ?)`
      ),
      unlinkSso: this.db.prepare(`UPDATE users SET sso_sub = NULL, password_hash = '${SSO_PASSWORD}' WHERE id = ?`),
      deleteUserSessions: this.db.prepare('DELETE FROM sessions WHERE user_id = ?'),
      insertSession: this.db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'),
      getSession: this.db.prepare(
        'SELECT u.id, u.name, u.is_guest, u.searchable FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?'
      ),
      deleteSession: this.db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
      deleteOtherSessions: this.db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?'),
      updateName: this.db.prepare('UPDATE users SET name = ? WHERE id = ?'),
      updateSearchable: this.db.prepare('UPDATE users SET searchable = ? WHERE id = ?'),
      // 아이디가 q 로 시작하거나 이름에 q 가 들어간 사용자. 아이디가 정확히 같으면 맨 앞, 다음은 아이디 앞부분 일치
      searchUsers: this.db.prepare(`
        SELECT id, name FROM users
        WHERE is_guest = 0 AND searchable = 1 AND id <> :me
          AND (id LIKE :prefix ESCAPE '\\' OR name LIKE :contains ESCAPE '\\')
        ORDER BY (id = :exact) DESC, (id LIKE :prefix ESCAPE '\\') DESC, length(name), name, id
        LIMIT :limit`),
      updatePassword: this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?'),
      purgeSessions: this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),
    };
    this.q.purgeSessions.run(Date.now());
    // 존재하지 않는 아이디로 로그인할 때도 같은 시간이 걸리도록 쓰는 더미 해시
    this.dummyHash = hashPassword('dummy-password');
  }

  static normalizeId(id) {
    return typeof id === 'string' ? id.trim().toLowerCase() : '';
  }

  static checkName(name) {
    if (!DISPLAY_NAME_RE.test(name)) {
      throw new AccountError('invalid_name', '이름은 1~20자의 한글/영문/숫자만 쓸 수 있습니다');
    }
  }

  static checkPassword(password) {
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
      throw new AccountError('invalid_password', '비밀번호는 8자 이상이어야 합니다');
    }
  }

  async signup(rawId, rawName, password) {
    const id = Accounts.normalizeId(rawId);
    const name = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : id;
    if (!USER_ID_RE.test(id)) {
      throw new AccountError('invalid_id', '아이디는 영문 소문자, 숫자, _ 로 4~20자여야 합니다');
    }
    if (id.startsWith(GUEST_PREFIX)) {
      throw new AccountError('invalid_id', `'${GUEST_PREFIX}' 로 시작하는 아이디는 쓸 수 없습니다`);
    }
    Accounts.checkName(name);
    Accounts.checkPassword(password);
    if (this.q.getUser.get(id)) {
      throw new AccountError('id_taken', '이미 사용 중인 아이디입니다', 409);
    }
    const hash = await hashPassword(password);
    try {
      this.q.insertUser.run(id, name, hash, Date.now());
    } catch (e) {
      if (String(e.message).includes('UNIQUE')) throw new AccountError('id_taken', '이미 사용 중인 아이디입니다', 409);
      throw e;
    }
    return this.createSession({ id, name, guest: false, searchable: true });
  }

  async login(rawId, password) {
    const id = Accounts.normalizeId(rawId);
    const row = USER_ID_RE.test(id) ? this.q.getUser.get(id) : undefined;
    const ok = await verifyPassword(String(password ?? ''), row ? row.password_hash : await this.dummyHash);
    if (!row || !ok) {
      throw new AccountError('bad_credentials', '아이디 또는 비밀번호가 올바르지 않습니다', 401);
    }
    return this.createSession({ id: row.id, name: row.name, guest: false, searchable: row.searchable !== 0 });
  }

  createSession(user, ttlMs = SESSION_DAYS * 86400_000) {
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    this.q.insertSession.run(hashToken(token), user.id, now, now + ttlMs);
    return { token, user };
  }

  /**
   * 회의 링크로 들어온 손님 계정. 비밀번호가 없어 로그인할 수 없고, 세션은 하루 뒤 만료된다.
   * @returns {{token, user:{id, name, guest:true}}}
   */
  createGuest(rawName) {
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    Accounts.checkName(name);
    for (let i = 0; i < 5; i++) {
      const id = GUEST_PREFIX + randomBytes(8).toString('hex').slice(0, 12);
      try {
        this.q.insertGuest.run(id, name, Date.now());
      } catch (e) {
        if (String(e.message).includes('UNIQUE')) continue;
        throw e;
      }
      return this.createSession({ id, name, guest: true }, GUEST_SESSION_HOURS * 3600_000);
    }
    throw new AccountError('server_error', '잠시 후 다시 시도하세요', 500);
  }

  /** 토큰에 해당하는 사용자 {id, name, guest} 또는 null */
  userForToken(token) {
    if (typeof token !== 'string' || !token) return null;
    const row = this.q.getSession.get(hashToken(token), Date.now());
    if (!row) return null;
    return row.is_guest
      ? { id: row.id, name: row.name, guest: true }
      : { id: row.id, name: row.name, guest: false, searchable: row.searchable !== 0 };
  }

  /** 만료된 세션 정리 */
  purgeExpired() {
    this.q.purgeSessions.run(Date.now());
  }

  /** 표시 이름 변경 -> {id, name} */
  updateName(userId, rawName) {
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    Accounts.checkName(name);
    this.q.updateName.run(name, userId);
    return { id: userId, name };
  }

  /** 사용자 검색에 나올지 설정 */
  setSearchable(userId, searchable) {
    if (typeof searchable !== 'boolean') {
      throw new AccountError('invalid_searchable', 'searchable 은 true/false 여야 합니다');
    }
    this.q.updateSearchable.run(searchable ? 1 : 0, userId);
  }

  /**
   * 친구 추가용 사용자 검색: 아이디 앞부분이나 이름 일부로 찾는다.
   * 손님, 검색을 끈 사용자, 자기 자신은 나오지 않는다. 2자 미만이면 빈 목록.
   * @returns {{id, name}[]}
   */
  search(meId, rawQuery, limit = 20) {
    const q = typeof rawQuery === 'string' ? rawQuery.trim().slice(0, 40) : '';
    if (q.length < 2) return [];
    const like = q.replace(/[\\%_]/g, (c) => '\\' + c);
    return this.q.searchUsers.all({
      me: meId,
      exact: q.toLowerCase(),
      prefix: like.toLowerCase() + '%',
      contains: '%' + like + '%',
      limit,
    }).map((r) => ({ id: r.id, name: r.name }));
  }

  // ---- Begent SSO ----

  /** SSO 사용자(sub)에 연결된 로컬 계정으로 세션을 만든다. 연결된 계정이 없으면 null */
  ssoLogin(sub) {
    const row = this.q.getUserBySub.get(String(sub));
    if (!row) return null;
    return this.createSession({ id: row.id, name: row.name, guest: false, searchable: row.searchable !== 0 });
  }

  /** 기존 아이디/비밀번호 계정을 SSO 사용자에 연결하고 세션을 만든다 */
  async linkExisting(sub, rawId, password) {
    const id = Accounts.normalizeId(rawId);
    const row = USER_ID_RE.test(id) ? this.q.getUser.get(id) : undefined;
    const ok = await verifyPassword(String(password ?? ''), row && !row.is_guest ? row.password_hash : await this.dummyHash);
    if (!row || row.is_guest || !ok) {
      throw new AccountError('bad_credentials', '아이디 또는 비밀번호가 올바르지 않습니다', 401);
    }
    if (row.sso_sub && row.sso_sub !== sub) {
      throw new AccountError('already_linked', '이미 다른 Begent 계정에 연결된 아이디입니다', 409);
    }
    if (this.q.getUserBySub.get(sub)) {
      throw new AccountError('already_linked', '이 Begent 계정은 이미 다른 아이디에 연결되어 있습니다', 409);
    }
    this.q.setSsoSub.run(sub, row.id);
    return this.createSession({ id: row.id, name: row.name, guest: false, searchable: row.searchable !== 0 });
  }

  /**
   * SSO 사용자로 새 계정을 만든다. 아이디는 SSO 아이디(preferred_username)를 쓰고, 이미 있으면 _2, _3 … 을 붙인다.
   * 이름이 앱 규칙에 맞지 않으면 아이디를 이름으로 쓴다.
   */
  createSsoUser(sub, preferredUsername, rawName) {
    if (this.q.getUserBySub.get(sub)) {
      throw new AccountError('already_linked', '이 Begent 계정은 이미 다른 아이디에 연결되어 있습니다', 409);
    }
    let base = Accounts.normalizeId(preferredUsername).replace(/[^a-z0-9_]/g, '');
    if (!USER_ID_RE.test(base) || base.startsWith(GUEST_PREFIX)) base = 'user';
    const name0 = typeof rawName === 'string' ? rawName.trim().slice(0, 20).trim() : '';
    for (let n = 1; n < 1000; n++) {
      const suffix = n === 1 ? '' : `_${n}`;
      const id = base.slice(0, 20 - suffix.length) + suffix;
      if (!USER_ID_RE.test(id) || this.q.getUser.get(id)) continue;
      const name = DISPLAY_NAME_RE.test(name0) ? name0 : id;
      try {
        this.q.insertSsoUser.run(id, name, Date.now(), sub);
      } catch (e) {
        if (String(e.message).includes('UNIQUE')) continue;
        throw e;
      }
      return this.createSession({ id, name, guest: false, searchable: true });
    }
    throw new AccountError('server_error', '아이디를 만들 수 없습니다. 잠시 후 다시 시도하세요', 500);
  }

  /** SSO 에서 탈퇴한 사용자: 모든 세션을 지우고 연결을 끊는다 (비밀번호 로그인도 막힘). 로컬 아이디 또는 null */
  ssoDeleted(sub) {
    const row = this.q.getUserBySub.get(String(sub));
    if (!row) return null;
    this.q.deleteUserSessions.run(row.id);
    this.q.unlinkSso.run(row.id);
    return row.id;
  }

  /** SSO 로 연결된 계정인지 (비밀번호 변경 대신 Begent 계정 관리를 쓴다) */
  isSsoLinked(userId) {
    return !!this.q.getUser.get(userId)?.sso_sub;
  }

  /** 비밀번호 변경. 현재 세션(token)만 남기고 다른 기기의 로그인 세션은 모두 지운다. */
  async changePassword(userId, token, currentPassword, newPassword) {
    const row = this.q.getUser.get(userId);
    if (!row || !(await verifyPassword(String(currentPassword ?? ''), row.password_hash))) {
      throw new AccountError('bad_password', '현재 비밀번호가 올바르지 않습니다', 403);
    }
    Accounts.checkPassword(newPassword);
    this.q.updatePassword.run(await hashPassword(newPassword), userId);
    this.q.deleteOtherSessions.run(userId, hashToken(String(token ?? '')));
  }

  logout(token) {
    if (typeof token === 'string' && token) this.q.deleteSession.run(hashToken(token));
  }

  /** 세션 테이블의 키 (푸시 토큰을 세션에 묶을 때 사용) */
  sessionHash(token) {
    return hashToken(String(token ?? ''));
  }
}
