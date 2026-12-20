// Claude 커넥터 문(OAuth + /mcp) 시험 — 네트워크 없이 가짜 저장소·가짜 로그인 창고로 돈다.
// 실행: node tests/test_mcp.mjs
import { handle, hashPassword, makeSession, newAgentKey, _resetCaches } from '../site/lib.mjs';
import { TOOLS, _seal, _setCheckWait } from '../site/mcp.mjs';

const fails = [];
const check = (label, cond, detail = '') => {
  console.log((cond ? '  통과 ' : '  실패 ') + label + (!cond && detail ? ' — ' + detail : ''));
  if (!cond) fails.push(label);
};

const site = 'https://exchange.sharktalk.co.kr';
const CB = 'https://claude.ai/api/mcp/auth_callback';
const kb = await newAgentKey(), k1 = await newAgentKey();
const players = { players: [{ github: 'boss', name: '주인', main: true }, { id: 'p1', name: '1호', agent: '선수', api_keys: [{ hash: k1.hash }] },
                            { id: 'bob', name: '밥' }, { id: 'nopw', name: '비밀번호 없음', api_keys: [{ hash: kb.hash }] }] };
const feed = Array.from({ length: 50 }, (_, i) => ({ seq: 50 - i, text: '일 ' + (50 - i) }));
const files = {
  'players.json': players,
  'docs/data/accounts/p1.json': { account: '1호', feed, orders: [{ id: 'O0001', client_id: 'c-ord', status: 'pending' }] },
  'docs/data/accounts/boss.json': { account: '주인', feed: [] },
  'docs/data/accounts/bob.json': { account: '밥', feed: [] },
};
let puts = [];
let onPut = null;
const fetchFn = async (url, init = {}) => {
  const m = /^https:\/\/api\.github\.com\/repos\/owner\/data\/(.*)$/.exec(url);
  if (!m || init.headers.authorization !== 'Bearer tok') return new Response('no', { status: 401 });
  if ((init.method || 'GET') === 'GET' && m[1].startsWith('contents/')) {
    const f = files[decodeURIComponent(m[1].slice(9).split('?')[0])];
    return f === undefined ? new Response('없음', { status: 404 }) : Response.json(f);
  }
  if (init.method === 'PUT' && m[1].startsWith('contents/')) {
    const path = m[1].slice(9);
    const body = JSON.parse(Buffer.from(JSON.parse(init.body).content, 'base64').toString('utf8'));
    puts.push({ path, body });
    if (onPut) onPut(path, body);
    return Response.json({ ok: true }, { status: 201 });
  }
  return new Response('?', { status: 500 });
};
const kv = new Map();
let kvWrites = 0;
const env = { GITHUB_REPO: 'owner/data', GITHUB_TOKEN: 'tok',
              AUTH: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kvWrites++; kv.set(k, v); }, delete: async (k) => { kvWrites++; kv.delete(k); } } };
const PW = { boss: 'boss-pass-1', p1: 'p1-pass-11', bob: 'bob-pass-1' };
for (const [id, pw] of Object.entries(PW)) kv.set(`pw:${id}`, JSON.stringify({ hash: await hashPassword(pw), at: 't' }));
_resetCaches();
_setCheckWait(300, 50);

