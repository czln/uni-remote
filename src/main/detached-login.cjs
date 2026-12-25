'use strict';
const {setTimeout:wait}=require('node:timers/promises');
const {supportedSize}=require('./host-display.cjs');

// Only a mutually trusted, explicit independent login on a detached Aqua
// host can request a refresh. Never use a stale physical identifier.
async function prepareDetachedLogin({machine,authorized,mode,trace=()=>{}}) {
  if (!mode || !supportedSize(mode.width,mode.height) || ![60,120].includes(mode.fps) ||
      !machine?.loginOutput || typeof machine.refreshDetached!=='function' ||
      typeof machine.finishDetached!=='function' || typeof machine.detachedDrawable!=='function')
    throw Error('未启用无屏登录检查。');
  function check() {
    if (authorized()!==true || machine.physicallyDetached()!==true)
      throw Error('未能确认无屏环境或授权已变化，已停止连接。');
  }
  for (let i=0;i<3;i++) {check();await wait(120);}
  check();
  const initial=machine.outputState();
  trace('detached',initial);
  // A detached Mac can report a drawable fallback long after the lock
  // window has gone blank. Never request activity on an arbitrary display.
  const drawable=initial===1 && machine.detachedDrawable()===true;
  const fallback=drawable && machine.detachedFallback?.()===true;
  if (drawable && !fallback) return null;
  if (initial===3 && machine.loginOutput.eligible()===true) return mode;
  if (!fallback && ![2,4].includes(initial)) throw Error('无屏输出身份未确认，已停止连接。');
  let token=0;
  try {
    check();
    if (fallback && machine.detachedFallback()!==true) throw Error('无屏占位屏已改变，已停止连接。');
    token=machine.refreshDetached();
    trace('refresh',token?1:0);
    if (!token && machine.loginOutput.eligible()!==true)
      throw Error('无法刷新已断开显示器的系统记录。');
    let stable=0,previous=-1;
    for (let i=0;i<44;i++) {
      await wait(80);
      check();
      const state=machine.outputState();
      if (state!==previous) {
        trace('output',state);previous=state;stable=0;
      }
      if (fallback && (state!==1 || machine.detachedFallback()!==true))
        throw Error('无屏占位屏已改变，已停止连接。');
      if (state===1 && machine.detachedDrawable()===true) {
        if (++stable>=3) return null;
      } else if (state===3 && machine.loginOutput.eligible()===true) {
        if (++stable>=3) return mode;
      } else stable=0;
    }
    check();
    if (machine.loginOutput.eligible()===true) return mode;
    trace('output',-1);
    throw Error('系统仍保留旧显示器记录，无法确认可用的无屏登录窗口。');
  } finally {
    if (token) machine.finishDetached(token);
  }
}
module.exports={prepareDetachedLogin};
