import { ai } from './ai-language.mjs';
// Drives a separate Edge or Chrome profile through the DevTools protocol. The
// user can sign in to sites in that window; the everyday profile is untouched.
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DATA, config, scope, UserError, LINUX, SERVER } from './config.mjs';
import { resolve } from './paths.mjs';
import { cleanEnv, which } from './jobs.mjs';

const PROFILE = path.join(DATA, 'browser');
const pause = ms => new Promise(r => setTimeout(r, ms));
let link; // { ws, call, tabs: targetId -> tab }

function executable() {
  if(LINUX){
    for(const command of ['chromium','chromium-browser','google-chrome-stable','google-chrome','microsoft-edge']){
      const exe=which(command);
      if(exe)return exe;
    }
    throw new UserError(ai('未检测到 Chromium 或 Chrome。请在服务器安装浏览器后重试。', 'Chromium or Chrome not found. Install a browser on the server and retry.'));
  }
  if (process.platform === 'darwin') {
    for (const name of ['Google Chrome', 'Microsoft Edge', 'Chromium']) for (const dir of ['/Applications', path.join(os.homedir(), 'Applications')]) {
      const exe = path.join(dir, name + '.app', 'Contents/MacOS', name);
      if (fs.existsSync(exe)) return exe;
    }
  }
  const roots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  for (const p of ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe']) for (const r of roots) if (fs.existsSync(path.join(r, p))) return path.join(r, p);
  throw new UserError(ai('没有找到 Chrome 或 Edge。', 'Chrome or Edge not found.'));
}
/** Pages the assistant may look at. Local files and ToolOne's own pages are not among them. */
export function checkAddress(text) {
  let u;
  try { u = new URL(/^[a-z][\w+.-]*:/i.test(text) && !/^[\w.-]+:\d/.test(text) ? text : (/^(?:localhost|[\d.]+)(?::|\/|$)/.test(text) ? 'http://' : 'https://') + text); } catch { throw new UserError(ai('网址无效：', 'Invalid URL: ') + text); }
  if (u.href === 'about:blank') return u.href;
  if (!/^https?:$/.test(u.protocol)) throw new UserError(ai('只能打开 http 或 https 网页。本机文件请用 read_files。', 'Only HTTP and HTTPS pages are supported. Use read_files for local files.'));
  const { port, panelPort } = config();
  if ([port, panelPort].includes(Number(u.port)) && /^(?:localhost|127\.|\[|0\.|::)/.test(u.hostname)) throw new UserError(ai('不能打开 ToolOne 自己的页面。', 'Cannot open ToolOne\'s own pages.'));
  return u.href;
}

async function connect() {
  if (link?.ws.readyState === 1) return link;
  link = undefined;
  const portFile = path.join(PROFILE, 'DevToolsActivePort');
  const attach = async () => {
    const [port, at] = fs.readFileSync(portFile, 'utf8').split('\n');
    const ws = new WebSocket('ws://127.0.0.1:' + Number(port) + at.trim());
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('refused')); setTimeout(() => no(new Error('timeout')), 3000); });
    return ws;
  };
  let ws;
  try { ws = await attach(); } catch {
    fs.mkdirSync(PROFILE, { recursive: true });
    fs.rmSync(portFile, { force: true });
    const args = ['--remote-debugging-port=0', '--user-data-dir=' + PROFILE, '--no-first-run', '--no-default-browser-check', '--disable-features=msEdgeWelcomePage', 'about:blank'];
    if (SERVER || process.env.TOOLONE_HEADLESS) args.unshift('--headless=new', '--disable-gpu');
    // Left running when ToolOne stops, so the user does not lose open pages.
    spawn(executable(), args, { detached: true, stdio: 'ignore', env: cleanEnv() }).on('error', () => {}).unref();
    for (let i = 0; !ws; i++) { await pause(200); try { ws = await attach(); } catch (e) { if (i > 75) throw new UserError(ai('浏览器没有启动成功。如果它的窗口已经开着，请先关掉再试。', 'Browser failed to launch. Close any existing instance of this browser profile and try again.')); } }
  }
  const wait = new Map(), me = { ws, tabs: new Map() };
  let n = 0;
  me.call = (method, params = {}, sessionId, ms = 20_000) => new Promise((ok, no) => {
    const id = ++n, t = setTimeout(() => { wait.delete(id); no(new UserError(ai('网页没有响应（', 'Page did not respond (') + method + ai('）。', ').'))); }, ms);
    wait.set(id, { ok: v => { clearTimeout(t); ok(v); }, no: e => { clearTimeout(t); no(e); } });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
  ws.onmessage = m => {
    const j = JSON.parse(m.data);
    if (j.id) { const w = wait.get(j.id); wait.delete(j.id); if (j.error) w?.no(new UserError(ai('浏览器：', 'Browser: ') + j.error.message)); else w?.ok(j.result); return; }
    const tab = [...me.tabs.values()].find(t => t.session === j.sessionId), p = j.params, keep = (list, v) => { list.push(v); if (list.length > 150) list.shift(); };
    if (j.method === 'Target.targetDestroyed') me.tabs.delete(p.targetId);
    if (j.method === 'Target.targetInfoChanged' && me.tabs.has(p.targetInfo.targetId)) Object.assign(me.tabs.get(p.targetInfo.targetId), { url: p.targetInfo.url, title: p.targetInfo.title });
    // A page opened by a tab belongs to the same assistant.
    if (j.method === 'Target.targetCreated' && p.targetInfo.type === 'page' && me.tabs.get(p.targetInfo.openerId)?.owner !== undefined) me.tabs.set(p.targetInfo.targetId, { id: p.targetInfo.targetId, owner: me.tabs.get(p.targetInfo.openerId).owner, url: p.targetInfo.url, title: '', console: [], network: [], used: Date.now() });
    if (!tab) return;
    if (j.method === 'Runtime.consoleAPICalled') keep(tab.console, p.type + '  ' + p.args.map(a => a.value ?? a.description ?? a.type).join(' ').slice(0, 600));
    if (j.method === 'Runtime.exceptionThrown') keep(tab.console, 'error  ' + (p.exceptionDetails.exception?.description || p.exceptionDetails.text).slice(0, 800));
    if (j.method === 'Log.entryAdded') keep(tab.console, p.entry.level + '  ' + p.entry.text.slice(0, 400) + (p.entry.url ? '  ' + p.entry.url.slice(0, 200) : ''));
    if (j.method === 'Network.responseReceived') keep(tab.network, { id: p.requestId, line: p.response.status + '  ' + p.type + '  ' + p.response.url.slice(0, 300) });
    if (j.method === 'Network.loadingFailed' && !p.canceled) keep(tab.network, { id: p.requestId, line: ai('失败  ', 'Failed  ') + p.type + '  ' + p.errorText });
    if (j.method === 'Page.javascriptDialogOpening') { tab.dialog = p; if (p.type === 'alert') me.call('Page.handleJavaScriptDialog', { accept: true }, tab.session).catch(() => {}); }
    if (j.method === 'Page.javascriptDialogClosed') tab.dialog = tab.dialog?.type === 'alert' ? tab.dialog : null;
  };
  ws.onclose = () => { for (const w of wait.values()) w.no(new UserError(ai('浏览器已关闭。', 'Browser closed.'))); if (link === me) link = undefined; };
  await me.call('Target.setDiscoverTargets', { discover: true });
  return link = me;
}
const mine = () => scope.getStore()?.grant || 'local';
async function ready(b, tab) {
  if (tab.session) return tab;
  tab.session = (await b.call('Target.attachToTarget', { targetId: tab.id, flatten: true })).sessionId;
  await Promise.all(['Page.enable', 'Runtime.enable', 'Log.enable', 'Network.enable'].map(m => b.call(m, {}, tab.session)));
  return tab;
}
const own = b => [...b.tabs.values()].filter(t => t.owner === mine()).sort((x, y) => y.used - x.used);
async function current(b, id) {
  const tab = id ? own(b).find(t => t.id.startsWith(id)) : own(b)[0];
  if (!tab) throw new UserError(id ? ai('没有这个标签页。', 'Unknown tab.') : ai('还没有打开网页，请先用 open。', 'No page open. Use open first.'));
  tab.used = Date.now();
  return ready(b, tab);
}
async function js(b, tab, expression, ms) {
  const r = await b.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }, tab.session, ms);
  if (r.exceptionDetails) throw new UserError(ai('网页脚本出错：', 'Page script error: ') + (r.exceptionDetails.exception?.description || r.exceptionDetails.text).slice(0, 600));
  return r.result.value;
}
/** Every action starts here, so a page that moved somewhere forbidden is never used. */
async function guard(b, tab) {
  if (tab.dialog && tab.dialog.type !== 'alert') throw new UserError(ai('网页弹出了对话框：“', 'Page dialog: "') + tab.dialog.message + ai('”。请先用 dialog 处理。', '". Handle it with dialog first.'));
  const { frameTree } = await b.call('Page.getFrameTree', {}, tab.session);
  const url = frameTree.frame.url + (frameTree.frame.urlFragment || '');
  if (!/^(?:about:|chrome-error:)/.test(url)) try { checkAddress(url); } catch (e) { await b.call('Page.navigate', { url: 'about:blank' }, tab.session).catch(() => {}); throw e; }
}
async function settled(b, tab, ms = 8000) {
  const until = Date.now() + ms;
  await pause(250);
  while (Date.now() < until && !tab.dialog) { try { if (await js(b, tab, 'document.readyState', 2000) === 'complete') break; } catch {} await pause(150); }
}
// Runs in the page: numbers what can be used and lists it with the visible text.
const snapshotScript = () => `(q=>{const seen=[],out=[],vis=e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>1&&r.height>1&&s.visibility!=='hidden'&&s.display!=='none'&&s.opacity!=='0'};
const name=e=>(e.getAttribute('aria-label')||(e.labels&&e.labels[0]&&e.labels[0].innerText)||e.innerText||e.placeholder||e.title||e.alt||e.name||'').replace(/\\s+/g,' ').trim().slice(0,140);
const act=e=>e.matches('a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[role=option],[role=switch],[role=combobox],[role=textbox],[contenteditable=""],[contenteditable=true],[onclick]');
let chars=0;const put=s=>{if(q&&!s.toLowerCase().includes(q))return;chars+=s.length;out.push(s)};
const walk=n=>{if(chars>26000)return;for(const c of n.childNodes){if(c.nodeType===3){const t=c.data.replace(/\\s+/g,' ').trim();if(t)put(t);continue}if(c.nodeType!==1||/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG)$/i.test(c.tagName))continue;
if(c.tagName==='IFRAME'){try{if(c.contentDocument&&vis(c))walk(c.contentDocument.body)}catch(e){}continue}
if(act(c)&&vis(c)){seen.push(c);const t=c.tagName.toLowerCase(),v=t==='select'?(c.selectedOptions[0]||{}).text:c.type==='password'?(c.value?${JSON.stringify(ai('（已填）', '(filled)'))}:''):/^(checkbox|radio)$/.test(c.type)?(c.checked?${JSON.stringify(ai('已选中', 'checked'))}:${JSON.stringify(ai('未选中', 'unchecked'))}):c.value;
put('['+seen.length+'] '+(c.getAttribute('role')||(t==='input'?'input:'+c.type:t))+' '+name(c)+(v&&t!=='button'?' = '+String(v).slice(0,200):'')+(c.disabled?${JSON.stringify(ai('（不可用）', '(disabled)'))}:'')+(t==='a'?' → '+c.getAttribute('href').slice(0,160):'')+(t==='select'?${JSON.stringify(ai(' 选项：', ' options: '))}+[...c.options].slice(0,30).map(o=>o.text.trim()).join(' | '):''));if(!/^(a|button|input|select|textarea|summary)$/.test(t)&&c.querySelector('a,button,input'))walk(c);continue}
if(/^H[1-6]$/.test(c.tagName)&&vis(c)){put('#'.repeat(+c.tagName[1])+' '+c.innerText.replace(/\\s+/g,' ').trim());continue}
if(c.shadowRoot)walk(c.shadowRoot);if(getComputedStyle(c).display!=='none')walk(c)}};
window.__toolone=seen;walk(document.body||document.documentElement);return{url:location.href,title:document.title,text:out.join('\\n'),more:chars>26000,y:Math.round(scrollY),h:document.documentElement.scrollHeight,vh:innerHeight}})`;
const element = ref => { if (!Number.isInteger(ref)) throw new UserError(ai('需要 ref：snapshot 里方括号中的编号。', 'ref is required. Use the number in brackets from snapshot.')); return '(window.__toolone||[])[' + (ref - 1) + ']'; };
async function spot(b, tab, ref) {
  const p = await js(b, tab, `(e=>{if(!e||!e.isConnected)return null;e.scrollIntoView({block:'center',inline:'center',behavior:'instant'});let r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,w=e.ownerDocument.defaultView;while(w!==window&&w.frameElement){const f=w.frameElement.getBoundingClientRect();x+=f.x;y+=f.y;w=w.parent}return{x,y}})(${element(ref)})`);
  if (!p) throw new UserError(ai('编号 ', 'Reference ') + ref + ai(' 已失效，请重新 snapshot。', ' expired. Request another snapshot.'));
  return p;
}
async function mouse(b, tab, { x, y }, count = 1, button = 'left') {
  const m = (type, extra) => b.call('Input.dispatchMouseEvent', { type, x, y, button, clickCount: count, ...extra }, tab.session, 10_000);
  await m('mouseMoved', { button: 'none', clickCount: 0 });
  // A click that opens a dialog only returns after the dialog is handled.
  let over = false;
  await Promise.race([(async () => { for (let i = 1; i <= count; i++) { await m('mousePressed', { clickCount: i }); await m('mouseReleased', { clickCount: i }); } })().catch(() => {}), (async () => { while (!tab.dialog && !over) await pause(100); })(), pause(6000)]);
  over = true;
}
const KEYS = { enter: ['Enter', 13, '\r'], tab: ['Tab', 9], escape: ['Escape', 27], esc: ['Escape', 27], backspace: ['Backspace', 8], delete: ['Delete', 46], arrowup: ['ArrowUp', 38], arrowdown: ['ArrowDown', 40], arrowleft: ['ArrowLeft', 37], arrowright: ['ArrowRight', 39], up: ['ArrowUp', 38], down: ['ArrowDown', 40], left: ['ArrowLeft', 37], right: ['ArrowRight', 39], home: ['Home', 36], end: ['End', 35], pageup: ['PageUp', 33], pagedown: ['PageDown', 34], space: [' ', 32, ' '] };
async function press(b, tab, combo) {
  const parts = combo.split('+'), last = parts.pop() || '+', bit = { alt: 1, ctrl: 2, control: 2, meta: 4, shift: 8 };
  const modifiers = parts.reduce((s, p) => { if (!bit[p.toLowerCase()]) throw new UserError(ai('不认识的按键：', 'Unknown key: ') + p); return s | bit[p.toLowerCase()]; }, 0);
  const [key, code, text] = KEYS[last.toLowerCase()] || (last.length === 1 ? [last, last.toUpperCase().charCodeAt(0), last] : []);
  if (!key) throw new UserError(ai('不认识的按键：', 'Unknown key: ') + last);
  const e = { key, windowsVirtualKeyCode: code, modifiers, ...(text && !(modifiers & 7) && { text }), ...(modifiers === 2 && last.toLowerCase() === 'a' && { commands: ['selectAll'] }) };
  await b.call('Input.dispatchKeyEvent', { type: 'keyDown', ...e }, tab.session);
  await b.call('Input.dispatchKeyEvent', { type: 'keyUp', ...e, text: undefined }, tab.session);
}
export const VIEW = new Set(['tabs', 'snapshot', 'screenshot', 'console', 'network']);
const text = t => ({ type: 'text', text: t });

