const {app,ipcMain}=require('electron');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {setTimeout:pause}=require('node:timers/promises');
const {buildWindow,page,installPermissions}=require('../src/main/app.cjs');
const {Controller}=require('../src/main/session.cjs');
const {makePairing}=require('../src/main/pairing.cjs');
const address='127.0.0.1';
const events=[];
// This harness also runs under scripts/lan-video.cjs over a terminal pipe.
// If a collector exits, never print errors back to a broken stream or let
// Electron turn the next console event into another modal dialog.
for (const output of [process.stdout, process.stderr]) {
  output.on('error',error=>{
    if (error.code==='EPIPE') return app.exit(1);
    throw error;
  });
}
app.setActivationPolicy?.('accessory');
async function until(fn,label) {
  for(let i=0;i<150;i++) {if(await fn()) return; await pause(75);}
  throw Error('超时 '+label);
}
async function node(name,peerIP=address) {
  const exports=[];
  const win=buildWindow({show:false,partition:'test-'+name});
  const wc=win.webContents;
  wc.on('console-message',e=>console.log(name,e.message));
  wc.on('preload-error',(_e,src,err)=>console.error(src,err));
  const platform='darwin';
  const pairing=await makePairing({dir:path.join(app.getPath('userData'),name),name,platform});
  const state={platform,name,port:49762,addresses:['192.168.1.20'],devices:[],enabled:true,
    permissions:{input:true,screen:true},trusted:[],session:null,error:''};
  const emit=(type,val)=>wc.send('uni:event',type,val);
  let phase='';
  function update() {
    state.trusted=pairing.trusted();
    if(phase!==state.session?.phase) {
      phase=state.session?.phase;console.log(name,phase,state.error);
    }
    emit('state',state);
  }
  const controller=new Controller({pairing,state,emit,update,isLocal:ip=>ip===peerIP,
    prepare:async()=>({input:{handle:e=>{
      events.push(e);
      if(e.type==='key' && e.code==='KeyB' && e.down) void js('window.flash=!window.flash');
    },releaseAll:()=>events.push({type:'released'})},sourceId:'screen:test-only'}),
    onEnd(){},onPair(){}});
  installPermissions(wc,controller,state);
  ipcMain.on('uni:cmd',(ev,action,payload,id)=>{
    if(ev.sender!==wc) return;
    if(action==='initial') update();
    else if(action==='connect') controller.connect(payload.host,payload.port,payload.quality);
    else if(action==='stop') controller.stop();
    else if(action==='exportStats' && state.session?.id===id && state.session.role==='viewer'
      && state.session.phase==='streaming') {
      exports.push(payload);
      emit('exportResult',{id,message:''});
    }
    else controller.command(id,action,payload);
  });
  const js=source=>wc.executeJavaScript(source);
  const snap=async file=>{
    await pause(300);
    const img=await wc.capturePage();
    assert(!img.isEmpty());
    fs.writeFileSync('work/'+file+'.png',img.resize({width:1020}).toPNG());
  };
  await win.loadFile(page);
  await until(()=>js('document.querySelector("#allow").disabled===false'),'页面');
  return {pairing,state,js,controller,snap,win,exports};
}
// Runs inside the isolated renderer. Account for translucent selected rows
// over the popup surface, but never assume a native popup is transparent.
function unreadableMenus() {
  const rgb=value=>value.match(/[\d.]+/g).map(Number);
  const luminance=values=>values.slice(0,3).reduce((sum,byte,i)=>{
    const v=byte/255;
    return sum+[0.2126,0.7152,0.0722][i]*(v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4);
  },0);
  const readable=(style,base)=>{
    const bg=rgb(style.backgroundColor), alpha=bg[3]??1;
    if (alpha<1 && !base) return false;
    const a=luminance(rgb(style.color));
    const b=luminance(alpha===1?bg:bg.slice(0,3).map((v,i)=>v*alpha+base[i]*(1-alpha)));
    return (Math.max(a,b)+0.05)/(Math.min(a,b)+0.05)>=4.5;
  };
  return [...document.querySelectorAll('select')].filter(select=>{
    const control=getComputedStyle(select);
    if (!readable(control)) return true;
    const picker=control.appearance==='base-select' ? getComputedStyle(select,'::picker(select)') : control;
    if (!readable(picker)) return true;
    return [...select.options].some(o=>!o.disabled && !readable(getComputedStyle(o),rgb(picker.backgroundColor)));
  }).map(select=>select.id);
}

