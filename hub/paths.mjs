import { ai } from './ai-language.mjs';
// Path rules for the file tools. Commands are NOT confined by these rules.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { config, configuredRoots, scope, WIN, MAC, HOME, SAMPLE, DATA, UserError, mask, secretMask } from './config.mjs';

const fold = p => {
  const value = path.normalize(p).replace(WIN ? /[\\/]+$/ : /\/+$/, '');
  return WIN ? value.toLowerCase() : value;
};
/** True when child is parent or lies below it. */
export function within(child, parent) {
  const c = fold(child), p = fold(parent);
  return c === p || c.startsWith(p + path.sep);
}

const RESERVED = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;
const SECRET = [
  /\/library\/(?:keychains|cookies|safari|mail|messages|application support\/(?:google\/chrome|microsoft edge|bravesoftware|chromium|firefox|arc|com\.apple\.tcc))(\/|$)/,
  /\/(?:\.config\/configstore|\.local\/share\/keyrings)(\/|$)/,
  /(^|\/)\.(?:ssh|aws|gnupg|azure|kube|cloudflared|password-store)(\/|$)/,
  /(^|\/)\.config\/(?:gcloud|gh)(\/|$)/,
  /(^|\/)\.docker\/config\.json$/,
  /(^|\/)(?:\.git-credentials|\.netrc|_netrc|\.npmrc|\.pypirc|\.pgpass|\.claude\.json|\.credentials\.json|oauth_creds\.json)$/,
  /(^|\/)\.codex\/auth\.json$/,
  /(^|\/)\.env(?:\.(?!example$|sample$|template$)[^/]*)?$/,
  /(^|\/)id_(?:rsa|dsa|ecdsa|ed25519)[^/]*$/,
  /\.(?:pem|key|pfx|p12|kdbx|ppk)$/,
  /(^|\/)(?:google\/chrome|microsoft\/edge|bravesoftware\/brave-browser|chromium)[^/]*\/user data(\/|$)/,
  /(^|\/)mozilla\/firefox(\/|$)/,
  /(^|\/)microsoft\/(?:credentials|protect|vault|crypto)(\/|$)/
];

const HOMEDIR = os.homedir();
const SYSTEM = WIN ? [process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData].filter(Boolean) : ['/System','/Library','/Applications','/bin','/sbin','/usr','/etc','/private/etc','/private/var/db','/dev','/opt'];
if (process.platform==='linux') SYSTEM.push('/proc','/sys','/run','/boot');
const PERSONAL = ['', 'Desktop', 'Documents', 'Downloads', 'Pictures', 'Videos', 'Music', 'Movies', 'Library', 'AppData', 'AppData/Local', 'AppData/Roaming', 'OneDrive'].map(n => path.join(HOMEDIR, n));
// Files here run by themselves at sign-in or when a program starts.
const AUTORUN = /\/start menu\/programs\/startup(\/|$)|\/(?:windows)?powershell\/[^/]*profile\.ps1$|^[^:]*:\/users\/[^/]+\/(?:\.bashrc|\.bash_profile|\.profile|\.gitconfig|\.claude\/settings[^/]*\.json)$/;

/** Top-level folders that must never be moved or deleted as a whole. */
const protectedPath = (child, parent) => within(child, parent) || (MAC && within(child.toLowerCase(), parent.toLowerCase()));
export const vital = abs => path.parse(abs).root === abs || [...SYSTEM, ...PERSONAL, HOME, DATA].some(p => protectedPath(p, abs));
/** Folders a whole-drive search leaves out unless they are asked for. */
export const noisy = abs => [...SYSTEM, path.join(HOMEDIR, 'AppData')].some(p => fold(p) === fold(abs));

