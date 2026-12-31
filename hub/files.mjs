import { ai } from './ai-language.mjs';
// File tools. Every change is recorded with the original bytes so it can be undone.
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { DATA, HUB, WIN, MAC, config, permissionKey, scope, UserError, MASK, EN_MASK, secretMask, sha, writeAtomic, renameRetry } from './config.mjs';
import { resolve, resolveLocal, label, pathLabels, blocked, roots, within, vital, fileMask, unavailableLabel, FILE_PATH_MASK, EN_PATH_MASK } from './paths.mjs';
import { OFFICE, officeText } from './office.mjs';
import { win } from './desktop.mjs';

const MAX_TEXT = 5 * 1024 * 1024;
const MAX_IMAGE_SOURCE = 200 * 1048576;
const TEXT_BUDGET = 90000;
const IMAGE_BUDGET = 5e6;
const MAX_LINE = 4000;
const CHANGES = path.join(DATA, 'changes'), TRASH = path.join(DATA, 'trash');
export const SKIP = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', '.mypy_cache', '.next', '$recycle.bin', 'system volume information']);
const stat = p => { try { return fs.lstatSync(p); } catch (e) { if (['ENOENT', 'ENOTDIR'].includes(e.code)) return null; throw e; } };
const hashFile = p => stat(p) ? sha(fs.readFileSync(p)) : null;

export function decode(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return { enc: 'utf16le', text: buf.subarray(2).toString('utf16le') };
  const bom = buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const body = bom ? buf.subarray(3) : buf;
  if (body.subarray(0, 65536).includes(0)) return null;
  try { return { enc: bom ? 'utf8bom' : 'utf8', text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body) }; } catch {}
  try { return { enc: 'gb18030', text: new TextDecoder('gb18030', { fatal: true }).decode(body) }; } catch {}
  return null;
}
function encode(text, enc) {
  if (enc === 'utf16le') return Buffer.from('\ufeff' + text, 'utf16le');
  return Buffer.from((enc === 'utf8bom' ? '\ufeff' : '') + text, 'utf8');
}
function load(abs) {
  const info = stat(abs);
  if (!info) throw new UserError(ai('文件不存在：', 'File not found: ') + label(abs));
  if (!info.isFile()) throw new UserError(ai('不是文件：', 'Not a regular file: ') + label(abs));
  if (info.size > MAX_TEXT) throw new UserError(label(abs) + ai(' 超过 5 MB。请用 search，或用命令读取其中一段。', ' exceeds 5 MB. Use search or a command to read a section.'));
  const buf = fs.readFileSync(abs), doc = decode(buf);
  if (!doc) throw new UserError(label(abs) + ai(' 是二进制文件，不能当文本处理。', ' is binary and cannot be processed as text.'));
  return { ...doc, buf };
}

// ---------- change records ----------
let clock = 0;
class Change {
  constructor(who, title) {
    clock = Math.max(clock + 1, Date.now()); // Record names sort in the order the changes were made.
    this.id = new Date(clock).toISOString().replace(/[-:TZ.]/g, '').slice(2) + '-' + crypto.randomBytes(3).toString('hex');
    Object.assign(this, { who, title, time: new Date().toISOString(), ops: [] });
  }
  before(abs) {
    const op = { kind: 'file', path: abs, before: null, after: null };
    if (stat(abs)) {
      op.before = this.id + '.' + this.ops.length + '.bin';
      fs.mkdirSync(CHANGES, { recursive: true });
      fs.copyFileSync(abs, path.join(CHANGES, op.before), fs.constants.COPYFILE_EXCL);
    }
    return op;
  }
  put(abs, bytes, previous) {
    this.folder(path.dirname(abs));
    recheck(abs);
    const op = this.before(abs);
    // Recheck the bytes immediately before replacing the file, including the
    // create case where an external writer may have created it meanwhile.
    writeAtomic(abs, bytes, () => {
      recheck(abs);
      assertVersion(abs, previous, currentVersion(abs));
    });
    op.after = sha(bytes);
    this.ops.push(op);
  }
  folder(dir) {
    const missing = [];
    for (let d = dir; !stat(d); d = path.dirname(d)) missing.unshift(d);
    for (const d of missing) { fs.mkdirSync(d); this.ops.push({ kind: 'folder', path: d }); }
    return missing.length;
  }
  async move(from, to) {
    this.folder(path.dirname(to));
    await relocate(from, to);
    this.ops.push({ kind: 'move', from, to });
  }
  async trash(abs) {
    // The wrapper folder is internal, so it is not part of the recorded change.
    const to = path.join(ensure(path.join(TRASH, this.id + '-' + this.ops.length)), path.basename(abs));
    await relocate(abs, to);
    this.ops.push({ kind: 'move', from: abs, to });
  }
  save() {
    writeAtomic(path.join(CHANGES, this.id + '.json'), JSON.stringify({ ...this, undone: false }));
    return this.id;
  }
  async rollback() {
    const conflicts = [];
    for (const op of [...this.ops].reverse()) {
      if (op.kind === 'file') {
        recheck(op.path);
        if (currentVersion(op.path) !== op.after) { conflicts.push(label(op.path)); continue; }
      }
      await revert(op);
    }
    if (conflicts.length) throw new UserError(ai('保留后来被改动的文件：', 'Kept a file with later changes: ') + conflicts.join(ai('、', ', ')));
  }
}

