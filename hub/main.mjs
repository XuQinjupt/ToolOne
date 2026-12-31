import { ai, withLanguage } from './ai-language.mjs';
// Entry point.
//   node main.mjs [--open]   web assistants through OAuth + optional tunnel
//   node main.mjs --stdio    Claude Desktop, Claude Code, Cursor (browser approval on loopback)
//   node main.mjs --doctor   print a self check
import fs from 'node:fs';
import crypto from 'node:crypto';
import * as z from 'zod/v4';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { mcpAuthRouter, createOAuthMetadata } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { config, saveConfig, scope, DATA, SAMPLE, VERSION, SERVER, FORWARD_PORT } from './config.mjs';
import { available, call, mcpServer, schema } from './tools.mjs';
import { normalizeCredentials, trackRegistration, flush, hooks, permOf, provider, touch } from './auth.mjs';
import { onAttention, stopAll, stopOwner } from './jobs.mjs';
import { closeAll } from './terminal.mjs';
import { closeDesktop } from './desktop.mjs';
import { closeTabs, quitBrowser } from './browser.mjs';
import { closePlugins } from './plugins.mjs';
import {startStorage} from './storage.mjs';
import {migrateCredentials} from './config.mjs';
import { doctor, keepAwake } from './health.mjs';
import * as net from './tunnel.mjs';
import { openPanelInBrowser, panel, watching, publishPanelSession } from './panel.mjs';

