'use strict';
const {setTimeout:delay}=require('node:timers/promises');
const {DISPLAY_SIZES,supportedSize}=require('./host-display.cjs');

const CANCEL='虚拟显示器启动已取消';
const TIMEOUT='等待虚拟显示器生效超时';
const INIT='虚拟显示器初始化失败';
const UNCONFIRMED='尚未确认主屏和显示器排列已恢复，请检查显示器设置。';
const RETIRING='系统仍保留独立主屏，请沿用当前模式或稍后再试。';
const LAYOUT_CHANGED='显示器排列已变化，已保留当前设置。';
const RESTORE_FAILED='系统未能还原原来的主屏，请检查显示器设置。';
class DisplayError extends Error {}

// CGDirectDisplayID is unsigned, whereas Chromium can expose a signed int.
function unsignedId(id) {
  if (typeof id==='bigint') id=Number(id);
  return Number.isInteger(id) && id>=-0x80000000 && id<=0xffffffff ? id>>>0 : 0;
}
function matches(display,slot) {
  const {id,scaleFactor:k,bounds,displayFrequency:hz}=display??{};
  return unsignedId(id)===slot.id && Number.isFinite(k) && k>0 &&
    Number.isFinite(bounds?.width) && Number.isFinite(bounds.height) &&
    bounds.width*k===slot.width && bounds.height*k===slot.height &&
    (slot.width!==3520 || k===2) &&
    (hz==null || hz===0 || (Number.isFinite(hz) && Math.abs(hz-slot.hz)<=1));
}
function call(reason,fn) {
  try {return fn();}
  catch (cause) {throw new DisplayError(reason,{cause});}
}

