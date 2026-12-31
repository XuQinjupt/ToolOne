// Control panel on its own loopback port. The tunnel never points here.
import os from 'node:os';
import { isIP } from 'node:net';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { which } from './jobs.mjs';
import { config, saveConfig, GROUPS, HUB, HOME, DATA, WIN, MAC, MODES, VERSION, UserError, SERVER, FORWARD_PORT } from './config.mjs';
import { blocked, checkRoot, within, mappingRoots, mappingStatus, validateMappings, testMapping } from './paths.mjs';
import { changes, undo } from './files.mjs';
import { jobs, approvals, questions, answer, reply, stop, stopAll, resetApprovals, find, state, SYS } from './jobs.mjs';
import { closeAll } from './terminal.mjs';
import { activity } from './tools.mjs';
import { createOAuth, deleteOAuth, manualClients, registrationStatus, attempts, connections, createDirect, createKey, refuse, revoke, setClient, waiting } from './auth.mjs';
import { AGENTS, installed } from './agents.mjs';
import { addPlugins, addRemote, remotePlugins, pluginState, PRESETS, setPlugin, importDiscovered, probePlugin, configurePlugin, closePlugins, stopPlugin } from './plugins.mjs';
import { runInventory, scanFolders } from './plugin-inventory.mjs';
import { pluginLogin, endLogin, finishLogin } from './plugins.mjs';
import { CALLBACK } from './plugin-oauth.mjs';
import {storageAction,storageNotice} from './storage.mjs';
import {vaultSummary} from './config.mjs';
import {manageVault,manageCredential} from './plugins.mjs';
import { release, turn } from './desktop.mjs';
import { autostart, doctor, keepAwake, logs, metrics, setAutostart } from './health.mjs';
import * as net from './tunnel.mjs';

const KEY = crypto.randomBytes(24).toString('base64url');
const INSTANCE = crypto.randomUUID();
const sessionFile = path.join(DATA,'panel-session.json');

// Trust only exact node addresses from the local daemon, not routed subnets
// or the entire CGNAT range. A shared peer can belong to a different tailnet.
const runFile=promisify(execFile);
async function readTailnet(){
  const cli=which('tailscale');
  if(!cli)throw new Error('Tailscale unavailable');
  const {stdout}=await runFile(cli,['status','--json'],{timeout:3500,maxBuffer:8*1024*1024,windowsHide:true});
  return JSON.parse(stdout);
}
export function tailnetAccess(hostname,read=readTailnet,now=Date.now){
  let addresses=new Set(),expires=0,pending;
  async function refresh(){
    const next=new Set();
    try{
      const status=await read();
      const dns=s=>typeof s==='string'?s.toLowerCase().replace(/\.$/,''):'';
      const suffix=dns(status.CurrentTailnet?.MagicDNSSuffix);
      if(status.BackendState==='Running' && dns(status.Self?.DNSName)===hostname &&
          suffix===hostname.slice(hostname.indexOf('.')+1)){
        for(const peer of Object.values(status.Peer||{})){
          const name=dns(peer?.DNSName);
          if(!peer?.InNetworkMap || peer.Expired || peer.ShareeNode ||
             !/^[a-z0-9-]+$/.test(name.split('.')[0]) || !name.endsWith('.'+suffix) ||
             name.slice(name.indexOf('.')+1)!==suffix || !Array.isArray(peer.TailscaleIPs))continue;
          for(const ip of peer.TailscaleIPs)if(typeof ip==='string' && isIP(ip))next.add(ip);
        }
      }
    }catch{next.clear()} // A failed refresh must never reuse a former member list.
    addresses=next;
    expires=now()+(next.size?10000:2000);
  }
  return async ip=>{
    if(typeof ip!=='string'||!isIP(ip))return false;
    if(now()>=expires)await (pending??=refresh().finally(()=>{pending=undefined}));
    return addresses.has(ip);
  };
}

