// 회원 계정과 로그인 세션 (SQLite: Node 내장 node:sqlite)
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { scrypt, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const SCRYPT = { N: 16384, r: 8, p: 1 };
const SESSION_DAYS = 180;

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
    this.q = {
      insertUser: this.db.prepare('INSERT INTO users (id, name, password_hash, created_at) VALUES (?, ?, ?, ?)'),
      getUser: this.db.prepare('SELECT id, name, password_hash FROM users WHERE id = ?'),
      insertSession: this.db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'),
      getSession: this.db.prepare(
        'SELECT u.id, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?'
      ),
      deleteSession: this.db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
      deleteOtherSessions: this.db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?'),
      updateName: this.db.prepare('UPDATE users SET name = ? WHERE id = ?'),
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
    return this.createSession({ id, name });
  }

  async login(rawId, password) {
    const id = Accounts.normalizeId(rawId);
    const row = USER_ID_RE.test(id) ? this.q.getUser.get(id) : undefined;
    const ok = await verifyPassword(String(password ?? ''), row ? row.password_hash : await this.dummyHash);
    if (!row || !ok) {
      throw new AccountError('bad_credentials', '아이디 또는 비밀번호가 올바르지 않습니다', 401);
    }
    return this.createSession({ id: row.id, name: row.name });
  }

  createSession(user) {
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    this.q.insertSession.run(hashToken(token), user.id, now, now + SESSION_DAYS * 86400_000);
    return { token, user };
  }

  /** 토큰에 해당하는 사용자 {id, name} 또는 null */
  userForToken(token) {
    if (typeof token !== 'string' || !token) return null;
    const row = this.q.getSession.get(hashToken(token), Date.now());
    return row ? { id: row.id, name: row.name } : null;
  }

  /** 표시 이름 변경 -> {id, name} */
  updateName(userId, rawName) {
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    Accounts.checkName(name);
    this.q.updateName.run(name, userId);
    return { id: userId, name };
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