/** Reason this location is off limits, or '' when it is fine. */
export function blocked(abs, write = false) {
  if(process.env.TOOLONE_VAULT_KEY_FILE&&fold(path.resolve(abs))===fold(path.resolve(process.env.TOOLONE_VAULT_KEY_FILE)))return ai('凭据密钥文件不可访问', 'Credential key files are inaccessible');
  if (protectedPath(abs, DATA) || (protectedPath(abs, HOME) && !within(abs, SAMPLE)))
    return ai('ToolOne 自身的程序和数据', 'ToolOne program files and data');
  if(process.platform==='linux' && /^\/(proc|sys|dev|run)(\/|$)/.test(abs))return ai('系统运行时目录', 'System runtime directory');
  if (config().unlocked) return ''; // The user opened the protected places.
  const p = fold(abs).toLowerCase().replaceAll('\\', '/');
  if (SECRET.some(r => r.test(p))) return ai('可能存放密钥或登录凭据的位置', 'Potential secret or credential location');
  if(process.platform==='linux' && (/^\/etc\/(?:shadow|gshadow|ssh\/ssh_host_.*_key|ssl\/private)(?:$|\/)/.test(p) ||
    /\/\.config\/(?:google-chrome|chromium|microsoft-edge)(?:$|\/)/.test(p)))return ai('可能存放密钥或登录凭据的位置', 'Potential secret or credential location');
  if(process.platform==='linux' && write && /\/\.config\/(?:systemd|autostart)(?:$|\/)/.test(p))return ai('会自动运行的启动位置，只能读取', 'Automatic startup location, read-only');
  if (write && /(^|\/)\.git(\/|$)/.test(p)) return ai('Git 内部数据（请用 git 命令）', 'Git internal data (use Git commands)');
  if (write && SYSTEM.some(s => protectedPath(abs, s))) return ai('系统或程序目录，只能读取', 'System or program directory, read-only');
  if (write && !WIN && (/\/library\/(?:launchagents|launchdaemons)(\/|$)/.test(p) || /\/(?:\.zshrc|\.zprofile|\.zshenv|\.zlogin|\.bashrc|\.bash_profile|\.profile|\.gitconfig|\.claude\/settings[^/]*\.json)$/.test(p))) return ai('会自动运行的启动位置，只能读取', 'Automatic startup location, read-only');
  if (write && AUTORUN.test(p)) return ai('会自动运行的启动位置，只能读取', 'Automatic startup location, read-only');
  return '';
}

/** Validate a folder the user wants to share. Returns its real path. */
export function checkRoot(folder) {
  if (typeof folder !== 'string' || !path.isAbsolute(folder) || /^[\\/]{2}/.test(folder))
    throw new UserError(ai('请选择本机磁盘上的文件夹。', 'Choose a local directory.'));
  let real;
  try { real = fs.realpathSync.native(folder); } catch { throw new UserError(ai('文件夹不存在或无法访问：', 'Directory missing or inaccessible: ') + folder); }
  if (/^[\\/]{2}/.test(real) || !fs.statSync(real).isDirectory()) throw new UserError(ai('请选择本机磁盘上的文件夹。', 'Choose a local directory.'));
  const home = os.homedir();
  const system = [...SYSTEM, path.join(home, MAC ? 'Library' : 'AppData')];
  const { unlocked } = config();
  if (!unlocked && system.some(s => within(real, s) && !within(real, os.tmpdir())))
    throw new UserError(ai('不能共享系统或程序目录。', 'Cannot share system or program directories.'));
  if (!unlocked && (within(home, real) || (process.env.SystemRoot && within(process.env.SystemRoot, real))))
    throw new UserError(ai('范围太大。请选择具体的项目文件夹，不要选整个系统盘或用户目录。', 'Select a specific project folder, excluding entire system drives and home directories.'));
  const why = blocked(real);
  if (why) throw new UserError(ai('不能共享：', 'Cannot share: ') + why + ai('。', '.'));
  return real;
}

