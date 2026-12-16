// 푸시 알림 (Firebase Cloud Messaging HTTP v1)
//
// 앱이 꺼져 있거나 백그라운드에 있을 때 전화와 메시지를 알린다.
// 외부 라이브러리 없이 서비스 계정 키로 JWT 를 서명해 OAuth 액세스 토큰을 받고, FCM v1 API 로 data 메시지를 보낸다.
// 기기 토큰은 로그인 세션에 묶어 저장하므로 로그아웃하거나 세션이 만료되면 함께 지워진다.

import { createSign } from 'node:crypto';

const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const MAX_TOKENS_PER_USER = 10;
const SEND_CONCURRENCY = 16;

export class PushService {
  /**
   * @param {{
   *   db: import('node:sqlite').DatabaseSync,
   *   serviceAccount?: {project_id: string, client_email: string, private_key: string, token_uri?: string} | null,
   *   transport?: (userId: string, token: string, message: object) => Promise<{ok: boolean, unregistered?: boolean}>,
   *   log?: (...a: any[]) => void,
   * }} opts
   *   transport 를 주면 FCM 대신 그 함수로 보낸다 (테스트용).
   */
  constructor({ db, serviceAccount = null, transport = null, log = () => {} }) {
    this.db = db;
    this.sa = serviceAccount;
    this.transport = transport;
    this.log = log;
    this.accessToken = null;
    this.accessTokenExp = 0;
    this.tokenPromise = null;

    db.exec(`
      CREATE TABLE IF NOT EXISTS push_tokens (
        token        TEXT PRIMARY KEY,
        user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        session_hash TEXT NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE,
        platform     TEXT NOT NULL DEFAULT 'android',
        updated_at   INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS push_tokens_user ON push_tokens(user_id);
    `);
    this.q = {
      upsert: db.prepare(`
        INSERT INTO push_tokens (token, user_id, session_hash, platform, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(token) DO UPDATE SET user_id = excluded.user_id, session_hash = excluded.session_hash,
          platform = excluded.platform, updated_at = excluded.updated_at`),
      tokensFor: db.prepare(`
        SELECT p.token FROM push_tokens p JOIN sessions s ON s.token_hash = p.session_hash
        WHERE p.user_id = ? AND s.expires_at > ? ORDER BY p.updated_at DESC`),
      trim: db.prepare(`
        DELETE FROM push_tokens WHERE user_id = ? AND token NOT IN
          (SELECT token FROM push_tokens WHERE user_id = ? ORDER BY updated_at DESC LIMIT ${MAX_TOKENS_PER_USER})`),
      deleteToken: db.prepare('DELETE FROM push_tokens WHERE token = ?'),
      deleteOwnToken: db.prepare('DELETE FROM push_tokens WHERE token = ? AND user_id = ?'),
    };
  }

  get enabled() {
    return !!(this.sa || this.transport);
  }

  register(userId, sessionHash, token, platform = 'android') {
    if (typeof token !== 'string' || token.length < 20 || token.length > 4096) {
      const e = new Error('잘못된 푸시 토큰입니다');
      e.code = 'bad_token';
      throw e;
    }
    this.q.upsert.run(token, userId, sessionHash, platform === 'web' ? 'web' : 'android', Date.now());
    this.q.trim.run(userId, userId);
  }

  unregister(userId, token) {
    if (typeof token === 'string') this.q.deleteOwnToken.run(token, userId);
  }

