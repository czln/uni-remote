'use strict';
const {t}=require('../shared/i18n-main.mjs');
const {setTimeout:delay}=require('node:timers/promises');
// Display selection never grants input, capture or device trust. The host
// repeats its session and permission checks once the chosen mode settles.
// Append only. Each size owns a 60/120 Hz pair of bits in UniDisplayMode
// and a corresponding pair of one-based login display mode numbers.
const DISPLAY_SIZES=Object.freeze([
  [1920,1080],[2560,1600],[3024,1964],[3840,2160],[3520,1980]
].map(Object.freeze));
// Share only fixed feedback with the trusted peer. Never include display
// identifiers, raw native errors, application state or any login contents.
const DISPLAY_FAILURE=Object.freeze({
  get restore(){return t('main.hostDisplay.failure.restore');},
  get promote(){return t('main.hostDisplay.failure.promoteMac');},
  get unchanged(){return t('main.hostDisplay.failure.unchangedMac');},
  get readback(){return t('main.hostDisplay.failure.readback');},
  get verify(){return t('main.hostDisplay.failure.verify');}
});
const WIN_DISPLAY_FAILURE=Object.freeze({
  get restore(){return t('main.hostDisplay.failure.restore');},
  get promote(){return t('main.hostDisplay.failure.promoteWin');},
  get unchanged(){return t('main.hostDisplay.failure.unchangedWin');},
  get readback(){return t('main.hostDisplay.failure.readback');},
  get verify(){return t('main.hostDisplay.failure.verify');}
});
const KNOWN_FAILURE_KEYS=['restore','promoteMac','unchangedMac','promoteWin','unchangedWin','readback','verify'];
function displayFailure(platform) {
  return platform==='win32' ? WIN_DISPLAY_FAILURE : DISPLAY_FAILURE;
}
const MIN_DISPLAY_WIDTH=640, MAX_DISPLAY_WIDTH=3840, MIN_DISPLAY_HEIGHT=480, MAX_DISPLAY_HEIGHT=2160;
function supportedSize(width,height) {
  return Number.isInteger(width) && width>=MIN_DISPLAY_WIDTH && width<=MAX_DISPLAY_WIDTH && width%2===0 &&
    Number.isInteger(height) && height>=MIN_DISPLAY_HEIGHT && height<=MAX_DISPLAY_HEIGHT && height%2===0;
}

function currentPrimary(screen) {
  try {
    const d=screen.getPrimaryDisplay();
    if (!d || !Number.isInteger(d.id) || d.id===-1 ||
        !Number.isFinite(d.scaleFactor) || d.scaleFactor<=0 ||
        ![d.bounds?.width,d.bounds?.height].every(n=>Number.isInteger(n) && n>0)) return null;
    return d;
  } catch {return null;}
}

// Display removal, primary changes and scale notifications arrive separately.
// Let the OS settle before making a fresh selection. The session owns
// cancellation and the normal media-setup watchdog. Never reuse the sample.
async function settleHostDisplays({screen,primary,machine,alive,wait=delay}) {
  if (primary?.restoring) await primary.restoring;
  let previous,unchanged=0;
  while (alive()) {
    let sample;
    try {
      const physical=machine?.physicalState?.();
      const main=currentPrimary(screen);
      const all=screen.getAllDisplays?.()??(main?[main]:[]);
      if (Array.isArray(all) && (main || !machine || physical===1 || physical===3))
        sample=JSON.stringify([physical,main?.id,machine?.display?.extensionMain?.(),
          all.map(d=>[d.id,d.scaleFactor,d.displayFrequency,d.rotation,d.bounds.x,d.bounds.y,d.bounds.width,d.bounds.height])
             .sort((a,b)=>a[0]-b[0])]);
    } catch {} // The next sample will make a new inventory.
    if (sample!==undefined && sample===previous) {
      if (++unchanged>=2) return;
    } else {previous=sample;unchanged=0;}
    await wait(120);
  }
  throw Error(t('main.hostDisplay.sessionEnded'));
}

