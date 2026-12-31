import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as toml } from 'smol-toml';
import { parse as jsonc } from 'jsonc-parser';
import { HUB, MAC, UserError, sha, config } from './config.mjs';

export const validName = s => typeof s === 'string' && /^[\p{L}\d_-][\p{L}\d_.-]{0,63}$/u.test(s)
  && !['constructor','prototype','__proto__'].includes(s);
const object = o => o && typeof o === 'object' && !Array.isArray(o);
function fail(message) { throw new UserError(message); }
function pairs(value, headers = false) {
  if (value === undefined) return {};
  if (!object(value)) fail('请检查请求头或环境变量格式。');
  const entries = Object.entries(value);
  for (const [k,v] of entries) {
    if (!(headers ? /^[\w-]+$/ : /^[a-z_]\w*$/i).test(k) || /^toolone_|^__proto__$|^constructor$/i.test(k)
      || (headers && /^(host|connection|transfer-encoding|content-length|cookie)$/i.test(k))
      || typeof v !== 'string' || /[\0\r\n]/.test(v)) fail('请求头或环境变量含不支持的字段。');
  }
  return Object.fromEntries(entries);
}
export function normalize(name, s) {
  if (!validName(name)) fail('插件名限 1–64 个中英文、数字、点、横线或下划线，不能以点开头或使用保留名。');
  if (!object(s)) fail('插件配置应为对象。');
  if(['local-text','local-clock'].includes(s.builtin) && !s.command && !s.url && !s.httpUrl) return {builtin:s.builtin};
  if (s.type && !['stdio','http','streamable-http','streamableHttp'].includes(s.type)) fail('仅支持 stdio 或 Streamable HTTP。');
  if (s.bearer_token_env_var || s.env_http_headers || s.env_vars?.length || s.oauth || s.inputs)
    fail('依赖原客户端的凭据或输入变量，请改用手动配置。');
  const url = s.url ?? s.httpUrl;
  if(s.browserOAuth!==undefined&&(typeof s.browserOAuth!=='boolean'||!url))fail('浏览器登录只适用于 HTTPS 插件。');
  let out;
  if (url) {
    if (s.command || s.type === 'stdio' || typeof url !== 'string') fail('请仅指定一种连接方式。');
    let u;
    try { u = new URL(url); } catch { fail('插件网址无效。'); }
    const local = ['localhost','127.0.0.1','[::1]'].includes(u.hostname);
    if (u.username || u.password || u.hash || !(u.protocol === 'https:' || (local && u.protocol === 'http:')))
      fail('请使用 HTTPS 或本机 HTTP 地址，不要在地址中填写用户名和密码。');
    if (local && [config().port,config().panelPort].includes(Number(u.port))) fail('不能把 ToolOne 自己加成插件。');
    out = { url: u.href, headers: pairs(s.headers ?? s.http_headers, true) };
    if(s.browserOAuth===true){
      if(u.protocol!=='https:'||u.search||Object.keys(out.headers).length)fail('浏览器登录请使用不带参数和请求头的 HTTPS 地址。');
      out.browserOAuth=true;
    }
  } else {
    if (!s.command?.trim?.() || /[\0\r\n]/.test(s.command) || (s.type && s.type !== 'stdio')) fail('缺少有效的启动程序。');
    const args = s.args ?? [];
    if (!Array.isArray(args) || args.some(a => typeof a !== 'string' || a.includes('\0'))) fail('args 必须是字符串数组。');
    if (s.cwd && (typeof s.cwd !== 'string' || !path.isAbsolute(s.cwd))) fail('请将 cwd 设为本机绝对目录。');
    const command = s.command.trim();
    if ([command,...args].some(a => path.resolve(s.cwd || HUB, a).toLowerCase() === path.join(HUB,'main.mjs').toLowerCase()))
      fail('不能把 ToolOne 自己加成插件。');
    out = {command,args,env:pairs(s.env),...(s.cwd && {cwd:s.cwd})};
  }
  if (/\$\{|\$\(|\{env:/.test(JSON.stringify(out))) fail('配置含其他客户端的动态变量，请手动配置。');
  if (JSON.stringify(out).length > 48000) fail('单个插件的配置过大。');
  return out;
}
export function describe(s) {
  if(s.builtin==='local-clock')return {kind:'stdio',about:'本机时间与时区换算 · 离线',secrets:0};
  if(s.builtin==='local-text')return {kind:'stdio',about:'内置文本工具 · 无需另外下载',secrets:0};
  if (s.url) return {kind:'HTTP', about:new URL(s.url).origin, secrets:Object.keys(s.headers || {}).length};
  const exe=path.basename(s.command);
  const pkg = /^(npx|uvx)(\.cmd|\.exe)?$/i.test(exe) && s.args.find(a => /^@?[\w.-]+(\/[\w.-]+)?(@[\d.]+)?$/.test(a));
  const script=s.args.find(a=>/^[^?&#\r\n]+\.(m?js|cjs|py|ps1|sh)$/i.test(a));
  const hint=pkg || (script && path.basename(script));
  return {kind:'stdio',about:exe+(hint?' · '+hint:'')+' · '+s.args.length+' 个参数',secrets:Object.keys(s.env).length};
}
export function readManual(text) {
  let j;
  try { j=JSON.parse(text.replace(/^\uFEFF/,'')); } catch { fail('内容不是有效的 JSON。'); }
  const m=j?.mcpServers ?? j?.servers ?? j?.externalMcpServers ?? j;
  if (!object(m) || !Object.keys(m).length) fail('没有找到 MCP 服务配置。');
  return Object.entries(m).map(([n,v])=>[n,normalize(n,v)]);
}
// Scan fixed client config locations only. Never follow commands, download packages or return settings to the panel.
export function scan({home=os.homedir(),app=MAC?path.join(home,'Library/Application Support'):process.platform==='linux'?(process.env.XDG_CONFIG_HOME||path.join(home,'.config')):process.env.APPDATA || home}={}) {
  const candidates=[
    ['Claude 桌面版',app,'Claude/claude_desktop_config.json'],
    ['Claude Code',home,'.claude.json'],['Cursor',home,'.cursor/mcp.json'],
    ['VS Code',app,'Code/User/mcp.json'],['VS Code Insiders',app,'Code - Insiders/User/mcp.json'],
    ['Gemini CLI',home,'.gemini/settings.json'],['Antigravity',home,'.gemini/antigravity/mcp_config.json'],
    ['Antigravity 旧版',home,'.gemini/config/mcp_config.json'],['Windsurf',home,'.codeium/windsurf/mcp_config.json'],
    ['Codex',home,'.codex/config.toml']
  ];
  if(process.platform==='win32') candidates.push(['Claude 商店版',home,'AppData/Local/Packages/Claude_pzs8sxrjxfjjc/LocalCache/Roaming/Claude/claude_desktop_config.json']);
  const found=[],sources=[],settings=new Map(),extensions=[];
  const extension=(from,id,enabled)=>{
    if(extensions.length>=200 || typeof id!=='string')return;
    const name=id.split('@')[0];
    if(validName(name))extensions.push({name,from,disabled:!enabled,kind:'客户端扩展',
      problem:'这是原客户端登记的扩展，未提供可独立导入的 MCP 配置。ToolOne 不能运行或修改它。若作者提供独立 MCP 服务，可手动添加。'});
  };
  const installed=path.join(home,'.claude','plugins','installed_plugins.json');
  try {
    if(fs.statSync(installed).size<4000000)
      for(const id of Object.keys(JSON.parse(fs.readFileSync(installed,'utf8')).plugins||{}))extension('Claude Code 扩展',id,true);
  } catch {}
  for(const [from,base,rel] of candidates) {
    const file=path.join(base,rel);
    const source={from,count:0,status:'未找到配置'};
    sources.push(source);
    try {
      const stat=fs.statSync(file,{throwIfNoEntry:false});
      if (!stat) continue;
      if (!stat.isFile() || stat.size>8*1024*1024) {source.status='非普通文件或超过 8 MB';continue;}
      const raw=fs.readFileSync(file,'utf8').replace(/^\uFEFF/,'');
      if(!raw.trim()){source.status='配置为空';continue}
      const errors=[];
      const j=rel.endsWith('.toml')?toml(raw):jsonc(raw,errors,{allowTrailingComma:true});
      if(errors.length || !object(j)) throw Error();
      if(from==='Codex')for(const [id,ext] of Object.entries(j.plugins||{})) extension('Codex 扩展',id,ext?.enabled!==false);
      const group=j.mcpServers ?? j.servers ?? j.mcp_servers ?? {};
      if(!object(group)) throw Error();
      source.status='已检查';
      for(const [n,s] of Object.entries(group)){
        if(source.count>=100){source.status='仅显示前 100 项';break;}
        source.count++;
        const name=validName(n)?n:'名称不受支持';
        try {
          const setting=normalize(n,s);
          const id=sha(JSON.stringify([from,n,setting]));
          settings.set(id,setting);
          found.push({name,from,id,...describe(setting),disabled:s.enabled===false||s.disabled===true});
        } catch(e) {
          found.push({name,from,problem:e instanceof UserError?e.message:'需手动配置'});
        }
      }
    } catch {source.status='无法读取或解析';}
  }
  return {found,sources,settings,extensions};
}