function realRoots() {
  const out = [];
  for (const r of config().roots) try {
    const real = fs.realpathSync.native(r);
    // A shared folder replaced by a link must be approved again.
    if (fold(r) === fold(real) && !blocked(real) && fs.statSync(real).isDirectory()) out.push(real);
  } catch {}
  if (!out.length && config().allFiles) out.push(HOMEDIR);
  if (!out.length) throw new UserError(ai('还没有可用的共享文件夹。请在 ToolOne 控制面板里添加。', 'No shared folders available. Add one in the ToolOne panel.'));
  return out;
}
export { realRoots as roots };

const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/u;
const NO_LOCATION = '位置不可用', EN_NO_LOCATION = 'Location unavailable';
export const unavailableLabel = () => ai(NO_LOCATION, EN_NO_LOCATION);
const ALIAS_PREFIX = 'toolone-root://';
const ALIAS_ID = /^[a-f0-9]{32}$/;
const RULE_ID = /^[a-z0-9_-]{1,48}$/i;
const aliasKey = crypto.randomBytes(32);
const pendingRootIds = new Map();
const pathError = (code, message) => Object.assign(new UserError(message), { code });
const unavailable = () => pathError('PATH_NOT_AVAILABLE', ai('该位置不可用，请重新查询已授权的共享目录。', 'Location unavailable. Check the authorized shared folders again.'));
const invalidWindowsSegment = segment => RESERVED.test(segment) || /[<>:"|?*]/.test(segment) || /[. ]$/.test(segment);

function checkInput(input) {
  if (typeof input !== 'string' || !input.trim()) throw new UserError(ai('缺少路径。', 'Missing path.'));
  if (INVISIBLE.test(input)) throw new UserError(ai('路径含有不可见字符。', 'Path contains invisible characters.'));
  if (/^[\\/]{2}/.test(input)) throw new UserError(ai('不支持网络路径或设备路径。', 'Network and device paths are unsupported.'));
  if (/^[a-z]:(?![\\/])/i.test(input)) throw new UserError(ai('请写完整路径，或使用相对路径。', 'Specify a full or relative path.'));
}

function checkedAbsolute(full, { write = false, noLink = false, anywhere = false, boundary } = {}, rootList) {
  checkInput(full);
  if (WIN) {
    const tail = full.slice(path.parse(full).root.length);
    if (tail.split(/[\\/]/).some(segment => segment && invalidWindowsSegment(segment)))
      throw new UserError(ai('文件名在 Windows 上无效。', 'Invalid Windows filename.'));
  }
  let base = full;
  const rest = [];
  for (;;) {
    let info;
    try { info = fs.lstatSync(base); }
    catch (e) {
      if (!['ENOENT', 'ENOTDIR'].includes(e.code)) throw new UserError(ai('无法访问路径：', 'Cannot access path: ') + e.code);
    }
    if (info) {
      if (noLink && base === full && info.isSymbolicLink()) throw new UserError(ai('这是一个链接，出于安全不做移动、复制或删除。', 'Links cannot be moved, copied or deleted for safety.'));
      break;
    }
    const up = path.dirname(base);
    if (up === base) throw new UserError(ai('磁盘不存在。', 'Drive does not exist.'));
    rest.unshift(path.basename(base));
    base = up;
  }
  let real;
  try { real = path.join(fs.realpathSync.native(base), ...rest); }
  catch { throw new UserError(ai('路径经过失效的链接。', 'Path crosses a broken link.')); }
  if (/^[\\/]{2}/.test(real)) throw new UserError(ai('不支持网络路径，包括映射成盘符的网络驱动器。', 'Network paths including mapped drives are unsupported.'));
  const c = config();
  if (c.revoked || c.held || c.paused && scope.getStore()?.perm) throw unavailable();
  if (boundary && !within(real, boundary)) throw unavailable();
  const allowed = (anywhere && !c.folderOnly) || c.allFiles && !c.folderOnly;
  if (!allowed && !(rootList ?? realRoots()).some(root => within(real, root)))
    throw pathError('PATH_NOT_AVAILABLE', c.folderOnly ? ai('路径不在共享文件夹内。请用户检查此连接的授权范围。', 'Path outside shared folders. Ask the user to check this connection\'s permissions.')
      : ai('路径不在共享文件夹内。请在 ToolOne 控制面板添加所需文件夹，或打开“全部文件”。', 'Path outside shared folders. Add the folder in the ToolOne panel or enable access to all files.'));
  const why = blocked(real, write);
  if (why) throw pathError('PATH_PROTECTED', ai('已拦截：', 'Blocked: ') + why + ai('。', '.'));
  return real;
}

/** Recheck a canonical local path from an operation, a backup or a receipt. */
export function resolveLocal(abs, options = {}) {
  checkInput(abs);
  if (!path.isAbsolute(abs)) throw new UserError(ai('内部路径必须是完整的本机路径。', 'Internal paths must be absolute local paths.'));
  return checkedAbsolute(path.resolve(abs), options);
}

/** The IDs stored in local mappings are separate from labels shown over MCP. */
function validRootBindings(c) {
  const bindings = c.rootBindings.filter(binding => binding && typeof binding.root === 'string' && ALIAS_ID.test(binding.id));
  return bindings.filter(({ root, id }) => bindings.filter(other => fold(other.root) === fold(root) || other.id === id).length === 1);
}

export function mappingRoots() {
  const c = config(), bindings = validRootBindings(c);
  const current = new Set(c.roots.map(fold));
  for (const key of pendingRootIds.keys()) if (!current.has(key)) pendingRootIds.delete(key);
  const referenced = new Set(c.pathMappings.map(rule => rule?.targetRootId));
  const used = new Set([...bindings.map(x => x.id), ...pendingRootIds.values(), ...referenced]);
  return [...new Map(c.roots.map(root => [fold(root), root])).values()].map(root => {
    const key = fold(root);
    const saved = bindings.find(binding => fold(binding.root) === key)?.id;
    const pending = pendingRootIds.get(key);
    if (saved || referenced.has(pending)) pendingRootIds.delete(key);
    let id = saved ?? pendingRootIds.get(key);
    if (!id) {
      do { id = crypto.randomBytes(16).toString('hex'); } while (used.has(id));
      used.add(id);
      pendingRootIds.set(key, id);
    }
    let ok = false;
    try { ok = fold(fs.realpathSync.native(root)) === fold(root) && fs.statSync(root).isDirectory() && !blocked(root); } catch {}
    return { root, id, ok };
  });
}

function sourcePath(input, style) {
  if (typeof input !== 'string' || INVISIBLE.test(input) || /^[\\/]{2}/.test(input)) return null;
  const win = style === 'win32';
  if (win ? !/^[a-z]:[\\/]/i.test(input) || !path.win32.isAbsolute(input) : !path.posix.isAbsolute(input)) return null;
  const segments = input.slice(win ? 3 : 1).split(win ? /[\\/]/ : '/');
  if (!segments.at(-1)) segments.pop();
  const drive = win ? input.slice(0, 2).toLowerCase() : '';
  const parts = win ? segments.map(segment => segment.toLowerCase()) : segments;
  const valid = segments.every(segment => segment && segment !== '.' && segment !== '..' && (win ? !invalidWindowsSegment(segment) : !segment.includes('\\')));
  return { drive, segments, parts, valid };
}

function mappingPrefix(rule) {
  const style = rule?.sourceStyle;
  if (!['win32', 'posix'].includes(style)) return null;
  const p = sourcePath(rule.sourcePrefix, style);
  if (!p?.valid || !p.parts.length || rule.sourcePrefix.length > 1000 || /\$(?:\w+|\{[^}]+\})|%[a-z_][\w]*%/i.test(rule.sourcePrefix)) return null;
  return p;
}

