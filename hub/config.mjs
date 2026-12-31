import { ai } from './ai-language.mjs';
// Settings and small shared helpers. The settings file is re-read when it
// changes, so a stdio instance follows switches made in the control panel.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {makeVault} from './vault.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath } from 'node:url';

export const VERSION = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
export const WIN = process.platform === 'win32', MAC = process.platform === 'darwin';
export const LINUX = process.platform === 'linux';
export const SERVER = LINUX || process.argv.includes('--headless-server');
export const FORWARD_PORT = SERVER ? Number(process.env.TOOLONE_FORWARD_PORT || 38811) : null;
export const DEFAULT_SHELL = WIN ? 'powershell' : 'bash';
export const HUB = path.dirname(fileURLToPath(import.meta.url));
export const HOME = path.dirname(HUB);
if (process.env.TOOLONE_DATA && !path.isAbsolute(process.env.TOOLONE_DATA)) throw new Error('TOOLONE_DATA 必须是绝对路径。');
const dataPath = process.env.TOOLONE_DATA ? path.resolve(process.env.TOOLONE_DATA) : path.join(HOME, 'data', 'hub');
export const DATA = fs.existsSync(dataPath) ? fs.realpathSync.native(dataPath) : dataPath;
export const SAMPLE = path.join(HOME, 'workspace');
export const MODES = { readonly: '只读', careful: '谨慎', auto: '自动', full: '完全放行' };
// File tools are always there. Everything else can be switched off.
export const GROUPS = {
  command: ['命令和终端', '运行命令、脚本、常驻终端、并行检查'],
  git: ['Git 操作', '提交、拉取、推送、切换分支'],
  system: ['系统信息', '磁盘、进程、端口、已装工具、文件夹大小'],
  agents: ['派活给本机助手', '让 Claude Code、Codex 等在后台做大任务'],
  browser: ['控制浏览器', '打开网页、点击、填表、看报错，使用单独的浏览器资料'],
  desktop: ['控制桌面', '看屏幕、点按钮、打字、识别屏幕文字'],
  plugins: ['外部插件', '使用你添加的其他 MCP 服务']
};

/** An error whose message is written for the model and the user. */
export class UserError extends Error {}

const FILE = path.join(DATA, 'config.json');
const DEFAULTS = {
  aiLanguage: 'en', mode: 'readonly', paused: false, allFiles: false, unlocked: false, mask: true, confirmFiles: false, roots: [SAMPLE],
  groups: { command: true, git: true, system: true, agents: false, browser: false, desktop: false, plugins: false },
  newMode: 'inherit', exitOnClose: false, popup: true, awake: true, origins: [], agents: {}, plugins: {},
  port: 28810, panelPort: 28811, rootBindings: [], pathMappings: [],
  tunnel: { kind: 'none', customUrl: '', name: '', auto: false }
};
let cache, stamp, loadedEpoch, diskPlugins={}, migration=0;
export const vault=makeVault({dir:DATA,home:HOME,atomic:writeAtomic,Failure:UserError});
function protectPlugin(p){return p&&typeof p==='object'&&!['local-clock','local-text'].includes(p.builtin)}
function unlockedPlugins(raw){
  diskPlugins=raw;migration=0;
  const out={};
  for(const [name,p] of Object.entries(raw)){
    if(!protectPlugin(p)){out[name]=p;continue}
    if(!p.sealed)migration++;
    if(!vault.state().unlocked){
      out[name]={vaultLocked:true,rev:p.rev};continue;
    }
    if(!p.sealed){out[name]=p;continue}
    try{out[name]=vault.open('plugin/'+name,p.sealed)}
    catch{out[name]={vaultLocked:true,damaged:true,rev:p.rev}}
  }
  return out;
}
export function vaultSummary(){
  const c=base();
  return {...vault.state(),migration,protectedCount:Object.values(diskPlugins).filter(p=>p?.sealed).length,
    damaged:Object.values(c.plugins).filter(p=>p?.damaged).length};
}
export function migrateCredentials(){
  base();
  if(migration&&!vault.state().initialized&&!vault.state().problem&&vault.state().kind!=='password')vault.requireKey();
  base();
  if(migration&&vault.state().unlocked)saveConfig({});
}

