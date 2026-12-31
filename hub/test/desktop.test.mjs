// Works only on a small window opened by this test, never on the user's programs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { base, root } from './setup.mjs';
const { call } = await import('../tools.mjs');
const { saveConfig, scope } = await import('../config.mjs');
const { closeDesktop, win, release } = await import('../desktop.mjs');
const run = async a => { const r = await call('desktop', a, 'Claude'); return (r.isError ? '错误 ' : '') + r.content.map(c => c.text ?? '<' + c.type + '>').join('\n'); };
const ps = path.join(process.env.SystemRoot, 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'), TITLE = '测试窗 ' + process.pid;
let child, id;
const open = async (title, extra = '') => {
  const f = path.join(base, title.replace(/\W/g, '') + 'w.ps1');
  fs.writeFileSync(f, `\ufeffAdd-Type -AssemblyName System.Windows.Forms,System.Drawing
$f=New-Object Windows.Forms.Form -Property @{Text='${title}';ClientSize='420,260';StartPosition='Manual';Location='260,160';TopMost=$true;BackColor='White'}
$t=New-Object Windows.Forms.TextBox -Property @{Location='20,20';Size='300,30';AccessibleName='姓名框'}
$l=New-Object Windows.Forms.Label -Property @{Location='20,120';Size='380,60';Text='SAMPLE 2468';Font=(New-Object Drawing.Font('Arial',22))}
$b=New-Object Windows.Forms.Button -Property @{Location='20,60';Size='120,40';Text='提交按钮'}; $b.Add_Click({$l.Text='OK '+$t.Text})
$p=New-Object Windows.Forms.Panel -Property @{Location='330,190';Size='40,40'}; $p.Add_Paint({$_.Graphics.FillEllipse([Drawing.Brushes]::Crimson,2,2,34,34);$_.Graphics.FillRectangle([Drawing.Brushes]::Navy,14,8,8,22)}); $p.Add_MouseDown({$l.Text='DOT '+$_.Button})
$f.Controls.AddRange(@($t,$b,$l,$p)); ${extra}
$f.Add_Shown({$f.Activate()}); [void]$f.ShowDialog()`);
  const c = spawn(ps, ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', f], { stdio: 'ignore', windowsHide: false });
  for (let i = 0; i < 60; i++) { const w = (await win({ do: 'windows' })).list.find(w => w.title === title); if (w) return [c, w.id]; await new Promise(r => setTimeout(r, 200)); }
  throw new Error('window did not open');
};
before(async () => { saveConfig({ groups: { desktop: true } }); [child, id] = await open(TITLE); });
after(() => { child.kill(); closeDesktop(); });

test('列出窗口和控件，不动鼠标也能填写和点击', async () => {
  assert.match(await run({ action: 'windows' }), new RegExp(id + '  powershell  “' + TITLE)); const s = await run({ action: 'controls', window: id }); assert.match(s, /Edit  姓名框/); assert.match(s, /Button  提交按钮/);
  const ref = n => new RegExp('(e\\d+)  \\w+  ' + n).exec(s)[1]; assert.match(await run({ action: 'set_text', ref: ref('姓名框'), text: 'abc' }), /直接填入/); assert.match(await run({ action: 'click', ref: ref('提交按钮') }), /没有移动鼠标/); assert.match(await run({ action: 'controls', window: id, query: 'OK' }), /OK abc/);
  assert.match(await run({ action: 'click', ref: 'e99999' }), /已失效/);
});
test('截图、离线识字、找图，按坐标点击', async () => {
  assert.match(await run({ action: 'screenshot', window: id }), /截图 \d+×\d+[\s\S]*<image>/); const t = await run({ action: 'read_text', window: id, query: 'OK' }); assert.match(t, /OK\s*abc.*@\d+,\d+/i);
  const shot = await win({ do: 'screenshot', window: id }); fs.writeFileSync(path.join(root, 's.jpg'), Buffer.from(shot.data, 'base64'));
  // Cut the red dot out of the picture, then look for it in the live window.
  const cut = path.join(base, 'cut.ps1'); fs.writeFileSync(cut, `\ufeffAdd-Type -AssemblyName System.Drawing; $b=New-Object Drawing.Bitmap '${path.join(root, 's.jpg')}'; $x1=9999;$y1=9999;$x2=0;$y2=0; for($y=0;$y -lt $b.Height;$y++){for($x=0;$x -lt $b.Width;$x++){$c=$b.GetPixel($x,$y); if($c.R -gt 190 -and $c.G -lt 50 -and $c.B -lt 90){$x1=[Math]::Min($x1,$x);$y1=[Math]::Min($y1,$y);$x2=[Math]::Max($x2,$x);$y2=[Math]::Max($y2,$y)}}}; $b.Clone((New-Object Drawing.Rectangle $x1,$y1,($x2-$x1+1),($y2-$y1+1)),$b.PixelFormat).Save('${path.join(root, 'dot.png')}'); [Console]::Write("$([int](($x1+$x2)/2)) $([int](($y1+$y2)/2))")`);
  const at = await new Promise(r => { let o = ''; const c = spawn(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', cut], { windowsHide: true }); c.stdout.on('data', d => o += d); c.on('close', () => r(o.split(' ').map(Number))); });
  const f = /@(\d+),(\d+)  相似度 ([\d.]+)/.exec(await run({ action: 'find_image', window: id, file: 'dot.png', min: 0.8 })); assert.ok(f && Math.abs(f[1] - at[0]) < 4 && Math.abs(f[2] - at[1]) < 4, f + ' ' + at);
  assert.match(await run({ action: 'click', window: id, x: Number(f[1]), y: Number(f[2]), look: true }), /鼠标[\s\S]*<image>/); assert.match(await run({ action: 'controls', window: id, query: 'DOT' }), /DOT Left/);
  assert.match(await run({ action: 'click', window: id, x: 9000, y: 5 }), /超出/);
});
test('打字和按键只进入指定窗口', async () => {
  const s = await run({ action: 'controls', window: id, query: '姓名框' }), r = /(e\d+)/.exec(s)[1], [, x, y] = /@(\d+),(\d+)/.exec(s); await run({ action: 'click', window: id, x: +x, y: +y }); await run({ action: 'key', window: id, keys: 'home shift+end' }); assert.match(await run({ action: 'type', window: id, text: '你好 Hi+1' }), /完成/); assert.match(await run({ action: 'controls', window: id, query: '姓名框' }), /= 你好 Hi\+1/); assert.ok(r);
  assert.match(await run({ action: 'type', text: 'x' }), /需要 window/); assert.match(await run({ action: 'key', window: id, keys: 'win+r' }), /不支持 Win/);
});
test('桌面工具拒绝操作带有 ToolOne 审批页标题的浏览器', async () => {
  const [c, own] = await open('ToolOne · 本机助手确认 - Microsoft Edge'); try {
    assert.doesNotMatch(await run({ action: 'windows' }), /本机助手确认/); for (const a of [{ action: 'controls' }, { action: 'screenshot' }, { action: 'click', x: 50, y: 50 }, { action: 'type', text: 'x' }, { action: 'key', keys: 'enter' }, { action: 'window', state: 'close' }]) assert.match(await run({ ...a, window: own }), /不能操作 ToolOne/, a.action);
  } finally { c.kill(); }
});
test('两个助手不能同时抢鼠标；只读和谨慎模式只能看', async () => {
  const other = () => scope.run({ name: 'B', grant: 'b', perm: () => ({}) }, () => run({ action: 'focus', window: id })); assert.match(await other(), /正在操作桌面/); release(); assert.match(await other(), /完成/); assert.match(await run({ action: 'focus', window: id }), /“Claude”正在操作|正在操作桌面/); release();
  for (const mode of ['readonly', 'careful']) { saveConfig({ mode }); assert.match(await run({ action: 'focus', window: id }), /只读模式|谨慎模式/); assert.match(await run({ action: 'screenshot', window: id }), /<image>/); } saveConfig({ mode: 'auto' });
});
