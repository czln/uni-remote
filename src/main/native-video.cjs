'use strict';
const net=require('node:net');
const os=require('node:os');
const path=require('node:path');
let translate;
try { ({t:translate}=require('../shared/i18n-main.mjs')); } catch {}
const FALLBACK_ZH={
  'main.nativeVideo.loginFrameUnavailable':'未收到清晰的系统登录画面，已停止输入。请勿盲输密码。',
  'main.nativeVideo.err.connectionLost':'视频连接中断，请检查网络后重新连接。',
  'main.nativeVideo.err.captureFailed':'无法持续采集主屏，请检查录屏权限和当前显示器。',
  'main.nativeVideo.err.encodeFailed':'硬件编码失败，请降低分辨率或帧率。',
  'main.nativeVideo.err.decodeFailed':'无法用硬件解码当前视频。',
  'main.nativeVideo.err.decodeFailedWin':'Windows 无法解码当前 HEVC 视频，请检查显卡驱动和 HEVC 视频扩展。',
  'main.nativeVideo.err.d3d11Failed':'D3D11 显示失败，请检查显示器后重新连接。',
  'main.nativeVideo.err.metalFailed':'Metal 显示失败，请检查显示器后重新连接。',
  'main.nativeVideo.err.protocolError':'收到不符合约定的视频数据，已停止会话。',
  'main.nativeVideo.err.timeout':'视频传输超时，已停止会话。',
  'main.nativeVideo.invalidFormat':'对方的视频参数无效，请检查显示器和画质设置。',
  'main.nativeVideo.versionMismatch':'原生视频组件版本不匹配。',
  'main.nativeVideo.missingEntry':'原生视频组件缺少入口函数。',
  'main.nativeVideo.noDirectTls':'当前视频会话不支持进程内原生直连传输。',
  'main.nativeVideo.winDirectTlsOnly':'Windows 原生视频仅支持进程内直连传输（directTls）。',
  'main.nativeVideo.directTlsOnly':'当前原生视频组件仅支持进程内直连传输（directTls）。',
  'main.nativeVideo.noLatestFrame':'当前视频会话不支持最新帧策略。',
  'main.nativeVideo.unsupportedEncoderSlots':'当前视频会话不支持此编码流水模式。',
  'main.nativeVideo.noSingleSlotEncoder':'当前视频会话不支持单帧零排队编码。',
  'main.nativeVideo.noTrial':'当前端点不能参与桌面对照。',
  'main.nativeVideo.noLocalCursor':'此原生组件不支持本机指针。',
  'main.nativeVideo.noIsolatedLogin':'原生组件不支持隔离的登录视频，请更新 Uni Remote。',
  'main.nativeVideo.cannotVerifyLogin':'原生组件不能验证登录画面，请更新 Uni Remote。请勿盲输密码。',
  'main.nativeVideo.invalidLoginParams':'系统登录视频参数无效。',
  'main.nativeVideo.startFailed':'原生视频组件无法启动，请检查显示器。',
  'main.nativeVideo.enableTrialFailed':'当前端点未能启用对照。',
  'main.nativeVideo.enableLatestFrameFailed':'无法启用最新帧策略，请关闭该选项后重新连接。',
  'main.nativeVideo.enableSingleSlotFailed':'无法启用 1 帧零排队编码，请切换回 2 帧流水后重新连接。',
  'main.nativeVideo.enableLocalCursorFailed':'无法启用本机指针，请重新连接。',
  'main.nativeVideo.enableHdrFailed':'无法启用 HDR10 视频模式，请关闭 HDR 后重新连接。',
  'main.nativeVideo.trialReportUnavailable':'对照采样不可用。'
};
const t=(key,vars,loc)=>translate ? translate(key,vars,loc) : (FALLBACK_ZH[key] || key);

const LOGIN_FRAME_UNAVAILABLE=t('main.nativeVideo.loginFrameUnavailable',null,'zh-CN');
const loginFrameUnavailableMessage=()=>t('main.nativeVideo.loginFrameUnavailable');
const isLoginFrameUnavailable=error=>
  error?.code==='LOGIN_FRAME_UNAVAILABLE' ||
  error?.message===LOGIN_FRAME_UNAVAILABLE ||
  error?.message===loginFrameUnavailableMessage();
const MEDIA_HIGH_WATER_MARK=262144;
const hostPlatform=()=>typeof process==='object' && process?.platform ? process.platform
  : typeof os?.platform==='function' ? os.platform() : 'darwin';
const hostArch=()=>typeof process==='object' && process?.arch ? process.arch
  : typeof os?.arch==='function' ? os.arch() : '';