export function writeAtomic(file, data, beforeReplace) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = path.join(path.dirname(file), '.' + crypto.randomUUID() + '.tmp');
  const mode = !WIN && fs.statSync(file, { throwIfNoEntry: false })?.mode;
  fs.writeFileSync(temp, data, { flag: 'wx', mode: mode ? mode & 0o777 : 0o600 });
  try { renameRetry(temp, file, beforeReplace); }
  catch (e) { fs.rmSync(temp, { force: true }); throw e; }
}

// Antivirus and indexers briefly hold files open on Windows.
export function renameRetry(from, to, beforeReplace) {
  for (let i = 0; ; i++) {
    beforeReplace?.();
    try { return fs.renameSync(from, to); }
    catch (e) {
      if (i >= 6 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * 2 ** i);
    }
  }
}

function base() {
  let now = 0;
  // Rapid saves can share an mtime on Windows. Track atomic replacements
  // and in-place edits without rounding timestamps or 64-bit file IDs.
  try {
    const s=fs.statSync(FILE,{bigint:true});
    now=[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':');
  } catch {}
  if (cache && stamp === now && loadedEpoch===vault.epoch()) return cache;
  let saved = {};
  if (now) {
    // A damaged file must never fall back to a more permissive setup.
    try { saved = JSON.parse(fs.readFileSync(FILE, 'utf8').replace(/^\uFEFF/, ''));
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('config'); }
    catch { saved = { mode: 'readonly' }; console.error('[toolone] config.json 无法解析，已按只读模式启动。'); }
  }
  const map = v => v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  // Discard retired panel options without removing unrelated settings from other versions.
  for (const key of Object.keys(saved)) {
    if (key.startsWith('panel') && !Object.hasOwn(DEFAULTS, key)) delete saved[key];
  }
  const c = { ...DEFAULTS, ...saved, tunnel: { ...DEFAULTS.tunnel, ...map(saved.tunnel) }, agents: map(saved.agents), plugins: map(saved.plugins) };
  // Preserve the original language for installations that predate this setting.
  if (now && !['en', 'zh'].includes(saved.aiLanguage)) c.aiLanguage = 'zh';
  const g = { ...DEFAULTS.groups, ...map(saved.groups) };
  if (!WIN || SERVER) g.desktop = false;
  if (SERVER) {
    c.exitOnClose = c.popup = c.awake = false;
  }
  c.groups = Object.fromEntries(Object.keys(GROUPS).map(k => [k, g[k] === true]));
  if (!Object.hasOwn(MODES, c.mode)) c.mode = 'readonly';
  c.allFiles = c.allFiles === true;
  c.unlocked = c.unlocked === true;
  c.mask = c.mask !== false;
  if (!Array.isArray(c.origins)) c.origins = [];
  if (!Array.isArray(c.roots)) c.roots = [];
  c.roots = c.roots.map(r => r === './workspace' ? SAMPLE : r).filter(r => typeof r === 'string' && path.isAbsolute(r));
  if (!Array.isArray(c.rootBindings)) c.rootBindings = [];
  if (!Array.isArray(c.pathMappings)) c.pathMappings = [];
  c.plugins=unlockedPlugins(c.plugins);
  cache = c; stamp = now;loadedEpoch=vault.epoch();
  return c;
}