// Use Chromium's actual font and select sizing. The fake DOM used by the
// preference tests cannot detect text painting outside a shrunken flex item.
async function checkAdvancedLayout() {
  const win=buildWindow({show:false,partition:'advanced-layout'});
  const wc=win.webContents;
  let ready=false;
  const initial=(event,action)=>{if (event.sender===wc && action==='initial') ready=true;};
  ipcMain.on('uni:cmd',initial);
  async function render(platform,locale,theme='system') {
    wc.send('uni:event','state',{platform,locale,theme,name:'Layout',nativeVideo:true,nativeViewer:true,
      nativeAudio:true,nativeHdr:true,addresses:[],devices:[],trusted:[],permissions:{},session:null});
    await until(()=>wc.executeJavaScript(`
      document.body.classList.contains('platform-${platform}') &&
      document.documentElement.lang==='${locale}' &&
      (document.documentElement.dataset.theme||'system')==='${theme}'`),'render settings');
  }
  try {
    win.setContentSize(840,520);
    await win.loadFile(page);
    await until(()=>ready,'settings IPC');
    for (const platform of ['win32','darwin']) for (const locale of ['en','zh-CN']) {
      await render(platform,locale);
      // The closed value is anonymous content in Chromium's base-select.
      // Center its flex box as well as its text, with equal space for both icons.
      const misaligned=await wc.executeJavaScript(`['lang-mode','theme-mode'].filter(id=>{
        const s=getComputedStyle(document.getElementById(id));
        return s.paddingInlineStart!==s.paddingInlineEnd || s.textAlign!=='center' ||
          (s.appearance==='base-select' && (s.alignItems!=='center' || s.justifyContent!=='center'));
      })`);
      assert.deepEqual(misaligned,[],`Toolbar alignment failed on ${platform} in ${locale}`);
      const result=await wc.executeJavaScript(`(async()=>{
        const panel=document.getElementById('advanced-panel');
        if (panel.dataset.open!=='true') document.getElementById('advanced-trigger').click();
        await document.fonts.ready;
        const row=document.getElementById('encoder-slots-choice');
        const range=document.createRange();
        range.selectNodeContents(row.querySelector('strong'));
        const box=row.getBoundingClientRect(), menu=row.querySelector('select').getBoundingClientRect();
        const lines=[...range.getClientRects()];
        const bounds=panel.getBoundingClientRect();
        const valid=lines.length>0 &&
          menu.width>0 && menu.left>=box.left && menu.right<=box.right &&
          lines.every(r=>r.right<=menu.left || r.bottom<=menu.top) &&
          panel.scrollWidth<=panel.clientWidth && bounds.top>=0 && bounds.bottom<=innerHeight;
        return valid ? null : JSON.stringify({lang:document.documentElement.lang,box,menu,lines,bounds,
          viewport:[innerWidth,innerHeight],widths:[panel.scrollWidth,panel.clientWidth]});
      })()`);
      assert.equal(result,null,`Advanced Settings layout failed on ${platform} in ${locale} ${result}`);
    }
    for (const theme of ['dark','light','system']) {
      await render('win32','en',theme);
      await wc.executeJavaScript(`Promise.all(document.getAnimations()
        .filter(a=>a instanceof CSSTransition).map(a=>a.finished)).then(()=>true)`);
      assert.deepEqual(await wc.executeJavaScript(`(${unreadableMenus})()`),[],`Low menu contrast in ${theme}`);
    }
    console.log('PASS Advanced Settings layout in English and Chinese, menu contrast in all themes');
  } finally {
    ipcMain.off('uni:cmd',initial);
    win.destroy();
  }
}
async function run(){
  if (process.argv.includes('--advanced-layout')) return checkAdvancedLayout();
  const viewer=await node('笔记本');
  const host=await node('桌面电脑');
  const tabId=()=>host.win.webContents.getMediaSourceId(host.win.webContents);
  await host.js('window.originalCapture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);true;');
  const denied=await host.js('window.originalCapture({audio:false,video:{mandatory:{chromeMediaSource:"tab",chromeMediaSourceId:'+JSON.stringify(tabId())+'}}}).then(stream=>{stream.getTracks().forEach(t=>t.stop());return false},()=>true)');
  assert.equal(denied,true,'unpaired capture must be denied');
  const server=await host.pairing.listen({host:address,port:0,allowAddress:ip=>ip===address,
    onSession:(s,ip)=>host.controller.incoming(s,ip)});
  await setFixture(host);
  await viewer.snap('home');
  assert.deepEqual(await viewer.js(`(()=>{
    const res=document.querySelector('#resolution'),fps=document.querySelector('#fps'),fast=document.querySelector('#fps-120');
    fps.value='120';res.value='3840x2160';res.dispatchEvent(new Event('change'));
    const result=[fps.value,fast.disabled];
    res.value='2560x1600';res.dispatchEvent(new Event('change'));
    return [...result,fast.disabled];
  })()`),['60',true,false]);
  const connect=()=>viewer.js('document.querySelector("#host").value="127.0.0.1:'+server.address().port+'";document.querySelector("#connect").click()');
  await connect();
  await until(()=>host.state.session?.phase==='pairing'&&viewer.state.session?.phase==='pairing','配对');
  assert.equal(host.state.session.code,viewer.state.session.code);
  await viewer.snap('pair');
  for(const end of [host,viewer]) {
    await end.js('document.querySelector("#remember").click();document.querySelector("#approve").click()');
  }
  await until(()=>host.state.session?.phase==='streaming' && viewer.state.session?.phase==='streaming','首次解码');
  await until(()=>viewer.js('document.getElementById("fps-stat").textContent.match(/^[1-9]/)!==null'),'连续解码');
  await until(()=>viewer.js('document.getElementById("size-stat").textContent==="1280 × 720"'),'实收分辨率');
  await until(()=>viewer.js('!document.getElementById("rate-stat").textContent.includes("—")'),'接收吞吐量');
  const size=await viewer.js('document.getElementById("size-stat").textContent');
  assert.equal(size,'1280 × 720');
  console.log(await viewer.js('document.querySelector(".metrics").innerText'));
  await viewer.snap('stream');
  const perf=await viewer.js(`(()=>{
    const panel=document.getElementById('perf-hud');
    if(!panel.hidden) return false;
    document.getElementById('perf-toggle').click();
    return !panel.hidden && document.activeElement.id==='remote-video';
  })()`);
  assert.equal(perf,true,'打开本地性能面板应保留远程输入焦点');
  // Wait at least one incoming metrics report and a control ping. The host
  // and viewer start their sampling timers independently.
  await until(()=>viewer.js('!document.querySelectorAll(".perf-stage-cell .perf-cell-val")[1].classList.contains("is-missing")'),'收到主机编码统计');
  await pause(3100);
  await viewer.snap('performance');
  await viewer.js('document.querySelector("#perf-export").click()');
  await until(()=>viewer.exports.length===1,'导出性能历史');
  await until(()=>viewer.js('!document.querySelector("#perf-export").disabled'),'取消导出后按钮可用');
  const rows=viewer.exports[0];
  assert.ok(rows.length>=3);
  assert.equal(rows[0].fps,null,'不能用首帧产生虚假速率');
  assert.equal(rows[0].presentFps,null);
  assert.ok(rows.some(s=>s.intervalMs>=750));
  assert.ok(rows.some(s=>s.encodeFps>0 && s.fps>0 && s.receiveFps>0),'各段有帧率');
  assert.ok(rows.some(s=>Number.isFinite(s.controlRtt)),'控制通道的独立 RTT');
  assert.ok(rows.every(s=>s.width===1280 || s.width==null),'仅显示实际尺寸');
  assert.ok(!require('../src/main/report.cjs').serializeCsv(rows).includes('127.0.0.1'));
  await viewer.js(`document.getElementById('remote-video').dispatchEvent(new KeyboardEvent('keydown',{code:'KeyS',ctrlKey:true,shiftKey:true,bubbles:true,cancelable:true}))`);
  assert.ok(await viewer.js('document.getElementById("perf-hud").hidden'));
  assert.ok(!events.some(e=>e.code==='KeyS'),'快捷键留在本地');
  await viewer.js('document.getElementById("perf-toggle").click()');
  assert.ok(await viewer.js('!document.getElementById("perf-hud").hidden'));
  await viewer.js('document.getElementById("perf-close").click()');
  await host.snap('sharing');
  assert.notEqual(await host.js('document.activeElement.id'),'cancel');
  const rect=await viewer.js('document.getElementById("remote-video").getBoundingClientRect().toJSON()');
  const click=y=>{
    for (const type of ['mouseDown','mouseUp']) viewer.win.webContents.sendInputEvent({
      type,x:Math.round(rect.x+rect.width/2),y:Math.round(y),button:'left',clickCount:1});
  };
  assert.ok(rect.height>rect.width*9/16+4);
  click(rect.y+1);
  click(rect.y+rect.height/2);
  await until(()=>events.some(e=>e.type==='button'&&!e.down),'指针点击');
  const clicks=events.filter(e=>e.type==='button');
  assert.deepEqual(clicks.map(e=>e.down),[true,false]);
  assert.ok(clicks.every(e=>Math.abs(e.x-0.5)<0.005 && Math.abs(e.y-0.5)<0.005));
  await viewer.js('document.getElementById("remote-video").dispatchEvent(new KeyboardEvent("keydown",{code:"KeyB"}));window.dispatchEvent(new Event("blur"))');
  await until(()=>events.some(e=>e.code==='KeyB'&&e.down)&&events.some(e=>e.type==='reset'),'输入与释放');
  await viewer.js('document.querySelector("#end").click()');
  await until(()=>!host.state.session&&!viewer.state.session,'断开');
  assert.equal(events.at(-1).type,'released');
  assert.equal(host.pairing.trusted().length,1);
  if (process.argv.includes('--benchmark')) {
    const summary=[];
    for (const fps of [60,120]) {
      await host.js('window.fixture={width:2560,height:1600,fps:'+fps+'};true');
      await viewer.js('document.querySelector("#fps").value="'+fps+'"');
      await connect();
      await until(()=>host.state.session?.phase==='streaming' && viewer.state.session?.phase==='streaming','性能测试');
      await pause(2500);
      const stats=async()=>viewer.js('document.querySelector(".metrics").innerText');
      const begin=performance.now();
      const first=await host.js('window.drawn');
      const samples=[];
      for(let t=0;t<8;t++){await pause(1000);samples.push(await stats());}
      const last=await host.js('window.drawn');
      const drawRate=1000*(last-first)/(performance.now()-begin);
      const counts=samples.map(s=>Number(s.match(/(\d+) FPS/)[1]));
      const received=counts.reduce((a,b)=>a+b,0)/counts.length;
      const encoder=await host.js('window.inspectVideo()');
      console.log({fps,drawRate,received,encoder,samples});
      summary.push({fps,drawRate,received,encoder,samples});
      await viewer.js('document.querySelector("#end").click()');
      await until(()=>!host.state.session&&!viewer.state.session,'切换目标帧率');
    }
    fs.writeFileSync('work/benchmark.json',JSON.stringify(summary,null,2));
  }
  // Reconnect via a real Chromium display-capture permission request. The source is
  // the isolated test window, never the user's display.
  await host.js('navigator.mediaDevices.getUserMedia = options => window.originalCapture({audio:false,video:{mandatory:{...options.video.mandatory,chromeMediaSource:"tab",chromeMediaSourceId:'+JSON.stringify(tabId())+'}}});true');
  await connect();
  await until(()=>host.state.session?.phase==='streaming' && viewer.state.session?.phase==='streaming','可信重连');
  assert.equal(host.controller.active.captureGranted,true);
  assert.equal(await viewer.js('document.querySelector("#perf-hud").hidden'),true);
  await viewer.js('document.querySelector("#perf-toggle").click()');
  await until(()=>viewer.js('document.querySelector("#size-stat").textContent!=="—"'),'新会话首批采样');
  await viewer.js('document.querySelector("#perf-export").click()');
  await until(()=>viewer.exports.length===2,'重连后独立历史');
  assert.ok(viewer.exports[1].every(row=>row.elapsedMs<3000),'重连不混入之前的历史');
  await host.js('document.querySelector("#cancel").click()');
  await until(()=>!host.state.session&&!viewer.state.session,'被控端停止');
  server.close();
  console.log('PASS: 双端配对、WebRTC 解码、模拟输入、失焦释放、信任重连及双向停止');
}
async function setFixture(host) {
  // Synthetic source lives exclusively in this test runner. No screen or native input permission.
  await host.js('('+function testSource(){
    const NativePeer=window.RTCPeerConnection;
    window.RTCPeerConnection=class extends NativePeer {
      constructor(...args) {super(...args);window.testPeer=this;}
    };
    window.inspectVideo=async()=>{
      const records=await window.testPeer.getStats();
      const sample=[...records.values()].find(r=>r.type==='outbound-rtp' && r.kind==='video');
      return {format:records.get(sample.codecId)?.mimeType,encoder:sample.encoderImplementation,
        reason:sample.qualityLimitationReason,frames:sample.framesEncoded,ms:1000*sample.totalEncodeTime/sample.framesEncoded,
        source:records.get(sample.mediaSourceId)?.framesPerSecond};
    };
    navigator.mediaDevices.getUserMedia=async opts=>{
      if(opts.video?.mandatory?.chromeMediaSourceId!=='screen:test-only') throw Error('unexpected source');
      const c=document.createElement('canvas');
      const {width=1280,height=720,fps=30}=window.fixture||{};
      c.width=width;c.height=height;
      const ctx=c.getContext('2d');
      window.flash=false;
      let i=0;
      function frame(){
        ctx.fillStyle='#113948';ctx.fillRect(0,0,width,height);
        window.drawn=i;
        if (window.fixture) {
          ctx.fillStyle=window.flash?'white':'black';ctx.fillRect(24,24,64,64);
          ctx.font='20px sans-serif';ctx.fillStyle='#91b4ca';
          for (let row=0;row<40;row++) ctx.fillText('Uni Remote • '+row+'       '+('滚动测试  0123456789 abc   ').repeat(8),40,450+row*30-i*4%30);
        }
        ctx.fillStyle='#59e9b0';ctx.fillRect((i*6)%1150,280,120,120);
        ctx.font='bold 40px sans-serif';ctx.fillStyle='white';ctx.fillText('Uni Remote     '+i++,100,180);
      }
      frame();
      const stream=c.captureStream(fps);
      const timer=setInterval(()=>stream.active?frame():clearInterval(timer),Math.floor(1000/fps));
      return stream;
    };
  }.toString()+')()');
}
module.exports={node,until,setFixture,events};
if (process.argv[1]?.endsWith('smoke-electron.cjs')) app.whenReady().then(run).then(()=>app.exit(0),err=>{console.error(err);app.exit(1)});