const NATIVE_STATUS_CODES=new Set([-1,-2,-3,-4,-5,-6,-7,-9]);
function nativeError(code,platform=hostPlatform()) {
  switch (code) {
    case -2: return t('main.nativeVideo.err.captureFailed');
    case -3: return t('main.nativeVideo.err.encodeFailed');
    case -4: return t(platform==='win32' ? 'main.nativeVideo.err.decodeFailedWin' : 'main.nativeVideo.err.decodeFailed');
    case -5: return platform==='win32'
      ? t('main.nativeVideo.err.d3d11Failed')
      : t('main.nativeVideo.err.metalFailed');
    case -6: return t('main.nativeVideo.err.protocolError');
    case -7: return t('main.nativeVideo.err.timeout');
    case -9: return t('main.nativeVideo.loginFrameUnavailable');
    default: return t('main.nativeVideo.err.connectionLost');
  }
}
function resolveFormat(settings,display) {
  const scale=display?.scaleFactor ?? 1;
  const w=Math.round(display.bounds.width*scale);
  const h=Math.round(display.bounds.height*scale);
  const fit=Math.min(1,settings.width/w,settings.height/h);
  const width=Math.floor(w*fit/2+1e-6)*2;
  const height=Math.floor(h*fit/2+1e-6)*2;
  const fps=display.displayFrequency>0 && display.displayFrequency<=61 ? Math.min(settings.fps,60) : settings.fps;
  const kbps=(width*height>4400000 ? (fps>60?100:60) : (fps>60?60:40))*1000;
  return validateFormat(settings,{width,height,kbps,fps,codec:'H265'});
}
function validateFormat(settings,f) {
  if (!f || !Number.isInteger(f.width) || !Number.isInteger(f.height) ||
      f.width%2 || f.height%2 || f.width<16 || f.height<16 ||
      f.width>settings.width || f.height>settings.height ||
      ![30,60,120].includes(f.fps) || f.fps>settings.fps ||
      ![40000,60000,100000].includes(f.kbps) || f.codec!=='H265') {
    throw Error(t('main.nativeVideo.invalidFormat'));
  }
  const {width,height,kbps,fps,codec}=f;
  return {width,height,kbps,fps,codec};
}
function validLayout(values,allowFullscreen=false) {
  return Array.isArray(values) &&
    (values.length===8 || (allowFullscreen===true && values.length===12)) &&
    values.every(n=>Number.isFinite(n) && n>=0 && n<=32768) &&
    values[1]>=(allowFullscreen===true ? 0 : 40) && values[2]>=1 && values[3]>=1;
}
function toU32(value) {
  if (typeof value==='bigint') return Number(value & 0xffffffffn)>>>0;
  if (Number.isInteger(value) && value>=-0x80000000 && value<=0xffffffff) return value>>>0;
  return null;
}
function toI32(value) {
  if (Number.isInteger(value) && value>=-0x80000000 && value<=0xffffffff) return value|0;
  return null;
}
function toU64(value) {
  if (value===undefined || value===null || value===0 || value===0n) return 0n;
  if (Buffer.isBuffer(value)) {
    if (value.length>=8) return value.readBigUInt64LE(0);
    if (value.length>=4) return BigInt(value.readUInt32LE(0));
    return null;
  }
  if (typeof value==='bigint') return value>=0n && value<=0xffffffffffffffffn ? value : null;
  if (Number.isSafeInteger(value) && value>=0) return BigInt(value);
  return null;
}