function createVirtualDisplay({api,screen,now=()=>performance.now(),wait=delay,timeoutMs=6000,
  restoreTimeoutMs=3000,onRestoreError=()=>{}}={}) {
  if (!api || !screen) throw new DisplayError('虚拟显示器组件未就绪');
  if (typeof now!=='function' || typeof wait!=='function' || typeof onRestoreError!=='function' ||
      !Number.isFinite(timeoutMs) || timeoutMs<0 || !Number.isFinite(restoreTimeoutMs) || restoreTimeoutMs<0)
    throw new DisplayError('虚拟显示器参数无效');
  let current=null,restoring=null;

  // Report only local diagnostics. Cleanup must not throw into the session
  // teardown path, even if the window has already closed.
  function warn(message) {
    try {void Promise.resolve(onRestoreError(message)).catch(()=>{});} catch {}
    return false;
  }
  async function observe(token) {
    if (!Number.isInteger(token) || token<=0 || token>0xffffffff) return warn(UNCONFIRMED);
    const end=now()+restoreTimeoutMs;
    for (;;) {
      const state=api.restored(token);
      if (state===1) return true;
      if (state===-1) return warn(LAYOUT_CHANGED);
      if (state===-2) return warn(RESTORE_FAILED);
      if (state!==0 && state!==2 && state!==3 && state!==4) return warn(UNCONFIRMED);
      const remaining=end-now();
      if (!Number.isFinite(remaining) || remaining<=0) {
        if (state===3 || state===4) return warn('系统仍保留独立主屏。'+(state===3?LAYOUT_CHANGED:RESTORE_FAILED));
        return warn(state===2?RETIRING:UNCONFIRMED);
      }
      await wait(Math.min(80,remaining));
    }
  }

  // A lease owns only its own native pointer, including when a native call
  // releases the lease re-entrantly before open() has returned the pointer.
  function close(slot) {
    if (!slot) return restoring;
    if (slot===current) current=null;
    slot.cancel?.();
    const pointer=slot.pointer;
    slot.pointer=null;
    if (pointer) {
      // Never retry a potentially freed handle. Verification is read-only
      // and uses a generation token, never a pointer to the released object.
      let token;
      try {token=api.close(pointer);} catch {return Promise.resolve(warn(UNCONFIRMED));}
      if (typeof api.restored==='function') {
        const pending=Promise.resolve().then(()=>observe(token)).catch(()=>warn(UNCONFIRMED))
          .finally(()=>{if (pending===restoring) restoring=null;});
        restoring=pending;
      }
    }
    return restoring;
  }
  function remaining(slot) {
    if (slot!==current) throw new DisplayError(CANCEL);
    if (!slot.alive() || slot!==current) throw new DisplayError(CANCEL);
    const ms=slot.deadline-now();
    if (!Number.isFinite(ms) || ms<=0) throw new DisplayError(TIMEOUT);
    return ms;
  }
  function read(slot) {
    const invalid='虚拟显示器已失效';
    if (!call(invalid,()=>api.valid(slot.pointer))) throw new DisplayError(invalid);
    if (slot!==current) throw new DisplayError(CANCEL);
    const display=call('无法读取主显示器状态',()=>screen.getPrimaryDisplay());
    return slot===current && matches(display,slot) ? display : null;
  }

  // A previous retirement or independent mode probe can outlive the
  // connection. Cancel just this waiter, without interrupting cleanup.
  async function withinDeadline(slot,task) {
    const ms=remaining(slot);
    let timer;
    const interrupted=new Promise((_,reject)=>{
      slot.cancel=()=>reject(new DisplayError(CANCEL));
      timer=setTimeout(()=>reject(new DisplayError(TIMEOUT)),Math.ceil(ms));
    });
    try {
      const probe=Promise.resolve().then(()=>{
        remaining(slot);
        return task();
      });
      return await Promise.race([interrupted,probe]);
    } finally {
      clearTimeout(timer);
      slot.cancel=null;
    }
  }
  async function acquire(settings,alive=()=>true) {
    const {width,height,fps}=settings??{};
    if (!supportedSize(width,height) || ![30,60,120].includes(fps) || typeof alive!=='function')
      throw new DisplayError('虚拟显示器参数无效');
    if (!call(INIT,alive)) throw new DisplayError(CANCEL);
    const slot={width,height,hz:Math.max(fps,60),settings:{width,height,fps},alive,ready:false,
      deadline:call(INIT,now)+timeoutMs};
    const previous=current;
    current=slot;
    close(previous);
    try {
      const previousRelease=restoring;
      if (previousRelease) await withinDeadline(slot,()=>previousRelease);
      remaining(slot);
      const create='无法创建虚拟显示器';
      slot.pointer=call(create,()=>api.open(width,height,slot.hz));
      remaining(slot);
      if (!slot.pointer) {
        if (!call(create,()=>api.waiting?.())) throw new DisplayError(create);
        let modes;
        if (api.reusable) {
          try {modes=await withinDeadline(slot,()=>api.reusable());} catch {}
          remaining(slot);
        }
        const hints=[];
        for (const [w,h] of DISPLAY_SIZES) {
          const found=Array.isArray(modes) && modes.find(m=>m?.width===w && m.height===h && [60,120].includes(m.hz));
          if (found) hints.push(w+' × '+h+'（最高 '+found.hz+' FPS）');
        }
        throw new DisplayError(hints.length?'系统仍保留独立主屏，可尝试 '+hints.join('、')+'。':RETIRING);
      }
      const identity='无法获取虚拟显示器标识';
      slot.id=unsignedId(call(identity,()=>api.id(slot.pointer)));
      remaining(slot);
      if (!slot.id) throw new DisplayError(identity);
      // The host may borrow an existing 120 Hz monitor for a 30/60 FPS
      // stream. Never accept a peer-provided refresh override or downgrade.
      if (api.hz!==undefined) {
        const error='无法确认独立主屏刷新率';
        const selected=call(error,()=>api.hz(slot.pointer));
        remaining(slot);
        if (![60,120].includes(selected) || selected<slot.hz ||
            (selected!==slot.hz && typeof api.verify!=='function')) throw new DisplayError(error);
        slot.hz=selected;
      }
      let promoted=false,lastScale=0;
      while (true) {
        remaining(slot);
        if (!promoted) {
          const reason='无法将虚拟显示器设为主显示器';
          const result=call(reason,()=>api.promote(slot.pointer));
          remaining(slot);
          if (result!==0 && result!==1) throw new DisplayError(reason);
          promoted=result===1;
        }
        if (promoted) {
          let primary=read(slot);
          remaining(slot);
          const scale=primary?.scaleFactor??0;
          if (primary && scale===lastScale) {
            // Verify the pixel and point geometry in a fresh process. The
            // primary can change during that await, even if the ID is reused.
            if (api.verify!==undefined) {
              const result=await withinDeadline(slot,()=>api.verify(slot.id,primary,slot.settings,slot.hz));
              remaining(slot);
              // Older adapters return a boolean after checking the mode.
              // Newer ones also return its measured (possibly fractional) Hz.
              const hz=result===true ? slot.hz : result?.hz;
              primary=Number.isFinite(hz) && Math.abs(hz-slot.hz)<1 ? read(slot) : null;
              remaining(slot);
              if (primary && !primary.displayFrequency) primary={...primary,displayFrequency:hz};
            }
            if (primary?.scaleFactor===scale) {
              slot.scale=scale;
              slot.ready=true;
              return primary;
            }
            lastScale=0;
          } else lastScale=scale;
        }
        await wait(Math.min(50,remaining(slot)));
      }
    } catch (cause) {
      const stale=slot!==current;
      close(slot);
      if (stale) throw new DisplayError(CANCEL);
      if (cause instanceof DisplayError) throw cause;
      throw new DisplayError(INIT,{cause});
    }
  }
  function valid() {
    const slot=current;
    try {return !!slot?.ready && read(slot)?.scaleFactor===slot.scale;}
    catch {return false;}
  }
  return {acquire,headless:()=>!current && !restoring && api.headless?.()===true,release:()=>close(current)??Promise.resolve(true),valid,
    get active(){return !!current?.ready;},get restoring(){return restoring;}};
}

module.exports={createVirtualDisplay};