// Optional per-installation policy. Keep tailnet addresses out of the release.
function readServePolicy(){
  const file=path.join(DATA,'serve.json');
  if(!SERVER||!fs.existsSync(file))return null;
  const {origin,clients,access}=JSON.parse(fs.readFileSync(file,'utf8'));
  const u=new URL(origin);
  const dynamic=access==='tailnet'&&clients===undefined;
  const fixed=access===undefined&&Array.isArray(clients)&&clients.length&&clients.every(ip=>typeof ip==='string'&&isIP(ip));
  if(!['https:','http:'].includes(u.protocol)||u.origin!==origin||
     !/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(u.hostname)||
     !(dynamic||fixed))
    throw new Error('请检查 serve.json 的私网域名及设备地址。');
  return {origin,host:u.host,proto:u.protocol.slice(0,-1),allows:dynamic?tailnetAccess(u.hostname):ip=>clients.includes(ip)};
}
const serve=readServePolicy();
function panelRequestAllowed(req,hosts,inbox,port){
  const h=req.headers, host=h.host, origin=h.origin;
  if(h['tailscale-funnel-request']!==undefined)return false;
  const forwarded=['x-forwarded-for','x-forwarded-host','x-forwarded-proto'].some(k=>h[k]!==undefined);
  if(!forwarded){
    const local=inbox ? host==='127.0.0.1:'+req.socket.localPort : hosts.has(host);
    return local&&(!origin||origin==='http://'+host);
  }
  if(!serve||inbox||req.socket.remoteAddress!=='127.0.0.1')return false;
  // Serve overwrites the forwarding headers. Reject lists and mismatched requests.
  if((h['x-forwarded-proto']||'http')!==serve.proto)return false;
  if((h['x-forwarded-host']||host)!==serve.host)return false;
  if(host!==serve.host&&host!=='127.0.0.1:'+port&&host!=='localhost:'+port)return false;
  if(origin===undefined ? req.method!=='GET' : origin!==serve.origin)return false;
  return serve.allows(h['x-forwarded-for']);
}
// Only the process that acquired BOTH listeners may update the SSH login file.
export function publishPanelSession(port) {
  if (!SERVER) return;
  const temp = sessionFile+'.'+INSTANCE;
  fs.writeFileSync(temp,JSON.stringify({port,forward:FORWARD_PORT,serveOrigin:serve?.origin,id:INSTANCE,key:KEY,version:VERSION}),{flag:'wx',mode:0o600});
  try {fs.renameSync(temp,sessionFile)}
  catch(e){fs.unlinkSync(temp);throw e}
  process.once('exit',()=>{
    try {if (JSON.parse(fs.readFileSync(sessionFile,'utf8')).id===INSTANCE) fs.unlinkSync(sessionFile)} catch {}
  });
}
// Launch only the default browser, always at this process's own loopback listener.
export async function openPanelInBrowser(port, inbox = '') {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UserError('面板端口无效。');
  if (SERVER || process.env.TOOLONE_NO_DIALOG) return 'disabled';
  if(inbox&&!/^[\w-]{32}$/.test(inbox))throw new Error('审批链接无效。');
  const url = 'http://127.0.0.1:' + port + '/' + (inbox ? '#approval='+inbox : '');
  const launch = (file, args, windowsHide = false) => new Promise(resolve => {
    const child = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide });
    child.once('error', () => resolve(false));
    child.once('spawn', () => { child.unref(); resolve(true); });
  });
  const ok = WIN ? await launch(path.join(SYS, 'rundll32.exe'), ['url.dll,FileProtocolHandler', url], true)
    : await launch(MAC ? '/usr/bin/open' : 'xdg-open', [url]);
  if (!ok) console.error(inbox?'无法打开浏览器审批页。':'无法打开浏览器，请手动访问 ' + url);
  return ok ? 'browser' : 'failed';
}

let seen = 0;
/** True while a panel page is open somewhere. */
export const watching = () => Date.now() - seen < 8000;
let available = { cloudflare: false, named: false, ngrok: false, tailscale: false }, local = {};
const probe = () => net.options().then(o => { available = o; }).catch(() => {});
const refresh = () => { local = { ...local, agents: installed(), autostart: autostart() }; };

