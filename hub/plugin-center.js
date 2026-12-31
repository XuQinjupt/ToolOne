// Runs inside the local panel's nonce-protected script.
let pcView='managed',pcSelected='',pcKey='',pcDirty=false;
const pcModes=uiLabels({disabled:'禁用',demand:'按需调用',always:'始终展示'});
const pcHints=uiLabels({
  disabled:'助手无法发现或调用此插件。已选工具和助手可以保留。',
  demand:'默认推荐。助手需要时通过 plugins 搜索并调用，平时不展开此插件的工具说明。',
  always:'在 MCP 工具列表直接展示获准工具，可能增加上下文用量。超出清单限制的工具仍可通过 plugins 调用。'
});
const pcDiv=(className,...children)=>el('div',{className},...children);
let vcKey='';
const vcLocal=['127.0.0.1','localhost'].includes(location.hostname);
const vcSecret=(placeholder,autocomplete='off')=>el('input',{type:'password',autocomplete,placeholder,'ariaLabel':placeholder});
$('vcPlugins').onclick=()=>go('plugins');
$('pcVault').onclick=()=>go('credentials');

function pcRemoteCards(s){
  fill('remoteCards',s.remotePlugins||[],item=>{
    const {id,title,url,auth,added,occupied}=item;
    const status=({bearer:ui('个人访问令牌'),oauth:ui('浏览器登录'),none:ui('无需登录')})[auth];
    const box=pcDiv('remote-card',pcDiv('pc-line',el('strong',{className:'grow'},title),pcLabel(status,'pc-chip')),
      pcDiv('',ui(item.description)),el('code',{},url));
    box.id='remote-'+id;
    if(added){
      box.append(pcLabel(ui('已添加 · ')+added,'pc-chip enabled'),button(ui('管理插件'),()=>pcPick('managed',added,true)));
    }else{
      const alias=occupied?el('input',{type:'text',value:id+'-2',ariaLabel:ui('新的插件名'),maxLength:64}):null;
      if(alias)box.append(pcLabel(ui('同名配置已存在，请使用其他名称。')),alias);
      box.append(button(ui('一键添加'),async b=>{
        const r=await act('addRemote',{id,name:alias?.value.trim()||id},b);
        if(r)pcAddDone(r,r.data.name);
      },'main'));
    }
    return box;
  },ui('请重启新版 ToolOne 后再打开远程插件目录。'));
}
$('remoteAdd').onclick=async e=>{
  const name=$('remoteName').value.trim(),url=$('remoteUrl').value.trim(),auth=$('remoteAuth').value;
  if(!name||!url)return toast(ui('请填写插件名和服务地址。'));
  const r=await act('addRemote',{name,url,auth},e.target);
  if(!r)return;
  $('remoteName').value=$('remoteUrl').value='';
  $('remoteAuth').value='none';$('customRemote').open=false;
  pcAddDone(r,r.data.name);
};
function pcToken(p,s){
  const {name,rev,token}=p;
  const box=pcDiv('pc-box pc-token',el('strong',{},(token.github?ui('GitHub 个人访问令牌'):ui('Bearer 访问令牌'))+(token.saved?ui(' · 已保存'):ui(' · 待填写'))));
  if(token.github){
    box.append(pcDiv('soft',token.readonly?ui('仅请求只读工具。建议令牌只允许读取需要的仓库。'):ui('建议令牌只允许访问需要的仓库。'),
      el('a',{href:'https://github.com/settings/personal-access-tokens/new',target:'_blank',rel:'noopener noreferrer',textContent:ui('在 GitHub 创建令牌 ↗')})));
  }
  box.append(pcDiv('soft',ui('令牌只用于连接 ')+p.about+ui('，不需要填写 Bearer 前缀。')));
  if(!vcLocal){box.append(pcLabel(ui('请在本机或 SSH 转发面板管理令牌。')));return box}
  const input=vcSecret(token.saved?ui('粘贴新令牌'):ui('粘贴访问令牌'));
  const save=button(ui('保存并检测'),async b=>{
    const values=input.value.trim();
    if(!values)return toast(ui('请先粘贴访问令牌。'));
    if((token.saved||pcDirty)&&!confirm(ui('更换令牌将清空原授权并重新检测服务。继续？')))return;
    input.value='';pcDirty=false;
    const r=await act('credential',{name,rev,action:'token',values},b);
    if(!r)return;
    const fresh=r.state.plugins.find(x=>x.name===name);
    if(!fresh?.token?.saved)return;
    const done=await act('probePlugin',{name,rev:fresh.rev});
    if(!done)toast(ui('令牌已保存，检测未成功。请检查有效期、权限、网络或服务地址。'));
    else if(tab==='credentials')toast(ui('已检测连接，请点击管理插件权限选择工具及助手。'));
  },'main');
  save.disabled=s.paused||p.state==='检测中';
  const form=pcDiv('pc-line',input,save);
  if(token.saved){
    form.append(button(ui('清除令牌'),b=>{
      if(!confirm(ui('清除本机保存的令牌并取消助手授权？要彻底吊销令牌，请前往服务商设置。')))return;
      pcDirty=false;input.value='';
      return act('credential',{name,rev,action:'token',values:null},b);
    },'danger'));
    box.append(el('details',{},el('summary',{},ui('更换或清除令牌')),form));
  }else box.append(form);
  return box;
}
function vcPasswords(box,action){
  const change=action==='change',unlock=action==='unlock';
  const password=vcSecret(change?ui('当前主密码'):ui('主密码'),action==='init'?'new-password':'current-password');
  const next=change?vcSecret(ui('新主密码'),'new-password'):password;
  const verify=vcSecret(ui('再输入一次'),'new-password');
  const submit=button(change?ui('修改主密码'):unlock?ui('解锁凭据库'):ui('创建凭据库'),async b=>{
    if(!unlock&&next.value!==verify.value)return toast(ui('两次输入不一致。'));
    const data={action,kind:'password',password:password.value,next:change?next.value:undefined};
    password.value=next.value=verify.value='';
    await act('vault',data,b);
  },'main');
  const controls=pcDiv('pc-line',password,change&&next,!unlock&&verify,submit);
  controls.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing&&e.target.tagName==='INPUT')submit.click()};
  box.append(pcLabel(ui('主密码需 12 至 512 个字符。请另行保管，遗失后无法找回。')),controls);
}
function vcFields(p){
  const rows=pcDiv('vc-rows');
  function row(name=''){
    const k=el('input',{value:name,placeholder:ui('字段名'),autocomplete:'off',spellcheck:false});
    const v=vcSecret(ui('新值，不会显示旧值'));
    const line=pcDiv('pc-line',k,v,button(ui('删除此行'),()=>line.remove(),'danger'));
    rows.append(line);
  }
  p.fields.forEach(row);
  if(!p.fields.length)row();
  return el('details',{},el('summary',{},p.kind==='stdio'?ui('更换环境变量'):ui('更换请求头')),
    pcLabel(ui('请填写所有要保留的字段及其新值。删除全部行后保存会清空这些字段。启动参数和网址不变。')),rows,
    pcDiv('btns',button(ui('增加字段'),()=>row()),button(ui('保存并停用'),async b=>{
      const values=Object.create(null);
      for(const line of rows.children){
        const [k,v]=line.querySelectorAll('input'),field=k.value.trim();
        if(!field||!v.value||Object.hasOwn(values,field))return toast(ui('请补全字段，名称不能重复。'));
        values[field]=v.value;
      }
      if(!confirm(ui('将')+(rows.childElementCount?ui('替换全部字段'):ui('清空全部字段'))+ui('，停止此插件并取消原授权。需要重新检测和授权。继续？')))return;
      rows.querySelectorAll('input[type=password]').forEach(n=>n.value='');
      pcDirty=false;
      await act('credential',{action:'replace',name:p.name,rev:p.rev,values},b);
    },'main')));
}
function vcAccount(p,s){
  const {name,rev,login}=p;
  const controls=pcDiv('btns',button(ui('管理插件权限'),()=>{go('plugins');pcPick('managed',name)}));
  const box=pcDiv('vc-account',pcDiv('pc-line',el('strong',{className:'grow'},name),pcTag(p,'managed')),
    pcLabel(p.kind+' · '+pcModes[p.mode]+ui(' · 已选 ')+(p.grants.length+Number(p.local))+ui(' 个助手')),controls);
  const request=(action,b,alias)=>act('credential',{action,name,rev,alias},b);
  if(p.token)box.append(pcToken(p,s));
  else if(login){
    const alias=el('input',{placeholder:ui('新账号的插件名称'),autocomplete:'off'});
    box.append(pcLogin(p,s));
    if(login.signedIn){
      const date=login.expiresAt;
      box.append(pcLabel(date?(date<=Date.now()?ui('令牌已过期 · '):ui('令牌到期 · '))+new Date(date).toLocaleString(uiLocale):ui('未取得到期时间。可先读取本机登录信息。')));
      const ops=pcDiv('btns',button(ui('读取登录信息'),b=>request('info',b)));
      if(login.refreshable)ops.append(button(ui('立即续期'),b=>request('refresh',b)));
      if(login.revocable)ops.append(button(ui('向服务商撤销'),b=>{
        if(confirm(ui('向服务商撤销此登录令牌并清除本机授权？可能影响同一授权下的其他会话。')))return request('revoke',b);
      },'danger'));
      else ops.append(pcLabel(ui('未检测到可用的撤销接口。需要彻底撤销时请到服务商设置操作。')));
      box.append(ops);
    }
    box.append(el('details',{},el('summary',{},ui('添加独立账号')),pcLabel(ui('仅复制服务配置。新账号须单独登录和授权，可选不同的助手与工具。')),
      pcDiv('pc-line',alias,button(ui('创建账号'),b=>request('account',b,alias.value.trim())))));
  }else{
    box.append(pcLabel(p.fields.length?ui('已保存字段 · ')+p.fields.join('、'):ui('未设置独立字段')));
    box.append(vcLocal?vcFields(p):pcLabel(ui('请在本机或 SSH 转发的面板更换字段。')));
  }
  return box;
}
function drawVault(s){
  const v=s.vault;
  if(!v)return;
  const k=JSON.stringify([v,s.paused,s.plugins.map(p=>[p.name,p.rev,p.login,p.state,p.locked])]);
  if(k===vcKey)return;
  vcKey=k;
  const kind=({dpapi:ui('Windows 当前用户 · DPAPI'),keychain:ui('macOS 钥匙串'),'secret-service':ui('Linux 桌面密钥环'),password:ui('主密码'),file:ui('外部密钥文件')})[v.kind];
  const box=$('vcState'),ops=pcDiv('btns');
  box.replaceChildren(pcDiv('pc-line',el('strong',{className:'grow'},kind),pcLabel(!v.initialized?ui('未初始化'):v.unlocked?ui('已解锁'):ui('已锁定'),'pc-chip'+(v.unlocked?' enabled':' needs'))),
    pcLabel(ui('已加密 ')+v.protectedCount+ui(' 个外部插件 · 待迁移 ')+v.migration+ui(' · 异常 ')+v.damaged),ops);
  if(v.problem||v.damaged)box.append(pcDiv('pc-banner',ui(v.problem)||ui('部分凭据无法读取，请检查凭据库备份。')));
  if(v.migration)box.append(pcDiv('pc-banner',ui('旧配置尚有未加密的内容。初始化并解锁后会自动迁移。')));
  if(!vcLocal||v.kind==='password')box.append(pcDiv('soft',ui('无界面 Linux 可在安装目录的 SSH 终端执行 '),
    el('code',{},'bash start.sh '+(!v.initialized?'vault-init':v.unlocked?'vault-status':'vault-unlock')),ui('。主密码模式每次服务重启后需要解锁。')));
  if(!v.unlocked){
    if(vcLocal){
      const action=v.initialized?'unlock':'init';
      if(v.kind==='password')vcPasswords(box,action);
      else ops.append(button(v.initialized?ui('解锁凭据库'):ui('初始化凭据库'),b=>act('vault',{action,kind:v.kind},b),'main'));
      if(v.desktop&&!v.initialized&&v.kind==='password')ops.append(button(ui('使用桌面密钥环'),b=>act('vault',{action,kind:'secret-service'},b)));
    }
    $('vcEntries').replaceChildren(pcLabel(ui('解锁后可管理外部插件凭据。')));
    return;
  }
  ops.append(button(ui('立即锁定'),async b=>{
    if(!confirm(ui('将断开当前服务的插件会话并中止授权操作。解锁前外部插件不可用。继续？')))return;
    pcDirty=false;loginLinks.clear();
    await act('vault',{action:'lock'},b);
  },'danger'));
  if(v.kind==='password'&&vcLocal){
    const change=el('details',{},el('summary',{},ui('修改主密码')));
    vcPasswords(change,'change');box.append(change);
  }
  const entries=s.plugins.filter(p=>!p.locked&&(p.login||p.token||p.fields));
  $('vcEntries').replaceChildren(...(entries.length?entries.map(p=>vcAccount(p,s)):[pcLabel(ui('暂时没有可管理的外部插件。'))]));
}
const pcLabel=(t,cls='soft')=>el('span',{className:cls,textContent:t});
const pcRisk='插件程序可以当前用户身份访问本机或网络。检测会启动程序或连接服务器，npx、uvx 等还可能下载软件。仅继续操作你信任的配置。';
const pcSample=()=>button(ui('添加本机文本示例'),async b=>pcAddDone(await act('preset',{name:'local-text'},b),'local-text'));
const pcId=p=>pcView==='managed'?p.name:p.id||p.from+' / '+p.name;
function pcPick(view,id='',scroll=false){
  if(pcDirty&&!confirm(ui('放弃尚未保存的插件权限？')))return;
  pcDirty=false;
  if(view!==pcView||!id){$('pcFilter').value='';$('pcSearch').value=''}
  if(view==='remote')$('pcManual').hidden=true;
  pcView=view;pcSelected=id;pcKey='';
  drawPlugins(S);
  if(scroll&&matchMedia('(max-width:860px)').matches)$('pcDetail').scrollIntoView({block:'start'});
}
function pcOption(text,sub,checked,disabled=false){
  const i=el('input',{type:'checkbox',checked,disabled});
  i.onchange=()=>{pcDirty=true};
  return {i,label:el('label',{className:'pc-option'},i,el('span',{},text,sub&&pcLabel(sub)))};
}
function pcTag(p,view=pcView){
  if(view==='ext')return pcLabel(ui('仅查看'),'pc-chip');
  if(view==='found')return pcLabel(p.problem?ui('需配置'):p.disabled?ui('来源已停用'):p.kind,'pc-chip'+(p.problem?' needs':''));
  return pcLabel(ui(p.state),'pc-chip '+(p.error?'failed':p.on?'enabled':!p.checked?'needs':''));
}
function pcAddDone(r,name){
  if(!r)return;
  $('pcManual').hidden=true;
  $('pluginText').value='';
  $('pcSearch').value='';$('pcFilter').value='';
  pcPick('managed',name,true);
  const plugin=r.state.plugins.find(p=>p.name===name);
  toast(plugin?.token?ui('已加入 ToolOne。请填写令牌并检测连接。'):plugin?.login?ui('已加入 ToolOne。请先登录并选择工作区。'):ui('已加入 ToolOne。请检测连接并保存权限，助手才能调用。'));
}
function pcCandidate(p){
  const conflict=S.plugins.some(s=>s.name===p.name);
  const fields=[pcDiv('pc-line',el('h2',{},p.name),pcTag(p)),pcLabel([ui(p.from),p.version&&'v'+p.version,p.inferred?ui('自动识别'):ui('配置文件')].filter(Boolean).join(' · '))];
  if(p.file)fields.push(pcDiv('pc-path',pcLabel(ui('来源文件')),el('code',{},p.file)));
  if(p.entry)fields.push(pcDiv('pc-path',pcLabel(ui('启动入口')),el('code',{},p.entry)));
  if(p.inferred)fields.push(pcDiv('pc-banner',ui('从安装信息推测启动方式。请核对入口，若需要额外参数请手动添加。')));
  if(p.host)fields.push(pcDiv('pc-banner',ui('仅添加主机清单中的 MCP 启动项。原程序的权限、视图与宿主接口不会继承。')));
  if(conflict)fields.push(pcDiv('pc-banner',ui('已添加同名插件。可查看或移除已有配置，也可改名后另行加入。'),
    pcDiv('btns',button(ui('管理已添加的插件'),()=>pcPick('managed',p.name,true)))));
  if(p.problem)return [...fields,pcDiv('pc-banner',ui(p.problem)),button(ui('手动添加'),()=> $('pcAdd').click())];
  fields.push(pcDiv('pc-box',ui(p.about),el('br'),p.secrets+ui(' 项环境变量或请求头，值已隐藏。')),
    pcDiv('soft',ui('加入时会将启动配置和所需凭据复制到本机 ToolOne 数据目录。原软件的授权不会继承。来源变更后需要重新加入。')));
  if(p.disabled)fields.push(pcDiv('pc-banner',ui('此项在来源软件中已停用。请确认原因，加入不会改变来源状态。')));
  const alias=el('input',{type:'text',value:p.name,maxLength:64,'placeholder':ui('ToolOne 中的名称')});
  alias.setAttribute('aria-label',ui('插件名称'));
  fields.push(el('h3',{},ui('在 ToolOne 中显示为')),pcDiv('pc-line',alias),
    pcDiv('btns',button(ui('加入插件'),async b=>{
      const name=alias.value.trim();
      if(!name)return toast(ui('请填写插件名称。'));
      if(S.plugins.some(s=>s.name===name))return toast(ui('已添加同名插件，请管理已有配置或改用其他名称。'));
      pcAddDone(await act('adopt',{id:p.id,alias:name},b),name);
    },'main')),pcDiv('soft',ui('加入后不会自动运行。检测连接并保存权限后，助手才能调用。')));
  return fields;
}
const loginLinks=new Map();
function pcLogin(p,s){
  const {name,rev,login}=p;
  const controls=pcDiv('pc-line btns');
  const status=login.pending?ui('等待浏览器授权'):login.needsLogin?ui('登录已失效'):login.signedIn?ui('已登录'):ui('未登录');
  const box=pcDiv('pc-box pc-login',el('strong',{},ui('账号登录 · ')+status),
    pcDiv('soft',login.pending?ui('请在同一浏览器中完成授权，10 分钟内有效。成功后会自动检测工具。'):
      ui('登录凭据由凭据中心加密保存。获准的助手共用此账号。')),controls);
  if(login.pending){
    const link=loginLinks.get(name);
    if(link?.rev===rev)controls.append(el('a',{href:link.url,target:'_blank',rel:'noreferrer noopener',textContent:ui('重新打开授权页')}));
    controls.append(button(ui('取消登录'),async b=>{
      if(await act('cancelPluginLogin',{name,rev},b))loginLinks.delete(name);
    }));
  }else{
    loginLinks.delete(name);
    const start=button(login.signedIn||login.needsLogin?ui('重新授权'):ui('登录授权'),async b=>{
      if((login.signedIn||login.needsLogin||pcDirty)&&!confirm(ui('重新授权成功后，原工具及助手授权会清空，需要重新选择。继续？')))return;
      pcDirty=false;
      const tab=window.open('about:blank','_blank');
      if(tab){tab.opener=null;tab.document.body.textContent=ui('正在连接 ')+p.about+ui('，请稍候…')}
      const r=await act('loginPlugin',{name,rev},b);
      if(!r){tab?.close();return}
      const url=r.data.url;
      loginLinks.set(name,{rev,url});
      if(S&&$('vc').hidden){pcKey='';drawPlugins(S)}
      else{vcKey='';drawVault(S)}
      if(tab&&!tab.closed)tab.location.replace(url);
      else toast(ui('请点击“重新打开授权页”完成登录。'));
    },login.signedIn?'':'main');
    start.disabled=s.paused||p.state==='检测中'||p.invalid;
    if(vcLocal)controls.append(start);
    else controls.append(pcLabel(ui('网页登录需用本机或 SSH 转发的回环地址打开面板。')));
  }
  if(login.signedIn||login.needsLogin)controls.append(button(ui('退出登录'),async b=>{
    if(!confirm(ui('退出此插件的本机登录并中断相关任务？将清除保存在 ToolOne 的登录凭据和助手授权。若要撤销服务端授权，请到服务商账户设置操作。')))return;
    pcDirty=false;
    await act('logoutPlugin',{name,rev},b);
  }));
  return box;
}
function pcManaged(p,s){
  const {name,rev}=p;
  const fields=[pcDiv('pc-line',el('h2',{},name),pcTag(p)),pcLabel(ui(p.from)+' · '+p.kind+' · '+ui(p.about))];
  if(p.locked)return [...fields,pcDiv('pc-banner',ui(p.state)+ui('，暂时无法调用。')),button(ui('打开凭据中心'),()=>go('credentials'),'main')];
  if(p.token)fields.push(pcToken(p,s));
  if(p.secrets&&!p.token)fields.push(pcDiv('soft',p.secrets+ui(' 项环境变量或请求头，值已隐藏。')));
  if(p.error)fields.push(pcDiv('pc-banner',uiMessage(p.error)));
  if(p.login)fields.push(pcLogin(p,s));
  if(!p.checked&&!p.login&&!p.token)fields.push(pcDiv('pc-box',p.invalid?ui('此配置暂不支持，请核对原配置后重新添加。'):ui('先检测连接，查看这个插件提供哪些工具。检测不会替助手开通任何权限。')));
  if(p.on && (s.mode==='readonly'||!s.groups.plugins||s.paused))fields.push(pcDiv('pc-banner',ui('已保存授权，当前全局设置阻止助手调用。')));
  const actions=pcDiv('pc-line btns');
  const probe=button(p.checked?ui('重新检测'):ui('检测连接'),async b=>{
    if(!confirm(ui('检测「')+p.name+'」？\n\n'+ui(pcRisk)+(p.checked?ui('\n重新检测会中断当前会话，声明有变化的工具需重新授权。'):'')+(pcDirty?ui('\n将丢弃未保存的权限修改。'):'')))return;
    pcDirty=false;b.textContent=ui('检测中…');
    const r=await act('probePlugin',{name,rev},b);
    pcKey='';drawPlugins(S);
    if(!r)toast(ui('检测失败，请检查启动程序、配置或服务状态。'));
  },p.checked?'':'main');
  probe.disabled=p.invalid||s.paused||p.state==='检测中';
  const needsLogin=p.token&&!p.token.saved||p.login&&(!p.login.signedIn||p.login.pending);
  if(!needsLogin)actions.append(probe);
  if(p.active)actions.append(button(ui('断开会话'),b=>act('stopPlugin',{name,rev},b)));
  if(p.on)actions.append(button(ui('立即停用'),b=>{pcDirty=false;return act('plugin',{name,rev,on:false},b)},'danger'));
  actions.append(el('span',{className:'grow'}),button(ui('移除插件'),async b=>{
    if(!confirm(ui('从 ToolOne 移除插件「')+name+ui('」？\n\n将中断相关任务，删除该插件在 ToolOne 中的配置和授权。不会卸载本机程序或删除原配置。')))return;
    const r=await act('plugin',{name,rev,on:null},b);
    if(!r)return;
    pcDirty=false;pcKey='';drawPlugins(S);
    toast(s.remotePlugins?.some(v=>v.added===name)?ui('已移除。可从「远程插件」重新添加，凭据和授权需重新设置。'):ui('已从 ToolOne 移除「')+name+ui('」。本机程序和原配置已保留。'));
  },'danger'));
  fields.push(actions);
  if(needsLogin)return fields;
  if(!p.checked)return [...fields,pcDiv('soft pc-footer',p.kind==='HTTP'?ui('检测会访问远程服务，成功后请选择工具与助手。'):ui(pcRisk))];
  fields.push(pcDiv('soft', ui('上次检测于 ')+new Date(p.checked).toLocaleString('zh-CN')+(p.used?ui(' · 本服务最近调用于 ')+new Date(p.used).toLocaleTimeString('zh-CN'):'')));
  if(!p.tools.length)return [...fields,pcDiv('pc-box',ui('连接成功，服务未提供可调用的工具。'))];
  let mode=p.firstSetup?'demand':p.mode;
  const hint=pcDiv('soft pc-hint',pcHints[mode]);
  hint.setAttribute('aria-live','polite');
  const modes=el('fieldset',{className:'pc-modes'},el('legend',{},ui('调用模式')));
  for(const [value,title] of Object.entries(pcModes)){
    const input=el('input',{type:'radio',name:'pcMode',value,checked:mode===value});
    input.onchange=()=>{
      if(!input.checked)return;
      pcDirty=true;mode=value;hint.textContent=pcHints[mode];
      toolList.classList.toggle('pc-direct',mode==='always');
    };
    modes.append(el('label',{},input,title));
  }
  fields.push(modes,hint);
  if(p.firstSetup)fields.push(pcDiv('soft',ui('当前仍停用。选择工具和助手后，点击下方“保存权限”才会启用。')));
  const options=p.tools.map(t=>{
    const row=pcOption(t.name,t.about,p.allowed.includes(t.name));
    if(t.alias)row.label.lastElementChild.append(pcLabel(t.alias,'soft pc-alias'));
    return {...row,name:t.name,alias:t.alias||''};
  });
  const tally=el('h3',{className:'grow'});
  const count=()=>{tally.textContent=ui('允许的工具  ')+options.filter(o=>o.i.checked).length+' / '+options.length};
  options.forEach(o=>o.i.addEventListener('change',count));count();
  const select=state=>{options.forEach(o=>o.i.checked=state);pcDirty=true;count();rules.forEach(r=>r.sync())};
  const toolList=pcDiv('pc-scroll'+(mode==='always'?' pc-direct':''),options.map(o=>o.label));
  fields.push(pcDiv('pc-line',tally,button(ui('全选'),()=>select(true),'pc-link'),button(ui('清空'),()=>select(false),'pc-link')),toolList);
  if(options.length>8){
    const input=el('input',{type:'text',placeholder:ui('筛选工具名或别名')});
    input.oninput=()=>options.forEach(o=>o.label.hidden=!(o.name+' '+o.alias).toLowerCase().includes(input.value.trim().toLowerCase()));
    fields.splice(fields.length-1,0,pcDiv('pc-line',input));
  }
  const local=pcOption(ui('本机 stdio 客户端'),ui('共用这一项授权，仅勾选你信任的本机应用。'),p.local);
  const clients=s.connections.map(c=>{
    const disabled=!!c.perm.roots;
    const why=disabled?ui('仅限共享目录，不可使用插件'):c.perm.groups.plugins===false?ui('助手的外部插件开关已关闭'):c.perm.paused?ui('助手已暂停'):c.perm.mode==='readonly'?ui('此助手为只读'):'';
    const sub=[c.service,ui('连接 ')+c.id.slice(0,8),why].filter(Boolean).join(' · ');
    return {...pcOption(c.name,sub,!disabled&&p.grants.includes(c.id),disabled),id:c.id};
  });
  const actors=[{...local,id:'local'},...clients];
  const rules=actors.map(o=>{
    const limit=p.limits?.[o.id];
    const custom=pcOption(ui('限制此助手的工具'),ui('仅在上方已勾选的工具中进一步限制。'),Array.isArray(limit));
    const subset=options.map(t=>pcOption(t.name,'',limit?.includes(t.name)??false));
    const list=pcDiv('pc-subset',subset.map(t=>t.label));
    const box=pcDiv('pc-actor',custom.label,list);
    const sync=()=>{
      box.hidden=!o.i.checked;list.hidden=!custom.i.checked;
      subset.forEach((choice,i)=>choice.label.hidden=!options[i].i.checked);
    };
    o.i.addEventListener('change',sync);custom.i.addEventListener('change',sync);
    toolList.addEventListener('change',sync);sync();
    return {o,custom,subset,box,sync};
  });
  fields.push(el('h3',{},ui('允许哪些助手使用')),pcDiv('pc-scroll',rules.flatMap(r=>[r.o.label,r.box])));
  if(!clients.length)fields.push(pcDiv('soft',ui('还没有远程助手连接。配对后可在这里单独授权。')));
  const ask=pcOption(ui('每次调用都要我确认'),ui('即使处于完全放行模式也会询问。关闭后仍遵循全局权限模式。'),p.ask);
  fields.push(el('h3',{},ui('运行规则')),ask.label,
    pcDiv('pc-line pc-footer',button(ui('保存权限'),async b=>{
      const allowed=options.filter(o=>o.i.checked).map(o=>o.name),grants=clients.filter(o=>o.i.checked).map(o=>o.id);
      const on=mode!=='disabled', every=ask.i.checked;
      if(on&&(!allowed.length||(!grants.length&&!local.i.checked)))return toast(ui('至少选一个工具和一个助手，或选择“禁用”。'));
      if(on&&!confirm(ui('以“')+pcModes[mode]+ui('”模式授权「')+name+ui('」的 ')+allowed.length+ui(' 个工具给 ')+(grants.length+Number(local.i.checked))+ui(' 个使用方？\n')+(every?ui('每次调用需要确认。'):ui('部分操作可能直接执行。'))+ui('\n保存会中断此插件当前会话。')))return;
      const limits=Object.fromEntries(rules.filter(r=>r.o.i.checked&&r.custom.i.checked).map(r=>[r.o.id,
        options.filter((v,i)=>v.i.checked&&r.subset[i].i.checked).map(v=>v.name)]));
      const r=await act('configurePlugin',{name,rev,on,exposure:on?mode:'demand',ask:every,allowed,local:local.i.checked,grants,limits},b);
      if(r){pcDirty=false;pcKey='';drawPlugins(S)}
    },'main'),button(ui('还原'),()=>{pcDirty=false;pcKey='';drawPlugins(S)})));
  fields.push(pcDiv('soft pc-footer',ui('保存后请刷新助手的工具列表或重新连接。每个插件独立设置，所有获准助手共用该插件的调用模式。')));
  return fields;
}
function drawPlugins(s){
  if(s.vault&&!s.vault.unlocked&&s.plugins.some(p=>p.locked)){pcDirty=false;pcKey='';loginLinks.clear()}
  const managed=s.plugins||[],found=s.found||[],scanned=s.scanned;
  fill('pcFolders',s.pluginScanFolders||[],dir=>pcDiv('pc-line pc-dir',pcLabel(dir,'grow'),button(ui('移除目录'),()=>pcScanNow({removeDir:dir}),'pc-link')));
  const ext=s.extensions||[],source=pcView!=='managed',items=pcView==='ext'?ext:source?found:managed;
  const hint=s.paused?ui('服务已暂停，插件不可运行。'):!s.groups.plugins?ui('总开关已关闭。可在本机检测和配置，助手不能调用。'):s.mode==='readonly'?ui('当前为只读模式，助手不能运行插件。'):ui('仅所选助手能调用已授权的工具。改动后请刷新客户端工具列表。');
  $('pcHint').textContent=s.vault&&!s.vault.unlocked&&(s.vault.initialized||s.vault.problem||s.vault.kind==='password')?
    ui('外部插件不可用。请先打开凭据中心，初始化或解锁。'):hint;
  $('pcSummary').textContent=ui('已添加 ')+managed.length+ui(' 个  ·  已启用 ')+managed.filter(p=>p.on).length+ui(' 个  ·  ')+(scanned?ui('发现 ')+found.length+ui(' 项'):ui('尚未扫描'));
  fill('pcGate',[s.groups.plugins],on=>toggle(on,ui('允许助手调用插件'),'',v=>act('group',{id:'plugins',on:v}),WARN.plugins));
  fill('pcViews',[['managed',ui('已添加 ')+managed.length,!source],['remote',ui('远程插件'),pcView==='remote'],['found',ui('本机发现')+(scanned?' '+found.length:''),pcView==='found'],...(ext.length?[['ext',ui('扩展 ')+ext.length,pcView==='ext']]:[])],([key,label,active])=>{
    const b=button(label,()=>pcPick(key));b.setAttribute('aria-pressed',active);return b;
  });
  const remote=pcView==='remote';
  $('pcRemote').hidden=!remote;$('pcList').hidden=$('pcDetail').hidden=remote;
  if(remote){
    $('pcDetail').replaceChildren();pcKey='';
    pcRemoteCards(s);return;
  }
  const filter=$('pcFilter');
  const opts=source?[['',ui('所有来源')],...Array.from(new Set(items.map(f=>f.from)),n=>[n,ui(n)])]:[['',ui('全部状态')],['on',ui('已启用')],...Object.entries(pcModes),['error',ui('连接失败')]];
  if(filter.dataset.opts!==JSON.stringify(opts)){
    filter.dataset.opts=JSON.stringify(opts);filter.replaceChildren(...opts.map(([value,textContent])=>el('option',{value,textContent})));
  }
  fill('pcSources',pcView==='found'&&scanned?[s.sources]:[],sources=>el('details',{},el('summary',{},ui('已检查 ')+sources.length+ui(' 个配置位置 · 查看详情')),
    sources.map(v=>pcDiv('',ui(v.from)+' · '+ui(v.status)+(v.count?' · '+v.count+ui(' 项'):'')))));
  const q=$('pcSearch').value.trim().toLowerCase(),f=filter.value;
  const rows=items.filter(p=>(!f||(source?p.from===f:f==='on'?p.on:f==='error'?p.error:p.mode===f))&&
    [p.name,p.from,p.about,p.file,p.entry,p.version,...(p.tools||[]).map(t=>t.name)].join(' ').toLowerCase().includes(q));
  let p=rows.find(v=>pcId(v)===pcSelected);
  if(!p&&!pcDirty){p=rows[0];pcSelected=p?pcId(p):''}
  fill('plugins',rows.map(r=>[r,pcId(r)===pcSelected,pcView]),([r,selected])=>{
    const b=button('',()=>pcPick(pcView,pcId(r),true),'pc-item');
    b.setAttribute('aria-pressed',selected);
    b.append(pcLabel(r.name.slice(0,1).toUpperCase(),'pc-icon'),pcDiv('pc-name',el('strong',{className:'cut',textContent:r.name}),
      pcLabel(source?ui(r.from)+(r.version?' · v'+r.version:''):pcModes[r.mode]+' · '+r.allowed.length+'/'+r.tools.length+ui(' 个工具'),'soft cut')),pcTag(r));
    return b;
  },items.length?ui('没有匹配的插件。'):source?(scanned?ui('没有找到 MCP 配置，可查看上方扫描详情。'):ui('点击“扫描本机”读取已有配置。')):ui('还没有添加插件。'));
  if(pcDirty && managed.some(v=>v.name===pcSelected))return;
  const key=JSON.stringify([pcView,p,s.paused,s.connections.map(c=>[c.id,c.name,c.perm])]);
  if(pcKey===key)return;
  pcKey=key;
  $('pcDetail').replaceChildren(...(p?(source?pcCandidate(p):pcManaged(p,s)):[
    el('h2',{},items.length?ui('没有匹配的插件'):ui('接入你的第一个插件')),pcDiv('pc-box',ui('1　从远程插件一键添加，或扫描本机、手动添加。'),el('br'),ui('2　核对来源，检测连接并选择工具。'),el('br'),ui('3　勾选允许使用的助手，启用并保存权限。')),
    pcDiv('soft',ui('支持 Claude、Codex、Gemini、Cursor、VS Code、Windsurf 等客户端的常见配置。扫描和加入插件都不会执行程序。')),
    pcDiv('btns',button(ui('远程插件'),()=>pcPick('remote')),button(headless?ui('扫描服务器'):ui('扫描本机'),()=> $('pcScan').click(),'main'),!managed.length&&pcSample())]));
}
$('openPlugins').onclick=()=>go('plugins');
async function pcScanNow(options){
  if($('pcScan').disabled||pcDirty&&!confirm(ui('放弃未保存的修改并扫描？')))return;
  pcDirty=false;
  $('pcFolder').disabled=true;
  $('pcProgress').textContent=ui('正在读取配置和安装信息…');
  const r=await act('scanPlugins',options,$('pcScan'));
  $('pcFolder').disabled=false;
  $('pcProgress').textContent=r?'':ui('扫描失败，请检查路径后重试。');
  if(!r)return;
  $('pcSearch').value='';$('pcFilter').value='';
  const focus=options.addDir&&r.state.found.find(p=>p.file?.startsWith(r.state.pluginScanFolders[0]+(r.state.platform==='win32'?'\\':'/')));
  pcPick('found',focus?.id||'');
}
$('pcScan').onclick=()=>pcScanNow({});
$('pcFolder').onclick=()=>chooseFolder(null,addDir=>pcScanNow({addDir}));
$('pcAdd').onclick=()=>{
  if(pcDirty&&!confirm(ui('放弃未保存的修改并添加插件？')))return;
  pcDirty=false;pcKey='';
  if(pcView==='remote')pcPick('managed');else drawPlugins(S);
  $('pcManual').hidden=false;$('pluginText').focus();
  fill('presets',S.presets,p=>button(p.name+' · '+ui(p.title),async b=>pcAddDone(await act('preset',{name:p.name},b),p.name)));
};
$('pcCancel').onclick=()=>{$('pcManual').hidden=true;$('pluginText').value=''};
$('pcSearch').oninput=$('pcFilter').onchange=()=>drawPlugins(S);
$('addPlugin').onclick=async e=>{
  const before=S.plugins.map(p=>p.name);
  const r=await act('addPlugins',{text:$('pluginText').value},e.target);
  if(r)pcAddDone(r,r.state.plugins.find(p=>!before.includes(p.name))?.name);
};
