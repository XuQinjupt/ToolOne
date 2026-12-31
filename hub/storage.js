// Loaded only by the authenticated control panel. Do not rescan on each state tick.
const stLabels=uiLabels({trash:'回收站',logs:'历史日志',backups:'升级备份'});
let stData,stCurrent='trash',stOpen=false,stBusy=false,stToken=null;
function stSize(bytes){
  let i=0;
  while(bytes>=1024&&i<4){bytes/=1024;i++}
  return (i?Number(bytes.toFixed(2)):bytes)+' '+['B','KiB','MiB','GiB','TiB'][i];
}
const stSum=list=>list.reduce((n,x)=>n+x.bytes,0);
function drawStorageState(s){
  const warning=s.storageWarning;
  fill('storageWarning',warning?[warning]:[],x=>pcDiv('pc-line',pcLabel(ui('回收站已占用 ')+stSize(x.bytes)+ui('，达到 ')+x.limitMB+ui(' MiB 提醒值。'),'grow'),
    button(ui('查看存储'),()=>go('storage'))));
  $('storageWarning').hidden=!warning||tab==='storage';
  if(tab!=='storage'){stOpen=false;return}
  if(!stOpen){stOpen=true;void stRequest()}
}
function stRender(data){
  stData=data;
  const total=stSum(data.groups);
  $('stStatus').textContent=(data.standard?ui('安装目录'):ui('自定义数据目录'))+ui(' · 共 ')+stSize(total)+' · '+new Date(data.at).toLocaleTimeString(uiLocale)+ui(' 统计 · 按文件大小估算，实际释放空间可能不同。')+
    (data.partial?ui(' 存在链接、未完成的操作或无法访问的项目，部分统计可能不完整。'):'');
  $('stUsage').replaceChildren(...data.groups.filter(g=>g.bytes||g.label==='回收站').sort((a,b)=>b.bytes-a.bytes).map(g=>
    pcDiv('st-meter',pcDiv('pc-line',el('span',{className:'grow'},ui(g.label)),el('strong',{},stSize(g.bytes))),
      el('progress',{value:g.bytes,max:total||1,ariaLabel:ui(g.label)}))));
  $('stDays').value=String(data.policy.days);
  $('stLimit').value=data.policy.limitMB;
  const trashSize=stSum(data.items.filter(x=>x.kind==='trash'));
  const over=data.policy.limitMB&&trashSize>=data.policy.limitMB*1048576;
  const last=data.lastRun;
  $('stLast').textContent=(data.policy.invalid?ui('读取设置失败，自动清理已关闭。 '):'')+
    (over?ui('回收站已达到容量提醒值。 '):'')+
    (last?ui('最近自动清理 · ')+new Date(last.time).toLocaleString(uiLocale)+ui(' · 已清理 ')+last.removed+ui(' 项，失败 ')+last.failed+ui(' 项。'):'');
  $('stLast').className=over||data.policy.invalid||last?.failed?'danger':'soft';
  stDrawList();
}
function stDrawList(){
  const items=stData.items.filter(i=>i.kind===stCurrent);
  const available=items.filter(i=>!i.unsafe&&(!i.active||i.bytes));
  $('stTabs').replaceChildren(...Object.entries(stLabels).map(([k,label])=>{
    const b=button(label+' '+stData.items.filter(i=>i.kind===k).length,()=>{stCurrent=k;stDrawList()});
    b.setAttribute('aria-pressed',k===stCurrent);return b;
  }));
  $('stCount').textContent=items.length+ui(' 项 · ')+stSize(stSum(items))+ui(' · 按大小排序');
  $('stNote').textContent=({trash:ui('恢复不会覆盖现有文件。缺少原路径的旧项目可恢复到自选目录，不参与自动清理。'),
    logs:ui('只清理 ToolOne 的活动日志和服务日志。正在使用的日志会清空内容并保留文件，新的记录会继续写入。'),
    backups:stData.standard?ui('仅列出可识别的旧版升级备份，可能包含旧配置或工作资料。删除会影响回退能力。'):ui('自定义数据目录无法确认旧版备份归属，已关闭备份清理。')})[stCurrent];
  const clear=$('stClear');
  clear.textContent=({trash:ui('清空回收站'),logs:ui('清空日志'),backups:ui('清理全部旧备份')})[stCurrent];
  clear.disabled=!available.length;
  clear.onclick=()=>stPreview(stCurrent,'all');
  $('stList').replaceChildren(...(items.length?items.map(x=>{
    const actions=pcDiv('btns');
    const when=x.time?new Date(x.time).toLocaleString(uiLocale):ui('未知');
    const time=x.kind==='trash'?(x.estimated?ui('估计时间 '):ui('删除于 ')):ui('修改于 ');
    const line=pcDiv('st-row',pcDiv('pc-line',el('strong',{className:'grow'},x.name),el('strong',{},stSize(x.bytes))),
      pcDiv('soft',time+when+' · '+x.files+ui(' 个文件')),
      x.kind==='trash'&&pcDiv('soft',ui('原路径 · ')+(x.original||ui('记录缺失，请另选恢复目录'))),actions);
    if(x.unsafe)actions.append(pcLabel(ui('目录结构异常、正在处理或含链接，已跳过。'),'danger'));
    else{
      if(x.kind==='trash'){
        if(x.original)actions.append(button(ui('恢复原位'),()=>stRestore(x)));
        actions.append(button(ui('恢复到…'),()=>chooseFolder(null,dir=>stRestore(x,dir),true)));
      }
      if(!x.active||x.bytes)actions.append(button(x.active?ui('清空内容'):ui('永久删除'),()=>stPreview(x.kind,x.id),'danger'));
    }
    return line;
  }):[pcDiv('soft st-row',ui('暂无项目。'))]));
}
async function stRequest(body={action:'report'}){
  if(stBusy)return toast(ui('存储操作进行中，请稍候。'));
  stBusy=true;
  $('stRefresh').disabled=$('stSave').disabled=true;
  $('stStatus').textContent=body.action==='report'?ui('正在统计本机文件…'):ui('正在处理，请保持页面打开…');
  try{
    if(body.action!=='report'){
      const result=await api('storage',body);
      draw(result.state);
      if(body.action==='preview'){
        stToken=result.data.token;
        const items=result.data.items;
        $('stTotal').textContent=ui('共 ')+items.length+ui(' 项，预计释放 ')+stSize(stSum(items))+ui('。只会清理下列项目。');
        $('stPreview').replaceChildren(...items.map(x=>pcDiv('st-preview',el('strong',{},x.name+' · '+stSize(x.bytes)),
          pcDiv('soft',x.kind==='trash'?x.original||ui('原路径未知'):x.active?ui('清空内容'):stLabels[x.kind]))));
        $('stConfirm').showModal();
        return;
      }
      if(body.action==='purge'){
        const d=result.data;
        toast(ui('已清理 ')+d.removed+ui(' 项，共 ')+stSize(d.bytes)+(d.errors.length?ui('。未完成 ')+d.errors.length+ui(' 项，请刷新核对。'):'。'));
      }else toast(body.action==='policy'?ui('回收站设置已保存。'):ui('已恢复，目标目录没有自动共享。'));
    }
    const result=await api('storage',{action:'report'});
    draw(result.state);stRender(result.data);
  }catch(e){
    $('stStatus').textContent=ui('操作未完成，请重新统计。');
    toast(e instanceof TypeError?ui(TOOL_ERR):e.message);
  }finally{
    if(body.action==='preview'&&stData)$('stStatus').textContent=ui('预览有效期 2 分钟。发生变化的项目会跳过。');
    stBusy=false;$('stRefresh').disabled=false;$('stSave').disabled=!stData;
  }
}
function stPreview(kind,id){return stRequest({action:'preview',kind,id})}
function stRestore(item,folder){
  if(confirm(ui('将「')+item.name+ui('」恢复到 ')+(folder||item.original)+ui('？不会覆盖已有内容。')))return stRequest({action:'restore',kind:'trash',id:item.id,folder});
}
$('stRefresh').onclick=()=>stRequest();
$('stCancel').onclick=()=>$('stConfirm').close();
$('stConfirm').onclose=()=>{stToken=null};
$('stPurge').onclick=()=>{
  const token=stToken;stToken=null;$('stConfirm').close();
  if(token)return stRequest({action:'purge',token,confirm:true});
};
$('stSave').disabled=true;
$('stSave').onclick=()=>{
  if(!stData||!$('stLimit').reportValidity())return;
  const days=Number($('stDays').value),limitMB=$('stLimit').valueAsNumber;
  if(days){
    const due=stData.items.filter(i=>i.kind==='trash'&&!i.estimated&&!i.unsafe&&i.original&&i.time<=Date.now()-days*86400000);
    if(!confirm(ui('启用自动永久删除？每次检查将删除已满 ')+days+ui(' 天、有完整记录的回收站项目，包括已有项目。当前预计到期 ')+due.length+ui(' 项（')+stSize(stSum(due))+ui('）。此操作不可撤销。')))return;
  }
  return stRequest({action:'policy',days,limitMB,confirm:true});
};