// Only the authenticated panel can enumerate directories. Sharing still goes through checkRoot.
async function browseFolders({ path: requested, id }) {
  const c=config(), account=os.homedir();
  // A DSM account can have a missing home or a private HOME inside ToolOne data.
  // Start the chooser at the installation's parent, without granting that directory.
  const home=SERVER && (blocked(account)||!fs.statSync(account,{throwIfNoEntry:false})?.isDirectory())
    ? path.dirname(HOME) : account;
  const bounded=!!id&&!c.allFiles;
  if(id&&!connections().some(item=>item.id===id))throw new UserError('连接已失效。');
  const allowed=f=>!blocked(f)&&(!bounded||c.roots.some(root=>within(f,root)));
  const input=String(requested || (bounded?c.roots[0]:home)||'').trim().replace(/^"|"$/g,'');
  if(!path.isAbsolute(input)||/^[\\/]{2}/.test(input))throw new UserError('请输入本机目录的绝对路径。');
  try{
    const current=await fs.promises.realpath(input);
    if(/^[\\/]{2}/.test(current)||!allowed(current))throw new UserError('不在允许浏览的范围内。');
    const children=[];
    let more=false;
    for await(const d of await fs.promises.opendir(current)){
      if(!d.isDirectory()||d.isSymbolicLink()||d.name.startsWith('.'))continue;
      const folder=path.join(current,d.name);
      if(!allowed(folder))continue;
      if(children.length>=300){more=true;break}
      children.push({name:d.name,path:folder});
    }
    const up=path.dirname(current);
    const shortcuts=[...new Set([home,...c.roots])].filter(allowed);
    return {data:{current,up:up!==current&&allowed(up)?up:null,shortcuts,more,children:children.sort((a,b)=>a.name.localeCompare(b.name))}};
  }catch(e){
    if(e instanceof UserError)throw e;
    throw new UserError('目录不存在或无权浏览，请检查路径。');
  }
}
function addRoot(folder) {
  const real = checkRoot(folder), old = config().roots;
  if (old.some(r => within(real, r))) throw new UserError('这个文件夹已经在共享范围内。');
  return saveConfig({ roots: [real, ...old.filter(r => !within(r, real))] });
}
function mappingDraft(draft, descriptors) {
  if (!draft || typeof draft !== 'object') throw new UserError('缺少路径映射。');
  const previous = config().pathMappings;
  if (draft.id && !previous.some(rule => rule?.id === draft.id)) throw new UserError('映射已移除，请重新选择。');
  const id = draft.id || 'map-' + crypto.randomUUID();
  const rules = validateMappings([...previous.filter(rule => rule?.id !== id), { ...draft, id }], descriptors, id);
  return { id, rules };
}
function snapshot(port) {
  const c = config(), descriptors = mappingRoots();
  return { version: VERSION, headless: SERVER, trackTabs: !SERVER, exitOnClose: c.exitOnClose === true, aiLanguage: c.aiLanguage, mode: c.mode, modes: MODES, paused: c.paused, allFiles: c.allFiles, unlocked: c.unlocked, mask: c.mask, confirmFiles:!!c.confirmFiles, askRisky: c.mode !== 'full', everything: c.mode === 'full' && c.allFiles && c.unlocked, groups: c.groups, platform: process.platform, dataDir: DATA, groupInfo: Object.fromEntries(Object.entries(GROUPS).filter(([k]) => (WIN && !SERVER) || k !== 'desktop')),
    newMode: c.newMode, popup: c.popup, awake: c.awake, origins: c.origins, wrapped: !!process.env.TOOLONE_LOOP, ...local, pluginScanFolders: scanFolders(), plugins: pluginState(), remotePlugins:remotePlugins(), presets: Object.entries(PRESETS).filter(([n]) => !Object.hasOwn(c.plugins, n)).map(([name, p]) => ({ name, title: p.title })),
    turn: turn.until > Date.now() ? turn.name : '', attempts: attempts.map(({ at, service, host, ip, result }) => ({ at, service, host, ip, result })),
    questions: [...questions.values()].map(({ finish, owner, ...q }) => q), roots: c.roots.map(r => ({ path: r, ok: fs.existsSync(r) })),
    mappingRoots: descriptors, mappings: mappingStatus(descriptors),
    local: 'http://127.0.0.1:' + port + '/mcp', stdio: { command: process.execPath, args: [path.join(HUB, 'main.mjs'), '--stdio'], ...(process.env.TOOLONE_DATA ? { env: { TOOLONE_DATA: DATA } } : {}) },
    tunnel: { ...net.tunnel, auto: c.tunnel.auto, saved: c.tunnel.kind, customUrl: c.tunnel.customUrl, name: c.tunnel.name, available },
    approvals: [...approvals.values()].map(({ finish, ...a }) => a), pairing: waiting(),
    oauthClients: manualClients(), registration: registrationStatus(),vault:vaultSummary(),
    connections: connections(['http://127.0.0.1:' + port, net.tunnel.url].filter(Boolean)), activity: activity.slice(0, 60),
    jobs: [...jobs.values()].filter(j => j.status === 'running').map(j => ({ id: j.id, who: j.who, command: j.command.slice(0, 300), state: state(j), tail: j.out.slice(-1200) })),
    storageWarning:storageNotice(),
    changes: changes(25).map(x => ({ id: x.id, time: x.time, who: x.who, title: x.title, undone: x.undone, closed:x.closed, storageStatus:x.storageStatus, undoOf: x.undoOf })) };
}

