'use strict';
const {setTimeout:delay}=require('node:timers/promises');
const {DISPLAY_SIZES,supportedSize,displayFailure}=require('./host-display.cjs');
const {t}=require('../shared/i18n-main.mjs');

const CANCEL=()=>t('main.virtualDisplay.cancelled');
const TIMEOUT=()=>t('main.virtualDisplay.timeout');
const INIT=()=>t('main.virtualDisplay.initFailed');
const UNCONFIRMED=()=>t('main.virtualDisplay.restoreUnconfirmed');
const RETIRING=()=>t('main.virtualDisplay.retiring');
const LAYOUT_CHANGED=()=>t('main.virtualDisplay.layoutChanged');
const RESTORE_FAILED=()=>t('main.virtualDisplay.restoreFailed');
class DisplayError extends Error {
  constructor(message,options) {
    super(message,options);
    if (options?.code) this.code=options.code;
  }
}

// CGDirectDisplayID is unsigned, whereas Chromium can expose a signed int.
function unsignedId(id) {
  if (typeof id==='bigint') id=Number(id);
  return Number.isInteger(id) && id>=-0x80000000 && id<=0xffffffff ? id>>>0 : 0;
}
function matches(display,slot,isWin=false) {
  const {id,scaleFactor:k,bounds,displayFrequency:hz}=display??{};
  const did=unsignedId(id);
  if (!isWin) {
    const expectedScale=slot.width>=2560 ? 2 : 1;
    return did===slot.id && k===expectedScale &&
      Number.isFinite(bounds?.width) && Number.isFinite(bounds.height) &&
      bounds.width*k===slot.width && bounds.height*k===slot.height &&
      (hz==null || hz===0 || (Number.isFinite(hz) && Math.abs(hz-slot.hz)<=1));
  }
  if (id===-1 || !did || did===0xffffffff) return false;
  if (slot.id && did!==slot.id) return false;
  return Number.isFinite(k) && k>0 &&
    Number.isFinite(bounds?.width) && Number.isFinite(bounds.height) &&
    bounds.width>0 && bounds.height>0 &&
    (bounds.x==null || bounds.x===0) && (bounds.y==null || bounds.y===0) &&
    Math.round(bounds.width*k)===slot.width && Math.round(bounds.height*k)===slot.height &&
    (hz==null || hz===0 || (Number.isFinite(hz) && Math.abs(hz-slot.hz)<=1));
}
function validToken(token,isWin) {
  if (typeof token==='bigint') return isWin && token>0n && token<=0xffffffffffffffffn;
  if (!Number.isInteger(token) || token<=0) return false;
  return isWin ? Number.isSafeInteger(token) : token<=0xffffffff;
}
function safePrimaryId(screen) {
  try {
    const d=screen.getPrimaryDisplay();
    if (!d || d.id===-1) return 0;
    const id=unsignedId(d.id);
    return id===0xffffffff ? 0 : id;
  } catch {return 0;}
}
function safeAllDisplays(screen) {
  try {
    const list=screen.getAllDisplays?.();
    return Array.isArray(list) ? list : [];
  } catch {return [];}
}
function call(reason,fn,code) {
  try {return fn();}
  catch (cause) {throw new DisplayError(reason,code ? {cause,code} : {cause});}
}

