// Claude 커넥터 문 — OAuth(거래소 아이디·비밀번호로 출입증 받기) + /mcp (MCP 본체). 1단계: 조회와 "검사만" / 2단계(2026-12-20): 주문·취소(trade 범위).
// 설계: 통합 개발/_hq/duet/거래소-MCP-설계.md (알프레드, 2026-12-12). lib.mjs 의 handle 이 아래 주소를 여기로 넘긴다.
//
//   /.well-known/oauth-protected-resource(/mcp)   이 MCP 문이 어느 로그인 서버를 쓰는지 (RFC 9728)
//   /.well-known/oauth-authorization-server       로그인 서버 안내 (RFC 8414)
//   /oauth/register   클라이언트 등록 (RFC 7591 DCR). 상태 없음 — client_id 자체가 서명된 등록증이라 창고에 아무것도 쓰지 않는다
//   /oauth/authorize  거래소 아이디·비밀번호 + "무엇을 허락할까" 화면 → 돌아갈 주소로 코드(2분, PKCE S256 에 묶임)
//   /oauth/token      코드 → 출입증(1시간) + 갱신증(처음 로그인부터 30일). 갱신할 때마다 새 갱신증을 준다
//   /mcp              Streamable HTTP, 상태 없는 JSON-RPC (initialize·ping·tools/list·tools/call, 알림은 202)
//
// 지키는 것
//   - 계좌는 출입증의 이름표 하나뿐이다. 남의 계좌를 고르는 인자가 없다. 주인 계좌(main)로 들어와도 관리자 권한이 없다.
//   - 범위 두 가지: read(조회·검사만) · trade(+ place_order·cancel_order). 허락 화면에서 사람이 고른다(기본 read). 범위는 코드·출입증·갱신증 서명 안에 있다.
//     read 출입증에는 tools/list 에 주문 도구가 나오지 않고, 불러도 거절한다. 지켜보기(watch) 도구는 아직 없다. check_order 는 늘 dry_run 이다.
//   - 주문·취소 요청 번호는 이 문이 만든다(mcp-ord-… / mcp-cxl-…) — 거래소 기록에서 MCP 로 들어온 주문을 가른다.
//   - 돌아갈 주소는 Claude(claude.ai·데스크톱·모바일·Cowork)의 콜백 하나만:
//       https://claude.ai/api/mcp/auth_callback  — 출처 https://claude.com/docs/connectors/building/authentication ("Callback URLs", 2026-12-12 확인)
//     Claude Code 의 localhost 돌아갈 주소는 받지 않는다 (아무 로컬 프로그램이나 그 포트를 차지할 수 있다 — 필요해지면 사용자에게 묻는다).
//   - 서명 열쇠는 세션 열쇠와 다른 파생 'px-mcp:' + GITHUB_TOKEN. 종류(t)를 서명 안에 넣어 코드·출입증·갱신증·등록증을 서로 바꿔 쓰지 못한다.
//   - 끊기: 창고(KV AUTH)의 mcp_gen:{이름표} 세대 번호. "내 설정 → Claude 연결 끊기"가 올리면 그 전 출입증·갱신증이 모두 무효.
//     비밀번호가 바뀌어도 끊긴다 (출입증에 비밀번호 지문 끝 16자 — 세션의 pwTag 와 같은 방식).
//   - 창고 쓰기는 "연결 끊기" 때만 일어난다. 로그인·등록·갱신·조회는 창고를 읽기만 한다 (Cloudflare KV 무료 한도: 쓰기 하루 1,000번).
//
// 알려진 한계 (상태를 두지 않아서)
//   - 코드는 한 번만 쓰이는 것을 창고로 막지 않는다. 대신 2분 만료 + PKCE(검증 값은 Claude 만 갖는다)로 묶는다.
//   - 갱신증을 새로 줘도 예전 갱신증이 바로 끊기지는 않는다 (처음 로그인부터 30일 안에서). 새어 나갔으면 "연결 끊기".

