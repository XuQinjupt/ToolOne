import { ai, currentLanguage } from './ai-language.mjs';
import crypto from 'node:crypto';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { config, saveConfig, scope, UserError, VERSION, hide, sha, WIN, HUB } from './config.mjs';
import { jobs, push, run, settle, stop, which } from './jobs.mjs';
import { fileMask } from './paths.mjs';
import { describe, normalize, readManual, scan, validName } from './plugin-sources.mjs';
import { sanitizeImage } from './images.mjs';
import { runInventory } from './plugin-inventory.mjs';
import { beginLogin,completeLogin,cancelLogin,forget,loginState,authenticatedFetch,redactLogin } from './plugin-oauth.mjs';
import {clearSessions,loginAction} from './plugin-oauth.mjs';
import {vault,migrateCredentials} from './config.mjs';

export const PRESETS = {
  notion: {title:'Notion 官方服务 · 浏览器登录',url:'https://mcp.notion.com/mcp',browserOAuth:true},
  'local-clock': {title:'当前时间与时区换算 · 无需下载',builtin:'local-clock'},
  'local-text': {title:'本机文本统计与去重 · 无需下载',builtin:'local-text'},
  'chrome-devtools': { title: '浏览器深度调试（抓包、性能）', command: 'npx', args: ['-y', 'chrome-devtools-mcp@1.16.0'] },
  context7: { title: '查最新的开发文档', command: 'npx', args: ['-y', '@upstash/context7-mcp@4.9.9'] }
};
// Public directory contains only bundled endpoints. No vendor calls until login or probe.
const remoteDirectory={
  github:{title:'GitHub',description:'查看代码仓库、议题与拉取请求。默认只读。',url:'https://api.githubcopilot.com/mcp/',auth:'bearer'},
  notion:{title:'Notion',description:'检索工作区、阅读页面和管理文档。',url:PRESETS.notion.url,auth:'oauth'},
  'microsoft-learn':{title:'Microsoft Learn',description:'查找微软官方开发文档与代码示例。',url:'https://learn.microsoft.com/api/mcp',auth:'none'}
};
export function remotePlugins(){
  const entries=Object.entries(config().plugins);
  return Object.entries(remoteDirectory).map(([id,item])=>{
    const added=entries.find(([,s])=>s?.url===item.url&&
      (item.auth==='oauth'?s.browserOAuth:item.auth==='bearer'?s.tokenAuth:!s.browserOAuth&&!s.tokenAuth));
    return {id,...item,added:added?.[0],occupied:entries.some(([name])=>name===id)};
  });
}
export function addRemote({id,name,url,auth}){
  if(id!==undefined){
    if(!Object.hasOwn(remoteDirectory,id)||typeof id!=='string')throw new UserError('请选择有效的远程插件。');
    const preset=remotePlugins().find(p=>p.id===id);
    if(preset.added)throw new UserError('此插件已加入，请在已添加中管理。');
    name=name||id;url=preset.url;auth=preset.auth;
  }
  if(!validName(name)||!['oauth','bearer','none'].includes(auth))throw new UserError('请检查插件名称和登录方式。');
  if(typeof url!=='string'||!/^https:\/\//i.test(url)||/[?#\s\\]/.test(url))
    throw new UserError('请填写不带密钥、参数或片段的 HTTPS 服务地址。');
  const setting=normalize(name,{url,...(auth==='oauth'?{browserOAuth:true}:{})});
  if(auth==='bearer')setting.tokenAuth=true;
  if(id==='github')setting.headers['X-MCP-Readonly']='true';
  add([[name,setting]],id?'远程插件':'自定义远程插件');
  return name;
}
const live=new Map(), probing=new Map(), errors=new Map(), closing=new Set();
const denied=()=>{throw new UserError(ai('插件或工具未授权。请在本机「插件」页检查开关、工具和助手权限。', 'Plugin or tool unauthorized. Check the plugin settings, tool permissions and assistant access in the local panel.'))};
const revision=()=>crypto.randomUUID();
const entry=(name,c=config())=>validName(name)&&Object.hasOwn(c.plugins,name)?c.plugins[name]:null;
const disabled=()=>({on:false,ask:true,local:false,grants:[],allowed:[]});
const digest=s=>sha(JSON.stringify(s));
function update(name,next){
  const all={...config().plugins};
  const previous=all[name]?.loginId;
  if(next) all[name]={...next,rev:revision()};
  else delete all[name];
  saveConfig({plugins:all});
  cancelLogin(name);
  invalidate(name);
  errors.delete(name);
  if(previous&&previous!==next?.loginId)forget(previous);
}
function requireEntry(name,rev) {
  const s=entry(name);
  if(!s) throw new UserError('没有这个插件。');
  if(s.vaultLocked)throw new UserError('凭据尚未解锁或无法读取。');
  if(rev!==undefined && rev!==(s.rev||'')) throw new UserError('插件已更新，请重新打开详情。');
  return s;
}
function add(list,from){
  const all={...config().plugins};
  if(Object.keys(all).length+list.length>100) throw new UserError('最多管理 100 个插件。');
  for(const [name,s] of list){
    if(Object.hasOwn(all,name)) throw new UserError('已有同名插件，请另取名称。没有覆盖任何配置。');
    all[name]={...s,from,...disabled(),rev:revision()};
  }
  saveConfig({plugins:all});
}
export function addPlugins(text,from='手动添加'){add(readManual(text),from)}
export function discover(options){
  const {sources,found,extensions}=scan(options);
  return {sources,found,extensions,scanned:Date.now()};
}
export function adoptPlugin(id,alias,options){
  const {found,settings}=scan(options);
  const f=found.find(v=>v.id===id);
  if(!f || !settings.has(id)) throw new UserError('来源配置已变动，请重新扫描后核对。');
  const name=alias||f.name;
  add([[name,normalize(name,settings.get(id))]],f.from);
}
export async function importDiscovered(id,alias){
  if(typeof id!=='string'||!id)throw new UserError('请选择已发现的插件。');
  const {item,setting}=await runInventory({},id);
  if(!item||!setting)throw new UserError('来源配置已变动，请重新扫描后核对。');
  const name=alias||item.name;
  add([[name,normalize(name,setting)]],item.from);
}
function catalog(name,s){
  try {
    return s?.spec===digest(normalize(name,s)) && Array.isArray(s.catalog)?s.catalog:[];
  } catch {return []}
}
// Only the owner-selected tools may be used. Old configurations have no grants.
function selection(s,owner=scope.getStore()?.grant||''){
  const limit=s?.limits?.[owner||'local'];
  return !Array.isArray(s?.allowed)?[]:limit===undefined?s.allowed:
    s.allowed.filter(tool=>Array.isArray(limit)&&limit.includes(tool));
}
function authorized(name,s,c=config(),owner=scope.getStore()?.grant||''){
  return c.groups.plugins && !c.folderOnly && !c.revoked && !c.paused && !c.held && c.mode!=='readonly'
    && s?.on===true && !!s.rev && (!s.browserOAuth||loginState(name,s).signedIn)
    && (owner?Array.isArray(s.grants)&&s.grants.includes(owner):s.local===true)
    && catalog(name,s).some(t=>selection(s,owner).includes(t.name));
}
// rc.5 grants have no exposure field. Preserve their permissions, but keep
// their names and schemas out of the initial MCP declarations by default.
const exposureOf=s=>s?.exposure==='always'?'always':'demand';
export function visiblePlugins(directOnly=false){
  const c=config();
  return Object.keys(c.plugins).filter(n=>
    (!directOnly||exposureOf(c.plugins[n])==='always')&&authorized(n,entry(n,c),c));
}
// Map only approved tools into the native MCP list. A cached name must not
// silently target a changed declaration. Keep the generic gateway for large schemas.
export function pluginAlias(server,tool){
  const slug=s=>s.replace(/[^A-Za-z0-9_-]+/g,'_');
  return 'ext_'+slug(server).slice(0,18)+'_'+slug(tool.name).slice(0,26)+'_'+digest([server,tool.name,tool.signature]).slice(0,12);
}
// Translate only our bundled plugins for display. Keep the signed catalog,
// aliases and authorization checks independent of the chosen language.
const bundledEnglish = {
  current_time: { about: 'Read local time or convert a zoned ISO timestamp to a target time zone offline.',
    timeZone: 'IANA time zone, e.g. Asia/Shanghai', instant: 'ISO 8601 timestamp with Z or a UTC offset' },
  count_text: { about: 'Count characters, non-whitespace characters and lines in the supplied text.', text: 'Plain text to process' },
  unique_lines: { about: 'Remove exact duplicate lines while preserving order.', text: 'Plain text to process' }
};
function displayCatalog(s) {
  if (!s.builtin || currentLanguage() !== 'en') return s.catalog;
  return s.catalog.map(tool => {
    if (!Object.hasOwn(bundledEnglish, tool.name)) return tool;
    const {about, ...fields} = bundledEnglish[tool.name];
    try {
      const schema = JSON.parse(tool.schema);
      for (const [name, description] of Object.entries(fields)) {
        if (schema.properties?.[name]) schema.properties[name].description = description;
      }
      return {...tool, about, schema: JSON.stringify(schema)};
    } catch { return tool; }
  });
}
export function nativePlugins(){
  const rows=new Map();
  let budget=180000;
  for(const server of visiblePlugins(true)){
    const s=entry(server);
    for(const t of displayCatalog(s)){
      if(!selection(s).includes(t.name))continue;
      if(rows.size>=48)return rows;
      const name=pluginAlias(server,t);
      if(rows.has(name)||t.schema.length>budget)continue;
      let inputSchema;
      try{
        inputSchema=JSON.parse(t.schema,(k,v)=>{
          if(['__proto__','prototype','constructor','$id','$dynamicRef'].includes(k) ||
            k==='$ref' && (typeof v!=='string'||!v.startsWith('#/')))throw Error();
          return v;
        });
      }catch{continue}
      if(inputSchema?.type!=='object')continue;
      budget-=t.schema.length;
      rows.set(name,{server,tool:t.name,definition:{name,title:server+' · '+t.name,
        description:ai('外部插件 ', 'External plugin ')+server+' / '+t.name+ai('。仅作能力说明：', '. Capability description only: ')+t.about,
        inputSchema,annotations:{readOnlyHint:false,destructiveHint:true,openWorldHint:true}}});
    }
  }
  return rows;
}
function permitted(name,rev,tool){
  const s=entry(name);
  return authorized(name,s) && s.rev===rev && selection(s).includes(tool) && catalog(name,s).some(t=>t.name===tool);
}
export function setPlugin(name,on,rev){
  const s=requireEntry(name,rev);
  if(on===null) return update(name,null);
  if(typeof on!=='boolean') throw new UserError('无效的插件开关。');
  if(on && (!catalog(name,s).length || !s.allowed?.length || (!s.local&&!s.grants?.length)))
    throw new UserError('请先检测插件，选择工具和允许使用的助手。');
  update(name,{...s,on,exposure:on?exposureOf(s):'demand'});
}
export function configurePlugin({name,rev,on,ask,local,grants,allowed,exposure,limits},clients){
  const s=requireEntry(name,rev);
  if(exposure===undefined)exposure=exposureOf(s);
  if(!['demand','always'].includes(exposure))throw new UserError('请选择有效的插件调用模式。');
  const known=new Set(catalog(name,s).map(t=>t.name));
  if(!rev || ![on,ask,local].every(x=>typeof x==='boolean') ||
    !Array.isArray(allowed)|| !Array.isArray(grants)||allowed.some(t=>!known.has(t))||
    grants.some(id=>!clients.some(c=>c.id===id&&!c.perm.roots)))
    throw new UserError('授权对象或工具已失效，请重新检查。');
  if(on && (!allowed.length||(!local&&!grants.length))) throw new UserError('启用时至少选择一个工具和一个使用方。');
  const ids=new Set([...grants,...(local?['local']:[])]);
  const rules={};
  for(const id of ids){
    const subset=(limits??s.limits)?.[id];
    if(subset===undefined)continue;
    if(!Array.isArray(subset)||subset.some(t=>!known.has(t)))throw new UserError('助手工具范围无效。');
    rules[id]=[...new Set(subset.filter(t=>allowed.includes(t)))];
    if(on&&!rules[id].length)throw new UserError('请为每个勾选的助手至少选择一项获准的工具。');
  }
  update(name,{...s,on,exposure:on?exposure:'demand',ask,local,limits:rules,grants:[...new Set(grants)],allowed:[...new Set(allowed)]});
}
function disconnect(p){
  if(!p || p.closed) return;
  p.closed=true;
  if(live.get(p.key)===p) live.delete(p.key);
  p.abort.abort();
  const task=p.client.close().catch(()=>{});
  closing.add(task);
  task.finally(()=>closing.delete(task));
}
function invalidate(name,owner){
  const matches=p=>(name===undefined||p.name===name)&&(owner===undefined||p.owner===owner);
  for(const j of jobs.values()) if(j.plugin && matches(j.plugin)) stop(j);
  for(const p of live.values()) if(matches(p)) disconnect(p);
  for(const p of probing.values()) if(matches(p)) disconnect(p);
}
export function closePlugins(owner){
  invalidate(undefined,owner);
  return Promise.allSettled([...closing]);
}
export function stopPlugin(name,rev){
  const s=requireEntry(name,rev);
  update(name,s);
}
function transport(setting,p){
  if(setting.builtin==='local-clock')setting={command:process.execPath,args:[path.join(HUB,'clock-plugin.mjs')]};
  if(setting.builtin==='local-text')setting={command:process.execPath,args:[path.join(HUB,'text-plugin.mjs')]};
  if(setting.browserOAuth){
    const s=requireEntry(p.name,p.rev);
    if(!loginState(p.name,s).signedIn)throw new UserError(ai('请先登录插件。', 'Sign in to the plugin first.'));
    return new StreamableHTTPClientTransport(new URL(setting.url),{fetch:authenticatedFetch(p.name,s.loginId,setting.url)});
  }
  if(setting.url) return new StreamableHTTPClientTransport(new URL(setting.url),{
    requestInit:{headers:setting.headers,redirect:'error'},fetch:(url,opts)=>fetch(url,{...opts,redirect:'error'})
  });
  const found=path.isAbsolute(setting.command)?setting.command:which(setting.command)||setting.command;
  if(WIN && /\.(?:cmd|bat)$/i.test(found) && setting.args.some(a=>/["%!\r\n&|<>^]/.test(a)))
    throw new UserError(ai('批处理参数含不安全的特殊字符。请使用可执行程序直接启动。', 'Unsafe characters in batch arguments. Launch the executable directly.'));
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|PATHEXT|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|LANG|TEMP|TMP|TMPDIR|SYSTEMROOT|COMSPEC|WINDIR|PROGRAMFILES)$/i.test(k)));
  const conn=new StdioClientTransport({command:found,args:setting.args,cwd:setting.cwd,
    env:{...env,...setting.env,TOOLONE_PLUGIN_CHILD:'1'},stderr:'pipe'});
  conn.stderr?.resume();
  return conn;
}
function newClient(name,owner,rev){
  return {name,owner,rev,used:Date.now(),abort:new AbortController(),client:new Client({name:'toolone',version:VERSION})};
}
function clean(text,s){
  let value=s.browserOAuth?redactLogin(text):text;
  const secrets=[...Object.values(s.headers||{}),...Object.values(s.env||{})];
  for(const v of Object.values(s.headers||{}))if(/^Bearer\s+/i.test(v))secrets.push(v.replace(/^Bearer\s+/i,''));
  if(s.url)secrets.push(...new URL(s.url).searchParams.values());
  for(const token of secrets)if(token.length>=5)value=value.replaceAll(token,ai('[已遮盖]', '[redacted]'));
  return fileMask(hide(value));
}
async function open(p,setting){
  const timer=setTimeout(()=>disconnect(p),45000);
  timer.unref();
  const opts={timeout:20000,signal:p.abort.signal};
  try{
    await p.client.connect(transport(setting,p),opts);
    const list=[],seen=new Set();
    let cursor,total=0;
    for(let i=0;i<20;i++){
      const page=await p.client.listTools(cursor?{cursor}:undefined,opts);
      for(const tool of page.tools){
        if(!/^[\p{L}\d_.:-]{1,120}$/u.test(tool.name)||seen.has(tool.name)) throw new UserError(ai('工具名称重复或不受支持。', 'Duplicate or unsupported tool name.'));
        seen.add(tool.name);
        const schema=JSON.stringify(tool.inputSchema??{});
        const row={name:tool.name,about:clean(tool.description||'',setting).replace(/\s+/g,' ').slice(0,400),
          schema:clean(schema,setting).slice(0,16000),signature:digest([tool.name,tool.description,tool.inputSchema])};
        total+=JSON.stringify(row).length;
        if(total>500000 || list.length>=500) throw new UserError(ai('工具目录超过安全上限。', 'Tool catalog exceeds the safety limit.'));
        list.push(row);
      }
      cursor=page.nextCursor;
      if(!cursor) return list;
    }
    throw new UserError(ai('工具目录分页太多。', 'Too many tool catalog pages.'));
  } finally {clearTimeout(timer)}
}
const failure=e=>e instanceof UserError?e.message:ai('连接失败，请核对启动程序、依赖、网络或凭据。', 'Connection failed. Check the program, dependencies, network or credentials.');
export async function pluginLogin({name,rev},origin){
  const s=requireEntry(name,rev);
  if(!rev||!normalize(name,s).browserOAuth||probing.has(name))throw new UserError('请先检查插件配置或等待检测完成。');
  return beginLogin(name,s,origin);
}
export async function manageVault({action,...options}){
  await vault.manage(action,options);
  if(action==='lock'){
    clearSessions();
    await closePlugins();
  }else migrateCredentials();
}
export async function manageCredential({name,rev,action,alias,values}){
  const s=requireEntry(name,rev);
  if(!rev)throw new UserError('请刷新插件状态。');
  if(action==='account'&&s.browserOAuth&&validName(alias)){
    add([[alias,normalize(name,s)]],'独立账号');return;
  }
  if(action==='token'&&s.tokenAuth&&s.url){
    if(values!==null&&(typeof values!=='string'||!/^([!-~]{8,4096})$/.test(values)||/^Bearer$/i.test(values)))
      throw new UserError('请粘贴访问令牌本身，不含 Bearer 前缀或空格。');
    const headers={...s.headers};
    if(values===null)delete headers.Authorization;
    else headers.Authorization='Bearer '+values;
    const setting=normalize(name,{url:s.url,headers});
    update(name,{...setting,tokenAuth:true,from:s.from,...disabled()});return;
  }
  if(action==='replace'&&!s.browserOAuth&&!s.builtin&&!s.tokenAuth){
    const field=s.url?'headers':'env';
    if(!values||typeof values!=='object'||Array.isArray(values))throw new UserError('请检查字段格式。');
    const setting=normalize(name,{...s,[field]:values});
    update(name,{...setting,from:s.from,...disabled()});return;
  }
  if(!s.loginId||!['info','refresh','revoke'].includes(action))throw new UserError('操作不可用。');
  await loginAction(name,s,action);
  if(action==='revoke')endLogin({name,rev},true);
}
export function endLogin({name,rev},logout){
  const s=requireEntry(name,rev);
  if(!rev||!s.browserOAuth)throw new UserError('该插件不支持网页登录。');
  if(logout)update(name,{...normalize(name,s),from:s.from,...disabled()});
  else cancelLogin(name);
}
export async function finishLogin(url,cookie){
  const {name,id,rev}=await completeLogin(url,cookie);
  try{
    const s=requireEntry(name,rev);
    if(config().paused)denied();
    // A new account or workspace must never inherit an old grant.
    update(name,{...normalize(name,s),from:s.from,...disabled(),loginId:id});
  }catch(e){if(entry(name)?.loginId!==id)forget(id);throw e}
  try{return await probePlugin(name,entry(name).rev)}catch{return null}
}
export async function probePlugin(name,rev){
  const s=requireEntry(name,rev);
  if(rev!==(s.rev||'') || config().paused || probing.has(name)) throw new UserError('请刷新插件状态，确认服务未暂停且没有正在进行的检测。');
  if(s.tokenAuth&&!s.headers?.Authorization)throw new UserError('请先填写访问令牌。');
  const setting=normalize(name,s);
  const p=newClient(name,'@probe',s.rev);
  probing.set(name,p);
  errors.delete(name);
  try {
    const tools=await open(p,setting);
    if(p.closed||config().paused||digest(entry(name))!==digest(s)) throw new UserError('检测期间配置已改变，结果已丢弃。');
    const prior=catalog(name,s);
    const allowed=tools.filter(t=>prior.some(v=>v.signature===t.signature)&&s.allowed?.includes(t.name)).map(t=>t.name);
    update(name,{...s,...(!s.rev&&disabled()),allowed,on:!!(s.on&&allowed.length),spec:digest(setting),catalog:tools,checked:Date.now()});
    return tools.length;
  } catch(e){
    const message=failure(e);
    if(!p.closed && digest(entry(name))===digest(s)){
      if(s.on)update(name,{...s,on:false});
      errors.set(name,message);
    }
    throw new UserError(message);
  } finally {probing.delete(name);disconnect(p)}
}
export function pluginState(){
  return Object.entries(config().plugins).map(([name,s])=>{
    if(s?.vaultLocked)return {name,rev:s.rev||'',locked:true,mode:'disabled',on:false,state:s.damaged?'凭据损坏':'已锁定',
      kind:'受保护',about:'请检查凭据中心',from:'凭据库',allowed:[],grants:[],tools:[]};
    let details;
    try { details=describe(normalize(name,s)); }
    catch {details={kind:'未知',about:'配置需要重新添加',invalid:true}}
    const tools=catalog(name,s).map(t=>({name:t.name,about:t.about,alias:pluginAlias(name,t)}));
    const on=!!(s?.on && s.rev && tools.length && s.allowed?.length);
    const sessions=[...live.values()].filter(p=>p.name===name);
    const waiting=[...jobs.values()].filter(j=>j.plugin?.name===name && !j.ended).length;
    const state=probing.has(name)?'检测中':errors.has(name)?'连接失败':!s?.rev?'待复核':!s.checked?'待检测':
      !on?'已停用':waiting?'执行中':sessions.length?'已连接':'已启用';
    const mode=on?exposureOf(s):'disabled';
    const firstSetup=!on&&s?.exposure===undefined&&!s?.allowed?.length&&!s?.grants?.length&&!s?.local;
    return {name,...details,on,mode,firstSetup,state,error:errors.get(name),rev:s?.rev||'',from:s?.from||'旧版导入',checked:s?.checked,
      ...(s?.browserOAuth?{login:loginState(name,s)}:{}),
      tools,ask:s?.ask!==false,local:!!s?.local,grants:s?.grants||[],allowed:s?.allowed||[],limits:s?.limits||{},
      ...(s?.tokenAuth?{token:{saved:!!s.headers?.Authorization,github:s.url===remoteDirectory.github.url,readonly:s.headers?.['X-MCP-Readonly']==='true'}}:{}),
      fields:s?.browserOAuth||s?.builtin||s?.tokenAuth?undefined:Object.keys(s?.headers||s?.env||{}),
      active:sessions.length>0 || waiting>0,used:Math.max(0,...sessions.map(p=>p.used))};
  });
}
async function execute(job,name,s,tool,args){
  const {owner}=job.plugin;
  const key=JSON.stringify([name,owner]);
  const controller=new AbortController();
  job.cancel=()=>controller.abort();
  const valid=()=>!job.ended&&!controller.signal.aborted&&job.plugin.valid();
  let p;
  try{
    if(!valid()) denied();
    p=live.get(key);
    if(p && p.rev!==s.rev){disconnect(p);p=null}
    if(!p){
      p=newClient(name,owner,s.rev);
      p.key=key;
      live.set(key,p);
      p.client.onclose=()=>{if(live.get(key)===p)live.delete(key)};
      // A cached catalogue is for discovery only. A server announcing a new
      // catalogue must reconnect and match the approved declaration on use.
      p.client.setNotificationHandler(ToolListChangedNotificationSchema,async()=>disconnect(p));
      p.ready=open(p,normalize(name,s));
    }
    p.used=Date.now();
    const tools=await p.ready;
    if(!valid()||p.closed) denied();
    const original=s.catalog.find(t=>t.name===tool);
    if(!tools.some(t=>t.name===tool&&t.signature===original.signature))
      throw new UserError(ai('工具声明已变化，请在本机重新检测与授权。', 'Tool definitions changed. Inspect and authorize the plugin again locally.'));
    errors.delete(name);
    const result=await p.client.callTool({name:tool,arguments:args||{},
      ...(s.builtin && {_meta:{'toolone/language':currentLanguage() ?? 'zh'}})},undefined,{signal:controller.signal,timeout:590000});
    if(!valid()) denied();
    const blocks=[],lines=[];
    for(const block of result.content||[]){
      if(block.type==='image'){
        if(blocks.length>=3 || block.data.length>20000000) throw new UserError(ai('插件图片超过限额。', 'Plugin image limit exceeded.'));
        blocks.push((await sanitizeImage(Buffer.from(block.data,'base64'),{signal:controller.signal})).block);
        lines.push(ai('（图片）', '(image)'));
      }else if(block.type==='text')lines.push(block.text);
      else if(block.resource?.text)lines.push(block.resource.text);
    }
    if(!valid()) denied();
    job.blocks=blocks;
    push(job,clean(lines.join('\n')||JSON.stringify(result.structuredContent??''),s));
    settle(job,'done',result.isError?1:0);
  }catch(e){
    if(!valid()) {stop(job);return}
    disconnect(p);
    errors.set(name,failure(e));
    push(job,failure(e));settle(job,'done',1);
  }
}
setInterval(()=>{
  for(const j of jobs.values()) if(j.plugin&&!j.ended&&!j.plugin.valid())stop(j);
  for(const p of live.values()){
    const c=config(),s=entry(p.name,c);
    if(!s||s.rev!==p.rev||!authorized(p.name,s,c,p.owner)||Date.now()-p.used>600000)disconnect(p);
  }
},1000).unref();

export function plugins(who,{action,server,tool,query,args}){
  const names=visiblePlugins();
  if(server&&!names.includes(server)) denied();
  if(action==='reconnect'){
    if(!server)throw new UserError(ai('请指定要重连的插件 server。', 'Specify the plugin server to reconnect.'));
    const owner=scope.getStore()?.grant||'';
    if([...jobs.values()].some(j=>!j.ended&&j.plugin?.name===server&&j.plugin.owner===owner))
      throw new UserError(ai('插件仍有任务，请先等待任务结束。', 'Wait for running plugin jobs to finish first.'));
    const session=live.get(JSON.stringify([server,owner]));
    disconnect(session);
    return ai('已清除本连接的插件会话。下次获准调用时重新连接并核对声明。', 'Plugin session cleared for this connection. The next authorized call will reconnect and verify tool definitions.');
  }
  if(action==='call'){
    if(!server||!tool) throw new UserError(ai('需要 server 和 tool。', 'server and tool are required.'));
    const s=entry(server);
    if(!permitted(server,s.rev,tool))denied();
    const store=scope.getStore();
    const plugin={owner:store?.grant||'',name:server,tool,ask:s.ask!==false,
      valid:()=>scope.run(store,()=>permitted(server,s.rev,tool))};
    return run(who,{command:tool+' '+JSON.stringify(args||{},null,1),shell:ai('插件 ', 'Plugin ')+server,timeout:600,plugin,
      launch:job=>{void execute(job,server,s,tool,args)}});
  }
  if(!names.length)return ai('还没有添加或授权插件。请在本机「插件」页检查设置。', 'No plugins added or authorized. Check the local plugin settings.');
  const words=(query||'').toLowerCase().split(/\s+/).filter(Boolean);
  const out=[];
  for(const name of server?[server]:names){
    const s=entry(name);
    const hit=displayCatalog(s).filter(t=>selection(s).includes(t.name)&&words.every(w=>(name+' '+t.name+' '+t.about).toLowerCase().includes(w)));
    if(!hit.length)continue;
    out.push('## '+name+ai('（', ' (')+hit.length+ai(' 个工具）\n', ' tools)\n')+hit.slice(0,action==='search'?12:60).map(t=>
      '- '+t.name+ai('：', ': ')+t.about.slice(0,action==='search'?400:120)+(action==='search'?ai('\n  参数 ', '\n  Parameters ')+t.schema:'')).join('\n'));
  }
  return (out.join('\n\n')||ai('没有匹配的已授权工具。', 'No matching authorized tools.')).slice(0,90000);
}
