// Clicks through the real control panel page in headless Edge.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { base, root, data, setConfig } from './setup.mjs';
const P = 28970, A = 28971, O = 'http://127.0.0.1:' + P, U = 'http://127.0.0.1:' + A;
const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].map(d => path.join(d || '', 'Microsoft/Edge/Application/msedge.exe')).find(f => fs.existsSync(f));
const skip = !edge && '没有 Edge', sleep = ms => new Promise(r => setTimeout(r, ms));
let child, browser, ws, n = 0, log = '', yes = true; const wait = new Map(), errors = [], asked = [];
const cdp = (method, params = {}) => new Promise((ok, no) => { const id = ++n; wait.set(id, [ok, no]); ws.send(JSON.stringify({ id, method, params })); });
const js = async code => { const r = await cdp('Runtime.evaluate', { expression: '(async()=>{' + code + '})()', awaitPromise: true, returnByValue: true, userGesture: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
const until = async (code, what = code) => { for (let i = 0; i < 80; i++) { if (await js(code)) return; await sleep(100); } assert.fail('等待超时：' + what + '\n' + errors.join('\n') + log); };
const saved = () => JSON.parse(fs.readFileSync(path.join(data, 'config.json'), 'utf8'));
// Click the visible control whose text matches, inside an optional container.
const click = (text, inside = 'body') => js(`const b=[...document.querySelectorAll(${JSON.stringify(inside)}+' button')].find(b=>b.offsetParent&&b.textContent.trim().startsWith(${JSON.stringify(text)}));if(!b)throw new Error('没有按钮 '+${JSON.stringify(text)});b.click();`);
const flip = (text, inside) => js(`const l=[...document.querySelectorAll(${JSON.stringify(inside)}+' label')].find(l=>l.offsetParent&&l.textContent.includes(${JSON.stringify(text)}));if(!l)throw new Error('没有开关 '+${JSON.stringify(text)});l.querySelector('input').click();`);
const shot = async name => { if (process.env.TOOLONE_SHOTS) fs.writeFileSync(path.join(process.env.TOOLONE_SHOTS, name + '.png'), Buffer.from((await cdp('Page.captureScreenshot', { captureBeyondViewport: true })).data, 'base64')); };
const rest = (key, tool, body) => fetch(O + '/rest/' + tool, { method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, ...(await r.json()) }));
let token;
before(async () => {
  if (skip) return;
  setConfig({ mode: 'auto', port: P, panelPort: A });
  const pcHome=path.join(base,'mock-client');
  fs.mkdirSync(path.join(pcHome,'.cursor'),{recursive:true});
  fs.writeFileSync(path.join(pcHome,'.cursor','mcp.json'),JSON.stringify({mcpServers:{'资料检索':{command:'node',args:['hidden-token-for-panel'],env:{X:'hidden-token-for-panel'}},'project-docs':{url:'https://example.org/mcp?key=hidden-token-for-panel'}}}));
  child = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'main.mjs')], { env: { ...process.env, USERPROFILE:pcHome, APPDATA:pcHome, TOOLONE_STARTUP: base, TOOLONE_LOOP: '1' } });
  child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
  for (let i = 0; i < 100 && !log.includes('已启动'); i++) await sleep(100);
  const profile = path.join(base, 'edge'); browser = spawn(edge, ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile, '--no-first-run', '--disable-extensions', '--window-size=1280,900', 'about:blank'], { stdio: 'ignore' });
  let port; for (let i = 0; i < 100 && !port; i++) { await sleep(100); try { port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch {} }
  const page = (await (await fetch('http://127.0.0.1:' + port + '/json')).json()).find(t => t.type === 'page');
  ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id) { const [ok, no] = wait.get(m.id); m.error ? no(new Error(m.error.message)) : ok(m.result); }
    else if (m.method === 'Page.javascriptDialogOpening') { asked.push(m.params.message); cdp('Page.handleJavaScriptDialog', { accept: yes, promptText: '新名字' }); }
    else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(m.params.entry.text + ' ' + (m.params.entry.url || '')); };
  for (const d of ['Page', 'Runtime', 'Log']) await cdp(d + '.enable');
  await cdp('Page.navigate', { url: U }); await until("return document.querySelector('#modes button')&&document.querySelector('#tabs button')");
});
after(() => { try { ws?.close(); } catch {} browser?.kill(); child?.kill(); return sleep(700); });

