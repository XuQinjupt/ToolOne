import { ai } from './ai-language.mjs';
import * as z from 'zod/v4';
import { UserError } from './config.mjs';

const alias = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const denied = new Set(['__proto__', 'constructor', 'prototype']);
const positions = new Set(['write_file.content', 'search.query', 'ask_user.message', 'notes.text']);
const legacy = new Set(['text','content','query','message','stdin','prompt']);
const text = text => ({ type: 'text', text });
const fail = (code, message) => { throw Object.assign(new UserError('[' + code + '] ' + message), { code }); };
const invalid = reason => fail('BATCH_REFERENCE', reason);
const status = z.enum(['ok','failed','pending','incomplete']);
const inputSchema = () => ({
  steps: z.array(z.strictObject({
    id: z.string().regex(alias).optional().describe(ai('本批唯一名称，以字母开头。也可按步骤号从 1 引用。', 'Unique name starting with a letter. Steps can also be referenced by number starting at 1.')),
    tool: z.string().min(1).max(100), args: z.record(z.string(), z.unknown()).default({}),
    onError: z.enum(['stop', 'continue']).optional()
  })).min(2).max(15),
  continue_on_error: z.boolean().default(false),
  returnMode: z.enum(['all', 'summary', 'last']).default('all'),
  maxOutputChars: z.number().int().min(1000).max(200000).default(90000)
});
function outputSchema(jobFields) {
  const step = z.strictObject({
    index: z.number().int(), id: z.string().optional(), tool: z.string(), status, invoked: z.boolean(),
    jobs: z.array(z.strictObject(jobFields)).optional(),
    changeId: z.string().optional(), replayed: z.boolean().optional(),
    versions: z.array(z.strictObject({ path: z.string(), sha256: z.string() })).optional(),
    errorCode: z.string().optional(), truncated: z.boolean().optional()
  });
  return z.strictObject({ status, total: z.number().int(), executed: z.number().int(),
    failed: z.number().int(), skipped: z.number().int(), steps: z.array(step),
    truncated: z.boolean().optional(), errorCode: z.string().optional() });
}

// Compile only the original request. A string substituted later is always data.
function compile(steps, known) {
  const seen = new Map();
  let total = 0;
  return steps.map(({ tool, args, id }, index) => {
    if (tool === 'batch') invalid(ai('batch 不能嵌套。', 'Nested batches are unsupported.'));
    if (!known(tool)) invalid(ai('第 ', 'Step ') + (index + 1) + ai(' 步工具不存在或没有对你开放。', ' uses an unknown or unavailable tool.'));
    if (id && (seen.has(id) || denied.has(id))) invalid(ai('步骤名称重复或不可用。', 'Duplicate or reserved step name.'));
    const fields = new Map();
    function scan(value, key, depth) {
      if (depth > 32) invalid(ai('参数嵌套超过上限。', 'Arguments nested too deeply.'));
      if (value && typeof value === 'object') {
        for (const sub of Object.values(value)) scan(sub, key, depth + 1);
        return;
      }
      if (typeof value !== 'string' || !value.includes('{{')) return;
      const allow = depth === 0 && positions.has(tool + '.' + key);
      const old = depth === 0 && legacy.has(key);
      const tokens = [];
      let pos = 0, count = 0;
      for (const m of value.matchAll(/\\?\{\{(steps\.[^{}]*|\d+)\}\}/g)) {
        const numeric = /^\d+$/.test(m[1]);
        if (numeric && !old) continue; // RC5 left {{1}} literal in commands, paths, etc.
        const literal = value.slice(pos, m.index);
        if (literal.includes('{{steps.')) invalid(ai('步骤引用格式错误。', 'Invalid step reference syntax.'));
        tokens.push(literal);
        pos = m.index + m[0].length;
        if (m[0].startsWith('\\')) {
          tokens.push(m[0].slice(1));
          continue;
        }
        if (!numeric && !allow) fail('BATCH_TARGET_FORBIDDEN', ai('第 ', 'Step ') + (index + 1) + ai(' 步该参数不允许引用结果。', ' cannot reference results in this parameter.'));
        if (++count > 32 || ++total > 128) invalid(ai('引用次数超限。', 'Too many references.'));
        const [ref, channel, ...path] = numeric ? [m[1], 'text'] : m[1].split('.').slice(1);
        const n = /^[1-9]\d*$/.test(ref) ? Number(ref) - 1 : seen.get(ref);
        if (!Number.isSafeInteger(n) || n < 0 || n >= index) invalid(ai('只能引用已排在前面的步骤。', 'Only earlier steps can be referenced.'));
        if (!(channel === 'text' && !path.length || channel === 'json' && path.length && path.length <= 12))
          invalid(ai('请引用 text 或 json 下的标量字段。', 'Reference text or a scalar field under json.'));
        if (path.some(k => denied.has(k) || !/^(?:[A-Za-z_][\w-]*|0|[1-9]\d*)$/.test(k))) invalid(ai('结果字段不可访问。', 'Result field unavailable.'));
        tokens.push({ n, channel, path });
      }
      const tail = value.slice(pos);
      if (tail.includes('{{steps.')) invalid(ai('步骤引用格式错误。', 'Invalid step reference syntax.'));
      if (pos) fields.set(key, [...tokens, tail]);
    }
    for (const [key, value] of Object.entries(args)) scan(value, key, 0);
    if (id) seen.set(id, index);
    return fields;
  });
}

