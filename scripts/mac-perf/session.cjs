'use strict';
const {app,ipcMain,screen,powerMonitor}=require('electron');
const path=require('node:path');
const fs=require('node:fs');
const {setTimeout:wait}=require('node:timers/promises');
const assert=require('node:assert/strict');
const {buildWindow,page,installPermissions}=require('../../src/main/app.cjs');
const {makePairing}=require('../../src/main/pairing.cjs');
const {loadVideo}=require('../../src/main/native-video.cjs');
const {Controller}=require('../../src/main/session.cjs');
const {serializeCsv}=require('../../src/main/report.cjs');
const {generator}=require('./fixture-host.cjs');

async function until(test,label) {
  for(let i=0;i<220;i++) {
    if (await test()) return;
    await wait(35);
  }
  throw Error('Timeout '+label);
}
async function run({host='127.0.0.1',connect=id=>generator(id,host,host),profiles,seconds=6,folder,
                    fixture=host==='127.0.0.1',observePath=false,observeLoop=false,inspect=false,exportProbe=null,ready=()=>{},step=()=>{}}) {
  const dir=app.getPath('userData');
  if (!dir.includes('loop-') || seconds<3 || seconds>45 || profiles.length>8) throw Error('Test guard');
  if (exportProbe && (host!=='127.0.0.1' || fixture!==true || inspect || observePath || observeLoop || profiles.length!==1))
    throw Error('Export stress requires a single synthetic loopback profile');
  if (observeLoop && (fixture || host==='127.0.0.1' || process.env.UR_LOOP_OBSERVE!=='1'))
    throw Error('Loop observation is limited to the LAN fixture');
  fs.mkdirSync(folder,{recursive:true});
  const win=buildWindow({show:false,partition:'native-testing'});
  if (exportProbe) {
    win.setFocusable(false);
    win.setIgnoreMouseEvents(true);
  }
  const area=screen.getPrimaryDisplay().workArea;
  const large=process.env.UR_VIEW_SIZE==='workspace';
  if (large) {
    // Maximize the available video area without entering a new full-screen
    // Space or changing any screen mode. This is a bounded test window only.
    if (area.width<860 || area.height<640) throw Error('Workspace too small for the viewer');
    win.setBounds(area);
  } else win.setBounds({width:920,height:650,x:area.x+area.width-934,y:area.y+area.height-664});
  win.setVisibleOnAllWorkspaces(true,{visibleOnFullScreen:true,skipTransformProcessType:true});
  win.setAlwaysOnTop(true,'floating');
  const wc=win.webContents;
  const [library,abi]=fixture==='window' ? ['bench/Window',102] :
    fixture ? ['bench/Fixture',101] : ['native/UniVideo',1];
  const native=loadVideo(path.resolve(__dirname,'../../work/'+library+'.dylib'),win,abi,{
    responsive:process.env.UR_DEFAULT_SERVICE!=='1',onServiceClass:value=>console.log('Receiver responsive class',value)});
  const pairing=await makePairing({name:'接收测试',platform:'darwin',dir:path.join(dir,'viewer'),
    nativeVideo:true,heartbeatMs:1000});
  const remote=await connect(pairing.id);
  const state={platform:'darwin',nativeVideo:true,name:'接收测试',addresses:[],port:49762,enabled:false,
    devices:[{host,id:remote.id,port:remote.port,name:'画面发生器',platform:'darwin'}],
    permissions:{input:false,screen:false},trusted:[],session:null,error:''};
  let ended=false,rows,probe,observation,epoch,loop,loopFormat;
  const visibility=[];
  function markVisible(event) {
    if (!win.isDestroyed()) visibility.push({ms:Math.round(performance.now()),event,
      visible:win.isVisible(),minimized:win.isMinimized(),idle:powerMonitor.getSystemIdleState(20)});
  }
  for (const event of ['show','hide','minimize','restore']) win.on(event,()=>markVisible(event));
  const emit=(type,val)=>{
    if (type==='begin' && val.role==='viewer' && val.native===true && !val.authentication) {
      if (observePath) epoch=new Date();
      if (observeLoop) {
        assert(!loop);
        // Same local epoch as independent echoes, immediately before the
        // renderer creates CSV history. No wall clock is logged.
        loop=require('./event-loop-sampler.cjs').sampler('viewer',loopFormat);
      }
    }
    wc.send('uni:event',type,val);
    if (exportProbe && type==='nativeStats') exportProbe.sample(val.sample);
    if (loop && type==='nativeStats') {
      assert(state.session?.id===val.id && !state.session.authentication);
      const {width,height,fps}=state.session.video;
      assert(width===loopFormat.width && height===loopFormat.height && fps===loopFormat.fps);
      loop.sample();
    }
  };
  const update=()=>emit('state',state);
  const controller=new Controller({pairing,state,native,emit,update,isLocal:ip=>ip===host,
    onEnd(){loop?.stop();loop=null;},onPair(){},prepare(){throw Error('test viewer only');}});
  installPermissions(wc,controller,state);
  const js=source=>wc.executeJavaScript(source);
  const click=selector=>js('document.querySelector('+JSON.stringify(selector)+').click()');
  const onCommand=(event,action,payload,id)=>{
    if(event.sender!==wc || event.senderFrame!==wc.mainFrame) return;
    if (exportProbe && (action==='input' || exportProbe.handle(action,payload,id))) return;
    if(action==='initial') update();
    else if(action==='stop') controller.stop();
    else if(action==='exportStats' && state.session?.id===id && state.session.phase==='streaming') {
      rows=payload;
      emit('exportResult',{id,message:''});
    } else controller.command(id,action,payload);
  };
  ipcMain.on('uni:cmd',onCommand);
  wc.on('console-message',event=>{if(event.level==='error') console.error('UI',event.message);});
  win.on('closed',()=>{if(!ended) app.exit(130);});
  try {
    await win.loadFile(page);
    win.showInactive();
    win.moveTop();
    for (const [name,width,fps,pixelHeight] of profiles) {
      rows=null;
      epoch=null;
      const setting={width,height:width===3840?2160:width===3520?1980:width===3024?1964:1600,fps};
      if (observeLoop) loopFormat={width,height:pixelHeight??(width===3840?2160:1440),fps};
      const start=performance.now();
      win.moveTop();
      markVisible('connect-'+name);
      controller.connect(host,remote.port,setting);
      await until(()=>state.session?.phase==='pairing'||state.error,'pair');
      assert.equal(state.error,'');
      assert.equal(state.session.peer.id,remote.id);
      controller.command(state.session.id,'approve',false);
      await until(()=>state.session?.phase==='streaming'||state.error,'video');
      assert.equal(state.error,'');
      const ms=Math.round(performance.now()-start);
      await until(()=>js('!!document.querySelector("#remote-video").dataset.nativeWidth'),'active native layout');
      await ready({controller,state,win,js,name,ms});
      const id=state.session.id;
      if (observePath) {
        assert(!fixture && epoch && state.session.video && state.session.peer.id===remote.id);
        observation=require('./window-rtt.cjs').observe(host,epoch,seconds);
      }
      probe=setInterval(()=>controller.command(id,'input',{type:'probe'}),193);
      if (inspect) await click('#perf-toggle');
      for (let i=0;i<seconds;i++) {
        await wait(1000);
        assert.equal(state.session?.phase,'streaming',state.error);
        await step({controller,state,win,js,name,i});
        const visible=await js('document.visibilityState');
        markVisible(visible);
        if (inspect && i===1) {
          const image=await wc.capturePage();
          fs.writeFileSync(path.join(folder,name+'-hud.png'),image.resize({width:920}).toPNG());
          await click('#perf-vsync');
          assert.equal(await js('document.querySelector("#perf-vsync").getAttribute("aria-pressed")'),'true');
          await click('#perf-vsync');
          await click('#perf-close');
        }
      }
      if (observation) {
        const data=await observation.finish();
        observation=null;
        fs.mkdirSync(path.join(folder,'echo'),{recursive:true});
        fs.writeFileSync(path.join(folder,'echo',name+'.csv'),data,{flag:'wx'});
        console.log('Independent echoes',name,data.trim().split('\n').length-1);
      }
      await wait(320);
      await click('#perf-toggle');
      await until(()=>js('!document.querySelector("#perf-export").disabled'),'samples');
      await click('#perf-export');
      await until(()=>rows,'export');
      assert(rows.some(r=>r.transport==='metal' && r.presentFps>0 && r.captureFps>0 && r.frameAgeMs>0));
      assert(rows.every(r=>r.width===width && r.height===(pixelHeight??(width===3840?2160:1440))));
      if (large || inspect) {
        const stable=rows.slice(2);
        assert(stable.length && stable.every(r=>r.drawableWidth>0 && r.drawableWidth<=r.width &&
          r.drawableHeight>0 && r.drawableHeight<=r.height));
        const sizes=new Set(stable.map(r=>r.drawableWidth+'x'+r.drawableHeight));
        console.log('Metal drawable',name,[...sizes].join(','));
        if (large) assert.equal(sizes.size,1,'output size changed mid-trial');
      }
      if (inspect) {
        const hostRows=rows.filter(r=>r.captureFps!=null);
        assert(hostRows.length>1);
        assert(rows.every(r=>r.inputMatched10s>=r.inputSamples && r.inputPending>=0 &&
          [r.inputMatched10s,r.inputSuperseded10s,r.inputExpired10s,r.inputPending].every(Number.isInteger)));
        assert(hostRows.every((r,i)=>r.hostIntervalMs>=1 && r.hostIntervalMs<=60000 &&
          r.hostSampleAgeMs>=0 && r.hostSampleAgeMs<=2500 && Number.isSafeInteger(r.hostSampleId) &&
          (!i || r.hostSampleId>hostRows[i-1].hostSampleId)));
      }
      fs.writeFileSync(path.join(folder,name+'.csv'),serializeCsv(rows));
      // A reference encoder can write progress without a trailing newline.
      // Keep the result record on its own line in combined test logs.
      console.log('\n'+name,'first',ms,'samples',rows.length,'current',
        rows.at(-1).presentFps.toFixed(1),rows.at(-1).frameAgeMs?.toFixed(1),rows.at(-1).frameAgeP95Ms?.toFixed(1));
      assert(rows.some(r=>r.inputSamples>0 && r.inputFrameMs>0));
      clearInterval(probe);
      await click('#end');
      await until(()=>!state.session,'stop');
      await until(()=>js('!document.querySelector("#remote-video").dataset.nativeWidth'),'reset');
      await wait(200);
    }
  } finally {
    fs.writeFileSync(path.join(folder,'visibility.json'),JSON.stringify(visibility));
    observation?.stop();
    loop?.stop();
    clearInterval(probe);
    ended=true;
    controller.stop();
    ipcMain.off('uni:cmd',onCommand);
    remote.stop();
    win.destroy();
  }
}

function launch(options) {
  for (const stream of [process.stdout,process.stderr]) stream.on('error',()=>app.exit(1));
  app.setActivationPolicy('accessory');
  setTimeout(()=>app.exit(124),205000);
  app.whenReady().then(()=>run(options)).then(()=>app.exit(0),e=>{console.error(e.stack);app.exit(1);});
}
if (process.argv.includes(__filename)) launch({profiles:[['1440p60',2560,60],['4k60',3840,60]],
  seconds:5,inspect:true,folder:path.resolve(__dirname,'../../work/bench/integration')});
module.exports={launch};