test('八个页面都能打开，宽屏和手机宽度都不横向滚动', { skip }, async () => {
  for (const [w, h] of [[1280, 900], [390, 800]]) {
    await cdp('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    for (const t of ['总览', '已连接', '权限', '功能', '插件', '凭据', '存储', '记录']) { await click(t, '#tabs'); await sleep(250); assert.equal(await js('return document.documentElement.scrollWidth<=innerWidth'), true, t + w); assert.equal(await js("return document.querySelectorAll('[data-page]:not([hidden])').length"), 1); await shot(t + w); }
  }
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
});
test('功能页切换 AI 消息语言并保存到本机', { skip }, async () => {
  await click('功能', '#tabs');
  await until("return $('aiLanguage').offsetParent && $('aiLanguage').value === 'zh'");
  for (const language of ['en', 'zh']) {
    await js("const select=$('aiLanguage');select.value='" + language + "';select.dispatchEvent(new Event('change'))");
    await until("return !$('aiLanguage').disabled && S.aiLanguage === '" + language + "'");
    assert.equal(saved().aiLanguage, language);
  }
});
test('界面语言独立于 AI 消息，八种语言均能操作且刷新后保留', {skip}, async () => {
  const savedAI = await js('return S.aiLanguage');
  const original = saved().aiLanguage;
  const expected = {
    en:'Overview', 'zh-TW':'總覽', ja:'概要', ko:'개요', es:'Resumen', fr:'Accueil', de:'Übersicht', 'zh-CN':'总览'
  };
  const choose = async language => {
    const value = JSON.stringify(language);
    await js("const picker=$('panelLanguage');picker.value="+value+";picker.dispatchEvent(new Event('change'))");
    await until("return !$('panelLanguage').disabled && document.documentElement.lang==="+value, language);
  };
  assert.equal(await js("return $('panelLanguage').options.length"), 8);
  await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:800,deviceScaleFactor:1,mobile:false});
  for (const [language, home] of Object.entries(expected)) {
    await choose(language);
    assert.equal(await js("return $('tabs').firstChild.textContent"), home, language);
    assert.ok(await js("return $('panelLanguage').value===uiLocale && $('panelLanguage').offsetWidth > 0"));
    assert.equal(await js("return $('aiLanguage').options.length"), 2);
    assert.equal(await js("return S.aiLanguage"), savedAI);
    assert.equal(await js("return $('tabs').children.length"), 8);
    for (const page of ['home','clients','access','tools','plugins','credentials','storage','logs']) {
      const result = await js("go("+JSON.stringify(page)+");return document.documentElement.scrollWidth<=innerWidth");
      assert.equal(result, true, language+' '+page);
      if (language==='en') {
        const untranslated = await js("return [...document.querySelectorAll('header button,.page:not([hidden]) h2,.page:not([hidden]) h3,.page:not([hidden]) button')].filter(x=>x.offsetWidth&&/[\\u3400-\\u9fff]/.test(x.textContent)).map(x=>x.id||x.tagName)");
        assert.deepEqual(untranslated,[],page);
      }
    }
    if (language === 'en') {
      assert.equal(await js("return $('modes').firstChild.textContent"),'Read-only');
      assert.equal(await js("return $('aiLanguage').labels[0].textContent"),'AI message language');
      assert.equal(await js("return $('mappingExample').placeholder"),'Enter a source path');
      assert.ok(await js("return WARN.everything.includes('passwords') && $('groups').textContent.includes('Browser control')"));
      assert.equal(await js("return $('panelLanguage').getAttribute('aria-label')"), 'Interface language');
      await js("go('tools')");
      await cdp('Page.reload');
      await sleep(400);
      await until("return document.documentElement.lang==='en' && document.querySelector('#tabs button') && tab==='tools'");
      assert.equal(await js("return $('tabs').firstChild.textContent"),home);
      await shot('panel-en-mobile');
      await cdp('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});
      await shot('panel-en');
      await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:800,deviceScaleFactor:1,mobile:false});
    }
  }
  assert.equal(saved().aiLanguage,original);
  assert.equal(await js("return document.documentElement.lang"),'zh-CN');
  await cdp('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});
  await js("go('home')");
});