/** The app served at one origin. Rebuilt whenever the public address changes. */
export function publicApp(origin, panelPort) {
  const app = express(), resource = origin + '/mcp', auth = provider(resource, panelPort);
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
    if (req.headers.host !== new URL(origin).host) return res.status(421).json({ error: 'wrong_host' });
    // Websites the user listed may call this from their own pages.
    const from = req.headers.origin;
    if (from && /^\/(?:k\/[^/]+\/)?(?:mcp|rest\/[^/]+|openapi\.json)\/?(?:\?|$)/i.test(req.url) && from !== origin && !config().origins.includes(from)) return res.status(403).json({ error: 'invalid_origin' });
    if (from && config().origins.includes(from)) {
      res.set({ 'Access-Control-Allow-Origin': from, Vary: 'Origin', 'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate' });
      if (req.method === 'OPTIONS') return res.set({ 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id, Accept', 'Access-Control-Max-Age': '600' }).status(204).end();
    }
    // Services that accept nothing but an address carry their key in it.
    const m = /^\/k\/(tok1_[\w-]{40,60})(\/(?:mcp|openapi\.json|rest\/\w+))$/.exec(req.url);
    if (m) { res.set('Cache-Control', 'no-store'); req.headers.authorization = 'Bearer ' + m[1]; req.url = m[2]; req.keyed = '/k/' + m[1]; }
    next();
  });
  const options = { provider: auth, issuerUrl: new URL(origin), resourceServerUrl: new URL(resource), scopesSupported: ['tools'], resourceName: 'ToolOne', tokenOptions: { rateLimit: { max: 300 } } };
  // Support discovery at the issuer root as well as the path-specific MCP URL.
  const metadata = createOAuthMetadata(options);
  metadata.token_endpoint_auth_methods_supported.push('client_secret_basic');
  metadata.revocation_endpoint_auth_methods_supported.push('client_secret_basic');
  app.get(['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration',
    '/mcp/.well-known/oauth-authorization-server', '/mcp/.well-known/openid-configuration'], (_req, res) => res.set('Access-Control-Allow-Origin', '*').json(metadata));
  app.get('/.well-known/oauth-protected-resource', (_req, res) => res.set('Access-Control-Allow-Origin', '*').json({
    resource, authorization_servers: [metadata.issuer], bearer_methods_supported: ['header'], scopes_supported: options.scopesSupported, resource_name: 'ToolOne'
  }));
  app.post('/register', trackRegistration);
  app.use(['/token', '/revoke'], express.urlencoded({ extended: false, inflate: false }), normalizeCredentials);
  app.use(mcpAuthRouter(options));
  app.post('/pair', rateLimit({ windowMs: 15 * 60_000, max: 40, standardHeaders: true, legacyHeaders: false }), express.urlencoded({ extended: false, limit: '4kb' }), (req, res) => auth.pair(req, res));
  const guard = requireBearerAuth({ verifier: auth, requiredScopes: ['tools'], resourceMetadataUrl: origin + '/.well-known/oauth-protected-resource/mcp' });
  // Who is calling, with limits read fresh each time so changes apply at once.
  const caller = (req, res, next) => {
    const { name, grant, direct } = req.auth.extra;
    if (direct && (!req.keyed || req.path !== '/mcp')) return res.status(403).json({ error: 'mcp_link_only' });
    req.caller = { name, grant, perm: () => permOf(grant) };
    touch(grant, { ip: req.ip, agent: req.headers['user-agent'] });
    next();
  };
  app.post('/mcp', guard, caller, express.json({ limit: '4mb' }), async (req, res) => {
    // Stream this POST only when the caller requested progress.
    const token = req.body?.params?._meta?.progressToken;
    const stream = req.body?.method === 'tools/call' && ['batch', 'run_command', 'process'].includes(req.body.params?.name)
      && (typeof token === 'string' || typeof token === 'number');
    const server = mcpServer(req.caller), transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: !stream });
    res.on('close', () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  // The same tools as a plain web API, for services without MCP (Custom GPT, Open WebUI, Dify).
  const inSession = (req, fn) => scope.run(req.caller, () => withLanguage(config().aiLanguage, fn));
  app.get('/openapi.json', guard, caller, (req, res) => inSession(req, () => res.json({
    openapi: '3.1.0', info: { title: 'ToolOne', version: VERSION, description: ai('读写这台电脑上的文件并运行命令。', 'Read and write files and run commands on this computer.') }, servers: [{ url: origin + (req.keyed || '') }],
    components: { securitySchemes: { key: { type: 'http', scheme: 'bearer' } } }, security: [{ key: [] }],
    paths: Object.fromEntries(available().slice(0, 30).map(t => ['/rest/' + t.name, { post: { operationId: t.name, summary: t.title, description: t.about.length <= 300 ? t.about : t.about.slice(0, 297).replace(/\s+\S*$/, '') + '…', 'x-openai-isConsequential': t.hint?.readOnlyHint !== true,
      requestBody: { required: true, content: { 'application/json': { schema: schema(t) } } }, responses: { 200: { description: ai('结果', 'Result'), content: { 'application/json': { schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' }, ...(t.output && { structuredContent: z.toJSONSchema(t.output) }) } } } } } } } }]))
  })));
  app.post('/rest/:tool', guard, caller, express.json({ limit: '4mb' }), async (req, res) => {
    const r = await inSession(req, () => available().some(t => t.name === req.params.tool) ? call(req.params.tool, req.body, req.caller.name) : { isError: true, content: [{ type: 'text', text: ai('没有这个工具。', 'Unknown tool.') }] });
    const images = r.content.filter(c => c.type === 'image').map(c => 'data:' + c.mimeType + ';base64,' + c.data);
    res.json({ ok: !r.isError, ...(r.structuredContent && { structuredContent: r.structuredContent }), text: r.content.filter(c => c.type === 'text').map(c => c.text).join('\n'), ...(images.length && { images }) });
  });
  app.all('/mcp', guard, caller, (_req, res) => res.set('Allow', 'POST').status(405).json({ error: 'method_not_allowed' }));
  app.use((_req, res) => res.status(404).json({ error: 'not_found' }));
  app.use((err, _req, res, _next) => {
    if (!err.status || err.status >= 500) console.error('[toolone]', err);
    if (!res.headersSent) res.status(err.status || 500).json({ error: err.status === 413 ? 'too_large' : 'request_failed' });
  });
  return app;
}

const listen = (server, port) => new Promise((ok, fail) => server.once('error', fail).listen(port, '127.0.0.1', ok));
async function web() {
  const c = config();
  if (![c.port, c.panelPort].every(p => Number.isInteger(p) && p > 0 && p <= 65535) || c.port === c.panelPort) throw new Error('port 和 panelPort 必须是不同的有效端口号。');
  const local = 'http://127.0.0.1:' + c.port;
  const apps = new Map([[new URL(local).host, publicApp(local, c.panelPort)]]);
  const server = http.createServer((req, res) => {
    const app = apps.get(String(req.headers.host).toLowerCase());
    if (app) return app(req, res);
    res.writeHead(421, { 'Content-Type': 'text/plain' }).end('Unknown host');
  });
  net.onTunnel(t => {
    for (const host of apps.keys()) if (host !== new URL(local).host) apps.delete(host);
    if (t.url) apps.set(new URL(t.url).host, publicApp(t.url, c.panelPort));
    keepAwake(!!t.url && config().awake);
    if (t.status !== 'starting') console.log('[toolone] 公网连接：' + (t.url ? t.url + '/mcp' : t.note || '已关闭'));
  });
  let shown = 0;
  const attention = () => {
    if (config().popup && !watching() && Date.now() - shown > 10_000) {
      shown = Date.now();
      openPanelInBrowser(c.panelPort).catch(() => {});
    }
  };
  onAttention(attention);
  hooks({
    pair: attention,
    revoke: id => { closePlugins(id); stopOwner(id); closeAll(id); closeTabs(id).catch(() => {}); }
  });
  const ui = panel(c.panelPort, c.port, quit);
  try {
    await listen(ui, c.panelPort);
    await listen(server, c.port);
  } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
    const ours = !ui.listening && await fetch('http://127.0.0.1:' + c.panelPort + '/ping', { signal: AbortSignal.timeout(2000) }).then(r => r.text()).catch(() => '');
    if (ours !== 'toolone') { console.error('端口 ' + c.panelPort + ' 或 ' + c.port + ' 被其他程序占用。可以在 ' + path.join(DATA, 'config.json') + ' 里修改。'); process.exit(1); }
    console.log(SERVER?'ToolOne 已经在运行。请通过 SSH 转发打开面板。':'ToolOne 已经在运行，正在打开控制面板。');
    await openPanelInBrowser(c.panelPort);
    setTimeout(() => process.exit(0), 800);
    return;
  }
  try{migrateCredentials()}catch{console.error('[toolone] 旧插件凭据未完成迁移，请检查凭据中心。')}
  publishPanelSession(c.panelPort);
  startStorage();
  if(process.connected && process.env.TOOLONE_LOOP)process.send({port:c.panelPort},()=>process.disconnect());
  if(SERVER) console.log('ToolOne 已启动。\n  SSH 转发参数  -L 127.0.0.1:'+FORWARD_PORT+':127.0.0.1:'+c.panelPort+'\n  本机浏览器  http://127.0.0.1:'+FORWARD_PORT+'/\n  另开 SSH 终端，在安装目录运行 bash start.sh code 获取管理码。');
  else console.log('ToolOne 已启动。\n  控制面板  http://127.0.0.1:' + c.panelPort + '\n  本机地址  ' + local + '/mcp\n请在面板右上角点击“退出 ToolOne”停止服务。关闭最后一个面板标签页后的行为可在面板顶部设置。');
  if (c.tunnel.auto && c.tunnel.kind !== 'none') try { net.start(c.tunnel.kind, c.port, c.tunnel.customUrl, c.tunnel.name); } catch (e) { console.error('[toolone]', e.message); }
  if (process.argv.includes('--open')) openPanelInBrowser(c.panelPort);
}

async function stdio() {
  console.log = console.error; // stdout carries protocol messages only.
  // stdio runs in a separate process and cannot answer via another process's job table.
  // Only expose its own pending answers, never the general configuration or MCP transport.
  if (!SERVER) {
    let ready, shown = 0;
    const token=crypto.randomBytes(24).toString('base64url');
    onAttention(() => {
      if (watching() || Date.now()-shown < 8000) return;
      shown = Date.now();
      if (!ready) {
        const inbox = panel(0, null, undefined, token);
        ready = listen(inbox, 0).then(() => inbox.address().port);
      }
      ready.then(port=>openPanelInBrowser(port,token)).catch(()=>{ready=undefined;console.error('浏览器审批页启动失败。')});
    });
  }
  const server = mcpServer(() => server.getClientVersion()?.name || '本机程序');
  await server.connect(new StdioServerTransport());
  process.stdin.on('close', () => quit());
}

let quitting=false;
async function quit(code = 0) {
  if(quitting)return;
  quitting=true;
  net.stop(); keepAwake(false); stopAll(); closeAll(); closeDesktop();
  await Promise.race([Promise.allSettled([closePlugins(),SERVER && quitBrowser()]),new Promise(resolve=>setTimeout(resolve,5000).unref())]);
  try { flush(); } catch {}
  process.exit(code);
}
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(s, () => quit());
process.on('unhandledRejection', e => console.error('[toolone]', e));

if (process.env.TOOLONE_PLUGIN_CHILD) { console.error('不能将 ToolOne 自身作为插件启动。'); process.exit(1); }
fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
fs.mkdirSync(SAMPLE, { recursive: true, mode: 0o700 });
if (!fs.existsSync(path.join(DATA, 'config.json'))) {
  saveConfig({});
}
if (process.argv.includes('--stdio')) await stdio();
else if (process.argv.includes('--doctor')) {
  const checks = await doctor();
  for (const r of checks) console.log((r.ok ? '✓ ' : r.ok === false ? '✗ ' : '- ') + r.name + '：' + r.note);
  process.exit(checks.some(r => r.ok === false) ? 1 : 0);
}
else await web();