const actions = {
  storage:async params=>{
    const data=await storageAction(params);
    if(data.clearedActivity){
      for(let i=activity.length-1;i>=0;i--)if(activity[i].status!=='running')activity.splice(i,1);
    }
    return {data};
  },
  vault:async (o,_,{origin})=>{
    if(!origin&&o.action!=='lock')throw new UserError('请使用本机面板或 SSH 终端管理密钥。');
    await manageVault(o);
    return {message:o.action==='lock'?'凭据库已锁定。':'凭据库已解锁。'};
  },
  credential:async(o,_,{origin})=>{
    if(!origin&&['replace','token'].includes(o.action))throw new UserError('请使用本机或 SSH 转发面板修改密钥。');
    await manageCredential(o);
    return {message:({token:o.values===null?'令牌已清除，授权已取消。':'令牌已加密保存，请检测连接并设置权限。',account:'已建立独立账号，请登录。',replace:'凭据已更新，请重新检测和授权。',info:'已核对凭据。',refresh:'续期成功。',revoke:'服务已接受撤销请求，已退出本机登录。'})[o.action]};
  },
  aiLanguage: ({ language }) => {
    if (!['zh', 'en'].includes(language)) throw new UserError('仅支持简体中文和英语。');
    saveConfig({ aiLanguage: language });
    return { message: '已保存。请刷新连接器或重新连接助手以更新缓存的说明。' };
  },
  mode: ({ mode }) => { if (!Object.hasOwn(MODES, mode)) throw new UserError('未知模式。'); resetApprovals(); saveConfig({ mode }); if (mode === 'readonly') { stopAll(); closeAll(); closePlugins(); } },
  pause: ({ paused }) => { saveConfig({ paused: !!paused }); if (paused) { resetApprovals(); stopAll(); closeAll(); closePlugins(); } },
  // Asking first is the same setting as the "full" mode, so the two can never disagree.
  askRisky: ({ on }) => { if (on === false) saveConfig({ mode: 'full' }); else if (config().mode === 'full') saveConfig({ mode: 'auto' }); },
  everything: ({ on }) => {
    saveConfig(on === true ? { mode: 'full', allFiles: true, unlocked: true } : { mode: 'readonly', allFiles: false, unlocked: false });
    if (on !== true) { resetApprovals(); stopAll(); closeAll(); closePlugins(); }
    return { message: on === true ? '已给予全部权限。用完记得回来收回。' : '已收回：已恢复只读，仅允许访问共享文件夹。' };
  },
  allFiles: ({ on }) => { saveConfig({ allFiles: on === true }); },
  unlocked: ({ on }) => { saveConfig({ unlocked: on === true }); },
  confirmFiles: ({on})=>{if(typeof on!=='boolean')throw new UserError('开关无效。');saveConfig({confirmFiles:on});},
  mask: ({ on }) => { saveConfig({ mask: on !== false }); },
  group: ({ id, on }) => { if ((!WIN && id === 'desktop') || !Object.hasOwn(GROUPS, id)) throw new UserError('没有这个功能。'); saveConfig({ groups: { ...config().groups, [id]: on === true } }); if(id==='plugins' && !on) closePlugins(); },
  agent: ({ id, on }) => { if (!Object.hasOwn(AGENTS, id)) throw new UserError('没有这个助手。'); saveConfig({ agents: { ...config().agents, [id]: on === true } }); refresh(); },
  plugin: ({ name, on, rev }) => { setPlugin(name, on, rev); },
  addPlugins: ({ text }) => { addPlugins(String(text || '')); return {message:'已添加，默认停用。请检测后设置权限。'}; },
  addRemote: params=>({data:{name:addRemote(params)}}),
  preset: ({ name }) => { if (!Object.hasOwn(PRESETS, name)) throw new UserError('没有这个插件。'); const { title, ...p } = PRESETS[name]; addPlugins(JSON.stringify({ [name]: p }), '推荐配置'); },
  scanPlugins: async ({addDir,removeDir}) => {
    const {folders,...results}=await runInventory({addDir,removeDir});
    if(addDir!==undefined||removeDir!==undefined)saveConfig({pluginScanFolders:folders});
    local={...local,...results,scanned:Date.now()};
    return {message:'扫描完成，发现 '+results.found.length+' 项。未运行任何插件。'};
  },
  adopt: async ({ id, alias }) => { await importDiscovered(id,alias); return {message:'已导入并停用，原软件配置未更改。'}; },
  probePlugin: async ({ name, rev }) => ({message:'检测完成，共找到 '+await probePlugin(name,rev)+' 个工具。'}),
  loginPlugin: async (params,_,{origin,res})=>{
    if(!origin)throw new UserError('请从本机或 SSH 转发的本机面板发起登录。');
    const {url,cookie}=await pluginLogin(params,origin);
    res.setHeader('Set-Cookie',cookie);
    return {data:{url}};
  },
  cancelPluginLogin: params=>{endLogin(params,false);return {message:'已取消本次登录。'};},
  logoutPlugin: params=>{endLogin(params,true);return {message:'已退出本机登录并清除本插件的助手授权。'};},
  configurePlugin: policy => { configurePlugin(policy,connections()); return {message:'权限已保存，助手可刷新工具列表。'}; },
  stopPlugin: ({ name, rev }) => { stopPlugin(name,rev); return {message:'已中断此插件的会话，后续获准调用可重新启动。'}; },
  client: ({ id, ...patch }) => { setClient(String(id), patch); },
  clientFolder: ({ id, path: folder }) => {
    const f = String(folder || '').trim();
    if (!f) throw new UserError('请选择文件夹。');
    const c = connections().find(c => c.id === id);
    if (!c) throw new UserError('连接已失效。');
    setClient(id, { roots: [...new Set([...(c.perm.roots || []), checkRoot(f)])] });
  },
  createOAuth: ({ redirectUri }) => ({ data: createOAuth(redirectUri) }),
  deleteOAuth: ({ id }) => deleteOAuth(id),
  createDirect: ({ name, days, root, resource }, _stop, { mcpPort }) => {
    const local = 'http://127.0.0.1:' + mcpPort + '/mcp';
    if (resource !== local && !(net.tunnel.status === 'on' && net.tunnel.url && resource === net.tunnel.url + '/mcp'))
      throw new UserError('连接地址已变化，请核对当前地址后重试。');
    return { data: createDirect({ name, days, root, resource }) };
  },
  createKey: ({ name, days }) => ({ data: createKey({ name, days }) }),
  refuse: ({ id }) => { refuse(String(id)); },
  reply: ({ id, text }) => reply(id, text),
  newMode: ({ mode }) => { if (mode !== 'inherit' && !Object.hasOwn(MODES, mode)) throw new UserError('未知模式。'); saveConfig({ newMode: mode }); },
  popup: ({ on }) => { saveConfig({ popup: on === true }); },
  awake: ({ on }) => { saveConfig({ awake: on === true }); keepAwake(on === true && !!net.tunnel.url); },
  autostart: ({ on }) => { setAutostart(on === true); refresh(); },
  origins: ({ text }) => {
    const list = String(text || '').split(/[\s,，]+/).filter(Boolean).map(s => { try { const u = new URL(s); if (u.protocol === 'https:' && u.origin === s.replace(/\/$/, '')) return u.origin; } catch {} throw new UserError('网站地址无效：' + s + '。请写成 https://example.com'); });
    saveConfig({ origins: [...new Set(list)].slice(0, 20) });
  },
  release: () => release(),
  logs: ({ client, errors }) => ({ data: { logs: logs({ client: String(client || ''), errors: errors === true }), metrics: metrics() } }),
  doctor: async () => ({ data: await doctor() }),
  exitOnClose: ({ on }) => { saveConfig({ exitOnClose: on === true }); },
  quit: ({ restart }, stopApp) => { if (restart && !process.env.TOOLONE_LOOP) throw new UserError('请从启动脚本重新启动。'); setTimeout(() => stopApp(restart ? 75 : 0), 300); },
  folders: browseFolders,
  addRoot: ({ path: f }) => { addRoot(String(f || '').trim().replace(/^"|"$/g, '')); },
  removeRoot: ({ path: f }) => { saveConfig({ roots: config().roots.filter(r => r !== f) }); },
  firstRoot: ({ path: f }) => { const r = config().roots; if (r.includes(f)) saveConfig({ roots: [f, ...r.filter(x => x !== f)] }); },
  savePathMapping: ({ mapping }) => {
    const descriptors = mappingRoots(), { rules } = mappingDraft(mapping, descriptors);
    saveConfig({ rootBindings: descriptors.map(({ root, id }) => ({ root, id })), pathMappings: rules });
    resetApprovals();
    return { message: '路径映射已保存。' };
  },
  removePathMapping: ({ id }) => {
    const previous = config().pathMappings, next = previous.filter(rule => rule?.id !== id);
    if (next.length === previous.length) throw new UserError('找不到这条路径映射。');
    saveConfig({ pathMappings: next });
    resetApprovals();
    return { message: '路径映射已移除。' };
  },
  tryPathMapping: ({ input, mapping }) => {
    const descriptors = mappingRoots(), draft = mapping ? mappingDraft(mapping, descriptors) : undefined;
    const result = testMapping(input, draft?.rules ?? config().pathMappings, descriptors);
    return { data: { ...result, input, draft: draft?.id === result.id } };
  },
  answer: ({ id, choice }) => answer(id, choice),
  stopJob: ({ id }) => stop(find(id)),
  undo: async ({ id, force }) => ({ message: await undo('控制面板', String(id), !!force, true) }),
  revoke: ({ id }) => revoke(String(id)),
  auto: ({ auto }) => { saveConfig({ tunnel: { ...config().tunnel, auto: !!auto } }); },
  tunnel: ({ kind, customUrl = '', name = '', auto = false }) => {
    if (kind === 'none') { net.stop(); saveConfig({ tunnel: { ...config().tunnel, auto: false } }); return; }
    net.start(kind, config().port, customUrl, name);
    saveConfig({ tunnel: { kind, customUrl: kind === 'custom' ? net.tunnel.url : ['named', 'ngrok'].includes(kind) ? customUrl : '', name: kind === 'named' ? name : '', auto: !!auto } });
  }
};