test('存储页能提醒、取消清空、恢复原位和永久删除选中项',{skip},async()=>{
  const {manage}=await import('../files.mjs');
  for(const name of ['storage-a.txt','storage-b.txt'])fs.writeFileSync(path.join(root,name),Buffer.alloc(550000));
  await manage('test',{operations:['storage-a.txt','storage-b.txt'].map(path=>({path,action:'delete'}))});
  await click('存储','#tabs');
  await until("return $('stList').textContent.includes('storage-a.txt')&&!stBusy");
  await js("$('stLimit').value='1';$('stSave').click()");
  await until("return !stBusy&&$('stLast').textContent.includes('提醒')");
  await click('清空回收站','#storagePage');
  await until("return $('stConfirm').open&&$('stPreview').childElementCount===2");
  await click('取消','#stConfirm');
  await click('恢复原位','#stList');
  await until("return !stBusy&&$('stList').childElementCount===1");
  assert.equal(['storage-a.txt','storage-b.txt'].filter(name=>fs.existsSync(path.join(root,name))).length,1);
  await click('永久删除','#stList');
  await until("return $('stConfirm').open&&$('stPreview').childElementCount===1");
  await click('确认永久清理','#stConfirm');
  await until("return !stBusy&&$('stList').textContent.includes('暂无项目')");
  await click('历史日志','#stTabs');
  await click('升级备份','#stTabs');
});
test('权限页可试算、保存、重新加载和移除路径映射', { skip }, async () => {
  fs.mkdirSync(path.join(root, '映射试验'));
  const expected = path.join(root, '映射试验', 'sample.txt');
  fs.writeFileSync(expected, 'mapping check');
  const configFile = path.join(data, 'config.json');
  const previous = fs.readFileSync(configFile, 'utf8');
  const unauthenticated = await fetch(U + '/api/savePathMapping', { method: 'POST', body: '{}' });
  assert.equal(unauthenticated.status, 401);
  await click('权限', '#tabs');
  await until("return !!document.querySelector('#mappingRoot').value");
  await js("document.querySelector('#mappingSource').value='/container/project';" +
    "document.querySelector('#mappingSubdir').value='映射试验';" +
    "document.querySelector('#mappingExample').value='/container/project/sample.txt'");
  await js("document.querySelector('#tryMapping').click()");
  await until('return document.querySelector("#mappingResult").textContent.includes(' + JSON.stringify(expected) + ')');
  assert.equal(fs.readFileSync(configFile, 'utf8'), previous);
  await js("document.querySelector('#saveMapping').click()");
  await until("return S.mappings.length===1 && document.querySelector('#pathMappings').textContent.includes('/container/project')");
  const savedRules = saved().pathMappings;
  assert.equal(savedRules[0].targetSubdir, '映射试验');
  assert.equal(saved().rootBindings[0].id, savedRules[0].targetRootId);
  await cdp('Page.reload');
  await until("return typeof S!=='undefined'&&S.mappings?.length===1");
  await click('权限', '#tabs');
  await click('编辑', '#pathMappings');
  await js("document.querySelector('#mappingSubdir').value='缺失的内部目录';document.querySelector('#saveMapping').click()");
  await until("return document.querySelector('#toast').textContent.includes('已存在')");
  assert.deepEqual(saved().pathMappings, savedRules);
  await click('移除', '#pathMappings');
  await until('return S.mappings.length===0');
  assert.equal(saved().pathMappings.length, 0);
  assert.equal(fs.readFileSync(expected, 'utf8'), 'mapping check');
});
test('文件审批开关可单独保存，不改变全局模式', {skip},async()=>{
  await click('权限','#tabs');
  const before=saved().mode;
  yes=true;await js("$('confirmFiles').click()");
  await until('return S.confirmFiles===true');
  assert.equal(saved().confirmFiles,true);
  await js("$('confirmFiles').click()");await until('return S.confirmFiles===false');
  assert.equal(saved().mode,before);
});
test('重要开关：取消就不变，同意才打开，还能关掉', { skip }, async () => {
  for (const [page, id, key, risky, start] of [['权限', 'allFiles', 'allFiles', true, false], ['权限', 'unlocked', 'unlocked', true, false], ['权限', 'mask', 'mask', false, true]]) {
    await click(page, '#tabs'); yes = false; asked.length = 0; await js(`document.getElementById('${id}').click()`); await sleep(400);
    assert.equal(asked.length, 1, id); assert.equal(saved()[key] ?? start, start); assert.equal(await js(`return document.getElementById('${id}').checked`), start);
    yes = true; await js(`document.getElementById('${id}').click()`); await until(`return document.getElementById('${id}').checked===${!start}&&S.${key}===${!start}`); assert.equal(saved()[key], !start);
    asked.length = 0; await js(`document.getElementById('${id}').click()`); await until(`return S.${key}===${start}`); assert.equal(saved()[key], start); assert.equal(asked.length, 0); assert.ok(risky !== undefined);
  }
  await click('功能', '#tabs');
  for (const [t, k] of [['派活给本机助手', 'agents'], ['控制浏览器', 'browser'], ['控制桌面', 'desktop'], ['外部插件', 'plugins']]) {
    yes = false; await flip(t, '#groups'); await sleep(300); assert.equal(await js('return S.groups.' + k), false, t); yes = true; await flip(t, '#groups'); await until('return S.groups.' + k); assert.equal(saved().groups[k], true); await flip(t, '#groups'); await until('return !S.groups.' + k);
  }
  yes = false; await click('完全放行', '#modes'); await sleep(300); assert.equal(await js('return S.mode'), 'auto'); yes = true; await click('完全放行', '#modes'); await until("return S.mode==='full'"); await click('自动', '#modes'); await until("return S.mode==='auto'");
});
test('网页命令审批开关和全部权限按钮', { skip }, async () => {
  await click('权限', '#tabs'); const id = 'askRisky', on = `document.getElementById('${id}')`; assert.equal(await js(`return ${on}.checked`), true);
  yes = false; await js(on + '.click()'); await sleep(300); assert.equal(await js('return S.mode'), 'auto'); assert.equal(await js(`return ${on}.checked`), true);
  yes = true; await js(on + '.click()'); await until("return S.mode==='full'"); assert.equal(await js(`return ${on}.checked`), false); assert.equal(await js('return S.everything'), false); await js(on + '.click()'); await until("return S.mode==='auto'");
  // Switching it on never loosens a stricter mode.
  await click('只读', '#modes'); await until("return S.mode==='readonly'"); assert.equal((await js("return (await api('askRisky',{on:true})).state.mode")), 'readonly'); await click('自动', '#modes'); await until("return S.mode==='auto'");
  yes = false; asked.length = 0; await click('给予全部权限'); await sleep(300); assert.equal(asked.length, 1); assert.deepEqual([saved().mode, !!saved().allFiles, !!saved().unlocked], ['auto', false, false]);
  const key = (await js("return (await api('createKey',{name:'全部',days:7})).data.key")), gone = path.join(root, 'gone.txt'), out = path.join(base, 'outside', '.env'); fs.writeFileSync(gone, '1'); fs.writeFileSync(out, 'A=1');
  assert.equal((await rest(key, 'read_files', { files: [{ path: out }] })).ok, false); assert.match((await rest(key, 'run_command', { command: 'Remove-Item gone.txt', wait: 0 })).text, /等待用户/); await until("return document.querySelector('#askList button')"); await click('拒绝', '#askList'); assert.equal(fs.existsSync(gone), true);
  yes = true; await click('给予全部权限'); await until('return S.everything'); assert.deepEqual([saved().mode, saved().allFiles, saved().unlocked], ['full', true, true]); await shot('all');
  assert.match((await rest(key, 'read_files', { files: [{ path: out }] })).text, /A=1/); assert.match((await rest(key, 'run_command', { command: 'Remove-Item gone.txt' })).text, /退出码 0/); assert.equal(fs.existsSync(gone), false);
  assert.equal((await rest(key, 'read_files', { files: [{ path: path.join(data, 'config.json') }] })).ok, false);
  asked.length = 0; await click('收回，恢复默认'); await until("return !S.everything&&S.mode==='readonly'&&!S.allFiles&&!S.unlocked"); assert.equal(asked.length, 0); assert.equal((await rest(key, 'read_files', { files: [{ path: out }] })).ok, false); await js("await api('mode',{mode:'auto'});await api('revoke',{id:'all'})"); await until('return !S.connections.length'); await shot('access');
});
test('新建密钥 → 出现在列表 → 收紧权限 → 暂停 → 改名 → 吊销', { skip }, async () => {
  await click('已连接', '#tabs'); await js("document.getElementById('keyName').value='测试服务';document.getElementById('makeKey').click()"); await until("return !document.getElementById('keyOut').hidden"); token = await js("return document.querySelector('#keyOut code').textContent"); assert.match(token, /^tok1_/);
  assert.equal((await rest(token, 'write_file', { path: 'k.txt', content: '1' })).ok, true); assert.ok(fs.existsSync(path.join(root, 'k.txt')));
  await until("return document.querySelector('.client')?.textContent.includes('调用 1 次')", '调用次数'); await shot('client');
  await js("const s=document.querySelector('.client select');s.value='readonly';s.dispatchEvent(new Event('change'))"); await until("return S.connections[0].perm.mode==='readonly'"); assert.match((await rest(token, 'write_file', { path: 'k2.txt', content: '1' })).text, /只读/); assert.equal(await js("return document.querySelector('.client select').value"), 'readonly');
  await js("const s=document.querySelector('.client select');s.value='inherit';s.dispatchEvent(new Event('change'))"); await until("return S.connections[0].perm.mode==='inherit'||!S.connections[0].perm.mode");
  await flip('命令和终端', '.client'); await until("return S.connections[0].perm.groups.command===false"); assert.equal((await rest(token, 'run_command', { command: 'echo 1' })).ok, false);
  await click('暂停', '.client'); await until("return document.querySelector('.client').textContent.includes('已暂停')"); assert.match((await rest(token, 'list_dir', {})).text, /暂停/); await click('恢复', '.client'); await until("return !document.querySelector('.client').textContent.includes('已暂停')"); assert.equal((await rest(token, 'list_dir', {})).ok, true);
  await click('改名', '.client'); await until("return document.querySelector('.client .name').textContent==='新名字'");
  yes = false; await click('吊销', '.client'); await sleep(400); assert.equal((await rest(token, 'list_dir', {})).status, 200); yes = true; await click('吊销', '.client'); await until("return !document.querySelector('.client')"); assert.equal((await rest(token, 'list_dir', {})).status, 401);
  await click('我已保存', '#keyOut'); assert.equal(await js("return document.getElementById('keyOut').textContent"), '');
});
test('网页登录请求显示配对码，可以拒绝', { skip }, async () => {
  const redirect = 'https://claude.ai/api/mcp/auth_callback', c = await (await fetch(O + '/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }) })).json();
  const r = await fetch(O + '/authorize?' + new URLSearchParams({ response_type: 'code', client_id: c.client_id, redirect_uri: redirect, code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', scope: 'tools', resource: O + '/mcp' })); assert.equal(r.status, 200);
  await until("return /^\\d{4} \\d{4}$/.test(document.querySelector('#pairList .code')?.textContent)"); await click('总览', '#tabs'); await shot('pair'); await click('拒绝', '#pairList'); await until("return !$('pairs').hidden&&!$('pairList').childElementCount&&$('pairTitle').textContent.includes('等待授权')"); await click('已连接', '#tabs'); await until("return document.getElementById('attempts').textContent.includes('拒绝')");
});
test('功能、记录和插件页面的按钮有反应', { skip }, async () => {
  await click('功能', '#tabs'); await flip('开机自动启动', '#prefs'); await until('return S.autostart'); assert.ok(fs.existsSync(path.join(base, 'ToolOne.vbs'))); await flip('开机自动启动', '#prefs'); await until('return !S.autostart');
  for (const [t, k] of [['自动打开浏览器', 'popup'], ['不让电脑睡眠', 'awake']]) { await flip(t, '#prefs'); await until('return S.' + k + '===false'); await flip(t, '#prefs'); await until('return S.' + k); }
  yes=true;await click('插件','#tabs'); await click('扫描本机','#pc');
  await until("return S.found?.some(f=>f.name==='资料检索')");
  assert.equal(await js("return JSON.stringify(S.found).includes('hidden-token-for-panel')"),false);
  await click('加入插件','#pcDetail');
  await until("return S.plugins.some(p=>p.name==='资料检索'&&!p.on)");
  assert.match(await js("return $('toast').textContent"),/已加入 ToolOne/);
  await click('本机发现','#pcViews');
  await click('管理已添加的插件','#pcDetail');
  yes=false;await click('移除插件','#pcDetail');yes=true;
  assert.equal(await js("return S.plugins.length"),1);
  await click('凭据','#tabs');
  await until("return S.vault.protectedCount===1&&$('vcEntries').childElementCount===1");
  await click('立即锁定','#vcState');
  await until("return !S.vault.unlocked&&S.plugins.every(p=>p.locked)");
  await click('解锁凭据库','#vcState');
  await until("return S.vault.unlocked&&S.plugins.every(p=>!p.locked)");
  await click('管理插件','#vc');
  await until("return !$('pc').hidden");
  await click('手动添加','#pc');
  await js(`document.getElementById('pluginText').value=${JSON.stringify(JSON.stringify({ demo: { command: process.execPath, args: [path.join(import.meta.dirname, 'plugin.mjs')] } }))};document.getElementById('addPlugin').click()`); await until("return document.getElementById('plugins').textContent.includes('demo')"); await click('检测连接','#pcDetail');
  await until("return S.plugins.find(x=>x.name==='demo')?.tools.length>0");
  await until("return document.getElementById('pcDetail').textContent.includes('允许的工具')");
  assert.equal(await js("return document.querySelector('.pc-modes input:checked').value"),'demand');
  await flip('add','#pcDetail');await flip('本机 stdio','#pcDetail');await flip('始终展示','#pcDetail');
  await click('保存权限','#pcDetail'); await until("return S.plugins.find(x=>x.name==='demo')?.mode==='always'");
  await until("return $('toast').hidden");
  await shot('plugin-setup');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 815, deviceScaleFactor: 1, mobile: false });
  assert.ok(await js("return document.documentElement.scrollWidth<=innerWidth"));
  await shot('plugin-mobile');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height:900, deviceScaleFactor:1,mobile:false });
  await flip('禁用','#pcDetail');await click('保存权限','#pcDetail');
  await until("return S.plugins.find(x=>x.name==='demo').mode==='disabled'&&document.querySelector('.pc-modes input:checked').value==='disabled'");
  await flip('按需调用','#pcDetail');await click('保存权限','#pcDetail');
  await until("return S.plugins.find(x=>x.name==='demo').mode==='demand'");
  await click('立即停用','#pcDetail');await until("return !S.plugins.find(x=>x.name==='demo').on");
  await click('移除插件','#pcDetail');await until("return !document.getElementById('plugins').textContent.includes('demo')");
  await click('移除插件','#pcDetail');await until("return S.plugins.length===0");
  assert.ok(JSON.parse(fs.readFileSync(path.join(base,'mock-client','.cursor','mcp.json'),'utf8')).mcpServers['资料检索']);
  await click('远程插件','#pcViews');
  await until("return !$('pcRemote').hidden&&$('remoteCards').childElementCount===3");
  await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:800,deviceScaleFactor:1,mobile:false});
  assert.equal(await js("return document.documentElement.scrollWidth<=innerWidth"),true);
  await click('一键添加','#remote-github');
  await until("return S.plugins[0]?.name==='github'&&$('pcDetail').querySelector('input[type=password]')");
  assert.equal(await js("return S.plugins[0].on||S.plugins[0].checked||S.plugins[0].token.saved"),false);
  await click('远程插件','#pcViews');await click('管理插件','#remote-github');
  await click('移除插件','#pcDetail');await until("return S.plugins.length===0");
  await click('远程插件','#pcViews');
  await until("return $('remote-github').textContent.includes('一键添加')");
  await cdp('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});
  await js("$('customRemote').open=true;$('remoteName').value='custom-remote';$('remoteUrl').value='https://example.test/mcp';$('remoteAuth').value='bearer'");
  await click('加入插件','#customRemote');await until("return S.plugins[0]?.name==='custom-remote'&&$('pcDetail').textContent.includes('待填写')");
  await click('移除插件','#pcDetail');await until("return S.plugins.length===0");
  await click('远程插件','#pcViews');await click('一键添加','#remote-notion');
  await until("return S.plugins[0]?.name==='notion'&&$('pcDetail').textContent.includes('登录授权')");
  assert.equal(await js("return S.plugins[0].login.signedIn||S.plugins[0].on||$('pcDetail').textContent.includes('保存权限')"),false);
  await click('移除插件','#pcDetail');await until("return S.plugins.length===0");
  const k=await js("return (await api('createKey',{name:'测试助手',days:7})).data");
  await until("return S.connections.some(c=>c.name==='测试助手')");
  await flip('允许助手调用插件','#pcGate');await until("return S.groups.plugins");
  await click('添加本机文本示例','#pcDetail');
  await until("return S.plugins[0]?.name==='local-text'");
  await click('检测连接','#pcDetail');
  await until("return S.plugins[0]?.tools.length===2");
  await flip('count_text','#pcDetail');await flip('测试助手','#pcDetail');
  await click('保存权限','#pcDetail');
  await until("return S.plugins[0]?.on&&$('toast').hidden");
  await shot('plugin-center');
  const permitted=await rest(k.key,'plugins',{action:'list'});
  assert.match(permitted.text,/count_text/);assert.doesNotMatch(permitted.text,/unique_lines/);
  const request={action:'call',server:'local-text',tool:'count_text',args:{text:'ABC'},wait:0};
  const pending=await rest(k.key,'plugins',request);
  await until("return S.approvals.length===1");
  await click('允许一次','#askList');
  const result=await rest(k.key,'process',{action:'read',job:pending.structuredContent.job,wait:5});
  assert.match(result.text,/字符数 3/);
  await click('立即停用','#pcDetail');await until("return !S.plugins[0]?.on");
  assert.equal((await rest(k.key,'plugins',request)).ok,false);
  await click('移除插件','#pcDetail');await until("return S.plugins.length===0");
  await flip('允许助手调用插件','#pcGate');await until("return !S.groups.plugins");
  await js("await api('revoke',{id:'all'})");
  await click('功能','#tabs');
  await js("document.getElementById('origins').value='http://bad';document.getElementById('saveOrigins').click()"); await until("return document.getElementById('toast').textContent.includes('无效')");
  await click('记录', '#tabs'); await until("return document.querySelectorAll('#metrics tr').length>0&&document.querySelectorAll('#logs .row').length>0"); await click('开始检查'); await until("return document.querySelectorAll('#doctor .row').length>5"); await shot('doctor');
  assert.deepEqual(errors.filter(e => !/status of (400|401)/.test(e)), []);
});

