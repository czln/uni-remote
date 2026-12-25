'use strict';
// Developer-only diagnostics. Never called by a viewer or a host. No
// authentication, CEC requests or display configuration are initiated here.
const fs=require('node:fs');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const {checkPair,validTarget,sshOptions}=require('./check-mac-pair.cjs');
const LABELS=Object.freeze({
  imageViewOn:'Mac 发出 Image View On',
  textViewOn:'Mac 发出 Text View On',
  activeSource:'Mac 声明 Active Source',
  standbyRequest:'Mac 请求待机',
  tvOn:'电视回报开机',
  tvStandby:'电视回报待机',
  tvOther:'电视回报过渡或未知电源状态',
  unclassified:'有无法分类的电源消息'
});
const instant=/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}$/;
// Treat timestamps as wall times on the target. They are never parsed in
// the viewer's timezone. Only a canonical date can be passed to SSH.
function validTime(t) {
  if (typeof t!=='string' || t.length!==19 || !instant.test(t)) return false;
  const date=new Date(t+'Z');
  return Number.isFinite(date.valueOf()) && date.toISOString()===t+'.000Z';
}
function report(raw,start,end) {
  const rows=JSON.parse(raw);
  if (!Array.isArray(rows) || rows.length>4096) throw Error();
  const lines=[];
  let last='',wake=0,on=0,standby=0,unknown=0;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length!==2) throw Error();
    const [stamp,kind]=row;
    if (typeof stamp!=='string' || stamp.length!==23 || !validTime(stamp.slice(0,19)) ||
        !/^\.[0-9]{3}$/.test(stamp.slice(19)) || stamp<start || stamp>=end ||
        stamp<last || typeof kind!=='string' || !Object.hasOwn(LABELS,kind)) throw Error();
    last=stamp;
    if (kind==='imageViewOn' || kind==='textViewOn') wake++;
    if (kind==='tvOn') on++;
    if (kind==='tvStandby') standby++;
    if (kind==='unclassified' || kind==='tvOther') unknown++;
    lines.push(stamp.replace('T',' ')+'  '+LABELS[kind]);
  }
  lines.push('Mac 开机请求 '+wake+' 条，电视开机回报 '+on+' 条，电视待机回报 '+standby+' 条，未明确 '+unknown+' 条。');
  if (on) lines.push('窗口内有电视开机回报，未通过保持待机验收。');
  else lines.push('未取得全程待机证明。日志缺失、CEC 隔离或无回报均不能判为通过。');
  lines.push('仅回看目标 Mac 的历史记录，不代表电视当前状态或 Mac 侧指令已送达。');
  return lines.join('\n');
}
function inspect(args,{run=execFileSync,gate=checkPair,lan}={}) {
  const [target,start,end]=args;
  if (args.length!==3 || !validTarget(target,lan) || !validTime(start) || !validTime(end) || start>=end)
    return {code:64,message:'请指定同网段 SSH 目标和被控 Mac 当地的开始、结束时刻，格式为 YYYY-MM-DDTHH:mm:ss。'};
  try {gate([target,'--installed-only']);}
  catch {return {code:1,message:'无法核对两端最新签名构建，已停止读取。'};}
  try {
    const input=fs.readFileSync(path.join(__dirname,'mac-cec-history.py'),'utf8');
    const raw=run('/usr/bin/ssh',[...sshOptions,'--',target,'/usr/bin/python3 -I -B - '+start+' '+end],
      {input,stdio:['pipe','pipe','pipe'],timeout:60000,maxBuffer:512*1024,encoding:'utf8'});
    return {code:0,message:report(raw,start,end)};
  } catch (error) {
    return {code:1,message:error?.status===65?'消息数量超限，请缩短查询时间段。':
      '无法可靠读取电源记录。请检查远端时区、结束时间、日志保留期及访问权限。'};
  }
}
if (require.main===module) {
  const result=inspect(process.argv.slice(2));
  console.log(result.message);
  process.exitCode=result.code;
}
module.exports={inspect,report,validTime};
