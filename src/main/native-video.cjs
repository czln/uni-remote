'use strict';
const net=require('node:net');
const os=require('node:os');
const path=require('node:path');

const errors={
  '-1':'视频连接中断，请检查网络后重新连接。',
  '-2':'无法持续采集主屏，请检查录屏权限和当前显示器。',
  '-3':'硬件编码失败，请降低分辨率或帧率。',
  '-4':'无法用硬件解码当前视频。',
  '-5':'Metal 显示失败，请检查显示器后重新连接。',
  '-6':'收到不符合约定的视频数据，已停止会话。',
  '-7':'视频传输超时，已停止会话。'
};
function resolveFormat(settings,display) {
  const w=Math.round(display.bounds.width*display.scaleFactor);
  const h=Math.round(display.bounds.height*display.scaleFactor);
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
    throw Error('对方的视频参数无效，请检查显示器和画质设置。');
  }
  const {width,height,kbps,fps,codec}=f;
  return {width,height,kbps,fps,codec};
}
function validLayout(values) {
  return Array.isArray(values) && values.length===8 &&
    values.every(n=>Number.isFinite(n) && n>=0 && n<=32768) &&
    values[1]>=40 && values[2]>=1 && values[3]>=1;
}

function loadVideo(file,win,version=1,{responsive=true,onServiceClass}={}) {
  const lib=require('koffi').load(file);
  if (lib.func('uint32_t ur_version()')()!==version) throw Error('原生视频组件版本不匹配。');
  const open=lib.func('void *ur_open(uint64_t, uint32_t, int, int, int, int, bool, void *)');
  const start=lib.func('void ur_start(void *)');
  const status=lib.func('int ur_status(void *)');
  const metrics=lib.func('int ur_metrics(void *, void *, int)');
  const tcp=lib.func('bool ur_tcp(int, void *)');
  let classify,enableStillRecovery,useLocalCursor,openLoginViewer;
  if (version===1) {
    try {openLoginViewer=lib.func('void *ur_open_login_viewer(uint64_t,int,int,void *)');} catch {}
    try {useLocalCursor=lib.func('bool ur_use_local_cursor(void *)');} catch {}
  }
  try {enableStillRecovery=lib.func('void ur_enable_still_recovery(void *)');} catch {}
  if (responsive) {
    try {classify=lib.func('bool ur_responsive_media(int)');} catch {}
  }
  const layout=lib.func('void ur_layout(void *, double, double, double, double, double, double, double, double)');
  const input=lib.func('uint32_t ur_input(void *, uint32_t)');
  const sync=lib.func('void ur_sync(void *, bool)');
  const close=lib.func('void ur_close(void *)');
  const launch=({role,format,displayId,sourceHz,socket,onReady,onSample,onError,authentication,localCursor})=>{
    const viewer=role==='viewer';
    const requestCursor=role==='host' && authentication===false && localCursor===true;
    if (requestCursor && !launch.localCursor) throw Error('此原生组件不支持本机指针。');
    const view=viewer ? win.getNativeWindowHandle().readBigUInt64LE() : 0n;
    const {width,height,kbps,fps,codec}=format;
    const fd=Buffer.alloc(4,0xff);
    const login=authentication && !viewer;
    // An old library opens the viewer as an ordinary desktop. Do not
    // permit a login session on either end without native isolation.
    if (authentication && (version!==1 || !openLoginViewer))
      throw Error('原生组件不支持隔离的登录视频，请更新 Uni Remote。');
    if (authentication && (authentication!==true || (!viewer && role!=='host') ||
        fps!==30 || kbps!==40000 || codec!=='H265' || !Number.isInteger(width) ||
        !Number.isInteger(height) || width<16 || height<16 || width%2 || height%2 ||
        width>1920 || height>1080)) throw Error('系统登录视频参数无效。');
    const owner=login && lib.func('int ur_login_owner(void *)');
    let pointer=login
      ? lib.func('void *ur_open_login(uint32_t,int,int,void *)')(displayId>>>0,width,height,fd)
      : authentication ? openLoginViewer(view,width,height,fd)
      : open(view,viewer ? 0 : displayId>>>0,width,height,fps,kbps,codec==='H265',fd);
    if (!pointer) throw Error('原生视频组件无法启动，请检查显示器。');
    let pipe,poll,timer,pendingReport,ready=false;
    function stop() {
      if (!pointer) return;
      clearInterval(poll);
      clearInterval(timer);
      clearTimeout(pendingReport);
      const old=pointer;
      pointer=null;
      try {
        if (pipe) {
          try {
            socket.unpipe(pipe);
            pipe.unpipe(socket);
          } finally {pipe.destroy();}
        } else {
          // The native socketpair has two owners. If construction failed,
          // Node never took responsibility for the returned descriptor.
          try {require('node:fs').closeSync(fd.readInt32LE());} catch {}
        }
      } finally {close(old);}
    }
    function check(ended=false) {
      if (!pointer) return;
      const result=status(pointer);
      if (result<0 || ended) {
        // The session must release held input while it still owns the
        // verified login target. close() remains idempotent on re-entry.
        try {return onError(Error(errors[result] || errors[-1]));} finally {stop();}
      }
      if (result===1 && !ready) {
        ready=true;
        clearInterval(poll);
        onReady();
      }
    }
    try {
      pipe=new net.Socket({fd:fd.readInt32LE(),readable:true,writable:true,allowHalfOpen:false});
      pipe.on('error',()=>check(true));
      pipe.once('close',()=>check(true));
      if (requestCursor) {
        let enabled=false;
        try {enabled=useLocalCursor(pointer)===true;} catch {}
        if (!enabled) throw Error('无法启用本机指针，请重新连接。');
      }
      const raw=socket._handle?.fd;
      const applied=!!(classify && Number.isInteger(raw) && raw>=0 && classify(raw));
      onServiceClass?.(applied);
      socket.pipe(pipe).pipe(socket);
      if (!viewer && !authentication && Number.isFinite(sourceHz) && sourceHz>0)
        lib.func('void ur_source_hz(void *, double)')(pointer,sourceHz);
      // This also guards the pre-login and ordinary lock-screen viewers.
      // Their relay permits only the original, zero-padded ping and ACK.
      if (viewer && authentication===false) enableStillRecovery?.(pointer);
      start(pointer);
      poll=setInterval(()=>check(),20);
      const buffer=authentication?null:Buffer.alloc(4096),counters=authentication?null:Buffer.alloc(32);
      timer=setInterval(()=>{
        check();
        if (!pointer || authentication) return;
        const size=metrics(pointer,buffer,buffer.length);
        if (!size) return;
        let sample;
        try {sample=JSON.parse(buffer.toString('utf8',0,size));} catch {return;}
        // A native TCP handle is optional across Electron versions. Never
        // cache or close it, and never substitute zeros if it is unavailable.
        if (!viewer && !socket.destroyed) {
          const fd=socket._handle?.fd;
          if (Number.isInteger(fd) && fd>=0 && tcp(fd,counters)) {
            const fields=['tcpPackets','tcpRetransmits','tcpRetransmitBytes','tcpBufferedBytes'];
            for (const [i,key] of fields.entries()) {
              const n=Number(counters.readBigUInt64LE(i*8));
              if (Number.isSafeInteger(n)) sample[key]=n;
            }
          }
        }
        // Wait briefly for the matching host report on the control path.
        // Only the diagnostic event is deferred. Decoder credit, presentation,
        // input and the actual measurement timestamps stay on the fast path.
        if (!viewer) onSample(sample);
        else pendingReport=setTimeout(()=>{if (pointer) onSample(sample);},80);
      },1000);
    } catch (error) {
      stop();
      throw error;
    }
    return {
      stop,
      loginOwner() {return pointer && login && ready ? owner(pointer) : 0;},
      input(mark=0) {
        if (!pointer || authentication || !Number.isInteger(mark) || mark<0 || mark>0xffffffff) return 0;
        return input(pointer,mark);
      },
      sync(enabled) { if (pointer && viewer && !authentication && typeof enabled==='boolean') sync(pointer,enabled); },
      layout(rect) { if (pointer && viewer && validLayout(rect)) layout(pointer,...rect); }
    };
  };
  return Object.defineProperty(launch,'localCursor',{value:typeof useLocalCursor==='function'});
}
function nativeVideo(win,packaged) {
  if (process.platform!=='darwin' || process.arch!=='arm64' ||
      parseInt(os.release(),10)<23 || process.argv.includes('--compatible-video')) return null;
  const file=packaged ? path.join(process.resourcesPath,'../Frameworks/UniVideo.dylib')
    : path.resolve(__dirname,'../../work/native/UniVideo.dylib');
  try { return loadVideo(file,win); } catch { return null; }
}
module.exports={nativeVideo,loadVideo,resolveFormat,validateFormat,validLayout};