test('扫描目录可保存、列出并移除，不增加共享范围或自动导入', {skip},async()=>{
  const dir=path.join(base,'独立 MCP 测试');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir,'mcp-example.json'),JSON.stringify({mcpServers:{'dir-demo':{command:process.execPath,args:['private-argument']}}}));
  const before=saved().roots;
  await click('插件','#tabs');
  await click('扫描目录','#pc');
  await until("return $('folderDialog').open&&!$('folderSave').disabled");
  await js("$('folderPath').value="+JSON.stringify(dir)+";$('folderGo').click()");
  await until("return !$('folderSave').disabled&&$('folderPath').value==="+JSON.stringify(dir));
  await click('保存并扫描','#folderDialog');
  await until("return S.found?.some(p=>p.name==='dir-demo')&&$('pcDetail').textContent.includes('dir-demo')");
  assert.deepEqual(saved().pluginScanFolders,[dir]);
  assert.deepEqual(saved().roots,before);
  assert.equal(await js("return S.plugins.some(p=>p.name==='dir-demo')||JSON.stringify(S.found).includes('private-argument')"),false);
  await click('移除目录','#pcFolders');
  await until("return !S.pluginScanFolders.length&&!S.found.some(p=>p.name==='dir-demo')");
  assert.ok(fs.existsSync(path.join(dir,'mcp-example.json')));
});