async function relocate(from, to) {
  try { renameRetry(from, to); }
  catch (e) {
    if (e.code !== 'EXDEV') throw e;
    // Another drive: copy completely before removing the original.
    await fs.promises.cp(from, to, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
    await fs.promises.rm(from, { recursive: true });
  }
}
async function revert(op) {
  if (op.kind === 'file') {
    if (op.before) writeAtomic(op.path, fs.readFileSync(path.join(CHANGES, op.before)));
    else fs.rmSync(op.path, { force: true });
  } else if (op.kind === 'move') {
    fs.mkdirSync(path.dirname(op.from), { recursive: true });
    await relocate(op.to, op.from);
    if (within(op.to, TRASH)) try { fs.rmdirSync(path.dirname(op.to)); } catch {}
  } else if (op.kind === 'folder') {
    try { fs.rmdirSync(op.path); } catch {} // Keep folders that have gained other content.
  } else if (op.kind === 'copy' && stat(op.path)) {
    await relocate(op.path, path.join(ensure(path.join(TRASH, crypto.randomUUID())), path.basename(op.path)));
  }
}
const ensure = dir => { fs.mkdirSync(dir, { recursive: true }); return dir; };

// One change at a time, across all connected assistants.
let queue = Promise.resolve();
export function exclusive(work) {
  const run = queue.then(work);
  queue = run.catch(() => {});
  return run;
}
function writableNow(expected) {
  const c = config();
  if (c.paused || c.held || c.revoked || c.mode === 'readonly' || permissionKey(c) !== expected)
    throw new UserError(ai('[ACCESS_CHANGED] 权限已经更改，未继续执行文件操作。', '[ACCESS_CHANGED] Permissions changed. File operation halted.'));
}
function recheck(abs) {
  if (resolveLocal(abs, { write: true, noLink: true }) !== abs) throw new UserError(ai('文件位置已变动，请重新检查路径。', 'File location changed. Verify the path.'));
}
function currentVersion(abs) {
  const info = stat(abs);
  return !info ? null : info.isFile() && info.size <= MAX_TEXT * 3 ? hashFile(abs) : 'unavailable';
}
function assertVersion(abs, expected, actual) {
  if (expected !== undefined && expected !== actual)
    throw fileError('FILE_VERSION_CONFLICT', label(abs) + ai(' 版本冲突，文件已变化。请重新读取并核对修改。', ' has changed. Read the file again and review your edits.'));
}
const versions = ops => ops.filter(op => op.kind === 'file').map(op => ({ path: label(op.path), sha256: op.after }));

// A create-exclusive reservation survives a crash between writing and saving
// the undo record. Only a durable, matching change can be replayed as success.
function reserve(c, { key, payload, paths }) {
  for (const file of paths) recheck(file);
  if (!key) return {};
  const owner = scope.getStore()?.grant;
  const name = sha(JSON.stringify([owner ? ['grant', owner] : ['stdio', c.who], key]));
  const dir = path.join(DATA, 'receipts'), file = path.join(dir, name + '.json');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const digest = sha(JSON.stringify(payload));
  try {
    fs.writeFileSync(file, JSON.stringify({ id: c.id, digest }), { flag: 'wx', mode: 0o600, flush: true });
    return { file, digest };
  } catch (e) { if (e.code !== 'EEXIST') throw e; }
  let prior;
  try {
    const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (receipt.digest !== digest) throw new UserError(ai('idempotencyKey 已用于不同请求，请核对原操作。', 'This idempotencyKey was used for a different request. Check the original operation.'));
    if (!/^\d{15}-[a-f0-9]{6}$/.test(receipt.id)) throw Error();
    prior = JSON.parse(fs.readFileSync(path.join(CHANGES, receipt.id + '.json'), 'utf8'));
    if (prior.id !== receipt.id || prior.requestDigest !== digest) throw Error();
  } catch (e) {
    if (e instanceof UserError) throw e;
    throw new UserError(ai('请求正在处理或上次结果未确认。为防重复写入已暂停，请核对文件和改动记录。', 'The request is pending or its previous outcome is unknown. Check files and change history before retrying to avoid duplicate writes.'));
  }
  if (prior.undone) throw new UserError(ai('原改动已撤销，未重复执行。请核对文件后使用新的 idempotencyKey。', 'The original change was undone. No action repeated. Check the file and use a new idempotencyKey.'));
  const changed = prior.ops.filter(op => op.kind === 'file');
  if (!changed.length || changed.some(op => !paths.includes(op.path) || currentVersion(op.path) !== op.after))
    throw new UserError(ai('原请求已执行，但文件后来发生变化，未重复执行。请重新读取。', 'Files changed after the original request. Nothing repeated. Read them again.'));
  return { replay: { id: prior.id, text: ai('请求已完成，返回原改动记录，未重复执行。', 'Request already completed. Returning the original change record without repeating it.'), replayed: true, versions: versions(changed) } };
}

// Independent stdio and HTTP processes can share DATA. Publish our intent
// before inspecting other writers. Never remove another process's marker.
async function withWriters(paths, work) {
  if (!paths) return work();
  const dir = path.join(DATA, 'writers'), mine = new Set();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const targets = new Set(paths.map(p => sha(WIN || MAC ? p.normalize().toLowerCase() : p)));
  try {
    for (const target of targets) {
      const name = target + '.' + process.pid + '.' + crypto.randomUUID();
      fs.writeFileSync(path.join(dir, name), '', { flag: 'wx', mode: 0o600 });
      mine.add(name);
    }
    for (const name of fs.readdirSync(dir)) {
      if (mine.has(name)) continue;
      const [target, pid] = name.split('.');
      if (!targets.has(target) || !/^[1-9]\d*$/.test(pid)) continue;
      try { process.kill(Number(pid), 0); } catch (e) { if (e.code === 'ESRCH') continue; }
      throw new UserError(ai('另一个 ToolOne 进程正在修改同一文件，请稍后重新读取并核对版本。', 'Another ToolOne process is editing this file. Read it again and verify its version shortly.'));
    }
    return await work();
  } finally {
    for (const name of mine) try { fs.unlinkSync(path.join(dir, name)); } catch { console.error('[toolone] 未能清除写入标记'); }
  }
}

async function change(who, title, work, request) {
  const expected = permissionKey();
  return exclusive(() => withWriters(request?.paths, async () => {
    writableNow(expected);
    const c = new Change(who, title);
    const receipt = request ? reserve(c, request) : {};
    if (receipt.replay) return receipt.replay;
    if (receipt.file) c.requestDigest = receipt.digest;
    try {
      const out = await work(c, expected);
      c.save();
      return { ...out, id: c.id, versions: versions(c.ops), replayed: false };
    } catch (e) {
      try { await c.rollback(); if (receipt.file) fs.unlinkSync(receipt.file); }
      catch (r) { throw new UserError(e.message + ai('\n注意：自动还原没有全部完成（', '\nWarning: rollback was incomplete (') + r.message + ai('），请检查文件。', '). Check the files.')); }
      throw e;
    }
  }));
}

// Both panel cleanup and normal undo can consume a trash entry. Serialize
// across HTTP/stdio instances as well as across calls in this process.
export function trashTransaction(work) {
  return exclusive(() => withWriters([TRASH], work));
}

export function changes(limit = 20) {
  let names = [];
  try { names = fs.readdirSync(CHANGES).filter(n => n.endsWith('.json')).sort().reverse(); } catch {}
  const out = [];
  for (const n of names) {
    if (out.length >= limit) break;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(CHANGES, n), 'utf8'));
      const remaining=meta.ops.filter(op=>!(op.kind==='move'&&op.storageResolved&&within(op.to,TRASH)));
      if(remaining.length!==meta.ops.length){
        meta.storageStatus=remaining.length?ai('部分项目已处理', 'Some items processed'):ai('回收站项目已处理', 'Trash items processed');
        meta.closed=!remaining.length;
        meta.ops=remaining;
      }
      if (config().folderOnly) {
        if (!meta.ops?.length) continue;
        for (const op of meta.ops) {
          resolveLocal(op.path ?? op.from);
          if (op.to && !within(op.to, TRASH)) resolveLocal(op.to);
        }
      }
      out.push(meta);
    } catch {}
  }
  return out;
}

