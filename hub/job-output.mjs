import { secretMask } from './config.mjs';

const LIMIT = 2_000_000, HISTORY_TAIL = 128_000;
const CHANNELS = { stdout: 'o', stderr: 'e' };
const patterns = [
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, prefix: '-----BEGIN ' + 'PRIVATE KEY-----' },
  { re: /\b(?:tok1_|tos1_|sk-|gh[pousr]_|github_pat_|glpat-|xox[abpr]-|npm_|hf_|AIza|AKIA)[A-Za-z0-9_-]*/g, prefix: 'sk-' },
  { re: /\beyJ[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*){0,2}/g, prefix: 'eyJ' },
  { re: /(\bBearer[ \t]+)[A-Za-z0-9._~+/=-]*/gi, prefix: 'Bearer ' },
  { re: /("[\w.-]*(?:token|secret|password|passwd|api_?key|private_?key|secretpath)"\s*:\s*")[^"\r\n]*/gi, prefix: '"token":"' },
];
export const safeStart = (s, n) => n + (n < s.length && /[\uDC00-\uDFFF]/.test(s[n]) ? 1 : 0);
export const safeEnd = (s, n) => n - (n > 0 && n < s.length && /[\uD800-\uDBFF]/.test(s[n - 1]) ? 1 : 0);

// A credential can be open when a page is requested or when the oldest data
// is retired. Keep a delimiter rule across the cut, without keeping the secret.
function protect(raw, context = '', cut = 0) {
  const input = context + raw, origin = context.length, boundary = origin + cut;
  const spans = [];
  let carry;
  for (const { re, prefix } of patterns) for (const m of input.matchAll(re)) {
    const start = m.index + (m[1]?.length ?? 0), end = m.index + m[0].length;
    if (end <= start) continue;
    spans.push([start, end]);
    if (cut && start < boundary && boundary < end && (!carry || carry.start > start)) carry = { start, prefix };
  }
  const nextContext = cut ? carry?.prefix ?? input.slice(Math.max(0, boundary - 160), boundary) : context;
  spans.sort((a, b) => a[0] - b[0]);
  let end = origin;
  const chunks = [], marker = secretMask();
  for (let i = 0; i < spans.length; i++) {
    let [first, last] = spans[i];
    if (last <= end) continue;
    while (i + 1 < spans.length && spans[i + 1][0] < last) last = Math.max(last, spans[++i][1]);
    first = Math.max(first, end);
    const length = last - first;
    chunks.push(input.slice(end, first), length < marker.length ? '•'.repeat(length) : marker.padEnd(length, '•'));
    end = last;
  }
  chunks.push(input.slice(end));
  return { text: chunks.join(''), context: nextContext };
}

function split(raw, tags) {
  const parts = { o: [], e: [] };
  for (const m of tags.matchAll(/o+|e+/g)) parts[m[0][0]].push(raw.slice(m.index, m.index + m[0].length));
  return { o: parts.o.join(''), e: parts.e.join('') };
}

export function appendOutput(job, value, channel) {
  const tag = CHANNELS[channel] || 's';
  job.out += value;
  if (job.tags !== undefined) {
    job.tags += tag.repeat(value.length);
    if (tag !== 's') job.totals[tag] += value.length;
  }
  if (job.out.length <= LIMIT) return;
  const cut = safeStart(job.out, job.out.length - LIMIT);
  job.outputContext ||= {};
  job.outputContext.combined = protect(job.out, job.outputContext.combined, cut).context;
  if (job.tags !== undefined) {
    const views = split(job.out, job.tags), removed = split(job.out.slice(0, cut), job.tags.slice(0, cut));
    for (const tag of ['o', 'e']) {
      if (removed[tag].length) job.outputContext[tag] = protect(views[tag], job.outputContext[tag], removed[tag].length).context;
    }
    job.tags = job.tags.slice(cut);
  }
  job.dropped += cut;
  job.out = job.out.slice(cut);
}