async function selectHostDisplay({screen,primary,settings,alive,authentication=false,mayCreateLoginDisplay=false,loginMode,sleepLease,macRoute}) {
  const check=()=>{if (!alive()) throw Error(t('main.hostDisplay.sessionEnded'));};
  check();
  if (settings.virtual && (authentication || !primary)) throw Error(t('main.hostDisplay.cannotCreateVirtual'));
  if (primary?.restoring) {
    await primary.restoring;
    check();
  }
  // A Mac desktop request already classified by the native hardware
  // probe cannot enter the legacy sleeping-primary promotion path.
  if (macRoute && settings.virtual) {
    if (!['extension','headless'].includes(macRoute)) throw Error(t('main.hostDisplay.cannotCreateVirtual'));
    return primary.acquire(settings,alive,{extension:macRoute==='extension'});
  }
  const display=currentPrimary(screen);
  // Electron can retain a sleeping TV as primary even when there are no
  // active displays. Only a trusted opt-in and a positive native check may
  // replace that display. Keep its ID local across the checked acquisition.
  const expected=display?.id;
  const reserved=sleepLease!=null;
  if (reserved && (authentication!==true || mayCreateLoginDisplay!==true || !expected ||
      primary?.active || primary?.restoring || primary?.ownsSleepLease?.(sleepLease,expected)!==true))
    throw Error(t('main.hostDisplay.sleepingUnverified'));
  const sleeping=reserved || !macRoute && !!expected && (authentication===true || settings.virtual===true) &&
    !primary?.active && !primary?.restoring && primary?.sleepingPrimary?.(expected)===true;
  if (settings.virtual) {
    // A post-login desktop is a new lease. Never reuse the login ID or
    // retry the generic constructor if the checked screen wakes or changes.
    check();
    if (sleeping) return primary.acquireSleeping(expected,settings,alive);
    return primary.acquire(settings,alive,{exclusive:settings.virtualExclusive===true});
  }
  if (sleeping && mayCreateLoginDisplay!==true)
    throw Error(t('main.hostDisplay.macPrimarySleeping'));
  if (display && !sleeping && (!authentication || display.id!==0)) return display;
  if (!authentication) throw Error(t('main.hostDisplay.noPrimaryTryVirtual'));
  if (!mayCreateLoginDisplay) throw Error(t('main.hostDisplay.lockedNoDisplay'));
  // Do not alter an existing primary just because Electron has a stale
  // snapshot. Zero must come from a successful CoreGraphics enumeration.
  if (mayCreateLoginDisplay!==true || primary?.active || (!sleeping && primary?.headless?.()!==true))
    throw Error(t('main.hostDisplay.loginDisplayUnverified'));
  check();
  const mode=loginMode===undefined ? {width:1920,height:1080,fps:60} : loginMode;
  if (!mode || ![60,120].includes(mode.fps) ||
      !supportedSize(mode.width,mode.height))
    throw Error(t('main.hostDisplay.invalidVirtualMode'));
  try {
    const request={width:mode.width,height:mode.height,fps:mode.fps};
    if (reserved) return await sleepLease.acquire(request,alive);
    if (sleeping) return await primary.acquireSleeping(expected,request,alive);
    return await primary.acquire(request,alive);
  } catch (error) {
    // Only translate known display errors. Never send a system exception
    // or the native display identifiers over an authentication connection.
    const isKnownFailure=(typeof error?.code==='string' && error.code.startsWith('DISPLAY_FAILURE_')) ||
      Object.values(DISPLAY_FAILURE).includes(error?.message) ||
      Object.values(WIN_DISPLAY_FAILURE).includes(error?.message) ||
      KNOWN_FAILURE_KEYS.some(k=>error?.message===t('main.hostDisplay.failure.'+k,null,'zh-CN') ||
        error?.message===t('main.hostDisplay.failure.'+k,null,'en'));
    if (isKnownFailure) throw Error(error.message);
    if (error?.code==='VDD_TIMEOUT' ||
        error?.message===t('main.virtualDisplay.timeout',null,'zh-CN') ||
        error?.message===t('main.virtualDisplay.timeout',null,'en'))
      throw Error(t('main.hostDisplay.loginTimeout'));
    if (error?.code==='VDD_PRIMARY_FAILED' ||
        error?.message===t('main.virtualDisplay.promoteFailed',null,'zh-CN') ||
        error?.message===t('main.virtualDisplay.promoteFailed',null,'en'))
      throw Error(t('main.hostDisplay.loginPromoteFailed'));
    if (sleeping && (error?.code==='VDD_CREATE_FAILED' ||
        error?.message===t('main.virtualDisplay.createFailed',null,'zh-CN') ||
        error?.message===t('main.virtualDisplay.createFailed',null,'en')))
      throw Error(t('main.hostDisplay.sleepingCreateFailed'));
    throw Error(t('main.hostDisplay.loginPrepareFailed'));
  }
}
module.exports={selectHostDisplay,settleHostDisplays,currentPrimary,DISPLAY_SIZES,supportedSize,
  MIN_DISPLAY_WIDTH,MAX_DISPLAY_WIDTH,MIN_DISPLAY_HEIGHT,MAX_DISPLAY_HEIGHT,DISPLAY_FAILURE,WIN_DISPLAY_FAILURE,displayFailure};