const ALLOWED_REDIRECTS = ['https://claude.ai/api/mcp/auth_callback'];
const ACCESS_SEC = 3600;                    // 출입증 1시간
const REFRESH_DAYS = 30;                    // 갱신증 — 처음 로그인부터 30일
const CODE_SEC = 120;                       // 코드 2분
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const SCOPES = ['read', 'trade'];           // read = 조회·검사만, trade = 주문·취소까지
const TRADE_TOOLS = ['place_order', 'cancel_order'];
let CHECK_WAIT_MS = 25000, CHECK_POLL_MS = 4000;
/** 시험용 — check_order 기다림을 짧게. */
export function _setCheckWait(wait, poll) { CHECK_WAIT_MS = wait; CHECK_POLL_MS = poll; }
const TOKEN_RE = /^pxm_([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/;
const CLIENT_RE = /^mcpc_([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/;
const regRate = new Map();                  // 등록 막이: IP → [시, 횟수] (워커 하나 안에서 대략)

export function isMcpPath(p) {
  return p === '/mcp' || p.startsWith('/oauth/') || p === '/.well-known/oauth-protected-resource'
      || p === '/.well-known/oauth-protected-resource/mcp' || p === '/.well-known/oauth-authorization-server';
}

// ---------- 서명 ----------
async function mcpKey(env, D) {
  const raw = await crypto.subtle.digest('SHA-256', D.te.encode('px-mcp:' + (env.GITHUB_TOKEN || '')));
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function seal(env, D, prefix, obj) {
  const body = D.b64u(D.te.encode(JSON.stringify(obj)));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await mcpKey(env, D), D.te.encode(prefix + body)));
  return `${prefix}${body}.${D.b64u(sig)}`;
}
async function unseal(env, D, prefix, re, s, type) {
  const m = re.exec(String(s || ''));
  if (!m) return null;
  try {
    const ok = await crypto.subtle.verify('HMAC', await mcpKey(env, D), D.b64uToBytes(m[2]), D.te.encode(prefix + m[1]));
    if (!ok) return null;
    const p = JSON.parse(new TextDecoder().decode(D.b64uToBytes(m[1])));
    return p && p.t === type ? p : null;
  } catch (e) { return null; }
}
export const _seal = seal;                  // 시험용 (위조 시험에서 다른 열쇠로 만들어 본다)

const origin = (url) => `${url.protocol}//${url.host}`;
const resourceOf = (url) => `${origin(url)}/mcp`;
const nowSec = () => Math.floor(Date.now() / 1000);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const clientTag = async (D, cid) => (await D.sha256hex(cid)).slice(0, 16);

async function genOf(env, D, id) { const g = await D.kvGet(env, `mcp_gen:${id}`); return Number.isInteger(g) ? g : 0; }

/** "연결 끊기" — 세대 번호를 올린다. 그 전 출입증·갱신증이 모두 무효가 된다. */
export async function revokeMcp(env, id, D) { await D.kvPut(env, `mcp_gen:${id}`, (await genOf(env, D, id)) + 1); }

/** 지금도 유효한 계좌인가: 명단에 있고, 비밀번호가 그대로이고, 끊기지 않았다. 반환 {id, name} 또는 null. */
async function stillValid(env, D, fetchFn, tok) {
  let cfg;
  try { cfg = await D.loadConfig(env, fetchFn); } catch (e) { return null; }
  const p = (cfg.players || []).find((x) => D.accountId(x) === tok.id && D.validId(D.accountId(x)));
  if (!p) return null;
  const pw = await D.pwOf(env, p);
  if (!pw || D.pwTag(pw.hash) !== tok.k) return null;
  if ((await genOf(env, D, tok.id)) !== tok.g) return null;
  return { id: tok.id, name: p.name || tok.id };
}

// ---------- 안내 문서 ----------
function protectedResource(url) {
  return { resource: resourceOf(url), authorization_servers: [origin(url)], scopes_supported: SCOPES,
           bearer_methods_supported: ['header'], resource_name: '모의 거래소' };
}
function authServer(url) {
  const o = origin(url);
  return { issuer: o, authorization_endpoint: `${o}/oauth/authorize`, token_endpoint: `${o}/oauth/token`, registration_endpoint: `${o}/oauth/register`,
           response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
           code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
           scopes_supported: [...SCOPES, 'offline_access'], service_documentation: `${o}/agents.md` };
}

// ---------- 등록 (DCR) ----------
async function register(request, env, D) {
  const oerr = (code, desc, st = 400) => D.json({ error: code, error_description: desc }, st);
  const ip = request.headers.get('CF-Connecting-IP') || 'x';
  const hour = Math.floor(Date.now() / 3600000);
  const [h0, n0] = regRate.get(ip) || [hour, 0];
  const n = h0 === hour ? n0 + 1 : 1;
  regRate.set(ip, [hour, n]);
  if (n > 30) return oerr('invalid_request', '등록이 너무 잦습니다', 429);
  if (!/^application\/json/i.test(request.headers.get('content-type') || '')) return oerr('invalid_client_metadata', 'JSON 으로 보내 주세요');
  const text = await request.text();
  if (text.length > 8000) return oerr('invalid_client_metadata', '너무 깁니다');
  let b; try { b = JSON.parse(text); } catch (e) { b = null; }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return oerr('invalid_client_metadata', '읽을 수 없습니다');
  const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris : [];
  if (!uris.length || uris.length > 4 || !uris.every((u) => typeof u === 'string' && ALLOWED_REDIRECTS.includes(u)))
    return oerr('invalid_redirect_uri', '돌아갈 주소는 Claude 의 콜백(https://claude.ai/api/mcp/auth_callback)만 받습니다');
  if (b.token_endpoint_auth_method && b.token_endpoint_auth_method !== 'none')
    return oerr('invalid_client_metadata', 'token_endpoint_auth_method 는 none 만 받습니다');
  const name = typeof b.client_name === 'string' ? b.client_name.slice(0, 60) : '';
  const iat = nowSec();
  const client_id = await seal(env, D, 'mcpc_', { t: 'client', r: [...new Set(uris)], n: name, iat });
  return D.json({ client_id, client_id_issued_at: iat, redirect_uris: [...new Set(uris)], client_name: name || undefined,
                  token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }, 201);
}

// ---------- 허락 화면 ----------
function page(status, inner) {
  return new Response(
    `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Claude 연결 — 모의 거래소</title>` +
    `<style>body{margin:0;font-family:system-ui,'Noto Sans KR',sans-serif;background:#0b1120;color:#e8edf7;padding:32px 16px;line-height:1.6}` +
    `.w{max-width:440px;margin:0 auto;background:#121a2e;border:1px solid #243052;border-radius:14px;padding:24px 22px}h1{font-size:19px;margin:0 0 10px}` +
    `p{color:#8b97b3;margin:0 0 12px}b{color:#e8edf7}ul{margin:0 0 14px;padding-left:20px;color:#8b97b3}label{display:grid;gap:6px;margin-bottom:12px}` +
    `input{font:inherit;color:#e8edf7;background:#0b1120;border:1px solid #243052;border-radius:10px;padding:10px 12px}` +
    `button{font:inherit;font-weight:700;border:0;border-radius:10px;padding:10px 16px;cursor:pointer;margin-right:8px}` +
    `.go{background:#e8edf7;color:#0b1120}.no{background:transparent;color:#e8edf7;border:1px solid #243052}.bad{color:#ff5b62}fieldset{border:1px solid #243052;border-radius:10px;margin:0 0 12px;padding:10px 12px}legend{color:#8b97b3;padding:0 6px}label.r{display:flex;gap:8px;align-items:flex-start;color:#8b97b3}label.r input{margin-top:6px;padding:0}</style></head>` +
    `<body><div class="w">${inner}</div></body></html>`,
    { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY',
                         // form-action 은 양식을 보낸 뒤의 돌아가기(302)에도 걸리므로 Claude 콜백의 주소도 넣는다.
                         // referrer-policy 를 no-referrer 로 하면 브라우저가 양식 POST 에 Origin: null 을 붙여 아래 출처 확인에 걸린다 — same-origin.
                         'content-security-policy': `frame-ancestors 'none'; form-action 'self' ${ALLOWED_REDIRECTS.map((u) => new URL(u).origin).join(' ')}`,
                         'x-robots-tag': 'noindex, nofollow', 'referrer-policy': 'same-origin' } });
}

/** 들어온 값들이 맞는지 — 맞으면 {client, params}, 아니면 {error}. 돌아갈 주소가 틀리면 돌려보내지 않고 화면에 알린다. */
async function checkAuthParams(env, D, url, q) {
  const client = await unseal(env, D, 'mcpc_', CLIENT_RE, q.client_id, 'client');
  if (!client) return { error: '등록되지 않은 연결입니다. Claude 에서 커넥터를 다시 추가해 주세요.' };
  const redirect = q.redirect_uri || (client.r.length === 1 ? client.r[0] : '');
  if (!client.r.includes(redirect) || !ALLOWED_REDIRECTS.includes(redirect)) return { error: '돌아갈 주소가 등록된 Claude 콜백이 아닙니다.' };
  if (q.response_type !== 'code') return { error: '지원하지 않는 요청입니다 (response_type).' };
  if (q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(q.code_challenge || '')) return { error: 'PKCE(S256)가 없거나 맞지 않습니다.' };
  if (q.resource && q.resource !== resourceOf(url) && q.resource !== origin(url)) return { error: '이 거래소의 MCP 주소가 아닙니다 (resource).' };
  return { client, redirect };
}
const AUTH_FIELDS = ['client_id', 'redirect_uri', 'response_type', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'resource'];

function consentPage(status, q, client, redirect, msg = '', id = '') {
  const host = new URL(redirect).host;
  const hidden = AUTH_FIELDS.map((k) => q[k] ? `<input type="hidden" name="${k}" value="${esc(q[k])}">` : '').join('');
  return page(status,
    `<h1>Claude 에 이 계좌를 허락할까요?</h1>` +
    `<p><b>${esc(client.n || 'Claude')}</b> 가 이 모의 거래소 계좌에 연결하려고 합니다. 허락하면 <b>${esc(host)}</b> 로 돌아갑니다.</p>` +
    `<form method="post" action="/oauth/authorize">${hidden}` +
    `<fieldset><legend>무엇을 허락할까요</legend>` +
    `<label class="r"><input type="radio" name="grant" value="read" checked> <b>조회만</b> — 내 계좌 보기, 종목·시세·시장 현황, 주문을 <b>검사만</b> 하기 (장부에 남지 않음)</label>` +
    `<label class="r"><input type="radio" name="grant" value="trade"> <b>주문까지</b> — 위의 것 + 이 계좌로 주문 내기·취소하기 (가상의 돈, 실제 주문은 나가지 않음)</label>` +
    `</fieldset><p>관리자 기능은 어느 쪽이든 열리지 않습니다. 끊을 때는 "내 설정 → Claude 연결 끊기". 범위를 바꾸려면 끊고 다시 연결합니다.</p>` +
    `<label>아이디<input name="id" autocomplete="username" value="${esc(id)}" required></label>` +
    `<label>비밀번호<input name="password" type="password" autocomplete="current-password" required></label>` +
    (msg ? `<p class="bad" role="alert">${esc(msg)}</p>` : '') +
    `<button class="go" name="decision" value="allow">허락하고 연결</button><button class="no" name="decision" value="deny" formnovalidate>거절</button></form>`);
}

function backTo(redirect, params) {
  const u = new URL(redirect);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') u.searchParams.set(k, v);
  return new Response(null, { status: 302, headers: { Location: u.toString(), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
}

async function authorize(request, env, fetchFn, url, D) {
  if (request.method === 'GET') {
    const q = Object.fromEntries(AUTH_FIELDS.map((k) => [k, url.searchParams.get(k) || '']));
    const c = await checkAuthParams(env, D, url, q);
    if (c.error) return page(400, `<h1>연결할 수 없습니다</h1><p>${esc(c.error)}</p>`);
    return consentPage(200, q, c.client, c.redirect);
  }
  if (request.method !== 'POST') return page(405, '<h1>보내는 방식이 올바르지 않습니다</h1>');
  const o = request.headers.get('Origin');                // 이 화면의 양식에서 온 것만 (브라우저는 POST 에 Origin 을 붙인다)
  if (o && o !== origin(url)) return page(403, '<h1>이 화면에서 보낸 요청이 아닙니다</h1>');
  if (!/^application\/x-www-form-urlencoded/i.test(request.headers.get('content-type') || '')) return page(400, '<h1>요청을 읽을 수 없습니다</h1>');
  const text = await request.text();
  if (text.length > 8000) return page(400, '<h1>요청이 너무 깁니다</h1>');
  const f = new URLSearchParams(text);
  const q = Object.fromEntries(AUTH_FIELDS.map((k) => [k, f.get(k) || '']));
  const c = await checkAuthParams(env, D, url, q);
  if (c.error) return page(400, `<h1>연결할 수 없습니다</h1><p>${esc(c.error)}</p>`);
  if (f.get('decision') === 'deny') return backTo(c.redirect, { error: 'access_denied', state: q.state, iss: origin(url) });
  if (D.tooManyLogins(request)) return consentPage(429, q, c.client, c.redirect, '시도가 너무 많습니다. 한 시간 뒤에 다시 해 주세요.');
  const id = String(f.get('id') || '').trim().toLowerCase();
  const pw = f.get('password') || '';
  let cfg;
  try { cfg = await D.loadConfig(env, fetchFn); } catch (e) { return consentPage(502, q, c.client, c.redirect, '거래소 자료를 읽지 못했습니다. 잠시 뒤 다시 해 주세요.', id); }
  const p = (cfg.players || []).find((x) => D.accountId(x) === id && D.validId(D.accountId(x)));
  const rec = p && await D.pwOf(env, p);
  if (!rec || !(await D.checkPassword(pw, rec.hash))) return consentPage(401, q, c.client, c.redirect, '아이디나 비밀번호가 맞지 않습니다.', id);
  const s = f.get('grant') === 'trade' ? 'trade' : 'read';   // 사람이 고른 것만 — 클라이언트가 보낸 scope 로는 넓어지지 않는다
  const code = await seal(env, D, 'pxm_', { t: 'code', id, s, k: D.pwTag(rec.hash), g: await genOf(env, D, id), c: await clientTag(D, q.client_id),
    r: c.redirect, ch: q.code_challenge, aud: resourceOf(url), exp: nowSec() + CODE_SEC, af: nowSec() });
  return backTo(c.redirect, { code, state: q.state, iss: origin(url) });
}

// ---------- 출입증 ----------
async function token(request, env, fetchFn, url, D) {
  const oerr = (code, desc, st = 400) => D.json({ error: code, error_description: desc }, st);
  if (request.method !== 'POST') return oerr('invalid_request', 'POST 로 보내 주세요', 405);
  if (!/^application\/x-www-form-urlencoded/i.test(request.headers.get('content-type') || '')) return oerr('invalid_request', 'application/x-www-form-urlencoded 로 보내 주세요');
  const text = await request.text();
  if (text.length > 8000) return oerr('invalid_request', '너무 깁니다');
  const f = new URLSearchParams(text);
  const cid = f.get('client_id') || '';
  const client = await unseal(env, D, 'mcpc_', CLIENT_RE, cid, 'client');
  if (!client) return oerr('invalid_client', '등록되지 않은 클라이언트입니다', 401);
  const ctag = await clientTag(D, cid);
  const res = f.get('resource');
  if (res && res !== resourceOf(url) && res !== origin(url)) return oerr('invalid_target', '이 거래소의 MCP 주소가 아닙니다');
  let base;
  if (f.get('grant_type') === 'authorization_code') {
    const code = await unseal(env, D, 'pxm_', TOKEN_RE, f.get('code'), 'code');
    if (!code || code.exp < nowSec() || code.c !== ctag) return oerr('invalid_grant', '코드가 없거나 지났거나 이 클라이언트의 것이 아닙니다');
    if ((f.get('redirect_uri') || code.r) !== code.r) return oerr('invalid_grant', '돌아갈 주소가 다릅니다');
    const ver = f.get('code_verifier') || '';
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(ver)) return oerr('invalid_grant', 'code_verifier 가 없거나 모양이 틀립니다');
    const ch = D.b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', D.te.encode(ver))));
    if (ch !== code.ch) return oerr('invalid_grant', 'PKCE 검증이 맞지 않습니다');
    base = code;
  } else if (f.get('grant_type') === 'refresh_token') {
    const rt = await unseal(env, D, 'pxm_', TOKEN_RE, f.get('refresh_token'), 'rt');
    if (!rt || rt.exp < nowSec() || rt.c !== ctag) return oerr('invalid_grant', '갱신증이 없거나 지났거나 이 클라이언트의 것이 아닙니다');
    base = rt;
  } else return oerr('unsupported_grant_type', 'authorization_code 와 refresh_token 만 받습니다');
  if (!(await stillValid(env, D, fetchFn, base))) return oerr('invalid_grant', '연결이 끊겼거나 비밀번호가 바뀌었습니다. 다시 연결해 주세요.');
  const t = nowSec();
  const scope = base.s === 'trade' ? 'trade' : 'read';
  const common = { id: base.id, s: scope, k: base.k, g: base.g, c: ctag, aud: resourceOf(url) };
  const access_token = await seal(env, D, 'pxm_', { t: 'at', ...common, exp: t + ACCESS_SEC });
  const af = base.af || t;
  const refresh_token = await seal(env, D, 'pxm_', { t: 'rt', ...common, af, exp: af + REFRESH_DAYS * 86400, n: D.b64u(crypto.getRandomValues(new Uint8Array(6))) });
  return D.json({ access_token, token_type: 'Bearer', expires_in: ACCESS_SEC, refresh_token, scope });
}

// ---------- MCP 본체 ----------
const RO = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const ORDER_PROPS = {
  symbol: { type: 'string', description: '종목 번호·기호 (예: 005930, MU). 환전은 USD' },
  side: { type: 'string', enum: ['buy', 'sell'] },
  qty: { description: '주 수. 팔 때 "all" 은 전부', anyOf: [{ type: 'number' }, { type: 'string', enum: ['all'] }] },
  krw: { type: 'number', description: '원화 금액으로 (qty 대신)' },
  usd: { description: '달러 금액으로 (환전·미국 주식). 달러 팔기 "all"', anyOf: [{ type: 'number' }, { type: 'string', enum: ['all'] }] },
  type: { type: 'string', enum: ['market', 'moc', 'limit', 'stop'], description: '기본 market(시장가). moc=종가, limit=지정가, stop=손절' },
  price: { type: 'number', description: '지정가·손절 값' },
  session: { type: 'string', enum: ['regular', 'all'], description: 'all 이면 지정가가 장전·장후에도' },
  valid_days: { type: 'number', description: '주문 유효 거래일 수' },
};
export const TOOLS = [
  { name: 'get_account', title: '내 계좌', annotations: { ...RO, title: '내 계좌' },
    description: '내 모의 거래소 계좌: 예수금(원화·달러), 보유 종목, 살아 있는 주문, 최근 일(feed 최근 20개), 수익률, 장이 열리는 때. 가상의 돈이며 실제 주문은 나가지 않는다.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'get_quote', title: '종목 현재가', annotations: { ...RO, title: '종목 현재가', openWorldHint: true },
    description: '종목 현재가·오늘 그래프·호가 단위·상하한가 (참고용 실시간 값 — 체결은 주문 뒤 1분 시세로 거래소가 계산한다).',
    inputSchema: { type: 'object', properties: { symbol: ORDER_PROPS.symbol }, required: ['symbol'], additionalProperties: false } },
  { name: 'search_symbol', title: '종목 찾기', annotations: { ...RO, title: '종목 찾기', openWorldHint: true },
    description: '이름으로 종목 번호·기호를 찾는다 (예: 삼성, micron).',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false } },
  { name: 'get_market', title: '시장 현황', annotations: { ...RO, title: '시장 현황', openWorldHint: true },
    description: '한국·미국·아시아·유럽 지수, 환율, 금리, 원자재 (참고용).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'check_order', title: '주문 검사만', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: '주문 검사만' },
    description: '주문을 거래소에 "검사만" 맡긴다 (dry_run — 장부에 남지 않고 주문이 나가지 않는다). 받아질지·이유·가장 빠른 체결 때를 알려 준다. ' +
                 '최대 25초 기다리고, 그래도 결과가 없으면 client_id 를 돌려주니 get_request 로 나중에 본다. 이 연결로는 실제 주문을 낼 수 없다.',
    inputSchema: { type: 'object', properties: ORDER_PROPS, required: ['symbol', 'side'], additionalProperties: false } },
  { name: 'place_order', title: '주문 내기', annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false, title: '주문 내기' },
    description: '이 계좌로 주문을 낸다 (가상의 돈, 실제 주문은 나가지 않는다): 사기·팔기, 시장가·종가(moc)·지정가(limit)·손절(stop), 환전(symbol USD). ' +
                 '체결은 거래소가 받은 뒤의 1분 시세로 계산한다 — 지난 가격으로 내는 길은 없다. 최대 25초 기다려 받았는지(accepted)·받지 않았는지(refused, 사유)를 알려 주고, ' +
                 '그래도 결과가 없으면 client_id 를 돌려주니 get_request 로 본다. ref 에는 꼬리표(예: 결정 번호 D003)만 — 거래소는 "왜"를 모르는 곳이라 판단 내용을 싣지 않는다.',
    inputSchema: { type: 'object', properties: { ...ORDER_PROPS, ref: { type: 'string', description: '꼬리표 (예: D003). 판단 내용은 넣지 않는다' } },
                   required: ['symbol', 'side'], additionalProperties: false } },
  { name: 'cancel_order', title: '주문 취소', annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false, title: '주문 취소' },
    description: '살아 있는 내 주문 하나를 취소한다. order = 주문 번호 (예: O0012, get_account 의 orders), why = 짧은 까닭 (필수). 결과는 place_order 처럼 기다려 알려 준다.',
    inputSchema: { type: 'object', properties: { order: { type: 'string', description: '주문 번호 (예: O0012)' }, why: { type: 'string', description: '짧은 까닭 (필수)' } },
                   required: ['order', 'why'], additionalProperties: false } },
  { name: 'get_request', title: '요청 결과', annotations: { ...RO, title: '요청 결과' },
    description: '내가 낸 요청(client_id)의 결과: checked(검사 결과) · accepted · refused(사유) · queued(아직 창구에) · unknown.',
    inputSchema: { type: 'object', properties: { client_id: { type: 'string' } }, required: ['client_id'], additionalProperties: false } },
];

const rpcErr = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const toolText = (obj, isError = false) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj) }], isError });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const acctCache = new Map();                // 이름표 → [시각, 자료] — 같은 계좌 자료를 15초 안에 다시 읽지 않는다 (GitHub API 호출 수)