test('Gemini 手动连接入口、生成、复制、隐藏和删除', {skip}, async()=>{
  await click('已连接','#tabs');
  await click('Gemini 手动连接','[data-page="clients"]');
  await until("return document.getElementById('geminiSetup').open && document.activeElement.id==='redirectUri'");
  await js("document.getElementById('redirectUri').value='https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-test123'");
  await click('生成客户端 ID 和密钥','#geminiSetup');
  await until("return document.querySelectorAll('#oauthOut code').length===2");
  assert.equal(await js("return document.querySelectorAll('#oauthOut .url button').length"),2);
  assert.ok(await js("const [id,s]=document.querySelectorAll('#oauthOut code');return id.textContent.startsWith('toolone_')&&s.textContent.startsWith('tos1_')&&!JSON.stringify(S).includes(s.textContent)"));
  // Intercept clipboard writes inside the test page only.
  assert.ok(await js("const copied=[];Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async t=>copied.push(t)}});try{const rows=[...document.querySelectorAll('#oauthOut .url')];for(const row of rows)row.querySelector('button').click();return copied.length===2&&rows.every((r,i)=>r.querySelector('code').textContent===copied[i]);}finally{delete navigator.clipboard}"));
  await click('已填好','#oauthOut');
  assert.equal(await js("return document.getElementById('oauthOut').textContent"),'');
  yes=true;
  await click('删除客户端','#oauthList');
  await until("return S.oauthClients.length===0 && !document.querySelector('#oauthList button')");
  assert.deepEqual(errors.filter(e => !/status of (400|401)/.test(e)), []);
});


