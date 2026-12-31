import { ai } from './ai-language.mjs';
// Talks to desktop.ps1. The helper is started on first use and kept for speed.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { HUB, scope, UserError } from './config.mjs';
import { resolve } from './paths.mjs';
import { PS, cleanEnv, killTree } from './jobs.mjs';

let host, idle, next = 1;
const waiting = new Map();
/** One request to the helper. Requests run one after another. */
export function win(request, ms = 40_000) {
  if (process.platform !== 'win32') throw new UserError(ai('这个功能只支持 Windows。', 'This feature requires Windows.'));
  if (!host) {
    const me = host = spawn(PS, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', path.join(HUB, 'desktop.ps1')], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: cleanEnv() });
    let buf = '', err = '';
    me.stdin.on('error', () => {});
    me.stdout.setEncoding('utf8').on('data', d => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
        let r; try { r = JSON.parse(buf.slice(0, i)); } catch { continue; }
        const w = waiting.get(r.id);
        waiting.delete(r.id);
        if (r.error) w?.fail(new UserError(r.error)); else w?.done(r);
      }
    });
    me.stderr.setEncoding('utf8').on('data', d => { err = (err + d).slice(-600); });
    const end = () => { if (host === me) host = undefined; for (const [id, w] of waiting) if (w.host === me) { waiting.delete(id); w.fail(new UserError(ai('Windows 自动化进程意外退出。', 'The Windows automation process exited unexpectedly.') + err.trim().slice(0, 300))); } };
    me.on('error', end); me.on('close', end);
  }
  clearTimeout(idle);
  idle = setTimeout(closeDesktop, 10 * 60_000); idle.unref();
  const me = host, id = next++;
  return new Promise((done, fail) => {
    const t = setTimeout(() => { waiting.delete(id); fail(new UserError(ai('操作超过 ', 'Operation exceeded ') + ms / 1000 + ai(' 秒没有完成，目标程序可能没有响应。', ' seconds. Target application may be unresponsive.'))); killTree(me); if (host === me) host = undefined; }, ms);
    waiting.set(id, { host: me, done: v => { clearTimeout(t); done(v); }, fail: e => { clearTimeout(t); fail(e); } });
    me.stdin.write(JSON.stringify({ ...request, id, english: ai(false, true) }) + '\n');
  });
}
export function closeDesktop() { const h = host; host = undefined; killTree(h); }

// Two assistants must not fight over one mouse. The turn ends after a quiet minute.
export const turn = { owner: null, name: '', until: 0 };
export function release() { turn.until = 0; }
function take(who) {
  const me = scope.getStore()?.grant || 'local';
  if (turn.until > Date.now() && turn.owner !== me) throw new UserError('“' + turn.name + ai('”正在操作桌面，请过一分钟再试，或请用户在控制面板释放。', '" is using the desktop. Retry in one minute or ask the user to release control in the panel.'));
  Object.assign(turn, { owner: me, name: who, until: Date.now() + 60_000 });
}
const image = data => ({ type: 'image', mimeType: 'image/jpeg', data });
const text = t => ({ type: 'text', text: t });
export const LOOK = new Set(['windows', 'screenshot', 'controls', 'read_text', 'find_image']);

