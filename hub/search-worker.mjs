import { ai, withLanguage } from './ai-language.mjs';
// Runs off the main thread so a slow regular expression can be stopped.
import fs from 'node:fs';
import path from 'node:path';
import { parentPort, workerData, isMainThread } from 'node:worker_threads';
import { blocked, label, noisy, resolveLocal, fileMask, unavailableLabel } from './paths.mjs';
import { scope } from './config.mjs';
import { decode, SKIP, clipText } from './files.mjs';

export function globToRegExp(glob) {
  let re = '', depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '{') { re += '(?:'; depth++; }
    else if (c === '}' && depth) { re += ')'; depth--; }
    else if (c === ',' && depth) re += '|';
    else re += c.replace(/[.+^$()|[\]\\{}]/g, '\\$&');
  }
  return new RegExp('^' + re + ')'.repeat(depth) + '$', 'i');
}

const OUTPUT_BUDGET = 90000;
const SNIPPET_LENGTH = 300;
function search({ base, query, regex, glob, names, context, limit, matchCase, budget, labels, maxDepth, includeHidden=true }) {
  const re = new RegExp(regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), matchCase ? '' : 'i');
  const only = glob && globToRegExp(glob.replaceAll('\\', '/'));
  const matches = [], dirs = [base], until = Date.now() + budget;
  let scannedFiles = 0, skippedFiles = 0, hitCount = 0, reason, used = 0;
  const single = fs.statSync(base).isFile();
  const short = (rows, index) => ({ line: index + 1, text: clipText(rows[index], SNIPPET_LENGTH) });
  const add = match => {
    hitCount++;
    if (matches.length >= limit) { reason = 'limit'; return false; }
    // Drop context first. Count any observed but omitted matching line.
    const cost = m => (JSON.stringify(m).length + 30) * 2;
    if (used + cost(match) > OUTPUT_BUDGET && match.before) {
      delete match.before;
      delete match.after;
      match.excerptTruncated = true;
    }
    const size = cost(match);
    if (used + size > OUTPUT_BUDGET) { reason = 'budget'; return false; }
    used += size;
    matches.push(match);
    return true;
  };
  const visit = file => {
    const rel = single ? path.basename(file) : path.relative(base, file).replaceAll('\\', '/');
    if (only && !only.test(glob.includes('/') ? rel : path.basename(file))) return;
    const safePath = label(file, labels);
    if (safePath === unavailableLabel()) { skippedFiles++; return; }
    let doc;
    try {
      if (resolveLocal(file, { noLink: true }) !== file) { skippedFiles++; return; }
      scannedFiles++;
      if (!names) {
        const stat = fs.statSync(file);
        if (stat.size > 2 * 1048576 || !stat.isFile()) { skippedFiles++; return; }
        doc = decode(fs.readFileSync(file));
      }
    } catch { skippedFiles++; return; }
    if (names) {
      if (re.test(fileMask(rel))) add({ path: safePath, kind: 'name' });
      return;
    }
    if (!doc) { skippedFiles++; return; }
    const rows = fileMask(doc.text).split(/\r\n|\n|\r/);
    if (rows.length > 1 && !rows.at(-1)) rows.pop();
    for (let i = 0; i < rows.length; i++) {
      if (Date.now() > until) { reason = 'budget'; return; }
      if (!re.test(rows[i])) continue;
      const match = { path: safePath, kind: 'content', ...short(rows, i) };
      if (rows[i].length > SNIPPET_LENGTH) match.excerptTruncated = true;
      if (context) {
        const first = Math.max(0, i - context), last = Math.min(rows.length - 1, i + context);
        match.before = Array.from({ length: i - first }, (_, n) => short(rows, first + n));
        match.after = Array.from({ length: last - i }, (_, n) => short(rows, i + 1 + n));
        for (let j = first; j <= last; j++) if (rows[j].length > SNIPPET_LENGTH) match.excerptTruncated = true;
      }
      if (!add(match)) return;
    }
  };
  if (single) visit(base);
  else for (let next = 0; next < dirs.length && !reason; next++) {
    const dir = dirs[next];
    const level=dir===base?0:path.relative(base,dir).split(path.sep).length;
    dirs[next] = undefined;
    let items;
    try {
      if (resolveLocal(dir, { noLink: true }) !== dir) { skippedFiles++; continue; }
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch { skippedFiles++; continue; }
    for (const it of items.sort((a, b) => a.name.localeCompare(b.name))) {
      if (Date.now() > until || scannedFiles >= (names ? 1_000_000 : 60_000)) { reason = 'budget'; break; }
      const abs = path.join(dir, it.name);
      if (it.isSymbolicLink() || blocked(abs) || (!includeHidden&&it.name.startsWith('.'))) continue;
      if (it.isDirectory()) {
        if ((maxDepth===undefined||level+1<maxDepth)&&!SKIP.has(it.name.toLowerCase()) && !noisy(abs)) dirs.push(abs);
      } else if (it.isFile()) visit(abs);
      if (reason) break;
    }
  }
  return { matches, hitCount, returned: matches.length, scannedFiles, skippedFiles, truncated: !!reason,
    ...(reason && { reason }) };
}

if (!isMainThread && workerData?.search) withLanguage(workerData.aiLanguage, () => {
  try {
    const data = scope.run({ perm: workerData.perm ? () => workerData.perm : undefined }, search, workerData.search);
    parentPort.postMessage({ data });
  } catch (e) {
    parentPort.postMessage({ error: e instanceof SyntaxError ? ai('正则表达式无效。请检查表达式。', 'Invalid regular expression. Check the pattern.') : ai('无法完成搜索。', 'Search failed.'),
      code: e instanceof SyntaxError ? 'INVALID_REGEX' : 'SEARCH_FAILED' });
  }
});