function targetDirectory(rule, binding) {
  if (!binding || typeof rule.targetSubdir !== 'string' || rule.targetSubdir.length > 1000) throw unavailable();
  const parts = rule.targetSubdir ? rule.targetSubdir.split(WIN ? /[\\/]/ : '/') : [];
  if (parts.some(p => !p || p === '.' || p === '..' || INVISIBLE.test(p) || (WIN ? invalidWindowsSegment(p) : p.includes('\\'))))
    throw unavailable();
  // Follow neither a replaced shared root nor a replaced target directory.
  const root = binding.root;
  const lexical = path.join(root, ...parts);
  let base, real;
  try {
    base = fs.realpathSync.native(root);
    real = fs.realpathSync.native(lexical);
    if (fold(base) !== fold(root) || fold(real) !== fold(lexical) || !fs.statSync(real).isDirectory()) throw unavailable();
  } catch { throw unavailable(); }
  if (blocked(real)) throw unavailable();
  return real;
}

function matchMapping(input, style, rules) {
  const source = sourcePath(input, style);
  if (!source) return null;
  const startsWith = (prefix, parts) => prefix.drive === source.drive && prefix.parts.every((segment, i) => segment === parts[i]);
  const candidates = rules.flatMap(rule => {
    const prefix = rule?.sourceStyle === style && mappingPrefix(rule);
    return prefix && startsWith(prefix, source.parts) ? [{ rule, prefix }] : [];
  }).sort((a, b) => b.prefix.parts.length - a.prefix.parts.length);
  const match = candidates[0];
  if (!source.valid) {
    const normalized = sourcePath((style === 'win32' ? path.win32 : path.posix).normalize(input), style);
    if (match || rules.some(rule => {
      const prefix = rule?.sourceStyle === style && mappingPrefix(rule);
      return prefix && normalized && startsWith(prefix, normalized.parts);
    })) throw pathError('PATH_NOT_AVAILABLE', ai('映射路径含有无效分隔段。', 'Invalid segment in mapped path.'));
    return null;
  }
  if (!match) return null;
  if (candidates[1]?.prefix.parts.length === match.prefix.parts.length) throw unavailable();
  return { rule: match.rule, rest: source.segments.slice(match.prefix.parts.length) };
}