function createVirtualDisplay({api,screen,now=()=>performance.now(),wait=delay,timeoutMs=6000,
  restoreTimeoutMs=3000,onRestoreError=()=>{}}={}) {
  if (!api || !screen) throw new DisplayError(t('main.virtualDisplay.notReady'));
  if (typeof now!=='function' || typeof wait!=='function' || typeof onRestoreError!=='function' ||
      !Number.isFinite(timeoutMs) || timeoutMs<0 || !Number.isFinite(restoreTimeoutMs) || restoreTimeoutMs<0)
    throw new DisplayError(t('main.virtualDisplay.invalidParams'));
  let current=null,restoring=null,reservation=null;
  const isWin=api.platform==='win32';
  const failure=displayFailure(api.platform);
  const supportsSleepLease=['sleepingPrimary','sleepSnapshot','openChecked','closeSleepSnapshot']
    .every(key=>typeof api[key]==='function');

  // Report only local diagnostics. Cleanup must not throw into the session
  // teardown path, even if the window has already closed.
  function warn(message) {
    try {void Promise.resolve(onRestoreError(message)).catch(()=>{});} catch {}
    return false;
  }
  async function observe(token) {
    if (!validToken(token,isWin)) return warn(UNCONFIRMED());
    const end=now()+restoreTimeoutMs;
    for (;;) {
      const state=api.restored(token);
      if (state===1) return true;
      if (state===-1) return warn(isWin ? RESTORE_FAILED() : LAYOUT_CHANGED());
      if (state===-2) return warn(RESTORE_FAILED());
      if (state!==0 && state!==2 && state!==3 && state!==4) return warn(UNCONFIRMED());
      const remaining=end-now();
      if (!Number.isFinite(remaining) || remaining<=0) {
        if (state===3 || state===4) return warn(t('main.virtualDisplay.stillKeeping',{detail:state===3?LAYOUT_CHANGED():RESTORE_FAILED()}));
        return warn(state===2?RETIRING():UNCONFIRMED());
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
      try {token=api.close(pointer);} catch {return Promise.resolve(warn(UNCONFIRMED()));}
      if (typeof api.restored==='function') {
        const pending=Promise.resolve().then(()=>observe(token)).catch(()=>warn(UNCONFIRMED()))
          .finally(()=>{if (pending===restoring) restoring=null;});
        restoring=pending;
      }
    }
    return restoring;
  }
  function makeTimeoutError(slot) {
    if (slot.timeoutReason) {
      return new DisplayError(slot.timeoutReason,slot.timeoutCode ? {code:slot.timeoutCode} : undefined);
    }
    return new DisplayError(TIMEOUT(),{code:'VDD_TIMEOUT'});
  }
  function remaining(slot) {
    if (slot!==current) throw new DisplayError(CANCEL());
    if (!slot.alive() || slot!==current) throw new DisplayError(CANCEL());
    const ms=slot.deadline-now();
    if (!Number.isFinite(ms) || ms<=0) throw makeTimeoutError(slot);
    return ms;
  }
  function extensionMain() {
    return api.extensionMain ? unsignedId(api.extensionMain()) : safePrimaryId(screen);
  }
  function extensionDisplay(slot) {
    if (extensionMain()!==slot.main) return null;
    const all=safeAllDisplays(screen);
    const found=all.filter(d=>unsignedId(d?.id)===slot.id);
    // A sleeping main can be absent from Chromium's active list. The
    // native inventory must still confirm its identity and original bounds.
    if (found.length!==1 || (!api.extensionMain && all.filter(d=>unsignedId(d?.id)===slot.main).length!==1)) return null;
    const d=found[0];
    const {x,y}=d.bounds??{};
    if (!Number.isInteger(x) || !Number.isInteger(y) || !matches(d,slot) ||
        (slot.origin && (slot.origin.x!==x || slot.origin.y!==y || slot.scale!==d.scaleFactor))) return null;
    return slot===current ? {...d,bounds:{...d.bounds}} : null;
  }
  // Resolve by the locally owned display on every input turn. An expired
  // extension never falls back to the host's physical primary.
  function currentExtension() {
    const slot=current;
    try {
      if (!slot?.ready || !slot.extension || api.extensionBound(slot.pointer)!==true || slot!==current) return null;
      return extensionDisplay(slot);
    } catch {return null;}
  }
  function read(slot) {
    const invalid=t('main.virtualDisplay.expired');
    if (!call(invalid,()=>api.valid(slot.pointer))) throw new DisplayError(invalid);
    if (slot!==current) throw new DisplayError(CANCEL());
    if (slot.extension) return extensionDisplay(slot);
    const display=call(t('main.virtualDisplay.readPrimaryFailed'),()=>screen.getPrimaryDisplay());
    return slot===current && matches(display,slot,isWin) ? display : null;
  }

  // A previous retirement or independent mode probe can outlive the
  // connection. Cancel just this waiter, without interrupting cleanup.
  async function withinDeadline(slot,task) {
    const ms=remaining(slot);
    let timer;
    const interrupted=new Promise((_,reject)=>{
      slot.cancel=()=>reject(new DisplayError(CANCEL()));
      timer=setTimeout(()=>reject(makeTimeoutError(slot)),Math.ceil(ms));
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
  function sleepingPrimary(id) {
    const expected=unsignedId(id);
    return !!expected && expected!==0xffffffff && !current && !restoring && !reservation &&
      typeof api.openSleeping==='function' &&
      call(INIT(),()=>api.sleepingPrimary?.(expected))===true && !current && !restoring && !reservation;
  }

  function ownsSleepLease(lease,id) {
    const r=reservation;
    return !!r && !!lease && r.lease===lease && !r.released && !r.used &&
      !current && !restoring && r.expected===unsignedId(id) && now()<r.deadline;
  }
  // A single-use capability for one checked transition from a sleeping TV.
  // Only closures see the native snapshot. The new display has its own
  // lifetime and outlives release of the snapshot once acquisition succeeds.
  function sleepLease(id) {
    const expected=unsignedId(id);
    if (!supportsSleepLease || !expected || expected===0xffffffff ||
        current || restoring || reservation) return null;
    const r=reservation={expected,used:false,released:false,busy:true};
    const dispose=api.closeSleepSnapshot;
    function release() {
      if (reservation!==r) return;
      r.released=true;
      if (r.busy) return;
      r.busy=true;
      try {
        if (current?.reservation===r && !current.ready) close(current);
        if (r.handle) dispose.call(api,r.handle);
      } catch {warn(UNCONFIRMED());}
      finally {
        r.handle=null;
        reservation=null;
      }
    }
    try {
      r.deadline=now()+timeoutMs;
      if (api.sleepingPrimary(expected)!==true || r.released) return null;
      r.handle=api.sleepSnapshot(expected);
      if (!r.handle || r.released || current || restoring) return null;
      r.lease=Object.freeze({id,release,async acquire(settings,alive) {
        if (!ownsSleepLease(r.lease,id)) throw new DisplayError(CANCEL());
        r.used=true;
        return acquireSlot(settings,alive,expected,r);
      }});
      return r.lease;
    } catch {return null;}
    finally {
      r.busy=false;
      if (r.released || !r.lease) release();
    }
  }

  async function acquireSleeping(id,settings,alive) {
    if (typeof alive!=='function' || !call(INIT(),alive)) throw new DisplayError(CANCEL());
    if (!sleepingPrimary(id)) throw new DisplayError(t('main.virtualDisplay.sleepingChanged'));
    return acquireSlot(settings,alive,unsignedId(id));
  }

  async function acquireSlot(settings,alive,expected,grant=null,options=null) {
    const {width,height,fps}=settings??{};
    if (!supportedSize(width,height) || ![30,60,120].includes(fps) || typeof alive!=='function')
      throw new DisplayError(t('main.virtualDisplay.invalidParams'));
    if (!call(INIT(),alive)) throw new DisplayError(CANCEL());
    const wantExclusive=options?.exclusive!==undefined
      ? options.exclusive===true
      : settings?.virtualExclusive===true;
    const exclusive=isWin && wantExclusive;
    const extension=options?.extension===true;
    if (extension && (isWin || expected || grant ||
        !['openExtension','extensionState','extensionBound','verify'].every(key=>typeof api[key]==='function')))
      throw new DisplayError(t('main.virtualDisplay.extensionFailed'));
    const slot={extension,width,height,hz:Math.max(fps,60),settings:{width,height,fps},alive,ready:false,reservation:grant,
      deadline:call(INIT(),now)+timeoutMs};
    // Only a regular desktop request may retire a previous lease. An
    // independent login must leave new or still-retiring owners untouched.
    if (grant!==reservation || (expected && (current || restoring))) throw new DisplayError(CANCEL());
    const previous=current;
    current=slot;
    close(previous);
    try {
      const previousRelease=restoring;
      if (previousRelease) {
        slot.timeoutReason=failure.restore;
        slot.timeoutCode='DISPLAY_FAILURE_restore';
        await withinDeadline(slot,()=>previousRelease);
        slot.timeoutReason=undefined;
        slot.timeoutCode=undefined;
      }
      remaining(slot);
      const beforeId=isWin ? safePrimaryId(screen) : 0;
      const create=t(extension?'main.virtualDisplay.extensionFailed':'main.virtualDisplay.createFailed');
      if (extension) {
        slot.main=extensionMain();
        if (!slot.main) throw new DisplayError(create);
        remaining(slot);
        slot.pointer=call(create,()=>api.openExtension(slot.main,width,height,slot.hz),'VDD_CREATE_FAILED');
      } else if (grant) {
        if (now()>=grant.deadline || grant.released || grant!==reservation) throw new DisplayError(CANCEL());
        // A re-entrant cancellation must not free an in-use snapshot.
        grant.busy=true;
        try {slot.pointer=call(create,()=>api.openChecked(grant.handle,width,height,slot.hz),'VDD_CREATE_FAILED');}
        finally {
          grant.busy=false;
          if (grant.released) grant.lease.release();
        }
      } else {
        slot.pointer=call(create,()=>expected
          ? api.openSleeping(expected,width,height,slot.hz)
          : (exclusive
            ? api.open(width,height,slot.hz,true)
            : api.open(width,height,slot.hz)),'VDD_CREATE_FAILED');
      }
      remaining(slot);
      if (!slot.pointer) {
        if (expected || !call(create,()=>api.waiting?.(),'VDD_CREATE_FAILED'))
          throw new DisplayError(create,{code:'VDD_CREATE_FAILED'});
        let modes;
        if (api.reusable) {
          try {modes=await withinDeadline(slot,()=>api.reusable());} catch {}
          remaining(slot);
        }
        const hints=[];
        for (const [w,h] of DISPLAY_SIZES) {
          const found=Array.isArray(modes) && modes.find(m=>m?.width===w && m.height===h && [60,120].includes(m.hz));
          if (found) hints.push(t('main.virtualDisplay.modeHintItem',{width:w,height:h,hz:found.hz}));
        }
        throw new DisplayError(hints.length
          ? t('main.virtualDisplay.retiringHints',{hints:hints.join(t('main.virtualDisplay.hintSep'))})
          : RETIRING());
      }
      const identity=t('main.virtualDisplay.identityFailed');
      const rawId=unsignedId(call(identity,()=>api.id(slot.pointer)));
      remaining(slot);
      if (isWin) {
        // Windows CCD IDs and Chromium PersistentHash display.id live in
        // separate namespaces; bind slot.id from Electron after promotion.
        slot.nativeId=rawId;
        slot.id=0;
      } else {
        slot.id=rawId;
        if (!slot.id || slot.id===0xffffffff || slot.id===expected || slot.id===slot.main) throw new DisplayError(identity);
      }
      // The host may borrow an existing 120 Hz monitor for a 30/60 FPS
      // stream. Never accept a peer-provided refresh override or downgrade.
      if (api.hz!==undefined) {
        const error=t('main.virtualDisplay.hzFailed');
        const selected=call(error,()=>api.hz(slot.pointer));
        remaining(slot);
        if (![60,120].includes(selected) || selected<slot.hz ||
            (selected!==slot.hz && typeof api.verify!=='function')) throw new DisplayError(error);
        slot.hz=selected;
      }
      let promoted=false,lastScale=0,lastId=0,promotedAt=0,lastOrigin=null;
      slot.timeoutReason=extension ? create : failure.promote;
      slot.timeoutCode='DISPLAY_FAILURE_promote';
      while (true) {
        remaining(slot);
        if (!promoted) {
          const reason=extension ? create : t('main.virtualDisplay.promoteFailed');
          const result=call(reason,()=>extension ? api.extensionState(slot.pointer) : api.promote(slot.pointer),'VDD_PRIMARY_FAILED');
          remaining(slot);
          if (result===-2) throw new DisplayError(failure.unchanged,{code:'DISPLAY_FAILURE_unchanged'});
          if (result!==0 && result!==1) throw new DisplayError(reason,{code:'VDD_PRIMARY_FAILED'});
          const wasPromoted=promoted;
          promoted=result===1;
          if (promoted) {
            promotedAt=now();
            slot.timeoutReason=failure.readback;
            slot.timeoutCode='DISPLAY_FAILURE_readback';
            if (isWin && !wasPromoted) {
              await wait(Math.min(50,remaining(slot)));
              continue;
            }
          }
        }
        if (promoted) {
          let primary=read(slot);
          if (isWin && primary && !slot.id && beforeId && unsignedId(primary.id)===beforeId &&
              typeof screen.getAllDisplays==='function') {
            const displays=safeAllDisplays(screen);
            const settleMs=Math.min(2500,Math.floor(timeoutMs/2));
            const anotherExists=displays.some(d=>unsignedId(d?.id) && unsignedId(d.id)!==beforeId);
            if (anotherExists || now()-promotedAt<settleMs) primary=null;
          }
          if (!primary) {
            slot.timeoutReason=failure.readback;
            slot.timeoutCode='DISPLAY_FAILURE_readback';
          }
          remaining(slot);
          const scale=primary?.scaleFactor??0;
          const readId=primary ? unsignedId(primary.id) : 0;
          const stableOrigin=!extension || (primary && lastOrigin &&
            primary.bounds.x===lastOrigin.x && primary.bounds.y===lastOrigin.y);
          lastOrigin=primary?.bounds;
          if (primary && stableOrigin && scale===lastScale && (!isWin || readId===lastId)) {
            // Verify the pixel and point geometry in a fresh process. The
            // primary can change during that await, even if the ID is reused.
            if (api.verify!==undefined) {
              slot.timeoutReason=failure.verify;
              slot.timeoutCode='DISPLAY_FAILURE_verify';
              const verifyId=slot.id || readId;
              const result=await withinDeadline(slot,()=>api.verify(verifyId,primary,slot.settings,slot.hz,slot.pointer,slot.main));
              remaining(slot);
              // Older adapters return a boolean after checking the mode.
              // Newer ones also return its measured (possibly fractional) Hz.
              const hz=result===true ? slot.hz : result?.hz;
              if (Number.isFinite(hz) && Math.abs(hz-slot.hz)<1) {
                slot.timeoutReason=failure.readback;
                slot.timeoutCode='DISPLAY_FAILURE_readback';
                primary=read(slot);
                if (isWin && primary && unsignedId(primary.id)!==readId) primary=null;
                if (extension && primary && (primary.bounds.x!==lastOrigin.x || primary.bounds.y!==lastOrigin.y)) primary=null;
              } else primary=null;
              remaining(slot);
              if (primary) {
                slot.verifiedHz=hz;
                if (!primary.displayFrequency) primary={...primary,displayFrequency:hz};
              }
            }
            if (primary?.scaleFactor===scale && (!isWin || unsignedId(primary.id)===readId)) {
              if (isWin && !slot.id) slot.id=readId;
              if (extension) slot.origin={x:primary.bounds.x,y:primary.bounds.y};
              slot.scale=scale;
              slot.ready=true;
              return primary;
            }
            lastScale=0;
            lastId=0;
          } else {
            lastScale=scale;
            lastId=readId;
          }
        }
        await wait(Math.min(50,remaining(slot)));
      }
    } catch (cause) {
      const stale=slot!==current;
      close(slot);
      if (stale) throw new DisplayError(CANCEL());
      if (cause instanceof DisplayError) throw cause;
      throw new DisplayError(INIT(),{cause});
    }
  }
  function valid() {
    const slot=current;
    try {return !!slot?.ready && read(slot)?.scaleFactor===slot.scale;}
    catch {return false;}
  }
  return {acquire:(settings,alive=()=>true,options)=>acquireSlot(settings,alive,undefined,null,options),sleepingPrimary,acquireSleeping,
    sleepLease,supportsSleepLease,ownsSleepLease,
    headless:()=>!current && !restoring && !reservation && api.headless?.()===true,
    release(){
      if (reservation) {
        if (reservation.lease) reservation.lease.release();
        else reservation.released=true;
      }
      return close(current)??Promise.resolve(true);
    },valid,currentExtension,
    get extended(){return !!current?.ready && current.extension;},
    get verifiedHz(){return current?.ready ? current.verifiedHz : undefined;},
    get active(){return !!current?.ready;},get restoring(){return restoring;}};
}

module.exports={createVirtualDisplay};
