import {createUI} from './ui.mjs';
import {startMedia} from './media.mjs';
import {attachInput} from './pointer.mjs';

const {command,listen}=window.uni;
let session,media;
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
listen((type,payload)=>{
  if(type==='state') {
    if(session?.id!==payload.session?.id) {
      media?.stop();media=undefined;
      reset();
    }
    session=payload.session;
    ui.render(payload);
    return;
  }
  if(!session || session.id!==payload.id) return;
  if(type==='begin') {
    try { media=startMedia(payload,ui.video,command,ui.stats); }
    catch { command('failure','无法创建本地视频连接，请重启。',session.id); }
  }
  if(type==='signal') media?.signal(payload.signal);
});
window.addEventListener('pagehide',()=>media?.stop());
