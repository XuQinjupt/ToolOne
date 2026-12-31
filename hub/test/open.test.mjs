import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { root, outside, base } from './setup.mjs';
const { call } = await import('../tools.mjs');
const { blocked, vital, noisy } = await import('../paths.mjs');
const { undo } = await import('../files.mjs');
const { saveConfig } = await import('../config.mjs');
const run = async (t, a) => { const r = await call(t, a, 'Claude'); return { bad: !!r.isError, text: r.content.map(c => c.text ?? '').join('\n'), content: r.content }; };
const home = os.homedir(), file = path.join(outside, '别处.txt');

test('全部文件：默认关闭，打开后可用完整路径，关闭后立即收回', async () => {
  fs.writeFileSync(file, '原文');
  assert.match((await run('read_files', { files: [{ path: file }] })).text, /打开“全部文件”/);
  assert.match((await run('list_dir', { path: '~' })).text, /不在共享/);
  saveConfig({ allFiles: true });
  assert.match((await run('read_files', { files: [{ path: file }] })).text, /原文/);
  assert.equal((await run('list_dir', { path: '~' })).bad, false); assert.equal((await run('list_dir', { path: 'C:/' })).bad, false);
  assert.match((await run('workspace_info', {})).text, /已开放全部文件[\s\S]*C:\//);
  const e = await run('edit_files', { edits: [{ path: file, old_text: '原文', new_text: '新文' }] }); assert.equal(e.bad, false, e.text);
  assert.match((await run('run_command', { command: '(Get-Location).Path', cwd: outside })).text, /outside/);
  for (const p of ['//server/x', '\\\\?\\C:\\x', path.join(outside, 'a.txt:s')]) assert.equal((await run('read_files', { files: [{ path: p }] })).bad, true, p);
  saveConfig({ allFiles: false });
  assert.equal((await run('read_files', { files: [{ path: file }] })).bad, true);
  assert.match((await run('undo', { action: 'revert' })).text, /不在共享/);
  await undo('控制面板', 'last', false, true); assert.equal(fs.readFileSync(file, 'utf8'), '原文');
});
// Only the decision functions are used here. Nothing real is touched.
test('全部文件打开后仍受保护的位置', () => {
  const w = process.env.SystemRoot, start = path.join(home, 'AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/a.cmd');
  for (const p of [path.join(w, 'System32/drivers/etc/hosts'), path.join(process.env.ProgramFiles, 'x/a.txt'), start, path.join(home, 'Documents/WindowsPowerShell/Microsoft.PowerShell_profile.ps1'), path.join(home, '.gitconfig'), path.join(home, '.claude/settings.json')]) { assert.ok(blocked(p, true), p); assert.equal(blocked(p), '', p); }
  for (const p of [path.join(home, '.ssh/config'), path.join(home, 'AppData/Local/Google/Chrome/User Data/Default/History'), path.join(home, 'AppData/Local/Microsoft/Edge/User Data/x'), path.join(home, '.claude/.credentials.json'), 'D:\\x\\.env', path.join(import.meta.dirname, '../main.mjs')]) assert.ok(blocked(p), p);
  for (const p of [path.join(home, 'Desktop/a.docx'), 'D:\\照片\\1.jpg', path.join(home, 'Documents/x.ps1'), 'D:\\p\\.claude\\settings.json']) assert.equal(blocked(p, true), '', p);
  for (const p of ['C:\\', 'D:\\', home, path.dirname(home), path.join(home, 'Desktop'), path.join(home, 'AppData/Roaming'), w]) assert.equal(vital(p), true, p);
  for (const p of [path.join(home, 'Desktop/旧'), 'D:\\临时', file]) assert.equal(vital(p), false, p);
  assert.equal(noisy(w), true); assert.equal(noisy(path.join(home, 'Desktop')), false);
});
test('搜索到时间上限时返回已找到的部分', async () => {
  const deep = path.join(root, 'many'); fs.mkdirSync(deep); fs.writeFileSync(path.join(root, 'top.txt'), 'needle');
  const line = 'x'.repeat(200) + '\n'; for (let i = 0; i < 900; i++) fs.writeFileSync(path.join(deep, i + '.txt'), line.repeat(4000));
  const r = await run('search', { query: '(x+x+)+needle|^needle', regex: true, path: 'top.txt' }); assert.match(r.text, /1 处匹配/);
  const s = await run('search', { query: '(?:x{1,40}){1,3}y|^needle', regex: true }); assert.equal(s.bad, false, s.text); assert.match(s.text, /top\.txt/); assert.match(s.text, /结果不完整/);
});
test('图片：小图清理元数据，大图缩小，按拍摄方向转正，其他格式可看', async () => {
  const ps = path.join(process.env.SystemRoot, 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'), script = path.join(base, 'make.ps1');
  fs.writeFileSync(script, `\ufeffAdd-Type -AssemblyName PresentationCore,WindowsBase
function Save($w,$h,$enc,$file,$turn){ $n=$w*$h*3; $d=New-Object byte[] $n; (New-Object Random 1).NextBytes($d); $s=[Windows.Media.Imaging.BitmapSource]::Create($w,$h,96,96,[Windows.Media.PixelFormats]::Bgr24,$null,$d,$w*3)
 $m=$null; if($turn){ $m=New-Object Windows.Media.Imaging.BitmapMetadata 'jpg'; $m.SetQuery('/app1/ifd/{ushort=274}',[uint16]$turn) }
 $enc.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($s,$null,$m,$null)); $o=[IO.File]::Create($file); $enc.Save($o); $o.Close() }
Save 3000 1500 (New-Object Windows.Media.Imaging.JpegBitmapEncoder) '${root}\\手机.jpg' 6
Save 2400 1200 (New-Object Windows.Media.Imaging.BmpBitmapEncoder) '${root}\\big.bmp' 0
Save 60 40 (New-Object Windows.Media.Imaging.TiffBitmapEncoder) '${root}\\s.tiff' 0
Save 60 40 (New-Object Windows.Media.Imaging.PngBitmapEncoder) '${root}\\s.png' 0
Save 5000 10 (New-Object Windows.Media.Imaging.PngBitmapEncoder) '${root}\\wide.png' 0`);
  execFileSync(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script]);
  fs.writeFileSync(path.join(root, 'fake.jpg'), 'not an image'.repeat(80000)); fs.writeFileSync(path.join(root, 'fake.heic'), 'x');
  const { default: sharp } = await import('sharp');
  const r = await run('read_files', { files: ['手机.jpg', 'big.bmp', 's.tiff', 's.png', 'wide.png', 'fake.jpg', 'fake.heic'].map(p => ({ path: p })) });
  const img = r.content.filter(c => c.type === 'image'); assert.equal(img.length, 5, r.text);
  const b = img.map(i => Buffer.from(i.data, 'base64'));
  const meta = await Promise.all(b.map(x => sharp(x).metadata()));
  assert.deepEqual(meta.map(m => [m.width, m.height]), [[1000, 2000], [2000, 1000], [60, 40], [60, 40], [2000, 4]]);
  assert.deepEqual(meta.map(m => 'image/' + m.format), img.map(i => i.mimeType));
  assert.equal(img[3].mimeType, 'image/png');
  assert.ok(meta.every(m => !m.exif && !m.iptc && !m.xmp && !m.orientation));
  assert.ok(b.every(x => x.length < 2.5e6)); assert.match(r.text, /fake\.jpg[\s\S]*无法作为图片打开/); assert.match(r.text, /原图 3000×1500/);
});
