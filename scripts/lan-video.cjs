// Developer-only LAN test endpoint. No real desktop or OS input paths are available.
const {app}=require('electron');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const ephemeral=fs.mkdtempSync(path.join(os.tmpdir(),'uni-remote-video-'));
app.setPath('userData',ephemeral);
app.on('quit',()=>{try { fs.rmSync(ephemeral,{recursive:true,force:true}); } catch {}});
const {node:openWindow,setFixture,events}=require('./smoke-electron.cjs');
const {allowed,interfaces}=require('../src/main/discovery.cjs');
const readline=require('node:readline');
const {setTimeout:pause}=require('node:timers/promises');
const assert=require('node:assert/strict');
const send=(event,data={})=>process.stdout.write('@@'+JSON.stringify({event,...data})+'\n');
const [role,remote,opt]=process.argv.slice(2);
const serving=role==='serve';
const peerIP=serving?opt:remote;
const sizes=[[2560,1600,60],[2560,1600,120],[3840,2160,60]];
const input=readline.createInterface({input:process.stdin,terminal:false});
const commands=input[Symbol.asyncIterator]();
// Same-clock response measurement, from the viewer's DOM keyboard event through
// TLS to a change in the synthetic source and back to a readable decoded pixel.
async function measureFlash(){
  const video=document.querySelector('#remote-video');
  const c=document.createElement('canvas');
  c.width=1;c.height=1;
  const ctx=c.getContext('2d',{willReadFrequently:true});
  function white() {
    ctx.drawImage(video,52,52,4,4,0,0,1,1);
    return ctx.getImageData(0,0,1,1).data[0]>128;
  }
  const before=white(),start=performance.now();
  video.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyB'}));
  window.dispatchEvent(new Event('blur'));
  do {
    await new Promise(done=>setTimeout(done,5));
    if(white()!==before) return Math.round(performance.now()-start);
  } while(performance.now()-start<900);
  return null;
}
async function waitFor(fn,description,timeout=35000) {
  const end=Date.now()+timeout;
  while(!fn()) {
    if(Date.now()>end) throw Error('超时 '+description);
    await pause(40);
  }
}
let end;
async function run(){
  assert.ok(['serve','dial'].includes(role));
  assert.ok(allowed(peerIP),'对方必须是同一局域网已有设备');
  end=await openWindow(serving?'发送测试图':'视频接收端',peerIP);
  const {controller,state,pairing,js}=end;
  let server;
  if (serving) {
    assert.ok(interfaces().some(n=>n.address===remote));
    await setFixture(end);
    server=await pairing.listen({host:remote,port:0,allowAddress:ip=>ip===peerIP,
      onSession:(s,ip)=>controller.incoming(s,ip)});
    send('listening',{port:server.address().port});
  } else await js('window.RTCPeerConnection=class extends window.RTCPeerConnection {constructor(...args) {super(...args);window.testPeer=this;}};true');
  for(const [i,[width,height,fps]] of sizes.entries()){
    if(serving) await js('window.fixture={width:'+width+',height:'+height+',fps:'+fps+'};true');
    else {
      if(i) await pause(950);
      controller.connect(remote,Number(opt),{width,height,fps});
    }
    if(i===0){
      await waitFor(()=>state.session?.phase==='pairing','等待配对');
      send('pair',{code:state.session.code});
      const message=await commands.next();
      assert(!message.done && message.value.trim()===state.session.code,'配对校验失败');
      controller.command(state.session.id,'approve',true);
    }
    await waitFor(()=>state.session?.phase==='streaming','等待视频');
    send('ready',{width,height,fps});
    if(serving) {
      await pause(13000);
      const encoder=await js('window.inspectVideo().catch(()=>null)');
      await waitFor(()=>!state.session,'等待接收端结束',45000);
      assert.equal(events.at(-1)?.type,'released');
      assert.ok(events.some(e=>e.type==='key' && e.code==='KeyB'));
      events.length=0;
      send('sent',{width,height,fps,encoder});
    } else {
      await pause(6000);
      const rows=[],flashMs=[];
      for(let j=0;j<10;j++) {
        const start=performance.now();
        flashMs.push(await js('('+measureFlash.toString()+')()'));
        await pause(Math.max(1,1000-(performance.now()-start)));
        assert.equal(state.session?.phase,'streaming');
        rows.push(await js('document.querySelector(".metrics").innerText'));
      }
      const timing=await js(`(async()=>{
        const report=await window.testPeer.getStats();
        const r=[...report.values()].find(t=>t.type==='inbound-rtp'&&t.kind==='video');
        const avg=(field,count=r.framesDecoded)=>Math.round(1000*r[field]/count);
        return {decodeMs:avg('totalDecodeTime'),processMs:avg('totalProcessingDelay'),
          jitterMs:avg('jitterBufferDelay',r.jitterBufferEmittedCount),
          targetMs:avg('jitterBufferTargetDelay',r.jitterBufferEmittedCount),
          framesDropped:r.framesDropped};
      })()`);
      send('sample',{width,height,fps,rows,flashMs,timing});
      controller.stop();
    }
  }
  server?.close();
  send('result',{mode:'synthetic',sessions:sizes.length});
  await pause(300);
}
setTimeout(()=>app.exit(2),115000);
app.whenReady().then(run).then(()=>app.exit(0),e=>{
  send('error',{message:e.message,session:end?.state.error});app.exit(1);
});
