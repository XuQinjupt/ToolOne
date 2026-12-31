// Explicit inputs only. Never walk the installation, user workspace or data folder.
import fs from 'node:fs';
import path from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

const root = fs.realpathSync.native(path.join(import.meta.dirname, '..'));
const dist = path.join(root, 'dist');
const runtime = [
  ...['zh-TW', 'en', 'ja', 'ko', 'es', 'fr', 'de'].map(locale => 'hub/panel-languages/' + locale + '.json'),
  'README.md', '启动.cmd', 'start.command', 'start.sh', 'scripts/server.mjs', 'scripts/launch.mjs', 'scripts/prepare.mjs',
  ...['ai-language', 'agents', 'auth', 'batch', 'images', 'image-worker', 'job-output', 'descendants', 'browser', 'config', 'desktop', 'files', 'health', 'jobs',
    'storage', 'main', 'office', 'panel', 'paths', 'plugins', 'vault','plugin-oauth', 'plugin-sources', 'plugin-inventory', 'risk', 'search-worker', 'system',
    'terminal', 'text-plugin', 'clock-plugin', 'tools', 'tunnel'].map(n => 'hub/' + n + '.mjs'),
  ...['package.json', 'package-lock.json', 'panel.html', 'plugin-center.js', 'plugin-center.css', 'storage.js',
    'desktop.ps1', 'image.ps1'].map(n => 'hub/' + n)
];
const dev = ['.gitignore', '.gitattributes', '.github/workflows/ci.yml', 'RELEASE.md',
  'scripts/release.mjs', 'scripts/test.mjs', 'hub/test/plugin.mjs', 'hub/test/setup.mjs',
  ...['storage','headless','vault','plugin-oauth','host-upgrade','plugins','batch-upgrade','image-upgrade','file-upgrade','job-upgrade','path-upgrade','integration-upgrade','browser','clients','desktop','files','jobs','long','more','open','panel','portable','tunnel','web']
    .map(n => 'hub/test/' + n + '.test.mjs')];

function input(rel) {
  const file = path.join(root, rel);
  assert.equal(fs.realpathSync.native(file), file, '链接不能进入发布包 ' + rel);
  assert.ok(fs.lstatSync(file).isFile());
  let s = fs.readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');
  if (/\.(cmd|ps1)$/.test(rel)) s = s.replace(/\n/g, '\r\n');
  if (/\.m?js$/.test(rel)) execFileSync(process.execPath, ['--check', file]);
  // Reject accidental developer paths or live credentials, including escaped JSON paths.
  assert.ok(!/(?:\b[a-z]:[\\/]+(?:users|documents and settings)[\\/]+|\/Users\/(?!test\/)[^/\s]+\/|\/home\/[^/\s]+\/|(?:tok1_|tos1_)[\w-]{40,}|gh[pousr]_[\w-]{32,}|sk-(?:proj-|ant-)?[\w-]{30,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/i.test(s), '请检查本机路径或密钥 ' + rel);
  if (runtime.includes(rel)) assert.ok(!/\b[A-Za-z]:[\\/]+(?![\\/]|Windows\b)[\w.-]+[\\/]/i.test(s), '请检查本机绝对路径 ' + rel);
  return s;
}
const files = new Map([...runtime, ...dev].map(rel => [rel, input(rel)]));
const pkg = JSON.parse(files.get('hub/package.json'));
const lock = JSON.parse(files.get('hub/package-lock.json'));
assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/);
assert.equal(pkg.version, lock.version);
assert.equal(pkg.version, lock.packages[''].version);
assert.deepEqual(pkg.dependencies, lock.packages[''].dependencies);
for (const [key, info] of Object.entries(lock.packages)) if (key) {
  assert.ok(info.integrity && info.resolved?.startsWith('https://registry.npmjs.org/'), key);
}
// Reject missing translations before packaging either archive.
let panelKeys;
for (const [rel, raw] of files) if (rel.startsWith('hub/panel-languages/')) {
  const messages = JSON.parse(raw);
  assert.ok(messages['界面语言'] && messages['总览'], rel);
  panelKeys ??= Object.keys(messages).sort();
  assert.deepEqual(Object.keys(messages).sort(), panelKeys, rel);
  assert.ok(Object.values(messages).every(t => typeof t === 'string' && t.trim()), rel);
}
const name = 'ToolOne-' + pkg.version;
fs.mkdirSync(dist, { recursive: true });
assert.equal(fs.realpathSync.native(dist), dist);

// Classic ZIP, UTF-8 names, fixed timestamp and Unix executable bit for start.command.
// The archives contain only small text files. Reject inputs that would need ZIP64.
function archive(entries) {
  const local = [], index = [];
  let pos = 0;
  for (const [rel, text] of entries) {
    const file = Buffer.from(name + '/' + rel), raw = Buffer.from(text);
    assert.ok(raw.length < 8e6 && pos < 1e9);
    const zip = deflateRawSync(raw, { level: 9 });
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50); h.writeUInt16LE(20, 4);
    h.writeUInt16LE(0x800, 6); h.writeUInt16LE(8, 8); h.writeUInt16LE(0x21, 12);
    h.writeUInt32LE(crc32(raw), 14); h.writeUInt32LE(zip.length, 18);
    h.writeUInt32LE(raw.length, 22); h.writeUInt16LE(file.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50); c.writeUInt16LE(0x314, 4); h.copy(c, 6, 4);
    c.writeUInt16LE(rel.endsWith('.command') || rel.endsWith('.sh') ? 0o100755 : 0o100644, 40);
    c.writeUInt32LE(pos, 42);
    local.push(h, file, zip); index.push(c, file);
    pos += h.length + file.length + zip.length;
  }
  const central = Buffer.concat(index), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.size, 8);
  end.writeUInt16LE(entries.size, 10); end.writeUInt32LE(central.length, 12); end.writeUInt32LE(pos, 16);
  return Buffer.concat([...local, central, end]);
}
for (const kind of ['portable', 'source']) {
  const entries = kind === 'portable' ? new Map(runtime.map(n => [n, files.get(n)])) : files;
  if (kind === 'portable') {
    entries.set('hub/package.json', JSON.stringify({ ...pkg, scripts: { start: pkg.scripts.start } }, null, 2) + '\n');
    entries.set('workspace/hello.txt', '欢迎使用 ToolOne！这是示例工作区。\n请先检查共享范围，默认模式为只读。\n');
  }
  const filename = name + '-' + kind + '.zip', data = archive(entries);
  const digest = createHash('sha256').update(data).digest('hex');
  for (const [target, bytes] of [[filename, data], [filename + '.sha256', digest + '  ' + filename + '\n']]) {
    const dest = path.join(dist, target);
    if (fs.lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('输出位置不能是链接。');
    fs.writeFileSync(dest, bytes);
  }
  console.log(filename, entries.size, 'files', digest);
}