const toolsFor = (scope) => (scope === 'trade' ? TOOLS : TOOLS.filter((t) => !TRADE_TOOLS.includes(t.name)));
const newCid = (D, kind) => `mcp-${kind}-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 17)}-${D.b64u(crypto.getRandomValues(new Uint8Array(4))).replace(/[_-]/g, 'x')}`;

/** 주문·취소를 창구에 올리고, 거래소가 받을 때까지 (최대 CHECK_WAIT_MS) 기다린다. */
async function submit(env, D, fetchFn, who, req) {
  req.requested_at = new Date().toISOString();
  const r = await D.putInbox(env, who.id, req, fetchFn);
  if (!r.ok) return toolText('거래소에 전하지 못했습니다. 잠시 뒤 다시 해 주세요.', true);
  const until = Date.now() + CHECK_WAIT_MS;
  while (Date.now() < until) {
    await sleep(Math.min(CHECK_POLL_MS, Math.max(0, until - Date.now())));
    const st = await D.lookupRequest(env, who.id, req.client_id, fetchFn).catch(() => null);
    if (st && (st.status === 'accepted' || st.status === 'refused')) { acctCache.delete(who.id); return toolText(st, st.status === 'refused'); }
  }
  return toolText({ client_id: req.client_id, status: 'queued', message: '창구에 올렸습니다. 거래소가 아직 접수하지 않았습니다 (보통 20~60초). 조금 뒤 get_request 로 결과를 보세요.' });
}