function applyMapping(match, rootList, options, bindings = validRootBindings(config())) {
  const binding = bindings.find(item => item.id === match.rule.targetRootId);
  const base = targetDirectory(match.rule, binding);
  // Mapping targets must still belong to a configured root. allFiles cannot
  // reactivate a removed root or let the mapped suffix leave its directory.
  if (!configuredRoots().some(root => fold(root) === fold(binding.root))) throw unavailable();
  if (!rootList.some(root => within(base, root) || within(root, base))) throw unavailable();
  const real = checkedAbsolute(path.join(base, ...match.rest), { ...options, boundary: base, anywhere: false }, rootList);
  if (!rootList.some(root => within(real, root))) throw unavailable();
  if (options?.boundary && !within(real, options.boundary)) throw unavailable();
  return real;
}

export function validateMappings(rules, descriptors = mappingRoots(), requiredId) {
  if (!Array.isArray(rules) || rules.length > 32) throw new UserError('最多保存 32 条路径映射。');
  const ids = new Set(), prefixes = new Set();
  return rules.map((rule, i) => {
    const fail = message => { throw new UserError('第 ' + (i + 1) + ' 条映射：' + message); };
    if (typeof rule?.id !== 'string' || !RULE_ID.test(rule.id) || ids.has(rule.id)) fail('标识无效或重复。');
    const prefix = mappingPrefix(rule);
    if (!prefix) fail('来源目录必须是所选系统的完整路径，且不能是磁盘根目录。');
    const key = JSON.stringify([rule.sourceStyle, prefix.drive, prefix.parts]);
    if (prefixes.has(key)) fail('来源目录重复。');
    if (typeof rule.targetRootId !== 'string' || !ALIAS_ID.test(rule.targetRootId) || typeof rule.targetSubdir !== 'string')
      fail('请选择目标共享目录。');
    const clean = { id: rule.id, sourceStyle: rule.sourceStyle, sourcePrefix: rule.sourcePrefix, targetRootId: rule.targetRootId, targetSubdir: rule.targetSubdir };
    if (requiredId === undefined || clean.id === requiredId) {
      try { targetDirectory(clean, descriptors.find(binding => binding.id === clean.targetRootId && binding.ok)); }
      catch { fail('目标必须是共享目录中已存在的文件夹，且路径不能经过链接。'); }
    }
    ids.add(clean.id);
    prefixes.add(key);
    return clean;
  });
}

