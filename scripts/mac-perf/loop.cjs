'use strict';
// Ephemeral synthetic-only loopback. The fixture library contains no desktop
// capture path. No existing identity, permission, trust or input is used.
const {BrowserWindow,app,screen}=require('electron');
const {makePairing}=require('../../src/main/pairing.cjs');
const {loadVideo}=require('../../src/main/native-video.cjs');
const {once}=require('node:events');
const {setTimeout:wait}=require('node:timers/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
for (const stream of [process.stdout,process.stderr]) stream.on('error',()=>app.exit(1));
const root=app.getPath('userData');
const host='127.0.0.1';
const lib=path.resolve(__dirname,'../../work/bench/Fixture.dylib');
const seconds=Number(process.env.UR_SECONDS||5);
const count=Number(process.env.UR_REPEAT||1);
const still=process.env.UR_SINGLE_FRAME==='1';
const close=code=>app.exit(code);
const dropDecode=process.env.UR_DROP_DECODE;
if (dropDecode!==undefined && (!['first','last'].includes(dropDecode) ||
    process.env.UR_SINGLE_FRAME || process.env.UR_DROP_FIRST || seconds<4)) close(64);
const width=Number(process.env.UR_WIDTH||2560);
const height=({1920:1080,2560:1440,3024:1700,3840:2160})[width];
const fps=Number(process.env.UR_FPS||60);
const format={width,height,fps,kbps:width===3840?(fps>60?100000:60000):(fps>60?60000:40000),codec:'H265'};
if (!process.argv.some(arg=>arg.startsWith('--user-data-dir=') && arg.includes('loop-')) ||
    !height || ![30,60,120].includes(fps) ||
    !(count>=1 && count<=12 && seconds>=2 && seconds<=40)) close(64);
setTimeout(()=>close(124),(seconds+10)*count*1000+5000);
app.setActivationPolicy('accessory');

async function run(win,n) {
  const media=loadVideo(lib,win,101);
  const side=dir=>makePairing({dir:path.join(root,dir),name:dir,platform:'darwin',nativeVideo:true});
  const sender=await side('generator'),receiver=await side('viewer');
  let inbound;
  const server=await sender.listen({host,port:0,allowAddress:ip=>ip===host,
    onSession(link){ inbound=link; link.on('pair',()=>link.approve(false)); }});
  const viewer=receiver.dial({host,port:server.address().port,expectedId:sender.id});
  viewer.on('pair',()=>viewer.approve(false));
  await once(viewer,'ready');
  while (!inbound.ready) await wait(5);
  const endpoints=[];
  let done=false;
  const fail=error=>{if (!done) { console.error(error.message); close(1); }};
  const samples=[],hostSamples=[];
  function start(link,role) {
    link.once('close',reason=>fail(Error(reason)));
    assert(link.openVideo(socket=>{
      try {
        endpoints.push(media({socket,role,format,displayId:1,authentication:false,onReady:()=>console.log('ready',role),
          onSample:sample=>{
            if (role==='viewer') samples.push(sample);
            else hostSamples.push(sample);
            console.log(JSON.stringify({n,role,...sample}));
          },onError:fail}));
      } catch(e) { fail(e); }
    }));
  }
  if (still) {
    win.hide();
    setTimeout(()=>win.showInactive(),1400);
  }
  start(inbound,'host');
  start(viewer,'viewer');
  await wait(seconds*1000+250);
  done=true;
  endpoints.forEach(x=>x.stop());
  viewer.close();
  inbound.close();
  await new Promise(r=>server.close(r));
  assert(samples.some(x=>x.presentFps>0 && x.frameAgeMs>0 && x.width===width && x.height===height),
    'missing presentation or calibrated timing');
  if (dropDecode) {
    const expected=dropDecode==='first'?1:2;
    const sum=(items,key)=>items.reduce((total,row)=>total+Math.round(row[key]),0);
    assert.equal(sum(samples,'dropped'),1,'exactly one simulated decoder drop');
    assert.equal(sum(hostSamples,'captureFps'),expected,'no synthetic replacement captures');
    assert.equal(sum(hostSamples,'encodeFps'),expected+1,'exactly one extra compressed sync sample');
    assert.equal(samples.at(-1).frames,expected,'the missed static frame must be presented');
    assert.equal(samples.at(-1).presentFps,0);
    assert.equal(samples.at(-1).frameAgeMs,null);
    console.log('Static decoder recovery passed',dropDecode);
  }
  if (still) {
    assert.equal(samples.at(-1).frames,1,'single static frame must be shown exactly once');
    assert.equal(samples.at(-1).presentFps,0);
    assert.equal(samples.at(-1).frameAgeMs,null);
  }
  await wait(120);
}
app.whenReady().then(async()=>{
  const area=screen.getPrimaryDisplay().workArea;
  const win=new BrowserWindow({width:420,height:318,x:area.x+area.width-438,y:area.y+area.height-330,
    title:'Uni Remote · 合成帧自测',show:false,alwaysOnTop:true,backgroundColor:'#151a24',
    webPreferences:{sandbox:true,nodeIntegration:false}});
  win.on('close',()=>close(130));
  await win.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent(
    '<body style="background:#151a24;color:white;font:14px system-ui;margin:16px">Uni Remote · 合成帧自测　结束后自动关闭</body>'));
  win.showInactive();
  for (let n=0;n<count;n++) await run(win,n);
  close(0);
}).catch(e=>{console.error(e.stack);close(1);});