export async function browser(_who, a, until) {
  if (typeof WebSocket === 'undefined') throw new UserError(ai('控制浏览器需要 Node.js 22 或更新版本。', 'Browser control requires Node.js 22 or later.'));
  const b = await connect(), left = () => Math.max(1000, until - Date.now() - 1000);
  const snap = async (tab, note = '') => {
    if (tab.dialog && tab.dialog.type !== 'alert') return [text(note + ai('网页弹出了对话框：“', 'Page dialog: "') + tab.dialog.message + ai('”。用 dialog 处理。', '". Use dialog to handle it.'))];
    await guard(b, tab);
    const s = await js(b, tab, snapshotScript() + '(' + JSON.stringify((a.query || '').toLowerCase()) + ')'), alert = tab.dialog?.message;
    tab.dialog = null;
    return [text(note + (alert ? ai('网页提示：', 'Page message: ') + alert + '\n' : '') + ai('标签页 ', 'Tab ') + tab.id.slice(0, 6) + '  ' + s.title + '\n' + s.url + (s.h > s.vh + 5 ? ai('\n（页面高 ', '\n(Page height ') + s.h + ai('，当前位置 ', ', position ') + s.y + ai('）', ')') : '') + '\n\n' + (s.text || ai('（没有可见文字）', '(no visible text)')) + (s.more ? ai('\n… 内容过长，可用 query 筛选。', '\n… Content truncated. Filter with query.') : ''))];
  };
  if (a.action === 'tabs') return [text(own(b).map((t, i) => t.id.slice(0, 6) + (i ? '' : ai('（当前）', ' (current)')) + '  ' + (t.title || '') + '  ' + t.url).join('\n') || ai('没有打开的标签页。', 'No open tabs.'))];
  if (a.action === 'open') {
    if (!a.url) throw new UserError(ai('需要 url。', 'url is required.'));
    const url = checkAddress(a.url);
    let tab = a.new_tab ? null : own(b)[0];
    if (!tab) {
      const { targetId } = await b.call('Target.createTarget', { url: 'about:blank' });
      tab = { id: targetId, owner: mine(), url: '', title: '', console: [], network: [] };
      b.tabs.set(targetId, tab);
    }
    tab.used = Date.now(); tab.console = []; tab.network = [];
    await ready(b, tab);
    const r = await b.call('Page.navigate', { url }, tab.session, left());
    if (r.errorText) throw new UserError(ai('打不开网页：', 'Cannot open page: ') + r.errorText);
    await settled(b, tab, Math.min(15_000, left()));
    return snap(tab);
  }
  const tab = await current(b, a.tab);
  if (a.action === 'dialog') {
    if (!tab.dialog) return [text(ai('没有对话框。', 'No dialog.'))];
    await b.call('Page.handleJavaScriptDialog', { accept: a.accept !== false, promptText: a.text }, tab.session);
    tab.dialog = null;
    await settled(b, tab);
    return snap(tab);
  }
  if (a.action === 'close') { await b.call('Target.closeTarget', { targetId: tab.id }); b.tabs.delete(tab.id); return [text(ai('已关闭。', 'Closed.'))]; }
  if (a.action === 'console') return [text(tab.console.slice(-80).join('\n') || ai('没有输出。', 'No output.'))];
  if (a.action === 'network' && !a.id) return [text(tab.network.filter(r => !a.query || r.line.toLowerCase().includes(a.query.toLowerCase())).slice(-80).map(r => r.id + '  ' + r.line).join('\n') || ai('没有请求记录。', 'No recorded requests.'))];
  await guard(b, tab);
  switch (a.action) {
    case 'snapshot': return snap(tab);
    case 'network': { const r = await b.call('Network.getResponseBody', { requestId: a.id }, tab.session); return [text(r.base64Encoded ? ai('（二进制内容）', '(binary content)') : r.body.slice(0, 30000))]; }
    case 'screenshot': {
      if (a.full) { const { cssContentSize: s } = await b.call('Page.getLayoutMetrics', {}, tab.session); const h = Math.min(s.height, 6000), k = Math.min(1, 2000 / Math.max(s.width, h)); const r = await b.call('Page.captureScreenshot', { format: 'jpeg', quality: 80, captureBeyondViewport: true, clip: { x: 0, y: 0, width: s.width, height: h, scale: k } }, tab.session); return [{ type: 'image', mimeType: 'image/jpeg', data: r.data }]; }
      return [{ type: 'image', mimeType: 'image/jpeg', data: (await b.call('Page.captureScreenshot', { format: 'jpeg', quality: 80 }, tab.session)).data }];
    }
    case 'click': await mouse(b, tab, a.ref !== undefined ? await spot(b, tab, a.ref) : a.x !== undefined && a.y !== undefined ? a : (() => { throw new UserError(ai('需要 ref，或 x 和 y。', 'Provide ref or both x and y.')); })(), a.double ? 2 : 1, a.right ? 'right' : 'left'); break;
    case 'hover': { const p = await spot(b, tab, a.ref); await b.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...p }, tab.session); break; }
    case 'fill': {
      if (a.text === undefined) throw new UserError(ai('需要 text。', 'text is required.'));
      const kind = await js(b, tab, `(e=>!e?'':e.tagName==='SELECT'?'select':e.type==='checkbox'||e.type==='radio'?'check':'text')(${element(a.ref)})`);
      if (!kind) throw new UserError(ai('编号 ', 'Reference ') + a.ref + ai(' 已失效，请重新 snapshot。', ' expired. Request another snapshot.'));
      if (kind === 'check') throw new UserError(ai('勾选框请用 click。', 'Use click for checkboxes.'));
      if (kind === 'select') { if (!await js(b, tab, `((e,v)=>{const o=[...e.options].find(o=>o.value===v||o.text.trim()===v);if(!o)return false;e.value=o.value;e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true})(${element(a.ref)},${JSON.stringify(a.text)})`)) throw new UserError(ai('没有这个选项：', 'Unknown option: ') + a.text); }
      else {
        await js(b, tab, `(e=>{e.scrollIntoView({block:'center'});e.focus();if(e.select)e.select();else{const r=e.ownerDocument.createRange();r.selectNodeContents(e);const s=e.ownerDocument.getSelection();s.removeAllRanges();s.addRange(r)}})(${element(a.ref)})`);
        if (a.text) await b.call('Input.insertText', { text: a.text }, tab.session); else await press(b, tab, 'Backspace');
        if (a.enter) await press(b, tab, 'Enter');
      }
      break;
    }
    case 'press': if (!a.keys) throw new UserError(ai('需要 keys，例如 Enter。', 'keys is required, for example Enter.')); for (const k of a.keys.split(/\s+/)) await press(b, tab, k); break;
    case 'scroll': await js(b, tab, a.ref !== undefined ? `${element(a.ref)}.scrollIntoView({block:'center'})` : `scrollBy(0,${(a.amount ?? 1) * 0.85}*innerHeight)`); await pause(300); return snap(tab);
    case 'back': await js(b, tab, 'history.back()'); break;
    case 'upload': {
      if (!a.files?.length) throw new UserError(ai('需要 files。', 'files is required.'));
      const o = await b.call('Runtime.evaluate', { expression: element(a.ref) }, tab.session);
      if (!o.result.objectId) throw new UserError(ai('编号 ', 'Reference ') + a.ref + ai(' 已失效，请重新 snapshot。', ' expired. Request another snapshot.'));
      await b.call('DOM.setFileInputFiles', { files: a.files.map(f => resolve(f)), objectId: o.result.objectId }, tab.session);
      break;
    }
    case 'eval': {
      if (!a.code) throw new UserError(ai('需要 code。', 'code is required.'));
      const v = await js(b, tab, a.code, left()).catch(e => { if (/await is only valid|Illegal return|Unexpected token 'return'/.test(e.message)) return js(b, tab, '(async()=>{' + a.code + '})()', left()); throw e; });
      return [text(typeof v === 'string' ? v.slice(0, 40000) : (JSON.stringify(v, null, 1) ?? ai('（没有返回值）', '(no return value)')).slice(0, 40000))];
    }
    case 'wait': {
      if (!a.query) throw new UserError(ai('需要 query：要等待出现的文字。', 'query must specify the text to wait for.'));
      const end = Math.min(Date.now() + 30_000, until - 2000);
      while (Date.now() < end) { if (await js(b, tab, `(document.body?.innerText||'').includes(${JSON.stringify(a.query)})`).catch(() => false)) { a.query = ''; return snap(tab); } await pause(300); }
      throw new UserError(ai('等了一会儿，还没有出现：', 'Timed out waiting for: ') + a.query);
    }
  }
  await settled(b, tab);
  // Follow a click that opened a new page.
  const now = own(b)[0];
  return snap(await ready(b, now), now === tab ? '' : ai('打开了新标签页。\n', 'Opened a new tab.\n'));
}
/** Close one assistant's pages, for example after it was revoked. */
export async function closeTabs(owner) { for (const t of [...(link?.tabs.values() ?? [])]) if (t.owner === owner) await link.call('Target.closeTarget', { targetId: t.id }).catch(() => {}); }
export const disconnect = () => { link?.ws.close(); };
/** Used by the tests: really end the browser. */
export const quitBrowser = async () => { try { await link?.call('Browser.close'); } catch {} };