export function mappingStatus(descriptors = mappingRoots()) {
  return config().pathMappings.flatMap(rule => {
    if (!rule || typeof rule.id !== 'string') return [];
    let destination;
    try {
      destination = targetDirectory(rule, descriptors.find(binding => binding.id === rule.targetRootId && binding.ok));
      if (!mappingPrefix(rule)) destination = undefined;
    } catch {}
    return [{ ...rule, destination, ok: !!destination }];
  });
}

export function testMapping(input, rules, descriptors = mappingRoots()) {
  checkInput(input);
  const style = /^[a-z]:[\\/]/i.test(input) ? 'win32' : 'posix';
  const match = matchMapping(input, style, rules);
  if (!match) throw pathError('PATH_MAPPING_MISSING', '没有匹配的路径映射。');
  return { id: match.rule.id, destination: applyMapping(match, realRoots(), {}, descriptors) };
}

/** Capture labels for the existing authorization snapshot of a search worker. */
export function pathLabels(rootList = realRoots()) {
  const c = config(), owner = scope.getStore();
  const context = JSON.stringify([owner?.grant || owner?.name || '', c.mode, c.folderOnly === true, c.allFiles, c.unlocked, rootList.map(fold)]);
  return { roots: rootList, aliases: rootList.map(root => crypto.createHmac('sha256', aliasKey).update(context + '\n' + fold(root)).digest('hex').slice(0, 32)) };
}