  /**
   * 사용자의 모든 기기에 data 메시지를 보낸다. 실패해도 예외를 던지지 않는다.
   * @param {string} userId
   * @param {Record<string, string|number|boolean>} data  값은 문자열로 바뀐다
   * @param {{ttlSec?: number}} [opts]
   */
  async send(userId, data, { ttlSec = 3600 } = {}) {
    if (!this.enabled) return;
    const tokens = this.q.tokensFor.all(userId, Date.now()).map((r) => r.token);
    if (!tokens.length) return;
    const strData = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v == null ? '' : String(v)]));
    await Promise.all(
      tokens.map(async (token) => {
        const message = {
          token,
          data: strData,
          android: { priority: 'HIGH', ttl: `${Math.max(0, Math.round(ttlSec))}s` },
        };
        try {
          const r = this.transport ? await this.transport(userId, token, message) : await this.sendFcm(message);
          if (r.unregistered) {
            this.q.deleteToken.run(token);
            this.log(`푸시 토큰 삭제(만료): ${userId}`);
          }
        } catch (e) {
          this.log(`푸시 전송 실패: ${userId} ${e.message}`);
        }
      }),
    );
  }

  /** 여러 사용자에게 같은 형태의 알림을 보낸다 (동시 전송 수 제한) */
  async sendMany(items) {
    for (let i = 0; i < items.length; i += SEND_CONCURRENCY) {
      await Promise.all(items.slice(i, i + SEND_CONCURRENCY).map((it) => this.send(it.userId, it.data, it.opts)));
    }
  }

  // ---------------- FCM ----------------

  async sendFcm(message) {
    const accessToken = await this.getAccessToken();
    const res = await fetch(`https://fcm.googleapis.com/v1/projects/${this.sa.project_id}/messages:send`, {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ message }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return { ok: true };
    const body = await res.json().catch(() => ({}));
    const status = body?.error?.status || '';
    const fcmCode = (body?.error?.details || []).map((d) => d.errorCode).find(Boolean) || '';
    // 앱 삭제/토큰 갱신 등으로 더 이상 쓸 수 없는 토큰
    const unregistered = res.status === 404 || fcmCode === 'UNREGISTERED' || (res.status === 400 && fcmCode === 'INVALID_ARGUMENT' && /token/i.test(body?.error?.message || ''));
    if (res.status === 401) this.accessToken = null;
    if (!unregistered) throw new Error(`FCM ${res.status} ${fcmCode || status} ${body?.error?.message || ''}`.trim());
    return { ok: false, unregistered };
  }

  async getAccessToken() {
    if (this.accessToken && Date.now() < this.accessTokenExp - 60_000) return this.accessToken;
    this.tokenPromise ??= this.fetchAccessToken().finally(() => {
      this.tokenPromise = null;
    });
    return this.tokenPromise;
  }

  async fetchAccessToken() {
    const tokenUri = this.sa.token_uri || 'https://oauth2.googleapis.com/token';
    const now = Math.floor(Date.now() / 1000);
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
      iss: this.sa.client_email,
      scope: FCM_SCOPE,
      aud: tokenUri,
      iat: now,
      exp: now + 3600,
    })}`;
    const signature = createSign('RSA-SHA256').update(unsigned).sign(this.sa.private_key, 'base64url');
    const res = await fetch(tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${unsigned}.${signature}`,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.access_token) throw new Error(`OAuth 토큰 발급 실패 (${res.status} ${body.error || ''})`);
    this.accessToken = body.access_token;
    this.accessTokenExp = Date.now() + (Number(body.expires_in) || 3600) * 1000;
    return this.accessToken;
  }
}

/**
 * 환경변수에서 서비스 계정 키를 읽는다.
 *   FCM_SERVICE_ACCOUNT_B64   서비스 계정 키 JSON 을 base64 로 인코딩한 값
 *   FCM_SERVICE_ACCOUNT_FILE  또는 키 파일 경로
 */
export async function loadServiceAccount(env = process.env) {
  let text = '';
  if (env.FCM_SERVICE_ACCOUNT_B64) text = Buffer.from(env.FCM_SERVICE_ACCOUNT_B64, 'base64').toString('utf8');
  else if (env.FCM_SERVICE_ACCOUNT_FILE) text = await (await import('node:fs/promises')).readFile(env.FCM_SERVICE_ACCOUNT_FILE, 'utf8');
  if (!text) return null;
  const sa = JSON.parse(text);
  if (!sa.project_id || !sa.client_email || !sa.private_key) throw new Error('서비스 계정 키에 project_id/client_email/private_key 가 없습니다');
  return sa;
}
