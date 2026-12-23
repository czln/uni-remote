'use strict';
// Exercise SCStream and the production receive path on one Mac. This fixture
// is local only and can address just this process's generated pattern window.
const {BrowserWindow,screen}=require('electron');
const path=require('node:path');
const {setTimeout:wait}=require('node:timers/promises');
const {generator}=require('./fixture-host.cjs');
const {launch}=require('./session.cjs');
const host='127.0.0.1';
async function connect(id) {
  const area=screen.getPrimaryDisplay().workArea;
  const source=new BrowserWindow({title:'Uni Remote · 采集自测',x:area.x+15,y:area.y+25,
    width:768,height:432,resizable:false,show:false,frame:false,focusable:false,
    webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,backgroundThrottling:false}});
  const html='<style>*{margin:0}body{overflow:hidden;background:#122033;color:white;font:15px/27px monospace}'+
    'main{animation:scroll 1800ms linear infinite}div{padding-left:12px}div:nth-child(2n){background:#1f3958}'+
    '@keyframes scroll{to{transform:translateY(-540px)}}'+
    'aside{position:absolute;inset:0 auto 0 0;width:10px;background:#38eedc;animation:move 2s infinite alternate linear}'+
    '@keyframes move{to{transform:translateX(755px)}}</style><main>'+
    Array.from({length:42},(_,i)=>'<div>'+String(i%20+1).padStart(2,'0')+
      '　Uni Remote　·　采集自测　　ScreenCaptureKit　　局域网连接　　测试结束自动关闭</div>').join('')+
    '</main><aside></aside>';
  await source.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent(html));
  source.showInactive();
  await wait(400);
  const match=/^window:(\d+):\d+$/.exec(source.getMediaSourceId());
  if (!match || Number(match[1])<1) throw Error('Test source unavailable');
  const fixture=await generator(id,host,host,Number(match[1]));
  return {...fixture,stop(){fixture.stop();source.destroy();}};
}
launch({host,connect,fixture:'window',seconds:6,profiles:[['1440p60',2560,60],['4k60',3840,60]],
  folder:path.resolve(__dirname,'../../work/bench/own-window')});