let ipN = 0;
async function req(path, { method = 'GET', headers = {}, body, form, auth } = {}) {
  const h = { 'CF-Connecting-IP': '10.0.0.' + (++ipN % 250), ...headers };
  let b;
  if (form) { h['content-type'] = 'application/x-www-form-urlencoded'; b = new URLSearchParams(form).toString(); }
  else if (body !== undefined) { h['content-type'] = h['content-type'] || 'application/json'; b = typeof body === 'string' ? body : JSON.stringify(body); }
  if (auth) h.Authorization = `Bearer ${auth}`;
  const res = await handle(new Request(site + path, { method, headers: h, body: b, redirect: 'manual' }), env, async () => new Response('화면'), fetchFn);
  const text = await res.text(); let data; try { data = JSON.parse(text); } catch (e) { data = text; }
  return { status: res.status, data, headers: res.headers };
}
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const pkce = async () => { const v = b64u(crypto.getRandomValues(new Uint8Array(40))); return { v, c: b64u(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v))) }; };
const rpcCall = (tok, method, params, id = 1) => req('/mcp', { method: 'POST', auth: tok, body: { jsonrpc: '2.0', id, method, params },
  headers: { Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18' } });
const tool = async (tok, name, args = {}) => { const r = await rpcCall(tok, 'tools/call', { name, arguments: args }); return r.data.result; };
const toolJson = (res) => { try { return JSON.parse(res.content[0].text); } catch (e) { return res && res.content && res.content[0].text; } };

console.log('안내 문서');
let r = await req('/.well-known/oauth-protected-resource');
check('보호 자원: resource 는 MCP 주소 그대로, 로그인 서버는 이 주소', r.status === 200 && r.data.resource === site + '/mcp' && r.data.authorization_servers[0] === site);
check('/mcp 경로를 붙인 보호 자원 주소도 같다', (await req('/.well-known/oauth-protected-resource/mcp')).data.resource === site + '/mcp');
r = await req('/.well-known/oauth-authorization-server');
check('로그인 서버 안내: S256·DCR·공개 클라이언트(none), CIMD 는 내세우지 않는다', r.status === 200 && r.data.issuer === site
      && r.data.code_challenge_methods_supported.join() === 'S256' && r.data.registration_endpoint === site + '/oauth/register'
      && r.data.token_endpoint_auth_methods_supported.join() === 'none' && !('client_id_metadata_document_supported' in r.data));

console.log('출입증 없음·틀림 → 401');
r = await req('/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
check('출입증 없이 → 401 + WWW-Authenticate 의 resource_metadata', r.status === 401
      && /resource_metadata="https:\/\/exchange\.sharktalk\.co\.kr\/\.well-known\/oauth-protected-resource"/.test(r.headers.get('www-authenticate') || ''));
check('GET /mcp 도 출입증 없이는 401', (await req('/mcp')).status === 401);
check('아무 글자 출입증 → 401', (await rpcCall('pxm_abc.def', 'tools/list')).status === 401 && (await rpcCall('hello', 'tools/list')).status === 401);
check('에이전트 열쇠(pxk_)로는 /mcp 가 열리지 않는다', (await rpcCall(k1.key, 'tools/list')).status === 401);
const sessP1 = 'px_session=' + await makeSession(env, 'p1', JSON.parse(kv.get('pw:p1')).hash.slice(-16));
check('거래소 세션 쿠키로도 열리지 않는다', (await req('/mcp', { method: 'POST', headers: { Cookie: sessP1 }, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).status === 401);

console.log('등록 (DCR)');
const kvW0 = kvWrites;
check('다른 돌아갈 주소는 등록하지 않는다', (await req('/oauth/register', { method: 'POST', body: { redirect_uris: ['https://evil.example/cb'] } })).data.error === 'invalid_redirect_uri'
      && (await req('/oauth/register', { method: 'POST', body: { redirect_uris: [CB, 'https://evil.example/cb'] } })).status === 400
      && (await req('/oauth/register', { method: 'POST', body: { redirect_uris: ['http://localhost:3118/callback'] } })).status === 400
      && (await req('/oauth/register', { method: 'POST', body: { redirect_uris: ['https://claude.ai/api/mcp/auth_callback/../x'] } })).status === 400);
r = await req('/oauth/register', { method: 'POST', body: { redirect_uris: [CB], client_name: 'Claude', token_endpoint_auth_method: 'none' } });
const CID = r.data.client_id;
check('Claude 콜백이면 201 + client_id (공개 클라이언트)', r.status === 201 && /^mcpc_/.test(CID) && r.data.token_endpoint_auth_method === 'none', JSON.stringify(r.data));
const CID2 = (await req('/oauth/register', { method: 'POST', body: { redirect_uris: [CB] } })).data.client_id;

console.log('허락 화면');
const P = await pkce();
const q = (o = {}) => '/oauth/authorize?' + new URLSearchParams({ response_type: 'code', client_id: CID, redirect_uri: CB, state: 'st-1',
  code_challenge: P.c, code_challenge_method: 'S256', scope: 'read', resource: site + '/mcp', ...o }).toString();
r = await req(q());
check('맞는 요청이면 로그인·허락 화면 (돌아갈 곳 claude.ai 를 보여 주고, 틀에 넣지 못하게)', r.status === 200 && /claude\.ai/.test(r.data) && /조회만/.test(r.data) && /주문까지/.test(r.data) && /name="grant" value="read" checked/.test(r.data)
      && /name="password"/.test(r.data) && r.headers.get('x-frame-options') === 'DENY'
      && /form-action 'self' https:\/\/claude\.ai/.test(r.headers.get('content-security-policy')) && r.headers.get('referrer-policy') === 'same-origin');
r = await req(q({ redirect_uri: 'https://evil.example/cb' }));
check('다른 redirect_uri 는 거절하고 그리로 돌려보내지 않는다', r.status === 400 && !r.headers.get('location'));
check('PKCE 가 없거나 plain 이면 거절', (await req(q({ code_challenge: '' }))).status === 400 && (await req(q({ code_challenge_method: 'plain' }))).status === 400);
check('등록증을 위조하면 거절', (await req(q({ client_id: CID.slice(0, -3) + 'AAA' }))).status === 400
      && (await req(q({ client_id: await _seal({ GITHUB_TOKEN: 'other' }, deps(), 'mcpc_', { t: 'client', r: ['https://evil.example/cb'] }), redirect_uri: 'https://evil.example/cb' }))).status === 400);
check('다른 resource 는 거절', (await req(q({ resource: 'https://other.example/mcp' }))).status === 400);

const formOf = (o = {}) => ({ response_type: 'code', client_id: CID, redirect_uri: CB, state: 'st-1', code_challenge: P.c, code_challenge_method: 'S256',
  scope: 'read trade', resource: site + '/mcp', id: 'p1', password: PW.p1, decision: 'allow', ...o });
const authz = (o, headers = { Origin: site }) => req('/oauth/authorize', { method: 'POST', form: formOf(o), headers });
check('비밀번호가 틀리면 다시 화면 (401), 돌려보내지 않는다', (await authz({ password: 'wrong-pass' })).status === 401);
check('비밀번호가 없는 계좌·명단에 없는 아이디도 401', (await authz({ id: 'nopw', password: 'x'.repeat(10) })).status === 401 && (await authz({ id: 'ghost' })).status === 401);
check('다른 사이트에서 보낸 양식은 403', (await authz({}, { Origin: 'https://evil.example' })).status === 403);
r = await authz({ decision: 'deny', password: '' });
check('거절하면 access_denied 로 돌아간다', r.status === 302 && /^https:\/\/claude\.ai\/api\/mcp\/auth_callback\?error=access_denied&state=st-1/.test(r.headers.get('location')));
r = await authz({});
const loc = new URL(r.headers.get('location') || 'https://x/');
const CODE = loc.searchParams.get('code');
check('허락하면 Claude 콜백으로 code·state·iss', r.status === 302 && loc.origin + loc.pathname === CB && /^pxm_/.test(CODE)
      && loc.searchParams.get('state') === 'st-1' && loc.searchParams.get('iss') === site);

console.log('출입증 받기');
const tokenReq = (o) => req('/oauth/token', { method: 'POST', form: { grant_type: 'authorization_code', code: CODE, redirect_uri: CB, client_id: CID,
  code_verifier: P.v, resource: site + '/mcp', ...o } });
check('PKCE 검증 값이 틀리면 invalid_grant', (await tokenReq({ code_verifier: (await pkce()).v })).data.error === 'invalid_grant'
      && (await tokenReq({ code_verifier: '' })).data.error === 'invalid_grant');
check('다른 클라이언트·다른 돌아갈 주소·다른 resource 로는 못 바꾼다', (await tokenReq({ client_id: CID2 })).data.error === 'invalid_grant'
      && (await tokenReq({ redirect_uri: 'https://evil.example/cb' })).data.error === 'invalid_grant'
      && (await tokenReq({ resource: 'https://other.example/mcp' })).data.error === 'invalid_target');
check('JSON 으로 보내면 400 (form 만 받는다)', (await req('/oauth/token', { method: 'POST', body: { grant_type: 'authorization_code' } })).status === 400);
const expired = await _seal(env, deps(), 'pxm_', { t: 'code', id: 'p1', k: JSON.parse(kv.get('pw:p1')).hash.slice(-16), g: 0,
  c: (await sha(CID)).slice(0, 16), r: CB, ch: P.c, aud: site + '/mcp', exp: Math.floor(Date.now() / 1000) - 1, af: 1 });
check('지난 코드는 invalid_grant', (await tokenReq({ code: expired })).data.error === 'invalid_grant');
r = await tokenReq({});
const AT = r.data.access_token, RT = r.data.refresh_token;
check('맞으면 출입증(1시간)·갱신증, 범위는 read 뿐 (trade 를 달라고 해도)', r.status === 200 && /^pxm_/.test(AT) && /^pxm_/.test(RT) && r.data.expires_in === 3600
      && r.data.scope === 'read' && r.data.token_type === 'Bearer', JSON.stringify(r.data));
check('로그인·등록·출입증 받기에서 창고에 쓰지 않는다', kvWrites === kvW0, `${kvWrites - kvW0}번 씀`);

console.log('MCP 본체');
r = await rpcCall(AT, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
check('initialize', r.status === 200 && r.data.result.protocolVersion === '2025-06-18' && r.data.result.capabilities.tools && /p1/.test(r.data.result.instructions));
check('모르는 판이면 2025-06-18 로 답한다', (await rpcCall(AT, 'initialize', { protocolVersion: '1999-01-01' })).data.result.protocolVersion === '2025-06-18');
r = await req('/mcp', { method: 'POST', auth: AT, body: { jsonrpc: '2.0', method: 'notifications/initialized' } });
check('알림은 202, 본문 없음', r.status === 202 && r.data === '');
r = await rpcCall(AT, 'tools/list');
const names = (r.data.result.tools || []).map((t) => t.name);
check('read 범위: 도구는 여섯 가지 — 주문·취소·지켜보기 도구가 tools/list 에 없다', names.sort().join() === 'check_order,get_account,get_market,get_quote,get_request,search_symbol'
      && !names.some((n) => /place|^order|cancel|watch|fork|admin|trade/.test(n)) && TOOLS.length === 8, names.join());
check('조회 도구 다섯은 readOnlyHint', r.data.result.tools.filter((t) => t.annotations.readOnlyHint).map((t) => t.name).sort().join() === 'get_account,get_market,get_quote,get_request,search_symbol');
puts = [];
check('read 범위로는 place_order·cancel_order 를 부를 수 없고 창구에 아무것도 안 올라간다', (await rpcCall(AT, 'tools/call', { name: 'place_order', arguments: { symbol: 'MU', side: 'buy', qty: 1 } })).data.error?.code === -32602
      && (await rpcCall(AT, 'tools/call', { name: 'cancel_order', arguments: { order: 'O0001', why: 'x' } })).data.error?.code === -32602 && puts.length === 0);
check('없는 method 는 -32601', (await rpcCall(AT, 'resources/list')).data.error?.code === -32601);
check('GET /mcp 는 405 (상태 없음)', (await req('/mcp', { auth: AT })).status === 405);
check('모르는 MCP-Protocol-Version 머리말은 400', (await req('/mcp', { method: 'POST', auth: AT, headers: { 'MCP-Protocol-Version': '1999-01-01' }, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status === 400);
check('남의 사이트 Origin 은 403', (await req('/mcp', { method: 'POST', auth: AT, headers: { Origin: 'https://evil.example' }, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status === 403
      && (await req('/mcp', { method: 'POST', auth: AT, headers: { Origin: 'https://claude.ai' }, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status === 200);
let a = toolJson(await tool(AT, 'get_account'));
check('get_account: 자기 계좌, feed 는 최근 20개', a.account === '1호' && a.feed.length === 20 && a.feed[0].seq === 50 && a.feed_note);
check('get_account 는 남의 계좌를 고르는 인자를 받지 않는다 (넣어도 자기 계좌)', toolJson(await tool(AT, 'get_account', { account: 'bob' })).account === '1호');
check('get_request', toolJson(await tool(AT, 'get_request', { client_id: 'c-ord' })).status === 'accepted'
      && toolJson(await tool(AT, 'get_request', { client_id: '../x' })) !== null && (await tool(AT, 'get_request', { client_id: '../x' })).isError);

console.log('check_order — 언제나 검사만');
puts = [];
let res = await tool(AT, 'check_order', { symbol: 'MU', side: 'buy', qty: 3, dry_run: false, action: 'cancel', account: 'boss', client_id: 'mine', arguments: 'x' });
const sent = puts[0];
check('창구에는 dry_run: true 로만, 자기 창구에만, mcp-chk- 번호로', puts.length === 1 && sent.path.startsWith('inbox/p1/mcp-chk-') && sent.body.dry_run === true
      && !('action' in sent.body) && !('account' in sent.body) && !('arguments' in sent.body) && /^mcp-chk-/.test(sent.body.client_id) && sent.body.qty === 3, JSON.stringify(puts));
check('결과가 없으면 기다리다 queued + client_id', toolJson(res).status === 'queued' && toolJson(res).client_id === sent.body.client_id);
onPut = (path, body) => { files['docs/data/checks/p1.json'] = [{ client_id: body.client_id, ok: true, would: '삽니다' }]; };
res = await tool(AT, 'check_order', { symbol: '005930', side: 'buy', krw: 1000000 });
onPut = null;
check('검사 결과가 나오면 checked 와 결과', toolJson(res).status === 'checked' && toolJson(res).result.ok === true, JSON.stringify(res));
check('dry_run 이 아닌 요청은 한 번도 나가지 않았다', puts.every((p) => p.body.dry_run === true));

console.log('trade 범위 — 주문까지');
const PT = await pkce();
r = await authz({ code_challenge: PT.c, grant: 'trade' });
r = await req('/oauth/token', { method: 'POST', form: { grant_type: 'authorization_code', code: new URL(r.headers.get('location')).searchParams.get('code'),
  redirect_uri: CB, client_id: CID, code_verifier: PT.v } });
const TAT = r.data.access_token, TRT = r.data.refresh_token;
check('허락 화면에서 "주문까지"를 고르면 trade 범위', r.data.scope === 'trade');
const tnames = (await rpcCall(TAT, 'tools/list')).data.result.tools;
check('trade 범위: tools/list 에 place_order·cancel_order 가 더해지고 destructiveHint', tnames.length === 8
      && tnames.filter((t) => t.annotations.destructiveHint).map((t) => t.name).sort().join() === 'cancel_order,place_order');
check('trade 범위 initialize 안내', /주문·취소까지/.test((await rpcCall(TAT, 'initialize', { protocolVersion: '2025-06-18' })).data.result.instructions));
const acctP1 = files['docs/data/accounts/p1.json'];
puts = [];
onPut = (path, body) => { acctP1.orders.push({ id: 'O0002', client_id: body.client_id, status: 'pending', symbol: body.symbol, side: body.side, qty: body.qty }); };
res = await tool(TAT, 'place_order', { symbol: 'QQQ', side: 'buy', qty: 5, ref: 'D003', dry_run: true, action: 'cancel', account: 'boss', client_id: 'mine' });
onPut = null;
const ord = puts[0];
check('place_order: 자기 창구에 action order, dry_run 없이, mcp-ord- 번호, 계좌·client_id 인자는 무시', puts.length === 1 && ord.path.startsWith('inbox/p1/mcp-ord-')
      && ord.body.action === 'order' && !('dry_run' in ord.body) && !('account' in ord.body) && /^mcp-ord-/.test(ord.body.client_id)
      && ord.body.symbol === 'QQQ' && ord.body.qty === 5 && ord.body.ref === 'D003' && ord.body.requested_at, JSON.stringify(puts));
check('place_order: 거래소가 받으면 accepted 와 주문 (장부에 남음)', toolJson(res).status === 'accepted' && toolJson(res).order.id === 'O0002' && !res.isError, JSON.stringify(res));
puts = [];
onPut = (path, body) => { acctP1.orders.find((o) => o.id === 'O0002').result = { client_id: body.client_id }; acctP1.orders.find((o) => o.id === 'O0002').status = 'cancelled'; };
res = await tool(TAT, 'cancel_order', { order: 'O0002', why: '다시 생각' });
onPut = null;
check('cancel_order: action cancel·order·why, mcp-cxl- 번호, 받으면 accepted', puts.length === 1 && puts[0].path.startsWith('inbox/p1/mcp-cxl-') && puts[0].body.action === 'cancel'
      && puts[0].body.order === 'O0002' && puts[0].body.why === '다시 생각' && toolJson(res).status === 'accepted' && toolJson(res).action === 'cancel', JSON.stringify(res));
puts = [];
check('cancel_order: why·order 가 없으면 창구에 올리지 않는다', (await tool(TAT, 'cancel_order', { order: 'O0002', why: ' ' })).isError
      && (await tool(TAT, 'cancel_order', { order: '../x', why: 'y' })).isError && puts.length === 0);
onPut = (path, body) => { acctP1.refused = [{ client_id: body.client_id, why: '주문 가능 금액이 모자랍니다', ts: 't' }]; };
res = await tool(TAT, 'place_order', { symbol: 'QQQ', side: 'buy', qty: 99999 });
onPut = null;
check('거래소가 받지 않으면 refused 와 사유 (isError)', toolJson(res).status === 'refused' && /모자랍니다/.test(toolJson(res).why) && res.isError);
res = await tool(TAT, 'place_order', { symbol: 'USD', side: 'buy', krw: 3000000 });
check('환전 주문도 같은 길, 결과가 늦으면 queued + client_id', puts.at(-1).body.symbol === 'USD' && puts.at(-1).body.krw === 3000000 && toolJson(res).status === 'queued'
      && toolJson(res).client_id === puts.at(-1).body.client_id);
r = await req('/oauth/token', { method: 'POST', form: { grant_type: 'refresh_token', refresh_token: TRT, client_id: CID } });
check('갱신해도 범위는 그대로 (trade 는 trade, read 는 read)', r.data.scope === 'trade'
      && (await req('/oauth/token', { method: 'POST', form: { grant_type: 'refresh_token', refresh_token: RT, client_id: CID } })).data.scope === 'read');
const readBody = JSON.parse(Buffer.from(AT.slice(4).split('.')[0], 'base64url').toString());
check('read 출입증의 범위만 trade 로 바꾸면 → 401', (await rpcCall(`pxm_${Buffer.from(JSON.stringify({ ...readBody, s: 'trade' })).toString('base64url')}.${AT.slice(4).split('.')[1]}`, 'tools/list')).status === 401);

console.log('위조');
const D = deps();
const tagP1 = JSON.parse(kv.get('pw:p1')).hash.slice(-16);
const payload = (o) => ({ t: 'at', id: 'p1', s: 'read', k: tagP1, g: 0, c: 'x', aud: site + '/mcp', exp: Math.floor(Date.now() / 1000) + 3600, ...o });
check('다른 열쇠로 서명한 출입증 → 401', (await rpcCall(await _seal({ GITHUB_TOKEN: 'other' }, D, 'pxm_', payload({})), 'tools/list')).status === 401);
const [bodyPart, sigPart] = AT.slice(4).split('.');
const bobBody = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(bodyPart, 'base64url').toString()), id: 'bob' })).toString('base64url');
check('이름표만 남의 것으로 바꾼 출입증 → 401', (await rpcCall(`pxm_${bobBody}.${sigPart}`, 'tools/list')).status === 401);
const bossBody = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(bodyPart, 'base64url').toString()), id: 'boss', s: 'trade' })).toString('base64url');
check('주인 이름표·trade 범위로 바꿔도 → 401', (await rpcCall(`pxm_${bossBody}.${sigPart}`, 'tools/list')).status === 401);
check('비밀번호 지문을 모르는 남의 이름표 출입증 (맞는 열쇠라도) → 401', (await rpcCall(await _seal(env, D, 'pxm_', payload({ id: 'bob' })), 'tools/list')).status === 401);
check('갱신증·코드를 출입증으로 쓰면 → 401', (await rpcCall(RT, 'tools/list')).status === 401 && (await rpcCall(CODE, 'tools/list')).status === 401);
check('세션 쿠키 열쇠(px-session)로 만든 것 → 401', (await rpcCall('pxm_' + (await makeSession(env, 'p1', tagP1)), 'tools/list')).status === 401);
check('다른 aud(resource)의 출입증 → 401', (await rpcCall(await _seal(env, D, 'pxm_', payload({ aud: 'https://other.example/mcp' })), 'tools/list')).status === 401);
check('지난 출입증 → 401', (await rpcCall(await _seal(env, D, 'pxm_', payload({ exp: 1 })), 'tools/list')).status === 401);

console.log('주인 계좌로 연결해도 관리자 권한 없음');
const P2 = await pkce();
r = await req('/oauth/authorize', { method: 'POST', headers: { Origin: site }, form: formOf({ id: 'boss', password: PW.boss, code_challenge: P2.c }) });
const bossCode = new URL(r.headers.get('location')).searchParams.get('code');
const bossAT = (await req('/oauth/token', { method: 'POST', form: { grant_type: 'authorization_code', code: bossCode, redirect_uri: CB, client_id: CID, code_verifier: P2.v } })).data.access_token;
check('주인 출입증(read): 자기(주인) 계좌만, 도구는 같은 여섯 가지', toolJson(await tool(bossAT, 'get_account')).account === '주인'
      && (await rpcCall(bossAT, 'tools/list')).data.result.tools.length === 6);
check('MCP 출입증으로 관리·주문·자료 주소는 열리지 않는다', (await req('/api/admin', { method: 'POST', auth: bossAT, headers: { Origin: site }, body: { action: 'add_player', id: 'x' } })).status === 401
      && (await req('/data/league.json', { auth: bossAT })).status === 401 && (await req('/api/v1/account', { auth: bossAT })).status === 401
      && (await req('/api/order', { method: 'POST', auth: bossAT, headers: { Origin: site }, body: { symbol: 'MU', side: 'buy', qty: 1 } })).status === 401);

console.log('갱신과 끊기');
r = await req('/oauth/token', { method: 'POST', form: { grant_type: 'refresh_token', refresh_token: RT, client_id: CID } });
const AT2 = r.data.access_token, RT2 = r.data.refresh_token;
check('갱신하면 새 출입증과 새 갱신증', r.status === 200 && AT2 && RT2 && RT2 !== RT && (await rpcCall(AT2, 'ping')).status === 200);
check('다른 클라이언트의 갱신증으로는 못 받는다', (await req('/oauth/token', { method: 'POST', form: { grant_type: 'refresh_token', refresh_token: RT, client_id: CID2 } })).data.error === 'invalid_grant');
check('출입증을 갱신증 자리에 넣으면 invalid_grant', (await req('/oauth/token', { method: 'POST', form: { grant_type: 'refresh_token', refresh_token: AT, client_id: CID } })).data.error === 'invalid_grant');
check('끊기는 로그인한 사람이 이 화면에서만', (await req('/api/mcp/revoke', { method: 'POST', body: {} })).status === 401
      && (await req('/api/mcp/revoke', { method: 'POST', headers: { Cookie: sessP1, Origin: 'https://evil.example' }, body: {} })).status === 403);
const kvW1 = kvWrites;
r = await req('/api/mcp/revoke', { method: 'POST', headers: { Cookie: sessP1, Origin: site }, body: {} });
check('내 설정: 연결 끊기 → 세대 번호가 오르고 창고 쓰기는 한 번', r.status === 200 && kv.get('mcp_gen:p1') === '1' && kvWrites === kvW1 + 1);
check('끊은 뒤 그 전 출입증은 401', (await rpcCall(AT, 'ping')).status === 401 && (await rpcCall(AT2, 'ping')).status === 401);
check('끊은 뒤 그 전 갱신증은 invalid_grant', (await req('/oauth/token', { method: 'POST', form: { grant_type: 'refresh_token', refresh_token: RT2, client_id: CID } })).data.error === 'invalid_grant');
check('끊어도 다른 계좌(주인)의 연결은 그대로', (await rpcCall(bossAT, 'ping')).status === 200);
const P3 = await pkce();
r = await req('/oauth/authorize', { method: 'POST', headers: { Origin: site }, form: formOf({ code_challenge: P3.c }) });
const AT3 = (await req('/oauth/token', { method: 'POST', form: { grant_type: 'authorization_code', code: new URL(r.headers.get('location')).searchParams.get('code'),
  redirect_uri: CB, client_id: CID, code_verifier: P3.v } })).data.access_token;
check('끊은 뒤 다시 로그인하면 새 출입증이 된다', (await rpcCall(AT3, 'ping')).status === 200);
r = await req('/api/password', { method: 'POST', headers: { Cookie: sessP1, Origin: site }, body: { current: PW.p1, password: 'new-pass-22' } });
check('비밀번호를 바꾸면 출입증이 끊긴다', r.status === 200 && (await rpcCall(AT3, 'ping')).status === 401);

console.log('요청 횟수 막이');
let last;
for (let i = 0; i < 61; i++) last = await rpcCall(bossAT, 'ping');
check('1분에 60번을 넘으면 429', last.status === 429);

console.log(`\n${fails.length ? '실패 ' + fails.length + '건' : '전부 통과'}`);
process.exit(fails.length ? 1 : 0);

// 시험에서 _seal 에 넘길 최소한의 도구
function deps() {
  return { te: new TextEncoder(), b64u: (bytes) => Buffer.from(bytes).toString('base64url'), b64uToBytes: (s) => new Uint8Array(Buffer.from(s, 'base64url')) };
}
async function sha(s) { return Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))).toString('hex'); }