function valueOf({ n, channel, path }, results) {
  const { data, body, status, clipped } = results[n];
  if (status !== 'ok') invalid(ai('第 ', 'Step ') + (n + 1) + ai(' 步没有成功完成。', ' did not complete successfully.'));
  if (channel === 'text') {
    if (clipped || data?.partial || data?.truncated || data?.outputIncomplete || data?.page?.truncated ||
        data?.files?.some(f => f.diffTruncated) || data?.items?.some(x => x.truncated || !x.ok) ||
        data?.jobs?.some(j => ['running','waiting'].includes(j.state) || j.outputIncomplete))
      invalid(ai('拒绝引用不完整的正文。', 'Cannot reference incomplete text.'));
    return body;
  }
  let current = data;
  for (const key of path) {
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, key) ||
        (Array.isArray(current) && !/^\d+$/.test(key))) invalid(ai('找不到引用字段。', 'Referenced field not found.'));
    if (current.ok === false || ['waiting','running'].includes(current.state)) invalid(ai('条目失败或未结束。', 'Item failed or is still pending.'));
    if ((current.truncated || current.diffTruncated || current.outputIncomplete || current.excerptTruncated) &&
        ['text','output','diff','before','after','page','streams'].includes(key)) invalid(ai('不能引用不完整的数据。', 'Cannot reference incomplete data.'));
    current = current[key];
  }
  if (current !== null && !['number','boolean','string'].includes(typeof current)) invalid(ai('请选择标量字段。', 'Choose a scalar field.'));
  return String(current);
}
function fill(args, compiled, results) {
  const copy = { ...args };
  for (const [key, tokens] of compiled) {
    let value = '';
    for (const token of tokens) {
      value += typeof token === 'string' ? token : valueOf(token, results);
      if (value.length > 2_000_000) invalid(ai('替换后的参数太长。', 'Substituted argument is too long.'));
    }
    copy[key] = value;
  }
  return copy;
}

// Only allowlisted accounting fields survive. No echo of input arguments or nested tool bodies.
function receipt(data, jobFields) {
  if (!data) return {};
  const jobs = data.job ? [data] : data.jobs;
  const out = {};
  if (jobs) out.jobs = jobs.map(job => Object.fromEntries(Object.keys(jobFields)
    .filter(k => job[k] !== undefined).map(k => [k, job[k]])));
  if (data.changeId) {
    out.changeId = data.changeId;
    if (data.versions) out.versions = data.versions;
    if (data.replayed !== undefined) out.replayed = data.replayed;
  }
  return out;
}
function render(records, mode, limit, note) {
  const content = [];
  let clipped = false, imageBudget = 7_000_000;
  for (const { item, blocks } of records) {
    content.push(text(ai('##### 第 ', '##### Step ') + item.index + ai(' 步 ', ' ') + item.tool + (item.id ? ' (' + item.id + ')' : '') +
      ' · ' + item.status + (item.errorCode ? ' [' + item.errorCode + ']' : '') +
      (item.changeId ? ' · ' + item.changeId : '') + (item.jobs?.length ? ' · ' + item.jobs.map(j => j.job).join(', ') : '') + '\n'));
    if (mode === 'summary' || mode === 'last' && item.index !== records.length) continue;
    for (const block of blocks) {
      if (block.type === 'text') {
        let len = Math.min(block.text.length, limit);
        if (len < block.text.length) {
          if (len && /[\uD800-\uDBFF]/.test(block.text[len - 1])) len--;
          item.truncated = clipped = true;
        }
        if (len) content.push(text(block.text.slice(0, len)));
        limit -= len;
      } else if (block.type === 'image' && block.data.length <= imageBudget) {
        content.push(block);
        imageBudget -= block.data.length;
      } else item.truncated = clipped = true;
    }
  }
  if (clipped) content.push(text(ai('结果超过显示预算，已截断。请按任务或文件单独读取。', 'Display limit reached. Read each job or file separately.')));
  if (note) content.push(text(note));
  return { content, clipped };
}