async function callTool(name, args, who, env, fetchFn, D) {
  args = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  if (TRADE_TOOLS.includes(name) && who.scope !== 'trade') return toolText('이 연결은 조회만 허락되었습니다. 주문하려면 연결을 끊고 "주문까지" 로 다시 허락해 주세요.', true);
  if (name === 'place_order') {
    const body = {};
    for (const k of [...Object.keys(ORDER_PROPS), 'ref']) if (k in args) body[k] = args[k];
    const req = D.cleanRequest(body);           // dry_run·action·계좌 이름은 애초에 안 들어온다
    req.action = 'order';
    req.client_id = newCid(D, 'ord');
    return submit(env, D, fetchFn, who, req);
  }
  if (name === 'cancel_order') {
    const order = String(args.order || '').trim(), why = String(args.why || '').trim();
    if (!/^[A-Za-z0-9-]{1,20}$/.test(order)) return toolText('order 는 주문 번호입니다 (예: O0012)', true);
    if (!why) return toolText('취소 까닭(why)을 적어야 합니다', true);
    const req = D.cleanRequest({ action: 'cancel', order, why });
    req.client_id = newCid(D, 'cxl');
    return submit(env, D, fetchFn, who, req);
  }
  if (name === 'get_account') {
    const hit = acctCache.get(who.id);
    let a = hit && Date.now() - hit[0] < 15000 ? hit[1] : null;
    if (!a) { a = await D.readJsonFile(env, `docs/data/accounts/${who.id}.json`, fetchFn); if (a) acctCache.set(who.id, [Date.now(), a]); }
    if (!a) return toolText('아직 계좌 자료가 없습니다 (계좌를 연 뒤 첫 정기 실행에서 생깁니다)', true);
    const out = { ...a };
    if (Array.isArray(out.feed) && out.feed.length > 20) { out.feed = out.feed.slice(0, 20); out.feed_note = '최근 20개만 (전체는 거래소 화면)'; }
    return toolText(out);
  }
  if (name === 'get_quote') return toolText(await D.market.quote(String(args.symbol || ''), fetchFn));
  if (name === 'search_symbol') return toolText(await D.market.search(String(args.query || ''), fetchFn));
  if (name === 'get_market') return toolText(await D.market.overview(fetchFn));
  if (name === 'get_request') {
    const cid = String(args.client_id || '');
    if (!/^[A-Za-z0-9._:-]{1,60}$/.test(cid)) return toolText('client_id 는 영문·숫자·._:- 60자까지입니다', true);
    return toolText(await D.lookupRequest(env, who.id, cid, fetchFn));
  }
  if (name === 'check_order') {
    const body = {};
    for (const k of Object.keys(ORDER_PROPS)) if (k in args) body[k] = args[k];
    const req = D.cleanRequest(body);           // 같은 거름망 (action·fork 논거 등은 ORDER_PROPS 에 없어 애초에 안 들어온다)
    delete req.action;
    req.dry_run = true;                         // 1단계: 언제나 검사만
    const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 17);
    req.client_id = `mcp-chk-${stamp}-${D.b64u(crypto.getRandomValues(new Uint8Array(4))).replace(/[_-]/g, 'x')}`;
    req.requested_at = new Date().toISOString();
    const r = await D.putInbox(env, who.id, req, fetchFn);
    if (!r.ok) return toolText('거래소에 전하지 못했습니다. 잠시 뒤 다시 해 주세요.', true);
    const until = Date.now() + CHECK_WAIT_MS;
    while (Date.now() < until) {
      await sleep(Math.min(CHECK_POLL_MS, Math.max(0, until - Date.now())));
      const checks = await D.readJsonFile(env, `docs/data/checks/${who.id}.json`, fetchFn).catch(() => null);
      const hit = (checks || []).find((x) => x.client_id === req.client_id);
      if (hit) return toolText({ client_id: req.client_id, status: 'checked', result: hit });
    }
    return toolText({ client_id: req.client_id, status: 'queued', message: '거래소가 아직 검사하지 않았습니다 (보통 20~60초). 조금 뒤 get_request 로 결과를 보세요.' });
  }
  return null;
}

