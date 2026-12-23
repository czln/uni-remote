import {createUI} from './ui.mjs';
import {startMedia} from './media.mjs';
import {attachInput} from './pointer.mjs';
import {createPerformancePanel} from './performance.mjs';
import {createHistory} from './history.mjs';

const {command,listen}=window.uni;
let session,media,history;
const ui=createUI({
  connect:(host,port,quality)=>command('connect',{host,port,quality}),
  forget:id=>command('forget',id),
  setEnabled:enabled=>command('allow',enabled),
  approve:remember=>command('approve',remember,session?.id),
  stop:()=>command('stop',null,session?.id),
  fullscreen:()=>command('fullscreen'),
  refresh:()=>command('refresh'),
  permission:kind=>command('permission',kind)
});
const reset=attachInput(ui.video,data=>{
  if(session?.role==='viewer' && session.phase==='streaming') command('input',data,session.id);
});
const watching=()=>session?.role==='viewer' && session.phase==='streaming';
const panel=createPerformancePanel({
  video:ui.video, onResetInput:reset,
  onExport() {
    if(!watching()) return;
    const rows=history?.snapshot();
    if(!rows?.length) return ui.notify('等待第一批采样后即可导出。');
    command('exportStats',rows,session.id);
    return true;
  }
});
window.addEventListener('keydown',e=>{
  if (!watching() || e.code!=='KeyS' || !e.shiftKey || e.altKey || !(e.ctrlKey || e.metaKey)) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  if(!e.repeat) panel.toggle();
},true);

function clearSession() {
  media?.stop();media=undefined;
  history?.clear();history=undefined;
  panel.reset();
  reset();
}
listen((type,payload)=>{
  if(type==='state') {
    if(session?.id!==payload.session?.id) {
      clearSession();
    }
    session=payload.session;
    ui.render(payload);
    return;
  }
  if(!session || session.id!==payload.id) return;
  if(type==='begin') {
    try {
      if(payload.role==='viewer') {
        history=createHistory();
        panel.setTarget(payload.settings);
      }
      media=startMedia(payload,ui.video,command,sample=>{
        if(!history || session?.id!==payload.id) return;
        const row=history.push(sample);
        ui.stats(row);
        panel.push(row);
      });
    }
    catch { command('failure','无法创建本地视频连接，请重启。',session.id); }
  }
  if(type==='signal') media?.signal(payload.signal);
  if(type==='controlRtt') history?.ping(payload.ms);
  if(type==='hostStats') history?.host(payload.sample);
  if(type==='exportResult') {
    panel.setExporting(false);
    if(payload.message) ui.notify(payload.message);
  }
});
window.addEventListener('pagehide',clearSession);