export function batchTool({ call, jobFields, notifyProgress, known, permissionKey }) {
  return { title: ai('连续执行多步', 'Run a sequence'), hint: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    about: ai('按序执行 2–15 步。步骤 id 可选。可在 write_file.content、search.query、notes.text、ask_user.message 插入 {{steps.scan.json.hitCount}}、{{steps.1.text}}。步骤从 1 开始，数组从 0 开始。保留原 {{1}} 用法。onError 控制单步失败策略。返回 all、summary 或 last。已执行步骤不会自动回滚。', 'Run 2–15 steps in order with optional IDs. Use {{steps.scan.json.hitCount}} or {{steps.1.text}} in write_file.content, search.query, notes.text or ask_user.message. Steps start at 1, arrays at 0. Legacy {{1}} works. Set onError per step. Return all, summary or last. Completed steps are not rolled back automatically.'),
    input: inputSchema(), output: outputSchema(jobFields),
    run: async ({ steps, continue_on_error: go, returnMode, maxOutputChars }, who, until, extra) => {
      const total = steps.length, initial = permissionKey();
      let plans;
      try { plans = compile(steps, known); }
      catch (e) {
        if (!(e instanceof UserError)) throw e;
        return { isError: true, content: [text(e.message)], structuredContent: { status: 'failed', total, failed: 0,
          executed: 0, skipped: total, steps: [], errorCode: e.code } };
      }
      const records = [];
      let note = '', failed = 0;
      for (const [i, s] of steps.entries()) {
        if (extra?.signal?.aborted || Date.now() > until - 2000 || permissionKey() !== initial) {
          note = ai('请求已取消、权限变更或时间用完，后面的步骤没有执行。', 'Request canceled, permissions changed or time expired. Remaining steps skipped.');
          break;
        }
        let r, invoked = false;
        try {
          const args = fill(s.args, plans[i], records);
          invoked = true;
          r = await call(s.tool, args, who, until, { signal: extra?.signal });
        } catch (e) {
          if (!(e instanceof UserError)) throw e;
          r = { isError: true, content: [text(e.message)] };
        }
        const data = r.structuredContent, blocks = r.content;
        const status = r.isError ? 'failed' : data?.status ?? 'ok';
        let body = blocks.filter(b => b.type === 'text').map(b => b.text).join('\n');
        if (data?.state === 'done' || s.tool === 'process' && s.args.action !== 'list' && data?.jobs?.[0]?.state === 'done')
          body = data.page ? data.page.output.trimEnd() : body.slice(body.indexOf('\n') + 1);
        const item = { index: i + 1, tool: s.tool, ...(s.id && { id: s.id }), status, invoked, ...receipt(data, jobFields) };
        if (status === 'failed') {
          failed++;
          item.errorCode = body.match(/^\[([A-Z_]+)\]/)?.[1] ?? 'STEP_FAILED';
        }
        records.push({ item, status, data, blocks, body: body.slice(0, 200000), clipped: body.length > 200000 });
        await notifyProgress(extra, i + 1, ai('第 ', 'Step ') + (i + 1) + ai(' 步 · ', ' · ') + status, total);
        if (status !== 'ok' && !(s.onError ? s.onError === 'continue' : go)) {
          if (i + 1 < total) note = ai('已停在第 ', 'Stopped at step ') + (i + 1) + ai(' 步，后面的步骤没有执行。', '. Remaining steps skipped.');
          break;
        }
      }
      const { content, clipped } = render(records, returnMode, maxOutputChars, note);
      const executed = records.length, skipped = total - executed;
      const status = failed ? 'failed' : records.some(r => r.status === 'pending') ? 'pending' : skipped ? 'incomplete' : 'ok';
      return { content, structuredContent: { status, total, executed, failed, skipped,
        steps: records.map(r => r.item), ...(clipped && { truncated: true }) }, ...((failed || skipped) && { isError: true }) };
    }
  };
}