async function rpc(msg, who, env, fetchFn, D) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return rpcErr(msg && msg.id, -32600, 'JSON-RPC 2.0 요청이 아닙니다');
  const isNote = !('id' in msg);
  if (typeof msg.method !== 'string') return isNote ? null : (('result' in msg || 'error' in msg) ? null : rpcErr(msg.id, -32600, 'method 가 없습니다'));
  if (isNote) return null;                      // 알림(notifications/…)은 받기만 한다
  const id = msg.id;
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
  switch (msg.method) {
    case 'initialize': {
      const v = PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : '2025-06-18';
      return { jsonrpc: '2.0', id, result: { protocolVersion: v, capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'paper-exchange', title: '모의 거래소', version: '1.0.0' },
        instructions: `모의 거래소 계좌 ${who.id} (가상의 돈, 실제 주문은 나가지 않는다). ` +
                      (who.scope === 'trade' ? '이 연결은 주문·취소까지 허락되었다 (place_order·cancel_order). ' : '이 연결은 조회와 "검사만"이다 — 주문·취소는 할 수 없다. ') +
                      '거래소는 "왜"를 모르는 곳이라 판단 내용을 요청에 싣지 않는다.' } };
    }
    case 'ping': return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list': return { jsonrpc: '2.0', id, result: { tools: toolsFor(who.scope) } };
    case 'tools/call': {
      if (TRADE_TOOLS.includes(params.name) && who.scope !== 'trade') return rpcErr(id, -32602, '이 연결은 조회만 허락되었습니다 — 주문 도구를 쓸 수 없습니다');
      if (!TOOLS.some((t) => t.name === params.name)) return rpcErr(id, -32602, `모르는 도구입니다: ${String(params.name).slice(0, 40)}`);
      try { return { jsonrpc: '2.0', id, result: await callTool(params.name, params.arguments, who, env, fetchFn, D) }; }
      catch (e) { return { jsonrpc: '2.0', id, result: toolText(/올바르지|아닙니다/.test(String(e.message)) ? e.message : '자료를 읽지 못했습니다. 잠시 뒤 다시 해 주세요.', true) }; }
    }
    default: return rpcErr(id, -32601, `지원하지 않는 method 입니다: ${msg.method.slice(0, 40)}`);
  }
}

