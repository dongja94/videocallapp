// Begent SSO (OpenID Connect, Authorization Code + PKCE) 클라이언트 도우미 — 의존성 없음
// 연동 계약: https://sso.begentgroup.com/docs/integration
//
// 환경변수
//   SSO_ISSUER          기본 https://sso.begentgroup.com
//   SSO_CLIENT_ID       SSO 에 등록한 client_id (없으면 SSO 로그인 끔 → 예전 아이디/비밀번호 로그인)
//   SSO_CLIENT_SECRET   confidential client 의 secret
//   SSO_WEBHOOK_SECRET  웹훅 서명 검증 키
import crypto from 'node:crypto';

export const ISSUER = (process.env.SSO_ISSUER || 'https://sso.begentgroup.com').replace(/\/$/, '');
export const CLIENT_ID = process.env.SSO_CLIENT_ID || '';
const CLIENT_SECRET = process.env.SSO_CLIENT_SECRET || '';
const WEBHOOK_SECRET = process.env.SSO_WEBHOOK_SECRET || '';
export const enabled = !!CLIENT_ID;
export const accountUrl = ISSUER + '/account';
// sso_tx 쿠키 서명 키: client_secret 에서 파생
const TX_KEY = crypto.createHash('sha256').update('sso-tx:' + (CLIENT_SECRET || CLIENT_ID)).digest();

const b64u = (b) => Buffer.from(b).toString('base64url');
const rand = (n = 32) => b64u(crypto.randomBytes(n));
const hmac = (s) => crypto.createHmac('sha256', TX_KEY).update(s).digest('base64url');

/** 로그인 시작: { url, txCookie }. txCookie 를 Set-Cookie 하고 url 로 302 */
export function startLogin({ redirectUri, returnTo = '/', prompt } = {}) {
  const state = rand(16), nonce = rand(16), verifier = rand(32);
  const challenge = b64u(crypto.createHash('sha256').update(verifier).digest());
  const u = new URL(ISSUER + '/authorize');
  u.search = new URLSearchParams({
    client_id: CLIENT_ID, redirect_uri: redirectUri, response_type: 'code',
    scope: 'openid profile email', state, nonce,
    code_challenge: challenge, code_challenge_method: 'S256',
    ...(prompt ? { prompt } : {}),
  });
  const payload = b64u(JSON.stringify({ state, nonce, verifier, returnTo: safePath(returnTo), exp: Date.now() + 10 * 60_000 }));
  return { url: u.toString(), txCookie: `${payload}.${hmac(payload)}` };
}

/** 콜백 처리: 검증된 id_token 클레임과 returnTo. 실패하면 throw */
export async function finishLogin({ query, txCookie, redirectUri }) {
  let returnTo = '/';
  const [payload, sig] = String(txCookie || '').split('.');
  const valid = payload && sig && safeEqual(hmac(payload), sig);
  const tx = valid ? JSON.parse(Buffer.from(payload, 'base64url')) : null;
  if (tx) returnTo = tx.returnTo;
  const fail = (message) => Object.assign(new Error(message), { returnTo });
  if (query.get('error')) throw fail(query.get('error') === 'access_denied' ? '로그인을 취소했습니다' : `SSO 오류: ${query.get('error')}`);
  if (!tx) throw fail('로그인 요청 정보가 없습니다. 다시 시도하세요');
  if (tx.exp < Date.now()) throw fail('로그인 시간이 지났습니다. 다시 시도하세요');
  if (query.get('state') !== tx.state) throw fail('잘못된 로그인 응답입니다 (state)');
  try {
    const tokens = await exchangeCode({ code: query.get('code'), redirectUri, codeVerifier: tx.verifier });
    const claims = await verifyIdToken(tokens.id_token, { nonce: tx.nonce });
    return { claims, returnTo };
  } catch (e) {
    throw fail(e.message);
  }
}

/** code → 토큰 (모바일 교환 엔드포인트에서도 사용) */
export async function exchangeCode({ code, redirectUri, codeVerifier }) {
  const r = await fetch(ISSUER + '/token', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...(CLIENT_SECRET ? { authorization: 'Basic ' + Buffer.from(`${encodeURIComponent(CLIENT_ID)}:${encodeURIComponent(CLIENT_SECRET)}`).toString('base64') } : {}),
    },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: String(code || ''), redirect_uri: redirectUri, code_verifier: String(codeVerifier || ''), client_id: CLIENT_ID }),
    signal: AbortSignal.timeout(10_000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`토큰 교환 실패: ${j.error || r.status} ${j.error_description || ''}`.trim());
  return j;
}

// JWKS 캐시 (모르는 kid 가 오면 다시 받음)
let jwksCache = { at: 0, keys: [] };
async function getKey(kid) {
  const find = () => jwksCache.keys.find((k) => k.kid === kid);
  if (!find() || Date.now() - jwksCache.at > 3600_000) {
    const r = await fetch(ISSUER + '/jwks.json', { signal: AbortSignal.timeout(10_000) });
    jwksCache = { at: Date.now(), keys: (await r.json()).keys || [] };
  }
  const jwk = find();
  if (!jwk) throw new Error('알 수 없는 서명 키');
  return crypto.createPublicKey({ key: jwk, format: 'jwk' });
}

/** id_token 검증 → 클레임 */
export async function verifyIdToken(token, { nonce } = {}) {
  const [h, p, s] = String(token).split('.');
  if (!h || !p || !s) throw new Error('id_token 형식 오류');
  const head = JSON.parse(Buffer.from(h, 'base64url'));
  if (head.alg !== 'RS256') throw new Error('지원하지 않는 alg');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), await getKey(head.kid), Buffer.from(s, 'base64url'));
  if (!ok) throw new Error('id_token 서명 오류');
  const c = JSON.parse(Buffer.from(p, 'base64url'));
  const now = Date.now() / 1000;
  if (c.iss !== ISSUER) throw new Error('iss 불일치');
  if (c.aud !== CLIENT_ID) throw new Error('aud 불일치');
  if (c.exp < now - 60) throw new Error('토큰 만료');
  if (nonce !== undefined && c.nonce !== nonce) throw new Error('nonce 불일치');
  if (typeof c.sub !== 'string' || !c.sub) throw new Error('sub 없음');
  return c;
}

/** SSO 로그아웃 URL (앱 세션을 지운 뒤 여기로 이동) */
export function logoutUrl(postLogoutRedirectUri) {
  const u = new URL(ISSUER + '/logout');
  u.searchParams.set('client_id', CLIENT_ID);
  if (postLogoutRedirectUri) u.searchParams.set('post_logout_redirect_uri', postLogoutRedirectUri);
  return u.toString();
}

/** 웹훅 서명 검증. rawBody 는 파싱 전 문자열. 성공하면 이벤트 객체 */
export function verifyWebhook(rawBody, signatureHeader) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(signatureHeader || ''));
  if (!m || !WEBHOOK_SECRET) throw new Error('서명 없음');
  if (Math.abs(Date.now() / 1000 - Number(m[1])) > 600) throw new Error('오래된 웹훅');
  const want = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${m[1]}.${rawBody}`).digest('hex');
  if (!crypto.timingSafeEqual(Buffer.from(want), Buffer.from(m[2]))) throw new Error('서명 불일치');
  return JSON.parse(rawBody);
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function safePath(p) {
  const s = String(p || '/');
  return s.startsWith('/') && !s.startsWith('//') && !s.includes('\\') ? s : '/';
}
