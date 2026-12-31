import { ai } from './ai-language.mjs';
// Hands larger work to other assistants installed on this computer. Each one
// has to be switched on by the user, because it spends that product's quota.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config, UserError } from './config.mjs';
import { label } from './paths.mjs';
import { run, which } from './jobs.mjs';

const WIN = process.platform === 'win32';
const HOMEDIR = os.homedir(), LOCAL = process.env.LOCALAPPDATA || '';
const newest = (dir, exe) => { try { return fs.readdirSync(dir).map(n => path.join(dir, n, exe)).filter(f => fs.existsSync(f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0]; } catch {} };
const first = (...list) => list.find(f => f && fs.existsSync(f)) || '';
// `edit` lets the program change files by itself, `full` matches the "never ask" mode.
export const AGENTS = {
  claude: { title: 'Claude Code', find: () => which('claude') || first(path.join(HOMEDIR, WIN ? '.local/bin/claude.exe' : '.local/bin/claude')), stdin: true,
    args: (full, model) => ['-p', '--output-format', 'text', '--permission-mode', full ? 'bypassPermissions' : 'acceptEdits', ...(model ? ['--model', model] : [])] },
  codex: { title: 'OpenAI Codex', find: () => which('codex') || WIN && LOCAL && newest(path.join(LOCAL, 'OpenAI/Codex/bin'), 'codex.exe') || '', stdin: true,
    args: (full, model) => ['exec', '--skip-git-repo-check', '--sandbox', full ? 'danger-full-access' : 'workspace-write', ...(model ? ['-m', model] : []), '-'] },
  gemini: { title: 'Gemini CLI', find: () => which('gemini'), stdin: true, args: (full, model) => ['--approval-mode', full ? 'yolo' : 'auto_edit', ...(model ? ['-m', model] : [])] },
  agy: { title: 'Antigravity', find: () => which('agy') || (WIN && LOCAL && first(path.join(LOCAL, 'agy/bin/agy.exe')) || ''), args: (full, model, text) => ['-p', text, ...(full ? ['--dangerously-skip-permissions'] : []), ...(model ? ['--model', model] : [])] },
  opencode: { title: 'OpenCode', find: () => which('opencode'), args: (_full, model, text) => ['run', ...(model ? ['-m', model] : []), text] }
};
export const installed = () => Object.entries(AGENTS).map(([id, a]) => ({ id, title: a.title, file: a.find(), on: config().agents[id] === true }));

function skills() {
  const out = [];
  for (const dir of ['.claude/skills', '.codex/skills', '.gemini/skills', '.agents/skills'].map(d => path.join(HOMEDIR, d))) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch {}
    for (const n of names) {
      const file = path.join(dir, n, 'SKILL.md');
      if (fs.existsSync(file)) out.push({ id: path.basename(path.dirname(dir)).slice(1) + '/' + n, file, about: /^description:\s*(.+)$/m.exec(fs.readFileSync(file, 'utf8').slice(0, 4000))?.[1]?.slice(0, 200) || '' });
    }
  }
  return out;
}
/** Recent conversations of Claude Code and Codex, newest first. */
function sessions() {
  const out = [], walk = (dir, kind, depth) => {
    let items = [];
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch {}
    for (const it of items) {
      const f = path.join(dir, it.name);
      if (it.isDirectory() && depth) walk(f, kind, depth - 1);
      else if (it.isFile() && it.name.endsWith('.jsonl')) out.push({ kind, file: f, id: kind + ':' + path.basename(f, '.jsonl'), at: fs.statSync(f).mtimeMs });
    }
  };
  walk(path.join(HOMEDIR, '.claude/projects'), 'claude', 1);
  walk(path.join(HOMEDIR, '.codex/sessions'), 'codex', 3);
  return out.sort((a, b) => b.at - a.at);
}
function messages(file, bytes = 3e6) {
  const size = fs.statSync(file).size, fd = fs.openSync(file, 'r'), buf = Buffer.alloc(Math.min(size, bytes));
  try { fs.readSync(fd, buf, 0, buf.length, size - buf.length); } finally { fs.closeSync(fd); }
  const out = [];
  for (const line of buf.toString('utf8').split('\n')) try {
    const j = JSON.parse(line), m = j.message ?? (j.payload?.type === 'message' ? j.payload : null);
    if (!m || !['user', 'assistant'].includes(m.role) || j.isMeta) continue;
    const t = typeof m.content === 'string' ? m.content : (m.content || []).filter(c => /text$/.test(c.type)).map(c => c.text).join('\n');
    if (t.trim() && !/^\s*<(?:system-reminder|environment_context|command-|local-command)/.test(t)) out.push((m.role === 'user' ? ai('用户：', 'User: ') : ai('助手：', 'Assistant: ')) + t.trim());
  } catch {}
  return out;
}

