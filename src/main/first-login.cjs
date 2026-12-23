'use strict';
const {createEnrollment}=require('./login-enrollment.cjs');

// Only the standard profile of the administrator-selected account is eligible.
// In particular, a test --user-data-dir cannot grant system login access.
const agentPath='/Library/PrivilegedHelperTools/local.uniremote.firstlogin/UniLoginAgent.app';
function firstLoginSettings({dir,pairing,enabled,approved,ready,installed,foreground,confirm,open,
                             checkAccess,storage=createEnrollment}) {
  let busy=false,revision=0,accessNotice='';
  const verified=()=>{
    try {return installed()===true;} catch {return false;}
  };
  function reason(active) {
    if (!active) return '未核实当前用户的系统组件，可以撤销之前的授权。';
    if (!enabled()) return '请先在本机开启「允许被控」。';
    if (!approved()) return '请先确认「登录后启动」已生效，以便进入桌面后接管连接。';
    if (!ready()) return '请先允许主应用录屏和辅助功能，再为登录组件单独授权。';
    return '';
  }
  const grants=storage({dir,pairing,eligible:()=>foreground() && !reason(verified())});
  function read() {
    const active=verified();
    const peer=grants.recordedPeer();
    if (!active && !peer) return null;
    let message=reason(active);
    const eligible=!busy && !message;
    if (peer && grants.read()!==peer) message='此记录已失效，请先撤销旧授权。';
    else if (peer && active && !approved())
      message='首次登录授权仍保留，但「登录后启动」未生效。桌面无法自动接管，请恢复登录项或撤销授权。';
    else if (!message) message=busy?'正在核对授权，请稍候。':peer
      ?'已保存授权，系统登录窗口的权限和实际键鼠仍待重启验证。'
      :accessNotice || '授权前会单独核对登录组件在当前桌面的权限。';
    return {installed:active,enabledPeer:peer,eligible,message};
  }
  function revoke(peer) {
    revision++;
    accessNotice='';
    const previous=grants.recordedPeer();
    if (!peer || !previous || previous===peer) grants.disable();
  }
  async function change(peer) {
    if (busy || !foreground()) return;
    if (peer===null) return revoke();
    if (typeof peer!=='string' || !/^[a-f0-9]{64}$/.test(peer)) return;
    const status=read();
    if (!status?.eligible || status.enabledPeer) return;
    const selected=pairing.trusted().filter(d=>d.id===peer && d.platform==='darwin');
    if (selected.length!==1) return;
    const request=++revision;
    busy=true;
    try {
      const yes=await confirm({type:'warning',buttons:['取消','允许这台 Mac'],defaultId:0,cancelId:0,
        message:'允许这台已配对的 Mac 请求首次登录窗口？',
        detail:selected[0].name+' · '+peer.slice(0,12)+'\n\n重启后，这台设备可以查看 macOS 登录窗口并向其发送键鼠操作。仍需由你在系统窗口中认证。此功能处于实机测试阶段，系统可能拒绝输入。'});
      const current=()=>revision===request && foreground() && !reason(verified());
      if (yes!==true || !current()) return;
      let result=null;
      try {result=await checkAccess();} catch {}
      if (!current()) return;
      if (result?.screen!==true || result.input!==true) {
        const missing=[];
        if (result?.screen===false) missing.push('屏幕录制');
        if (result?.input===false) missing.push('辅助功能或事件投递');
        accessNotice=(missing.length?'登录组件尚未获准使用'+missing.join('、')+'。'
          :'无法确认登录组件的权限，请检查组件版本和签名。')+'请打开组件授权窗口核对后重试。';
        return;
      }
      accessNotice='';
      grants.enable(peer);
    } finally {busy=false;}
  }
  async function permissions() {
    if (busy || !foreground() || !verified()) return;
    busy=true;
    try {
      accessNotice='';
      const error=await open(agentPath);
      if (error) throw Error('无法打开已安装的登录组件，请检查安装与签名。');
    } finally {busy=false;}
  }
  return {read,revoke,change,permissions,get busy(){return busy;},active:()=>grants.read()!==null};
}
module.exports={firstLoginSettings};
