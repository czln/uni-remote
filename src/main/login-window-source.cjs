'use strict';

const {setTimeout:wait}=require('node:timers/promises');
const {t}=require('../shared/i18n-main.mjs');

// The native selector has a single process-wide slot. Keep its owner until
// cleanup finishes, including when a synchronous native call re-enters JS.
let owner;

function createWindowLease({authorized,prepareLoginWindow:windowSource,loginOutput,mode,extension=false,outputBound,trace=()=>{}}) {
  const token=Symbol();
  const rect=Buffer.alloc(16);
  const abort=new AbortController();
  let started=false,closed=false,inCall=false,selected=false,deadline,displayToken=0;
  let failure=t('main.loginWindowSource.unavailable');

  function cleanup() {
    if (owner!==token) return;
    try {if (selected) windowSource(3,rect);} catch {}
    try {if (displayToken) loginOutput.close(displayToken);} catch {}
    displayToken=0;
    owner=undefined;
  }
  function release() {
    if (closed) return;
    closed=true;
    abort.abort();
    if (!inCall) cleanup();
  }
  function check() {
    if (!closed && owner===token && performance.now()<deadline) {
      try {if (authorized()===true && !closed && owner===token) return;} catch {}
    }
    failure=t('main.loginWindowSource.cancelledOrChanged');
    throw Error(failure);
  }
  function call(operation) {
    check();
    inCall=true;
    try {return operation();}
    finally {
      inCall=false;
      if (closed) cleanup();
    }
  }
  async function pause(ms) {
    await wait(ms,undefined,{signal:abort.signal});
    check();
  }
  async function select(action) {
    let status=call(()=>{
      const value=windowSource(action,rect);
      // A busy slot (-17) belongs to somebody else. Never cancel it.
      selected=value===0 || value===1;
      return value;
    });
    while (status===0) {
      await pause(35);
      status=call(()=>windowSource(0,rect));
    }
    check();
    trace('selection',status);
    if (status===-18) {
      failure=t('main.loginWindowSource.unsupportedVersion');
      throw Error(failure);
    }
    return status;
  }
  async function prepare() {
    if (started || closed || owner) throw Error(t('main.loginWindowSource.busyOrDone'));
    started=true;
    owner=token;
    deadline=performance.now()+12500;
    try {
      check();
      if (typeof windowSource!=='function') throw Error(failure);
      if (mode) {
        failure=t('main.loginWindowSource.tempDisplayFailed');
        if (!loginOutput || !call(()=>loginOutput.eligible())) throw Error(failure);
        call(()=>{displayToken=loginOutput.open(mode.width,mode.height,mode.fps);});
        trace('opening',displayToken?1:0);
        if (!displayToken) throw Error(failure);
        for (let i=0;;i++) {
          const current=call(()=>loginOutput.state(displayToken));
          if (i===0 || current!==0 || i>=40) trace('sourceState',current);
          if (current===1) break;
          if (current!==0 || i>=40) throw Error(failure);
          await pause(50);
        }
      }
      failure=t('main.loginWindowSource.unverified');
      if (extension && (mode || !outputBound || outputBound()!==true)) throw Error(failure);
      const strategy=extension ? 5 : mode ? 2 : 4;
      let status=await select(strategy);
      // Only "no usable main output" permits a second selection. Strategy
      // 2 still requires exactly one verified, unobscured loginwindow match.
      if (status===-4 && !mode && !extension) status=await select(2);
      // On a newly published output loginwindow can appear a little later.
      // Only retry a missing window on that same verified output. Ambiguous
      // surfaces, changed displays and lost permissions always end the lease.
      for (let i=0;(extension || mode || loginOutput?.detached===true) && status===-5 && i<10;i++) {
        await pause(100);
        if (mode && call(()=>loginOutput.state(displayToken))!==1) throw Error(failure);
        if (extension && outputBound()!==true) throw Error(failure);
        status=await select(strategy);
        if (!mode && !extension && status===-4) status=await select(2);
      }
      check();
      if (status!==1) throw Error(failure);
      const [x,y,width,height]=[0,4,8,12].map(i=>rect.readInt32LE(i));
      if (Math.abs(x)>131072 || Math.abs(y)>131072 || width<16 || height<16 ||
          width>16384 || height>16384) throw Error(failure);
      return {id:0,bounds:{x,y,width,height},scaleFactor:1,displayFrequency:30};
    } catch {
      const message=closed?t('main.loginWindowSource.cancelled'):failure;
      release();
      throw Error(message);
    }
  }
  function bound() {
    if (closed || owner!==token) return false;
    try {
      if (outputBound && outputBound()!==true) return false;
      return !mode || (displayToken!==0 && loginOutput.state(displayToken)===1);
    } catch {return false;}
  }
  return {prepare,release,bound};
}
module.exports={createWindowLease};
