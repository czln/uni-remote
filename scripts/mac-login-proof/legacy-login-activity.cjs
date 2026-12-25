'use strict';
// Archived experiment. Used by historical mocks only. Never ship or invoke
// this wake-based path in the desktop app, agent, or hardware diagnostics.
const {setTimeout:delay}=require('node:timers/promises');

// One lease per already-authorized, explicitly requested login. Holding the
// lease never grants permission to view the screen or to send events.
function createLoginActivity({api,power,authorized,wait=delay}) {
  let closed=false,started=false,handle,blocker,sleepLease;
  const check=()=>{
    const allowed=!closed && authorized()===true;
    if (!allowed || closed) throw Error('登录准备已取消或系统授权已变化。');
  };
  function releaseSnapshot() {
    const current=sleepLease;
    sleepLease=undefined;
    try {current?.release();} catch {}
  }
  function release() {
    if (closed) return;
    closed=true;
    releaseSnapshot();
    try {if (handle) api.close(handle);} catch {}
    try {if (blocker!==undefined) power.stop(blocker);} catch {}
    handle=blocker=undefined;
  }
  async function prepare({select,primary,original,independent}) {
    if (started) throw Error('登录画面已在准备中。');
    started=true;
    try {
      check();
      if (primary?.restoring) {await primary.restoring;check();}
      const expected=original()?.id;
      const sleeping=independent===true && !!expected && primary?.sleepingPrimary?.(expected)===true;
      const mustLease=sleeping || (independent===true && !expected && primary?.headless?.()===true);
      check();
      if (sleeping && primary.supportsSleepLease!==false && typeof primary.sleepLease==='function') {
        // Bind the original TV and its geometry before any activity can
        // change its power state. A failed snapshot may never fall back.
        try {sleepLease=primary.sleepLease(expected);}
        catch {throw Error('无法核实休眠主屏，请重新连接。');}
        check();
        if (!sleepLease || sleepLease.id!==expected || typeof sleepLease.acquire!=='function' ||
            typeof sleepLease.release!=='function') throw Error('休眠主屏状态已改变，请重新连接。');
        check();
      }
      const powerHandle=api?.open();
      if (!powerHandle) throw Error('无法启动远程登录显示组件，请核对应用版本。');
      if (closed) {api.close(powerHandle);throw Error('登录准备已取消。');}
      handle=powerHandle;
      for (let attempt=0;;attempt++) {
        check();
        const status=api.state(handle);
        if (status===1) break;
        if (status!==0 || attempt>=60) throw Error('未能核实远程显示活动，请稍后重连。');
        await wait(25);
      }
      check();
      const id=power.start('prevent-display-sleep');
      if (closed) {power.stop(id);throw Error('登录准备已取消。');}
      blocker=id;
      check();
      if (original()?.id!==expected || (sleeping && !sleepLease && primary.sleepingPrimary(expected)!==true))
        throw Error('准备期间主屏状态已改变，请重新连接。');
      check();
      const display=await select(sleepLease);
      releaseSnapshot();
      check();
      if (mustLease && (!primary.active || !primary.valid() || !display || (display.id>>>0)===(expected>>>0)))
        throw Error('独立主屏未生效，已停止准备系统登录窗口。');
      check();
      return display;
    } catch (error) {
      release();
      throw error;
    } finally {
      // A native open can re-enter release() before its result is assigned.
      releaseSnapshot();
    }
  }
  return {prepare,release};
}
module.exports={createLoginActivity};