export async function undo(who, id, force = false, anywhere = false) {
  const expected = permissionKey();
  return trashTransaction(async () => {
    if (!anywhere) writableNow(expected);
    const meta = id && id !== 'last' ? changes(Infinity).find(c => c.id === id) : changes(200).find(c => !c.undone && !c.closed && !c.undoOf);
    if (!meta) throw new UserError(ai('没有找到可撤销的改动。', 'No changes available to undo.'));
    if (meta.closed) throw new UserError(ai('回收站项目已处理，无可撤销的操作。', 'Trash items already processed. Nothing to undo.'));
    if (meta.undone) throw new UserError(ai('这次改动已经撤销过了。', 'This change was already undone.'));
    const conflicts = [];
    const last = new Map();
    for (const op of meta.ops) if (op.kind === 'file') last.set(op.path, op.after);
    for (const op of meta.ops) {
      if (op.kind === 'move') {
        if (stat(op.from)) conflicts.push(label(op.from) + ai(' 的原位置已有文件', ' already has a file at its original location'));
        if (!stat(op.to)) conflicts.push(label(op.to) + ai(' 已不在原处', ' is no longer at its original location'));
        if (!within(op.from, TRASH)) resolveLocal(op.from, { write: true, noLink: true, anywhere });
        if (!within(op.to, TRASH)) resolveLocal(op.to, { write: true, noLink: true, anywhere });
      } else resolveLocal(op.path, { write: true, noLink: true, anywhere });
    }
    for (const [file, after] of last) if (hashFile(file) !== after && !force) conflicts.push(label(file) + ai(' 之后又被改过', ' was changed again'));
    if (conflicts.length) throw new UserError(ai('没有撤销，因为：\n- ', 'Undo canceled because:\n- ') + conflicts.join('\n- ') + (last.size ? ai('\n如果确定要覆盖后来的修改，可以传 force: true。', '\nPass force: true only if you intend to overwrite later changes.') : ''));
    // The state being replaced is saved too, so an undo can itself be undone.
    const c = new Change(who, ai('撤销：', 'Undo: ') + meta.title);
    for (const file of last.keys()) c.ops.push(c.before(file));
    for (const op of [...meta.ops].reverse()) await revert(op);
    for (const op of c.ops) op.after = hashFile(op.path);
    for (const op of meta.ops) if (op.kind === 'move' && !within(op.to, TRASH)) c.ops.push({ kind: 'move', from: op.to, to: op.from });
    c.undoOf = meta.id;
    c.save();
    writeAtomic(path.join(CHANGES, meta.id + '.json'), JSON.stringify({ ...meta, undone: true }));
    return ai('已撤销「', 'Undid "') + meta.title + ai('」（', '" (') + meta.id + ai('）。', ').');
  });
}