test('快速直连可取消、复制、隐藏和吊销', {skip}, async()=>{
  await click('总览','#tabs');
  assert.ok(await js("return !$('directPane').hidden&&$('directTarget').textContent.includes('本机')"));
  yes=false;
  await click('生成直连链接','#directPane');
  assert.ok(await js("return $('directOut').hidden&&!S.connections.length"));
  yes=true;
  await click('生成直连链接','#directPane');
  await until("return !$('directOut').hidden");
  assert.ok(await js("let value;Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async t=>value=t}});try{const code=$('directOut').querySelector('code');$('directOut').querySelector('button').click();return code.hidden&&value===code.textContent&&value.startsWith(S.local.slice(0,-4)+'/k/tok1_')&&value.endsWith('/mcp')&&!S.pairing.length;}finally{delete navigator.clipboard}"));
  await click('显示完整链接','#directOut');
  assert.ok(await js("return !$('directOut').querySelector('code').hidden"));
  await click('完成并隐藏','#directOut');
  assert.ok(await js("return !$('directOut').textContent&&$('directOut').hidden"));
  await click('管理与吊销','#directPane');
  await click('吊销','.client');
  await until("return !S.connections.length");
  await click('功能','#tabs');
  assert.equal(await js("return $('panelAddress').textContent"),U+'/');
});
test('兼容升级前的服务，提示重启且允许退出', {skip}, async()=>{
  assert.ok(await js("const current=S;try{const old={...current,version:'3.1.0'};for(const k of ['platform','dataDir','oauthClients','registration','exitOnClose','trackTabs','aiLanguage'])delete old[k]; draw(old);return !$('oldService').hidden&&$('oldHelp').textContent.includes('3.1.0')&&!$('upgrade').hidden&&$('geminiSetup').hidden&&$('languageSettings').hidden&&$('closePref').hidden&&$('tabs').children.length===8&&$('quit').closest('header')!==null;}finally{draw(current)}"));
  assert.ok(await js("return $('oldService').hidden&&!$('geminiSetup').hidden&&!$('languageSettings').hidden"));
  yes=false;
  await click('退出 ToolOne','header');
  assert.equal((await fetch(U+'/ping')).status,200);
  assert.ok(asked.at(-1).includes('公网连接'));
  yes=true;
});
test('关闭设置可以取消、保存，刷新后保留', {skip}, async()=>{
  yes=false;
  await flip('关闭最后一个面板标签页','header');
  assert.ok(await js("return !$('exitOnClose').checked"));
  yes=true;
  await flip('关闭最后一个面板标签页','header');
  await until("return S.exitOnClose&&$('closeHint').textContent.includes('5 秒')");
  assert.equal(saved().exitOnClose,true);
  await cdp('Page.reload');
  await sleep(600);
  await until("return tabStream&&$('exitOnClose').checked");
  await sleep(5100);
  assert.equal((await fetch(U+'/ping')).status,200);
  await flip('关闭最后一个面板标签页','header');
  await until("return !S.exitOnClose");
  assert.equal(saved().exitOnClose,false);
});
test('无界面模式必须输入管理码，锁定页面后需重新登录', {skip},async()=>{
  const dir=path.join(base,'server-mode');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir,'config.json'),JSON.stringify({port:28975,panelPort:28976,roots:[]}));
  const server=spawn(process.execPath,[path.join(import.meta.dirname,'..','main.mjs'),'--headless-server'],{
    env:{...process.env,TOOLONE_DATA:dir},stdio:'ignore'
  });
  try{
    const file=path.join(dir,'panel-session.json');
    for(let i=0;i<120&&!fs.existsSync(file);i++)await sleep(100);
    const session=JSON.parse(fs.readFileSync(file,'utf8'));
    await cdp('Page.navigate',{url:'http://127.0.0.1:28976/'});
    const login="return document.querySelector('#serverLogin')?.hidden===false";
    await until(login);
    await shot('linux-login');
    await js("return setPanelLanguage('de',true)");
    assert.equal(await js("return $('unlock').textContent"),'Kontrollzentrum öffnen');
    await js("return setPanelLanguage('zh-CN',true)");
    await js("$('serverKey').value="+JSON.stringify(session.key)+";$('unlock').click()");
    await until("return document.querySelector('#modes button')&&S.headless");
    assert.ok(await js("return $('closePref').hidden&&!$('pick').parentElement.hidden&&!$('lockServer').hidden"));
    await click('谨慎','#modes');
    await until("return S.mode==='careful'");
    await click('权限','#tabs');
    await shot('linux-panel');
    await js("$('typed').value="+JSON.stringify(base)+";$('pick').click()");
    await until("return $('folderDialog').open&&$('folderItems').textContent.includes('项目 一')");
    await shot('folders');
    await click('项目 一','#folderItems');
    await until("return !$('folderSave').disabled&&$('folderPath').value.endsWith('项目 一')");
    await click('共享此目录','#folderDialog');
    await until("return !$('folderDialog').open&&S.roots.length===1");
    assert.equal(await js('return S.roots[0].path'),root);
    await click('插件','#tabs');
    await click('锁定面板','header');
    await sleep(500);
    await until(login);
    assert.ok(await js("return !$('serverKey').value&&!KEY&&!document.querySelector('#modes button')"));
  }finally{
    server.kill();
    await cdp('Page.navigate',{url:U});
    await until("return document.querySelector('#modes button')&&!headless");
  }
});
test('本机 stdio 专用网页能处理审批和提问，不能修改设置', {skip},async()=>{
  const {panel}=await import('../panel.mjs');
  const {question,run,stopAll}=await import('../jobs.mjs');
  const {randomBytes}=await import('node:crypto');
  const key=randomBytes(24).toString('base64url');
  const server=panel(0,null,undefined,key);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const url='http://127.0.0.1:'+server.address().port+'/';
  try{
    assert.ok(!(await (await fetch(url)).text()).includes(key));
    assert.equal((await fetch(url+'api/state')).status,401);
    const headers={'x-toolone':key};
    const state=await (await fetch(url+'api/state',{headers})).json();
    assert.deepEqual(Object.keys(state).sort(),['approvals','questions']);
    assert.equal((await fetch(url+'api/mode',{headers,method:'POST',body:'{"mode":"full"}'})).status,404);
    setConfig({mode:'careful',port:P,panelPort:A});
    const job=run('本机测试',{shell:'node',command:'console.log("browser")'});
    const q=question('本机测试',{message:'请确认',choices:['确认完成']});
    await cdp('Page.navigate',{url:url+'#approval='+key});
    await until("return document.body.classList.contains('inbox')&&document.querySelector('#qList button')&&document.querySelector('#askList button')");
    assert.ok(await js("return !location.hash&&document.querySelector('header').offsetParent===null"));
    await click('确认完成','#qList');
    await until("return $('qs').hidden");
    await click('允许一次','#askList');
    await until("return $('asks').hidden&&$('inboxMessage').textContent.includes('可以关闭')");
    await job.done;
    assert.match(job.out,/browser/);
    assert.match(q.out,/确认完成/);
  }finally{
    stopAll();server.close();
    await cdp('Page.navigate',{url:U});
    await until("return document.querySelector('#modes button')&&!inbox");
  }
});
test('顶部退出后停止服务，面板显示退出结果', {skip}, async()=>{
  await click('退出 ToolOne','header');
  await until("return document.title==='ToolOne 已退出'");
  assert.equal(child.exitCode,0);
  for(const url of [U+'/ping',O+'/mcp'])await assert.rejects(fetch(url));
});