function loadVideo(file,win,version=1,{responsive=true,onServiceClass,flashLab=false,platform=hostPlatform()}={}) {
  const lib=require('koffi').load(file);
  if (lib.func('uint32_t ur_version()')()!==version) throw Error(t('main.nativeVideo.versionMismatch'));
  let cursorPoll,open,tcp,winLogin,winHost,macLoginLayoutPending,screenMetrics;
  try {open=lib.func('void *ur_open(uint64_t, uint32_t, int, int, int, int, bool, void *)');} catch {}
  const start=lib.func('void ur_start(void *)');
  const status=lib.func('int ur_status(void *)');
  const metrics=lib.func('int ur_metrics(void *, void *, int)');
  try {tcp=lib.func('bool ur_tcp(int, void *)');} catch {}
  let classify,classifyControl,enableStillRecovery,useLocalCursor,useLatestFrame,useSingleSlotEncoder,openLoginViewer,loginVisible,loginSourceReady,openDirectHost,openDirectViewer,hudOverlay,layoutOverlays,enableAudio,viewerSetAudio,enableHdr,displayHdr,viewerHdr,winHdrSupported,winVddSetHdr,winDesktopState,winIsServiceHost,winInputInit,winInputSend,winInputShutdown,winRunElevated;
  if (version===1) {
    try {openLoginViewer=lib.func('void *ur_open_login_viewer(uint64_t,int,int,void *)');} catch {}
    try {loginVisible=lib.func('bool ur_login_visible(void *)');} catch {}
    if (platform==='darwin') {
      try {screenMetrics=lib.func('int ur_window_screen_metrics(void *, double *)');} catch {}
      try {macLoginLayoutPending=lib.func('bool ur_login_layout_pending(void *)');} catch {}
    }
    try {loginSourceReady=lib.func('bool ur_login_source_ready(void *)');} catch {}
    try {cursorPoll=lib.func('int ur_cursor_poll(void *, void *, void *, void *, void *, int)');} catch {}
    try {useLocalCursor=lib.func('bool ur_use_local_cursor(void *)');} catch {}
    try {useLatestFrame=lib.func('bool ur_use_latest_frame(void *)');} catch {}
    try {useSingleSlotEncoder=lib.func('bool ur_use_single_slot_encoder(void *)');} catch {}
    try {openDirectHost=lib.func('void *ur_open_direct_host(uint32_t,int,int,int,int,bool,const char *,const char *,const uint8_t *,uint32_t,const uint8_t *,uint32_t,const uint8_t *,const uint8_t *,void *)');} catch {}
    try {openDirectViewer=lib.func('void *ur_open_direct_viewer(uint64_t,int,int,int,int,bool,const char *,const char *,uint16_t,const uint8_t *,uint32_t,const uint8_t *,uint32_t,const uint8_t *,const uint8_t *)');} catch {}
    try {hudOverlay=lib.func('void ur_hud_overlay(void *, const uint8_t *, int, int, double, double, double, double)');} catch {}
    try {layoutOverlays=lib.func('void ur_layout_overlays(void *, double, double, double, double, double, double, double, double, double, double, double, double)');} catch {}
    try {enableAudio=lib.func('bool ur_enable_audio(void *)');} catch {}
    try {viewerSetAudio=lib.func('bool ur_viewer_set_audio(void *, bool, float)');} catch {}
    try {enableHdr=lib.func('bool ur_enable_hdr(void *)');} catch {}
    try {displayHdr=lib.func('bool ur_display_hdr(uint32_t)');} catch {}
    try {viewerHdr=lib.func('bool ur_viewer_hdr(uint64_t)');} catch {}
    try {winHdrSupported=lib.func('bool ur_win_hdr_supported(bool, uint32_t)');} catch {}
    try {winVddSetHdr=lib.func('bool ur_win_vdd_set_hdr(bool)');} catch {}
    if (platform==='win32') {
      try {
        winLogin={
          open:lib.func('void *ur_win_open_login_viewer(uint64_t, int, int)'),
          receive:lib.func('int ur_win_login_receive(void *, const uint8_t *, int)'),
          feedback:lib.func('int ur_win_login_feedback(void *, uint8_t *, int)'),
          canControl:lib.func('bool ur_win_login_can_control(void *)'),
          layoutPending:lib.func('bool ur_win_login_layout_pending(void *)')
        };
      } catch { /* A desktop-only DLL cannot negotiate login. */ }
      if (!win) try {
        winHost={
          open:lib.func('void *ur_win_open_login_host(int, int)'),
          available:lib.func('bool ur_win_login_available()'),
          confirm:lib.func('bool ur_confirm_login_window(void *)'),
          input:lib.func('int32_t ur_win_login_input(void *, int32_t, int32_t, int32_t, int32_t, uint32_t)')
        };
      } catch { /* Older or non-service hosts retain normal desktop support. */ }
      try {winDesktopState=lib.func('int32_t ur_win_desktop_state(void *)');} catch {}
      try {winIsServiceHost=lib.func('bool ur_win_is_service_host()');} catch {}
      try {winInputInit=lib.func('bool ur_win_input_init()');} catch {}
      try {winInputSend=lib.func('int32_t ur_win_input_send(int32_t, int32_t, int32_t, int32_t, uint32_t)');} catch {}
      try {winInputShutdown=lib.func('void ur_win_input_shutdown()');} catch {}
      try {winRunElevated=lib.func('int32_t ur_win_run_elevated(const char *, const char *, uint32_t)');} catch {}
    }
  }
  const hasDirectHost=typeof openDirectHost==='function';
  // A headless Windows service can load the same DLL but cannot own a viewer.
  const hasDirectViewer=typeof openDirectViewer==='function' &&
    (platform!=='win32' || typeof win?.getNativeWindowHandle==='function');
  const hasWinLogin=hasDirectViewer && !!winLogin && typeof loginVisible==='function' &&
    Object.values(winLogin).every(fn=>typeof fn==='function');
  const hasWinHost=!!winHost && hasDirectHost && typeof loginSourceReady==='function' &&
    [winLogin?.receive,winLogin?.feedback,winIsServiceHost,winInputInit,winInputShutdown,
      ...Object.values(winHost)].every(fn=>typeof fn==='function') && winIsServiceHost()===true;
  function viewerHandle() {
    try {
      if (!win || win.isDestroyed?.()) return 0n;
      // Both supported runtimes are 64-bit. A zero view would mean "host"
      // on the legacy socket ABI or "any display" to the Mac HDR probe.
      const handle=win.getNativeWindowHandle();
      return Buffer.isBuffer(handle) && handle.length===8 ? handle.readBigUInt64LE(0) : 0n;
    } catch { return 0n; }
  }
  if (!open && !hasDirectHost && !hasDirectViewer) throw Error(t('main.nativeVideo.missingEntry'));
  try {enableStillRecovery=lib.func('void ur_enable_still_recovery(void *)');} catch {}
  if (responsive) {
    try {classify=lib.func('bool ur_responsive_media(int)');} catch {}
    try {classifyControl=lib.func('bool ur_control_qos(int)');} catch {}
  }
  const layout=lib.func('void ur_layout(void *, double, double, double, double, double, double, double, double)');
  const input=lib.func('uint32_t ur_input(void *, uint32_t)');
  const sync=lib.func('void ur_sync(void *, bool)');
  const close=lib.func('void ur_close(void *)');
  const lab=version===1 && flashLab===true;
  let enableTrial,resetTrial,reportTrial,markTrial,visibilityTrial;
  if (lab) {
    try {
      resetTrial=lib.func('void ur_flash_reset(void *)');
      markTrial=lib.func('void ur_flash_mark(void *,uint32_t)');
      reportTrial=lib.func('int ur_flash_report(void *,void *,int)');
      visibilityTrial=lib.func('uint32_t ur_flash_visibility(void *)');
      enableTrial=lib.func('bool ur_flash_enable(void *,uint32_t)');
    } catch { /* An ordinary build deliberately omits experimental symbols. */ }
  }
  const endpointPointers=new WeakMap();
  let lockedStream;
  if (version===1 && platform==='darwin' && hasDirectViewer && hasDirectHost) {
    try {
      const api={
        open:lib.func('void *ur_open_locked_stream(uint64_t,uint32_t,int,int,int,int,const char *,const char *,uint16_t,const uint8_t *,uint32_t,const uint8_t *,uint32_t,const uint8_t *,const uint8_t *,void *,bool,bool)'),
        hold:lib.func('uint64_t ur_hold_locked_stream(void *)'),
        resume:lib.func('bool ur_resume_locked_stream(void *,uint64_t,bool,bool)'),
        ready:lib.func('bool ur_desktop_frame_ready(void *)')
      };
      if (Object.values(api).every(f=>typeof f==='function')) lockedStream=api;
    } catch { /* Older native libraries use the isolated login channel. */ }
  }
  const launch=({role,format,displayId,sourceHz,socket,directTls,directPort,onReady,onSample,onError,onDesktopState,authentication,localCursor,latestFrame,encoderSlots,trialMode,audio,hdr,lockedCapture})=>{
    const viewer=role==='viewer';
    const directMode=directTls!==undefined;
    const windowsLogin=platform==='win32' && authentication===true;
    const windowsHost=windowsLogin && role==='host';
    const wipeDirect=()=>{
      if (!directMode || !directTls) return;
      if (Buffer.isBuffer(directTls.rawKey)) directTls.rawKey.fill(0);
      if (Buffer.isBuffer(directTls.proof)) directTls.proof.fill(0);
    };
    const unified=lockedCapture!==undefined;
    if (unified && (!lockedStream || !lockedCapture || !directMode || authentication!==true ||
        (!viewer && (!Number.isInteger(displayId) || displayId<=0 || displayId>0xffffffff)) ||
        !openLoginViewer || !(viewer ? loginVisible : loginSourceReady) ||
        audio || hdr || localCursor || latestFrame || encoderSlots!==undefined || trialMode!==undefined ||
        !Number.isInteger(format.width) || !Number.isInteger(format.height) || format.width%2 || format.height%2 ||
        format.width<16 || format.height<16 || format.width>3840 || format.height>2160 ||
        ![30,60,120].includes(format.fps) || ![40000,60000,100000].includes(format.kbps) || format.codec!=='H265')) {
      wipeDirect();
      throw Error(t('main.nativeVideo.invalidLoginParams'));
    }
    if (directMode) {
      const roleDirect=viewer ? hasDirectViewer : hasDirectHost;
      const validDirect=directTls && typeof directTls==='object' &&
        typeof directTls.localAddress==='string' && typeof directTls.remoteAddress==='string' &&
        Buffer.isBuffer(directTls.certDer) && directTls.certDer.length>0 && directTls.certDer.length<=16384 &&
        Buffer.isBuffer(directTls.rawKey) && directTls.rawKey.length===97 &&
        Buffer.isBuffer(directTls.peerPin) && directTls.peerPin.length===32 &&
        Buffer.isBuffer(directTls.proof) && directTls.proof.length===32;
      if (!validDirect || (!unified && authentication!==false) || trialMode!==undefined || !roleDirect ||
          (role!=='host' && role!=='viewer') || socket!==undefined ||
          (viewer && (!Number.isInteger(directPort) || directPort<1024 || directPort>65535))) {
        wipeDirect();
        throw Error(t('main.nativeVideo.noDirectTls'));
      }
    } else if (windowsLogin) {
      if (windowsHost ? !hasWinHost || winHost.available()!==true : !viewer || !hasWinLogin)
        throw Error(t('main.nativeVideo.noIsolatedLogin'));
      if (directPort!==undefined || audio===true || hdr===true || localCursor===true ||
          encoderSlots!==undefined || latestFrame===true || trialMode!==undefined ||
          !require('./win-login-media.cjs').isLoginSocket(socket))
        throw Error(t('main.nativeVideo.invalidLoginParams'));
    } else if (platform==='win32') {
      throw Error(t('main.nativeVideo.winDirectTlsOnly'));
    } else if (!authentication && !open) {
      throw Error(t('main.nativeVideo.directTlsOnly'));
    }
    if (latestFrame===true && (role!=='host' || authentication!==false || !launch.latestFrame ||
        trialMode!==undefined || ![60,120].includes(format.fps) || format.codec!=='H265')) {
      wipeDirect();
      throw Error(t('main.nativeVideo.noLatestFrame'));
    }
    if (encoderSlots!==undefined && encoderSlots!==1 && encoderSlots!==2) {
      wipeDirect();
      throw Error(t('main.nativeVideo.unsupportedEncoderSlots'));
    }
    if (encoderSlots===1 && (role!=='host' || authentication!==false || !launch.singleSlotEncoder ||
        trialMode!==undefined || ![60,120].includes(format.fps) || format.codec!=='H265')) {
      wipeDirect();
      throw Error(t('main.nativeVideo.noSingleSlotEncoder'));
    }
    if (trialMode!==undefined && (authentication!==false || !enableTrial ||
        !Number.isInteger(trialMode) || trialMode<0 || trialMode>3)) {
      wipeDirect();
      throw Error(t('main.nativeVideo.noTrial'));
    }
    const requestCursor=role==='host' && authentication===false && localCursor===true;
    if (requestCursor && !launch.localCursor) {
      wipeDirect();
      throw Error(t('main.nativeVideo.noLocalCursor'));
    }
    const view=viewer ? viewerHandle() : 0n;
    if (viewer && !view) {
      wipeDirect();
      throw Error(t('main.nativeVideo.startFailed'));
    }
    const {width,height,kbps,fps,codec}=format;
    const fd=directMode || windowsLogin ? null : Buffer.alloc(4,0xff);
    const login=authentication && !viewer;
    // An old library opens the viewer as an ordinary desktop. Do not
    // permit a login session on either end without native isolation.
    if (authentication && (version!==1 || (!windowsLogin && !openLoginViewer)))
      throw Error(t('main.nativeVideo.noIsolatedLogin'));
    if (authentication && !(viewer ? loginVisible : loginSourceReady))
      throw Error(t('main.nativeVideo.cannotVerifyLogin'));
    if (authentication && !unified && (authentication!==true || (!viewer && role!=='host') ||
        fps!==30 || kbps!==40000 || codec!=='H265' || !Number.isInteger(width) ||
        !Number.isInteger(height) || width<16 || height<16 || width%2 || height%2 ||
        width>1920 || height>1080)) throw Error(t('main.nativeVideo.invalidLoginParams'));
    const owner=login && !windowsHost && lib.func('int ur_login_owner(void *)');
    const confirm=windowsHost ? winHost.confirm : login && (displayId===0 || unified) && lib.func('bool ur_confirm_login_window(void *)');
    let pointer, boundPort=0;
    if (directMode) {
      try {
        if (unified) {
          const outPort=Buffer.alloc(2);
          pointer=lockedStream.open(view,viewer?0:displayId>>>0,width,height,fps,kbps,
            directTls.localAddress,directTls.remoteAddress,viewer?directPort:0,
            directTls.certDer,directTls.certDer.length,directTls.rawKey,directTls.rawKey.length,
            directTls.peerPin,directTls.proof,outPort,
            !viewer && lockedCapture.encoderSlots===1,!viewer && lockedCapture.latestFrame===true);
          if (pointer && !viewer) boundPort=outPort.readUInt16LE();
        } else if (viewer) {
          pointer=openDirectViewer(view,width,height,fps,kbps,codec==='H265',
            directTls.localAddress,directTls.remoteAddress,directPort,
            directTls.certDer,directTls.certDer.length,
            directTls.rawKey,directTls.rawKey.length,
            directTls.peerPin,directTls.proof);
        } else {
          const outPort=Buffer.alloc(2);
          pointer=openDirectHost(displayId>>>0,width,height,fps,kbps,codec==='H265',
            directTls.localAddress,directTls.remoteAddress,
            directTls.certDer,directTls.certDer.length,
            directTls.rawKey,directTls.rawKey.length,
            directTls.peerPin,directTls.proof,outPort);
          if (pointer) boundPort=outPort.readUInt16LE(0);
        }
      } finally { wipeDirect(); }
      if (pointer && !viewer && (boundPort<1024 || boundPort>65535)) {
        close(pointer);
        pointer=null;
      }
    } else if (windowsLogin) {
      pointer=windowsHost ? winHost.open(width,height) : winLogin.open(view,width,height);
    } else {
      pointer=login
        ? lib.func('void *ur_open_login(uint32_t,int,int,void *)')(displayId>>>0,width,height,fd)
        : authentication ? openLoginViewer(view,width,height,fd)
        : open(view,viewer ? 0 : displayId>>>0,width,height,fps,kbps,codec==='H265',fd);
    }
    if (!pointer) throw Error(t('main.nativeVideo.startFailed'));
    let pipe,poll,timer,pendingReport,relay,loginMedia,ready=false,lastDesktopState=0;
    let loginViewer=viewer && authentication===true,beginReports;
    function visible() {
      if (!pointer || !authentication) return false;
      try {return (loginViewer ? loginVisible : loginSourceReady)(pointer)===true;} catch {return false;}
    }
    function currentStatus() {
      try {return status(pointer);} catch {return loginViewer?-9:-1;}
    }
    function checkDesktopState() {
      if (!pointer || platform!=='win32' || viewer || authentication || trialMode!==undefined ||
          typeof onDesktopState!=='function' || typeof winDesktopState!=='function') return;
      let code=0;
      try {code=winDesktopState(pointer);} catch {return;}
      if (!Number.isInteger(code) || code<0 || code>3) return;
      if (code!==lastDesktopState) {
        lastDesktopState=code;
        try {onDesktopState(code);} catch {}
      }
    }
    function stop() {
      if (!pointer) return;
      clearInterval(poll);
      clearInterval(timer);
      clearTimeout(pendingReport);
      relay?.stop();
      const old=pointer;
      pointer=null;
      try {
        if (windowsLogin) {
          loginMedia?.stop();
          if (!socket.destroyed) socket.destroy();
        } else if (pipe) {
          try {
            socket.unpipe(pipe);
            pipe.unpipe(socket);
          } finally {pipe.destroy();}
        } else if (fd) {
          // The native socketpair has two owners. If construction failed,
          // Node never took responsibility for the returned descriptor.
          try {require('node:fs').closeSync(fd.readInt32LE());} catch {}
        }
      } finally {close(old);}
    }
    function check(ended=false) {
      if (!pointer) return;
      const result=currentStatus();
      if (result<0 || result===2 || ended) {
        // The session must release held input while it still owns the
        // verified login target. close() remains idempotent on re-entry.
        // The Windows feedback pump can observe a closed queue before the
        // status timer. Preserve the actual decoder or renderer error then.
        const earlyEof=ended && !(windowsLogin && NATIVE_STATUS_CODES.has(result));
        const statusCode=loginViewer && !ready && (earlyEof || result===-1 || result===2)
          ? -9 : (NATIVE_STATUS_CODES.has(result) ? result : -1);
        const err=Error(nativeError(statusCode,platform));
        err.nativeStatus=statusCode;
        if (statusCode===-9) err.code='LOGIN_FRAME_UNAVAILABLE';
        try {return onError(err);} finally {stop();}
      }
      if (result===1 && !ready) {
        if (unified && !authentication && !lockedStream.ready(pointer)) return;
        // A drawable may have been occluded before the main thread's poll.
        // Wait for a visible present, bounded by the session's initial deadline.
        if (authentication && !visible()) return;
        ready=true;
        if (!authentication) clearInterval(poll);
        onReady();
        if (pointer && !authentication) poll=setInterval(()=>check(),200);
      }
      if (pointer && ready) checkDesktopState();
    }
    try {
      if (!directMode && !windowsLogin) {
        pipe=new net.Socket({fd:fd.readInt32LE(),readable:true,writable:true,allowHalfOpen:false,
          highWaterMark:MEDIA_HIGH_WATER_MARK});
        pipe.on('error',()=>check(true));
        pipe.once('close',()=>check(true));
      }
      if (trialMode!==undefined && !enableTrial(pointer,trialMode))
        throw Error(t('main.nativeVideo.enableTrialFailed'));
      if (latestFrame===true && useLatestFrame(pointer)!==true)
        throw Error(t('main.nativeVideo.enableLatestFrameFailed'));
      if (encoderSlots===1) {
        let enabled=false;
        try {enabled=useSingleSlotEncoder(pointer)===true;} catch {}
        if (!enabled) throw Error(t('main.nativeVideo.enableSingleSlotFailed'));
      }
      if (requestCursor) {
        let enabled=false;
        try {enabled=useLocalCursor(pointer)===true;} catch {}
        if (!enabled) throw Error(t('main.nativeVideo.enableLocalCursorFailed'));
      }
      let counters=null;
      function readBuffered() {
        // Reacquire the optional descriptor every time. Never retain the
        // descriptor or turn an unavailable TCP measurement into zero.
        if (directMode || !pointer || !counters || !tcp || !socket || socket.destroyed) return;
        try {
          const fd=socket._handle?.fd;
          if (Number.isInteger(fd) && fd>=0 && tcp(fd,counters))
            return Number(counters.readBigUInt64LE(24));
        } catch { /* Native counters are optional. */ }
      }
      if (directMode) {
        onServiceClass?.(true);
        if (version===1 && authentication===false && trialMode===undefined &&
            (viewer || role==='host')) {
          relay=require('./relay-pressure.cjs').observeRelay({viewer,pipe:null,socket:{}});
        }
      } else if (!windowsLogin) {
        const raw=socket._handle?.fd;
        const applied=!!(classify && Number.isInteger(raw) && raw>=0 && classify(raw));
        onServiceClass?.(applied);
        counters=authentication || viewer ? null : Buffer.alloc(32);
        if (version===1 && authentication===false && trialMode===undefined &&
            (viewer || role==='host') && socket.encrypted===true) {
          relay=require('./relay-pressure.cjs').observeRelay({viewer,pipe,socket,readBuffered});
        }
        socket.pipe(pipe).pipe(socket);
      }
      if (!viewer && (!authentication || unified) && Number.isFinite(sourceHz) && sourceHz>0)
        lib.func('void ur_source_hz(void *, double)')(pointer,sourceHz);
      // The separate login relay permits only the original ping and ACK.
      // A carried endpoint enables recovery after its first desktop IDR.
      if (viewer && authentication===false) enableStillRecovery?.(pointer);
      if (audio===true && authentication===false && trialMode===undefined && enableAudio) {
        try { enableAudio(pointer); } catch { /* Audio is non-fatal to video. */ }
      }
      if (hdr===true && authentication===false && trialMode===undefined) {
        let enabled=false;
        if (enableHdr) {
          try { enabled=enableHdr(pointer)===true; } catch {}
        }
        if (!enabled) throw Error(t('main.nativeVideo.enableHdrFailed'));
      }
      start(pointer);
      poll=setInterval(()=>check(),20);
      if (windowsLogin) {
        loginMedia=require('./win-login-media.cjs').attachLoginMedia(socket,
          bytes=>winLogin.receive(pointer,bytes,bytes.length),
          out=>winLogin.feedback(pointer,out,out.length),()=>check(true),windowsHost);
      }
      beginReports=()=>{
        const buffer=Buffer.alloc(4096);
        timer=setInterval(()=>{
          check();
          if (!pointer || authentication) return;
          const size=metrics(pointer,buffer,buffer.length);
          if (!size) return;
          let sample;
          try {sample=JSON.parse(buffer.toString('utf8',0,size));} catch {return;}
          if (readBuffered()!==undefined) {
            const fields=['tcpPackets','tcpRetransmits','tcpRetransmitBytes','tcpBufferedBytes'];
            for (const [i,key] of fields.entries()) {
              const n=Number(counters.readBigUInt64LE(i*8));
              if (Number.isSafeInteger(n)) sample[key]=n;
            }
          }
          relay?.sample(sample);
          // Wait briefly for the matching host report on the control path.
          // Only the diagnostic event is deferred. Decoder credit, presentation,
          // input and the actual measurement timestamps stay on the fast path.
          if (!viewer) onSample(sample);
          else pendingReport=setTimeout(()=>{if (pointer) onSample(sample);},80);
        },1000);
      };
      if (!authentication) beginReports();
    } catch (error) {
      stop();
      throw error;
    }
    // A locked host can resume this same endpoint as a local-cursor desktop.
    const trackCursor=!viewer && (requestCursor || unified) && trialMode===undefined && cursorPoll;
    const seq=trackCursor && new BigUint64Array(1);
    const hash=trackCursor && new BigUint64Array(1);
    const meta=trackCursor && new Int32Array(7);
    const pixels=trackCursor && new Uint8Array(128*128*4);
    const sessionHandle={
      ...(trackCursor ? {
        pollCursor() {
          if (!pointer || authentication || cursorPoll(pointer,seq,meta,hash,pixels,pixels.length)!==1) return;
          if (!meta[0]) return {visible:false};
          if (meta[1]) return {visible:true,stdCode:meta[1]};
          const w=meta[2],h=meta[3];
          return {visible:true,stdCode:0,id:hash[0].toString(16).padStart(16,'0'),w,h,
            hx:meta[4]/100,hy:meta[5]/100,scale:meta[6]/100,rgba:pixels.subarray(0,w*h*4)};
        }
      } : {}),
      stop,
      ...(unified?{
        holdForUnlock(){
          return !viewer && pointer && authentication && ready ? Number(lockedStream.hold(pointer)) : 0;
        },
        resumeDesktop(first,options){
          if (!pointer || !authentication || !ready || !Number.isSafeInteger(first) || first<2 ||
              options.role!==role || options.authentication!==false || options.hdr===true ||
              !['width','height','fps','kbps','codec'].every(key=>options.format[key]===format[key]) ||
              !lockedStream.resume(pointer,first,options.localCursor===true,options.audio===true)) return false;
          authentication=loginViewer=ready=false;
          ({onReady,onError,onSample}=options);
          relay=require('./relay-pressure.cjs').observeRelay({viewer,pipe:null,socket:{}});
          beginReports();
          return true;
        }
      }:{}),
      ...(directMode ? {directTls:true,...(!viewer?{directPort:boundPort}:{})} : {}),
      ...(trialMode===undefined?{}:{
        visibility() {
          return viewer && pointer ? visibilityTrial(pointer) : 0;
        },
        mark(id) {
          if (!viewer || !pointer || !Number.isInteger(id) || id<=0 || id>0xffffffff) return false;
          markTrial(pointer,id);
          return true;
        },
        reset() {
          if (!pointer) return false;
          resetTrial(pointer);
          return true;
        },
        report() {
          const out=Buffer.alloc(65536);
          const size=pointer?reportTrial(pointer,out,out.length):0;
          if (!(size>0 && size<=out.length)) throw Error(t('main.nativeVideo.trialReportUnavailable'));
          return JSON.parse(out.toString('utf8',0,size));
        }
      }),
      loginVisible() {return ready && visible();},
      ...(loginViewer && macLoginLayoutPending ? {
        loginLayoutPending() {
          if (!loginViewer || !ready || !pointer) return false;
          try {return macLoginLayoutPending(pointer)===true;} catch {return false;}
        }
      } : {}),
      ...(windowsHost ? {
        loginInput(kind,p1,p2,p3,flags) {
          if (!ready || !visible()) return -1;
          return winHost.input(pointer,kind,p1,p2,p3,flags);
        }
      } : {}),
      ...(windowsLogin && viewer ? {
        // Preview readiness precedes the renderer's first unobscured layout.
        // Recheck both the frame and the current drawable on every use.
        loginCanControl() {
          if (!ready || !visible()) return false;
          try {return winLogin.canControl(pointer)===true;} catch {return false;}
        },
        loginLayoutPending() {
          if (!ready || !pointer) return false;
          try {return winLogin.layoutPending(pointer)===true;} catch {return false;}
        }
      } : {}),
      // A socket EOF can race the status poll after native rejection.
      loginBlank() {return !!pointer && loginViewer && currentStatus()===-9;},
      loginOwner() {return pointer && owner && ready ? owner(pointer) : 0;},
      confirmLoginSurface() {
        return !!(login && confirm && pointer && ready && visible() && confirm(pointer)===true);
      },
      desktopState() {
        if (!pointer || platform!=='win32' || typeof winDesktopState!=='function') return 0;
        try {
          const code=winDesktopState(pointer);
          return Number.isInteger(code) && code>=0 && code<=3 ? code : 0;
        } catch { return 0; }
      },
      input(mark=0) {
        if (!pointer || authentication || (unified && !ready) ||
            !Number.isInteger(mark) || mark<0 || mark>0xffffffff) return 0;
        return input(pointer,mark);
      },
      sync(enabled) { if (pointer && viewer && !authentication && typeof enabled==='boolean') sync(pointer,enabled); },
      setAudio(enabled,volume=1) {
        if (!pointer || !viewer || authentication || trialMode!==undefined || !viewerSetAudio) return false;
        const clamped=typeof volume==='number' && Number.isFinite(volume)
          ? Math.min(1,Math.max(0,volume)) : 1;
        try { return viewerSetAudio(pointer,Boolean(enabled),clamped)===true; } catch { return false; }
      },
      layout(rect,allowFullscreen=false) {
        if (!pointer || !viewer || !validLayout(rect,allowFullscreen===true && !authentication)) return;
        if (windowsLogin && rect.slice(4).some(n=>n!==0)) return;
        if (layoutOverlays) {
          if (rect.length===12) layoutOverlays(pointer,...rect);
          else layoutOverlays(pointer,...rect,0,0,0,0);
        } else {
          layout(pointer,rect[0],rect[1],rect[2],rect[3],rect[4],rect[5],rect[6],rect[7]);
        }
      },
      hudOverlay(bitmap,width=0,height=0,rect=[0,0,0,0]) {
        if (!pointer || !viewer || authentication || trialMode!==undefined || !hudOverlay) return false;
        if (bitmap===null) {
          hudOverlay(pointer,null,0,0,0,0,0,0);
          return true;
        }
        const bytes=Buffer.isBuffer(bitmap) || bitmap instanceof Uint8Array ? bitmap : null;
        if (!bytes || !Number.isInteger(width) || !Number.isInteger(height) ||
            width<1 || height<1 || width>4096 || height>4096 ||
            bytes.byteLength!==width*height*4) return false;
        if (!Array.isArray(rect) || rect.length!==4 ||
            !rect.every(n=>typeof n==='number' && Number.isFinite(n) && n>=0 && n<=32768) ||
            !(rect[2]>0) || !(rect[3]>0)) return false;
        hudOverlay(pointer,bytes,width,height,rect[0],rect[1],rect[2],rect[3]);
        return true;
      }
    };
    endpointPointers.set(sessionHandle,()=>pointer);
    return sessionHandle;
  };
  if (enableTrial) Object.defineProperty(launch,'trialLib',{value:lib});
  Object.defineProperty(launch,'classifyControl',{value:fd=>{
    if (!classifyControl || !Number.isInteger(fd) || fd<0) return false;
    try {return classifyControl(fd)===true;} catch {return false;}
  }});
  Object.defineProperty(launch,'latestFrame',{value:typeof useLatestFrame==='function'});
  Object.defineProperty(launch,'singleSlotEncoder',{value:typeof useSingleSlotEncoder==='function'});
  Object.defineProperty(launch,'directTlsHost',{value:hasDirectHost});
  Object.defineProperty(launch,'directTlsViewer',{value:hasDirectViewer});
  Object.defineProperty(launch,'lockedCapture',{value:!!lockedStream});
  Object.defineProperty(launch,'loginHost',{value:hasWinHost});
  Object.defineProperty(launch,'winLoginAvailable',{value:()=>hasWinHost && winHost.available()===true});
  Object.defineProperty(launch,'loginViewer',{get(){
    const capable=platform==='win32' ? hasWinLogin :
      platform==='darwin' && typeof openLoginViewer==='function' && typeof loginVisible==='function';
    return capable && viewerHandle()!==0n;
  }});
  Object.defineProperty(launch,'directTls',{value:hasDirectHost || hasDirectViewer});
  Object.defineProperty(launch,'hudOverlay',{value:typeof hudOverlay==='function'});
  Object.defineProperty(launch,'audioHost',{value:typeof enableAudio==='function'});
  Object.defineProperty(launch,'audioViewer',{value:(platform!=='win32' || hasDirectViewer) &&
    typeof enableAudio==='function' && typeof viewerSetAudio==='function'});
  Object.defineProperty(launch,'hdrHost',{value:typeof enableHdr==='function'});
  Object.defineProperty(launch,'hdrViewer',{get(){
    if ((platform!=='darwin' && !(platform==='win32' && hasDirectViewer)) ||
        typeof enableHdr!=='function' || typeof viewerHdr!=='function') return false;
    try {
      const view=viewerHandle();
      return view!==0n && viewerHdr(view)===true;
    } catch { return false; }
  }});
  Object.defineProperty(launch,'windowScreenMetrics',{value:nativeWindowHandle=>{
    if (!screenMetrics || !Buffer.isBuffer(nativeWindowHandle) || nativeWindowHandle.length!==8) return null;
    try {
      const view=nativeWindowHandle.readBigUInt64LE();
      const out=new Float64Array(7);
      if (!view || screenMetrics(view,out)!==1 || !out.every(Number.isFinite)) return null;
      const [frameWidth,frameHeight,scaleFactor,safeTop,visibleTop,menuVisible,screenNumber]=out;
      return {frameWidth,frameHeight,scaleFactor,safeTop,visibleTop,menuBarVisibleInFullscreen:menuVisible===1,screenNumber};
    } catch { return null; }
  }});
  Object.defineProperty(launch,'displayHdr',{value:id=>{
    if (typeof displayHdr!=='function') return false;
    const u=toU32(id);
    if (u===null) return false;
    try { return displayHdr(u)===true; } catch { return false; }
  }});
  Object.defineProperty(launch,'viewerHdr',{value:(viewHandle=0n)=>{
    if (typeof viewerHdr!=='function') return false;
    const handle=toU64(viewHandle);
    if (handle===null) return false;
    try { return viewerHdr(handle)===true; } catch { return false; }
  }});
  Object.defineProperty(launch,'winHdrSupported',{value:(virtualDisplay,displayId=0)=>{
    if (typeof winHdrSupported!=='function') return false;
    const u=toU32(displayId);
    if (u===null) return false;
    try { return winHdrSupported(Boolean(virtualDisplay),u)===true; } catch { return false; }
  }});
  Object.defineProperty(launch,'winVddSetHdr',{value:enable=>{
    if (typeof winVddSetHdr!=='function') return false;
    try { return winVddSetHdr(Boolean(enable))===true; } catch { return false; }
  }});
  Object.defineProperty(launch,'enableHdr',{value:endpoint=>{
    if (!endpoint || typeof enableHdr!=='function') return false;
    try { return enableHdr(endpoint)===true; } catch { return false; }
  }});
  Object.defineProperty(launch,'winDesktopState',{value:(endpoint=null)=>{
    if (platform!=='win32' || typeof winDesktopState!=='function') return 0;
    const target=endpoint==null ? null
      : (typeof endpoint==='object' && endpointPointers.has(endpoint)
        ? endpointPointers.get(endpoint)() : endpoint);
    try {
      const code=winDesktopState(target ?? null);
      return Number.isInteger(code) && code>=0 && code<=3 ? code : 0;
    } catch { return 0; }
  }});
  Object.defineProperty(launch,'winIsServiceHost',{value:()=>{
    if (platform!=='win32' || typeof winIsServiceHost!=='function') return false;
    try { return winIsServiceHost()===true; } catch { return false; }
  }});
  Object.defineProperty(launch,'winInputInit',{value:()=>{
    if (platform!=='win32' || typeof winInputInit!=='function') return false;
    try { return winInputInit()===true; } catch { return false; }
  }});
  Object.defineProperty(launch,'winInputSend',{value:(kind,p1=0,p2=0,p3=0,flags=0)=>{
    if (platform!=='win32' || typeof winInputSend!=='function') return -1;
    const k=toI32(kind), a=toI32(p1), b=toI32(p2), c=toI32(p3), f=toU32(flags);
    if (k===null || a===null || b===null || c===null || f===null) return -1;
    try {
      const result=winInputSend(k,a,b,c,f);
      return Number.isInteger(result) ? result : -1;
    } catch { return -1; }
  }});
  Object.defineProperty(launch,'winInputShutdown',{value:()=>{
    if (platform!=='win32' || typeof winInputShutdown!=='function') return;
    try { winInputShutdown(); } catch {}
  }});
  Object.defineProperty(launch,'winRunElevated',{value:(exePathUtf8,argsUtf8='',timeoutMs=30000)=>{
    if (platform!=='win32' || typeof winRunElevated!=='function') return -1;
    const args=argsUtf8==null ? '' : argsUtf8;
    if (typeof exePathUtf8!=='string' || !exePathUtf8 || typeof args!=='string') return -1;
    const ms=toU32(timeoutMs);
    if (ms===null) return -1;
    try {
      const code=winRunElevated(exePathUtf8,args,ms);
      return Number.isInteger(code) ? code : -1;
    } catch { return -1; }
  }});
  Object.defineProperty(launch,'winRunElevatedAsync',{value:(exePathUtf8,argsUtf8='',timeoutMs=30000)=>{
    if (platform!=='win32' || typeof winRunElevated!=='function') return Promise.resolve(-1);
    const args=argsUtf8==null ? '' : argsUtf8;
    if (typeof exePathUtf8!=='string' || !exePathUtf8 || typeof args!=='string') return Promise.resolve(-1);
    const ms=toU32(timeoutMs);
    if (ms===null) return Promise.resolve(-1);
    if (typeof winRunElevated.async==='function') {
      return new Promise(resolve=>{
        let settled=false;
        const done=value=>{
          if (settled) return;
          settled=true;
          resolve(Number.isInteger(value) ? value : -1);
        };
        try {
          winRunElevated.async(exePathUtf8,args,ms,(error,code)=>done(error ? -1 : code));
        } catch { done(-1); }
      });
    }
    try {
      const code=winRunElevated(exePathUtf8,args,ms);
      return Promise.resolve(Number.isInteger(code) ? code : -1);
    } catch { return Promise.resolve(-1); }
  }});
  return Object.defineProperty(launch,'localCursor',{value:typeof useLocalCursor==='function'});
}
function nativeVideoPath({packaged=false,platform=hostPlatform(),arch=hostArch(),
                          release=os.release(),resourcesPath=typeof process==='object'?process?.resourcesPath:undefined}={}) {
  if (platform==='darwin') {
    if (arch!=='arm64' || parseInt(release,10)<23) return null;
    return packaged ? path.join(resourcesPath,'../Frameworks/UniVideo.dylib')
      : path.resolve(__dirname,'../../work/native/UniVideo.dylib');
  }
  if (platform==='win32') {
    if (arch!=='x64') return null;
    return packaged ? path.join(resourcesPath,'UniVideo.dll')
      : path.resolve(__dirname,'../../work/native/UniVideo.dll');
  }
  return null;
}
function nativeVideo(win,packaged) {
  const file=nativeVideoPath({packaged});
  if (!file) return null;
  const flashLab=hostPlatform()==='darwin' && packaged &&
    typeof process==='object' && Array.isArray(process.argv) && process.argv.includes('--flash-lab');
  try { return loadVideo(file,win,1,{flashLab}); }
  catch { return null; }
}
module.exports={nativeVideo,nativeVideoPath,loadVideo,resolveFormat,validateFormat,validLayout,LOGIN_FRAME_UNAVAILABLE,loginFrameUnavailableMessage,isLoginFrameUnavailable};