function parseAlias(input, rootList) {
  const match = /^toolone-root:\/\/([a-f0-9]{32})(?:\/([^?#]*))?$/.exec(input);
  if (!match) throw unavailable();
  const index = pathLabels(rootList).aliases.indexOf(match[1]);
  if (index < 0) throw unavailable();
  let segments;
  try { segments = match[2] === undefined ? [] : match[2].split('/').map(segment => decodeURIComponent(segment)); }
  catch { throw unavailable(); }
  if (segments.some(s => !s || s === '.' || s === '..' || /[\\/]/.test(s) || INVISIBLE.test(s) ||
      /%(?:25)*(?:2f|5c)/i.test(s) || /^(?:\.|%(?:25)*2e){1,2}$/i.test(s) || (WIN && invalidWindowsSegment(s)))) throw unavailable();
  return { full: path.join(rootList[index], ...segments), boundary: rootList[index] };
}

/** Resolve external input once, then apply the local path and permission rules. */
export function resolve(input, options = {}) {
  checkInput(input);
  if (input === NO_LOCATION || input === EN_NO_LOCATION) throw unavailable();
  if (/^toolone-root:/i.test(input)) {
    const rootList = realRoots();
    const { full, boundary } = parseAlias(input, rootList);
    const real = checkedAbsolute(full, { ...options, boundary, anywhere: false }, rootList);
    if (options.boundary && !within(real, options.boundary)) throw unavailable();
    return real;
  }
  const style = /^[a-z]:[\\/]/i.test(input) ? 'win32' : input.startsWith('/') ? 'posix' : '';
  if (style) {
    const match = matchMapping(input, style, config().pathMappings);
    if (match) return applyMapping(match, realRoots(), options);
    if ((style === 'win32') !== WIN) throw pathError('PATH_MAPPING_MISSING', ai('没有匹配的外来路径映射。请在控制面板配置来源目录。', 'No matching foreign path mapping. Configure the source folder in the panel.'));
  }
  const expanded = input.replace(/^~(?=$|[\\/])/, () => HOMEDIR);
  const full = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(options.relativeTo ?? realRoots()[0], expanded);
  return checkedAbsolute(full, options);
}

/** Label all visible roots without exposing a machine-local path. */
export function label(abs, snapshot) {
  try {
    const roots = snapshot?.roots ?? realRoots();
    const i = roots.findIndex(root => within(abs, root));
    if (i < 0) return unavailableLabel();
    const rel = path.relative(roots[i], abs);
    if (INVISIBLE.test(rel) || fileMask(rel) !== rel) return unavailableLabel();
    if (i === 0) {
      const relative = WIN ? rel.replaceAll('\\', '/') : rel;
      return relative === NO_LOCATION || relative === EN_NO_LOCATION || /^(?:~(?:[\\/]|$)|[a-z]:|toolone-root:)/i.test(relative) ? './' + relative : relative || '.';
    }
    const parts = rel ? rel.split(path.sep) : [];
    if (parts.some(s => /[\\]/.test(s) || /%(?:25)*(?:2f|5c)/i.test(s) || /^(?:\.|%(?:25)*2e){1,2}$/i.test(s))) return unavailableLabel();
    const id = (snapshot ?? pathLabels(roots)).aliases[i];
    return ALIAS_PREFIX + id + (parts.length ? '/' + parts.map(encodeURIComponent).join('/') : '');
  } catch { return unavailableLabel(); }
}

export const FILE_PATH_MASK = '[已隐藏本机路径]', EN_PATH_MASK = '[local path hidden]';
const escapeRE = value => value.replace(/[.*+?^$\u007b\u007d()|[\]\\]/g, '\\$&');
const redactionPaths = () => [...new Set([
  HOME, DATA, HOMEDIR, path.join(HOMEDIR, 'AppData'), os.tmpdir(), ...configuredRoots()
].filter(value => value && value.length > 2))].sort((a, b) => b.length - a.length);
let cachePaths = '', maskPrivatePaths;

/** Redact known local paths and credentials before truncating a file record. */
export function fileMask(text) {
  let out = String(text);
  const paths = redactionPaths(), cacheId = JSON.stringify(paths);
  if (cachePaths !== cacheId) {
    const variants = WIN ? paths.map(p => p.split(/[\\/]+/).map(escapeRE).join('[\\\\\\\\/]+'))
      : paths.flatMap(p => [escapeRE(p), escapeRE(p.replaceAll('/', '\\/'))]);
    maskPrivatePaths = variants.length ? new RegExp('(?<![\\p{L}\\p{N}_.-])(?:' + variants.join('|') +
      ')(?=$|[\\\\\\\\/\\s"\'`<>),;\\]}:#?])', WIN ? 'giu' : 'gu') : null;
    cachePaths = cacheId;
  }
  const MASK = secretMask();
  if (maskPrivatePaths) out = out.replace(maskPrivatePaths, ai(FILE_PATH_MASK, EN_PATH_MASK));
  // Bearer headers, ToolOne connection tokens and credentials embedded in a
  // URL are always redacted. Other content obeys the user's masking preference.
  out = out.replace(/\bBearer[ \t]+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ' + MASK)
    .replace(/\b(?:tok1_|tos1_)[A-Za-z0-9_-]+/g, MASK)
    .replace(/(https?:\/\/)[^/\s@]+:[^/\s@]*@/gi, '$1' + MASK + '@');
  if (config().mask) {
    out = out.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
      value => MASK + (value.match(/\r\n|\n|\r/g) ?? []).join(''));
    // JSON credential values can be on a different line from the property name.
    out = out.split(/(\r\n|\n|\r)/).map(line => mask(line)).join('');
    out = mask(out);
  }
  return out;
}
