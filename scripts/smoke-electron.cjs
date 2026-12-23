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
app.setActivationPolicy?.('accessory');
async function until(fn,label) {
  for(let i=0;i<150;i++) {if(await fn()) return; await pause(75);}
  throw Error('超时 '+label);
}
async function node(name,peerIP=address) {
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
  return {pairing,state,js,controller,snap,win};
}
async function run(){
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