/** Which connected assistant the current call belongs to: { name, grant, perm() }. */
export const scope = new AsyncLocalStorage();
const RANK = Object.keys(MODES);
function allowedRoot(root, parent) {
  const suffix = path.relative(parent, root);
  return suffix !== '..' && !suffix.startsWith('..' + path.sep) && !path.isAbsolute(suffix);
}
/** One assistant's limits. They can only tighten the settings that apply to everyone. */
export function narrow(c, p) {
  if (!p) return { ...c, mode: 'readonly', paused: true, revoked: true }; // Access was revoked meanwhile.
  const out = { ...c, mode: RANK[Math.min(RANK.indexOf(c.mode), Object.hasOwn(MODES, p.mode ?? '') ? RANK.indexOf(p.mode) : 9)],
    groups: Object.fromEntries(Object.entries(c.groups).map(([k, on]) => [k, on && p.groups?.[k] !== false])), held: !!p.paused };
  // Commands, browsers and the desktop cannot be kept inside a folder, so a
  // folder limit leaves the file tools only.
  return Array.isArray(p.roots) ? { ...out, folderOnly: true,
    roots: p.roots.filter(r => typeof r === 'string' && path.isAbsolute(r) && (c.allFiles || c.roots.some(parent => allowedRoot(r, parent)))), allFiles: false, unlocked: false, groups: Object.fromEntries(Object.keys(GROUPS).map(k => [k, false])) } : out;
}
/** Settings for the current call, including the limits of the assistant making it. */
export function config() {
  const s = scope.getStore();
  return s?.perm ? narrow(base(), s.perm()) : base();
}

export function permissionKey(c = config()) {
  return JSON.stringify([c.revoked, c.paused, c.held, c.mode, c.folderOnly, c.roots, c.allFiles,
    c.unlocked, c.groups, c.pathMappings, c.rootBindings, c.mask, c.confirmFiles, vault.epoch(), Object.entries(c.plugins).map(([id,s])=>[id,s?.rev])]);
}

// These roots are only used to redact text, never to determine authorization.
export const configuredRoots = () => base().roots;

export function saveConfig(patch) {
  const next = { ...base(), ...patch };
  if (patch.roots) next.rootBindings = next.rootBindings.filter(binding => next.roots.includes(binding?.root));
  next.roots = next.roots.map(r => r === SAMPLE ? './workspace' : r);
  const plugins=Object.fromEntries(Object.entries(next.plugins).map(([name,p])=>{
    if(!protectPlugin(p))return [name,p];
    if(p.vaultLocked){
      if(!Object.hasOwn(diskPlugins,name))throw new UserError('凭据已锁定。');
      return [name,diskPlugins[name]];
    }
    if(p===cache.plugins[name]&&diskPlugins[name]?.sealed)return [name,diskPlugins[name]];
    return [name,{rev:p.rev,sealed:vault.seal('plugin/'+name,p)}];
  }));
  writeAtomic(FILE, JSON.stringify({...next,plugins}, null, 2));
  cache = undefined;
  return base();
}

export const MASK = '[已遮盖密钥]';
export const EN_MASK = '[ToolOne:key]';
export const secretMask = () => ai(MASK, EN_MASK);
/** Hide credentials in text for assistants, unless the user switched that off. */
export const mask = text => base().mask ? hide(text) : text;
/** Hide common credential formats. Best effort. */
export function hide(text, preserveOffsets = false) {
  // Paged output uses absolute UTF-16 offsets even when credentials are hidden.
  const marker = secretMask();
  const redact = value => preserveOffsets === true
    ? value.length < marker.length ? '•'.repeat(value.length) : marker.padEnd(value.length, '•')
    : marker;
  const keepPrefix = (match, prefix) => prefix + redact(match.slice(prefix.length));
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, redact)
    .replace(/\b(?:tok1_|tos1_|sk-(?:ant-|proj-)?|gh[pousr]_|github_pat_|glpat-|xox[abpr]-|npm_|hf_|AIza|AKIA)[A-Za-z0-9_-]{16,}/g, redact)
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, redact)
    // Settings files such as "api_token": "...". Source code rarely quotes both sides.
    .replace(/("[\w.-]*(?:token|secret|password|passwd|api_?key|private_?key|secretpath)"\s*:\s*")[^"\s]{16,}(?=")/gi, keepPrefix)
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{20,}/gi, keepPrefix);
}

export const sha = data => crypto.createHash('sha256').update(data).digest('hex');
