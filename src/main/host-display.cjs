'use strict';
// Display selection never grants input, capture or device trust. The host
// repeats its session and permission checks once the chosen mode settles.
// Append only. Each size owns a 60/120 Hz pair of bits in UniDisplayMode
// and a corresponding pair of one-based login display mode numbers.
const DISPLAY_SIZES=Object.freeze([
  [1920,1080],[2560,1600],[3024,1964],[3840,2160],[3520,1980]
].map(Object.freeze));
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

async function selectHostDisplay({screen,primary,settings,alive,authentication=false,mayCreateLoginDisplay=false,loginMode}) {
  const check=()=>{if (!alive()) throw Error('会话已结束');};
  check();
  if (settings.virtual) {
    if (authentication || !primary) throw Error('当前系统不能创建独立主屏。');
    return primary.acquire(settings,alive);
  }
  if (primary?.restoring) {
    await primary.restoring;
    check();
  }
  const display=currentPrimary(screen);
  if (display && (!authentication || display.id!==0)) return display;
  if (!authentication) throw Error('没有可用的主显示器，请尝试独立主屏。');
  if (!mayCreateLoginDisplay) throw Error('锁屏后没有可用显示器，请选择「独立主屏」重新连接。');
  // Do not alter an existing primary just because Electron has a stale
  // snapshot. Zero must come from a successful CoreGraphics enumeration.
  if (mayCreateLoginDisplay!==true || primary?.active || primary?.headless?.()!==true)
    throw Error('无法确认系统登录窗口的显示器状态，已停止连接。');
  check();
  const mode=loginMode===undefined ? {width:1920,height:1080,fps:60} : loginMode;
  if (!mode || ![60,120].includes(mode.fps) ||
      !supportedSize(mode.width,mode.height))
    throw Error('独立屏幕模式无效。');
  try {
    return await primary.acquire({width:mode.width,height:mode.height,fps:mode.fps},alive);
  } catch {
    throw Error('锁屏后无法准备系统登录窗口所需的临时显示器。');
  }
}
module.exports={selectHostDisplay,currentPrimary,DISPLAY_SIZES,supportedSize};
