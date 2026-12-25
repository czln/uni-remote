import {createUI} from './ui.mjs';
import {startMedia} from './media.mjs';
import {attachInput} from './pointer.mjs';
import {createPerformancePanel} from './performance.mjs';
import {createHistory} from './history.mjs';
import {createExportSender} from './export-chunks.mjs';

const {command,listen}=window.uni;
let session,media,history,loginRequest,exportChunks;
const ui=createUI({
  connect:(host,port,quality)=>command('connect',{host,port,quality}),
  flash:name=>{if (!session) command('flash',name);},
  forget:id=>command('forget',id),
  setEnabled:enabled=>command('allow',enabled),
  setLoginItem:enabled=>command('loginItem',enabled),
  firstLogin:id=>{if (!session) command('firstLogin',id);},
  firstPermissions:()=>{if (!session) command('firstPermissions');},
  approve:remember=>command('approve',remember,session?.id),
  openLogin:(id,code=null)=>{
    if (session?.id!==id || !session.authentication || session.role!=='viewer' || session.phase!=='login') return;
    if (document.hidden || !document.hasFocus() || !navigator.userActivation?.isActive) return;
    loginRequest=id;
    command('openLogin',code,id);
  },
  confirmLoginSurface:id=>{
    if (!watching() || session.authentication!==true || session.loginControl===true ||
        !media || !id || loginRequest!==id || session.id!==id || document.hidden ||
        !document.hasFocus() || !navigator.userActivation?.isActive) return;
    command('confirmLoginSurface',null,session.id);
  },
  stop:()=>command('stop',null,session?.id),
  fullscreen:enabled=>command('fullscreen',enabled,session?.id),
  refresh:()=>command('refresh'),
  permission:kind=>command('permission',kind)
});
const watching=()=>session?.role==='viewer' && session.phase==='streaming';
const diagnostics=()=>watching() && !session.authentication;
const reset=attachInput(ui.video,data=>{
  if (watching() && !session.trial && (!session.authentication || (loginRequest===session.id && media &&
      (data.type==='reset' || session.loginControl===true)))) {
    command('input',data,session.id);
  }
},{isLogin:()=>session?.authentication===true});
const panel=createPerformancePanel({
  video:ui.video, onResetInput:()=>{if (diagnostics()) reset();},
  onSync:enabled=>{if (diagnostics()) command('displaySync',enabled,session.id);},
  onExport() {
    return diagnostics() && exporter.begin(session.id,history?.snapshot(),exportChunks);
  }
});
const exporter=createExportSender(command,message=>panel.exportResult(message));
window.addEventListener('keydown',e=>{
  if (!watching() || e.code!=='KeyS' || !e.shiftKey || e.altKey || !(e.ctrlKey || e.metaKey)) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  if(!e.repeat && diagnostics()) panel.toggle();
},true);

function nativeView(id) {
  const video=ui.video;
  const panel=document.getElementById('perf-hud');
  // DOM coordinates and AppKit points share the same origin after applying
  // the page zoom. Keep the native content out of the toolbar and HUD.
  function layout() {
    if (!watching() || id!==session.id || !session.video) return;
    const {width,height}=session.video;
    video.dataset.nativeWidth=String(width);
    video.dataset.nativeHeight=String(height);
    const r=video.getBoundingClientRect();
    const p=panel.getBoundingClientRect();
    command('layout',[r.x,r.y,r.width,r.height,p.x,p.y,p.width,p.height],id);
  }
  const observer=new ResizeObserver(layout);
  observer.observe(video);
  observer.observe(panel);
  window.addEventListener('resize',layout);
  return {layout,stop(){
    observer.disconnect();
    window.removeEventListener('resize',layout);
    delete video.dataset.nativeWidth;
    delete video.dataset.nativeHeight;
  }};
}
function sampleRow(id,sample) {
  if(!history || session?.id!==id || session.authentication || session.trial?.paused) return;
  const row=history.push(sample);
  ui.stats(row);
  panel.push(row,history.correction?.());
}
function clearSession() {
  exporter.cancel();
  media?.stop();media=undefined;
  history?.clear();history=undefined;
  panel.reset();
  reset();
  loginRequest=undefined;
  ui.stats();
}
listen((type,payload)=>{
  if(type==='state') {
    const next=payload.session;
    const handoff=next?.authentication && next.phase==='handoff' && session?.phase!=='handoff';
    if(handoff || session?.id!==next?.id || !!session?.authentication!==!!next?.authentication) {
      clearSession();
    } else if (next?.trial && next.role==='viewer' && next.video &&
        (next.trial.trial!==session?.trial?.trial || next.trial.phase!==session?.trial?.phase ||
         !!next.trial.paused!==!!session?.trial?.paused)) {
      // The session persists across transports. The old samples do not.
      exporter.cancel();
      history?.clear();
      history=createHistory();
      panel.reset(true);
      panel.setTarget(next.video,true);
      ui.stats();
    }
    session=next;
    exportChunks=payload.exportChunks===true;
    if (!diagnostics()) exporter.cancel();
    if (session?.role==='viewer' && session.authentication &&
        (!session.peer?.id || !payload.trusted?.some(peer=>peer.id===session.peer.id))) {
      loginRequest=undefined;
      command('stop',null,session.id);
    }
    ui.render(payload);
    if (diagnostics()) {
      if (session.video) panel.setFormat(session.video);
      panel.setLatestFrame(session.latestFrameRequested,session.video?.latestFrame);
    }
    media?.layout?.();
    return;
  }
  if(!session || session.id!==payload.id) return;
  // Login has a separate native-only stream. No WebRTC fallback, session
  // metrics, history, export callbacks or diagnostics are active on it.
  if(session.authentication || (type==='begin' && payload.authentication)) {
    if (type!=='begin') return;
    if (session.authentication!==true || payload.authentication!==true || payload.native!==true ||
        session.role!=='viewer' || payload.role!=='viewer' || loginRequest!==session.id || media) {
      command('stop',null,session.id);
      return;
    }
    try {
      media=nativeView(session.id);
      media.layout();
    } catch {
      command('failure','无法显示系统登录窗口，请重新连接。',session.id);
    }
    return;
  }
  if(type==='begin') {
    try {
      if(payload.role==='viewer') {
        history=createHistory();
        panel.setTarget(payload.settings,payload.native===true);
      }
      media=payload.native ? nativeView(payload.id)
        : startMedia(payload,ui.video,command,sample=>sampleRow(payload.id,{...sample,transport:'webrtc'}));
    }
    catch { command('failure','无法创建本地视频连接，请重启。',session.id); }
  }
  if(type==='nativeStats' && session.video) sampleRow(payload.id,payload.sample);
  if(type==='signal') media?.signal?.(payload.signal);
  if(type==='controlRtt') history?.ping(payload.ms);
  if(type==='hostStats') history?.host(payload.sample);
  if(type==='exportPull' && diagnostics()) exporter.pull(payload);
  if(type==='exportResult' && diagnostics()) exporter.result(payload);
});
window.addEventListener('pagehide',clearSession);
