'use strict';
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
  restore:'等待上次主屏布局恢复超时。请稍后再连接。',
  promote:'等待 macOS 把独立屏设为主屏超时。请稍后以相同的分辨率和帧率重试。',
  unchanged:'macOS 已接受主屏切换请求，但原布局没有变化。已停止切换。',
  readback:'应用读取新主屏超时。系统与应用报告的主屏或尺寸不一致，已停止连接。',
  verify:'核对独立主屏的实际分辨率和刷新率超时。请检查所选档位。'
});
const WIN_DISPLAY_FAILURE=Object.freeze({
  ...DISPLAY_FAILURE,
  promote:'等待 Windows 把独立屏设为主屏超时。请稍后以相同的分辨率和帧率重试。',
  unchanged:'Windows 已接受主屏切换请求，但原布局没有变化。已停止切换。'
});
function displayFailure(platform) {
  return platform==='win32' ? WIN_DISPLAY_FAILURE : DISPLAY_FAILURE;
}
function supportedSize(width,height) {
  return DISPLAY_SIZES.some(([w,h])=>w===width && h===height);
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

async function selectHostDisplay({screen,primary,settings,alive,authentication=false,mayCreateLoginDisplay=false,loginMode,sleepLease}) {
  const check=()=>{if (!alive()) throw Error('会话已结束');};
  check();
  if (settings.virtual && (authentication || !primary)) throw Error('当前系统不能创建独立主屏。');
  if (primary?.restoring) {
    await primary.restoring;
    check();
  }
  const display=currentPrimary(screen);
  // Electron can retain a sleeping TV as primary even when there are no
  // active displays. Only a trusted opt-in and a positive native check may
  // replace that display. Keep its ID local across the checked acquisition.
  const expected=display?.id;
  const reserved=sleepLease!=null;
  if (reserved && (authentication!==true || mayCreateLoginDisplay!==true || !expected ||
      primary?.active || primary?.restoring || primary?.ownsSleepLease?.(sleepLease,expected)!==true))
    throw Error('无法确认原休眠主屏，已停止连接。');
  const sleeping=reserved || !!expected && (authentication===true || settings.virtual===true) &&
    !primary?.active && !primary?.restoring && primary?.sleepingPrimary?.(expected)===true;
  if (settings.virtual) {
    // A post-login desktop is a new lease. Never reuse the login ID or
    // retry the generic constructor if the checked screen wakes or changes.
    check();
    if (sleeping) return primary.acquireSleeping(expected,settings,alive);
    return primary.acquire(settings,alive,{exclusive:settings.virtualExclusive===true});
  }
  if (sleeping && mayCreateLoginDisplay!==true)
    throw Error('被控 Mac 的主屏正在休眠。请在连接偏好选择「独立主屏」后重连。');
  if (display && !sleeping && (!authentication || display.id!==0)) return display;
  if (!authentication) throw Error('没有可用的主显示器，请尝试独立主屏。');
  if (!mayCreateLoginDisplay) throw Error('锁屏后没有可用显示器，请选择「独立主屏」重新连接。');
  // Do not alter an existing primary just because Electron has a stale
  // snapshot. Zero must come from a successful CoreGraphics enumeration.
  if (mayCreateLoginDisplay!==true || primary?.active || (!sleeping && primary?.headless?.()!==true))
    throw Error('无法确认系统登录窗口的显示器状态，已停止连接。');
  check();
  const mode=loginMode===undefined ? {width:1920,height:1080,fps:60} : loginMode;
  if (!mode || ![60,120].includes(mode.fps) ||
      !supportedSize(mode.width,mode.height))
    throw Error('独立屏幕模式无效。');
  try {
    const request={width:mode.width,height:mode.height,fps:mode.fps};
    if (reserved) return await sleepLease.acquire(request,alive);
    if (sleeping) return await primary.acquireSleeping(expected,request,alive);
    return await primary.acquire(request,alive);
  } catch (error) {
    // Only translate known display errors. Never send a system exception
    // or the native display identifiers over an authentication connection.
    if (Object.values(DISPLAY_FAILURE).includes(error?.message) ||
        Object.values(WIN_DISPLAY_FAILURE).includes(error?.message)) throw Error(error.message);
    if (error?.message==='等待虚拟显示器生效超时')
      throw Error('临时显示器未能及时成为可用主屏。请稍后以相同的分辨率和帧率重试。');
    if (error?.message==='无法将虚拟显示器设为主显示器')
      throw Error('macOS 未能切换临时主屏。请确认显示器布局稳定后重连。');
    if (sleeping && error?.message==='无法创建虚拟显示器')
      throw Error('无法为休眠的主屏创建或复用独立屏。请沿用上次的分辨率和帧率重试。');
    throw Error('锁屏后无法准备系统登录窗口所需的临时显示器。');
  }
}
module.exports={selectHostDisplay,currentPrimary,DISPLAY_SIZES,supportedSize,DISPLAY_FAILURE,WIN_DISPLAY_FAILURE,displayFailure};