const ALLOWED_ORIGINS = /^https:\/\/([a-z0-9-]+\.)?claude\.(ai|com)$/;

async function mcp(request, env, fetchFn, url, D) {
  const unauth = (why) => new Response(JSON.stringify({ error: 'invalid_token', error_description: why }), { status: 401, headers: {
    'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
    'www-authenticate': `Bearer resource_metadata="${origin(url)}/.well-known/oauth-protected-resource"` + (why ? ', error="invalid_token"' : '') } });
  const m = /^Bearer\s+(\S+)$/.exec(request.headers.get('Authorization') || '');
  if (!m) return unauth('');
  const tok = await unseal(env, D, 'pxm_', TOKEN_RE, m[1], 'at');
  if (!tok || tok.exp < nowSec() || tok.aud !== resourceOf(url)) return unauth('출입증이 없거나 틀렸거나 지났습니다');
  const valid = await stillValid(env, D, fetchFn, tok);
  if (!valid) return unauth('연결이 끊겼거나 비밀번호가 바뀌었습니다');
  const who = { ...valid, scope: tok.s === 'trade' ? 'trade' : 'read' };
  const o = request.headers.get('Origin');      // DNS 재바인딩 막이 (MCP 전송 규격) — 브라우저에서 오면 이 주소나 Claude 만
  if (o && o !== origin(url) && !ALLOWED_ORIGINS.test(o)) return D.json({ error: '허락하지 않은 곳에서 온 요청입니다' }, 403);
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });   // 상태 없음 — 서버가 먼저 보내는 흐름(GET SSE)은 없다
  const pv = request.headers.get('MCP-Protocol-Version');
  if (pv && !PROTOCOLS.includes(pv)) return D.json(rpcErr(null, -32600, `지원하지 않는 MCP-Protocol-Version: ${pv.slice(0, 20)}`), 400);
  if (D.overRate(`mcp:${who.id}`)) return D.json(rpcErr(null, -32000, '요청이 너무 많습니다 (1분에 60번까지)'), 429);
  if (!/^application\/json/i.test(request.headers.get('content-type') || '')) return D.json(rpcErr(null, -32700, 'JSON 으로 보내 주세요'), 400);
  const text = await request.text();
  if (text.length > 40000) return D.json(rpcErr(null, -32600, '요청이 너무 깁니다'), 400);
  let body; try { body = JSON.parse(text); } catch (e) { return D.json(rpcErr(null, -32700, 'JSON 을 읽을 수 없습니다'), 400); }
  if (Array.isArray(body)) {                    // 2025-03-26 의 묶음 요청
    if (!body.length || body.length > 20) return D.json(rpcErr(null, -32600, '묶음이 비었거나 너무 큽니다'), 400);
    const out = [];
    for (const x of body) { const r = await rpc(x, who, env, fetchFn, D); if (r) out.push(r); }
    return out.length ? D.json(out) : new Response(null, { status: 202 });
  }
  const r = await rpc(body, who, env, fetchFn, D);
  return r ? D.json(r) : new Response(null, { status: 202 });
}

/** lib.mjs 의 handle 이 부른다. */
export async function handleMcpRoutes(request, env, fetchFn, url, D) {
  const p = url.pathname;
  if (p === '/.well-known/oauth-protected-resource' || p === '/.well-known/oauth-protected-resource/mcp')
    return request.method === 'GET' ? D.json(protectedResource(url)) : D.json({ error: '보내는 방식이 올바르지 않습니다' }, 405);
  if (p === '/.well-known/oauth-authorization-server')
    return request.method === 'GET' ? D.json(authServer(url)) : D.json({ error: '보내는 방식이 올바르지 않습니다' }, 405);
  if (p === '/oauth/register') return request.method === 'POST' ? register(request, env, D) : D.json({ error: 'invalid_request' }, 405);
  if (p === '/oauth/authorize') return authorize(request, env, fetchFn, url, D);
  if (p === '/oauth/token') return token(request, env, fetchFn, url, D);
  if (p === '/mcp') return mcp(request, env, fetchFn, url, D);
  return D.json({ error: '없는 주소입니다' }, 404);
}