export async function desktop(who, a) {
  const { action, file, ...rest } = a, q = { ...rest, do: action };
  if (!LOOK.has(action)) take(who);
  if (file) { q.file = resolve(file); q.picture = /\.(?:png|jpe?g|bmp|gif|tiff?)$/i.test(file) && a.as !== 'file'; if (!fs.existsSync(q.file)) throw new UserError(ai('文件不存在：', 'File not found: ') + file); }
  if (action === 'find_image' && !file) throw new UserError(ai('需要 file：要找的小图。', 'file must specify the image to locate.'));
  if (action === 'window' && (!a.window || !a.state || a.state === 'move' && [a.x, a.y, a.width, a.height].some(v => v === undefined))) throw new UserError(ai('需要 window 和 state；移动时还需要 x、y、width、height。', 'Provide window and state. Moving also requires x, y, width and height.'));
  if (['type', 'set_text'].includes(action) && a.text === undefined || action === 'key' && !a.keys) throw new UserError(action === 'key' ? ai('需要 keys，例如 ctrl+s。', 'keys is required, for example ctrl+s.') : ai('需要 text。', 'text is required.'));
  if (action === 'drag' && [a.x, a.y, a.to_x, a.to_y].some(v => v === undefined)) throw new UserError(ai('需要 x、y、to_x、to_y。', 'Provide x, y, to_x and to_y.'));
  const r = await win(q);
  const view = async () => { // Show the result of an action when asked to.
    if (!a.look) return [];
    await new Promise(f => setTimeout(f, 500));
    try { const s = await win({ do: 'screenshot', window: a.window, screen: a.screen }); return [image(s.data)]; } catch (e) { return [text(ai('（截图失败：', ' (screenshot failed: ') + e.message + ai('）', ')'))]; }
  };
  switch (action) {
    case 'windows': return [text(ai('屏幕：', 'Screens: ') + r.screens.map((s, i) => i + 1 + ai('号 ', ': ') + s).join(ai('，', ', ')) + '\n' + r.list.filter(w => !w.own).map(w => w.id + '  ' + w.app + '  “' + w.title + '”  ' + w.w + '×' + w.h + (w.min ? ai('（最小化）', ' (minimized)') : '') + (w.active ? ai('（当前）', ' (current)') : '')).join('\n'))];
    case 'screenshot': return [text(ai('截图 ', 'Screenshot ') + r.w + '×' + r.h + ai('。点击时直接用这张图上的坐标，并传同一个 window 或 screen。', '. Click using coordinates from this image and the same window or screen.')), image(r.data)];
    case 'controls': return [text(r.list.map(e => e.r + '  ' + e.type + '  ' + (e.name || '').replace(/\s+/g, ' ').slice(0, 120) + (e.value ? '  = ' + String(e.value).replace(/\s+/g, ' ').slice(0, 200) : '') + (e.off ? ai('  （不可用）', '  (unavailable)') : '') + '  @' + e.x + ',' + e.y).join('\n') || ai('没有找到控件。这个程序可能不支持，请改用 screenshot 或 read_text。', 'No controls found. Try screenshot or read_text if this app does not expose controls.'))];
    case 'read_text': {
      const want = (a.query || '').toLowerCase().split('|').map(s => s.trim()).filter(Boolean), hits = [];
      for (const l of r.list) {
        if (!want.length) { hits.push(l); continue; }
        if (!want.some(w => l.t.toLowerCase().includes(w))) continue;
        // Point at the matching words rather than the middle of a long line.
        const w = l.words.filter(x => want.some(k => k.includes(x.t.toLowerCase()) || x.t.toLowerCase().includes(k)));
        hits.push(w.length ? { t: l.t, x: Math.round(w.reduce((s, x) => s + x.x, 0) / w.length), y: w[0].y } : l);
      }
      return [text(hits.map(l => l.t + (file ? '' : '  @' + l.x + ',' + l.y)).join('\n') || (want.length ? ai('没有找到这些文字。', 'No matching text.') : ai('没有识别到文字。', 'No text recognized.')))];
    }
    case 'find_image': return [text(r.list.map(h => '@' + h.x + ',' + h.y + ai('  相似度 ', '  similarity ') + h.score).join('\n') || ai('没有找到相似的图。可以降低 min 再试。', 'No similar image found. Try lowering min.'))];
    case 'clipboard': return r.ok ? [text(ai('已放进剪贴板。', 'Copied to clipboard.'))] : [text((r.text || '') + (r.files?.length ? ai('\n文件：', '\nFiles: ') + r.files.join(ai('、', ', ')) : '') || (r.data ? ai('剪贴板里是图片。', 'Clipboard contains an image.') : ai('剪贴板是空的。', 'Clipboard is empty.'))), ...(r.data ? [image(r.data)] : [])];
    default: return [text(ai('完成', 'Done') + (r.how ? ai('（', ' (') + r.how + ai('）', ')') : '') + ai('。', '.')), ...await view()];
  }
}