export function outputView(job, mask) {
  const tagged = job.tags?.length === job.out.length && job.totals;
  const view = { combined: { text: job.out, dropped: job.dropped } };
  if (!tagged) {
    if (mask) view.combined.text = protect(job.out, job.outputContext?.combined).text;
    return view;
  }
  const parts = split(job.out, job.tags);
  for (const tag of ['o', 'e']) {
    view[tag] = { text: mask ? protect(parts[tag], job.outputContext?.[tag]).text : parts[tag],
      dropped: job.totals[tag] - parts[tag].length };
  }
  if (!mask) return view;
  // A secret fragmented by another source must also disappear from the
  // combined view. Overlay each source's mask in the original delivery order.
  const merged = protect(job.out, job.outputContext?.combined).text;
  const offsets = { o: 0, e: 0 }, chunks = [];
  for (const m of job.tags.matchAll(/o+|e+|s+/g)) {
    const tag = m[0][0], from = m.index, count = m[0].length;
    const raw = job.out.slice(from, from + count), combined = merged.slice(from, from + count);
    if (tag === 's') { chunks.push(combined); continue; }
    const start = offsets[tag];
    offsets[tag] += count;
    const separate = view[tag].text.slice(start, start + count);
    if (raw === combined) chunks.push(separate);
    else if (raw === separate) chunks.push(combined);
    else {
      let text = '';
      for (let i = 0; i < count; i++) text += raw[i] === combined[i] ? separate[i] : combined[i];
      chunks.push(text);
    }
  }
  view.combined.text = chunks.join('');
  return view;
}

export function pageOutput(view, { from, seen = 0, limit = 24000, summary: permitSummary = false }) {
  const { text, dropped } = view;
  const requested = from ?? seen, total = dropped + text.length;
  const start = safeStart(text, Math.max(0, Math.min(text.length, requested - dropped)));
  const offset = dropped + start, skipped = Math.max(0, offset - requested);
  const summary = permitSummary && from === undefined && text.length - start > 24000;
  const end = safeEnd(text, Math.min(text.length, start + (summary ? 8000 : limit)));
  const output = text.slice(start, end), nextOffset = dropped + end, more = nextOffset < total;
  return { offset, nextOffset, total, skipped, more, truncated: more || skipped > 0, summary, output };
}

export function splitPages(job, view, offsets, limit, advance) {
  if (!view.o) return;
  const pages = {};
  for (const [name, tag] of Object.entries(CHANNELS)) {
    const at = offsets?.[name], page = pageOutput(view[tag], { from: at, seen: job.streamSeen?.[tag], limit });
    if (advance && at === undefined && job.streamSeen) job.streamSeen[tag] = page.nextOffset;
    pages[name] = page;
  }
  return pages;
}

export function snapshotOutput(job) {
  const total = job.dropped + job.out.length;
  if (!job.saveOutput) return { total, out: '' };
  const view = outputView(job, true);
  const start = safeStart(view.combined.text, Math.max(0, view.combined.text.length - HISTORY_TAIL));
  const out = view.combined.text.slice(start);
  if (!view.o) return { total, out };
  const packed = Buffer.alloc(Math.ceil(out.length / 4));
  for (let i = 0; i < out.length; i++) {
    const tag = job.tags[start + i], code = tag === 'o' ? 1 : tag === 'e' ? 2 : 0;
    packed[i >> 2] |= code << ((i & 3) * 2);
  }
  // The v1 combined text is retained once. RC5 can ignore the packed index.
  return { total, out, channels: packed.toString('base64'), channelTotals: job.totals };
}

export function restoreChannels(record) {
  if (!record.savedOutput || typeof record.channels !== 'string' || !record.channelTotals) return {};
  const packed = Buffer.from(record.channels, 'base64');
  if (packed.length !== Math.ceil(record.out.length / 4)) return {};
  let tags = '', stdout = 0, stderr = 0;
  for (let i = 0; i < record.out.length; i++) {
    const code = (packed[i >> 2] >> ((i & 3) * 2)) & 3;
    if (code === 3) return {};
    if (code === 1) stdout++;
    if (code === 2) stderr++;
    tags += ['s', 'o', 'e'][code];
  }
  const totals = record.channelTotals;
  if (!Number.isSafeInteger(totals.o) || totals.o < stdout || !Number.isSafeInteger(totals.e) || totals.e < stderr ||
    totals.o + totals.e > record.total) return {};
  return { tags, totals, streamSeen: { o: 0, e: 0 } };
}
