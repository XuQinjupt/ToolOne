import { ai } from './ai-language.mjs';
// Text of Word, Excel and PowerPoint files. They are zip archives of XML.
import fs from 'node:fs';
import zlib from 'node:zlib';
import { UserError } from './config.mjs';

export const OFFICE = new Set(['.docx', '.xlsx', '.xlsm', '.pptx']);
const LIMIT = 60 * 1048576;

function unzip(file) {
  if (fs.statSync(file).size > LIMIT) throw new UserError(ai('文件超过 60 MB。', 'File exceeds 60 MB.'));
  const b = fs.readFileSync(file);
  let end = b.length - 22;
  while (end >= 0 && b.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new UserError(ai('文件已损坏、加密，或不是新版 Office 格式。', 'File damaged, encrypted or in an unsupported Office format.'));
  const parts = new Map();
  let at = b.readUInt32LE(end + 16);
  for (let i = b.readUInt16LE(end + 10); i > 0 && b.readUInt32LE(at) === 0x02014b50; i--) {
    const name = b.toString('utf8', at + 46, at + 46 + b.readUInt16LE(at + 28));
    parts.set(name, { method: b.readUInt16LE(at + 10), size: b.readUInt32LE(at + 20), at: b.readUInt32LE(at + 42) });
    at += 46 + b.readUInt16LE(at + 28) + b.readUInt16LE(at + 30) + b.readUInt16LE(at + 32);
  }
  let used = 0;
  return { names: [...parts.keys()], text(name) {
    const p = parts.get(name);
    if (!p) return '';
    const from = p.at + 30 + b.readUInt16LE(p.at + 26) + b.readUInt16LE(p.at + 28), raw = b.subarray(from, from + p.size);
    const out = p.method ? zlib.inflateRawSync(raw, { maxOutputLength: LIMIT }) : raw;
    if ((used += out.length) > 2 * LIMIT) throw new UserError(ai('文件展开后太大。', 'Uncompressed file too large.'));
    return out.toString('utf8');
  } };
}
const plain = s => s.replace(/&(?:lt|gt|quot|apos|amp|#x?[0-9a-f]+);/gi, m => ({ '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&amp;': '&' })[m] ?? String.fromCodePoint(Math.min(0x10ffff, /x/i.test(m) ? parseInt(m.slice(3), 16) : Number(m.slice(2, -1))) || 32));
const pick = (xml, re) => [...xml.matchAll(re)];
/** Text of one paragraph in a Word or PowerPoint file. */
const runs = xml => pick(xml, /<(?:w|a):t(?:\s[^>]*)?>([^<]*)<|<w:(tab|br|cr)\b|<a:(br)\b/g).map(m => m[1] !== undefined ? plain(m[1]) : m[2] === 'tab' ? '\t' : ' ').join('');

function word(zip) {
  const xml = zip.text('word/document.xml').replace(/<w:(?:pPr|tabs)\b[\s\S]*?<\/w:(?:pPr|tabs)>/g, p => /w:val="(?:Heading|标题)?([1-6])"/.exec(/<w:pStyle[^>]*>/.exec(p)?.[0] || '')?.[1] ? '<h' + RegExp.$1 + '>' : '');
  const lines = [];
  // Tables are written row by row, everything else paragraph by paragraph.
  for (const m of pick(xml, /<w:tr\b[\s\S]*?<\/w:tr>|<w:p\b(?:[^>]*\/>|[\s\S]*?<\/w:p>)/g)) {
    if (m[0].startsWith('<w:tr')) lines.push('| ' + pick(m[0], /<w:tc\b[\s\S]*?<\/w:tc>/g).map(c => pick(c[0], /<w:p\b[\s\S]*?<\/w:p>/g).map(p => runs(p[0])).join(' ')).join(' | ') + ' |');
    else lines.push((/<h([1-6])>/.exec(m[0]) ? '#'.repeat(Number(RegExp.$1)) + ' ' : '') + runs(m[0]));
  }
  return lines;
}
function sheets(zip) {
  const shared = pick(zip.text('xl/sharedStrings.xml'), /<si>([\s\S]*?)<\/si>|<si\/>/g).map(m => pick((m[1] || '').replace(/<rPh\b[\s\S]*?<\/rPh>/g, ''), /<t(?:\s[^>]*)?>([^<]*)</g).map(t => plain(t[1])).join(''));
  const target = Object.fromEntries(pick(zip.text('xl/_rels/workbook.xml.rels'), /<Relationship\b[^>]*>/g).map(m => [/\bId="([^"]*)"/.exec(m[0])?.[1], /\bTarget="([^"]*)"/.exec(m[0])?.[1]]));
  const lines = [];
  for (const m of pick(zip.text('xl/workbook.xml'), /<sheet\b[^>]*>/g)) {
    const to = target[/r:id="([^"]*)"/.exec(m[0])?.[1]] || '', xml = zip.text(to.startsWith('/') ? to.slice(1) : 'xl/' + to);
    lines.push(ai('## 工作表 ', '## Sheet ') + plain(/\bname="([^"]*)"/.exec(m[0])?.[1] || ''));
    for (const r of pick(xml, /<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const cells = pick(r[1] || '', /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g).map(c => {
        const ref = /\br="([A-Z]+\d+)"/.exec(c[1])?.[1] || '', type = /\bt="(\w+)"/.exec(c[1])?.[1], v = /<v>([^<]*)<\/v>/.exec(c[2] || '')?.[1];
        const f = /<f\b[^>]*>([^<]*)<\/f>/.exec(c[2] || '')?.[1];
        const value = type === 's' ? shared[Number(v)] ?? '' : type === 'inlineStr' ? pick(c[2] || '', /<t(?:\s[^>]*)?>([^<]*)</g).map(t => plain(t[1])).join('') : plain(v ?? '');
        return value || f ? ref + '=' + value.replace(/\s*\n\s*/g, ' ') + (f ? ai('（公式 ', ' (formula ') + plain(f) + ai('）', ')') : '') : '';
      }).filter(Boolean);
      if (cells.length) lines.push(cells.join('\t'));
    }
  }
  return lines;
}
function slides(zip) {
  const n = s => Number(/(\d+)\.xml$/.exec(s)[1]), lines = [];
  for (const name of zip.names.filter(s => /^ppt\/slides\/slide\d+\.xml$/.test(s)).sort((a, b) => n(a) - n(b))) {
    lines.push(ai('## 第 ', '## Slide ') + n(name) + ai(' 页', ''));
    lines.push(...pick(zip.text(name), /<a:p>[\s\S]*?<\/a:p>/g).map(p => runs(p[0])).filter(s => s.trim()));
    const rel = /Target="\.\.\/(notesSlides\/[^"]+)"/.exec(zip.text(name.replace('slides/', 'slides/_rels/') + '.rels'))?.[1];
    const note = rel ? pick(zip.text('ppt/' + rel), /<a:p>[\s\S]*?<\/a:p>/g).map(p => runs(p[0])).filter(s => s.trim() && !/^\d+$/.test(s.trim())) : [];
    if (note.length) lines.push(ai('备注：', 'Notes: ') + note.join(' '));
  }
  return lines;
}
/** Lines of readable text. */
export function officeText(file, ext) {
  try {
    const zip = unzip(file);
    return (ext === '.docx' ? word : ext === '.pptx' ? slides : sheets)(zip);
  } catch (e) { throw e instanceof UserError ? e : new UserError(ai('无法读取这个 Office 文件：', 'Unable to read this Office file: ') + e.message); }
}