export function panel(port, mcpPort, stopApp, inboxKey) {
  const inbox = port===0 && mcpPort===null;
  if(inbox&&!/^[\w-]{32}$/.test(inboxKey))throw new Error('缺少审批凭据。');
  const readState=()=>inbox?{
    approvals:[...approvals.values()].map(({finish,...a})=>a),
    questions:[...questions.values()].map(({finish,owner,...q})=>q)
  }:snapshot(mcpPort);
  if (!inbox) {
    probe();
    refresh();
    setInterval(() => { if (watching()) { probe(); refresh(); } }, 30_000).unref();
  }
  // Each authenticated browser tab holds one stream. Allow time for a refresh
  // to reconnect, even when the browser throttles timers in background tabs.
  const panelTabs = new Set();
  let exitTimer;
  function attachPanelTab(res) {
    clearTimeout(exitTimer);
    panelTabs.add(res);
    res.once('close', () => {
      panelTabs.delete(res);
      if (!panelTabs.size && config().exitOnClose === true) {
        exitTimer = setTimeout(() => {
          if (!panelTabs.size && config().exitOnClose === true) stopApp(0);
        }, 5000);
        exitTimer.unref();
      }
    });
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' });
    res.write('open\n');
  }
  const hosts = new Set(['127.0.0.1:' + port, 'localhost:' + port]);
  if (SERVER) {
    if(!Number.isInteger(FORWARD_PORT)||FORWARD_PORT<1||FORWARD_PORT>65535)throw new Error('TOOLONE_FORWARD_PORT 必须是有效端口。');
    hosts.add('127.0.0.1:'+FORWARD_PORT);
    hosts.add('localhost:'+FORWARD_PORT);
  }
  return http.createServer(async (req, res) => {
    const send = (code, body, type = 'application/json') => res.writeHead(code, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin' }).end(body);
    // Host and Origin checks stop other websites from reaching this page.
    if (!await panelRequestAllowed(req,hosts,inbox,port)) return send(403, '{"error":"forbidden"}');
    const localOrigin=!inbox&&hosts.has(req.headers.host)&&req.headers['x-forwarded-for']===undefined?'http://'+req.headers.host:null;
    if(localOrigin&&req.method==='GET'&&req.url.startsWith(CALLBACK+'?')){
      res.setHeader('Content-Security-Policy',"default-src 'none'; base-uri 'none'; frame-ancestors 'none'");
      const respond=(status,text)=>send(status,'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>ToolOne 插件登录</title><h2>ToolOne 插件登录</h2><p>'+text+'</p><p>可以关闭此标签，回到原来的插件页。</p></html>','text/html');
      try{
        const count=await finishLogin(new URL(req.url,localOrigin),req.headers.cookie||'');
        return respond(200,count===null?'登录成功，但检测失败。请回到插件页重新检测。':'登录成功，已检测到 '+count+' 个工具。请选择工具和助手并保存权限。');
      }catch(e){
        return respond(400,e instanceof UserError&&e.message.startsWith('Windows')?'本机凭据加密失败，未保存登录。':'登录未完成、已取消或回调已失效。请使用发起登录的浏览器重试。');
      }
    }
    // Public panel translations contain no session data. Keep the same host
    // and origin checks as the login page and allow only bundled filenames.
    const catalog = /^\/panel-languages\/(en|zh-TW|ja|ko|es|fr|de)\.json$/.exec(req.url);
    if (req.method === 'GET' && catalog) {
      try {
        const file = path.join(HUB, 'panel-languages', catalog[1] + '.json');
        return send(200, fs.readFileSync(file, 'utf8'));
      } catch { return send(404, '{"error":"catalog_unavailable"}'); }
    }
    if (req.method === 'GET' && req.url === '/ping') {
      if(SERVER)res.setHeader('X-ToolOne-Instance',INSTANCE);
      return send(200, 'toolone', 'text/plain');
    }
    if (req.method === 'GET' && req.url === '/') {
      const nonce = crypto.randomBytes(16).toString('base64');
      res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'nonce-" + nonce + "'; style-src 'nonce-" + nonce + "'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
      return send(200, fs.readFileSync(path.join(HUB, 'panel.html'), 'utf8').replace('/* STORAGE_UI */',()=>fs.readFileSync(path.join(HUB,'storage.js'),'utf8')).replace('/* PLUGIN_CENTER */', () => fs.readFileSync(path.join(HUB,'plugin-center.js'),'utf8')).replace('/* PLUGIN_STYLES */', () => fs.readFileSync(path.join(HUB,'plugin-center.css'),'utf8')).replaceAll('__NONCE__', nonce).replace('__KEY__', SERVER||inbox?'':KEY).replace('__INBOX__',inbox?'yes':'no'), 'text/html');
    }
    if (req.headers['x-toolone'] !== (inbox?inboxKey:KEY)) return send(401, '{"error":"页面已过期，请刷新。"}');
    try {
      if (!inbox && req.method === 'GET' && req.url === '/api/panel-tab') return attachPanelTab(res);
      seen = Date.now();
      if (req.method === 'GET' && req.url === '/api/state') return send(200, JSON.stringify(readState()));
      const name = req.url.replace('/api/', '');
      if (req.method !== 'POST' || (inbox && !['answer','reply'].includes(name)) || !Object.hasOwn(actions, name)) return send(404, '{"error":"没有这个操作"}');
      if(SERVER && ['exitOnClose','awake','popup' ,'autostart'].includes(name))return send(400,'{"error":"无界面模式不支持此操作。"}');
      let raw = ''; req.setEncoding('utf8');
      for await (const b of req) { raw += b; if (raw.length > 60_000) return send(413, '{"error":"内容过长"}'); }
      const out = await actions[name](JSON.parse(raw || '{}'), stopApp, { port, mcpPort,origin:localOrigin,res });
      send(200, JSON.stringify({ message: out?.message || '', data: out?.data, state: readState() }));
    } catch (e) {
      if (!(e instanceof UserError)&&['credential','vault','addPlugins','addRemote'].includes(req.url.replace('/api/','')))
        return send(400,JSON.stringify({error:'凭据操作失败，请检查输入和文件权限。'}));
      if (!(e instanceof UserError)) console.error('[toolone]', e);
      send(400, JSON.stringify({ error: e.message }));
    }
  });
}