// ---------- reading ----------
// Match a single filename without compiling user-provided regular expressions on the main thread.
function matchesName(name,pattern){
  if(!pattern)return true;
  let i=0,j=0,star=-1,retry=0;
  name=name.toLowerCase();pattern=pattern.toLowerCase();
  while(i<name.length){
    if(pattern[j]==='*'){star=j++;retry=i}
    else if(pattern[j]==='?'||pattern[j]===name[i]){i++;j++}
    else if(star>=0){j=star+1;i=++retry}
    else return false;
  }
  while(pattern[j]==='*')j++;
  return j===pattern.length;
}
export function listData({ path: p = '.', depth = 1, pattern, includeHidden=true, limit=500, offset=0 }, { internal = false } = {}) {
  const base = (internal ? resolveLocal : resolve)(p);
  if (!stat(base)?.isDirectory()) throw new UserError(ai('不是文件夹：', 'Not a directory: ') + label(base));
  const labels = pathLabels();
  const entries = [];
  let reason,matched=0,visited=0;
  const until=Date.now()+1800;
  const walk = (dir, level) => {
    let items;
    try { items = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { reason ??= 'io'; return; }
    items.sort((a, b) => b.isDirectory() - a.isDirectory() || a.name.localeCompare(b.name, 'zh') ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const it of items) {
      if(++visited>25000||Date.now()>until){reason='budget';return}
      if(!includeHidden&&it.name.startsWith('.'))continue;
      const show=matchesName(it.name,pattern)&&matched++>=offset;
      if(show&&entries.length>=limit){reason='limit';return}
      if(!show&&!it.isDirectory())continue;
      const abs = path.join(dir, it.name);
      const name = fileMask(it.name);
      const entry = { path: name === it.name ? label(abs, labels) : unavailableLabel(), name, depth: level + 1 };
      if (it.isSymbolicLink()) {if(show)entries.push({ ...entry, kind: 'link' });}
      else if (blocked(abs)) {if(show)entries.push({ ...entry, path: unavailableLabel(), kind: 'protected' });}
      else if (it.isDirectory()) {
        const canExpand = level + 1 < depth;
        const expanded = canExpand && !SKIP.has(it.name.toLowerCase());
        if(show)entries.push({ ...entry, kind: 'directory', ...(canExpand && { expanded }) });
        if (expanded) {
          try {
            if (resolveLocal(abs, { noLink: true }) === abs) walk(abs, level + 1);
            else reason ??= 'permission';
          } catch { reason ??= 'permission'; }
        }
      } else {
        let info;
        try { info = stat(abs); } catch {}
        if (!info?.isFile()) entries.push({ ...entry, path: unavailableLabel(), kind: 'unreadable' });
        else entries.push({ ...entry, kind: 'file', sizeBytes: info.size, modifiedAt: info.mtime.toISOString() });
      }
      if (reason === 'limit'||reason==='budget') return;
    }
  };
  walk(base, 0);
  return { path: label(base, labels), entries, returned: entries.length, truncated: !!reason, ...(reason && { reason }),
    ...(reason==='limit'&&{nextOffset:offset+entries.length}),...(pattern&&{pattern}) };
}
export function renderList(data) {
  const lines = data.entries.map(e => {
    const tail = { link: ai(' （链接）', ' (link)'), protected: ai(' （受保护）', ' (protected)'), unreadable: ai(' （无法读取）', ' (unreadable)'),
      directory: '/' + (e.expanded === false ? ai(' （未展开）', ' (not expanded)') : '') };
    return (data.pattern?e.path:'  '.repeat(e.depth - 1) + e.name) + (e.kind === 'file' ? '  ' + human(e.sizeBytes) : tail[e.kind]);
  });
  const notice = data.reason === 'limit' ? ai('\n… 下一页请使用 offset=', '\n… Continue with offset=')+data.nextOffset+ai('，保持其他参数不变。', ' and keep other parameters unchanged.') :
    data.reason==='budget'?ai('\n… 遍历达到上限，请缩小目录范围。', '\n… Traversal limit reached. Narrow the directory scope.'):
    data.truncated ? ai('\n… 有些目录无法读取，列表不完整。', '\n… Some directories were unreadable. The list is incomplete.') : '';
  return data.path + '\n' + (lines.join('\n') || (data.truncated ? ai('（无法完整读取）', '(incomplete listing)') : ai('（空文件夹）', '(empty directory)'))) + notice;
}
export const list = (args, options) => renderList(listData(args, options));

export function clipText(s, max) {
  if (s.length <= max) return s;
  if (max > 0 && /[\uD800-\uDBFF]/.test(s[max - 1])) max--;
  return s.slice(0, max);
}

const lineBreak = /\r\n|\n|\r/;
function textPage(from, share) {
  const lineNotice = ai(' …（此行过长，已截断）', ' … (long line truncated)');
  let last = from - 1, partialLine = false, text = '';
  return {
    add(line, safeRow) {
      if (line < from) return true;
      const lineClipped = safeRow.length > MAX_LINE;
      const row = line + '\t' + clipText(safeRow, MAX_LINE) + (lineClipped ? lineNotice : '') + '\n';
      if (text.length + row.length > share && text) return false;
      if (row.length > share) {
        const prefix = line + '\t';
        text += prefix + clipText(safeRow, Math.max(0, share - prefix.length - lineNotice.length - 1)) + lineNotice + '\n';
        partialLine = true;
      } else {
        text += row;
        partialLine ||= lineClipped;
      }
      last = line;
      return true;
    },
    finish(more, reason) {
      return { text, last, partialLine, more, reason: reason || (partialLine ? 'partialLine' : undefined) };
    }
  };
}
// Stream a single logical line at a time before clipping it. Keep private key
// state across chunks, including lines before the requested one.
function streamingRedactor() {
  if (!config().mask) return (line, skip) => skip ? '' : fileMask(line);
  let privateKey = false, valuePending = false;
  return (line, skip = false) => {
    if (privateKey || /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(line)) {
      privateKey = !/-----END [A-Z ]*PRIVATE KEY-----/.test(line);
      return secretMask();
    }
    if (valuePending && line.trim()) {
      valuePending = false;
      if (/^\s*"/.test(line)) return secretMask();
    }
    valuePending ||= /"[\w.-]*(?:token|secret|password|passwd|api_?key|private_?key|secretpath)"\s*:\s*$/i.test(line);
    return skip ? '' : fileMask(line);
  };
}

/** Lines of a file too large to load, without counting the rest. */
async function stream(abs, from, to, share, until, signal) {
  const head = Buffer.alloc(65536), fd = fs.openSync(abs, 'r');
  let n; try { n = fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
  const utf16 = head[0] === 0xff && head[1] === 0xfe;
  if (!utf16 && head.subarray(0, n).includes(0)) throw new UserError(label(abs) + ai(' 是二进制文件，不能当文本处理。', ' is binary and cannot be processed as text.'));
  let enc = utf16 ? 'utf-16le' : 'utf-8';
  if (!utf16) try { new TextDecoder('utf-8', { fatal: true }).decode(head.subarray(0, n), { stream: true }); } catch { enc = 'gb18030'; }
  const d = new TextDecoder(enc);
  const page = textPage(from, share), redact = streamingRedactor();
  let rest = '', line = 1;
  const add = row => {
    if (line > to) return 'range';
    if (row.length > MAX_TEXT) throw new UserError(label(abs) + ai(' 有一行过长，无法安全按行读取。', ' has a line too long to read safely.'));
    if (!page.add(line, redact(row, line < from))) return 'budget';
    line++;
  };
  for await (const chunk of fs.createReadStream(abs, { highWaterMark: 1 << 20, signal })) {
    const rows = (rest + d.decode(chunk, { stream: true })).split(/\r\n|\n|\r(?!$)/);
    rest = rows.pop();
    for (const row of rows) {
      const reason = add(row);
      if (reason) return { ...page.finish(true, reason), enc };
    }
    if (rest.length > MAX_TEXT) throw new UserError(label(abs) + ai(' 有一行过长，无法安全按行读取。', ' has a line too long to read safely.'));
    if (Date.now() > until) throw fileError('TOOL_TIMEOUT', ai('文件读取超时，请缩小读取范围。', 'File read timed out. Request a smaller range.'));
  }
  rest += d.decode();
  const reason = rest ? add(rest.replace(/\r$/, '')) : undefined;
  return { ...page.finish(!!reason, reason), enc };
}
export const human = n => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB';

const IMAGE = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.ico', '.heic', '.heif', '.avif', '.jfif']);
function fileError(code, message, details) {
  return Object.assign(new UserError(message), { code, ...(details && { details }) });
}
const textBlock = text => ({ type: 'text', text });

async function outgoingImage(bytes, until, signal) {
  signal?.throwIfAborted();
  if (Date.now() >= until) throw fileError('TOOL_TIMEOUT', ai('图片读取超时，请减少单次读取的图片数量。', 'Image read timed out. Request fewer images at once.'));
  const { sanitizeImage } = await import('./images.mjs');
  const result = await sanitizeImage(bytes, { signal, timeout: Math.max(1, until - Date.now()) });
  signal?.throwIfAborted();
  return result;
}
async function readImage(abs, size, f, budget, imageBudget, until, signal) {
  if (size > MAX_IMAGE_SOURCE) throw fileError('IMAGE_LIMIT', ai('图片超过 200 MB。', 'Image exceeds 200 MB.'));
  const bytes = await fs.promises.readFile(abs, { signal });
  const result = await outgoingImage(bytes, until, signal);
  if (result.block.data.length > imageBudget) throw fileError('IMAGE_LIMIT', ai('本次没有足够的图片响应预算，请单独读取。', 'Image response limit reached. Read this image separately.'));
  const { original, output, privacy, block } = result;
  let OCR = '';
  if (f.ocr) {
    OCR = WIN ? ai('图中文字：\n', 'Image text:\n') + fileMask((await win({ do: 'read_text', file: abs })).list.map(l => l.t).join('\n'))
      : ai('OCR 目前仅支持 Windows。', 'OCR is currently available only on Windows.');
  }
  const ocrClipped = OCR.length > budget;
  const note = human(size) + ai('，原图 ', ', original ') + original.width + '×' + original.height +
    (output.width !== original.width || output.height !== original.height ? ai('，预览 ', ', preview ') + output.width + '×' + output.height : '') +
    (privacy.previewOnly ? ai('（首帧）', ' (first frame)') : '');
  return {
    kind: 'image', note, content: [...(OCR ? [textBlock(clipText(OCR, budget))] : []), block], privacy,
    imageSize: { original: { width: original.width, height: original.height },
      output: { width: output.width, height: output.height }, mimeType: block.mimeType },
    truncated: ocrClipped, ...(ocrClipped && { reason: 'budget' })
  };
}
async function readPdf(abs, f, budget, imageBudget, until, signal) {
  if (!WIN) throw new UserError(ai('PDF 页面预览和 OCR 目前仅支持 Windows。', 'PDF preview and OCR are currently available only on Windows.'));
  const from = f.start ?? 1;
  const r = await win({ do: 'pdf', file: abs, from, to: Math.min(f.end ?? from + 4, from + 9), words: !!f.ocr });
  signal?.throwIfAborted();
  if (!r.list.length) throw new UserError(ai('共 ', 'Total: ') + r.pages + ai(' 页，没有第 ', ' pages. No page ') + from + ai(' 页。', '.'));
  const content = [];
  let last = from - 1, clipped = false;
  for (const page of r.list) {
    const { block } = await outgoingImage(Buffer.from(page.data, 'base64'), until, signal);
    if (block.data.length > imageBudget) {
      if (last < from) throw fileError('IMAGE_LIMIT', ai('本次没有足够的图片响应预算，请单独读取该页。', 'Image response limit reached. Read this page separately.'));
      clipped = true;
      break;
    }
    imageBudget -= block.data.length;
    last = page.n;
    if (page.text) {
      const t = ai('第 ', 'Page ') + page.n + ai(' 页文字：\n', ' text:\n') + fileMask(page.text);
      const max = Math.min(budget, 20000);
      if (max) content.push(textBlock(clipText(t, max)));
      budget = Math.max(0, budget - t.length);
      clipped ||= t.length > max;
    }
    content.push(block);
  }
  const more = last < r.pages;
  return {
    kind: 'pdf', content, note: ai('PDF，共 ', 'PDF, ') + r.pages + ai(' 页，下面是第 ', ' pages, showing ') + from + '-' + last + ai(' 页', '') +
      (more ? ai('，继续读请传 start: ', ', continue with start: ') + (last + 1) : ''),
    privacy: { metadataCleared: true, previewOnly: false }, totalLines: r.pages,
    returnedRange: { unit: 'page', start: from, end: last }, truncated: more || clipped,
    ...(more && { more, nextStart: last + 1 }), ...((more || clipped) && { reason: clipped ? 'budget' : 'range' })
  };
}
async function readText(abs, info, ext, f, share, until, signal) {
  const office = OFFICE.has(ext);
  const from = f.start ?? 1, to = f.end ?? Infinity;
  const encodingLabel = office ? ai('提取的文字，不含版式和图片', 'Extracted text without formatting or images') : '';
  const kind = office ? 'office' : 'text';
  let page, encoding, totalLines, sha256;
  if (info.size > MAX_TEXT && !office) {
    page = await stream(abs, from, to, share, Math.min(until, Date.now() + 25000), signal);
    encoding = page.enc;
  } else {
    const doc = office ? { text: officeText(abs, ext).join('\n'), enc: 'utf8' } : load(abs);
    encoding = doc.enc;
    if (doc.buf) sha256 = sha(doc.buf);
    // Keep line numbering while masking credentials before any preview slicing.
    const rows = fileMask(doc.text).split(lineBreak);
    if (rows.length > 1 && rows.at(-1) === '') rows.pop();
    totalLines = rows.length;
    const view = textPage(from, share);
    const last = Math.min(rows.length, to);
    let n = from;
    for (; n <= last; n++) if (!view.add(n, rows[n - 1])) break;
    page = view.finish(n <= last || (n === last + 1 && n <= rows.length), n <= last ? 'budget' : n <= rows.length ? 'range' : undefined);
  }
  const returned = page.last >= from;
  const note = (totalLines === undefined ? human(info.size) + ai('，', ', ') : '') +
    (returned ? ai('第 ', 'lines ') + from + '-' + page.last + ai(' 行', '') : ai('没有第 ', 'No line ') + from + ai(' 行', '')) +
    (totalLines === undefined ? '' : ai('，共 ', ', total: ') + totalLines + ai(' 行', ' lines')) +
    (encodingLabel || !['utf8', 'utf-8'].includes(encoding) ? ai('，', ', ') + (encodingLabel || encoding) : '') +
    (sha256 ? ai('，sha256=', ', sha256=') + sha256 : '');
  const text = page.text + (page.more ? ai('… 未完，继续读请传 start: ', '… More available. Continue with start: ') + (page.last + 1) + '\n' : '');
  return {
    kind, note, content: text ? [textBlock(text)] : [], encoding, ...(sha256 && { sha256 }),
    ...(totalLines !== undefined && { totalLines }),
    ...(returned && { returnedRange: { unit: 'line', start: from, end: page.last } }),
    truncated: page.more || page.partialLine, ...(page.partialLine && { partialLine: true }),
    ...(page.more && { more: true, nextStart: page.last + 1 }), ...(page.reason && { reason: page.reason })
  };
}

/** Returns MCP blocks plus an index of the blocks belonging to each file. */
export async function read({ files }, { signal, until = Infinity } = {}) {
  let budget = TEXT_BUDGET, left = files.length, imageBudget = IMAGE_BUDGET;
  until = Math.min(until, Date.now() + 40000);
  const content = [], items = [], versions = [];
  for (const f of files) {
    signal?.throwIfAborted();
    const index = items.length + 1, base = content.length, share = Math.floor(budget / left--);
    let safePath = unavailableLabel();
    try {
      if (Date.now() >= until) throw fileError('TOOL_TIMEOUT', ai('读取超时，请拆分请求。', 'Read timed out. Split the request.'));
      if (f.start && f.end && f.start > f.end) throw fileError('INVALID_RANGE', ai('start 不能大于 end。', 'start cannot exceed end.'));
      const abs = resolve(f.path), info = stat(abs), ext = path.extname(abs).toLowerCase();
      safePath = label(abs);
      if (!info) throw fileError('FILE_NOT_FOUND', ai('文件不存在：', 'File not found: ') + safePath);
      if (!info.isFile()) throw fileError('NOT_A_FILE', ai('不是文件：', 'Not a regular file: ') + safePath);
      const { note, content: blocks, ...item } = ext === '.pdf' ?
        await readPdf(abs, f, share, imageBudget, until, signal) : IMAGE.has(ext) ?
        await readImage(abs, info.size, f, share, imageBudget, until, signal) :
        await readText(abs, info, ext, f, share, until, signal);
      signal?.throwIfAborted();
      const heading = '=== ' + safePath + ai('（', ' (') + note + ai('）', ')');
      // Keep the previous single text block for ordinary file reads.
      if (item.kind === 'text' || item.kind === 'office')
        content.push(textBlock(heading + '\n' + (blocks[0]?.text || '')));
      else content.push(textBlock(heading), ...blocks);
      for (const b of blocks) {
        if (b.type === 'text') budget = Math.max(0, budget - b.text.length);
        else imageBudget -= b.data.length;
      }
      items.push({ index, path: safePath, ok: true, sizeBytes: info.size, ...item,
        contentIndexes: Array.from({ length: content.length - base }, (_, i) => base + i) });
      if (item.sha256) versions.push({ path: safePath, sha256: item.sha256 });
    } catch (e) {
      if (signal?.aborted) throw e;
      const message = e instanceof UserError ? fileMask(e.message) : ai('无法读取该文件。', 'Unable to read this file.') + (typeof e.code === 'string' ? ai('（', ' (') + e.code + ai('）', ')') : '');
      const code = e instanceof UserError && e.code ? e.code : 'READ_FAILED';
      content.push(textBlock('=== ' + safePath + ai('\n错误：', '\nError: ') + message));
      items.push({ index, path: safePath, kind: 'file', ok: false, truncated: false, contentIndexes: [base],
        error: { code, message, retryable: code === 'TOOL_TIMEOUT' } });
    }
  }
  const succeeded = items.filter(item => item.ok).length;
  return { content, structuredContent: { versions, items, partial: succeeded > 0 && succeeded < items.length,
    truncated: items.some(item => item.truncated) }, ...(succeeded === 0 && { isError: true }) };
}

// ---------- writing ----------
const DIFF_BUDGET = 12000;
function summarizeDiff(a, b, max = DIFF_BUDGET) {
  const x = a.split(lineBreak), y = b.split(lineBreak);
  let s = 0, e = 0;
  while (s < x.length && s < y.length && x[s] === y[s]) s++;
  while (e < x.length - s && e < y.length - s && x.at(-1 - e) === y.at(-1 - e)) e++;
  // Redact logical records before selecting the displayed lines.
  const safeX = fileMask(a).split(lineBreak), safeY = fileMask(b).split(lineBreak);
  let truncated = false;
  const cut = (rows, from, to, sign) => {
    if (to - from <= 40) return rows.slice(from, to).map(r => sign + r);
    truncated = true;
    return [...rows.slice(from, from + 25), ai('… 省略 ', '… omitted ') + (to - from - 35) + ai(' 行', ' lines'), ...rows.slice(to - 10, to)].map(r => sign + r);
  };
  const full = [ai('@@ 第 ', '@@ line ') + (s + 1) + ai(' 行 @@', ' @@'), ...safeX.slice(Math.max(0, s - 2), s).map(r => ' ' + r),
    ...cut(safeX, s, x.length - e, '-'), ...cut(safeY, s, y.length - e, '+'),
    ...safeX.slice(x.length - e, x.length - e + 2).map(r => ' ' + r)].join('\n');
  const notice = ai('\n… 差异已截断', '\n… Diff truncated');
  if (full.length > max) return { text: clipText(full, max - notice.length) + notice, truncated: true };
  return { text: full, truncated };
}
export function diff(a, b) { return summarizeDiff(a, b).text; }

const appended = new Map();
function guardMask(before, after) {
  for (const marker of [MASK, FILE_PATH_MASK, EN_MASK, EN_PATH_MASK]) {
    const count = s => s.split(marker).length;
    if (count(after) > count(before)) throw new UserError(ai('内容里带有遮盖标记 ', 'Content contains a redaction marker ') + marker + ai('。请用 edit_files 只改其他部分。', '. Use edit_files to modify only other sections.'));
  }
}

export async function write(who, { path: p, content, mode = 'create', expectedSha256, idempotencyKey }) {
  const abs = resolve(p, { write: true });
  return change(who, (mode === 'append' ? ai('追加 ', 'Append to ') : ai('写入 ', 'Write ')) + label(abs), async c => {
    recheck(abs);
    const exists = stat(abs);
    if (exists && mode === 'create') throw new UserError(label(abs) + ai(' 已存在。改局部用 edit_files，整体替换传 mode: "overwrite"。', ' already exists. Use edit_files for partial changes or mode: "overwrite" to replace it.'));
    const old = exists ? load(abs) : null;
    const before = old ? sha(old.buf) : null;
    assertVersion(abs, expectedSha256, before);
    if (old?.enc === 'gb18030') throw new UserError(label(abs) + ai(' 是 GBK 编码，直接写会变成乱码。请先用命令转成 UTF-8。', ' uses GBK. Convert to UTF-8 with a command before writing to avoid corruption.'));
    const text = mode === 'append' ? (old?.text ?? '') + content : content;
    guardMask(old?.text ?? '', text);
    // A lost connection makes assistants repeat a request that already worked.
    const key = (scope.getStore()?.grant || who) + '|' + abs, again = appended.get(key);
    if (!idempotencyKey && mode === 'append' && again && again.content === content && Date.now() - again.at < 60_000 && again.after === hashFile(abs)) throw new UserError(ai('一分钟内刚追加过完全相同的内容，已跳过，避免重复。', 'Identical content was appended within the last minute. Skipped to avoid duplication.'));
    const bytes = encode(text, old?.enc);
    c.put(abs, bytes, before);
    if (mode === 'append') appended.set(key, { content, at: Date.now(), after: hashFile(abs) });
    return { text: (exists ? ai('已更新 ', 'Updated ') : ai('已新建 ', 'Created ')) + label(abs) + ai('（', ' (') + human(Buffer.byteLength(text)) + ai('）', ')') +
      (old ? '\n' + diff(old.text, text) : ''), files: [{ path: label(abs), created: !exists,
        beforeSha256: before, afterSha256: sha(bytes), sizeBytes: bytes.length, operation: mode }] };
  }, { key: idempotencyKey, payload: ['write', abs, mode, content, expectedSha256], paths: [abs] });
}

const toLF = s => s.replace(/\r\n/g, '\n');
function inlineReplace(text, find, replacement, multiple, name) {
  const first = text.indexOf(find);
  if (first < 0) return;
  let count = 1, next = first;
  while ((next = text.indexOf(find, next + find.length)) >= 0) count++;
  if (count > 1 && !multiple) throw fileError('EDIT_AMBIGUOUS', name + ai('：old_text 出现了 ', ': old_text occurs ') + count +
    ai(' 处。请多带几行上下文，或传 replace_all: true。', ' times. Include more context or pass replace_all: true.'), { count });
  if (text.length + (replacement.length - find.length) * count > MAX_TEXT)
    throw fileError('EDIT_LIMIT', name + ai('：候选文件超过 5 MB。', ': candidate file exceeds 5 MB.'));
  return { text: text.replaceAll(find, () => replacement), count };
}
const lineEnd = /\r?\n$/;
const leadingSpace = s => /^[ \t]*/.exec(s)[0];
const mixing = s => s.includes(' ') && s.includes('\t');
function indentBlock(rows) {
  const prefixes = rows.filter(row => row.trim()).map(leadingSpace);
  if (prefixes.some(mixing)) return;
  let indent = prefixes[0] || '';
  if (prefixes.some(p => p && indent && p[0] !== indent[0])) return;
  for (const other of prefixes) {
    let i = 0;
    while (i < indent.length && indent[i] === other[i]) i++;
    indent = indent.slice(0, i);
  }
  return { indent, lines: rows.map(row => row.trim() ? row.slice(indent.length) : row) };
}
function lineBlockReplace(text, find, replacement, mode, name) {
  const rows = text.split(/(?<=\n)/);
  const target = toLF(find).replace(/\n+$/, '').split('\n');
  const indent = mode === 'indent';
  const bare = s => s.replace(/\s+$/, '');
  const pattern = indent ? indentBlock(target)?.lines : target.map(bare);
  if (!pattern || !pattern.some(row => row.trim())) return;
  const matches = [];
  const until = Date.now() + 1500;
  for (let i = 0; i + target.length <= rows.length; i++) {
    if ((i & 255) === 0 && Date.now() > until) throw fileError('TOOL_TIMEOUT', name + ai('：候选太多，请将修改范围缩小。', ': too many candidates. Narrow the edit.'));
    if (indent && rows[i].replace(lineEnd, '').trimStart() !== target[0].trimStart()) continue;
    const block = indent ? indentBlock(rows.slice(i, i + target.length).map(row => row.replace(lineEnd, ''))) : null;
    if (indent && !block) continue;
    if (pattern.every((row, k) => row === (indent ? block.lines[k] : bare(rows[i + k])))) matches.push({ i, indent: block?.indent });
    // Tail-space or indentation fallback may select one unambiguous block
    // only. In particular, never apply overlapping tolerant edits.
    if (matches.length > 1) throw fileError('EDIT_AMBIGUOUS', name + ai('：宽松匹配有多个候选。请使用完整原文。', ': multiple approximate matches. Use the full original text.'));
  }
  if (!matches.length) return;
  const hit = matches[0], end = hit.i + target.length;
  const eol = lineEnd.exec(rows[end - 1])?.[0] ?? '';
  let result = replacement.replace(/(?:\r?\n)+$/, '');
  if (indent) {
    const block = indentBlock(result.split(/\r?\n/));
    if (!block) throw fileError('EDIT_INVALID_INDENT', name + ai('：替换内容的 tab 与空格缩进不一致。', ': inconsistent tabs and spaces in the replacement indentation.'));
    result = block.lines.map(row => row.trim() ? hit.indent + row : row).join(/\r\n/.test(text) ? '\r\n' : '\n');
  }
  return { text: rows.slice(0, hit.i).join('') + result + eol + rows.slice(end).join(''), count: 1,
    matchedBy: indent ? 'indent' : 'trailingWhitespace' };
}
function applyEdit(text, edit, name) {
  const { old_text: find, new_text: replacement, replace_all: multiple, matchMode = 'compatible' } = edit;
  if (!find || (matchMode === 'indent' && !find.trim())) throw fileError('EDIT_NOT_FOUND', name + ai('：old_text 不能为空白。', ': old_text cannot be blank.'));
  if (matchMode === 'indent' && multiple) throw fileError('EDIT_INVALID_MODE', ai('indent 不接受 replace_all。', 'indent does not accept replace_all.'));
  const crlf = /\r\n/.test(text);
  const fresh = crlf ? toLF(replacement).replaceAll('\n', '\r\n') : toLF(replacement);
  const candidates = matchMode === 'compatible' ?
    new Set([find, toLF(find), toLF(find).replaceAll('\n', '\r\n')]) : [find];
  for (const want of candidates) {
    const result = inlineReplace(text, want, fresh, multiple, name);
    if (result) return { ...result, matchedBy: want === find ? 'exact' : 'lineEnding' };
  }
  if (matchMode !== 'exact') {
    const result = lineBlockReplace(text, find, fresh, matchMode, name);
    if (result) return result;
  }
  // Keep RC5's line hints, but only search the already redacted view.
  const first = find.split(lineBreak).find(row => row.trim())?.trim();
  const hints = [];
  if (first && first.length <= 300) {
    let i = 0;
    for (const row of fileMask(text).split(lineBreak)) {
      i++;
      if (row.includes(first)) hints.push(i + '\t' + row.slice(0, 300));
      if (hints.length === 3) break;
    }
  }
  throw fileError('EDIT_NOT_FOUND', name + ai('：找不到 old_text，请核对原文和缩进。', ': old_text not found. Check the original text and indentation.') +
    (hints.length ? ai('\n相近的行：\n', '\nSimilar lines:\n') + hints.join('\n') : ''));
}

function editJobs(edits) {
  return edits.map(({ matchMode, ...edit }) => ({ ...edit,
    ...(matchMode && matchMode !== 'compatible' && { matchMode }), abs: resolve(edit.path, { write: true, noLink: true }) }));
}
function planEdits(jobs) {
  const docs = new Map();
  for (const [index, job] of jobs.entries()) {
    const abs = job.abs;
    recheck(abs);
    if (!docs.has(abs)) {
      const doc = load(abs);
      if (doc.enc === 'gb18030')
        throw fileError('EDIT_UNSUPPORTED_ENCODING', label(abs) + ai(' 是 GBK 编码，直接改会变成乱码。请先用命令转成 UTF-8。', ' uses GBK. Convert to UTF-8 before editing to avoid corruption.'));
      docs.set(abs, { text: doc.text, next: doc.text, enc: doc.enc, before: sha(doc.buf), edits: [], replacements: 0 });
    }
    const doc = docs.get(abs);
    assertVersion(abs, job.expectedSha256, doc.before);
    const result = applyEdit(doc.next, job, label(abs));
    guardMask(doc.next, result.text);
    if (result.text.length > MAX_TEXT) throw fileError('EDIT_LIMIT', label(abs) + ai('：候选文件超过 5 MB。', ': candidate file exceeds 5 MB.'));
    doc.next = result.text;
    doc.edits.push({ index: index + 1, matchedBy: result.matchedBy, count: result.count });
    doc.replacements += result.count;
  }
  const files = [], perFile = Math.min(DIFF_BUDGET, Math.floor(60000 / docs.size));
  for (const [abs, doc] of docs) {
    if (doc.next === doc.text) throw fileError('EDIT_NO_CHANGE', label(abs) + ai('：修改前后内容相同。', ': no change in content.'));
    guardMask(doc.text, doc.next);
    doc.bytes = encode(doc.next, doc.enc);
    if (doc.bytes.length > MAX_TEXT) throw fileError('EDIT_LIMIT', label(abs) + ai('：候选文件超过 5 MB。', ': candidate file exceeds 5 MB.'));
    const delta = summarizeDiff(doc.text, doc.next, perFile);
    files.push({ path: label(abs), beforeSha256: doc.before, afterSha256: sha(doc.bytes), replacements: doc.replacements,
      edits: doc.edits, diff: delta.text, diffTruncated: delta.truncated });
  }
  return { docs, files };
}

export function preview({ edits, idempotencyKey, verify }) {
  if (verify) throw fileError('EDIT_PREVIEW_VERIFY', ai('dryRun 不接受 verify。请先预演，再单独应用。', 'dryRun does not accept verify. Preview and apply separately.'));
  const { files } = planEdits(editJobs(edits));
  return { dryRun: true, applied: false, ...(idempotencyKey && { keyUnused: true }),
    versions: files.map(f => ({ path: f.path, sha256: f.beforeSha256 })), files };
}

/** All edits succeed together or none is kept. Verify may veto the result. */
export async function edit(who, { edits, idempotencyKey, verify: check }, verify) {
  const jobs = editJobs(edits), paths = jobs.map(j => j.abs);
  const names = [...new Set(paths.map(abs => label(abs)))];
  return change(who, ai('编辑 ', 'Edit ') + names.slice(0, 3).join(ai('、', ', ')) + (names.length > 3 ? ai(' 等 ', ' and others, total ') + names.length + ai(' 个文件', ' files') : ''), async c => {
    for (const job of jobs) if (resolve(job.path, { write: true, noLink: true }) !== job.abs)
      throw new UserError(ai('路径映射已更改，请重新读取文件。', 'Path mapping changed. Read the file again.'));
    const { docs, files } = planEdits(jobs);
    for (const [abs, doc] of docs) c.put(abs, doc.bytes, doc.before);
    const parts = files.map(file => '--- ' + file.path + '\n' + file.diff);
    if (verify) {
      parts.push(await verify());
      for (const op of c.ops) if (op.kind === 'file') {
        recheck(op.path);
        assertVersion(op.path, op.after, currentVersion(op.path));
      }
    }
    return { text: ai('已修改 ', 'Edited ') + docs.size + ai(' 个文件\n', ' file(s)\n') + parts.join('\n'), files };
  }, { key: idempotencyKey, payload: ['edit', jobs, check], paths });
}

export async function manage(who, { operations }) {
  const words = { mkdir: ai('新建文件夹', 'Create folder'), copy: ai('复制', 'Copy'), move: ai('移动', 'Move'), delete: ai('删除', 'Delete') };
  const jobs = operations.map(o => {
    if (['copy', 'move'].includes(o.action) !== !!o.to) throw new UserError(o.action === 'copy' || o.action === 'move' ? o.action + ai(' 需要目标路径 to。', ' requires a destination in to.') : o.action + ai(' 不接受 to。', ' does not accept to.'));
    const abs = resolve(o.path, { write: true, noLink: true });
    if (o.action !== 'mkdir' && (vital(abs) || roots().some(r => within(r, abs)))) throw new UserError(ai('不能对共享文件夹本身、磁盘根目录或系统和个人主文件夹做这个操作：', 'Cannot perform this operation on a shared root, drive root, system or home directory: ') + label(abs));
    return { ...o, abs, dest: o.to && resolve(o.to, { write: true, noLink: true }) };
  });
  return change(who, words[jobs[0].action] + ' ' + label(jobs[0].abs) + (jobs.length > 1 ? ai(' 等 ', ' and others, total ') + jobs.length + ai(' 项', ' items') : ''), async (c, expected) => {
    const done = [];
    for (const { action, abs, dest } of jobs) {
      writableNow(expected);
      recheck(abs);
      if (dest) recheck(dest);
      if (action === 'mkdir') {
        if (!c.folder(abs)) { done.push(ai('已存在 ', 'Already exists: ') + label(abs)); continue; }
      } else {
        if (!stat(abs)) throw new UserError(ai('不存在：', 'Does not exist: ') + label(abs));
        if (dest && stat(dest)) throw new UserError(ai('目标已存在，未覆盖：', 'Destination already exists. Nothing overwritten: ') + label(dest));
        if (dest && within(dest, abs)) throw new UserError(ai('不能放进它自己里面：', 'Cannot place a directory inside itself: ') + label(dest));
        if (action === 'delete') await c.trash(abs);
        else if (action === 'move') await c.move(abs, dest);
        else {
          c.folder(path.dirname(dest));
          c.ops.push({ kind: 'copy', path: dest });
          await fs.promises.cp(abs, dest, { recursive: true, errorOnExist: true, force: false,
            filter: s => !fs.lstatSync(s).isSymbolicLink() && !blocked(s) });
        }
      }
      done.push(words[action] + ' ' + label(abs) + (dest ? ' → ' + label(dest) : action === 'delete' ? ai('（已移入回收区，可撤销）', ' (moved to trash, recoverable)') : ''));
    }
    return { text: done.join('\n') };
  });
}