test('实际打开两个 Edge 面板标签页，仅关闭最后一个时自动退出', {skip,timeout:30000}, async()=>{
  setConfig({mode:'readonly',port:P,panelPort:A,exitOnClose:true});
  log='';
  child=spawn(process.execPath,[path.join(import.meta.dirname,'..','main.mjs')],{env:{...process.env,TOOLONE_STARTUP:base}});
  child.stdout.on('data',d=>log+=d);child.stderr.on('data',d=>log+=d);
  for(let i=0;i<100&&!log.includes('已启动');i++)await sleep(100);
  assert.ok(log.includes('已启动'));
  await cdp('Page.navigate',{url:U});
  await sleep(400);
  await until("return tabStream&&$('exitOnClose').checked&&$('live').textContent.includes('运行中')");
  const {targetId}=await cdp('Target.createTarget',{url:U,background:true});
  let ready=false;
  for(let i=0;i<70&&!ready;i++){
    const {targetInfos}=await cdp('Target.getTargets');
    ready=targetInfos.some(t=>t.targetId===targetId&&t.url.includes('#home'));
    if(!ready)await sleep(100);
  }
  assert.ok(ready);
  await sleep(500);
  await cdp('Target.closeTarget',{targetId});
  await sleep(5500);
  assert.equal((await fetch(U+'/ping')).status,200);
  const ended=new Promise(resolve=>child.once('exit',resolve));
  const start=Date.now();
  await cdp('Page.close');
  assert.equal(await ended,0);
  assert.ok(Date.now()-start>=4800);
  await assert.rejects(fetch(U+'/ping'));
  await assert.rejects(fetch(O+'/mcp'));
});
