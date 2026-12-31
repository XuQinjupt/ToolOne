import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFile} from 'node:child_process';
import {auth,refreshAuthorization} from '@modelcontextprotocol/sdk/client/auth.js';
import {DATA,WIN,UserError,writeAtomic,config,vault as keys} from './config.mjs';

// Outbound credentials are separate from ToolOne's own inbound OAuth server.
// Neither the public MCP port nor an assistant can start an interactive login.
export const CALLBACK='/plugin-oauth/callback';
const waiting=new Map(), memory=new Map(), refreshing=new Map(), expired=new Set();
const timeout=600000;
const invalid=()=>new UserError('需要登录，请在插件页重新授权。');
const random=()=>crypto.randomBytes(32).toString('base64url');
const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&crypto.timingSafeEqual(Buffer.from(a),Buffer.from(b));
function vault(id){
  if(!/^[a-f0-9-]{36}$/.test(id))throw invalid();
  return path.join(DATA,'plugin-logins',id+(WIN?'.dpapi':'.enc'));
}
// Only ciphertext goes to disk. The payload is piped, never placed on the command line.
async function protect(input,decode=false){
  const script="$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;"+
    "$data=[Convert]::FromBase64String([Console]::In.ReadToEnd());"+
    "$out=[System.Security.Cryptography.ProtectedData]::"+(decode?'Unprotect':'Protect')+
    "($data,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);"+
    "[Console]::Write([Convert]::ToBase64String($out))";
  return new Promise((resolve,reject)=>{
    const child=execFile(path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
      ['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,timeout:15000,maxBuffer:512000},
      (e,out)=>e||!out.trim()?reject(new UserError('Windows 账户加密不可用，未保存登录。')):resolve(Buffer.from(out.trim(),'base64')));
    child.stdin.on('error',()=>{});
    child.stdin.end(input.toString('base64'));
  });
}
async function store(id,record,valid){
  keys.requireKey();
  record.expiresAt=record.tokens.expires_in?Date.now()+record.tokens.expires_in*1000:0;
  const bytes=WIN?await protect(Buffer.from(JSON.stringify(record))):JSON.stringify(keys.seal('oauth/'+id,record));
  if(!valid())throw invalid();
  writeAtomic(vault(id),bytes);
  memory.set(id,record);
  expired.delete(id);
}
export function forget(id){
  if(!id)return;
  fs.rmSync(vault(id),{force:true});
  memory.delete(id);expired.delete(id);
}
export function redactLogin(text){
  for(const {tokens,client} of memory.values()){
    for(const secret of [tokens.access_token,tokens.refresh_token,client.client_secret]){
      if(secret&&secret.length>=5)text=text.replaceAll(secret,'[已遮盖]');
    }
  }
  return text;
}
function current(name,id,url){
  const s=config().plugins[name];
  return s?.loginId===id&&s.url===url&&s.browserOAuth===true;
}
async function read(name,id,url){
  if(!id||expired.has(id)||!current(name,id,url))throw invalid();
  if(!memory.has(id)){
    try{
      const bytes=fs.readFileSync(vault(id));
      const record=WIN?JSON.parse((await protect(bytes,true)).toString()):keys.open('oauth/'+id,JSON.parse(bytes.toString()));
      if(!current(name,id,url)||record.name!==name||record.url!==url||record.id!==id)throw invalid();
      if(!memory.has(id))memory.set(id,record);
    }catch{expired.add(id);throw invalid()}
  }
  const record=memory.get(id);
  if(!record||record.url!==url||record.name!==name)throw invalid();
  return record;
}
export function loginState(name,s){
  const id=s.loginId;
  const usable=!!id&&!expired.has(id)&&fs.existsSync(vault(id));
  const r=memory.get(id);
  return {signedIn:usable,pending:waiting.has(name),saved:true,needsLogin:!!id&&!usable,
    expiresAt:r?.expiresAt||0,refreshable:!!r?.tokens.refresh_token,revocable:canRevoke(r)};
}
export function clearSessions(){
  for(const name of waiting.keys())cancelLogin(name);
  memory.clear();
}
function canRevoke(r){
  try{return !!r?.metadata?.revocation_endpoint&&!r.client.client_secret&&
    !!checkOrigin(r.metadata.revocation_endpoint,new URL(r.url).origin)}catch{return false}
}
export async function loginAction(name,s,action){
  const r=await read(name,s.loginId,s.url);
  if(action==='info')return;
  if(action==='refresh'){
    if(!r.tokens.refresh_token)throw new UserError('服务未提供续期凭据，请重新授权。');
    return refresh(r);
  }
  if(action!=='revoke'||!canRevoke(r))throw new UserError('请在服务商的账户设置中撤销授权。');
  try{
    const token=r.tokens.refresh_token||r.tokens.access_token;
    const body=new URLSearchParams({token,client_id:r.client.client_id,
      token_type_hint:r.tokens.refresh_token?'refresh_token':'access_token'});
    const response=await limitedFetch(new URL(r.url).origin)(r.metadata.revocation_endpoint,{method:'POST',body});
    await response.body?.cancel();
    if(!response.ok)throw Error();
  }catch{throw new UserError('服务端未确认撤销。请在服务商账户中核对，或仅退出本机登录。')}
}
export function cancelLogin(name){
  const t=waiting.get(name);
  if(t){waiting.delete(name);clearTimeout(t.timer);t.abort.abort()}
}
function checkOrigin(url,origin){
  const dest=new URL(url);
  if(dest.protocol!=='https:'||dest.origin!==origin||dest.username||dest.password||dest.hash)
    throw new UserError('仅支持与插件同一 HTTPS 来源的 OAuth 服务。');
  return dest;
}
function limitedFetch(origin,signal){
  return (url,options={})=>{
    const dest=checkOrigin(url,origin);
    const signals=[signal,options.signal,AbortSignal.timeout(20000)].filter(Boolean);
    return fetch(dest,{...options,redirect:'error',signal:AbortSignal.any(signals)});
  };
}
function provider(t){
  const {origin,redirect}=t;
  return {
    redirectUrl:redirect,
    clientMetadata:{client_name:'ToolOne',redirect_uris:[redirect],grant_types:['authorization_code','refresh_token'],
      response_types:['code'],token_endpoint_auth_method:'none'},
    state:()=>t.state,
    clientInformation:()=>t.client,
    saveClientInformation:value=>{t.client=value},
    tokens:()=>t.tokens,
    saveTokens:value=>{t.tokens=value},
    saveCodeVerifier:value=>{t.verifier=value},
    codeVerifier:()=>t.verifier,
    discoveryState:()=>t.discovery,
    saveDiscoveryState:d=>{
      const m=d.authorizationServerMetadata;
      if(!m?.registration_endpoint||!m.token_endpoint||!m.authorization_endpoint)
        throw new UserError('此服务未提供完整的 OAuth 动态注册信息。');
      if(!m.code_challenge_methods_supported?.includes('S256'))
        throw new UserError('服务未声明支持 PKCE S256，已停止登录。');
      for(const url of [d.authorizationServerUrl,m.issuer,m.token_endpoint,m.registration_endpoint,m.authorization_endpoint])checkOrigin(url,origin);
      if(m.issuer!==d.authorizationServerUrl&&new URL(m.issuer).href!==new URL(d.authorizationServerUrl).href)
        throw invalid();
      t.discovery=d;
    },
    redirectToAuthorization:u=>{
      checkOrigin(u,origin);
      if(!same(u.searchParams.get('state'),t.state)||u.searchParams.get('code_challenge_method')!=='S256'||
        u.searchParams.get('redirect_uri')!==redirect)throw invalid();
      t.link=u.href;
    }
  };
}
export async function beginLogin(name,s,panelOrigin){
  if(!/^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/.test(panelOrigin))throw new UserError('请在本机或 SSH 转发的本机管理面板登录。');
  if(!s.browserOAuth||!s.url||config().paused)throw invalid();
  cancelLogin(name);
  const t={name,rev:s.rev,url:s.url,origin:new URL(s.url).origin,redirect:panelOrigin+CALLBACK,
    state:random(),cookie:random(),end:Date.now()+timeout,abort:new AbortController()};
  waiting.set(name,t);
  t.timer=setTimeout(()=>cancelLogin(name),timeout).unref();
  try{
    const status=await auth(provider(t),{serverUrl:t.url,fetchFn:limitedFetch(t.origin,t.abort.signal)});
    if(waiting.get(name)!==t||status!=='REDIRECT'||!t.link||!t.verifier||config().plugins[name]?.rev!==s.rev)throw invalid();
    return {url:t.link,cookie:'to_login_'+t.state+'='+t.cookie+'; HttpOnly; SameSite=Lax; Path='+CALLBACK+'; Max-Age=600'};
  }catch(e){
    if(waiting.get(name)===t)cancelLogin(name);
    if(e instanceof UserError)throw e;
    throw new UserError('无法准备登录。请检查网络、HTTPS 地址和服务的 OAuth 动态注册支持。');
  }
}
export async function completeLogin(url,cookie){
  const q=url.searchParams;
  const t=[...waiting.values()].find(x=>same(q.get('state'),x.state));
  if(!t||t.used||!t.link||q.getAll('state').length!==1||url.origin+url.pathname!==t.redirect||
     !cookie.split(/;\s*/).some(item=>same(item,'to_login_'+t.state+'='+t.cookie)))
    throw new UserError('登录请求无效或已过期。请使用发起登录的同一个浏览器重试。');
  const valid=()=>waiting.get(t.name)===t&&Date.now()<t.end&&config().plugins[t.name]?.rev===t.rev&&!config().paused;
  t.used=true;
  try{
    if(!valid()||q.has('error')||q.getAll('code').length!==1||!q.get('code')||q.get('code').length>8192||
      (q.has('iss')&&(q.getAll('iss').length!==1||new URL(q.get('iss')).href!==new URL(t.discovery.authorizationServerUrl).href)))throw invalid();
    const status=await auth(provider(t),{serverUrl:t.url,authorizationCode:q.get('code'),fetchFn:limitedFetch(t.origin,t.abort.signal)});
    if(status!=='AUTHORIZED'||!t.tokens?.access_token||!valid())throw invalid();
    const id=crypto.randomUUID();
    await store(id,{id,name:t.name,url:t.url,client:t.client,tokens:t.tokens,
      issuer:t.discovery.authorizationServerUrl,metadata:t.discovery.authorizationServerMetadata,
      resource:t.discovery.resourceMetadata?.resource||t.url},valid);
    return {name:t.name,rev:t.rev,id};
  }catch(e){
    if(e instanceof UserError&&e.message.startsWith('Windows'))throw e;
    throw new UserError('未完成授权。请回到插件页重新登录。');
  }finally{if(waiting.get(t.name)===t)cancelLogin(t.name)}
}
async function refresh(r){
  if(refreshing.has(r.id))return refreshing.get(r.id);
  const job=(async()=>{
    if(memory.get(r.id)!==r)return;
    if(!r.tokens.refresh_token){expired.add(r.id);throw invalid()}
    try{
      const tokens=await refreshAuthorization(r.issuer,{metadata:r.metadata,clientInformation:r.client,
        refreshToken:r.tokens.refresh_token,resource:r.resource,fetchFn:limitedFetch(new URL(r.url).origin)});
      await store(r.id,{...r,tokens},()=>current(r.name,r.id,r.url)&&memory.get(r.id)===r);
    }catch(e){
      if(e?.errorCode==='invalid_grant'||e?.name==='InvalidGrantError')expired.add(r.id);
      throw new UserError('登录续期失败，请检查网络或重新授权。');
    }
  })();
  refreshing.set(r.id,job);
  try{await job}finally{refreshing.delete(r.id)}
}
// Only the configured MCP endpoint receives the bearer token. A 401 can
// refresh once, but a remote tool request can never open a login dialog.
export function authenticatedFetch(name,id,url){
  return async (input,opts={})=>{
    if(new URL(input).href!==url)throw invalid();
    const send=r=>{
      if(!current(name,id,url)||expired.has(id))throw invalid();
      const headers=new Headers(opts.headers);
      headers.set('Authorization','Bearer '+r.tokens.access_token);
      return fetch(url,{...opts,headers,redirect:'error'});
    };
    const r=await read(name,id,url);
    let response=await send(r);
    if(response.status===401){
      await response.body?.cancel();
      await refresh(r);
      response=await send(await read(name,id,url));
      if(response.status===401){await response.body?.cancel();expired.add(id);throw invalid()}
    }
    return response;
  };
}