/** Returns a job for `run`, or text for everything else. */
export function agents(who, { action, agent, prompt, cwd, model, timeout, id, limit }) {
  if (action === 'list') return installed().map(a => a.id + '  ' + a.title + '  ' + (a.file ? a.on ? ai('可用', 'Available') : ai('已安装，用户还没有在控制面板打开', 'Installed, disabled in the panel') : ai('没有安装', 'Not installed'))).join('\n');
  if (action === 'skills') return skills().map(s => s.id + '  ' + s.about).join('\n') || ai('没有找到技能。', 'No skills found.');
  if (action === 'skill') {
    const s = skills().find(s => s.id === id || s.id.endsWith('/' + id));
    if (!s) throw new UserError(ai('没有这个技能，请先用 skills 查看。', 'Unknown skill. Check skills first.'));
    return fs.readFileSync(s.file, 'utf8').slice(0, 40000);
  }
  if (action === 'sessions') return sessions().slice(0, limit).map(s => s.id + '  ' + new Date(s.at).toLocaleString(ai('zh-CN', 'en-US')) + '  ' + (messages(s.file, 400_000).find(m => m.startsWith(ai('用户', 'User'))) || '').replace(/\s+/g, ' ').slice(0, 90)).join('\n') || ai('没有找到历史对话。', 'No past sessions found.');
  if (action === 'session') {
    const s = sessions().find(s => s.id === id);
    if (!s) throw new UserError(ai('没有这个对话，请先用 sessions 查看。', 'Unknown session. Check sessions first.'));
    return messages(s.file).slice(-limit).map(m => m.slice(0, 3000)).join('\n\n') || ai('（没有可显示的文字）', '(no displayable text)');
  }
  const a = Object.hasOwn(AGENTS, agent || '') && AGENTS[agent];
  if (!a) throw new UserError(ai('需要 agent，可选：', 'agent is required. Choose from: ') + Object.keys(AGENTS).join(ai('、', ', ')));
  if (config().agents[agent] !== true) throw new UserError(a.title + ai(' 还没有打开。请用户在控制面板的“功能”里打开。', ' is disabled. Ask the user to enable it under Features in the panel.'));
  const file = a.find();
  if (!file) throw new UserError(ai('没有找到 ', 'Not found: ') + a.title + ai('。', '.'));
  if (!prompt?.trim()) throw new UserError(ai('需要 prompt。', 'prompt is required.'));
  if (model && !/^[\w.:/@-]{1,80}$/.test(model)) throw new UserError(ai('model 格式无效。', 'Invalid model name.'));
  if (!a.stdin && (/\.(?:cmd|bat)$/i.test(file) || prompt.length > 20_000)) throw new UserError(a.title + ai(' 的这种安装方式或这么长的说明暂不支持，请换一个助手。', ' cannot handle this installation type or prompt length. Choose another assistant.'));
  return run(who, { command: prompt, shell: a.title, cwd, timeout, stdin: a.stdin ? prompt : undefined, exec: { file, args: a.args(config().mode === 'full', model, prompt), keepEnv: true } });
}
