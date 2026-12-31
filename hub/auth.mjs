// OAuth provider for the official MCP SDK router. The SDK checks PKCE, client
// ids and exact redirect addresses. A person must type a code shown only on
// this computer before any client gets a token. Tokens are stored as hashes.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { InvalidGrantError, InvalidTokenError, InvalidClientMetadataError, InvalidTargetError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { SERVER, FORWARD_PORT, DATA, GROUPS, MODES, UserError, config, sha, writeAtomic } from './config.mjs';
import { checkRoot, within } from './paths.mjs';

const FILE = path.join(DATA, 'auth.json');
const ACCESS = 3600, REFRESH = 30 * 86400, GRACE = 300, PENDING_MS = 10 * 60_000;
const now = () => Math.floor(Date.now() / 1000);
const token = () => crypto.randomBytes(32).toString('base64url');
const HOSTS = { 'claude.ai': 'Claude', 'claude.com': 'Claude', 'chatgpt.com': 'ChatGPT' };

const GOOGLE_CALLBACKS = new Set(['oauth-redirect', 'oauth-redirect-sandbox', 'oauth-redirect-test'].map(n => n + '.googleusercontent.com'));

/** Name of the service a login would be returned to, or '' when not accepted. */
export function service(uri) {
  let u;
  try { u = new URL(uri); } catch { return ''; }
  if (typeof uri !== 'string' || uri.length > 2048 || /[\s\\#]/.test(uri) || u.username || u.password || u.hash) return '';
  if (GOOGLE_CALLBACKS.has(u.hostname)) {
    return u.protocol === 'https:' && !u.port && /^\/(?:r|a)\/[\w.-]+$/.test(u.pathname) && !u.search && u.href === uri ? 'Gemini' : '';
  }
  if (u.protocol === 'https:' && !u.port && Object.hasOwn(HOSTS, u.hostname)) return HOSTS[u.hostname];
  return u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) ? '本机程序' : '';
}

let store = { clients: {}, grants: {} };
try { store = { ...store, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; } catch (e) { if (e.code !== 'ENOENT') console.error('[toolone] 授权记录无法读取，需要重新连接。'); }
let dirty = false;
function save() {
  dirty = false;
  for (const [id, g] of Object.entries(store.grants)) if (g.refreshUntil < now()) delete store.grants[id];
  // Registrations are open to the internet. Drop the ones nobody approved.
  const used = new Set(Object.values(store.grants).map(g => g.client));
  const idle = Object.values(store.clients).filter(c => !c.manual && !used.has(c.client_id)).sort((a, b) => b.client_id_issued_at - a.client_id_issued_at);
  for (const c of idle.filter((c, i) => i >= 50 || c.client_id_issued_at < now() - 7 * 86400)) delete store.clients[c.client_id];
  writeAtomic(FILE, JSON.stringify(store, null, 1));
}

/** Write use counters that changed since the last save. */
export const flush = () => { if (dirty) save(); };
setInterval(flush, 30_000).unref();

export const pending = new Map(); // id -> login waiting for its code
/** Recent login attempts, so the user can spot ones that were not theirs. */
export const attempts = [];
const note = (p, result) => {
  if (!p.entry) { p.entry = { at: Date.now(), service: p.service, host: p.host, ip: p.ip }; attempts.unshift(p.entry); attempts.length = Math.min(attempts.length, 30); }
  p.entry.result = result;
};
let onPair = () => {}, onRevoke = () => {};
export const hooks = h => { onPair = h.pair ?? onPair; onRevoke = h.revoke ?? onRevoke; };
const codes = new Map();          // hash -> one-time authorization code
const html = s => String(s).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
function page(res, status, title, body) {
  res.status(status).set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" })
    .send('<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>' + title + '</title>' +
      '<style>body{font:16px/1.7 system-ui,"Microsoft YaHei",sans-serif;max-width:420px;margin:12vh auto;padding:0 20px;color:#1d2521;background:#f5f7f5}h1{font-size:22px}input{font:26px/1.4 Consolas,monospace;letter-spacing:.2em;width:100%;box-sizing:border-box;padding:8px 12px;border:1px solid #9aa69f;border-radius:8px}button,a.go{display:inline-block;margin-top:14px;padding:10px 22px;border:0;border-radius:8px;background:#14684a;color:#fff;font:inherit;text-decoration:none;cursor:pointer}.bad{color:#a8321f}</style>' + body);
}
const form = (id, p, bad = '') => '<h1>连接到这台电脑</h1><p><b>' + html(p.service) + '</b> 请求使用 ToolOne 读写你共享的文件夹并运行命令。登录后会返回 <b>' + html(p.host) + '</b>。</p>' +
  '<p>在电脑上打开 ToolOne 控制面板（http://127.0.0.1:' + p.panel + '），在面板顶部找到“8 位配对码”，核对服务后回到此页输入。</p>' + (bad && '<p class="bad">' + bad + '</p>') +
  '<form method="post" action="/pair"><input type="hidden" name="id" value="' + id + '"><input name="code" inputmode="numeric" autocomplete="off" maxlength="9" autofocus required aria-label="配对码"><button>连接</button></form>' +
  '<p>如果不是你自己发起的，直接关闭这个页面。</p>';

// The loopback panel alone can pre-register an exact Gemini callback.
// Registering a client does not grant access. PKCE and local pairing still apply.
export function manualClients() {
  return Object.values(store.clients).filter(c => c.manual).map(c => ({
    id: c.client_id, redirectUri: c.redirect_uris[0], created: c.client_id_issued_at
  })).sort((a, b) => b.created - a.created);
}
export function createOAuth(value) {
  const uri = typeof value === 'string' ? value.trim() : '';
  if (service(uri) !== 'Gemini') throw new UserError('请粘贴 Gemini「复制重定向 URI」得到的完整 Google 回调地址，不能填 MCP 服务器网址。');
  const clients = manualClients();
  if (clients.length >= 20) throw new UserError('已有 20 个手动客户端，请先删除不用的客户端。');
  const id = 'toolone_' + crypto.randomUUID(), secret = 'tos1_' + token();
  store.clients[id] = {
    client_id: id, client_id_issued_at: now(), client_name: 'Gemini', manual: true,
    redirect_uris: [uri], token_endpoint_auth_method: 'client_secret_post',
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
    secretHash: sha(secret), client_secret_expires_at: 0
  };
  try { save(); } catch (e) { delete store.clients[id]; throw e; }
  return { id, secret };
}

export function deleteOAuth(id) {
  if (typeof id !== 'string' || !Object.hasOwn(store.clients, id) || !store.clients[id].manual)
    throw new UserError('找不到这个手动客户端。');
  delete store.clients[id];
  for (const [key, p] of pending) if (p.client === id) { note(p, '客户端已删除'); pending.delete(key); }
  for (const [key, c] of codes) if (c.client === id) codes.delete(key);
  const affected = Object.keys(store.grants).filter(k => store.grants[k].client === id);
  for (const grant of affected) delete store.grants[grant];
  save();
  for (const grant of affected) onRevoke(grant);
}

// Adapt Basic authentication to the SDK's form interface. The SDK still
// requires a matching secret and verifies PKCE, redirect URI and token type.
export function normalizeCredentials(req, res, next) {
  if (req.method !== 'POST' || !req.body) return next();
  const header = req.headers.authorization, body = req.body;
  const invalid = () => res.status(400).set('Cache-Control', 'no-store').json({ error: 'invalid_client' });
  if (header) {
    const match = /^Basic ([a-z0-9+/]+=*)$/i.exec(header);
    if (!match || body.client_secret !== undefined) return invalid();
    const pair = Buffer.from(match[1], 'base64').toString('utf8'), pos = pair.indexOf(':');
    if (pos < 1) return invalid();
    try {
      const id = decodeURIComponent(pair.slice(0, pos));
      if (body.client_id !== undefined && body.client_id !== id) return invalid();
      body.client_id = id;
      body.client_secret = decodeURIComponent(pair.slice(pos + 1));
    } catch { return invalid(); }
  }
  const c = typeof body.client_id === 'string' && Object.hasOwn(store.clients, body.client_id) && store.clients[body.client_id];
  // Legacy clients may still hold an SDK-issued plaintext secret.
  if (c?.secretHash && typeof body.client_secret === 'string') body.client_secret = sha(body.client_secret);
  next();
}

// Keep only status and time in memory. Never log client metadata or secrets.
let registration = null;
export const registrationStatus = () => registration;
export function trackRegistration(_req, res, next) {
  res.once('finish', () => { registration = { at: Date.now(), status: res.statusCode }; });
  next();
}


export function provider(resource, panelPort) {
  const same = r => !r || String(r).replace(/\/$/, '') === resource.replace(/\/$/, '');
  const grantFor = (kind, value) => Object.entries(store.grants).find(([, g]) => g[kind] === value);
  function issue(id, g) {
    const access = token(), refresh = token();
    if (g.refresh) { g.oldRefresh = g.refresh; g.oldUntil = now() + GRACE; g.oldAccess = g.access; g.oldAccessUntil = Math.min(g.accessUntil, now() + GRACE); }
    Object.assign(g, { access: sha(access), accessUntil: now() + ACCESS, refresh: sha(refresh), refreshUntil: now() + REFRESH });
    store.grants[id] = g;
    save();
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS, refresh_token: refresh, scope: 'tools' };
  }
  return {
    clientsStore: {
      getClient(id) {
        const c = Object.hasOwn(store.clients, id) && store.clients[id];
        if (!c) return undefined;
        // The SDK compares client_secret on token and revocation requests.
        return c.secretHash ? { ...c, client_secret: c.secretHash } : c;
      },
      registerClient(c) {
        if (!c.redirect_uris.length || c.redirect_uris.length > 10 || !c.redirect_uris.every(service))
          throw new InvalidClientMetadataError('This server only accepts Claude, Gemini, ChatGPT or loopback redirect addresses.');
        const kept = { client_id: c.client_id, client_id_issued_at: c.client_id_issued_at, redirect_uris: c.redirect_uris, client_name: String(c.client_name || '').slice(0, 80),
          token_endpoint_auth_method: c.token_endpoint_auth_method, grant_types: c.grant_types, response_types: c.response_types,
          ...(c.client_secret && { client_secret: c.client_secret, client_secret_expires_at: 0 }) };
        const { client_secret, ...info } = kept;
        store.clients[c.client_id] = client_secret ? { ...info, secretHash: sha(client_secret) } : info;
        save();
        return kept;
      }
    },
    async authorize(client, params, res) {
      if (!Object.hasOwn(store.clients, client.client_id)) throw new InvalidGrantError('Client was removed');
      if (!same(params.resource)) throw new InvalidTargetError('Unknown resource');
      for (const [id, p] of pending) if (p.until < Date.now()) { note(p, '超时，没有输入配对码'); pending.delete(id); }
      while (pending.size >= 10) pending.delete(pending.keys().next().value);
      const id = token();
      const p = { client: client.client_id, ...params, issuerResource: resource, service: service(params.redirectUri), host: new URL(params.redirectUri).host, panel: SERVER ? FORWARD_PORT : panelPort,
        code: String(crypto.randomInt(1e8)).padStart(8, '0'), tries: 0, until: Date.now() + PENDING_MS, ip: res.req?.ip || '' };
      pending.set(id, p);
      note(p, '等待输入配对码');
      onPair();
      page(res, 200, '连接 ToolOne', form(id, p));
    },
    /** Handles the pairing form. */
    pair(req, res) {
      const id = String(req.body?.id || ''), typed = String(req.body?.code || '').replace(/\D/g, ''), p = pending.get(id);
      if (!p || p.issuerResource !== resource || p.until < Date.now()) return page(res, 400, '已过期', '<h1>这次连接已过期</h1><p>请回到聊天网站重新点连接。</p>');
      const ok = typed.length === 8 && crypto.timingSafeEqual(Buffer.from(typed), Buffer.from(p.code));
      if (!ok) {
        note(p, '配对码输错 ' + (p.tries + 1) + ' 次');
        if (++p.tries >= 5) { pending.delete(id); return page(res, 403, '已取消', '<h1>输错次数太多</h1><p>请回到聊天网站重新点连接。</p>'); }
        return page(res, 403, '连接 ToolOne', form(id, p, '配对码不对，还可以试 ' + (5 - p.tries) + ' 次。'));
      }
      pending.delete(id);
      note(p, '已连接');
      const code = token(), to = new URL(p.redirectUri);
      codes.set(sha(code), { ...p, until: Date.now() + 60_000 });
      to.searchParams.set('code', code);
      if (p.state !== undefined) to.searchParams.set('state', p.state);
      // A page instead of a 302: browsers apply form-action to the whole
      // redirect chain, which breaks sign-ins that hop between Google hosts.
      res.set('Refresh', '0; url=' + to.href);
      page(res, 200, '已连接', '<h1>配对成功</h1><p>正在返回 ' + html(p.service) + '…</p><a class="go" href="' + html(to.href) + '">没有自动跳转就点这里</a>');
    },
    async challengeForAuthorizationCode(client, code) {
      const c = codes.get(sha(code));
      if (!c || c.issuerResource !== resource || c.client !== client.client_id || c.until < Date.now()) throw new InvalidGrantError('Invalid or expired code');
      return c.codeChallenge;
    },
    async exchangeAuthorizationCode(client, code, _verifier, redirectUri, target) {
      const c = codes.get(sha(code));
      codes.delete(sha(code));
      if (!c || c.issuerResource !== resource || c.client !== client.client_id || c.until < Date.now()) throw new InvalidGrantError('Invalid or expired code');
      if (redirectUri !== undefined && redirectUri !== c.redirectUri) throw new InvalidGrantError('redirect_uri mismatch');
      if (!Object.hasOwn(store.clients, client.client_id)) throw new InvalidGrantError('Client was removed');
      if (!same(target)) throw new InvalidTargetError('Unknown resource');
      return issue(crypto.randomUUID(), { client: client.client_id, name: c.service, label: unused(c.service), created: now(), resource, perm: { mode: config().newMode } });
    },
    async exchangeRefreshToken(client, value, _scopes, target) {
      const h = sha(value);
      let hit = grantFor('refresh', h);
      if (!hit) { hit = grantFor('oldRefresh', h); if (hit && hit[1].oldUntil < now()) hit = null; }
      if (!hit || hit[1].client !== client.client_id || hit[1].refreshUntil < now() || hit[1].resource !== resource) throw new InvalidGrantError('Invalid refresh token');
      if (!same(target)) throw new InvalidTargetError('Unknown resource');
      return issue(...hit);
    },
    async verifyAccessToken(value) {
      const h = sha(value);
      const hit = grantFor('access', h) || grantFor('oldAccess', h);
      if (!hit) throw new InvalidTokenError('Unknown token');
      // Keys made in the panel work at any of this computer's addresses.
      const [id, g] = hit, until = g.kind === 'key' || g.kind === 'direct' ? g.refreshUntil : g.access === h ? g.accessUntil : g.oldAccessUntil;
      if (g.kind !== 'key' && g.resource !== resource || until <= now()) throw new InvalidTokenError('Expired token');
      return { token: value, clientId: g.client, scopes: ['tools'], expiresAt: until, extra: { name: g.label || g.name, grant: id, direct: g.kind === 'direct' } };
    },
    async revokeToken(client, { token: value }) {
      const h = sha(value), hit = grantFor('refresh', h) || grantFor('access', h);
      if (hit && hit[1].client === client.client_id) revoke(hit[0]);
    }
  };
}

// ---------- connected assistants ----------
const unused = name => {
  const taken = new Set(Object.values(store.grants).map(g => g.label));
  for (let i = 1; ; i++) { const l = i > 1 ? name + ' ' + i : name; if (!taken.has(l)) return l; }
};
const find = id => {
  if (!Object.hasOwn(store.grants, id)) throw new UserError('这个连接已经不存在。');
  return store.grants[id];
};
/** Current limits of one assistant, or null once it has been revoked. */
export const permOf = id => Object.hasOwn(store.grants, id) ? store.grants[id].perm || {} : null;
/** Count a request from a connected assistant. */
export function touch(id, { ip, agent } = {}) {
  const g = store.grants[id];
  if (!g) return;
  Object.assign(g, { seen: now(), ip: String(ip || '').slice(0, 60), agent: String(agent || '').slice(0, 120) });
  dirty = true;
}
export function count(id, tool, failed) {
  const g = store.grants[id];
  if (!g) return;
  g.calls = (g.calls || 0) + 1;
  if (failed) g.errors = (g.errors || 0) + 1;
  g.last = tool;
  dirty = true;
}
export function connections(origins = []) {
  return Object.entries(store.grants).filter(([, g]) => g.refreshUntil > now()).map(([id, g]) => ({
    id, name: g.label || g.name, service: g.name, kind: g.kind || 'oauth', created: g.created, seen: g.seen || 0, until: g.refreshUntil, ip: g.ip || '', agent: g.agent || '',
    calls: g.calls || 0, errors: g.errors || 0, last: g.last || '', host: g.resource ? new URL(g.resource).host : '',
    stale: g.kind !== 'key' && !!origins.length && !origins.includes(new URL(g.resource).origin),
    perm: { mode: g.perm?.mode || 'inherit', groups: g.perm?.groups || {}, roots: g.perm?.roots || null, paused: !!g.perm?.paused } })).sort((a, b) => (b.seen || b.created) - (a.seen || a.created));
}
/** Rename an assistant or change what it may do. */
export function setClient(id, { name, mode, groups, roots, paused }) {
  const g = find(id), perm = { ...g.perm };
  if (name !== undefined) {
    const label = String(name).replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 40);
    if (!label) throw new UserError('名称不能为空。');
    g.label = label;
  }
  if (mode !== undefined) {
    if (mode !== 'inherit' && !Object.hasOwn(MODES, mode)) throw new UserError('未知模式。');
    perm.mode = mode;
  }
  if (groups !== undefined) perm.groups = Object.fromEntries(Object.keys(GROUPS).filter(k => groups?.[k] === false).map(k => [k, false]));
  // An empty list means "no folder at all", which is different from no limit.
  if (roots !== undefined) perm.roots = roots === null ? undefined : [...new Set([].concat(roots).map(r => checkRoot(String(r))))];
  if (roots !== undefined && perm.roots && !config().allFiles && perm.roots.some(r => !config().roots.some(parent => within(r, parent))))
    throw new UserError('请先在权限页共享该文件夹，然后再限制助手的范围。');
  if (paused !== undefined) perm.paused = paused === true;
  g.perm = perm;
  save();
  if (perm.paused || roots !== undefined || groups !== undefined || mode === 'readonly') onRevoke(id);
}
/** Password-bearing MCP URL, bound to the exact origin chosen on the local panel. */
export function createDirect({ name, days, root, resource }) {
  if (![1, 7, 30].includes(days)) throw new UserError('请选择 1、7 或 30 天。');
  if (!config().roots.includes(root)) throw new UserError('请从已共享的文件夹中选择一个。');
  const folder = checkRoot(root);
  if (!config().roots.includes(folder)) throw new UserError('文件夹位置已改变，请重新选择。');
  const label = String(name || '').trim().slice(0, 40) || '快速直连';
  const value = 'tok1_' + token(), id = crypto.randomUUID(), created = now();
  store.grants[id] = { kind: 'direct', client: 'direct', resource, name: '快速直连',
    label: unused(label), created, access: sha(value), refreshUntil: created + days * 86400,
    perm: { mode: 'readonly', roots: [folder] } };
  try { save(); } catch (e) { delete store.grants[id]; throw e; }
  return { id, url: new URL(resource).origin + '/k/' + value + '/mcp' };
}

/** A fixed key for services without a sign-in page. Returned once, stored as a hash. */
export function createKey({ name, days }) {
  const life = [7, 30, 90, 365].includes(days) ? days : 90, value = 'tok1_' + token(), id = crypto.randomUUID();
  const label = String(name || '').trim().slice(0, 40) || '专属密钥';
  store.grants[id] = { kind: 'key', client: 'key', name: '专属密钥', label: unused(label), created: now(), access: sha(value), refreshUntil: now() + life * 86400, perm: { mode: config().newMode } };
  save();
  return { id, key: value };
}
export function revoke(id) {
  const gone = id === 'all' ? Object.keys(store.grants) : [id];
  if (id === 'all') { store.grants = {}; codes.clear(); pending.clear(); }
  else delete store.grants[id];
  save();
  for (const g of gone) onRevoke(g);
}
/** Refuse a login that is still waiting for its code. */
export function refuse(id) {
  for (const [k, p] of pending) if (sha(k) === id) { note(p, '你已拒绝'); pending.delete(k); }
}
export const waiting = () => [...pending].filter(([, p]) => p.until > Date.now()).map(([k, p]) => ({ id: sha(k), service: p.service, host: p.host, ip: p.ip, code: p.code, until: p.until }));
